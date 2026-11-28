import { json, readJson, WorkerError } from '../middleware/http.js';
import { sharedAccess } from '../middleware/shared-access.js';
import { syncStub } from '../avatar-sync/service.js';

export async function avatarMirrorRoute(request, env) {
  if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  const payload = await readJson(request, 4096);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new WorkerError('Cuerpo inválido.');
  if (sharedAccess(payload.password, payload.email, env) !== 'admin') throw new WorkerError('Sync requiere una sesión de administración.', 403);
  const queue = syncStub(env);
  try {
    if (payload.action === 'preview') return json({ success: true, preview: await queue.previewMirror() });
    if (payload.action === 'apply' && payload.confirm === true && typeof payload.id === 'string'
      && /^[a-f0-9-]{36}$/.test(payload.id)) return json({ success: true, ...await queue.applyMirror(payload.id) });
    throw new WorkerError('Revisa y confirma una comparación antes de aplicar Sync.');
  } catch (error) {
    if (error instanceof WorkerError) throw error;
    throw new WorkerError(error.message || 'No se pudo completar Sync. No vuelvas a publicar los iconos.', 409);
  }
}
