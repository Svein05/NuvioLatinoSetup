import { expect, it, vi } from 'vitest';
import { createSyntheticGitHub, sourcePath, syncEnv, blobHash } from './support/avatar-sync-github.js';
import { publishAvatars } from '../src/services/publish-avatars.js';
import { validateAvatarBatch } from '../src/services/avatar-batch.js';
import { createGitHubClient } from '../src/integrations/github.js';
import { REGISTRY_PATH, decodeRegistry, identityIndex, legacyIdentityIndex } from '../src/avatar-identities/registry.js';

const relative = path => path.slice('assets/profile_icons/'.length);
const image = 'RIFF0000WEBPinitial', replacement = 'RIFF0000WEBPreplaced';
const id = 'av_' + '1'.repeat(32);
const initial = () => ({ version: 1, avatars: [{ id, path: relative(sourcePath), sha: blobHash(image), active: true, aliases: [], legacyPaths: [relative(sourcePath)] }] });
function fixture(registry = initial()) {
  const source = { [sourcePath]: image, 'README.md': 'unrelated source file' };
  if (registry) source[REGISTRY_PATH] = JSON.stringify(registry);
  const server = createSyntheticGitHub({ source });
  const registryNow = () => JSON.parse(server.sourceFiles()[REGISTRY_PATH]);
  const publish = (batch, lifecycle = {}) => publishAvatars(validateAvatarBatch(batch), createGitHubClient(syncEnv, server.fetch),
    { requireIdentities: true, ...lifecycle });
  return { server, registryNow, publish };
}

