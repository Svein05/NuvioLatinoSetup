import { WorkerError } from '../middleware/http.js';
import { avatarRankingKey } from '../services/avatar-ranking.js';
export const REGISTRY_PATH = 'assets/avatar-identities.json';
export const validAvatarId = value => typeof value === 'string' && /^av_[a-f0-9]{32}$/.test(value);
export function validateRegistry(value) {
  if (value?.version !== 1 || !Array.isArray(value.avatars) || value.avatars.length > 10000) throw new WorkerError('Registro de avatares inválido.', 503);
  const ids = new Set(), paths = new Set();
  for (const avatar of value.avatars) {
    if (!avatar || !validAvatarId(avatar.id) || ids.has(avatar.id) || typeof avatar.active !== 'boolean'
      || !/^[a-f0-9]{40}$/.test(avatar.sha || '') || !Array.isArray(avatar.aliases) || avatar.aliases.length > 1000
      || !Array.isArray(avatar.legacyPaths) || avatar.legacyPaths.length > 1000) throw new WorkerError('Identidad de avatar inválida.', 503);
    avatarRankingKey(avatar.path); avatar.aliases.forEach(avatarRankingKey); avatar.legacyPaths.forEach(avatarRankingKey); ids.add(avatar.id);
    if (avatar.active && paths.has(avatar.path)) throw new WorkerError('El registro contiene rutas activas duplicadas.', 503);
    if (avatar.active) paths.add(avatar.path);
  }
  return value;
}
export function identityIndex(registry) {
  const byId = new Map(), byPath = new Map();
  for (const avatar of registry.avatars) {
    byId.set(avatar.id, avatar);
    for (const path of [avatar.path, ...avatar.aliases]) {
      const existing = byPath.get(path);
      if (existing && existing.id !== avatar.id && existing.active && avatar.active
        && !registry.avatars.some(item => item.active && item.path === path)) throw new WorkerError('Una ruta histórica identifica más de un avatar.', 503);
      if (!existing) byPath.set(path, avatar);
    }
  }
  for (const avatar of registry.avatars.filter(item => item.active)) byPath.set(avatar.path, avatar);
  return { byId, byPath };
}

// Legacy ownership is fixed at bootstrap; reusing a deleted filename must not inherit its votes.
export function legacyIdentityIndex(registry) {
  const paths = new Map();
  for (const avatar of registry.avatars) for (const path of avatar.legacyPaths) {
    if (paths.has(path) && paths.get(path) !== avatar.id) throw new WorkerError('Contadores históricos ambiguos.', 503);
    paths.set(path, avatar.id);
  }
  return paths;
}
export function decodeRegistry(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 1400000) throw new WorkerError('El registro supera el tamaño permitido.', 503);
  try {
    const registry = validateRegistry(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded.replace(/\s/g, '')), char => char.charCodeAt(0)))));
    identityIndex(registry); legacyIdentityIndex(registry);
    return registry;
  }
  catch (error) { if (error instanceof WorkerError) throw error; throw new WorkerError('No se pudo leer el registro de avatares.', 503); }
}
