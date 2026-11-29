import { WorkerError } from '../middleware/http.js';
import { createPathReader } from '../avatar-sync/path-tree.js';
import { identityTreeEntry } from '../avatar-identities/publication.js';

function blobEntry(path, sha) { return { path, mode: '100644', type: 'blob', sha }; }

function requireSha(value) {
  if (typeof value !== 'string' || !value) throw new WorkerError('GitHub no confirmó el identificador del recurso.', 502);
  return value;
}

async function validateSourcePaths(batch, client, tree) {
  const read = createPathReader(client, tree, true);
  const exact = createPathReader(client, tree);
  try {
    for (const file of batch.addedFiles) {
      if (await read(file.path)) throw new WorkerError(`Ya existe ${file.path}. Usa reemplazar.`, 409);
    }
    for (const file of batch.renamedFiles) {
      const caseOnly = file.newPath.normalize('NFC').toLowerCase() === file.oldPath.normalize('NFC').toLowerCase();
      if (file.newPath !== file.oldPath && await (caseOnly ? exact : read)(file.newPath)) throw new WorkerError('El nombre nuevo ya está ocupado.', 409);
    }
    for (const path of [...batch.replacedFiles.map(file => file.path), ...batch.deletedFiles, ...batch.renamedFiles.map(file => file.oldPath)]) {
      const entry = await read(path);
      if (!entry || entry.type !== 'blob' || entry.mode !== '100644') throw new WorkerError('Un icono cambió o ya no existe. Actualiza el catálogo.', 409);
    }
  } catch (error) {
    if (error instanceof WorkerError) throw error;
    throw new WorkerError(error.message || 'No se pudieron verificar las rutas del lote.', 409, 'failed');
  }
  return read;
}

async function uploadBlob(client, content) {
  const blob = await client.request('git/blobs', { method: 'POST', body: { content, encoding: 'base64' } });
  return requireSha(blob.sha);
}

async function renamedEntries(client, file, read) {
  let sha;
  if (file.newBase64) sha = await uploadBlob(client, file.newBase64);
  else {
    const data = await read(file.oldPath);
    sha = requireSha(data.sha);
  }
  const entries = [blobEntry(file.newPath, sha)];
  if (file.oldPath !== file.newPath) entries.push(blobEntry(file.oldPath, null));
  return entries;
}

async function treeEntries(batch, client, read) {
  const entries = [];
  for (const file of [...batch.addedFiles, ...batch.replacedFiles]) {
    entries.push(blobEntry(file.path, await uploadBlob(client, file.base64)));
  }
  for (const file of batch.renamedFiles) entries.push(...await renamedEntries(client, file, read));
  entries.push(...batch.deletedFiles.map(path => blobEntry(path, null)));
  return entries;
}

/** Publish one non-forced reference update; failed/unknown writes never trigger a second attempt. */
export async function publishAvatars(batch, client, lifecycle = {}) {
  const reference = await client.request(`git/ref/heads/${encodeURIComponent(client.branch)}`);
  const parent = requireSha(reference.object?.sha);
  if (batch.expectedRevision && batch.expectedRevision !== parent) {
    throw new WorkerError('El repositorio cambió desde que preparaste el lote. Actualiza y revisa los cambios antes de publicar.', 409, 'failed');
  }
  const commit = await client.request(`git/commits/${parent}`);
  const baseTree = requireSha(commit.tree?.sha);
  const read = await validateSourcePaths(batch, client, baseTree);
  const entries = await treeEntries(batch, client, read);
  const identity = await identityTreeEntry({ batch, client, read, entries, required: lifecycle.requireIdentities === true });
  const tree = await client.request('git/trees', { method: 'POST', body: { base_tree: baseTree, tree: identity ? [...entries, identity] : entries } });
  const message = batch.customCommitMessage || `feat(avatars): save modder changes (${entries.length} files staged)`;
  const created = await client.request('git/commits', { method: 'POST', body: {
    message: message + (batch.skipCi ? ' [skip ci]' : ''), tree: requireSha(tree.sha), parents: [parent],
  } });
  const sha = requireSha(created.sha);
  // Persist a small outbox record before the only externally visible source write.
  await lifecycle.prepared?.({ revision: sha, parent, tree: baseTree, entries,
    renames: batch.renamedFiles.map(file => ({ from: file.oldPath, to: file.newPath, prefix: false })) });
  let updated;
  try {
    updated = await client.request(`git/refs/heads/${encodeURIComponent(client.branch)}`, {
      method: 'PATCH', body: { sha, force: false },
    });
  } catch (error) {
    if (error.outcome === 'failed') {
      try { await lifecycle.rejected?.(sha); } catch { /* The durable verifier retains unknown operations. */ }
    }
    throw error;
  }
  if (updated.object?.sha !== sha) throw new WorkerError('No se pudo confirmar la actualización de la rama.', 502, 'unknown');
  try { await lifecycle.confirmed?.(sha); }
  catch { console.warn('Avatar outbox confirmation deferred; the prepared operation remains recoverable.'); }
  return { success: true, commit: `https://github.com/${client.owner}/${client.repository}/commit/${sha}`, count: entries.length };
}
