import { AvatarSyncCoordinator } from '../../src/avatar-sync/delta-coordinator.js';
export { default } from '../../src/index.js';

/** Runtime-only harness: invoke real alarm work explicitly without wall-clock sleeps. */
export class TestAvatarSyncCoordinator extends AvatarSyncCoordinator {
  async alarm() {}
  async drive() { await super.alarm(); return this.getStatus(); }
  snapshot() { return this.store.next(); }
}
