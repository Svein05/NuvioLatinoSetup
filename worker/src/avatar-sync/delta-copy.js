import { SyncError, validSha } from './config.js';
import { readBlob, readTree } from './github.js';

/** Collection renames copy only that subtree, not either repository's full catalog. */
async function treeCopies(job, clients, store) {
  if (job.treeCopies) return job.treeCopies;
  const trees = [];
  for (const entry of job.edits.filter(item => item.type === 'tree' && item.sha)) {
    if (trees.some(tree => tree.sha === entry.sha)) continue;
    const result = await readTree(clients.source, entry.sha);
    const files = result.entries.filter(item => item.type !== 'tree');
    if (!files.length || files.length > 10000 || files.some(item => item.type !== 'blob'
      || !['100644', '100755'].includes(item.mode) || !validSha(item.sha))) {
      throw new SyncError('La colección contiene archivos no compatibles con la sincronización.', { permanent: true });
    }
    trees.push({ sha: entry.sha, files });
  }
  if (new TextEncoder().encode(JSON.stringify(trees)).byteLength > 1000000) {
    throw new SyncError('La colección supera el tamaño de una operación. Revisa el espejo manual.', { permanent: true });
  }
  store.update(job.revision, { treeCopies: trees });
  return trees;
}

export async function copyDelta(job, clients, store) {
  const trees = await treeCopies(job, clients, store);
  const done = new Set(job.copied);
  const blobs = [...job.edits.filter(entry => entry.type === 'blob' && entry.sha), ...trees.flatMap(tree => tree.files)];
  const pending = [...new Map(blobs.filter(entry => !done.has(entry.sha)).map(entry => [entry.sha, entry])).values()];
  for (const entry of pending.slice(0, 3)) {
    const content = await readBlob(clients.source, entry.sha);
    const copied = await clients.target.request('git/blobs', { method: 'POST', body: { content, encoding: 'base64' } });
    if (copied.sha !== entry.sha) throw new SyncError('El archivo copiado no coincide con el origen.', { permanent: true });
    done.add(entry.sha);
    store.update(job.revision, { copied: [...done] });
  }
  if (pending.length > 3) return;
  const tree = trees.find(entry => !done.has(entry.sha));
  if (tree) {
    const created = await clients.target.request('git/trees', { method: 'POST', body: {
      tree: tree.files.map(({ path, sha, mode }) => ({ path, sha, mode, type: 'blob' })),
    } });
    if (created.sha !== tree.sha) throw new SyncError('La colección copiada no coincide con el origen.', { permanent: true });
    done.add(tree.sha);
    store.update(job.revision, { copied: [...done] });
  }
  if (trees.every(entry => done.has(entry.sha))) store.update(job.revision, { phase: 'publish' });
}
