import { afterEach, expect, it } from 'vitest';
import { Miniflare, NoOpLog, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OBJECT_NAME } from '../src/avatar-sync/config.js';
import { createSyntheticGitHub, sourcePath, targetPath, syncEnv } from './support/avatar-sync-github.js';

const instances = [];
const folders = [];
afterEach(async () => {
  await Promise.all(instances.splice(0).map(instance => instance.dispose()));
  for (const folder of folders.splice(0)) {
    if (!folder.startsWith(join(tmpdir(), 'nuvio-sync-'))) throw new Error('Unsafe temporary cleanup');
    rmSync(folder, { recursive: true, force: true });
  }
});

async function runtime(server, { bindings = {}, persist } = {}) {
  const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
  const modules = [fileURLToPath(new URL('./support/avatar-sync-runtime-entry.js', import.meta.url)),
    fileURLToPath(new URL('../../src/shared/media/poster-feed.js', import.meta.url)),
    ...readdirSync(sourceRoot, { recursive: true }).filter(path => path.endsWith('.js')).map(path => join(sourceRoot, path))]
    .map(path => ({ type: 'ESModule', path }));
  const options = convertV4MiniflareOptions({ log: new NoOpLog(), resourcePersistencePath: persist, name: 'avatar-sync-test', modules,
    modulesRoot: fileURLToPath(new URL('../..', import.meta.url)),
    compatibilityDate: '2026-10-19',
    bindings: { ...syncEnv, ...bindings },
    durableObjects: { AVATAR_SYNC: { className: 'TestAvatarSyncCoordinator', useSQLite: true } },
    outboundService: async request => server.fetch(request.url, { method: request.method,
      headers: request.headers, body: request.method === 'GET' ? undefined : await request.text() }),
  });
  const mf = new Miniflare(options);
  instances.push(mf);
  const ns = await mf.getDurableObjectNamespace('AVATAR_SYNC');
  return { mf, stub: ns.getByName(OBJECT_NAME) };
}

async function finish(stub) {
  for (let count = 0; count < 20; count++) {
    const status = await stub.drive();
    if (status.status === 'completed' || status.status === 'attention') return status;
  }
  throw new Error('Runtime mirror did not finish');
}

it('executes the real coordinator, SQL store, RPC and GitHub copy in workerd', async () => {
  const server = createSyntheticGitHub({ target: { 'README.md': 'untouched' } });
  const { stub } = await runtime(server);
  await stub.enqueue();
  expect((await finish(stub)).status).toBe('completed');
  expect(server.targetFiles()[targetPath]).toBe('RIFF0000WEBPinitial');
  expect(server.targetFiles()['README.md']).toBe('untouched');
}, 20000);

it('restores the staged SQL snapshot after a complete runtime restart', async () => {
  const server = createSyntheticGitHub();
  const folder = mkdtempSync(join(tmpdir(), 'nuvio-sync-')); folders.push(folder);
  const initial = await runtime(server, { persist: folder });
  await initial.stub.enqueue(); await initial.stub.drive(); await initial.stub.drive();
  expect((await initial.stub.snapshot()).phase).toBe('publish');
  await initial.mf.dispose(); instances.splice(instances.indexOf(initial.mf), 1);
  const resumed = await runtime(server, { persist: folder });
  expect((await finish(resumed.stub)).status).toBe('completed');
  expect(server.calls.filter(call => call.resource === 'git/blobs' && call.method === 'POST')).toHaveLength(1);
}, 20000);

it('persists retry timing for rate limits and stops for invalid destination credentials', async () => {
  const server = createSyntheticGitHub();
  const { stub } = await runtime(server);
  await stub.enqueue();
  server.fault = call => call.kind === 'target' ? Response.json({}, { status: 429, headers: { 'retry-after': '120' } }) : null;
  const before = Date.now(); const delayed = await stub.drive();
  expect(delayed.status).toBe('pending');
  expect(delayed.nextRetryAt).toBeGreaterThanOrEqual(before + 120000);
  server.fault = call => call.kind === 'target' ? Response.json({}, { status: 401 }) : null;
  expect((await stub.drive()).status).toBe('attention');
  const calls = server.calls.length;
  await stub.enqueue(); await stub.drive();
  expect(server.calls.length).toBe(calls);
  server.fault = null;
  await stub.enqueue({ retry: true });
  expect((await finish(stub)).status).toBe('completed');
}, 20000);

it('verifies a denied ref update, stops and recovers after an explicit retry', async () => {
  const server = createSyntheticGitHub(); const { stub } = await runtime(server);
  await stub.enqueue();
  server.fault = call => call.method === 'PATCH' ? Response.json({}, { status: 403 }) : null;
  expect((await finish(stub)).status).toBe('attention');
  expect(server.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
  server.fault = null; await stub.enqueue({ retry: true });
  expect((await finish(stub)).status).toBe('completed');
}, 20000);

it('retains a notification arriving during I/O and refuses an in-flight reset', async () => {
  const server = createSyntheticGitHub(); const { stub } = await runtime(server);
  let release; let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  server.fault = async () => { server.fault = null; entered(); await hold; };
  await stub.enqueue(); const work = stub.drive(); await started;
  await stub.enqueue(); await stub.enqueue({ retry: true }); release(); await work;
  expect((await stub.snapshot()).checkRequested).toBe(true);
  expect((await finish(stub)).status).toBe('completed');
}, 20000);

it('keeps the disabled coordinator inert and does not expose configuration secrets', async () => {
  const server = createSyntheticGitHub(); const { stub } = await runtime(server, { bindings: { AVATAR_SYNC_ENABLED: 'false' } });
  expect((await stub.enqueue()).status).toBe('disabled');
  expect((await stub.drive()).status).toBe('disabled');
  expect(server.calls).toHaveLength(0);
  expect(JSON.stringify(await stub.getStatus())).not.toContain(syncEnv.AVATAR_SYNC_TOKEN);
}, 20000);

it('serves authenticated status, protects admin retry and allows a real source update', async () => {
  const server = createSyntheticGitHub(); const { mf, stub } = await runtime(server);
  const call = (password, action = 'status') => mf.dispatchFetch('https://worker.invalid/api/avatars/sync', {
    method: 'POST', body: JSON.stringify({ password, action }),
  });
  expect((await call('wrong')).status).toBe(401);
  expect((await call(syncEnv.MODDER_PASSWORD, 'retry')).status).toBe(403);
  expect((await call(syncEnv.ADMIN_PASSWORD, 'retry')).status).toBe(200);
  await finish(stub);
  server.source({ [sourcePath]: 'updated' }); await stub.enqueue(); await finish(stub);
  const response = await (await call(syncEnv.MODDER_PASSWORD)).json();
  expect(response.canRetry).toBe(false);
  expect(response.sync.status).toBe('completed');
  expect(server.targetFiles()[targetPath]).toBe('updated');
}, 20000);
