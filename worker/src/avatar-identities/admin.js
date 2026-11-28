import { WorkerError, json } from '../middleware/http.js';
import { avatarRedis } from '../integrations/avatar-redis.js';
import { readIdentitySource } from './source.js';
import { prepareIdentityMigration, runIdentityMigration } from './migration.js';

/** Admin-only preview/apply; never migrate production as a side effect of deploying code. */
export async function identityMigrationAdmin(payload, env, fetchImpl) {
  if (!['production', 'testing'].includes(payload.environment)) throw new WorkerError('Selecciona el entorno de la migración.');
  const apply = payload.action === 'ranking-migration-apply';
  const redis = avatarRedis(env, fetchImpl), source = await readIdentitySource(env, fetchImpl, { force: true, verify: true });
  const prepared = await prepareIdentityMigration(redis, source, payload.environment);
  if (apply && (payload.confirm !== true || payload.fingerprint !== prepared.fingerprint)) {
    throw new WorkerError('Revisa la vista previa actual antes de confirmar la migración.', 409);
  }
  const result = await runIdentityMigration(redis, prepared, apply ? 'apply' : 'preview');
  const response = json({ success: true, ...result, environment: payload.environment, fingerprint: prepared.fingerprint,
    revision: source.revision, registrySha: source.registrySha, identities: source.registry.avatars.length,
    unresolved: prepared.unresolved, backup: apply ? undefined : { legacy: prepared.raw },
    message: prepared.unresolved.length ? 'Los usos sin ruta reconocida se conservarán separados hasta resolver su identidad.' : undefined });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
