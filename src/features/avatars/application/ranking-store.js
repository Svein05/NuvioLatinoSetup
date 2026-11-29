import { createJsonStore } from '../../../shared/storage/json-store.js';

export function createAvatarRankingStore({ local, now = Date.now, reportWarning = console.warn }) {
  const cache = createJsonStore({ key: 'nuvio_avatar_ranks_cached_top', storage: local, reportWarning });
  const summary = createJsonStore({ key: 'nuvio_avatar_ranks_cached_summary', storage: local, reportWarning });
  return {
    read: () => cache.read(),
    readSummary: () => summary.read(),
    saveSummary: value => summary.write(value),
    save(items) {
      cache.write(items);
      try { local.setItem('nuvio_avatar_ranks_cached_ts', String(now())); }
      catch { reportWarning('No se pudo guardar la fecha del ranking.'); }
    },
    confirm() {
      cache.clear();
      summary.clear();
    },
  };
}
