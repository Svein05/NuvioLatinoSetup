import { json, readJson, WorkerError } from '../middleware/http.js';
import { sharedAccess } from '../middleware/shared-access.js';
/** Old clients must update rather than execute a collection edit immediately. */
export async function avatarCollectionsRoute(request, env) {
  if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
  const payload = await readJson(request, 4096);
  if (sharedAccess(payload?.password, payload?.email, env) !== 'admin') throw new WorkerError('Se requiere administración.', 403);
  throw new WorkerError('Actualiza Avatar Sync. Los cambios de colección ahora se preparan en la cola y se publican juntos.', 409, 'failed');
}
