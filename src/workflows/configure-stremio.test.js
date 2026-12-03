import { expect, it, vi } from 'vitest';
import { configureStremio } from './configure-stremio.js';
import { prepareStremioMetadata } from './prepare-stremio-metadata.js';

function fixture() {
  const original = { transportUrl: 'https://addon.example/manifest.json', manifest: { id: 'existing', name: 'Existing', catalogs: [] }, flags: { protected: true } };
  const state = {
    targetApplication: 'stremio', apiKeys: { tmdb: 'synthetic', mdblist: 'synthetic' },
    connections: { accounts: {}, drafts: {} }, preferences: { posterEngine: 'default' },
    aiometadata: { password: 'synthetic-password' }, originalCollectionsTemplate: [],
    rawMetadataTemplate: { config: { catalogs: [{ id: 'tmdb.trending', type: 'movie', name: 'Movies' }, { id: 'tmdb.trending', type: 'series', name: 'Shows' }] } },
    profileAddons: [], validateStep: () => ({ valid: true }),
    stremio: { session: { authKey: 'synthetic' }, originalAddons: [original], selected: ['series:tmdb.trending', 'movie:tmdb.trending'], names: { 'movie:tmdb.trending': 'Mi cine' } },
  };
  let saved;
  const services = {
    instances: ['https://metadata.example'],
    provisionMetadata: vi.fn(async () => ({ manifestUrl: 'https://metadata.example/synthetic/manifest.json' })),
    inspectManifest: vi.fn(async () => ({ manifest: { id: 'aiometadata', catalogs: [{ id: 'tmdb.trending', type: 'series' }, { id: 'tmdb.trending', type: 'movie' }] } })),
    readAddons: vi.fn(async () => structuredClone(saved || state.stremio.originalAddons)),
    writeAddons: vi.fn(async (_session, addons) => { saved = structuredClone(addons); }),
    recordCompletion: vi.fn(async () => {}),
  };
  return { state, services, original };
}

it('reuses metadata compilation with detached names, exact types, order and visible-home flags', () => {
  const { state } = fixture(); const before = structuredClone(state.rawMetadataTemplate);
  const payload = prepareStremioMetadata(state);
  expect(payload.config.catalogs.map(item => [item.type, item.name, item.showInHome])).toEqual([['series', 'Shows', true], ['movie', 'Mi cine', true]]);
  expect(state.rawMetadataTemplate).toEqual(before);
});

it('preserves protected addons and records completion only after confirmed readback', async () => {
  const { state, services, original } = fixture();
  await configureStremio(state, services);
  expect(services.writeAddons).toHaveBeenCalledTimes(1);
  expect(services.writeAddons.mock.calls[0][1]).toContainEqual(original);
  expect(state.stremio.completed).toBe(true);
  expect(services.recordCompletion).toHaveBeenCalledWith(state.stremio.completionId);
  await expect(configureStremio(state, services)).rejects.toThrow('ya fue aplicada');
  expect(services.writeAddons).toHaveBeenCalledTimes(1);
});

it('rejects concurrent changes before provisioning or writing', async () => {
  const { state, services } = fixture();
  services.readAddons.mockResolvedValue([]);
  await expect(configureStremio(state, services)).rejects.toThrow('cambiaron');
  expect(services.provisionMetadata).not.toHaveBeenCalled();
  expect(services.writeAddons).not.toHaveBeenCalled();
});

it('checks an uncertain write without writing again or incrementing completion', async () => {
  const { state, services } = fixture();
  services.writeAddons.mockRejectedValue(new Error('network lost'));
  await expect(configureStremio(state, services)).rejects.toThrow('confirmar');
  const id = state.stremio.completionId;
  await expect(configureStremio(state, services)).rejects.toThrow('sin confirmar');
  expect(state.stremio.completionId).toBe(id);
  expect(services.writeAddons).toHaveBeenCalledTimes(1);
  expect(services.recordCompletion).not.toHaveBeenCalled();
});

it('can confirm a previously uncertain write with the original completion identity', async () => {
  const { state, services } = fixture();
  services.writeAddons.mockRejectedValue(new Error('network lost'));
  await expect(configureStremio(state, services)).rejects.toThrow();
  services.readAddons.mockResolvedValue(structuredClone(state.stremio.pendingWrite));
  await configureStremio(state, services);
  expect(services.writeAddons).toHaveBeenCalledTimes(1);
  expect(services.recordCompletion).toHaveBeenCalledTimes(1);
});

it('clears an explicit rejection for a deliberate retry', async () => {
  const { state, services } = fixture();
  services.writeAddons.mockRejectedValue(Object.assign(new Error('rejected'), { outcome: 'rejected' }));
  await expect(configureStremio(state, services)).rejects.toThrow('rechazó');
  expect(state.stremio.pendingWrite).toBeNull();
  expect(services.recordCompletion).not.toHaveBeenCalled();
});

it('blocks demos and oversized generated manifests before touching Stremio', async () => {
  const { state, services } = fixture();
  state.stremio.session.demo = true;
  await expect(configureStremio(state, services)).rejects.toThrow('Demostración');
  expect(services.readAddons).not.toHaveBeenCalled();
  state.stremio.session.demo = false;
  services.inspectManifest.mockResolvedValue({ manifest: { id: 'aiometadata', catalogs: [{ id: 'tmdb.trending', type: 'movie' }, { id: 'tmdb.trending', type: 'series' }], description: 'x'.repeat(9000) } });
  await expect(configureStremio(state, services)).rejects.toThrow('8 KiB');
  expect(services.writeAddons).not.toHaveBeenCalled();
});

