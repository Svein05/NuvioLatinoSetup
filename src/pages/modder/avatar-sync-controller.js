const LABELS = {
  pending: 'Sincronización pendiente con Avatar Hub',
  syncing: 'Sincronizando con Avatar Hub…',
  completed: 'Sin pendientes de sincronización con Avatar Hub',
  attention: 'La sincronización requiere atención',
};

function renderSync(sync, canRetry) {
  const panel = document.getElementById('avatarSyncPanel');
  if (!panel) return;
  const enabled = Boolean(LABELS[sync?.status]);
  panel.classList.toggle('hidden', !enabled);
  if (!enabled) return;
  const label = document.getElementById('avatarSyncLabel');
  label.textContent = LABELS[sync.status];
  label.classList.toggle('text-emerald-300', sync.status === 'completed');
  label.classList.toggle('text-rose-300', sync.status === 'attention');
  const progress = sync.total > 0 && sync.status === 'syncing' ? ` Preparados ${sync.copied} de ${sync.total} cambios.` : '';
  const retry = sync.nextRetryAt ? ` Próximo intento: ${new Date(sync.nextRetryAt).toLocaleTimeString('es')}.` : '';
  document.getElementById('avatarSyncDetail').textContent = (sync.message
    || 'La copia se realiza en segundo plano y no bloquea las publicaciones del repositorio principal.') + progress + retry;
  document.getElementById('avatarSyncRetry').classList.toggle('hidden', !(canRetry && sync.status === 'attention'));
  const link = document.getElementById('avatarSyncCommit');
  const validLink = /^https:\/\/github\.com\/holymolybaby\/avatar-hub\/commit\/[a-f0-9]{40}$/.test(sync.commit || '');
  document.getElementById('avatarSyncCommitWrapper').classList.toggle('hidden', !validLink || sync.status !== 'completed');
  if (validLink) link.href = sync.commit;
}

function resultNotice(sync) {
  const notice = document.getElementById('publishMirrorNotice');
  if (!notice) return;
  notice.classList.toggle('hidden', !LABELS[sync?.status]);
  notice.textContent = sync?.status === 'completed' ? 'La copia en Avatar Hub está sincronizada.'
    : sync?.status === 'attention' ? 'Publicado en el repositorio principal. La copia en Avatar Hub requiere atención; no vuelvas a subir los archivos.'
      : 'Publicado; sincronización pendiente con Avatar Hub. Puedes cerrar esta ventana.';
}

export function bindAvatarSync({ client, getCredentials }) {
  let timer = null;
  let busy = false;
  let alive = true;
  let canRetry = false;
  let enabled = false;
  let generation = 0;
  async function refresh(action = 'status') {
    if (busy || !alive || document.hidden) return;
    busy = true;
    const current = generation;
    clearTimeout(timer);
    const buttons = ['btnRefreshAvatarSync', 'btnRetryAvatarSync'].map(id => document.getElementById(id));
    buttons.forEach(button => { if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); } });
    if (buttons[0]) buttons[0].textContent = 'Consultando…';
    try {
      const response = await client.avatarSync({ ...getCredentials(), action });
      if (!alive || current !== generation) return;
      enabled = response.sync.status !== 'disabled';
      canRetry = response.canRetry;
      renderSync(response.sync, canRetry);
      resultNotice(response.sync);
      if (['pending', 'syncing'].includes(response.sync.status)) timer = setTimeout(() => refresh(), 15000);
    } catch {
      if (enabled && alive && current === generation) {
        renderSync({ status: 'pending', message: 'No se pudo consultar el estado. Tus publicaciones del repositorio principal se conservan.' }, false);
        timer = setTimeout(() => refresh(), 30000);
      }
    } finally {
      busy = false;
      buttons.forEach(button => { if (button) { button.disabled = false; button.setAttribute('aria-busy', 'false'); } });
      if (buttons[0]) buttons[0].textContent = 'Actualizar estado';
      if (alive && enabled && current !== generation) timer = setTimeout(() => refresh(), 2000);
    }
  }
  document.getElementById('btnRefreshAvatarSync')?.addEventListener('click', () => refresh());
  document.getElementById('btnRetryAvatarSync')?.addEventListener('click', () => refresh('retry'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  window.addEventListener('pagehide', () => { alive = false; clearTimeout(timer); });
  window.addEventListener('pageshow', () => { alive = true; void refresh(); });
  void refresh();
  return { published(sync) {
    if (!sync || sync.status === 'disabled') return;
    generation++;
    enabled = true;
    renderSync(sync, canRetry);
    resultNotice(sync);
    clearTimeout(timer);
    // Allow the background notification to reach the coordinator before polling.
    timer = setTimeout(() => refresh(), 2000);
  } };
}
