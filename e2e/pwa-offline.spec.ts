import { expect, test } from '@playwright/test';

const rawBase = process.env.VITE_BASE || '/hipfolio/';
const trimmedBase = rawBase.replace(/^\/+|\/+$/g, '');
const basePath = trimmedBase ? `/${trimmedBase}/` : '/';

test.describe('Production PWA Service Worker & Offline Guarantees', () => {
  test('claims first visit without reload, surfaces Offline ready, and loads cold navigations + lazy chunks offline', async ({
    page,
    context,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err);
    });

    await page.goto(basePath);

    await page.waitForFunction(async () => {
      if (!('serviceWorker' in navigator)) return false;
      await navigator.serviceWorker.ready;
      return Boolean(navigator.serviceWorker.controller);
    });

    const offlineStatus = page.locator('[data-testid="library-offline-status"]');
    await expect(offlineStatus).toBeVisible();
    await expect(offlineStatus).toContainText('Offline ready');

    await context.setOffline(true);

    await page.goto(`${basePath}?shared=1#gig`, {
      waitUntil: 'domcontentloaded',
    });

    await expect(offlineStatus).toBeVisible();
    await expect(offlineStatus).toContainText('Offline ready');

    await page.locator('[data-testid="import-open-btn"]').click();
    await expect(page.locator('#import-dialog-title')).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect(page.locator('#import-dialog-title')).toBeHidden();

    await page.locator('[data-testid="nav-settings-btn"]').click();
    const backToLibraryBtn = page.getByRole('button', { name: /Back to Library/i });
    await expect(backToLibraryBtn).toBeVisible();
    await backToLibraryBtn.click();

    await page.locator('[data-testid="nav-transfer-btn"]').click();
    await expect(page.locator('[data-testid="export-bundle-btn"]')).toBeVisible();
    await page.getByRole('button', { name: /Back to Library/i }).click();

    // Verify off-thread ES module exportWorker + precached pdf-lib generates a real PDF completely offline
    await page.getByRole('button', { name: '+ New Setlist' }).click();
    await page.getByPlaceholder('Setlist name...').fill('Offline Gig');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('[data-testid="add-placeholder-btn"]').click();
    await page.getByLabel('Placeholder Title').fill('St. Louis Blues');
    await page.getByLabel('Placeholder Title').press('Enter');
    await expect(page.getByText('St. Louis Blues')).toBeVisible();
    await page.locator('[data-testid="export-setlist-btn"]').click();
    await page.locator('[data-testid="export-format-floor"]').click();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('[data-testid="export-confirm-btn"]').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('offline-gig-floor.pdf');

    expect(pageErrors).toEqual([]);
  });

  test('never caches captive-portal 200 OK text/html responses in optional runtime asset cache', async ({
    page,
  }) => {
    await page.goto(basePath);

    await page.waitForFunction(async () => {
      if (!('serviceWorker' in navigator)) return false;
      await navigator.serviceWorker.ready;
      return Boolean(navigator.serviceWorker.controller);
    });

    // Real network requests routed 100% through the Service Worker:
    // 1. `${basePath}indexes/captive-portal-probe` (no extension) -> vite preview returns 200 OK text/html (SPA fallback), simulating a captive-portal HTML hijack.
    // 2. `${basePath}indexes/manifest.json?valid_probe=1` -> vite preview returns 200 OK application/json (positive control).
    const probeMeta = await page.evaluate(async (probePath) => {
      const captiveRes = await fetch(`${probePath}indexes/captive-portal-probe`);
      const captiveCt = captiveRes.headers.get('content-type') ?? '';
      await captiveRes.text();

      const validRes = await fetch(`${probePath}indexes/manifest.json?valid_probe=1`);
      const validCt = validRes.headers.get('content-type') ?? '';
      await validRes.json();

      return {
        captiveStatus: captiveRes.status,
        captiveCt,
        validStatus: validRes.status,
        validCt,
      };
    }, basePath);

    expect(probeMeta.captiveStatus).toBe(200);
    expect(probeMeta.captiveCt).toContain('text/html');
    expect(probeMeta.validStatus).toBe(200);
    expect(probeMeta.validCt).toContain('application/json');

    // Wait for Workbox's async waitUntil(cachePut) to settle, then verify ONLY valid_probe=1 was cached
    await expect
      .poll(async () => {
        return await page.evaluate(async () => {
          const cache = await caches.open('hipfolio-optional-assets-v1');
          const keys = await cache.keys();
          return keys.map((req) => req.url);
        });
      })
      .toHaveLength(1);

    const cachedUrls = await page.evaluate(async () => {
      const cache = await caches.open('hipfolio-optional-assets-v1');
      const keys = await cache.keys();
      return keys.map((req) => req.url);
    });
    expect(cachedUrls[0]).toContain('manifest.json?valid_probe=1');
    expect(cachedUrls.some((u) => u.includes('captive-portal-probe'))).toBe(false);
  });
});
