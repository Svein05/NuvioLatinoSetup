export const SOURCE = Object.freeze({ owner: 'Svein05', repository: 'NuvioLatinoSetup', branch: 'main', prefix: 'assets/profile_icons/' });
export const TARGET = Object.freeze({ owner: 'holymolybaby', repository: 'avatar-hub', branch: 'main', prefix: 'assets/' });
export const MANIFEST_PATH = '.nuvio-avatar-sync.json';
export const OBJECT_NAME = 'nuvio-main-to-avatar-hub-main-v1';

export class SyncError extends Error {
  constructor(message, { permanent = false, outcome = 'failed', retryAfter = 0 } = {}) {
    super(message);
    Object.assign(this, { permanent, outcome, retryAfter });
    this.name = 'AvatarSyncError';
  }
}

export function validSha(value) { return /^[a-f0-9]{40}$/.test(value || ''); }

export function avatarPath(path) {
  return typeof path === 'string' && path.startsWith(TARGET.prefix)
    && !path.includes('\\') && [...path].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
    && path.split('/').every(part => part && !part.startsWith('.'))
    && /\.(webp|png|jpe?g|svg)$/i.test(path);
}

export function sourceIdentity() {
  return `${SOURCE.owner}/${SOURCE.repository}:${SOURCE.branch}:${SOURCE.prefix}`;
}

export function syncEnabled(env) { return env.AVATAR_SYNC_ENABLED === 'true'; }
