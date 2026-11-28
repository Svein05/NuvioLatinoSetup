import { MANIFEST_PATH, SOURCE, TARGET, SyncError, validSha } from './config.js';
import { readBlob, readHead, readTree, syncGitHub } from './github.js';
import { readManifest, manifestContent } from './manifest.js';
import { planChanges, sourceFiles } from './plan.js';

function complete(store, revision, head) {
  store.patch({ phase: null, status: store.read().checkRequested ? 'pending' : 'completed', sourceRevision: revision, destinationRevision: head,
    completedAt: Date.now(), failures: 0, nextRetryAt: null, message: '', candidate: null, refRejection: null });
}

async function prepare(store, clients) {
  const previous = store.read();
  store.patch({ checkRequested: false, status: 'syncing', message: '' });
  const revision = await readHead(clients.source, SOURCE.branch);
  const head = await readHead(clients.target, TARGET.branch);
  if (previous.sourceRevision === revision && previous.destinationRevision === head) {
    complete(store, revision, head); return;
  }
  const source = await readTree(clients.source, revision);
  const target = await readTree(clients.target, head);
  const manifest = await readManifest(clients.target, target);
  if (previous.sourceRevision && !manifest) {
    throw new SyncError('Se eliminó el registro del destino; restaúralo antes de reintentar.', { permanent: true });
  }
  const files = sourceFiles(source);
  const edits = planChanges(files, target, manifest);
  if (!edits.length && manifest?.sourceRevision === revision) { complete(store, revision, head); return; }
  store.plan(files, edits, { phase: 'transfer', status: 'syncing', jobRevision: revision,
    parent: head, candidate: null, refRejection: null, failures: 0, nextRetryAt: null });
}

async function transfer(store, clients) {
  for (const entry of store.pending()) {
    const content = await readBlob(clients.source, entry.sha);
    const blob = await clients.target.request('git/blobs', { method: 'POST', body: { content, encoding: 'base64' } });
    if (blob.sha !== entry.sha) throw new SyncError('El archivo copiado no coincide con el original.', { permanent: true });
    store.ready(entry.path);
  }
  if (!store.pending().length) store.patch({ phase: 'publish', failures: 0 });
}

async function publish(store, clients) {
  const state = store.read();
  if (await readHead(clients.source, SOURCE.branch) !== state.jobRevision
    || await readHead(clients.target, TARGET.branch) !== state.parent) {
    store.patch({ phase: null, checkRequested: true }); return;
  }
  const tree = store.edits().map(entry => ({ ...entry, mode: '100644', type: 'blob' }));
  tree.push({ path: MANIFEST_PATH, mode: '100644', type: 'blob', content: manifestContent(state.jobRevision, store.files()) });
  // GitHub tree reads can echo a commit SHA. Resolve the canonical tree from its commit.
  const parent = await clients.target.request(`git/commits/${state.parent}`);
  if (!validSha(parent.tree?.sha)) throw new SyncError('GitHub no confirmó el árbol base del destino.');
  const createdTree = await clients.target.request('git/trees', { method: 'POST', body: { base_tree: parent.tree.sha, tree } });
  if (!validSha(createdTree.sha)) throw new SyncError('GitHub no confirmó el árbol de destino.');
  const commit = await clients.target.request('git/commits', { method: 'POST', body: {
    message: `chore(avatars): sync Nuvio avatars ${state.jobRevision.slice(0, 12)}`,
    tree: createdTree.sha, parents: [state.parent],
  } });
  if (!validSha(commit.sha)) throw new SyncError('GitHub no confirmó el commit de destino.');
  // Persist before moving the ref: recovery must verify, never replay an uncertain update.
  store.patch({ phase: 'verify', candidate: commit.sha });
  await clients.target.request(`git/refs/heads/${TARGET.branch}`, { method: 'PATCH', body: { sha: commit.sha, force: false } });
}

async function verify(store, clients) {
  const state = store.read();
  const head = await readHead(clients.target, TARGET.branch);
  const target = await readTree(clients.target, head);
  const manifest = await readManifest(clients.target, target);
  const files = store.files();
  const paths = new Map(target.entries.map(entry => [entry.path, entry]));
  const matches = manifest?.sourceRevision === state.jobRevision
    && Object.keys(manifest.files).length === files.length
    && files.every(file => manifest.files[file.path] === file.sha && paths.get(file.path)?.sha === file.sha)
    && store.edits().filter(entry => entry.sha === null).every(entry => !paths.has(entry.path));
  if (matches) {
    if (await readHead(clients.source, SOURCE.branch) !== state.jobRevision) store.patch({ checkRequested: true });
    complete(store, state.jobRevision, head); return;
  }
  if (state.refRejection && head === state.parent) {
    throw new SyncError(state.refRejection, { permanent: true });
  }
  if (head === state.candidate) throw new SyncError('El destino no coincide con la copia publicada; requiere revisión.', { permanent: true });
  // The branch moved or the uncertain update did not land. Reconcile from its current tree.
  store.patch({ phase: null, checkRequested: true, candidate: null, refRejection: null });
}

export async function runSyncStep(store, env, fetchImpl = fetch) {
  const clients = { source: syncGitHub(SOURCE, env.GITHUB_TOKEN, fetchImpl),
    target: syncGitHub(TARGET, env.AVATAR_SYNC_TOKEN, fetchImpl) };
  const phase = store.read().phase;
  if (phase === 'transfer') await transfer(store, clients);
  else if (phase === 'publish') await publish(store, clients);
  else if (phase === 'verify') await verify(store, clients);
  else await prepare(store, clients);
}