it('adds a new UUID and updates images and metadata in one commit, excluding metadata from the outbox', async () => {
  const f = fixture(), prepared = vi.fn(), confirmed = vi.fn();
  const added = 'assets/profile_icons/Style/Series/New.webp';
  const result = await f.publish({ addedFiles: [{ path: added, base64: btoa(replacement) }] }, { prepared, confirmed });
  expect(result).toMatchObject({ success: true, count: 1 });
  const registry = f.registryNow();
  expect(registry.avatars.find(item => item.id === id)).toEqual(initial().avatars[0]);
  const avatar = registry.avatars.find(item => item.path === relative(added));
  expect(avatar).toMatchObject({ id: expect.stringMatching(/^av_[a-f0-9]{32}$/), active: true, sha: blobHash(replacement) });
  expect(avatar.id).not.toBe(id);
  const tree = f.server.calls.find(call => call.method === 'POST' && call.resource === 'git/trees');
  expect(tree.body.tree.map(item => item.path)).toEqual([added, REGISTRY_PATH]);
  expect(prepared.mock.calls[0][0].entries.map(item => item.path)).toEqual([added]);
  expect(f.server.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
  expect(confirmed).toHaveBeenCalledOnce();
  expect(f.server.sourceFiles()['README.md']).toBe('unrelated source file');
  expect(f.server.calls.some(call => call.kind === 'target' || call.recursive)).toBe(false);
});

it('preserves ID and all prior paths through rename, replacement and retirement', async () => {
  const f = fixture(), renamed = 'assets/profile_icons/Style/Los 4 Fantasticos: Primeros Pasos/Hero.webp';
  await f.publish({ renamedFiles: [{ oldPath: sourcePath, newPath: renamed }] });
  expect(f.registryNow().avatars[0]).toMatchObject({ id, path: relative(renamed), sha: blobHash(image),
    aliases: [relative(sourcePath)], legacyPaths: [relative(sourcePath), relative(renamed)] });
  expect(f.server.sourceFiles()[sourcePath]).toBeUndefined();
  await f.publish({ replacedFiles: [{ path: renamed, base64: btoa(replacement) }] });
  expect(f.registryNow().avatars[0]).toMatchObject({ id, sha: blobHash(replacement) });
  await f.publish({ deletedFiles: [renamed] });
  expect(f.registryNow().avatars[0]).toMatchObject({ id, active: false, path: relative(renamed) });
  expect(f.server.sourceFiles()[renamed]).toBeUndefined();
});

it('assigns a different identity to a reused deleted path without inheriting its historical ownership', async () => {
  const f = fixture(); await f.publish({ deletedFiles: [sourcePath] });
  await f.publish({ addedFiles: [{ path: sourcePath, base64: btoa(replacement) }] });
  const registry = f.registryNow(), active = registry.avatars.find(item => item.active);
  expect(registry.avatars).toHaveLength(2);
  expect(active.id).not.toBe(id); expect(active.legacyPaths).toEqual([]);
  expect(legacyIdentityIndex(registry).get(relative(sourcePath))).toBe(id);
  expect(identityIndex(registry).byPath.get(relative(sourcePath)).id).toBe(active.id);
});

it('does not publish an operation when the registry is missing or touched content drifted outside the panel', async () => {
  const missing = fixture(null);
  await expect(missing.publish({ deletedFiles: [sourcePath] })).rejects.toMatchObject({ status: 503 });
  expect(missing.server.calls.some(call => call.method === 'PATCH')).toBe(false);
  const f = fixture(); f.server.source({ ...f.server.sourceFiles(), [sourcePath]: replacement });
  const revision = f.server.sourceHead;
  await expect(f.publish({ deletedFiles: [sourcePath] })).rejects.toMatchObject({ status: 409 });
  expect(f.server.sourceHead).toBe(revision);
  expect(f.server.calls.some(call => call.method === 'PATCH')).toBe(false);
});

it('preserves both the image and identity after an uncertain ref response without a second write', async () => {
  const f = fixture();
  f.server.fault = call => {
    if (call.method === 'PATCH') { f.server.sourceHead = call.body.sha; throw new Error('response lost'); }
  };
  await expect(f.publish({ replacedFiles: [{ path: sourcePath, base64: btoa(replacement) }] })).rejects.toMatchObject({ outcome: 'unknown' });
  expect(f.server.sourceFiles()[sourcePath]).toBe(replacement);
  expect(f.registryNow().avatars[0]).toMatchObject({ id, sha: blobHash(replacement) });
  expect(f.server.calls.filter(call => call.method === 'PATCH')).toHaveLength(1);
});

it('rejects concurrent source changes instead of overwriting the registry or unrelated files', async () => {
  const f = fixture(), original = f.registryNow();
  f.server.fault = call => {
    if (call.method !== 'PATCH') return;
    f.server.fault = null;
    f.server.source({ ...f.server.sourceFiles(), 'external.txt': 'keep this publication' });
  };
  await expect(f.publish({ replacedFiles: [{ path: sourcePath, base64: btoa(replacement) }] })).rejects.toMatchObject({ outcome: 'failed' });
  expect(f.registryNow()).toEqual(original);
  expect(f.server.sourceFiles()['external.txt']).toBe('keep this publication');
  expect(f.server.sourceFiles()[sourcePath]).toBe(image);
});

it('maintains the registry in legacy mode when present and preserves pre-registry publishing compatibility', async () => {
  const f = fixture();
  await f.publish({ replacedFiles: [{ path: sourcePath, base64: btoa(replacement) }] }, { requireIdentities: false });
  expect(f.registryNow().avatars[0].sha).toBe(blobHash(replacement));
  const old = fixture(null);
  expect(await old.publish({ deletedFiles: [sourcePath] }, { requireIdentities: false })).toMatchObject({ success: true });
});

it('rejects duplicate IDs, ambiguous aliases and invalid registry blobs', () => {
  const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64');
  const duplicate = initial(); duplicate.avatars.push({ ...duplicate.avatars[0], path: 'Style/Other.webp' });
  expect(() => decodeRegistry(encoded(duplicate))).toThrow();
  const aliases = initial(); aliases.avatars[0].aliases = ['Style/Old.webp'];
  aliases.avatars.push({ ...aliases.avatars[0], id: 'av_' + '2'.repeat(32), path: 'Style/Other.webp', legacyPaths: [] });
  expect(() => decodeRegistry(encoded(aliases))).toThrow();
  expect(() => decodeRegistry('%%%')).toThrow();
});
