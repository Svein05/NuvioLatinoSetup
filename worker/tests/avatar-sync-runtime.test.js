import { afterEach, expect, it } from 'vitest';
import { Miniflare, NoOpLog, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OBJECT_NAME } from '../src/avatar-sync/config.js';
import { createSyntheticGitHub, sourcePath, targetPath, syncEnv, publication } from './support/avatar-sync-github.js';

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


const baseline = { [targetPath]: 'RIFF0000WEBPinitial', 'README.md': 'keep', 'assets/Extra/obsolete.webp': 'extra' };
async function stage(stub, server, files = { [sourcePath]: 'updated' }) {
  const operation = publication(server, files); await stub.prepare(operation); await stub.confirmed(operation.revision); return operation;
}
it('keeps idle cron recovery inert and syncs only registered changed paths', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { stub } = await runtime(server);
  await stub.enqueue(); expect((await finish(stub)).status).toBe('completed'); expect(server.calls).toHaveLength(0);
  await stage(stub, server); expect((await finish(stub)).status).toBe('completed');
  expect(server.targetFiles()).toMatchObject({ ...baseline, [targetPath]: 'updated' });
  expect(server.calls.some(call => call.recursive)).toBe(false);
}, 20000);
it('restores persisted deltas after a full runtime restart without copying twice', async () => {
  const server = createSyntheticGitHub({ target: baseline }), folder = mkdtempSync(join(tmpdir(), 'nuvio-sync-')); folders.push(folder);
  const initial = await runtime(server, { persist: folder }); await stage(initial.stub, server);
  await initial.stub.drive(); await initial.stub.drive();
  expect((await initial.stub.snapshot()).phase).toBe('publish');
  await initial.mf.dispose(); instances.splice(instances.indexOf(initial.mf), 1);
  const resumed = await runtime(server, { persist: folder }); expect((await finish(resumed.stub)).status).toBe('completed');
  expect(server.calls.filter(call => call.resource === 'git/blobs' && call.method === 'POST')).toHaveLength(1);
}, 20000);
it('verifies an uncertain destination write before attempting any duplicate commit', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { stub } = await runtime(server); await stage(stub, server);
  server.fault = call => { if (call.method !== 'PATCH') return; server.fault = null; server.targetHead = call.body.sha; throw new Error('response lost after update'); };
  expect((await finish(stub)).status).toBe('completed');
  expect(server.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
}, 20000);
it('halts external conflicts and protects extras during normal publishing', async () => {
  const server = createSyntheticGitHub({ target: { ...baseline, [targetPath]: 'external change' } }), { stub } = await runtime(server);
  await stage(stub, server); expect((await finish(stub)).status).toBe('attention');
  expect(server.calls.every(call => call.method === 'GET')).toBe(true); expect(server.targetFiles()[targetPath]).toBe('external change');
}, 20000);
it('previews manual mirror read-only, requires unchanged heads and deletes extras only on apply', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { stub } = await runtime(server);
  const preview = await stub.previewMirror(); expect(preview.deleted).toContain('assets/Extra/obsolete.webp');
  expect(server.calls.every(call => call.method === 'GET')).toBe(true);
  await stub.applyMirror(preview.id); expect((await finish(stub)).status).toBe('completed');
  expect(server.targetFiles()).toEqual({ [targetPath]: 'RIFF0000WEBPinitial', 'README.md': 'keep' });
  expect(server.calls.filter(call => call.resource === 'git/blobs' && call.method === 'POST')).toHaveLength(0);
  const next = await stub.previewMirror(); server.target({ ...server.targetFiles(), 'assets/new.webp': 'external' });
  await expect(stub.applyMirror(next.id)).rejects.toThrow(/cambiaron/);
}, 20000);
it('rejects empty or truncated sources without changing the destination', async () => {
  const server = createSyntheticGitHub({ source: {}, target: baseline }), { stub } = await runtime(server);
  await expect(stub.previewMirror()).rejects.toThrow(); server.source({ [sourcePath]: 'x' }); server.truncated = true;
  await expect(stub.previewMirror()).rejects.toThrow(); expect(server.calls.every(call => call.method === 'GET')).toBe(true);
}, 20000);
it('processes multiple publications in source order, including deletions and renames', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { stub } = await runtime(server);
  await stage(stub, server); await stage(stub, server, { 'assets/profile_icons/Style/Series/Renamed.webp': 'updated' });
  expect((await finish(stub)).status).toBe('completed');
  expect(server.targetFiles()[targetPath]).toBeUndefined(); expect(server.targetFiles()['assets/Style/Series/Renamed.webp']).toBe('updated');
  expect((await stub.history())).toHaveLength(2);
}, 20000);
it('protects administrative Sync and does not scan on status or retry', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { mf } = await runtime(server);
  const call = (password, action, route) => mf.dispatchFetch('https://worker.invalid/api/avatars/' + route, { method: 'POST', body: JSON.stringify({ password, action }) });
  expect((await call(syncEnv.MODDER_PASSWORD, 'preview', 'mirror')).status).toBe(403);
  expect((await call(syncEnv.MODDER_PASSWORD, 'status', 'sync')).status).toBe(200);
  expect((await call(syncEnv.ADMIN_PASSWORD, 'retry', 'sync')).status).toBe(200);
  expect(server.calls).toHaveLength(0);
}, 20000);
it('preserves a prepared publication before primary ref update and repairs folder aliases only after confirmation', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { stub } = await runtime(server);
  const operation = publication(server, { [sourcePath]: 'updated' }); const landed = server.sourceHead; server.sourceHead = operation.parent;
  operation.renames = [{ from: 'assets/profile_icons/Style/Old/', to: 'assets/profile_icons/Style/New/', prefix: true }];
  await stub.prepare(operation); await stub.drive(); expect(await stub.aliases()).toEqual([]);
  server.sourceHead = landed; expect((await finish(stub)).status).toBe('completed'); expect(await stub.aliases()).toHaveLength(1);
}, 20000);
it('renames a collection, copies its subtree and resolves recognizable old avatar URLs', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { mf, stub } = await runtime(server);
  const result = await mf.dispatchFetch('https://worker.invalid/api/save-staged-changes', { method: 'POST', body: JSON.stringify({ password: syncEnv.ADMIN_PASSWORD, renamedFiles: [{ oldPath: sourcePath, newPath: 'assets/profile_icons/Style/Renamed/Hero.webp' }] }) });
  expect(result.status).toBe(200); expect((await finish(stub)).status).toBe('completed');
  expect(server.targetFiles()[targetPath]).toBeUndefined(); expect(server.targetFiles()['assets/Style/Renamed/Hero.webp']).toBe('RIFF0000WEBPinitial');
  const original = 'https://raw.githubusercontent.com/Svein05/NuvioLatinoSetup/main/' + sourcePath;
  const external = 'https://example.invalid/avatar.webp';
  const resolved = await mf.dispatchFetch('https://worker.invalid/api/avatars/resolve', { method: 'POST', body: JSON.stringify({ urls: [original, external] }) });
  const data = await resolved.json(); expect(JSON.stringify(data)).toContain('/Style/Renamed/Hero.webp'); expect(JSON.stringify(data)).not.toContain('example.invalid');
}, 20000);
it('records an outbox job before the source write and refuses publication when persistence fails', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { mf, stub } = await runtime(server);
  let registered = false;
  server.fault = async call => { if (call.kind === 'source' && call.method === 'PATCH') registered = Boolean(await stub.snapshot()); };
  const response = await mf.dispatchFetch('https://worker.invalid/api/save-staged-changes', { method: 'POST', body: JSON.stringify({ password: syncEnv.ADMIN_PASSWORD, addedFiles: [{ path: 'assets/profile_icons/Style/New.webp', base64: btoa('RIFF0000WEBPnew') }] }) });
  expect(response.status).toBe(200); expect(registered).toBe(true); expect((await finish(stub)).status).toBe('completed');
}, 20000);
it('halts a denied mirror ref and allows an explicit retry without a rescan', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { stub } = await runtime(server);
  const preview = await stub.previewMirror(); await stub.applyMirror(preview.id);
  server.fault = call => call.method === 'PATCH' ? Response.json({}, { status: 403 }) : null;
  expect((await finish(stub)).status).toBe('attention');
  server.fault = null; await stub.enqueue({ retry: true }); expect((await finish(stub)).status).toBe('completed');
}, 20000);
it('reports each publication independently when newer jobs arrive and never retries an unrelated job', async () => {
  const server = createSyntheticGitHub({ target: baseline }), { stub } = await runtime(server);
  const first = await stage(stub, server); expect((await stub.getPublicationStatus(first.revision)).status).toBe('pending');
  expect((await finish(stub)).status).toBe('completed');
  const second = await stage(stub, server, { [sourcePath]: 'second' });
  expect((await stub.getPublicationStatus(first.revision)).status).toBe('completed');
  expect((await stub.getPublicationStatus(second.revision)).status).not.toBe('completed');
  expect((await stub.getPublicationStatus('f'.repeat(40))).status).toBe('unavailable');
  await stub.retryPublication(first.revision); expect((await stub.getPublicationStatus(second.revision)).status).not.toBe('completed');
  expect((await finish(stub)).status).toBe('completed');
}, 20000);
