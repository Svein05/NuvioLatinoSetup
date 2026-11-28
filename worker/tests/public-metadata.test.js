import { expect, it, vi } from 'vitest';
import { publicMetadataRoute } from '../src/routes/public-metadata.js';

function setup(previous = null) {
  let snapshot = previous;
  const kv = { get: vi.fn(async () => snapshot), put: vi.fn(async (_key, value) => { snapshot = JSON.parse(value); }) };
  const fetchImpl = vi.fn(async () => Response.json({ stargazers_count: 7 }));
  const request = new Request('https://worker.invalid/api/repository/stars');
  const options = { kind: 'stars', fetchImpl, now: () => 24_000_000 };
  return { kv, fetchImpl, read: context => publicMetadataRoute(request, { POSTER_FEED_KV: kv }, { ...options, context }) };
}

it('coalesces cold public reads and reuses the confirmed snapshot', async () => {
  const { kv, fetchImpl, read } = setup();
  const responses = await Promise.all([read(), read()]);
  expect(await responses[0].json()).toMatchObject({ count: 7, stale: false });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls[0][1].redirect).toBe('manual');
  await read();
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(kv.put).toHaveBeenCalledTimes(1);
});

it('serves stale data while a refresh fails without dropping the snapshot', async () => {
  const { fetchImpl, read } = setup({ count: 5, updatedAt: 0 });
  fetchImpl.mockRejectedValue(new Error('offline'));
  const tasks = [];
  const response = await read({ waitUntil: task => tasks.push(task) });
  expect(await response.json()).toMatchObject({ count: 5, stale: true });
  await Promise.all(tasks);
  expect(await (await read()).json()).toMatchObject({ count: 5, stale: true });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('reports a cold upstream failure without inventing a count', async () => {
  const { fetchImpl, read } = setup();
  fetchImpl.mockRejectedValue(new Error('offline'));
  await expect(read()).rejects.toMatchObject({ status: 503 });
});

it('refreshes an authenticated catalog against the current head even while its cache is fresh', async () => {
  const { createWorker } = await import('../src/index.js');
  let snapshot = { revision: 'a'.repeat(40), updatedAt: Date.now(), registry: [{ style: 'Style', franchise: 'Old', files: ['Old.webp'] }], hashes: {} };
  const kv = { get: vi.fn(async () => snapshot), put: vi.fn(async (_key,value) => { snapshot = JSON.parse(value); }) };
  const fetchImpl = vi.fn(async url => Response.json(url.includes('/git/ref/') ? { object: { sha: 'b'.repeat(40) } } : { tree: [{ type: 'blob', path: 'assets/profile_icons/Style/New/New.webp', sha: 'c'.repeat(40) }] }));
  const worker = createWorker({ fetchImpl });
  const request = password => new Request('https://worker.invalid/api/avatars/admin', { method: 'POST', body: JSON.stringify({ action: 'catalog', password }) });
  const env = { ADMIN_PASSWORD: 'synthetic', POSTER_FEED_KV: kv };
  const denied = await worker.fetch(request('wrong'), env); expect(denied.status).toBe(401); expect(fetchImpl).not.toHaveBeenCalled();
  const response = await worker.fetch(request('synthetic'), env);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store'); expect(await response.json()).toMatchObject({ revision: 'b'.repeat(40), stale: false, registry: [{ franchise: 'New' }] });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
it('blocks the legacy immediate collection mutation endpoint', async () => {
  const { createWorker } = await import('../src/index.js'); const fetchImpl = vi.fn();
  const response = await createWorker({ fetchImpl }).fetch(new Request('https://worker.invalid/api/avatars/collections', { method: 'POST', body: JSON.stringify({ action: 'rename', password: 'synthetic', style: 'Style', from: 'Old', to: 'New' }) }), { ADMIN_PASSWORD: 'synthetic' });
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ outcome: 'failed' }); expect(fetchImpl).not.toHaveBeenCalled();
});
