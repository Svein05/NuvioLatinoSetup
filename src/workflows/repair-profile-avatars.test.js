import { expect, it, vi } from 'vitest';
import { repairProfileAvatars } from './repair-profile-avatars.js';
const original = 'https://raw.githubusercontent.com/Svein05/NuvioLatinoSetup/main/assets/profile_icons/Old/Hero.webp';
const resolved = original.replace('/Old/', '/New/');
function setup() {
  const profiles = [{ profile_index: 1, avatar_url: original }];
  const services = { resolve: vi.fn().mockResolvedValue([{ original, resolved }]), notify: vi.fn(), config: {}, client: { updateProfileAvatar: vi.fn().mockResolvedValue({}), getProfiles: vi.fn().mockResolvedValue([{ ...profiles[0], avatar_url: resolved }]) } };
  return { profiles, services, session: { accessToken: 'synthetic' }, isCurrent: () => true };
}
it('uses registered renames with an expected-avatar precondition and refreshes confirmed profiles', async () => {
  const input = setup(); expect((await repairProfileAvatars(input))[0].avatar_url).toBe(resolved);
  expect(input.services.client.updateProfileAvatar).toHaveBeenCalledWith(expect.objectContaining({ profileId: 1, expectedAvatarUrl: original, avatarUrl: resolved }));
});
it('does not write after switching account during route resolution', async () => {
  const input = setup(); let current = true; input.isCurrent = () => current;
  input.services.resolve.mockImplementation(async () => { current = false; return [{ original, resolved }]; });
  expect(await repairProfileAvatars(input)).toEqual(input.profiles); expect(input.services.client.updateProfileAvatar).not.toHaveBeenCalled();
});
it('preserves profiles when the resolver is unavailable and notifies without breaking login', async () => {
  const input = setup(); input.services.resolve.mockRejectedValue(new Error('offline'));
  expect(await repairProfileAvatars(input)).toEqual(input.profiles); expect(input.services.notify).toHaveBeenCalledOnce(); expect(input.services.client.updateProfileAvatar).not.toHaveBeenCalled();
});
