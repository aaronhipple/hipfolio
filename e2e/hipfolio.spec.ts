import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';

const igbsetPath = path.resolve('set-dec-2026_flat.igbset');
const pdfPath = path.resolve('set-dec-2026.pdf');

// Helper to perform the initial dual-file import
async function performImport(page: Page) {
  await page.goto('/');
  await page.getByTestId('import-open-btn').click();

  // Verify ImportModal is horizontally centered in the viewport
  const importModal = page.locator('dialog[class*="dialog"]');
  await expect(importModal).toBeVisible();
  const box = await importModal.boundingBox();
  expect(box).not.toBeNull();
  const vp = page.viewportSize();
  if (box && vp) {
    const modalCenterX = box.x + box.width / 2;
    const viewportCenterX = vp.width / 2;
    expect(Math.abs(modalCenterX - viewportCenterX)).toBeLessThan(40);
  }

  const fileInput = page.getByTestId('import-file-input');
  await fileInput.setInputFiles([igbsetPath, pdfPath]);
  await expect(page.getByText('set-dec-2026_flat.igbset')).toBeVisible();
  await page.getByTestId('import-submit-btn').click();
  await expect(page.getByText('Setlist Imported Successfully')).toBeVisible({ timeout: 15000 });
}

// Helper to verify non-blank canvas pixels
async function verifyCanvasHasPixels(page: Page) {
  return await expect
    .poll(
      async () => {
        return await page.evaluate(() => {
          const canvas = document.querySelector(
            '[data-testid="pdf-page-canvas"]',
          ) as HTMLCanvasElement | null;
          if (!canvas || canvas.width === 0 || canvas.height === 0) return false;
          const ctx = canvas.getContext('2d');
          if (!ctx) return false;
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          let darkPixels = 0;
          for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const a = data[i + 3];
            // Black/dark music notation on light canvas
            if (a > 0 && (r < 180 || g < 180 || b < 180)) {
              darkPixels++;
              if (darkPixels > 100) return true;
            }
          }
          return false;
        });
      },
      { timeout: 15000 },
    )
    .toBe(true);
}

