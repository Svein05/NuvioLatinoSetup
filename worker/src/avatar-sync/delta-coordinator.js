import { DurableObject } from 'cloudflare:workers';
import { createOutboxStore } from './outbox-store.js';
import { runDeltaStep } from './delta-engine.js';
import { SyncError, syncEnabled } from './config.js';
import { createMirrorPreview, queueMirror, runMirrorStep } from './manual-mirror.js';
import { publicationStatus } from './publication-status.js';

/** Same exported class/namespace identity; completed legacy snapshots are not replayed. */
export class AvatarSyncCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = createOutboxStore(ctx.storage);
    this.running = null;
    const legacy = [...ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'")];
    const row = legacy.length ? [...ctx.storage.sql.exec('SELECT value FROM sync_state WHERE id = 1')][0] : null;
    const previous = row ? JSON.parse(row.value) : null;
    this.legacyBlocked = Boolean(previous?.phase || (previous?.status && !['completed', 'disabled'].includes(previous.status)));
  }

  getStatus() {
    if (!syncEnabled(this.env)) return { status: 'disabled', mode: 'incremental' };
    if (this.legacyBlocked) return { status: 'attention', mode: 'incremental',
      message: 'Existe una copia anterior pendiente. Administración debe revisarla antes de activar la cola nueva.' };
    const job = this.store.next();
    const last = this.store.meta('lastCompleted');
    return { status: !job ? 'completed' : job.status === 'attention' ? 'attention'
      : this.running || job.status === 'copying' ? 'syncing' : 'pending',
    mode: 'incremental', pending: this.store.pendingCount(), revision: job?.revision || last?.revision || null,
    total: job?.entries.length || 0, copied: job?.copied?.length || 0,
    message: job?.message || 'Solo incluye cambios publicados desde los paneles.',
    updatedAt: job?.updatedAt || last?.completedAt || null, completedAt: last?.completedAt || null,
    nextRetryAt: job?.nextRetryAt || null, sourceRevision: last?.revision || null, commit: last?.commit || null };
  }

  history() { return this.store.history(); }
  getPublicationStatus(revision) { return publicationStatus(this.store, revision); }
  async retryPublication(revision) {
    if (this.getPublicationStatus(revision).retryable) await this.enqueue({ retry: true });
    return this.getPublicationStatus(revision);
  }

  async prepare(operation) {
    if (!syncEnabled(this.env) || this.legacyBlocked) throw new Error('Avatar outbox is not ready.');
    if (this.store.next()?.mode === 'mirror') throw new Error('Manual mirror is running; retry publication after it completes.');
    this.store.prepare(operation);
    if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + 30000);
    return this.getStatus();
  }

  async confirmed(revision) {
    const job = this.store.get(revision);
    this.store.recordAliases(revision);
    if (job && job.status === 'prepared') this.store.update(revision, { status: 'ready', phase: 'plan' });
    return this.enqueue();
  }

  rejected(revision) {
    const job = this.store.get(revision);
    if (job?.status === 'prepared') this.store.update(revision, { status: 'cancelled', phase: null });
    return this.getStatus();
  }

  aliases() { return this.store.aliases(); }

  async previewMirror() {
    if (!syncEnabled(this.env) || this.legacyBlocked) throw new Error('La sincronización no está disponible.');
    return createMirrorPreview(this.env, this.store);
  }

  async applyMirror(id) {
    if (!syncEnabled(this.env) || this.legacyBlocked) throw new Error('La sincronización no está disponible.');
    const result = await queueMirror(id, this.env, this.store);
    await this.enqueue();
    return { ...result, sync: this.getStatus() };
  }

  async enqueue({ retry = false } = {}) {
    if (!syncEnabled(this.env) || this.legacyBlocked) return this.getStatus();
    const job = this.store.next();
    if (!job || (job.status === 'attention' && !retry)) return this.getStatus();
    if (retry && !this.running) this.store.update(job.revision, {
      status: 'pending', message: '', failures: 0, nextRetryAt: null, refRejection: null,
      ...(job.mode === 'mirror' && job.phase === 'mirror-verify' && job.refRejection
        ? { phase: 'mirror-publish', candidate: null } : {}),
    });
    if (!await this.ctx.storage.getAlarm() || (retry && !this.running)) await this.ctx.storage.setAlarm(Date.now() + 1000);
    return this.getStatus();
  }

  async alarm() {
    if (!syncEnabled(this.env) || this.legacyBlocked) return;
    if (this.running) return this.running;
    const job = this.store.next();
    if (!job || job.status === 'attention') return;
    this.running = this.step(job);
    try { await this.running; } finally { this.running = null; }
  }

  async step(job) {
    await this.ctx.storage.setAlarm(Date.now() + 120000);
    try {
      this.store.update(job.revision, { message: '', nextRetryAt: null });
      if (job.mode === 'mirror') await runMirrorStep(job, this.store, this.env);
      else await runDeltaStep(job, this.store, this.env);
      this.store.update(job.revision, { failures: 0 });
      const next = this.store.next();
      if (next && next.status !== 'attention') await this.ctx.storage.setAlarm(Date.now() + 3000);
      else {
        await this.ctx.storage.deleteAlarm();
        if (this.store.next()?.status === 'prepared') await this.ctx.storage.setAlarm(Date.now() + 30000);
      }
    } catch (error) { await this.failure(job, error); }
  }

  async failure(job, error) {
    const current = this.store.get(job.revision);
    const verifyRef = ['verify', 'mirror-verify'].includes(current.phase) && error.refUpdate;
    const attention = Boolean(error.permanent) && !verifyRef;
    const failures = (current.failures || 0) + 1;
    const delay = Math.max(Math.min(30000 * 2 ** Math.min(failures - 1, 7), 3600000), error.retryAfter || 0);
    this.store.update(job.revision, { status: attention ? 'attention' : 'pending', failures,
      message: error instanceof SyncError ? error.message : 'La operación sigue pendiente; se reintentará.',
      nextRetryAt: attention ? null : Date.now() + delay,
      ...(verifyRef && error.permanent ? { refRejection: error.message } : {}) });
    if (attention) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Date.now() + delay);
    console.warn(JSON.stringify({ event: 'avatar_delta_retry', attention, phase: current.phase, failures }));
  }
}
