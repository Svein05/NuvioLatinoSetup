import { WorkerError } from '../middleware/http.js';
import { REGISTRY_PATH, decodeRegistry, identityIndex, legacyIdentityIndex, validateRegistry } from './registry.js';

const prefix = 'assets/profile_icons/';
function relative(path) { return path.slice(prefix.length); }

function existingAvatar(registry, index, path) {
  const avatar = index.byPath.get(relative(path));
  if (!avatar?.active || avatar.path !== relative(path)) throw new WorkerError('El registro de este avatar necesita actualizarse antes de publicar.', 409);
  return registry.avatars.find(item => item.id === avatar.id);
}

/** Registry and images share the same immutable Git tree and non-forced commit. */
export async function identityTreeEntry({ batch, client, read, entries, required }) {
  const entry = await read(REGISTRY_PATH);
  if (!entry && !required) return null;
  if (entry?.type !== 'blob' || entry.mode !== '100644') throw new WorkerError('Falta el registro de identidades; el lote se conserva sin publicar.', 503);
  const blob = await client.request(`git/blobs/${entry.sha}`);
  if (blob.sha !== entry.sha || blob.encoding !== 'base64') throw new WorkerError('GitHub devolvió un registro inválido.', 502);
  const registry = decodeRegistry(blob.content), index = identityIndex(registry);
  const legacy = legacyIdentityIndex(registry);
  const shas = new Map(entries.filter(item => item.sha).map(item => [item.path, item.sha]));
  const changedPaths = [...batch.replacedFiles.map(item => item.path), ...batch.deletedFiles, ...batch.renamedFiles.map(item => item.oldPath)];
  for (const path of changedPaths) {
    if (existingAvatar(registry, index, path).sha !== (await read(path)).sha) throw new WorkerError('El avatar cambió fuera del panel; revisa su identidad antes de publicar.', 409);
  }
  for (const file of batch.replacedFiles) existingAvatar(registry, index, file.path).sha = shas.get(file.path);
  for (const file of batch.renamedFiles) {
    const avatar = existingAvatar(registry, index, file.oldPath);
    avatar.aliases = [...new Set([...avatar.aliases, avatar.path])].filter(path => path !== relative(file.newPath));
    avatar.path = relative(file.newPath); avatar.sha = shas.get(file.newPath);
    if (!legacy.has(avatar.path)) { avatar.legacyPaths.push(avatar.path); legacy.set(avatar.path, avatar.id); }
  }
  for (const path of batch.deletedFiles) existingAvatar(registry, index, path).active = false;
  for (const file of batch.addedFiles) registry.avatars.push({ id: 'av_' + crypto.randomUUID().replaceAll('-', ''),
    path: relative(file.path), sha: shas.get(file.path), active: true, aliases: [], legacyPaths: legacy.has(relative(file.path)) ? [] : [relative(file.path)] });
  validateRegistry(registry); identityIndex(registry); legacyIdentityIndex(registry);
  const encoded = JSON.stringify(registry, null, 2) + '\n';
  if (new TextEncoder().encode(encoded).length > 1000000) throw new WorkerError('El registro de avatares supera el tamaño permitido.', 503);
  const created = await client.request('git/blobs', { method: 'POST', body: { content: encoded, encoding: 'utf-8' } });
  if (!/^[a-f0-9]{40}$/.test(created.sha || '')) throw new WorkerError('GitHub no confirmó el registro.', 502);
  return { path: REGISTRY_PATH, type: 'blob', mode: '100644', sha: created.sha };
}
