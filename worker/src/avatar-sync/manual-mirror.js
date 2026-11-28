import { SOURCE, TARGET, SyncError, validSha } from './config.js';
import { readBlob, readHead, readTree, syncGitHub } from './github.js';
import { createPathReader } from './path-tree.js';

const stale = () => new SyncError('Los repositorios cambiaron. Pulsa Sync para revisar una comparación nueva.', { permanent: true });

async function avatarFolder(client, revision, prefix, required = false) {
  const commit = await client.request(`git/commits/${revision}`);
  if (!validSha(commit.tree?.sha)) throw new SyncError('No se pudo leer la revisión del repositorio.');
  const folder = await createPathReader(client, commit.tree.sha)(prefix.slice(0, -1));
  if (!folder && !required) return { entries: [] };
  if (folder?.type !== 'tree') throw new SyncError('No se encontró una carpeta de avatares válida.', { permanent: true });
  const tree = await readTree(client, folder.sha);
  return { entries: tree.entries.map(entry => ({ ...entry, path: prefix + entry.path })) };
}

function desiredFiles(tree) {
  const files = tree.entries.filter(entry => entry.type !== 'tree' && entry.path?.startsWith(SOURCE.prefix));
  if (!files.length || files.some(entry => entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)
    || !validSha(entry.sha) || entry.path.includes('\\') || entry.path.split('/').some(part => !part || ['.', '..'].includes(part)))) {
    throw new SyncError('El origen está vacío o contiene archivos no compatibles. No se borrará el destino.', { permanent: true });
  }
  return files.map(entry => ({ path: TARGET.prefix + entry.path.slice(SOURCE.prefix.length), sha: entry.sha, mode: entry.mode }));
}

export async function createMirrorPreview(env, store) {
  const previous = store.next();
  if (previous?.mode === 'mirror' && previous.status === 'attention' && !previous.candidate) {
    store.update(previous.revision, { status: 'cancelled', phase: null,
      message: 'Comparación anterior descartada antes de publicar. Se solicitó una revisión nueva.' });
  }
  if (store.pendingCount()) throw new SyncError('Espera a que termine la cola antes de comparar el espejo.', { permanent: true });
  const source = syncGitHub(SOURCE, env.GITHUB_TOKEN);
  const target = syncGitHub(TARGET, env.AVATAR_SYNC_TOKEN);
  const sourceRevision = await readHead(source, SOURCE.branch);
  const targetRevision = await readHead(target, TARGET.branch);
  const sourceTree = await avatarFolder(source, sourceRevision, SOURCE.prefix, true);
  const targetTree = await avatarFolder(target, targetRevision, TARGET.prefix);
  const files = desiredFiles(sourceTree);
  const wanted = new Map(files.map(entry => [entry.path, entry]));
  const current = new Map(targetTree.entries.map(entry => [entry.path, entry]));
  const added = files.filter(entry => !current.has(entry.path)).map(entry => entry.path);
  const replaced = files.filter(entry => current.has(entry.path)
    && (current.get(entry.path).sha !== entry.sha || current.get(entry.path).mode !== entry.mode)).map(entry => entry.path);
  const deleted = targetTree.entries.filter(entry => entry.path?.startsWith(TARGET.prefix)
    && (entry.type === 'tree' ? !files.some(file => file.path.startsWith(entry.path + '/')) : !wanted.has(entry.path)))
    .map(entry => entry.path + (entry.type === 'tree' ? '/' : ''));
  const preview = { id: crypto.randomUUID(), sourceRevision, targetRevision, added, replaced, deleted,
    expiresAt: Date.now() + 900000 };
  store.setMeta('mirrorPreview', { ...preview, files,
    existingBlobs: [...new Set(targetTree.entries.filter(entry => entry.type === 'blob').map(entry => entry.sha))] });
  return preview;
}

export async function queueMirror(id, env, store) {
  const preview = store.meta('mirrorPreview');
  if (!preview || preview.id !== id || preview.expiresAt < Date.now() || store.pendingCount()) throw stale();
  const source = syncGitHub(SOURCE, env.GITHUB_TOKEN);
  const target = syncGitHub(TARGET, env.AVATAR_SYNC_TOKEN);
  if (await readHead(source, SOURCE.branch) !== preview.sourceRevision
    || await readHead(target, TARGET.branch) !== preview.targetRevision) throw stale();
  if (!preview.added.length && !preview.replaced.length && !preview.deleted.length) {
    store.setMeta('mirrorPreview', null); return { unchanged: true };
  }
  const commit = await source.request(`git/commits/${preview.sourceRevision}`);
  if (!validSha(commit.tree?.sha)) throw stale();
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(preview.id)));
  const revision = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 40);
  store.prepare({ revision, parent: preview.sourceRevision, tree: commit.tree.sha,
    entries: preview.files.map(file => ({ ...file, path: SOURCE.prefix + file.path.slice(TARGET.prefix.length) })),
    mode: 'mirror', sourceRevision: preview.sourceRevision, targetRevision: preview.targetRevision,
    desired: preview.files, copied: preview.existingBlobs.filter(sha => preview.files.some(file => file.sha === sha)),
    phase: 'mirror-copy', status: 'ready' });
  store.setMeta('mirrorPreview', null);
  return { unchanged: false };
}

