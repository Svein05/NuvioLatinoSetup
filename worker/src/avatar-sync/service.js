import { OBJECT_NAME, SOURCE, syncEnabled } from './config.js';

export function syncStub(env) {
  if (!env.AVATAR_SYNC) throw new Error('Missing avatar synchronization binding.');
  return env.AVATAR_SYNC.getByName(OBJECT_NAME);
}

export function pendingSync(env) {
  return { status: syncEnabled(env) ? 'pending' : 'disabled' };
}

/** Primary publication must remain successful even when the coordinator is unavailable. */
export function scheduleAvatarSync(env, context) {
  if (!syncEnabled(env)) return;
  if (!context?.waitUntil) {
    console.warn('Missing publication context; scheduled reconciliation will recover avatar synchronization.');
    return;
  }
  const work = Promise.resolve().then(() => {
    assertSyncSource(env);
    return syncStub(env).enqueue();
  }).catch(() => {
    console.warn('Avatar synchronization notification failed; scheduled reconciliation will recover it.');
  });
  context.waitUntil(work);
}

export function assertSyncSource(env) {
  if ((env.GITHUB_OWNER || SOURCE.owner) !== SOURCE.owner
    || (env.GITHUB_REPOSITORY || SOURCE.repository) !== SOURCE.repository
    || (env.GITHUB_BRANCH || SOURCE.branch) !== SOURCE.branch) {
    throw new Error('Avatar synchronization is only supported for the configured production source.');
  }
}
