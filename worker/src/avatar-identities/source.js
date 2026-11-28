import { WorkerError } from '../middleware/http.js';
import { syncGitHub } from '../avatar-sync/github.js';
import { SOURCE } from '../avatar-sync/config.js';
import { createPathReader } from '../avatar-sync/path-tree.js';
import { REGISTRY_PATH, decodeRegistry } from './registry.js';

const cacheKey = 'avatar-identities:v1';
const generations = new WeakMap();

export function stableIdentitiesEnabled(env) { return env.AVATAR_IDENTITIES_MODE === 'stable'; }

export async function invalidateIdentityCache(env) {
  const kv = env.POSTER_FEED_KV;
  if (!kv) return;
  generations.set(kv, (generations.get(kv) || 0) + 1);
  await kv.delete(cacheKey);
}

export async function readIdentitySource(env, fetchImpl, { force = false, verify = false } = {}) {
  const kv = env.POSTER_FEED_KV, generation = kv ? generations.get(kv) || 0 : 0;
  if (kv && !force && !verify) {
    const cached = await kv.get(cacheKey, 'json').catch(() => null);
    if (cached?.expiresAt > Date.now() && typeof cached.encoded === 'string') {
      return { registry: decodeRegistry(cached.encoded), revision: cached.revision, registrySha: cached.registrySha };
    }
  }
  const client = syncGitHub(SOURCE, env.GITHUB_TOKEN, fetchImpl);
  const reference = await client.request(`git/ref/heads/${SOURCE.branch}`), revision = reference.object?.sha;
  if (!/^[a-f0-9]{40}$/.test(revision || '')) throw new WorkerError('Revisión de identidades inválida.', 502);
  const commit = await client.request(`git/commits/${revision}`);
  const read = createPathReader(client, commit.tree?.sha), entry = await read(REGISTRY_PATH);
  if (entry?.type !== 'blob' || entry.mode !== '100644') throw new WorkerError('El registro de avatares todavía no está publicado.', 503);
  const blob = await client.request(`git/blobs/${entry.sha}`);
  if (blob.sha !== entry.sha || blob.encoding !== 'base64') throw new WorkerError('Registro de avatares inválido.', 502);
  const registry = decodeRegistry(blob.content);
  if (verify) await verifyIdentityTree(client, commit.tree.sha, registry);
  if (kv && generation === (generations.get(kv) || 0)) {
    await kv.put(cacheKey, JSON.stringify({ encoded: blob.content, revision, registrySha: entry.sha, expiresAt: Date.now() + 60000 }),
      { expirationTtl: 60 }).catch(() => console.warn('Avatar identity cache could not be refreshed.'));
  }
  return { registry, revision, registrySha: entry.sha };
}

// Full tree comparison is an administrator activation check, never part of normal uploads.
async function verifyIdentityTree(client, tree, registry) {
  const result = await client.request(`git/trees/${tree}?recursive=1`);
  if (result.truncated || !Array.isArray(result.tree)) throw new WorkerError('No se pudo verificar el catálogo completo.', 503);
  const files = new Map(result.tree.filter(item => item.path.startsWith(SOURCE.prefix)
    && /\.(webp|png|jpe?g|svg)$/i.test(item.path)).map(item => [item.path.slice(SOURCE.prefix.length), item]));
  const active = registry.avatars.filter(item => item.active);
  if (files.size !== active.length || active.some(item => files.get(item.path)?.sha !== item.sha
    || files.get(item.path)?.mode !== '100644')) throw new WorkerError('Las imágenes y sus identidades no coinciden; actualiza el registro antes de migrar.', 409);
}
