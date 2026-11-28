import { avatarPath, MANIFEST_PATH, sourceIdentity, SyncError, validSha } from './config.js';
import { readBlob } from './github.js';

export function decodeManifest(content) {
  let manifest;
  try {
    const bytes = Uint8Array.from(atob(content), value => value.charCodeAt(0));
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { throw new SyncError('El registro de avatares administrados es inválido.', { permanent: true }); }
  if (manifest?.version !== 1 || manifest.source !== sourceIdentity() || !validSha(manifest.sourceRevision)
    || !manifest.files || Array.isArray(manifest.files) || typeof manifest.files !== 'object'
    || !Object.entries(manifest.files).every(([path, sha]) => avatarPath(path) && validSha(sha))) {
    throw new SyncError('El registro de sincronización no pertenece a este origen o contiene rutas inválidas.', { permanent: true });
  }
  return manifest;
}

export async function readManifest(client, tree) {
  const entry = tree.entries.find(item => item.path === MANIFEST_PATH);
  if (!entry) return null;
  if (entry.type !== 'blob' || entry.mode !== '100644' || !validSha(entry.sha)) {
    throw new SyncError('El registro de sincronización está ocupado por otro tipo de archivo.', { permanent: true });
  }
  return decodeManifest(await readBlob(client, entry.sha));
}

export function manifestContent(revision, files) {
  return JSON.stringify({ version: 1, source: sourceIdentity(), sourceRevision: revision,
    files: Object.fromEntries(files.map(({ path, sha }) => [path, sha])) }, null, 2) + '\n';
}
