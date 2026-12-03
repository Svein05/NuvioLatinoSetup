import { expect, test } from '@playwright/test';
import { isolateExternalServices } from './support/offline-services.js';

async function enterCatalogs(page, password = 'synthetic-password') {
  await isolateExternalServices(page);
  await page.route('https://api.strem.io/api/login', route => route.fulfill({ json: { result: { authKey: 'synthetic-only' } } }));
  await page.route('https://api.strem.io/api/addonCollectionGet', route => route.fulfill({ json: { result: { addons: [
    { transportUrl: 'https://catalog.example/manifest.json', manifest: { id: 'catalog', name: 'Catalog addon', catalogs: [{ id: 'home', type: 'movie', name: 'Home' }] } },
    { transportUrl: 'https://another.example/manifest.json', manifest: { id: 'another', name: 'Another addon', catalogs: [{ id: 'home', type: 'series', name: 'Shows' }] } },
    { transportUrl: 'https://subtitles.example/manifest.json', manifest: { id: 'subtitles', name: 'Subtitle addon', catalogs: [] } },
  ] } } }));
  await page.goto('/configuration/');
  await expect(page.locator('#platformChoice')).toBeVisible();
  await expect(page.locator('#step-1')).toBeHidden();
  await expect(page.locator('#wizardStepToolbar')).toBeHidden();
  await page.locator('[data-setup-platform="stremio"]').click();
  await page.locator('#stremioSetupEmail').fill('synthetic@example.com');
  await page.locator('#stremioSetupPassword').fill(password);
  await page.locator('#stremioSetupLogin [type=submit]').click();
  await expect(page.locator('#connectionsStep')).toBeVisible();
  await page.locator('#btnNext').click();
  await expect(page.locator('#stremioCatalogStep')).toBeVisible();
}

