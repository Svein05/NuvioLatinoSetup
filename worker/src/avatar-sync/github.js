import { readBodyBytes } from '../middleware/http.js';
import { SyncError, validSha } from './config.js';

function rejection(response, method) {
  const limited = response.status === 429 || (response.status === 403
    && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
  const retryAfter = Math.max(Number(response.headers.get('retry-after')) * 1000 || 0,
    limited ? (Number(response.headers.get('x-ratelimit-reset')) * 1000 || 0) - Date.now() : 0);
  const error = new SyncError(limited ? 'GitHub limitó las solicitudes; la sincronización se reintentará.'
    : `GitHub rechazó la sincronización (HTTP ${response.status}). Revisa permisos, rama y conflictos.`, {
    permanent: !limited && [400, 401, 403, 404, 422].includes(response.status),
    outcome: method === 'PATCH' && response.status >= 500 ? 'unknown' : 'failed', retryAfter,
  });
  error.refUpdate = method === 'PATCH';
  return error;
}

/** Separate credentials: the destination token is never sent to the source repository. */
export function syncGitHub(repository, token, fetchImpl = fetch) {
  if (!token) throw new SyncError('Falta configurar la credencial de sincronización en el servidor.', { permanent: true });
  async function request(resource, { method = 'GET', body } = {}) {
    let response;
    try {
      response = await fetchImpl(`https://api.github.com/repos/${repository.owner}/${repository.repository}/${resource}`, {
        method, redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'User-Agent': 'NuvioAvatarSync', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new SyncError('GitHub no confirmó la respuesta; se comprobará el estado antes de continuar.', { outcome: 'unknown' }); }
    if (!response.ok) throw rejection(response, method);
    try { return JSON.parse(new TextDecoder().decode(await readBodyBytes(response, 12 * 1024 * 1024))); }
    catch (error) {
      throw new SyncError('La respuesta de GitHub es incompleta o demasiado grande.', {
        outcome: 'unknown', permanent: error.status === 413,
      });
    }
  }
  return { request };
}

export async function readHead(client, branch) {
  const result = await client.request(`git/ref/heads/${encodeURIComponent(branch)}`);
  if (!validSha(result.object?.sha)) throw new SyncError('GitHub devolvió una revisión inválida.');
  return result.object.sha;
}

export async function readTree(client, revision) {
  const result = await client.request(`git/trees/${revision}?recursive=1`);
  if (result.truncated || !Array.isArray(result.tree) || !validSha(result.sha)) {
    throw new SyncError('El árbol de archivos está incompleto; no se modificará el destino.', { permanent: true });
  }
  return { sha: result.sha, entries: result.tree };
}

export async function readBlob(client, sha) {
  const result = await client.request(`git/blobs/${sha}`);
  if (result.encoding !== 'base64' || typeof result.content !== 'string' || result.sha !== sha) {
    throw new SyncError('GitHub devolvió un archivo inválido.');
  }
  return result.content.replace(/\s/g, '');
}
