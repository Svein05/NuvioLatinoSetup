import { WorkerError } from '../middleware/http.js';
import { identityHash } from '../shared/identity-hash.js';
import { legacyIdentityIndex } from './registry.js';
import { MIGRATE_RANKING_SCRIPT } from './migration-script.js';

export function identityRankingKeys(environment) {
  const legacy = environment === 'production' ? 'avatar_ranks' : 'avatar_ranks:testing';
  const ranks = legacy + ':v2';
  return [legacy, ranks, ranks + ':imported', ranks + ':owners', ranks + ':backup', ranks + ':ready'];
}

export function legacyPairs(raw) {
  if (!Array.isArray(raw) || raw.length % 2 || raw.length > 40000) throw new WorkerError('Historial de usos inválido o demasiado grande.', 503);
  const pairs = [];
  for (let index = 0; index < raw.length; index += 2) {
    const path = raw[index], score = Number(raw[index + 1]);
    if (typeof path !== 'string' || path.length > 2048 || !['string', 'number'].includes(typeof raw[index + 1])
      || String(raw[index + 1]).trim() === '' || !Number.isSafeInteger(score) || score < 0) throw new WorkerError('Historial de usos inválido.', 503);
    pairs.push({ path, score });
  }
  return pairs;
}

export async function prepareIdentityMigration(redis, source, environment) {
  const keys = identityRankingKeys(environment);
  const count = await redis(['ZCARD', keys[0]]);
  if (!Number.isSafeInteger(Number(count)) || Number(count) > 10000 || Number(count) < 0) throw new WorkerError('Historial de usos demasiado grande.', 503);
  const raw = await redis(['ZRANGE', keys[0], 0, -1, 'WITHSCORES']);
  const pairs = legacyPairs(raw), known = legacyIdentityIndex(source.registry), mapping = Object.fromEntries(known);
  const unresolved = pairs.filter(pair => !known.has(pair.path));
  const fingerprint = await identityHash(JSON.stringify({ registry: source.registrySha, raw }));
  return { keys, raw, mapping, unresolved, fingerprint, source };
}

export async function runIdentityMigration(redis, prepared, mode = 'refresh') {
  const result = await redis(['EVAL', MIGRATE_RANKING_SCRIPT, prepared.keys.length, ...prepared.keys,
    JSON.stringify(prepared.raw || []), JSON.stringify(prepared.mapping), mode, prepared.source.registrySha, new Date().toISOString()],
  { write: mode !== 'preview' });
  if (!Array.isArray(result) || !['completed', 'preview'].includes(result[0])) {
    const reason = result?.[1];
    const message = reason === 'inactive' ? 'La migración de usos aún no está activada.'
      : reason === 'stale' ? 'Los usos cambiaron durante la revisión; vuelve a consultar.'
        : 'El historial de usos requiere revisión; sus datos se conservaron.';
    throw new WorkerError(message, ['inactive', 'stale', 'legacy_modified'].includes(reason) ? 409 : 503);
  }
  const totalUsage = Number(result[1]), legacyUsage = Number(result[2]);
  if (!Number.isSafeInteger(totalUsage) || totalUsage < 0 || !Number.isSafeInteger(legacyUsage) || legacyUsage < 0) throw new WorkerError('Total de migración inválido.', 502, mode === 'preview' ? 'failed' : 'unknown');
  return { status: result[0], totalUsage, legacyUsage, activated: Boolean(result[3]), backupKey: prepared.keys[4],
    ...(mode === 'refresh' ? { ranks: result[4] } : {}) };
}
