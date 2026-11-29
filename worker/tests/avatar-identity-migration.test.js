import { expect, it } from 'vitest';
import { createLuaRedis } from './support/lua-redis.js';
import { identityRankingKeys, prepareIdentityMigration, runIdentityMigration } from '../src/avatar-identities/migration.js';
import { identityVoteCommand } from '../src/avatar-identities/votes.js';
import { avatarVoteCommand } from '../src/services/avatar-ranking.js';

const id = 'av_' + '1'.repeat(32), path = 'Style/New Collection/Hero.webp', alias = 'Style/Old Collection/Hero.webp';
const avatar = { id, path, sha: 'a'.repeat(40), active: true, aliases: [alias], legacyPaths: [alias, path] };
const source = () => ({ registrySha: 'b'.repeat(40), registry: { version: 1, avatars: [structuredClone(avatar)] } });
const prepared = (r, s = source(), environment = 'production') => prepareIdentityMigration(r.redis, s, environment);
async function migrate(r, s = source(), environment = 'production') {
  return runIdentityMigration(r.redis, await prepared(r, s, environment), 'apply');
}

it('backs up every historical member, merges aliases and preserves the complete total exactly once', async () => {
  const r = createLuaRedis(), [old, ranks, , , backup] = identityRankingKeys('production');
  for (let index = 0; index < 45; index++) r.call(['ZADD', old, index + 1, `Unknown/Avatar${index}.webp`]);
  r.call(['ZADD', old, 4, alias]); r.call(['ZADD', old, 2, path]);
  const initial = r.snapshot(), plan = await prepared(r);
  expect(plan.unresolved).toHaveLength(45);
  expect(await runIdentityMigration(r.redis, plan, 'preview')).toMatchObject({ totalUsage: 1041, activated: false });
  expect(r.snapshot()).toBe(initial);
  expect(await runIdentityMigration(r.redis, plan, 'apply')).toMatchObject({ totalUsage: 1041, legacyUsage: 1041, activated: true });
  expect(r.call(['ZSCORE', ranks, id])).toBe('6');
  const saved = r.call(['GET', backup]);
  expect(JSON.parse(saved).legacy).toHaveLength(94);
  expect(r.call(['TTL', backup])).toBe(-1);
  expect(await migrate(r)).toMatchObject({ totalUsage: 1041 });
  expect(r.call(['GET', backup])).toBe(saved);
  expect(r.call(['ZSCORE', old, alias])).toBe('4');
});

it('recovers an uncertain apply response without double imports and folds only late legacy deltas', async () => {
  const r = createLuaRedis(), [old, ranks] = identityRankingKeys('production');
  r.call(['ZADD', old, 4, alias]);
  const plan = await prepared(r);
  let disconnect = true;
  const uncertain = async command => { const result = await r.redis(command); if (disconnect) { disconnect = false; throw new Error('lost response'); } return result; };
  await expect(runIdentityMigration(uncertain, plan, 'apply')).rejects.toThrow('lost response');
  expect(await runIdentityMigration(r.redis, plan, 'apply')).toMatchObject({ totalUsage: 4 });
  expect((await r.redis(await identityVoteCommand('user-a', avatar, 'production')))[0]).toBe('recorded');
  r.call(['ZINCRBY', old, 1, alias]);
  expect(await runIdentityMigration(r.redis, await prepared(r))).toMatchObject({ totalUsage: 6 });
  expect(await runIdentityMigration(r.redis, await prepared(r))).toMatchObject({ totalUsage: 6 });
  expect(r.call(['ZSCORE', ranks, id])).toBe('6');
});

it('serializes competing migration attempts without overwriting newer usage', async () => {
  const r = createLuaRedis(), [old, ranks] = identityRankingKeys('production');
  r.call(['ZADD', old, 4, alias]);
  const plan = await prepared(r);
  await Promise.all([runIdentityMigration(r.redis, plan, 'apply'), runIdentityMigration(r.redis, plan, 'apply')]);
  expect(r.call(['ZSCORE', ranks, id])).toBe('4');
  const stale = await prepared(r); r.call(['ZINCRBY', old, 1, alias]);
  const snapshot = r.snapshot();
  await expect(runIdentityMigration(r.redis, stale, 'apply')).rejects.toMatchObject({ status: 409 });
  expect(r.snapshot()).toBe(snapshot);
});

it('transfers unresolved imported usage when an explicit identity becomes available without changing the total', async () => {
  const r = createLuaRedis(), [old, ranks] = identityRankingKeys('production');
  const missing = 'Style/Historic/Hero.webp';
  r.call(['ZADD', old, 7, missing]); await migrate(r);
  const orphan = r.call(['ZRANGE', ranks, 0, -1])[0];
  expect(orphan).toMatch(/^legacy_/);
  const next = source(); next.registry.avatars[0].legacyPaths.push(missing);
  expect(await migrate(r, next)).toMatchObject({ totalUsage: 7 });
  expect(r.call(['ZSCORE', ranks, orphan])).toBe(false);
  expect(r.call(['ZSCORE', ranks, id])).toBe('7');
  expect(await migrate(r, next)).toMatchObject({ totalUsage: 7 });
});