async function copy(job, clients, store) {
  const copied = new Set(job.copied || []);
  const pending = job.desired.filter(entry => !copied.has(entry.sha));
  for (const entry of pending.slice(0, 3)) {
    const content = await readBlob(clients.source, entry.sha);
    const blob = await clients.target.request('git/blobs', { method: 'POST', body: { content, encoding: 'base64' } });
    if (blob.sha !== entry.sha) throw new SyncError('El archivo copiado no coincide con su origen.', { permanent: true });
    copied.add(entry.sha); store.update(job.revision, { copied: [...copied] });
  }
  if (pending.length <= 3) store.update(job.revision, { phase: 'mirror-publish' });
}

async function publish(job, clients, store) {
  if (await readHead(clients.source, SOURCE.branch) !== job.sourceRevision
    || await readHead(clients.target, TARGET.branch) !== job.targetRevision) throw stale();
  const parent = await clients.target.request(`git/commits/${job.targetRevision}`);
  if (!validSha(parent.tree?.sha)) throw stale();
  const subtree = await clients.target.request('git/trees', { method: 'POST', body: {
    tree: job.desired.map(entry => ({ path: entry.path.slice(TARGET.prefix.length), sha: entry.sha, mode: entry.mode, type: 'blob' })),
  } });
  if (!validSha(subtree.sha)) throw new SyncError('No se confirmó la carpeta del espejo.');
  const tree = await clients.target.request('git/trees', { method: 'POST', body: { base_tree: parent.tree.sha,
    tree: [{ path: TARGET.prefix.slice(0, -1), type: 'tree', mode: '040000', sha: subtree.sha }] } });
  if (!validSha(tree.sha)) throw new SyncError('No se confirmó el árbol del espejo.');
  const commit = await clients.target.request('git/commits', { method: 'POST', body: {
    tree: tree.sha, parents: [job.targetRevision], message: `chore(avatars): apply approved mirror ${job.sourceRevision.slice(0, 12)}`,
  } });
  if (!validSha(commit.sha)) throw new SyncError('No se confirmó el commit del espejo.');
  store.update(job.revision, { phase: 'mirror-verify', candidate: commit.sha });
  await clients.target.request(`git/refs/heads/${TARGET.branch}`, { method: 'PATCH', body: { sha: commit.sha, force: false } });
}

async function verify(job, clients, store) {
  const head = await readHead(clients.target, TARGET.branch);
  const commit = await clients.target.request(`git/commits/${head}`);
  if (!validSha(commit.tree?.sha)) throw new SyncError('No se pudo verificar el espejo.');
  const root = createPathReader(clients.target, commit.tree.sha);
  const assets = await root(TARGET.prefix.slice(0, -1));
  if (!assets || assets.type !== 'tree') throw new SyncError('No se encontró la carpeta del espejo.', { permanent: true });
  const tree = await readTree(clients.target, assets.sha);
  const actual = tree.entries.filter(entry => entry.type !== 'tree');
  const wanted = new Map(job.desired.map(entry => [entry.path.slice(TARGET.prefix.length), entry]));
  const matches = actual.length === wanted.size && actual.every(entry => wanted.get(entry.path)?.sha === entry.sha
    && wanted.get(entry.path)?.mode === entry.mode);
  if (!matches) throw new SyncError(job.refRejection || 'El destino no coincide con la comparación aprobada. Revisa Sync.', { permanent: true });
  const commitUrl = `https://github.com/${TARGET.owner}/${TARGET.repository}/commit/${head}`;
  store.update(job.revision, { status: 'completed', phase: null, commit: commitUrl, completedAt: Date.now(), message: '' });
  store.setMeta('lastCompleted', { revision: job.sourceRevision, commit: commitUrl, completedAt: Date.now() });
}

export async function runMirrorStep(job, store, env) {
  const clients = { source: syncGitHub(SOURCE, env.GITHUB_TOKEN), target: syncGitHub(TARGET, env.AVATAR_SYNC_TOKEN) };
  if (job.phase === 'mirror-copy') return copy(job, clients, store);
  if (job.phase === 'mirror-publish') return publish(job, clients, store);
  if (job.phase === 'mirror-verify') return verify(job, clients, store);
  throw new SyncError('Estado del espejo no compatible.', { permanent: true });
}
