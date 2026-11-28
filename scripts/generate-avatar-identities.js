import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { validateRegistry, identityIndex, legacyIdentityIndex, REGISTRY_PATH } from '../worker/src/avatar-identities/registry.js';

function historicalPaths(path, rules) {
  const paths = new Set([path]);
  for (let pass = 0; pass < 32; pass++) {
    const size = paths.size;
    for (const rule of rules) expandRule(paths, rule);
    if (size === paths.size) return [...paths];
  }
  throw new Error('Alias chain is too long or cyclic');
}

function expandRule(paths, rule) {
  for (const path of [...paths]) {
    if (rule.prefix ? path.startsWith(rule.to) : path === rule.to) paths.add(rule.from + (rule.prefix ? path.slice(rule.to.length) : ''));
  }
}

function sourceFiles(ref) {
  const output = execFileSync('git', ['ls-tree', '-rz', '--full-tree', ref, '--', 'assets/profile_icons/'], { encoding: 'utf8' });
  return output.split('\0').filter(Boolean).flatMap(entry => {
    const [meta, fullPath] = entry.split('\t'), [mode, type, sha] = meta.split(' ');
    const path = fullPath.slice('assets/profile_icons/'.length);
    if (type !== 'blob' || !/\.(webp|png|jpe?g|svg)$/i.test(path)) return [];
    if (mode !== '100644' || ![2, 3].includes(path.split('/').length)) throw new Error('Unsupported avatar path: ' + path);
    return [{ path, sha }];
  });
}

function reconcile(files, previous, rules) {
  const legacy = legacyIdentityIndex(previous);
  const currentPaths = new Set(files.map(item => item.path)), used = new Set(), avatars = [];
  for (const { path, sha } of files) {
    const aliases = historicalPaths(path, rules);
    const candidates = previous.avatars.filter(item => item.active && aliases.includes(item.path));
    if (candidates.length > 1) throw new Error('Ambiguous explicit rename: ' + path);
    const existing = candidates[0];
    const possibleMove = previous.avatars.some(item => item.active && item.sha === sha && !currentPaths.has(item.path));
    if (!existing && possibleMove) throw new Error('Possible external move; provide an explicit alias rule for: ' + path);
    if (existing && used.has(existing.id)) throw new Error('One identity cannot occupy two paths: ' + path);
    const avatar = existing ? structuredClone(existing) : { id: 'av_' + randomUUID().replaceAll('-', ''), aliases: [], legacyPaths: [] };
    Object.assign(avatar, { path, sha, active: true, aliases: [...new Set([...avatar.aliases, ...aliases])].filter(value => value !== path) });
    for (const value of [path, ...avatar.aliases]) {
      if (!legacy.has(value)) { avatar.legacyPaths.push(value); legacy.set(value, avatar.id); }
    }
    if (existing && existing.path !== path) avatar.aliases.push(existing.path);
    used.add(avatar.id); avatars.push(avatar);
  }
  for (const avatar of previous.avatars) if (!used.has(avatar.id)) avatars.push({ ...avatar, active: false });
  return avatars;
}

const ref = process.argv[2] || 'origin/main';
if (!/^[\w/.-]+$/.test(ref) || ref.startsWith('-')) throw new Error('Invalid source ref');
const sourceRevision = execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim();
const previous = existsSync(REGISTRY_PATH) ? validateRegistry(JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))) : { version: 1, avatars: [] };
const rules = process.argv[3] ? JSON.parse(readFileSync(process.argv[3], 'utf8')) : [];
if (!Array.isArray(rules) || rules.some(rule => !rule || typeof rule.from !== 'string' || typeof rule.to !== 'string' || typeof rule.prefix !== 'boolean')) throw new Error('Invalid alias rules');
const avatars = reconcile(sourceFiles(ref), previous, rules).sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
const registry = validateRegistry({ version: 1, sourceRevision, avatars });
identityIndex(registry); legacyIdentityIndex(registry);
writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2) + '\n');
console.log(JSON.stringify({ sourceRevision, active: avatars.filter(item => item.active).length, retired: avatars.filter(item => !item.active).length,
  historicalAliases: avatars.reduce((sum, item) => sum + item.aliases.length, 0), output: REGISTRY_PATH }));
