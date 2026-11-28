import { WorkerError } from '../middleware/http.js';
import { identityHash } from '../shared/identity-hash.js';
import { identityRankingKeys } from './migration.js';

// ID deduplication survives renames. Existing path-based votes retain their remaining 24-hour lock.
export const RECORD_IDENTITY_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {'inactive', '0'} end
local rankType = redis.call('TYPE', KEYS[2]).ok
local dailyType = redis.call('TYPE', KEYS[4]).ok
if (rankType ~= 'none' and rankType ~= 'zset') or (dailyType ~= 'none' and dailyType ~= 'string') then return {'invalid', '0'} end
local previous = tonumber(redis.call('ZSCORE', KEYS[2], ARGV[1]) or '0')
local daily = tonumber(redis.call('GET', KEYS[4]) or '0')
if not daily or daily < 0 or daily ~= math.floor(daily) or previous < 0 or previous ~= math.floor(previous) or previous >= 9007199254740991 then return {'invalid', '0'} end
for i = 3, #KEYS do
  if i ~= 4 and redis.call('EXISTS', KEYS[i]) == 1 then return {'duplicate', tostring(previous)} end
end
if daily >= 100 then return {'limited', tostring(previous)} end
local score = redis.call('ZINCRBY', KEYS[2], 1, ARGV[1])
redis.call('SET', KEYS[3], '1', 'EX', 86400)
redis.call('INCR', KEYS[4])
if daily == 0 then redis.call('EXPIRE', KEYS[4], 172800) end
return {'recorded', score}
`;

export async function identityVoteCommand(userId, avatar, environment, now = Date.now()) {
  const user = await identityHash(userId), suffix = environment === 'production' ? '' : ':testing';
  const paths = [...new Set(avatar.legacyPaths)];
  const legacyVotes = await Promise.all(paths.map(async path => `avatar_rank_vote:${user}:${await identityHash(path)}${suffix}`));
  const [, ranks, , , , ready] = identityRankingKeys(environment);
  const keys = [ready, ranks, `avatar_rank_vote:v2:${user}:${avatar.id}${suffix}`,
    `avatar_rank_daily:${user}:${Math.floor(now / 86400000)}${suffix}`, ...legacyVotes];
  return ['EVAL', RECORD_IDENTITY_SCRIPT, keys.length, ...keys, avatar.id];
}

export function confirmedIdentityVote(result, id) {
  if (!Array.isArray(result) || !['recorded', 'duplicate', 'limited'].includes(result[0])
    || !Number.isSafeInteger(Number(result[1])) || Number(result[1]) < 0) throw new WorkerError('No se pudo confirmar el uso del avatar.', 503, 'unknown');
  return { status: result[0], score: Number(result[1]), id };
}
