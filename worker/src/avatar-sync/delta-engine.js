import { SOURCE, TARGET, SyncError, validSha } from './config.js';
import { createPathReader } from './path-tree.js';
import { readHead, syncGitHub } from './github.js';
import { copyDelta } from './delta-copy.js';

async function targetSnapshot(target) {
  const head = await readHead(target, TARGET.branch);
  const commit = await target.request(`git/commits/${head}`);
  if (!validSha(commit.tree?.sha)) throw new SyncError('GitHub no confirmó el árbol de destino.');
  return { head, tree: commit.tree.sha, read: createPathReader(target, commit.tree.sha) };
}

async function verifySource(job, clients, store) {
  const head = await readHead(clients.source, SOURCE.branch);
  let landed = head === job.revision;
  if (!landed) {
    const compared = await clients.source.request(`compare/${job.revision}...${head}`);
    landed = ['ahead', 'identical'].includes(compared.status);
  }
  if (!landed) {
    throw new SyncError('La publicación principal aún no está confirmada. Revisa su commit antes de reintentar.', {
      permanent: Date.now() - job.createdAt > 120000, retryAfter: 30000,
    });
  }
  store.recordAliases(job.revision);
  store.update(job.revision, { phase: 'plan', status: 'ready' });
}

async function plan(job, clients, store) {
  const target = await targetSnapshot(clients.target);
  const before = createPathReader(clients.source, job.tree);
  const edits = [];
  const copied = new Set(job.copied || []);
  const wantedBlobs = new Set(job.entries.filter(entry => entry.type === 'blob' && entry.sha).map(entry => entry.sha));
  for (const entry of job.entries) {
    const path = TARGET.prefix + entry.path.slice(SOURCE.prefix.length);
    const original = await before(entry.path);
    const current = await target.read(path);
    if (current?.type === 'blob' && wantedBlobs.has(current.sha)) copied.add(current.sha);
    if (current && (current.type !== entry.type || current.mode !== entry.mode
      || (current.sha !== entry.sha && current.sha !== original?.sha))) {
      throw new SyncError(`Conflicto externo en ${path}. Se conservó el destino.`, { permanent: true });
    }
    if (current?.sha === entry.sha || (!current && entry.sha === null)) continue;
    edits.push({ path, sha: entry.sha, mode: entry.mode, type: entry.type });
  }
  store.update(job.revision, { status: 'copying', phase: edits.length ? 'copy' : 'verify', parent: target.head, baseTree: target.tree,
    edits,
    copied: [...copied], refRejection: null, candidate: null });
}

async function publish(job, clients, store) {
  if (await readHead(clients.target, TARGET.branch) !== job.parent) {
    store.update(job.revision, { phase: 'plan' }); return;
  }
  const entries = job.edits.map(entry => ({ ...entry }));
  const tree = await clients.target.request('git/trees', { method: 'POST', body: { base_tree: job.baseTree, tree: entries } });
  if (!validSha(tree.sha)) throw new SyncError('GitHub no confirmó el árbol de la operación.');
  const commit = await clients.target.request('git/commits', { method: 'POST', body: {
    message: `chore(avatars): mirror publication ${job.revision.slice(0, 12)}`, tree: tree.sha, parents: [job.parent],
  } });
  if (!validSha(commit.sha)) throw new SyncError('GitHub no confirmó el commit de la operación.');
  store.update(job.revision, { phase: 'verify', candidate: commit.sha });
  await clients.target.request(`git/refs/heads/${TARGET.branch}`, { method: 'PATCH', body: { sha: commit.sha, force: false } });
}

async function verify(job, clients, store) {
  const target = await targetSnapshot(clients.target);
  let matches = true;
  for (const entry of job.entries) {
    const current = await target.read(TARGET.prefix + entry.path.slice(SOURCE.prefix.length));
    if ((current?.sha || null) !== entry.sha) matches = false;
  }
  if (!matches) {
    if (target.head === job.candidate || job.refRejection) throw new SyncError(job.refRejection
      || 'El destino cambió después de publicar. Revisa la operación.', { permanent: true });
    store.update(job.revision, { phase: 'plan', candidate: null }); return;
  }
  const commit = `https://github.com/${TARGET.owner}/${TARGET.repository}/commit/${target.head}`;
  const completed = store.update(job.revision, { status: 'completed', phase: null,
    completedAt: Date.now(), commit, message: '', failures: 0, nextRetryAt: null });
  store.setMeta('lastCompleted', { revision: job.revision, commit, completedAt: completed.completedAt });
}

export async function runDeltaStep(job, store, env, fetchImpl = fetch) {
  const clients = { source: syncGitHub(SOURCE, env.GITHUB_TOKEN, fetchImpl), target: syncGitHub(TARGET, env.AVATAR_SYNC_TOKEN, fetchImpl) };
  if (job.phase === 'source') await verifySource(job, clients, store);
  else if (job.phase === 'plan') await plan(job, clients, store);
  else if (job.phase === 'copy') await copyDelta(job, clients, store);
  else if (job.phase === 'publish') await publish(job, clients, store);
  else if (job.phase === 'verify') await verify(job, clients, store);
  else throw new SyncError('Estado de operación no compatible.', { permanent: true });
}