test.describe('HipFolio Phase 1 E2E Suite', () => {
  test.beforeAll(() => {
    fs.mkdirSync(path.resolve('test-results/qa'), { recursive: true });
  });

  test('1. Real .igbset + PDF Import & Deduplication', async ({ page }, testInfo) => {
    await performImport(page);

    // Verify summary stats: 29 items, 1 PDF imported, 0 reused, 29 charts
    const statValues = await page.locator('div[class*="statValue"]').allInnerTexts();
    expect(statValues[0]).toBe('29'); // Setlist items
    expect(statValues[1]).toBe('1'); // PDFs imported
    expect(statValues[3]).toBe('29'); // Charts created

    // Close import modal to inspect LibraryView deduplication
    await page.getByLabel('Close', { exact: true }).click();

    // Verify compact Library rows render cleanly with no "Standard Edition" text
    await expect(page.getByText('Standard Edition')).toHaveCount(0);

    // Verify Pensativa is grouped under 1 Song (collapsed by default) with 2 distinct chart editions when expanded
    const pensativaSong = page.locator('[data-testid="song-row"]', { hasText: 'Pensativa' });
    await expect(pensativaSong).toHaveCount(1);
    const pensativaSongId = await pensativaSong.getAttribute('data-song-id');
    expect(pensativaSongId).toBeTruthy();
    const pensativaCharts = page.locator(
      `div[class*="chartRow"][data-parent-song-id="${pensativaSongId}"]`,
    );
    await expect(pensativaCharts).toHaveCount(0);
    await pensativaSong.click();
    await expect(pensativaCharts).toHaveCount(2);

    // Capture Visual QA screenshot of Library View
    await page.screenshot({
      path: 'test-results/qa/library-view.png',
      fullPage: false,
    });

    if (testInfo.project.name === 'ipad-portrait') {
      await page.screenshot({
        path: 'test-results/qa/library-ipad-portrait.png',
        fullPage: false,
      });
    }

    // Assert that [data-testid="song-row"] title text bounding box has width >= 150 on EVERY viewport
    const firstTitleText = page
      .locator('[data-testid="song-row"]')
      .first()
      .locator('span[class*="songTitleText"]');
    await expect(firstTitleText).toBeVisible();
    const firstTitleBox = await firstTitleText.boundingBox();
    expect(firstTitleBox).not.toBeNull();
    expect(firstTitleBox?.width).toBeGreaterThanOrEqual(150);

    const pensativaTitleText = pensativaSong.locator('span[class*="songTitleText"]').first();
    const pensativaTitleBox = await pensativaTitleText.boundingBox();
    expect(pensativaTitleBox).not.toBeNull();
    expect(pensativaTitleBox?.width).toBeGreaterThanOrEqual(150);

    // Verify library table scrolling on desktop-chromium (1280x800)
    const tableBody = page.getByTestId('library-table-body');
    await expect(tableBody).toBeVisible();

    if (testInfo.project.name === 'desktop-chromium') {
      const isScrollable = await tableBody.evaluate((el) => el.scrollHeight > el.clientHeight);
      expect(isScrollable).toBe(true);

      const lastSong = page.locator('[data-testid="song-row"]', { hasText: "Trane's Blues" });
      await lastSong.scrollIntoViewIfNeeded();
      await expect(lastSong).toBeInViewport();
    }

    // Navigate to imported setlist via sidebar
    const menuBtn = page.getByLabel('Open sidebar menu');
    if (await menuBtn.isVisible()) {
      await menuBtn.click();
    }
    const setlistNavItem = page.getByTestId('setlist-nav-item');
    await expect(setlistNavItem).toBeVisible();
    await setlistNavItem.click();

    // Verify exactly 29 setlist items appear
    await expect(page.getByTestId('setlist-item-row')).toHaveCount(29);
  });

  test('2. Stage Reader PDF Rendering & Navigation & HUD', async ({ page }, testInfo) => {
    await performImport(page);

    // Open the imported setlist
    await page.getByRole('button', { name: 'Open Setlist' }).click();
    await expect(page.getByTestId('setlist-item-row')).toHaveCount(29);

    // Verify Setlists are independent of Projects (no project assign dropdown in header)
    await expect(page.locator('select[aria-label="Assign to Project"]')).toHaveCount(0);

    // Verify ephemeral Prioritize Project select exists in search pane
    const prioritizeSelect = page.locator('select[aria-label="Prioritize project"]');
    if (testInfo.project.name === 'desktop-chromium') {
      await expect(prioritizeSelect).toBeVisible();
      await expect(prioritizeSelect.locator('option')).toHaveText(['All Projects']);
    }

    // Launch Stage Reader via play-setlist-btn
    await page.getByTestId('play-setlist-btn').click();
    await expect(page.getByTestId('stage-hud')).toBeHidden();

    // Verify PDF canvas renders non-blank pixels
    await verifyCanvasHasPixels(page);

    // Tap center of viewport to reveal stage-hud
    const stageContainer = page.getByTestId('stage-reader-container');
    const box = await stageContainer.boundingBox();
    expect(box).not.toBeNull();
    const cx = (box?.x ?? 0) + (box?.width ?? 0) / 2;
    const cy = (box?.y ?? 0) + (box?.height ?? 0) / 2;
    await page.mouse.click(cx, cy);
    await expect(page.getByTestId('stage-hud')).toBeVisible();

    // Verify fullscreen toggle button if fullscreenEnabled
    const fsEnabled = await page.evaluate(() => Boolean(document.fullscreenEnabled));
    if (fsEnabled) {
      const fsBtn = page.getByTestId('fullscreen-btn');
      await expect(fsBtn).toBeVisible();
      const fsBox = await fsBtn.boundingBox();
      expect(fsBox?.height).toBeGreaterThanOrEqual(52);
    }

    // Navigate to "Along Came Betty" (item index 4, a 2-page chart)
    for (let i = 0; i < 4; i++) {
      await page.getByTestId('next-tune-button').click();
    }
    await expect(page.getByText('Along Came Betty').first()).toBeVisible();

    // Verify PDF canvas renders Along Came Betty pixels
    await verifyCanvasHasPixels(page);
    // Wait for the transient tune toast notification to dismiss
    await expect(page.locator('output[class*="toastBanner"]')).toBeHidden({ timeout: 3000 });

    const vp = page.viewportSize();
    const isLandscape = vp ? vp.width >= vp.height : false;

    if (!isLandscape) {
      // iPad portrait (820x1180): verify rotate cue appears!
      await expect(page.getByTestId('rotate-cue')).toBeVisible();
      // Capture Visual QA screenshot of Stage Reader in Portrait with HUD
      await page.screenshot({
        path: 'test-results/qa/stage-reader-portrait-hud.png',
      });
    } else {
      // iPad landscape (1180x820) / Desktop: verify horizontal filmstrip renders 2-page spread
      await expect(page.getByTestId('horizontal-scroll-container')).toBeVisible();
      const canvases = page.locator('[data-testid="horizontal-scroll-container"] canvas');
      await expect(canvases).toHaveCount(2);
      await expect(canvases.nth(0)).toBeVisible();
      await expect(canvases.nth(1)).toBeVisible();

      // Capture Visual QA screenshot of 2-page spread
      await page.screenshot({
        path: 'test-results/qa/stage-reader-ipad-landscape-spread.png',
      });
    }

    // Toggle HUD by tapping center of screen
    // Click center -> HUD hides
    await page.mouse.click(cx, cy);
    await expect(page.getByTestId('stage-hud')).toBeHidden();

    // Click center -> HUD reappears
    await page.mouse.click(cx, cy);
    await expect(page.getByTestId('stage-hud')).toBeVisible();

    // Verify all visible HUD buttons meet >= 52px height touch target requirement
    const hudButtons = page.locator('[data-testid="stage-hud"] button');
    const buttonCount = await hudButtons.count();
    expect(buttonCount).toBeGreaterThan(0);
    for (let i = 0; i < buttonCount; i++) {
      const btn = hudButtons.nth(i);
      if (await btn.isVisible()) {
        const btnBox = await btn.boundingBox();
        expect(btnBox).not.toBeNull();
        if (btnBox) {
          expect(btnBox.height).toBeGreaterThanOrEqual(52);
        }
      }
    }

    // Open Setlist Drawer via top HUD search icon button
    await page.getByTestId('search-button').click();
    await expect(page.getByTestId('setlist-drawer')).toBeVisible();

    // Test search in drawer: In This Setlist match jumps directly to itemIndex
    const drawerSearch = page.locator('[data-testid="setlist-drawer"] input[type="search"]');
    await drawerSearch.fill('Blackbird');
    const setlistItem = page.locator('[data-testid="setlist-drawer"] button', {
      hasText: 'Blackbird',
    });
    await expect(setlistItem).toBeVisible();
    await expect(page.locator('[data-testid="setlist-drawer"]')).toContainText('In This Setlist');
    await setlistItem.click();

    // Setlist jump: verify Blackbird is active on stage and return-to-setlist is hidden
    await expect(page.getByText('Blackbird').first()).toBeVisible();
    await expect(page.getByTestId('return-to-setlist')).toBeHidden();
  });

  test('3. Chartless Placeholder Stage Card (Never Skipped)', async ({ page }) => {
    await performImport(page);
    await page.getByRole('button', { name: 'Open Setlist' }).click();
    await expect(page.getByTestId('setlist-item-row')).toHaveCount(29);

    // Add a Section ("Set 1")
    await page.getByTestId('add-section-btn').click();
    await expect(page.getByTestId('setlist-item-row')).toHaveCount(30);

    // Add a Chartless Placeholder ("Autumn Leaves", key "Gm", note "Bass intro")
    await page.getByTestId('add-placeholder-btn').click();
    await page.getByPlaceholder('Title (e.g. Autumn Leaves)').fill('Autumn Leaves');
    await page.getByPlaceholder('Key (e.g. Gm or Bb)').fill('Gm');
    await page.getByPlaceholder('Stage Note (e.g. Drum intro)').fill('Bass intro');
    await page.getByRole('button', { name: 'Add to Setlist' }).click();

    await expect(page.getByTestId('setlist-item-row')).toHaveCount(31);

    // Launch reader from the item right before the section (Trane's Blues at index 28)
    const itemRows = page.getByTestId('setlist-item-row');
    const beforeSectionRow = itemRows.nth(28);
    await beforeSectionRow.locator('button[title*="Open in Stage Reader"]').click();

    await expect(page.getByTestId('stage-hud')).toBeHidden();

    // Tap center of viewport to reveal stage-hud
    const stageContainer = page.getByTestId('stage-reader-container');
    const box = await stageContainer.boundingBox();
    expect(box).not.toBeNull();
    const cx = (box?.x ?? 0) + (box?.width ?? 0) / 2;
    const cy = (box?.y ?? 0) + (box?.height ?? 0) / 2;
    await page.mouse.click(cx, cy);

    await expect(page.getByTestId('stage-hud')).toBeVisible();
    await expect(page.getByText("Trane's Blues").first()).toBeVisible();

    // Step to next tune: skips the section header and displays the placeholder stage card
    await page.getByTestId('next-tune-button').click();

    const placeholderCard = page.getByTestId('placeholder-stage-card');
    await expect(placeholderCard).toBeVisible();
    await expect(placeholderCard.getByText('Autumn Leaves')).toBeVisible();
    await expect(placeholderCard.getByText('Bass intro')).toBeVisible();
    await expect(placeholderCard.getByText('Key: Gm')).toBeVisible();

    // Wait for transient toast to dismiss
    await expect(page.locator('output[class*="toastBanner"]')).toBeHidden({ timeout: 3000 });

    // Capture Visual QA screenshot of Placeholder Stage Card
    await page.screenshot({
      path: 'test-results/qa/placeholder-stage-card.png',
    });
  });

  test('4. SettingsView and TransferView scrolling and navigation', async ({ page }) => {
    await page.goto('/');

    const openDrawerIfMobile = async () => {
      const menuBtn = page.getByLabel('Open sidebar menu');
      if (await menuBtn.isVisible()) {
        await menuBtn.click();
      }
    };

    // 1. Open SettingsView via sidebar footer nav button
    await openDrawerIfMobile();
    const settingsNavBtn = page.getByTestId('nav-settings-btn');
    await expect(settingsNavBtn).toBeVisible();
    const settingsNavBox = await settingsNavBtn.boundingBox();
    expect(settingsNavBox?.height).toBeGreaterThanOrEqual(52);
    await settingsNavBtn.click();

    // Verify SettingsView header is visible
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();

    // Scroll to the bottom-most section in SettingsView
    const settingsStatsGrid = page.getByTestId('settings-stats-grid');
    await settingsStatsGrid.scrollIntoViewIfNeeded();
    await expect(settingsStatsGrid).toBeVisible();
    await expect(settingsStatsGrid.getByText('Setlists')).toBeVisible();

    // Verify Back to Library button is visible and meets touch target >= 52px
    const backFromSettings = page.getByRole('button', { name: 'Back to Library' });
    await expect(backFromSettings).toBeVisible();
    const backSettingsBox = await backFromSettings.boundingBox();
    expect(backSettingsBox?.height).toBeGreaterThanOrEqual(52);
    await backFromSettings.click();

    // Returned to LibraryView
    await expect(page.getByTestId('import-open-btn')).toBeVisible();

    // 2. Open TransferView via sidebar footer nav button
    await openDrawerIfMobile();
    const transferNavBtn = page.getByTestId('nav-transfer-btn');
    await expect(transferNavBtn).toBeVisible();
    const transferNavBox = await transferNavBtn.boundingBox();
    expect(transferNavBox?.height).toBeGreaterThanOrEqual(52);
    await transferNavBtn.click();

    // Verify TransferView header is visible
    await expect(page.getByRole('heading', { name: 'Transfer & Backup' })).toBeVisible();

    // Scroll to the bottom-most section in TransferView
    const transferStatsGrid = page.getByTestId('transfer-stats-grid');
    await transferStatsGrid.scrollIntoViewIfNeeded();
    await expect(transferStatsGrid).toBeVisible();
    await expect(transferStatsGrid.getByText('Setlists')).toBeVisible();

    // Assert Export button is visible, clickable, and meets touch target >= 52px
    const exportBtn = page.getByTestId('export-bundle-btn');
    await exportBtn.scrollIntoViewIfNeeded();
    await expect(exportBtn).toBeVisible();
    await expect(exportBtn).toBeEnabled();
    const exportBox = await exportBtn.boundingBox();
    expect(exportBox?.height).toBeGreaterThanOrEqual(52);

    // Assert dropzone is visible
    const dropzone = page.getByTestId('transfer-import-dropzone');
    await dropzone.scrollIntoViewIfNeeded();
    await expect(dropzone).toBeVisible();

    // Verify Back to Library button is visible and meets touch target >= 52px
    const backFromTransfer = page.getByRole('button', { name: 'Back to Library' });
    await expect(backFromTransfer).toBeVisible();
    const backTransferBox = await backFromTransfer.boundingBox();
    expect(backTransferBox?.height).toBeGreaterThanOrEqual(52);
    await backFromTransfer.click();

    // Returned to LibraryView
    await expect(page.getByTestId('import-open-btn')).toBeVisible();
  });
});
