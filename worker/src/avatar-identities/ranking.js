import { WorkerError, json, readJson } from '../middleware/http.js';
import { authenticatedNuvioUser } from '../middleware/nuvio-user.js';
import { avatarRedis } from '../integrations/avatar-redis.js';
import { avatarRankingKey } from '../services/avatar-ranking.js';
import { identityIndex, legacyIdentityIndex } from './registry.js';
import { readIdentitySource } from './source.js';
import { identityRankingKeys, legacyPairs, runIdentityMigration } from './migration.js';
import { identityVoteCommand, confirmedIdentityVote } from './votes.js';

function resolvedRanking(raw, registry, limit) {
  const { byId } = identityIndex(registry), items = [];
  let totalUsage = 0, retiredUsage = 0, unresolvedUsage = 0;
  for (const { path: id, score } of legacyPairs(raw)) {
    const avatar = byId.get(id);
    totalUsage += score;
    if (!avatar) unresolvedUsage += score;
    else if (!avatar.active) retiredUsage += score;
    else items.push({ id, key: avatar.path, score });
  }
  if (!Number.isSafeInteger(totalUsage)) throw new WorkerError('Total de ranking inválido.', 502);
  return { items: items.slice(0, limit), totalUsage, retiredUsage, unresolvedUsage };
}

async function readRanking(redis, source, environment, limit) {
  // Import only unconsumed legacy deltas, including in-flight votes from the previous Worker.
  // No repository enumeration or mirror reconciliation is involved.
  const prepared = { source, keys: identityRankingKeys(environment), mapping: Object.fromEntries(legacyIdentityIndex(source.registry)) };
  const { ranks } = await runIdentityMigration(redis, prepared);
  return json({ ...resolvedRanking(ranks, source.registry, limit), environment });
}

async function recordUsage(request, env, fetchImpl, environment) {
  const payload = await readJson(request, 2048);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => key !== 'key')) throw new WorkerError('Cuerpo de uso inválido.');
  const key = avatarRankingKey(payload.key);
  const user = await authenticatedNuvioUser(request, env, fetchImpl);
  const redis = avatarRedis(env, fetchImpl);
  // A confirmed profile write is rare: resolve the current source to reject recently retired IDs.
  const source = await readIdentitySource(env, fetchImpl, { force: true });
  const avatar = identityIndex(source.registry).byPath.get(key);
  if (!avatar?.active) throw new WorkerError('El avatar ya no está disponible en el catálogo.', 404);
  const result = confirmedIdentityVote(await redis(await identityVoteCommand(user, avatar, environment), { write: true }), avatar.id);
  return result.status === 'limited' ? json({ error: 'Límite diario de usos alcanzado.' }, 429) : json(result);
}

export async function identityRankingRoute(request, env, fetchImpl, environment) {
  const url = new URL(request.url), reading = url.pathname.endsWith('/ranking');
  const limit = Number(url.searchParams.get('limit') ?? 8);
  if (reading && (!Number.isInteger(limit) || limit < 1 || limit > 32)) throw new WorkerError('Límite de ranking inválido.');
  if (!reading) return recordUsage(request, env, fetchImpl, environment);
  const redis = avatarRedis(env, fetchImpl), source = await readIdentitySource(env, fetchImpl);
  return readRanking(redis, source, environment, limit);
}
