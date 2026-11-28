import { OBJECT_NAME, SOURCE, syncEnabled } from './config.js';
export function syncStub(env) {
  if (!env.AVATAR_SYNC) throw new Error('Missing avatar synchronization binding.');
  return env.AVATAR_SYNC.getByName(OBJECT_NAME);
}
export function pendingSync(env) { return { status: syncEnabled(env) ? 'pending' : 'disabled' }; }
export function assertSyncSource(env) {
  if ((env.GITHUB_OWNER || SOURCE.owner) !== SOURCE.owner || (env.GITHUB_REPOSITORY || SOURCE.repository) !== SOURCE.repository || (env.GITHUB_BRANCH || SOURCE.branch) !== SOURCE.branch) throw new Error('Avatar synchronization is only supported for the configured production source.');
}
