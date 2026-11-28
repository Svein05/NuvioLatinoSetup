import { posterFeedRoute } from './routes/poster-feed.js';
import { refreshPosterFeed } from './services/poster-feed.js';
import { corsHeaders, json } from './middleware/http.js';
import { collaboratorRoute } from './routes/collaborators.js';
import { proxyRoute } from './routes/proxy.js';
import { avatarRankingRoute } from './routes/avatar-ranking.js';
import { avatarSuggestionsRoute } from './routes/avatar-suggestions.js';
import { completionsRoute } from './routes/completions.js';
import { metricsResponse } from './middleware/production-metrics.js';
import { publicMetadataRoute } from './routes/public-metadata.js';
import { validateTorboxRoute } from './routes/debrid-validation.js';
import { avatarSyncRoute } from './routes/avatar-sync.js';
import { assertSyncSource, syncStub } from './avatar-sync/service.js';
import { syncEnabled } from './avatar-sync/config.js';
import { avatarAdminRoute } from './routes/avatar-admin.js';
import { avatarMirrorRoute } from './routes/avatar-mirror.js';
import { avatarCollectionsRoute } from './routes/avatar-collections.js';
import { avatarPathsRoute } from './routes/avatar-paths.js';

/** Dependency injection keeps all tests offline and independent of private credentials. */
export function createWorker({ fetchImpl = fetch, now = Date.now } = {}) {
  return {
    async scheduled(_event, env) {
      if (_event.cron === '*/5 * * * *') {
        if (!syncEnabled(env)) return;
        assertSyncSource(env);
        return await syncStub(env).enqueue();
      }
      try { return await refreshPosterFeed(env, { fetchImpl, now }); }
      catch (error) {
        console.error('Weekly poster refresh failed; previous snapshot retained.');
        if (/^Poster (feed|source|artwork)|^Invalid poster|^Insufficient valid poster/.test(error.message)) console.error(error.message);
        throw new Error('Weekly poster refresh failed', { cause: error });
      }
    },
    async fetch(request, env, context) {
      try {
        if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
        const { pathname } = new URL(request.url);
        if (pathname === '/api/avatars/sync') return await avatarSyncRoute(request, env);
        if (pathname === '/api/avatars/admin') return await avatarAdminRoute(request, env, fetchImpl);
        if (pathname === '/api/avatars/mirror') return await avatarMirrorRoute(request, env);
        if (pathname === '/api/avatars/collections') return await avatarCollectionsRoute(request, env, fetchImpl);
        if (pathname === '/api/avatars/resolve') return await avatarPathsRoute(request, env, fetchImpl);
        if (pathname === '/api/debrid/torbox/validate') return await validateTorboxRoute(request, fetchImpl);
        if (['/api/avatars/catalog', '/api/repository/stars'].includes(pathname)) {
          return await publicMetadataRoute(request, env, { kind: pathname.endsWith('catalog') ? 'catalog' : 'stars', fetchImpl, now, context });
        }
        if (pathname === '/api/completions') return metricsResponse(await completionsRoute(request, env, { fetchImpl, now }));
        if (pathname === '/api/poster-feed') return await posterFeedRoute(request, env);
        if (pathname === '/api/avatars/suggestions') return await avatarSuggestionsRoute(request, env, fetchImpl);
        if (['/api/avatars/ranking', '/api/avatars/usage'].includes(pathname)) return metricsResponse(await avatarRankingRoute(request, env, fetchImpl));
        if (['/api/verify-auth', '/api/save-staged-changes'].includes(pathname)) {
          return await collaboratorRoute(request, env, { publish: pathname.endsWith('save-staged-changes'), fetchImpl, context });
        }
        if (pathname.startsWith('/http')) return await proxyRoute(request, env, fetchImpl);
        if (pathname !== '/') return json({ error: 'Ruta no encontrada.' }, 404);
        return json({ status: 'active', message: 'Nuvio Worker activo' });
      } catch (error) {
        return json({ error: error.status ? error.message : 'No se pudo completar la operación.',
          outcome: error.outcome || 'unknown' }, error.status || 502);
      }
    },
  };
}

export default createWorker();
