import { json, readJson, WorkerError } from '../middleware/http.js';
import { sharedAccess } from '../middleware/shared-access.js';
import { SOURCE, TARGET } from '../avatar-sync/config.js';
import { syncGitHub, readHead } from '../avatar-sync/github.js';
import { syncStub } from '../avatar-sync/service.js';
import { avatarActivity } from '../avatar-sync/activity.js';
import { publicMetadataRoute } from './public-metadata.js';
import { identityMigrationAdmin } from '../avatar-identities/admin.js';

async function repositoryInfo(repository, token, fetchImpl) {
  try {
    const client = syncGitHub(repository, token, fetchImpl);
    const revision = await readHead(client, repository.branch);
    return { repository: `${repository.owner}/${repository.repository}`, branch: repository.branch,
      prefix: repository.prefix, revision, available: true };
  } catch (error) {
    return { repository: `${repository.owner}/${repository.repository}`, branch: repository.branch,
      prefix: repository.prefix, available: false, message: error.message };
  }
}

export async function avatarAdminRoute(request, env, fetchImpl) {
  if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  const payload = await readJson(request, 4096);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new WorkerError('Cuerpo inválido.');
  const role = sharedAccess(payload.password, payload.email, env);
  if (!role) throw new WorkerError('Credenciales de colaborador no válidas.', 401);
  if (['ranking-migration-preview', 'ranking-migration-apply'].includes(payload.action)) {
    if (role !== 'admin') throw new WorkerError('Esta acción requiere administración.', 403);
    return identityMigrationAdmin(payload, env, fetchImpl);
  }
  if (payload.action === 'catalog') {
    const response = await publicMetadataRoute(new Request(request.url), env, {
      kind: 'catalog', fetchImpl, now: Date.now, force: true,
    });
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
  const queue = syncStub(env);
  if (payload.action === 'history') return json({ success: true, items: await avatarActivity(queue, env, fetchImpl) });
  if (payload.action && payload.action !== 'overview') throw new WorkerError('Acción inválida.');
  const [source, target, sync] = await Promise.all([
    repositoryInfo(SOURCE, env.GITHUB_TOKEN, fetchImpl), repositoryInfo(TARGET, env.AVATAR_SYNC_TOKEN, fetchImpl),
    queue.getStatus(),
  ]);
  return json({ success: true, role, source, target, sync });
}
