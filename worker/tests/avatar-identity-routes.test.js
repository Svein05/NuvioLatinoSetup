import { expect, it, vi } from 'vitest';
import { createWorker } from '../src/index.js';
import { createSyntheticGitHub, blobHash, syncEnv } from './support/avatar-sync-github.js';
import { createLuaRedis } from './support/lua-redis.js';
import { REGISTRY_PATH } from '../src/avatar-identities/registry.js';
import { prepareIdentityMigration, runIdentityMigration, identityRankingKeys } from '../src/avatar-identities/migration.js';

const image = 'RIFF0000WEBPinitial', id = 'av_' + '1'.repeat(32);
const path = 'Style/Los 4 Fantasticos: Primeros Pasos/Hero.webp', alias = 'Style/Old/Hero.webp';
const baseAvatar = () => ({ id, path, sha: blobHash(image), active: true, aliases: [alias], legacyPaths: [alias, path] });
const request = (route, body, { origin = 'https://guia.lat-add.com', token = true } = {}) => new Request('https://worker.invalid/api/avatars/' + route, {
  method: body === undefined ? 'GET' : 'POST', headers: { Origin: origin, ...(token ? { Authorization: 'Bearer synthetic-user-token' } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function fixture(avatars = [baseAvatar()]) {
  const registry = { version: 1, avatars }, encoded = JSON.stringify(registry), r = createLuaRedis();
  const files = { [REGISTRY_PATH]: encoded, ...Object.fromEntries(avatars.filter(item => item.active).map(item => ['assets/profile_icons/' + item.path, image])) };
  const server = createSyntheticGitHub({ source: files }), cache = new Map();
  const env = { ...syncEnv, AVATAR_IDENTITIES_MODE: 'stable', AVATAR_REDIS_URL: 'https://synthetic.upstash.io',
    AVATAR_REDIS_TOKEN: 'synthetic-redis-token', NUVIO_PUBLIC_ANON_KEY: 'synthetic-key',
    POSTER_FEED_KV: { get: async key => cache.has(key) ? JSON.parse(cache.get(key)) : null,
      put: async (key, value) => { cache.set(key, value); }, delete: async key => { cache.delete(key); } } };
  const fetchImpl = vi.fn(async (url, init = {}) => {
    if (url === 'https://api.nuvio.tv/auth/v1/user') return Response.json({ id: 'user-a', is_anonymous: false });
    if (url === 'https://synthetic.upstash.io/') return Response.json({ result: await r.redis(JSON.parse(init.body)) });
    return server.fetch(url, init);
  });
  const source = { registry, registrySha: blobHash(encoded) };
  const activate = async (environment = 'production') => runIdentityMigration(r.redis, await prepareIdentityMigration(r.redis, source, environment), 'apply');
  return { r, server, cache, env, fetchImpl, activate, worker: createWorker({ fetchImpl }) };
}

it('renders the current path for migrated IDs and keeps retired/unresolved history in the complete total', async () => {
  const retired = { ...baseAvatar(), id: 'av_' + '2'.repeat(32), path: 'Style/Retired.webp', active: false, aliases: [], legacyPaths: ['Style/Retired.webp'] };
  const f = await fixture([baseAvatar(), retired]), [old] = identityRankingKeys('production');
  f.r.call(['ZADD', old, 4, alias]); f.r.call(['ZADD', old, 2, retired.path]); f.r.call(['ZADD', old, 3, 'Style/Unknown.webp']);
  await f.activate();
  const response = await f.worker.fetch(request('ranking?limit=1'), f.env);
  expect(await response.json()).toEqual({ items: [{ id, key: path, score: 4 }], totalUsage: 9, retiredUsage: 2, unresolvedUsage: 3, environment: 'production' });
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(f.server.calls.some(call => call.recursive || call.method !== 'GET')).toBe(false);
});

it('authenticates first and records a colon-containing path by stable ID, including server duplicates', async () => {
  const f = await fixture(); await f.activate();
  const first = await f.worker.fetch(request('usage', { key: path }), f.env);
  expect(await first.json()).toEqual({ status: 'recorded', score: 1, id });
  expect(f.fetchImpl.mock.calls[0][0]).toBe('https://api.nuvio.tv/auth/v1/user');
  expect(await (await f.worker.fetch(request('usage', { key: alias }), f.env)).json()).toEqual({ status: 'duplicate', score: 1, id });
  expect((await f.worker.fetch(request('usage', { key: 'Style/Missing.webp' }), f.env)).status).toBe(404);
  expect(f.r.call(['ZSCORE', identityRankingKeys('production')[0], path])).toBe(false);
});

it('rejects missing authentication and invalid bodies before GitHub or Redis requests', async () => {
  const f = await fixture();
  expect((await f.worker.fetch(request('usage', { key: path }, { token: false }), f.env)).status).toBe(401);
  for (const payload of [[], { key: '../escape.webp' }, { key: path, userId: 'spoofed' }, { key: path, id }]) {
    expect((await f.worker.fetch(request('usage', payload), f.env)).status).toBe(400);
  }
  expect(f.fetchImpl).not.toHaveBeenCalled();
});

it('does not count a recently retired avatar from an earlier cached catalog', async () => {
  const f = await fixture(); await f.activate();
  await f.worker.fetch(request('ranking'), f.env);
  const retired = { ...baseAvatar(), active: false };
  f.server.source({ [REGISTRY_PATH]: JSON.stringify({ version: 1, avatars: [retired] }) });
  const before = f.r.snapshot();
  expect((await f.worker.fetch(request('usage', { key: path }), f.env)).status).toBe(404);
  expect(f.r.snapshot()).toBe(before);
});

it('isolates both environments and fails clearly when stable mode has not been activated', async () => {
  const f = await fixture();
  expect((await f.worker.fetch(request('ranking'), f.env)).status).toBe(409);
  await f.activate(); await f.activate('testing');
  const options = { origin: 'http://localhost:5173' };
  expect(await (await f.worker.fetch(request('usage', { key: path }, options), f.env)).json()).toMatchObject({ status: 'recorded' });
  expect(await (await f.worker.fetch(request('ranking', undefined, options), f.env)).json()).toMatchObject({ totalUsage: 1, environment: 'testing' });
  expect(await (await f.worker.fetch(request('ranking'), f.env)).json()).toMatchObject({ totalUsage: 0, environment: 'production' });
});

it('allows only administrators to preview/apply, requires the current fingerprint and preserves all raw members', async () => {
  const f = await fixture(), [old] = identityRankingKeys('production');
  f.r.call(['ZADD', old, 4, alias]);
  const payload = { password: syncEnv.ADMIN_PASSWORD, environment: 'production', action: 'ranking-migration-preview' };
  const before = f.r.snapshot();
  expect((await f.worker.fetch(request('admin', { ...payload, password: syncEnv.MODDER_PASSWORD }), f.env)).status).toBe(403);
  const response = await f.worker.fetch(request('admin', payload), f.env), preview = await response.json();
  expect(preview).toMatchObject({ success: true, totalUsage: 4, backup: { legacy: [alias, '4'] } });
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(f.r.snapshot()).toBe(before);
  const apply = { ...payload, action: 'ranking-migration-apply', confirm: true, fingerprint: 'bad' };
  expect((await f.worker.fetch(request('admin', apply), f.env)).status).toBe(409);
  const applied = await f.worker.fetch(request('admin', { ...apply, fingerprint: preview.fingerprint }), f.env);
  expect(await applied.json()).toMatchObject({ success: true, totalUsage: 4, activated: true });
});

it('blocks migration if source images and the identity registry disagree', async () => {
  const f = await fixture();
  f.server.source({ ...f.server.sourceFiles(), ['assets/profile_icons/' + path]: 'externally replaced' });
  const before = f.r.snapshot();
  const response = await f.worker.fetch(request('admin', { password: syncEnv.ADMIN_PASSWORD,
    environment: 'production', action: 'ranking-migration-preview' }), f.env);
  expect(response.status).toBe(409); expect(f.r.snapshot()).toBe(before);
});