it.each(['delete', 'reduce'])('halts a legacy %s without changing any v2 record or backup', async action => {
  const r = createLuaRedis(), [old] = identityRankingKeys('production');
  r.call(['ZADD', old, 4, alias]); await migrate(r);
  r.call(action === 'delete' ? ['ZREM', old, alias] : ['ZADD', old, 3, alias]);
  const snapshot = r.snapshot();
  await expect(runIdentityMigration(r.redis, await prepared(r))).rejects.toMatchObject({ status: 409 });
  expect(r.snapshot()).toBe(snapshot);
});

it.each([1, 2, 3, 4, 5])('validates Redis key type %i before making any changes', async index => {
  const r = createLuaRedis(), keys = identityRankingKeys('production');
  r.call(['ZADD', keys[0], 4, alias]);
  r.call(index < 4 ? ['SET', keys[index], 'bad type'] : ['ZADD', keys[index], 1, 'wrong']);
  const snapshot = r.snapshot();
  await expect(runIdentityMigration(r.redis, await prepared(r), 'apply')).rejects.toThrow();
  expect(r.snapshot()).toBe(snapshot);
});

it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects an invalid legacy score %s before import', async score => {
  const r = createLuaRedis(), [old] = identityRankingKeys('production');
  r.call(['ZADD', old, score, alias]); const snapshot = r.snapshot();
  await expect(prepared(r)).rejects.toThrow(); expect(r.snapshot()).toBe(snapshot);
});

it('rejects aggregate overflow and missing activation/backup or inconsistent import state without writes', async () => {
  const r = createLuaRedis(), keys = identityRankingKeys('production');
  r.call(['ZADD', keys[0], Number.MAX_SAFE_INTEGER, alias]); r.call(['ZADD', keys[0], 1, path]);
  let snapshot = r.snapshot();
  await expect(migrate(r)).rejects.toThrow(); expect(r.snapshot()).toBe(snapshot);
  r.call(['ZADD', keys[0], 2, alias]);
  await expect(runIdentityMigration(r.redis, await prepared(r))).rejects.toMatchObject({ status: 409 });
  await migrate(r); r.call(['DEL', keys[4]]); snapshot = r.snapshot();
  await expect(migrate(r)).rejects.toThrow(); expect(r.snapshot()).toBe(snapshot);
});

it('preserves the largest safe integer without Lua tostring rounding the confirmed migration total', async () => {
  const r = createLuaRedis(), [old, ranks] = identityRankingKeys('production');
  r.call(['ZADD', old, Number.MAX_SAFE_INTEGER, alias]);
  expect(await migrate(r)).toMatchObject({ totalUsage: Number.MAX_SAFE_INTEGER });
  expect(r.call(['ZSCORE', ranks, id])).toBe(String(Number.MAX_SAFE_INTEGER));
});

it('preserves retired history and the original owner when a path is reused by a new identity', async () => {
  const r = createLuaRedis(), [old, ranks] = identityRankingKeys('production');
  r.call(['ZADD', old, 4, alias]); await migrate(r);
  const next = source(); next.registry.avatars[0].active = false;
  const replacement = { ...avatar, id: 'av_' + '2'.repeat(32), path: alias, aliases: [], legacyPaths: [] };
  next.registry.avatars.push(replacement);
  expect((await r.redis(await identityVoteCommand('user-a', replacement, 'production')))[0]).toBe('recorded');
  expect(await migrate(r, next)).toMatchObject({ totalUsage: 5 });
  expect(r.call(['ZSCORE', ranks, id])).toBe('4');
  expect(r.call(['ZSCORE', ranks, replacement.id])).toBe('1');
});

it('deduplicates by ID across renames and retries while isolating accounts and testing', async () => {
  const r = createLuaRedis(); await migrate(r); await migrate(r, source(), 'testing');
  const command = await identityVoteCommand('user-a', avatar, 'production', 1000);
  expect(await r.redis(command)).toEqual(['recorded', '1']);
  const renamed = { ...avatar, path: 'Style/Moved/Hero.webp', aliases: [path, alias] };
  expect(await r.redis(await identityVoteCommand('user-a', renamed, 'production', 2000))).toEqual(['duplicate', '1']);
  expect(await r.redis(await identityVoteCommand('user-b', avatar, 'production', 2000))).toEqual(['recorded', '2']);
  expect(await r.redis(await identityVoteCommand('user-a', avatar, 'testing', 2000))).toEqual(['recorded', '1']);
  expect(command.join(' ')).not.toContain('user-a');
  r.advance(86400001);
  expect((await r.redis(command))[0]).toBe('recorded');
});

it('respects the remaining legacy vote TTL and the existing account daily limit', async () => {
  const r = createLuaRedis(); await migrate(r);
  const legacy = await avatarVoteCommand('user-a', alias, 1000);
  r.call(['SET', legacy[4], '1', 'EX', 60]);
  const command = await identityVoteCommand('user-a', avatar, 'production', 1000);
  expect(await r.redis(command)).toEqual(['duplicate', '0']);
  r.advance(60001); expect(await r.redis(command)).toEqual(['recorded', '1']);
  r.call(['SET', command[6], '100']);
  const other = { ...avatar, id: 'av_' + '3'.repeat(32), legacyPaths: [] };
  expect(await r.redis(await identityVoteCommand('user-a', other, 'production', 1000))).toEqual(['limited', '0']);
});