for (const width of [1280, 390]) {
test(`Stremio catalogs are collapsible, reorderable and add-only at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await enterCatalogs(page);
  const blocks = page.locator('[data-block-key]');
  await expect(blocks).toHaveCount(3);
  await expect(blocks.first()).toHaveAttribute('data-expanded', 'false');
  await expect(page.getByText('Subtitle addon', { exact: true })).toHaveCount(0);
  const metadata = page.locator('[data-block-key="setup:aiometadata"]');
  const usage = page.locator('[data-stremio-count]');
  await expect(usage).toContainText('28 /');
  await expect(usage).toContainText('30 listas en total · 2 de otros addons');
  await expect(page.locator('[data-stremio-selection]')).toHaveJSProperty('value', 28);
  await expect(metadata).toHaveAttribute('data-block-pinned', '');
  await expect(metadata.locator('[data-drag-block],[data-block-move]')).toHaveCount(0);
  await expect(blocks.nth(1).locator('[data-direction="-1"]')).toBeDisabled();
  await expect.poll(() => metadata.locator('img').evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  await metadata.locator('[data-block-toggle]').click();
  await expect(metadata.locator('[data-row-key]')).toHaveCount(28);
  const original = await metadata.locator('[data-row-key]').first().getAttribute('data-row-key');
  await metadata.locator('[data-row-move="0"][data-direction="1"]').click();
  await expect(metadata.locator('[data-row-key]').nth(1)).toHaveAttribute('data-row-key', original);
  await metadata.locator('[data-row-edit]').first().click();
  await page.locator('#stremioCatalogName').fill('Mi catálogo');
  await page.getByRole('button', { name: 'Guardar', exact: true }).click();
  await expect(metadata.locator('[data-row-key]').first()).toContainText('Mi catálogo');
  await metadata.locator('[data-row-remove]').first().click();
  await expect(metadata.locator('[data-row-key]')).toHaveCount(27);
  await expect(usage).toContainText('29 listas en total · 2 de otros addons');
  await expect(page.locator('[data-stremio-selection]')).toHaveJSProperty('value', 27);
  await page.locator('[data-stremio-manage]').click();
  const manager = page.locator('#stremioCatalogManager');
  await expect(manager.locator('[type=checkbox]')).toHaveCount(0);
  await manager.locator('[data-catalog-add]').first().click();
  await expect(metadata.locator('[data-row-key]')).toHaveCount(28);
  await expect(manager.locator('[data-count]')).toContainText('28 /');
  await manager.getByRole('button', { name: 'Listo', exact: true }).click();
  await blocks.nth(1).locator('[data-direction="1"]').click();
  await expect(blocks.nth(1)).toHaveAttribute('data-block-key', 'https://another.example/manifest.json');
  await expect(blocks.first()).toHaveAttribute('data-block-key', 'setup:aiometadata');
  if (width === 1280) {
    await page.locator('[data-stremio-rows]').evaluate(node => Promise.all(node.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => {}))));
    await blocks.last().locator('[data-drag-block]').dragTo(metadata.locator('[data-block-toggle]'));
    await expect(blocks.first()).toHaveAttribute('data-block-key', 'setup:aiometadata');
  }
  await page.locator('[data-stremio-restore]').click();
  await expect(page.locator('[data-stremio-selection]')).toHaveJSProperty('value', 28);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});
}

async function enterFinish(page, password) {
  await enterCatalogs(page, password);
  await page.route('https://api.themoviedb.org/3/authentication?**', route => route.fulfill({ json: { success: true } }));
  await page.route('https://api.mdblist.com/user?**', route => route.fulfill({ json: { user_id: 1, username: 'synthetic' } }));
  await page.locator('#btnNext').click();
  await page.locator('#keyTmdb').fill('0123456789abcdef0123456789abcdef');
  await page.locator('#keyMdblist').fill('synthetic-mdblist-key');
  await page.locator('#btnValidateApiKeys').click();
  await expect(page.locator('#btnNext')).toBeEnabled();
  for (let index = 0; index < 3; index++) {
    await page.locator('#btnNext').click();
    if (index === 0) await expect(page.locator('[data-poster-section-heading]')).toBeHidden();
  }
  await expect(page.locator('#stremioFinishStep')).toBeVisible();
}

test('Stremio final execution follows trimmed password validity, generation and clearing', async ({ page }) => {
  const writes = [];
  page.on('request', request => { if (/config\/save|addonCollectionSet/.test(request.url())) writes.push(request.url()); });
  await enterFinish(page);
  const password = page.locator('#stremioAddonPassword'), execute = page.locator('[data-stremio-execute]');
  await expect(execute).toBeDisabled();
  for (const value of ['     ', '12345', ' 12345 ']) {
    await password.fill(value); await expect(execute).toBeDisabled();
    await execute.evaluate(button => button.click());
  }
  await password.fill('123456'); await expect(execute).toBeEnabled();
  await password.fill(''); await expect(execute).toBeDisabled();
  await page.locator('[data-stremio-generate]').click();
  await expect(password).toHaveValue(/^Latino-/); await expect(execute).toBeEnabled();
  await password.fill('short'); await expect(execute).toBeDisabled();
  await password.evaluate(input => { input.value = 'changed-password'; input.dispatchEvent(new Event('change', { bubbles: true })); });
  await expect(execute).toBeEnabled();
  expect(writes).toEqual([]);
});

test('a valid final password never unlocks a demonstration Stremio account', async ({ page }) => {
  await enterFinish(page, 'NUVIO-DEMO-OK');
  await page.locator('[data-stremio-generate]').click();
  await expect(page.locator('[data-stremio-execute]')).toBeDisabled();
  await expect(page.locator('[data-stremio-final-status]')).toContainText('Demostración');
});

test('switching platforms preserves Nuvio isolation and demos never install', async ({ page }) => {
  await isolateExternalServices(page);
  const writes = []; page.on('request', request => { if (request.url().includes('addonCollectionSet')) writes.push(request.url()); });
  await page.goto('/configuration/');
  await page.locator('[data-setup-platform="stremio"]').click();
  await page.locator('#stremioSetupEmail').fill('demo@example.com');
  await page.locator('#stremioSetupPassword').fill('NUVIO-DEMO-OK');
  await page.locator('#stremioSetupLogin [type=submit]').click();
  await expect(page.locator('#connectionsStep')).toBeVisible();
  await page.locator('#btnBack').click();
  await page.locator('#stremioLoginStep [data-setup-change]').click();
  await page.locator('[data-setup-platform="nuvio"]').click();
  await expect(page.locator('#step-1')).toBeVisible();
  await expect(page.locator('[data-poster-section-heading]')).toHaveJSProperty('hidden', false);
  await page.locator('#step-1 [data-setup-change]').click();
  await expect(page.locator('#platformChoice')).toBeVisible();
  expect(writes).toEqual([]);
});
