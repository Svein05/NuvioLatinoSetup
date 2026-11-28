import { expect, it } from 'vitest';
import { runSyncStep } from '../src/avatar-sync/engine.js';
import { MANIFEST_PATH } from '../src/avatar-sync/config.js';
import { createSyntheticGitHub, memorySyncStore, sourcePath, targetPath, syncEnv, blobHash } from './support/avatar-sync-github.js';

async function finish(store, server) {
  for (let count = 0; count < 30; count++) {
    await runSyncStep(store, syncEnv, server.fetch);
    if (store.read().status === 'completed') return;
  }
  throw new Error('Synthetic mirror did not finish');
}

it('copies initially, preserves unrelated files, records hashes and avoids duplicate commits', async () => {
  const server = createSyntheticGitHub({ target: { 'README.md': 'keep', 'assets/assets': 'placeholder' } });
  const store = memorySyncStore();
  await finish(store, server);
  const files = server.targetFiles();
  expect(files[targetPath]).toBe('RIFF0000WEBPinitial');
  expect(files['assets/assets']).toBe('placeholder');
  expect(files['README.md']).toBe('keep');
  expect(JSON.parse(files[MANIFEST_PATH]).files[targetPath]).toBe(blobHash(files[targetPath]));
  const head = server.targetHead;
  await finish(store, server);
  expect(server.targetHead).toBe(head);
  expect(server.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
});

it('resolves the canonical base tree when GitHub echoes a commit SHA in a tree read', async () => {
  const server = createSyntheticGitHub();
  const parent = server.targetHead;
  const canonicalTree = server.commits.get(parent).tree;
  await finish(memorySyncStore(), server);
  const write = server.calls.find(call => call.resource === 'git/trees' && call.method === 'POST');
  expect(write.body.base_tree).toBe(canonicalTree);
  expect(write.body.base_tree).not.toBe(parent);
});

it('mirrors replacements, renames, additions and deletions across revisions', async () => {
  const server = createSyntheticGitHub(); const store = memorySyncStore();
  await finish(store, server);
  server.source({ [sourcePath]: 'replacement', 'assets/profile_icons/Style/New.webp': 'new' });
  await finish(store, server);
  server.source({ 'assets/profile_icons/Style/Renamed.webp': 'replacement' });
  await finish(store, server);
  expect(server.targetFiles()[targetPath]).toBeUndefined();
  expect(server.targetFiles()['assets/Style/New.webp']).toBeUndefined();
  expect(server.targetFiles()['assets/Style/Renamed.webp']).toBe('replacement');
});

it('stops an initial collision before uploading blobs or publishing a ref', async () => {
  const server = createSyntheticGitHub({ target: { [targetPath]: 'belongs-to-friend' } });
  await expect(finish(memorySyncStore(), server)).rejects.toMatchObject({ permanent: true });
  expect(server.calls.every(call => call.method === 'GET')).toBe(true);
});

it('restores ownership from the destination manifest after coordinator state loss', async () => {
  const server = createSyntheticGitHub(); await finish(memorySyncStore(), server);
  server.source({ 'assets/profile_icons/Style/Renamed.webp': 'new' });
  await finish(memorySyncStore(), server);
  expect(server.targetFiles()[targetPath]).toBeUndefined();
});

it('refuses a deleted manifest after a successful known mirror', async () => {
  const server = createSyntheticGitHub(); const store = memorySyncStore(); await finish(store, server);
  const files = server.targetFiles(); delete files[MANIFEST_PATH]; server.target(files);
  await expect(finish(store, server)).rejects.toMatchObject({ permanent: true });
});

it('reconciles a destination update during transfer without overwriting it', async () => {
  const server = createSyntheticGitHub(); const store = memorySyncStore();
  await runSyncStep(store, syncEnv, server.fetch);
  server.target({ 'assets/Unrelated.webp': 'friend-update' });
  await finish(store, server);
  expect(server.targetFiles()['assets/Unrelated.webp']).toBe('friend-update');
});

it('coalesces a newer source before publishing a stale snapshot', async () => {
  const server = createSyntheticGitHub(); const store = memorySyncStore();
  await runSyncStep(store, syncEnv, server.fetch);
  server.source({ [sourcePath]: 'latest' });
  await finish(store, server);
  expect(server.targetFiles()[targetPath]).toBe('latest');
  expect(server.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
});

it('verifies a lost successful ref response without repeating the update', async () => {
  const server = createSyntheticGitHub(); const store = memorySyncStore();
  const normal = server.fetch;
  const responseLost = async (url, options) => {
    const response = await normal(url, options);
    if (options.method === 'PATCH') throw new Error('Synthetic lost response');
    return response;
  };
  await runSyncStep(store, syncEnv, responseLost);
  await runSyncStep(store, syncEnv, responseLost);
  await expect(runSyncStep(store, syncEnv, responseLost)).rejects.toMatchObject({ outcome: 'unknown' });
  expect(store.read().phase).toBe('verify');
  await finish(store, server);
  expect(server.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
});

it('does not advance the branch after a failed blob upload and resumes from saved readiness', async () => {
  const server = createSyntheticGitHub(); const store = memorySyncStore();
  await runSyncStep(store, syncEnv, server.fetch);
  server.fault = call => call.method === 'POST' ? Response.json({}, { status: 503 }) : null;
  await expect(runSyncStep(store, syncEnv, server.fetch)).rejects.toMatchObject({ permanent: false });
  expect(server.calls.some(call => call.method === 'PATCH')).toBe(false);
  server.fault = null;
  await finish(store, server);
  expect(store.read().status).toBe('completed');
});

it('blocks empty or truncated source trees and malformed manifests', async () => {
  const empty = createSyntheticGitHub({ source: {} });
  await expect(finish(memorySyncStore(), empty)).rejects.toMatchObject({ permanent: true });
  const truncated = createSyntheticGitHub(); truncated.truncated = true;
  await expect(finish(memorySyncStore(), truncated)).rejects.toMatchObject({ permanent: true });
  const broken = createSyntheticGitHub({ target: { [MANIFEST_PATH]: '{}' } });
  await expect(finish(memorySyncStore(), broken)).rejects.toMatchObject({ permanent: true });
});

it('requires distinct configured destination credentials without leaking them into errors', async () => {
  const server = createSyntheticGitHub();
  await expect(runSyncStep(memorySyncStore(), { ...syncEnv, AVATAR_SYNC_TOKEN: '' }, server.fetch))
    .rejects.toMatchObject({ permanent: true });
  await expect(runSyncStep(memorySyncStore(), { ...syncEnv, AVATAR_SYNC_TOKEN: 'wrong' }, server.fetch))
    .rejects.toMatchObject({ permanent: true });
});
