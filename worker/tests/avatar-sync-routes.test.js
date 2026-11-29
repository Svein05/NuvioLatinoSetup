import { expect, it, vi } from 'vitest';
import { createWorker } from '../src/index.js';
import { syncEnv } from './support/avatar-sync-github.js';

const sha = 'a'.repeat(40);
function request(payload, path = '/api/avatars/sync') {
  return new Request(`https://worker.invalid${path}`, { method: 'POST',
    body: JSON.stringify({ password: syncEnv.ADMIN_PASSWORD, ...payload }) });
}

function primaryGitHub() {
  return vi.fn(async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/git/ref/heads/main') || options.method === 'PATCH') return Response.json({ object: { sha } });
    if (path.includes('/git/commits/')) return Response.json({ tree: { sha } });
    if (path.includes('/git/trees/')) return Response.json({ tree: [] });
    return Response.json({ sha });
  });
}

it('keeps a confirmed primary publication successful when background enqueue fails', async () => {
  const jobs = [];
  const stub = { prepare: vi.fn().mockResolvedValue({}), confirmed: vi.fn().mockRejectedValue(new Error('synthetic unavailable coordinator')) };
  const env = { ...syncEnv, AVATAR_SYNC: { getByName: () => stub } };
  const response = await createWorker({ fetchImpl: primaryGitHub() }).fetch(request({
    addedFiles: [{ path: 'assets/profile_icons/Style/Hero.webp', base64: btoa('RIFF0000WEBPsynthetic') }],
  }, '/api/save-staged-changes'), env, { waitUntil: work => jobs.push(work) });
  const data = await response.json();
  expect(data).toMatchObject({ success: true, count: 1, sync: { status: 'pending' } });
  await Promise.all(jobs);
  expect(stub.prepare).toHaveBeenCalledOnce();
  expect(stub.confirmed).toHaveBeenCalledOnce();
});

it('leaves primary responses backward compatible when mirroring is disabled', async () => {
  const env = { ...syncEnv, AVATAR_SYNC_ENABLED: 'false' };
  const response = await createWorker({ fetchImpl: primaryGitHub() }).fetch(request({
    addedFiles: [{ path: 'assets/profile_icons/Style/Hero.webp', base64: btoa('RIFF0000WEBPsynthetic') }],
  }, '/api/save-staged-changes'), env, { waitUntil: vi.fn() });
  expect(await response.json()).not.toHaveProperty('sync');
});

it('dispatches five-minute reconciliation independently of the weekly poster refresh', async () => {
  const enqueue = vi.fn().mockResolvedValue({ status: 'pending' });
  const fetchImpl = vi.fn();
  const worker = createWorker({ fetchImpl });
  const env = { ...syncEnv, AVATAR_SYNC: { getByName: () => ({ enqueue }) } };
  await worker.scheduled({ cron: '*/5 * * * *' }, env);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(fetchImpl).not.toHaveBeenCalled();
  await worker.scheduled({ cron: '*/5 * * * *' }, { ...env, AVATAR_SYNC_ENABLED: 'false' });
  expect(enqueue).toHaveBeenCalledOnce();
});

it('returns a recoverable service error for missing binding without exposing configuration', async () => {
  const response = await createWorker().fetch(request({ action: 'status' }), syncEnv);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(syncEnv.GITHUB_TOKEN);
});

it.each([[], null, { action: 'overwrite' }])('rejects malformed status commands: %j', async payload => {
  const body = payload && !Array.isArray(payload) ? { password: syncEnv.ADMIN_PASSWORD, ...payload } : payload;
  const response = await createWorker().fetch(new Request('https://worker.invalid/api/avatars/sync', {
    method: 'POST', body: JSON.stringify(body),
  }), syncEnv);
  expect(response.status).toBe(400);
});

it('blocks a source configuration that would mix preview and production repositories', async () => {
  const response = await createWorker().fetch(request({ action: 'retry' }), { ...syncEnv, GITHUB_BRANCH: 'develop' });
  expect(response.status).toBe(503);
});
it('scopes status and admin retry to the requested publication revision', async () => {
  const stub = { getPublicationStatus: vi.fn().mockResolvedValue({ revision: sha, status: 'attention', retryable: true }), retryPublication: vi.fn().mockResolvedValue({ revision: sha, status: 'pending', retryable: false }) };
  const env = { ...syncEnv, AVATAR_SYNC: { getByName: () => stub } };
  const worker = createWorker();
  expect((await worker.fetch(request({ action: 'status', revision: sha }), env)).status).toBe(200);
  expect(stub.getPublicationStatus).toHaveBeenCalledWith(sha);
  const denied = await worker.fetch(request({ action: 'retry', revision: sha, password: syncEnv.MODDER_PASSWORD }), env);
  expect(denied.status).toBe(403); expect(stub.retryPublication).not.toHaveBeenCalled();
  expect((await worker.fetch(request({ action: 'retry', revision: sha }), env)).status).toBe(200); expect(stub.retryPublication).toHaveBeenCalledWith(sha);
  expect((await worker.fetch(request({ action: 'status', revision: [sha] }), env)).status).toBe(400);
});
