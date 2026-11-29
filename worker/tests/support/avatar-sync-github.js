import { createHash } from 'node:crypto';
import { SOURCE, TARGET } from '../../src/avatar-sync/config.js';
export const sourcePath = 'assets/profile_icons/Style/Series/Hero.webp';
export const targetPath = 'assets/Style/Series/Hero.webp';
export const syncEnv = { AVATAR_SYNC_ENABLED: 'true', GITHUB_TOKEN: 'synthetic-source', AVATAR_SYNC_TOKEN: 'synthetic-destination', ADMIN_PASSWORD: 'synthetic-admin', MODDER_PASSWORD: 'synthetic-modder' };
const hash = value => createHash('sha1').update(value).digest('hex');
export const blobHash = value => hash(Buffer.concat([Buffer.from(`blob ${Buffer.byteLength(value)}\0`), Buffer.from(value)]));
function treeFrom(server, entries) {
  const grouped = new Map(), direct = [];
  for (const entry of entries) {
    const slash = entry.path.indexOf('/');
    if (slash < 0) direct.push(entry);
    else {
      const name = entry.path.slice(0, slash);
      if (!grouped.has(name)) grouped.set(name, []);
      grouped.get(name).push({ ...entry, path: entry.path.slice(slash + 1) });
    }
  }
  for (const [path, children] of grouped) direct.push({ path, type: 'tree', mode: '040000', sha: treeFrom(server, children) });
  direct.sort((a, b) => a.path.localeCompare(b.path));
  const normalized = direct.map(({ path, sha, type, mode }) => ({ path, sha, type, mode }));
  const sha = hash(JSON.stringify(normalized)); server.trees.set(sha, normalized); return sha;
}
function flatten(server, sha, prefix = '') {
  return (server.trees.get(sha) || []).flatMap(entry => entry.type === 'tree'
    ? [{ ...entry, path: prefix + entry.path }, ...flatten(server, entry.sha, prefix + entry.path + '/')]
    : [{ ...entry, path: prefix + entry.path }]);
}
function snapshot(server, files, kind) {
  const entries = Object.entries(files).map(([path, content]) => {
    const sha = blobHash(content); server.blobs.set(sha, Buffer.from(content).toString('base64'));
    return { path, type: 'blob', mode: '100644', sha };
  });
  const tree = treeFrom(server, entries), sha = hash(`${kind}:${++server.sequence}:${tree}`);
  server.commits.set(sha, { tree, parent: server[`${kind}Head`] }); server[`${kind}Head`] = sha; return sha;
}
function read(server, resource, kind, recursive) {
  if (resource === 'git/ref/heads/main') return Response.json({ object: { sha: server[`${kind}Head`] } });
  if (resource.startsWith('compare/')) {
    const [base, head] = resource.slice(8).split('...'); let cursor = head;
    while (cursor && cursor !== base) cursor = server.commits.get(cursor)?.parent;
    return Response.json({ status: base === head ? 'identical' : cursor ? 'ahead' : 'diverged' });
  }
  const sha = resource.split('/')[2];
  if (resource.startsWith('git/commits/')) return Response.json({ sha, tree: { sha: server.commits.get(sha)?.tree } });
  if (resource.startsWith('git/trees/')) {
    const tree = server.commits.get(sha)?.tree || sha;
    return Response.json({ sha: tree, tree: recursive ? flatten(server, tree) : server.trees.get(tree), truncated: Boolean(server.truncated) });
  }
  if (resource.startsWith('git/blobs/')) return Response.json({ sha, encoding: 'base64', content: server.blobs.get(sha) });
  if (resource.startsWith('contents/')) {
    const path = decodeURIComponent(resource.slice(9));
    return Response.json(flatten(server, server.commits.get(server[`${kind}Head`]).tree).find(entry => entry.path === path) || {});
  }
  throw new Error(`Unexpected read ${resource}`);
}
function buildTree(server, body) {
  const entries = new Map(flatten(server, body.base_tree).filter(entry => entry.type !== 'tree').map(entry => [entry.path, entry]));
  for (const entry of body.tree) {
    for (const path of entries.keys()) if (path === entry.path || path.startsWith(entry.path + '/')) entries.delete(path);
    if (entry.sha === null) continue;
    if (entry.type === 'tree') {
      for (const child of flatten(server, entry.sha).filter(item => item.type !== 'tree')) entries.set(entry.path + '/' + child.path, { ...child, path: entry.path + '/' + child.path });
    } else entries.set(entry.path, { path: entry.path, sha: entry.sha, mode: entry.mode, type: entry.type });
  }
  return Response.json({ sha: treeFrom(server, [...entries.values()]) });
}
function write(server, resource, body, kind) {
  if (resource === 'git/blobs') {
    const bytes = Buffer.from(body.content, body.encoding === 'utf-8' ? 'utf8' : 'base64');
    const sha = blobHash(bytes); server.blobs.set(sha, bytes.toString('base64')); return Response.json({ sha });
  }
  if (resource === 'git/trees') return buildTree(server, body);
  if (resource === 'git/commits') {
    const sha = hash(JSON.stringify(body) + ++server.sequence); server.commits.set(sha, { tree: body.tree, parent: body.parents[0] }); return Response.json({ sha });
  }
  if (resource === 'git/refs/heads/main') {
    if (body.force !== false) throw new Error('Forced update');
    if (server.commits.get(body.sha).parent !== server[`${kind}Head`]) return Response.json({}, { status: 422 });
    server[`${kind}Head`] = body.sha; return Response.json({ object: { sha: body.sha } });
  }
  throw new Error(`Unexpected write ${resource}`);
}
export function createSyntheticGitHub({ source = { [sourcePath]: 'RIFF0000WEBPinitial' }, target = {} } = {}) {
  const server = { blobs: new Map(), trees: new Map(), commits: new Map(), calls: [], sequence: 0 };
  server.source = files => snapshot(server, files, 'source'); server.target = files => snapshot(server, files, 'target');
  server.targetFiles = () => Object.fromEntries(flatten(server, server.commits.get(server.targetHead).tree).filter(entry => entry.type === 'blob').map(entry => [entry.path, Buffer.from(server.blobs.get(entry.sha), 'base64').toString()]));
  server.sourceFiles = () => Object.fromEntries(flatten(server, server.commits.get(server.sourceHead).tree).filter(entry => entry.type === 'blob').map(entry => [entry.path, Buffer.from(server.blobs.get(entry.sha), 'base64').toString()]));
  server.source(source); server.target(target);
  server.fetch = async (url, options = {}) => {
    const parsed = new URL(url), path = parsed.pathname;
    const kind = path.startsWith(`/repos/${SOURCE.owner}/${SOURCE.repository}/`) ? 'source' : 'target';
    const repo = kind === 'source' ? SOURCE : TARGET;
    if (parsed.hostname !== 'api.github.com' || !path.startsWith(`/repos/${repo.owner}/${repo.repository}/`)) throw new Error('Unexpected host/repository');
    const resource = path.split('/').slice(4).join('/');
    const call = { kind, resource, recursive: parsed.searchParams.get('recursive') === '1', method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined }; server.calls.push(call);
    if (new Headers(options.headers).get('Authorization') !== `Bearer ${kind === 'source' ? syncEnv.GITHUB_TOKEN : syncEnv.AVATAR_SYNC_TOKEN}`) return Response.json({}, { status: 401 });
    const failure = await server.fault?.(call); if (failure) return failure;
    return call.method === 'GET' ? read(server, resource, kind, call.recursive) : write(server, resource, call.body, kind);
  };
  return server;
}
export function publication(server, files) {
  const parent = server.sourceHead, tree = server.commits.get(parent).tree;
  const before = new Map(flatten(server, tree).filter(e => e.type !== 'tree').map(e => [e.path, e]));
  const revision = server.source(files), after = new Map(flatten(server, server.commits.get(revision).tree).filter(e => e.type !== 'tree').map(e => [e.path, e]));
  const entries = [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path)?.sha !== after.get(path)?.sha).map(path => after.get(path) || { ...before.get(path), sha: null });
  return { revision, parent, tree, entries };
}