it.each([8192, 8193])('checks the exact UTF-8 manifest boundary at %i bytes', async bytes => {
  const { state, services } = fixture();
  const manifest = { id: 'aiometadata', catalogs: [{ id: 'tmdb.trending', type: 'series' }, { id: 'tmdb.trending', type: 'movie' }], description: 'á🎬' };
  const initialBytes = new TextEncoder().encode(JSON.stringify(manifest)).length;
  manifest.description += 'x'.repeat(bytes - initialBytes);
  services.inspectManifest.mockResolvedValue({ manifest });
  services.provisionMetadata.mockResolvedValue({ manifestUrl: `https://metadata.example/${'x'.repeat(300)}/manifest.json` });
  if (bytes === 8192) {
    await configureStremio(state, services);
    expect(services.writeAddons).toHaveBeenCalledOnce();
    expect(services.writeAddons.mock.calls[0][1][0].manifest).toEqual(manifest);
  } else {
    await expect(configureStremio(state, services)).rejects.toThrow('2 listas seleccionadas');
    expect(services.writeAddons).not.toHaveBeenCalled();
    expect(services.recordCompletion).not.toHaveBeenCalled();
  }
});

it.each(['movie', 'series'])('accepts AIOMetadata displayType suffixes for %s without rewriting their routing IDs', async type => {
  const { state, services } = fixture();
  state.rawMetadataTemplate.config.catalogs.forEach(catalog => { catalog.displayType = catalog.type; });
  const catalogs = [{ id: 'tmdb.trending_' + type, type },
    { id: 'tmdb.trending', type: type === 'movie' ? 'series' : 'movie' }];
  services.inspectManifest.mockResolvedValue({ manifest: { id: 'aiometadata', catalogs } });
  await configureStremio(state, services);
  expect(services.writeAddons.mock.calls[0][1][0].manifest.catalogs).toEqual(catalogs);
  expect(state.stremio.completed).toBe(true);
});

it('matches a custom display type to its manifest type while retaining the configured media type suffix', async () => {
  const { state, services } = fixture();
  state.rawMetadataTemplate.config.catalogs[0].displayType = 'Cine';
  services.inspectManifest.mockResolvedValue({ manifest: { id: 'aiometadata', catalogs: [
    { id: 'tmdb.trending_movie', type: 'Cine' }, { id: 'tmdb.trending', type: 'series' },
  ] } });
  await configureStremio(state, services);
  expect(services.writeAddons).toHaveBeenCalledOnce();
});

it.each([
  [{ id: 'tmdb.trending_movie', type: 'series' }, { id: 'tmdb.trending', type: 'series' }],
  [{ id: 'tmdb.trending_unexpected', type: 'movie' }, { id: 'tmdb.trending', type: 'series' }],
  [{ id: 'different', type: 'movie' }, { id: 'tmdb.trending', type: 'series' }],
].map(catalogs => ({ catalogs })))('refuses genuinely missing or incompatible rows without touching the account: %j', async ({ catalogs }) => {
  const { state, services } = fixture();
  state.rawMetadataTemplate.config.catalogs[0].displayType = 'movie';
  services.inspectManifest.mockResolvedValue({ manifest: { id: 'aiometadata', catalogs } });
  await expect(configureStremio(state, services)).rejects.toThrow('Mi cine (Películas)');
  expect(services.writeAddons).not.toHaveBeenCalled();
  expect(services.recordCompletion).not.toHaveBeenCalled();
});

it('does not accept type-suffixed IDs when displayType was not configured', async () => {
  const { state, services } = fixture();
  services.inspectManifest.mockResolvedValue({ manifest: { id: 'aiometadata', catalogs: [
    { id: 'tmdb.trending_movie', type: 'movie' }, { id: 'tmdb.trending_series', type: 'series' },
  ] } });
  await expect(configureStremio(state, services)).rejects.toThrow('no incluyó');
  expect(services.writeAddons).not.toHaveBeenCalled();
});

it('enables explicitly selected rows without mutating the original disabled template', () => {
  const { state } = fixture(); state.rawMetadataTemplate.config.catalogs[0].enabled = false;
  expect(prepareStremioMetadata(state).config.catalogs.every(catalog => catalog.enabled && catalog.showInHome)).toBe(true);
  expect(state.rawMetadataTemplate.config.catalogs[0].enabled).toBe(false);
});

it('keeps movie, channel and other catalogs from external addons separate from AIOMetadata verification', async () => {
  const { state, services } = fixture();
  const external = ['movie', 'channel', 'other'].map(type => ({ transportUrl: `https://${type}.example/manifest.json`,
    manifest: { id: type, name: type, catalogs: [{ id: 'external-' + type, type }] }, flags: { protected: false } }));
  state.stremio.originalAddons.push(...external);
  state.profileAddons = external.map(addon => ({ manifest_url: addon.transportUrl, name: addon.manifest.name }));
  await configureStremio(state, services);
  expect(services.inspectManifest).toHaveBeenCalledOnce();
  for (const addon of external) expect(services.writeAddons.mock.calls[0][1]).toContainEqual(addon);
});
