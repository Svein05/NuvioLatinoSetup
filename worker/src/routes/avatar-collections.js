import { json, readJson, WorkerError } from '../middleware/http.js';
import { sharedAccess } from '../middleware/shared-access.js';
import { SOURCE, validSha } from '../avatar-sync/config.js';
import { syncGitHub, readHead } from '../avatar-sync/github.js';
import { createPathReader } from '../avatar-sync/path-tree.js';
import { syncStub, assertSyncSource } from '../avatar-sync/service.js';
import { invalidatePublicCatalog } from './public-metadata.js';

function segment(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 120
    || value.startsWith('.') || /[/\\%]/.test(value) || [...value].some(char => char.charCodeAt(0) < 32)) {
    throw new WorkerError('Nombre de carpeta inválido.');
  }
  return value.normalize('NFC');
}

async function renameCollection(payload, env, fetchImpl) {
  const style = segment(payload.style), from = segment(payload.from), to = segment(payload.to);
  if (from === to) throw new WorkerError('El nombre nuevo debe ser diferente.');
  const client = syncGitHub(SOURCE, env.GITHUB_TOKEN, fetchImpl);
  const parent = await readHead(client, SOURCE.branch);
  const commit = await client.request(`git/commits/${parent}`);
  if (!validSha(commit.tree?.sha)) throw new WorkerError('No se pudo leer la colección.', 502);
  const read = createPathReader(client, commit.tree.sha);
  const oldPath = SOURCE.prefix + style + '/' + from;
  const newPath = SOURCE.prefix + style + '/' + to;
  const previous = await read(oldPath);
  if (previous?.type !== 'tree') throw new WorkerError('La colección no existe.', 404);
  if (await read(newPath)) throw new WorkerError('Ya existe una colección con ese nombre.', 409);
  const entries = [{ path: oldPath, sha: null, type: 'tree', mode: '040000' },
    { path: newPath, sha: previous.sha, type: 'tree', mode: '040000' }];
  const tree = await client.request('git/trees', { method: 'POST', body: { base_tree: commit.tree.sha, tree: entries } });
  if (!validSha(tree.sha)) throw new WorkerError('No se confirmó el cambio de carpeta.', 502);
  const created = await client.request('git/commits', { method: 'POST', body: {
    parents: [parent], tree: tree.sha, message: `feat(avatars): rename collection ${from} to ${to} [skip ci]`,
  } });
  if (!validSha(created.sha)) throw new WorkerError('No se confirmó el commit de la colección.', 502);
  const queue = syncStub(env);
  try { await queue.prepare({ revision: created.sha, parent, tree: commit.tree.sha, entries,
    renames: [{ from: oldPath + '/', to: newPath + '/', prefix: true }] }); }
  catch { throw new WorkerError('No se pudo registrar el cambio pendiente. La colección no se renombró.', 503, 'failed'); }
  try {
    const updated = await client.request(`git/refs/heads/${SOURCE.branch}`, { method: 'PATCH', body: { sha: created.sha, force: false } });
    if (updated.object?.sha !== created.sha) throw new WorkerError('No se confirmó la publicación de la colección.', 502, 'unknown');
  } catch (error) {
    if (error.outcome === 'failed') {
      try { await queue.rejected(created.sha); } catch { /* The prepared operation still checks the source. */ }
    }
    throw error;
  }
  try { await queue.confirmed(created.sha); } catch { /* The prepared operation verifies the source independently. */ }
  try { await invalidatePublicCatalog(env); } catch { /* The public cache retries independently. */ }
  return { success: true, commit: `https://github.com/${SOURCE.owner}/${SOURCE.repository}/commit/${created.sha}`,
    sync: { status: 'pending' } };
}

export async function avatarCollectionsRoute(request, env, fetchImpl) {
  if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  const payload = await readJson(request, 4096);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new WorkerError('Cuerpo inválido.');
  if (sharedAccess(payload.password, payload.email, env) !== 'admin') throw new WorkerError('Renombrar colecciones requiere administración.', 403);
  if (payload.action !== 'rename') throw new WorkerError('Acción inválida.');
  assertSyncSource(env);
  return json(await renameCollection(payload, env, fetchImpl));
}
