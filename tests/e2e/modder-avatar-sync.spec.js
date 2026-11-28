import { test, expect } from '@playwright/test';
import { isolateExternalServices } from './support/offline-services.js';
import { publicCatalog } from './support/public-catalog.js';

const sha = 'b'.repeat(40);
async function prepare(page, state) {
  await isolateExternalServices(page);
  await page.addInitScript(() => sessionStorage.setItem('nuvio_modder_session', JSON.stringify({ token: 'synthetic-session' })));
  await page.route('**/api/avatars/catalog', route => route.fulfill({ json: publicCatalog(['NetflixStyle/Naruto/Hero.webp'], sha) }));
  await page.route('**/api/avatars/sync', route => {
    const payload = route.request().postDataJSON();
    expect(payload.password).toBe('synthetic-session');
    state.actions.push(payload.action);
    if (payload.action === 'retry') state.status = 'syncing';
    return route.fulfill({ json: { success: true, canRetry: state.admin || false,
      sync: { status: state.status, message: state.message || '', total: 4, copied: 2,
        commit: `https://github.com/holymolybaby/avatar-hub/commit/${sha}` } } });
  });
  await page.goto('/modder/');
}

async function stage(page) {
  await page.locator('#selectStyle').selectOption('NetflixStyle');
  await page.locator('#selectFranchise').selectOption('Naruto');
  await page.locator('#fileInput').setInputFiles({ name: 'New.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64') });
  await page.locator('#btnSubmitBatch').click();
  await expect(page.locator('#btnSaveAllChanges')).toBeEnabled();
  await page.locator('#btnSaveAllChanges').click();
  await page.locator('#btnConfirmPublish').click();
}

test('shows pending progress, refreshes completion and links only the destination commit', async ({ page }) => {
  const state = { status: 'syncing', actions: [] }; await prepare(page, state);
  await expect(page.locator('#avatarSyncDetail')).toContainText('Preparados 2 de 4');
  await expect(page.locator('#btnRetryAvatarSync')).toBeHidden();
  state.status = 'completed';
  await page.locator('#btnRefreshAvatarSync').click();
  await expect(page.locator('#avatarSyncLabel')).toContainText('Sin pendientes de sincronización');
  await expect(page.locator('#avatarSyncCommit')).toHaveAttribute('href', `https://github.com/holymolybaby/avatar-hub/commit/${sha}`);
});

test('clears a confirmed primary batch while a failed mirror remains independently recoverable', async ({ page }) => {
  const state = { status: 'pending', actions: [] }; await prepare(page, state);
  let writes = 0;
  await page.route('**/api/save-staged-changes', route => {
    writes++;
    return route.fulfill({ json: { success: true, commit: `https://github.com/Svein05/NuvioLatinoSetup/commit/${sha}`,
      count: 1, sync: { status: 'pending' } } });
  });
  await stage(page);
  await expect(page.locator('#publishMirrorNotice')).toContainText('Publicado; sincronización pendiente');
  state.status = 'attention'; state.message = 'Conflicto en assets/Style/Hero.webp';
  await page.locator('#btnFinishPublish').click();
  await page.locator('#btnRefreshAvatarSync').click();
  await expect(page.locator('#avatarSyncDetail')).toContainText('Conflicto');
  await expect(page.locator('#btnSaveAllChanges')).toBeDisabled();
  expect(writes).toBe(1);
});

test('offers a separate administrator retry without repeating any primary publication', async ({ page }) => {
  const state = { status: 'attention', admin: true, actions: [] }; await prepare(page, state);
  await page.locator('#btnRetryAvatarSync').click();
  await expect(page.locator('#avatarSyncLabel')).toContainText('Sincronizando');
  expect(state.actions).toContain('retry');
});

test('keeps the mirror panel hidden when the Worker feature is disabled', async ({ page }) => {
  await prepare(page, { status: 'disabled', actions: [] });
  await expect(page.locator('#avatarSyncPanel')).toBeHidden();
});
