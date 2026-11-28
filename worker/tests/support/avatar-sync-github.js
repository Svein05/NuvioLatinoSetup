import { createHash } from 'node:crypto';
import { SOURCE, TARGET } from '../../src/avatar-sync/config.js';

export const sourcePath = 'assets/profile_icons/Style/Series/Hero.webp';
export const targetPath = 'assets/Style/Series/Hero.webp';
export const syncEnv = { AVATAR_SYNC_ENABLED: 'true', GITHUB_TOKEN: 'synthetic-source',
  AVATAR_SYNC_TOKEN: 'synthetic-destination', ADMIN_PASSWORD: 'synthetic-admin', MODDER_PASSWORD: 'synthetic-modder' };
const hash = value => createHash('sha1').update(value).digest('hex');
export const blobHash = value => hash(Buffer.concat([Buffer.from(`blob ${Buffer.byteLength(value)}\0`), Buffer.from(value)]));

function saveSnapshot(server, files, kind) {
  const entries = Object.entries(files).map(([path, value]) => {
    const sha = blobHash(value);
    server.blobs.set(sha, Buffer.from(value).toString('base64'));
    return { path, sha, type: 'blob', mode: '100644' };
  });
  const tree = hash(JSON.stringify(entries));
  const revision = hash(`${kind}:${++server.sequence}:${tree}`);
  server.trees.set(tree, entries);
  server.commits.set(revision, { tree, parent: server[`${kind}Head`] });
  server[`${kind}Head`] = revision;
  return revision;
}

function getResource(server, resource, kind) {
  if (resource === 'git/ref/heads/main') return Response.json({ object: { sha: server[`${kind}Head`] } });
  const sha = resource.split('/')[2]?.split('?')[0];
  if (resource.startsWith('git/commits/')) return Response.json({ sha, tree: { sha: server.commits.get(sha)?.tree } });
  if (resource.startsWith('git/trees/')) {
    const tree = server.commits.get(sha)?.tree || sha;
    return Response.json({ sha, tree: server.trees.get(tree), truncated: server.truncated || false });
  }
  if (resource.startsWith('git/blobs/')) return Response.json({ sha, encoding: 'base64', content: server.blobs.get(sha) });
  throw new Error(`Unexpected synthetic read: ${resource}`);
}

function createTree(server, body) {
  const entries = new Map(server.trees.get(body.base_tree).map(entry => [entry.path, entry]));
  for (const entry of body.tree) {
    if (entry.sha === null) { entries.delete(entry.path); continue; }
    const sha = entry.content === undefined ? entry.sha : blobHash(entry.content);
    if (entry.content !== undefined) server.blobs.set(sha, Buffer.from(entry.content).toString('base64'));
    entries.set(entry.path, { path: entry.path, sha, type: entry.type, mode: entry.mode });
  }
  const values = [...entries.values()];
  const sha = hash(JSON.stringify(values));
  server.trees.set(sha, values);
  return Response.json({ sha });
}

function writeResource(server, resource, body) {
  if (resource === 'git/blobs') {
    const content = Buffer.from(body.content, 'base64');
    const sha = blobHash(content);
    server.blobs.set(sha, body.content);
    return Response.json({ sha });
  }
  if (resource === 'git/trees') return createTree(server, body);
  if (resource === 'git/commits') {
    const sha = hash(JSON.stringify(body) + ++server.sequence);
    server.commits.set(sha, { tree: body.tree, parent: body.parents[0] });
    return Response.json({ sha });
  }
  if (resource === 'git/refs/heads/main') {
    if (body.force !== false) throw new Error('Forced synthetic update');
    if (server.commits.get(body.sha).parent !== server.targetHead) return Response.json({}, { status: 422 });
    server.targetHead = body.sha;
    return Response.json({ object: { sha: body.sha } });
  }
  throw new Error(`Unexpected synthetic write: ${resource}`);
}

export function createSyntheticGitHub({ source = { [sourcePath]: 'RIFF0000WEBPinitial' }, target = {} } = {}) {
  const server = { blobs: new Map(), trees: new Map(), commits: new Map(), calls: [], sequence: 0 };
  server.source = files => saveSnapshot(server, files, 'source');
  server.target = files => saveSnapshot(server, files, 'target');
  server.targetFiles = () => Object.fromEntries(server.trees.get(server.commits.get(server.targetHead).tree)
    .map(entry => [entry.path, Buffer.from(server.blobs.get(entry.sha), 'base64').toString()]));
  server.source(source); server.target(target);
  server.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const kind = path.startsWith(`/repos/${SOURCE.owner}/${SOURCE.repository}/`) ? 'source' : 'target';
    if (!path.startsWith(`/repos/${kind === 'source' ? SOURCE.owner : TARGET.owner}/${kind === 'source' ? SOURCE.repository : TARGET.repository}/`)) {
      throw new Error('Unexpected outbound host or repository');
    }
    const resource = path.split('/').slice(4).join('/');
    const call = { kind, resource, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined };
    server.calls.push(call);
    if (new Headers(options.headers).get('Authorization') !== `Bearer ${kind === 'source' ? syncEnv.GITHUB_TOKEN : syncEnv.AVATAR_SYNC_TOKEN}`) {
      return Response.json({}, { status: 401 });
    }
    const failure = await server.fault?.(call);
    if (failure) return failure;
    if (call.method === 'GET') return getResource(server, resource, kind);
    if (kind !== 'target') throw new Error('Source writes forbidden in mirror fixture');
    return writeResource(server, resource, call.body);
  };
  return server;
}

export function memorySyncStore() {
  let state = {};
  let files = [];
  let edits = [];
  return { read: () => ({ ...state }), patch: patch => { state = { ...state, ...patch }; },
    plan: (wanted, changes, patch) => { files = structuredClone(wanted); edits = structuredClone(changes); state = { ...state, ...patch }; },
    files: () => structuredClone(files), edits: () => edits.map(({ path, sha }) => ({ path, sha })),
    pending: () => edits.filter(entry => !entry.ready).slice(0, 3),
    ready: path => { edits.find(entry => entry.path === path).ready = true; },
    progress: () => ({ total: edits.length, copied: edits.filter(entry => entry.ready).length }),
  };
}
