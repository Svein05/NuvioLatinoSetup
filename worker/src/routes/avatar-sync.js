import { json, readJson, WorkerError } from '../middleware/http.js';
import { sharedAccess } from '../middleware/shared-access.js';
import { assertSyncSource, pendingSync, syncStub } from '../avatar-sync/service.js';
import { syncEnabled } from '../avatar-sync/config.js';

export async function avatarSyncRoute(request, env) {
  if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  const payload = await readJson(request, 4096);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new WorkerError('Cuerpo inválido.');
  const role = sharedAccess(payload?.password, payload?.email, env);
  if (!role) throw new WorkerError('Credenciales de colaborador no válidas.', 401);
  const retry = payload.action === 'retry';
  if (payload.revision !== undefined && (typeof payload.revision !== 'string' || !/^[a-f0-9]{40}$/.test(payload.revision))) throw new WorkerError('Revisión inválida.');
  if (payload.action && !['status', 'retry'].includes(payload.action)) throw new WorkerError('Acción inválida.');
  if (retry && role !== 'admin') throw new WorkerError('Solo administración puede iniciar o reintentar la sincronización.', 403);
  if (!syncEnabled(env)) return json({ success: true, sync: pendingSync(env), canRetry: role === 'admin' });
  try {
    assertSyncSource(env);
    const stub = syncStub(env);
    const sync = payload.revision
      ? retry ? await stub.retryPublication(payload.revision) : await stub.getPublicationStatus(payload.revision)
      : retry ? await stub.enqueue({ retry: true }) : await stub.getStatus();
    return json({ success: true, sync, canRetry: role === 'admin' && (payload.revision ? Boolean(sync.retryable) : true) });
  } catch {
    throw new WorkerError('No se pudo consultar la sincronización. La publicación principal se conserva.', 503);
  }
}
