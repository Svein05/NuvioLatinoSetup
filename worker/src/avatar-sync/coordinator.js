import { DurableObject } from 'cloudflare:workers';
import { createSyncStore } from './store.js';
import { runSyncStep } from './engine.js';
import { SyncError, syncEnabled, TARGET } from './config.js';

export class AvatarSyncCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = createSyncStore(ctx.storage);
    this.running = null;
  }

  getStatus() {
    const state = this.store.read();
    return { status: syncEnabled(this.env) ? state.status || 'pending' : 'disabled',
      message: state.message || '', ...this.store.progress(), updatedAt: state.updatedAt || null,
      completedAt: state.completedAt || null, nextRetryAt: state.nextRetryAt || null,
      sourceRevision: state.sourceRevision || null,
      commit: state.destinationRevision
        ? `https://github.com/${TARGET.owner}/${TARGET.repository}/commit/${state.destinationRevision}` : null };
  }

  async enqueue({ retry = false } = {}) {
    if (!syncEnabled(this.env)) return this.getStatus();
    if (retry && this.running) return this.getStatus();
    const state = this.store.read();
    if (state.status === 'attention' && !retry) return this.getStatus();
    this.store.patch({ checkRequested: true,
      ...(retry ? { status: 'pending', failures: 0, nextRetryAt: null, message: '', refRejection: null,
        phase: state.phase === 'verify' ? 'verify' : null } : {}),
      ...(!state.phase && state.status !== 'syncing' ? { status: 'pending' } : {}) });
    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm || retry) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return this.getStatus();
  }

  async alarm() {
    if (!syncEnabled(this.env) || this.store.read().status === 'attention') return;
    if (this.running) return this.running;
    this.running = this.step();
    try { await this.running; }
    finally { this.running = null; }
  }

  async step() {
    // A watchdog survives eviction while external I/O is in flight.
    await this.ctx.storage.setAlarm(Date.now() + 120000);
    try {
      this.store.patch({ status: 'syncing', nextRetryAt: null });
      await runSyncStep(this.store, this.env);
      this.store.patch({ failures: 0, message: '' });
      const state = this.store.read();
      if (state.phase || state.checkRequested) {
        await this.ctx.storage.setAlarm(Date.now() + (state.phase === 'transfer' ? 3000 : 1000));
      }
      else {
        await this.ctx.storage.deleteAlarm();
        if (this.store.read().checkRequested) await this.ctx.storage.setAlarm(Date.now() + 1000);
      }
    } catch (error) { await this.failure(error); }
  }

  async failure(error) {
    const state = this.store.read();
    // A failed ref write may have landed even when GitHub returned an error.
    const uncertainRef = state.phase === 'verify' && (error.refUpdate || (!error.permanent && error.outcome === 'unknown'));
    const permanent = Boolean(error.permanent) && !uncertainRef;
    const failures = (state.failures || 0) + 1;
    const delay = Math.max(Math.min(30000 * 2 ** Math.min(failures - 1, 7), 3600000), error.retryAfter || 0);
    this.store.patch({ status: permanent ? 'attention' : 'pending', failures,
      message: error instanceof SyncError ? error.message : 'No se pudo completar la sincronización; se reintentará.',
      ...(error.refUpdate && error.permanent ? { refRejection: error.message } : {}),
      nextRetryAt: permanent ? null : Date.now() + delay });
    if (permanent) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Date.now() + delay);
    console.warn(JSON.stringify({ event: 'avatar_sync_failure', permanent, failures, phase: state.phase || 'prepare' }));
  }
}
