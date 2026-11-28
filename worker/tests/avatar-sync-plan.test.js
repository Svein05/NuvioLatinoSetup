import { expect, it } from 'vitest';
import { sourceFiles, planChanges } from '../src/avatar-sync/plan.js';
import { manifestContent, decodeManifest } from '../src/avatar-sync/manifest.js';
import { MANIFEST_PATH, sourceIdentity } from '../src/avatar-sync/config.js';
import { sourcePath, targetPath } from './support/avatar-sync-github.js';

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const file = (path, hash = sha) => ({ path, sha: hash, type: 'blob', mode: '100644' });
const desired = [file(targetPath)];

it('maps supported source avatars and ignores other repository files', () => {
  expect(sourceFiles({ entries: [file(sourcePath), file('README.md'), file('assets/profile_icons/registry.json')] })).toEqual(desired);
});

it.each(['assets/profile_icons/../Hero.webp', 'assets/profile_icons/.hidden/Hero.webp'])('rejects unsafe source path %s', path => {
  expect(() => sourceFiles({ entries: [file(path)] })).toThrow('no compatibles');
});

it('refuses an empty source and symlink avatars instead of generating mass deletions', () => {
  expect(() => sourceFiles({ entries: [] })).toThrow('vacío');
  expect(() => sourceFiles({ entries: [{ ...file(sourcePath), mode: '120000' }] })).toThrow('no compatibles');
});

it('adopts identical files and preserves unrelated destination assets', () => {
  expect(planChanges(desired, { entries: [file(targetPath), file('assets/Other.webp')] }, null)).toEqual([]);
});

it('rejects a conflicting unowned file before preparing any writes', () => {
  expect(() => planChanges(desired, { entries: [file(targetPath, other)] }, null)).toThrow('Conflicto');
});

it('rejects a file occupying an ancestor directory', () => {
  expect(() => planChanges(desired, { entries: [file('assets/Style')] }, null)).toThrow('Conflicto');
});

it('replaces only previously owned files and deletes only removed owned paths', () => {
  const removed = 'assets/Style/Old.webp';
  const manifest = { files: { [targetPath]: other, [removed]: sha } };
  expect(planChanges(desired, { entries: [file(targetPath, other), file(removed), file('assets/Keep.webp')] }, manifest))
    .toEqual([{ path: targetPath, sha, ready: false }, { path: removed, sha: null, ready: true }]);
});

it('does not delete a modified owned file or overwrite destination-side edits', () => {
  const manifest = { files: { [targetPath]: other } };
  expect(() => planChanges([], { entries: [file(targetPath)] }, manifest)).toThrow('Conflicto');
  expect(() => planChanges([file(targetPath, 'c'.repeat(40))], { entries: [file(targetPath)] }, manifest)).toThrow('Conflicto');
});

it('round-trips Unicode paths in the ownership manifest', () => {
  const path = 'assets/Estilo/Película/Señor.webp';
  const value = manifestContent(sha, [file(path)]);
  expect(decodeManifest(Buffer.from(value).toString('base64'))).toEqual({
    version: 1, source: sourceIdentity(), sourceRevision: sha, files: { [path]: sha },
  });
});

it.each([{ source: 'other' }, { files: { '../outside.webp': sha } }, { sourceRevision: 'bad' }])('rejects a corrupt ownership manifest: %j', change => {
  const manifest = { version: 1, source: sourceIdentity(), sourceRevision: sha, files: {}, ...change };
  expect(() => decodeManifest(Buffer.from(JSON.stringify(manifest)).toString('base64'))).toThrow();
});

it('keeps the ownership manifest outside the mirrored asset directory', () => {
  expect(MANIFEST_PATH).toBe('.nuvio-avatar-sync.json');
});
