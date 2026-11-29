import { WorkerError, json, readJson } from '../middleware/http.js';
import { sharedAccess } from '../middleware/shared-access.js';
import { validateAvatarBatch } from '../services/avatar-batch.js';
import { publishAvatars } from '../services/publish-avatars.js';
import { createGitHubClient } from '../integrations/github.js';
import { invalidatePublicCatalog } from './public-metadata.js';
import { assertSyncSource, pendingSync, syncStub } from '../avatar-sync/service.js';
import { syncEnabled } from '../avatar-sync/config.js';
import { invalidateIdentityCache, stableIdentitiesEnabled } from '../avatar-identities/source.js';

export async function collaboratorRoute(request, env, { publish, fetchImpl }) {
  if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  const payload = await readJson(request);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new WorkerError('Cuerpo inválido.');
  const role = sharedAccess(payload.password, payload.email, env);
  if (!role) return json({ error: 'Credenciales de colaborador no válidas o correo no autorizado.' }, 401);
  if (!publish) return json({ success: true, role });
  const batch = validateAvatarBatch(payload);
  let lifecycle = {};
  if (syncEnabled(env)) {
    assertSyncSource(env);
    const queue = syncStub(env);
    lifecycle = { prepared: async operation => {
      try { return await queue.prepare(operation); }
      catch { throw new WorkerError('No se pudo registrar la sincronización pendiente. No se publicó el lote; vuelve a intentarlo.', 503, 'failed'); }
    },
      confirmed: revision => queue.confirmed(revision), rejected: revision => queue.rejected(revision) };
  }
  lifecycle.requireIdentities = stableIdentitiesEnabled(env);
  const result = await publishAvatars(batch, createGitHubClient(env, fetchImpl), lifecycle);
  try { await Promise.all([invalidatePublicCatalog(env), invalidateIdentityCache(env)]); }
  catch { console.warn('Catalog cache invalidation failed after a confirmed publication.'); }
  return json(syncEnabled(env) ? { ...result, sync: pendingSync(env) } : result);
}
