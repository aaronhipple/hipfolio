import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';

const igbsetPath = path.resolve('set-dec-2026_flat.igbset');
const pdfPath = path.resolve('set-dec-2026.pdf');
const sampleBookPdfPath = path.resolve('test-results/pd-jazz-standards-scan.pdf');

async function ensureSampleBookPdf() {
  if (fs.existsSync(sampleBookPdfPath)) return;
  fs.mkdirSync(path.dirname(sampleBookPdfPath), { recursive: true });
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  for (let p = 1; p <= 14; p++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`Public Domain Jazz Standards — Page ${p}`, {
      x: 56,
      y: 720,
      size: 18,
      font,
      color: rgb(0.1, 0.1, 0.1),
    });
    // Draw staff lines so canvas pixel verification sees real notation lines
    for (let staff = 0; staff < 6; staff++) {
      const baseY = 640 - staff * 96;
      for (let line = 0; line < 5; line++) {
        page.drawLine({
          start: { x: 56, y: baseY - line * 8 },
          end: { x: 556, y: baseY - line * 8 },
          thickness: 1.2,
          color: rgb(0.15, 0.15, 0.15),
        });
      }
    }
  }
  fs.writeFileSync(sampleBookPdfPath, await doc.save());
}

// Sample iReal Pro playlist:
// 1. "Autumn Leaves" (full 32-bar AABC form, Gm, 140 BPM)
// 2. "Indiana" (Ab — creates a realistic similar-title duplicate cluster against
//    "Indiana (Back Home Again in Indiana)" from the PD Jazz Standards book)
const AUTUMN_LEAVES_PROG =
  '{*AT44C-7 |F7 |Bb^7 |Eb^7 |Ah7 |D7b9 |G-7 |G-7 }[*BAh7 |D7b9 |G-7 |G-7 |C-7 |F7 |Bb^7 |Eb^7 ][*CAh7 |D7b9 |G-7 F7 |E-7 Eb7 |Ah7 |D7b9 |G-7 |G-7 Z';
const INDIANA_PROG =
  '[*AT44Ab^7 |Eb7 |Ab^7 |F7 |Bb-7 |F7 |Bb-7 |Eb7 ][*BAb^7 |Eb7 |Ab^7 |C7 |F-7 |C7 |F-7 |Bb7 Eb7 Z';
const SAMPLE_IREAL_PLAYLIST_URL = `irealb://${encodeURIComponent(
  [
    `Autumn Leaves=Kosma Joseph==Medium Swing=G-==${AUTUMN_LEAVES_PROG}=Jazz-Medium Swing=140=3`,
    `Indiana=Hanley James==Up Tempo Swing=Ab==${INDIANA_PROG}=Jazz-Up Tempo Swing=200=3`,
    'Gig Standards',
  ].join('==='),
)}`;

interface ViewportDiagnostics {
  viewport: string;
  bulkSelectionRowShiftPx: number;
  bulkBarHeightPx: number;
  undersizedControls: Array<{ screen: string; text: string; width: number; height: number }>;
  overflowingControls: Array<{
    screen: string;
    text: string;
    clientWidth: number;
    scrollWidth: number;
  }>;
}

async function verifyCanvasHasPixels(page: Page) {
  await expect
    .poll(
      async () => {
        return await page.evaluate(() => {
          const canvases = Array.from(
            document.querySelectorAll('[data-testid="pdf-page-canvas"]'),
          ) as HTMLCanvasElement[];
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          for (const canvas of canvases) {
            if (canvas.width === 0 || canvas.height === 0) continue;
            const rect = canvas.getBoundingClientRect();
            if (rect.width === 0 || rect.height === 0) continue;
            if (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0 || rect.top >= vh) {
              continue;
            }
            const ctx = canvas.getContext('2d');
            if (!ctx) continue;
            const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
            let darkPixels = 0;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i + 3] > 0 && (data[i] < 180 || data[i + 1] < 180 || data[i + 2] < 180)) {
                darkPixels++;
                if (darkPixels > 100) return true;
              }
            }
          }
          return false;
        });
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

function openSidebarCloseButton(page: Page) {
  // The closed drawer can still be visible during its exit transition.
  return page
    .locator('aside[class*="sidebarOpen"]')
    .getByRole('button', { name: 'Close sidebar', exact: true });
}

async function openSidebarIfMobile(page: Page) {
  const menuBtn = page.getByLabel('Open sidebar menu');
  if ((await menuBtn.isVisible()) && !(await openSidebarCloseButton(page).isVisible())) {
    await menuBtn.click();
  }
}

async function ensureStageHudVisible(page: Page) {
  const hud = page.getByTestId('stage-hud');
  if (await hud.isVisible()) return;
  await page.waitForTimeout(350);
  const stageContainer = page.getByTestId('stage-reader-container');
  const box = await stageContainer.boundingBox();
  const cx = (box?.x ?? 0) + (box?.width ?? 0) / 2;
  const cy = (box?.y ?? 0) + (box?.height ?? 0) / 2;
  await page.mouse.click(cx, cy);
  await expect(hud).toBeVisible();
}

async function closeSidebarIfMobile(page: Page) {
  const closeBtn = openSidebarCloseButton(page);
  if (await closeBtn.isVisible()) {
    await closeBtn.click();
  }
}

async function collectDomAuditForScreen(
  page: Page,
  screenName: string,
  isTouchViewport: boolean,
  isStageScreen: boolean,
  diag: ViewportDiagnostics,
) {
  const minHeight = isStageScreen ? 52 : isTouchViewport ? 44 : 28;
  const findings = await page.evaluate(
    ({ minH }) => {
      const undersized: Array<{ text: string; width: number; height: number }> = [];
      const overflowing: Array<{ text: string; clientWidth: number; scrollWidth: number }> = [];
      const controls = Array.from(
        document.querySelectorAll('button, select, [role="button"], [role="tab"]'),
      ) as HTMLElement[];

      for (const el of controls) {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.bottom < 0 || rect.top > window.innerHeight) continue;

        const label = (
          el.getAttribute('data-testid') ||
          el.getAttribute('aria-label') ||
          el.textContent ||
          el.tagName
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 50);

        if (rect.height < minH - 0.5) {
          undersized.push({
            text: label,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          });
        }
        if (el.scrollWidth > el.clientWidth + 2 && style.overflowX !== 'visible') {
          overflowing.push({
            text: label,
            clientWidth: el.clientWidth,
            scrollWidth: el.scrollWidth,
          });
        }
      }
      return { undersized, overflowing };
    },
    { minH: minHeight },
  );

  for (const item of findings.undersized) {
    diag.undersizedControls.push({ screen: screenName, ...item });
  }
  for (const item of findings.overflowing) {
    diag.overflowingControls.push({ screen: screenName, ...item });
  }
}

async function captureEmptyOnboardingBothThemes(page: Page, viewportName: string) {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await expect(page.getByTestId('onboarding-guide')).toBeVisible();

  const darkDir = path.resolve('test-results/screenshots', viewportName, 'dark');
  const lightDir = path.resolve('test-results/screenshots', viewportName, 'light');
  fs.mkdirSync(darkDir, { recursive: true });
  fs.mkdirSync(lightDir, { recursive: true });

  await page.getByTestId('onboarding-theme-dark').click();
  await page.waitForTimeout(100);
  await page.screenshot({
    path: path.join(darkDir, '00-library-empty-onboarding.png'),
    fullPage: false,
  });

  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByTestId('onboarding-theme-light').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.waitForTimeout(100);
  await page.screenshot({
    path: path.join(lightDir, '00-library-empty-onboarding.png'),
    fullPage: false,
  });

  // Reset back to dark before seeding
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.getByTestId('onboarding-theme-dark').click();
}

async function seedRepresentativeData(page: Page) {
  // 1. Import real .igbset + 31-page PDF
  await page.getByTestId('import-open-btn').click();
  await page.getByTestId('import-file-input').setInputFiles([igbsetPath, pdfPath]);
  await expect(page.getByText('set-dec-2026_flat.igbset')).toBeVisible();
  await page.getByTestId('import-submit-btn').click();
  await expect(page.getByText('Setlist Imported Successfully')).toBeVisible({ timeout: 15_000 });
  await page.getByLabel('Close', { exact: true }).click();

  // 2. Install Curated Book ("Public Domain Jazz Standards") and link PDF scan to C slot
  await openSidebarIfMobile(page);
  await page.getByTestId('books-manager-btn').click();
  const bookModal = page.getByTestId('book-manager-modal');
  await expect(bookModal).toBeVisible();
  await bookModal.getByRole('tab', { name: 'Shared Indexes' }).click();
  const pdRow = bookModal
    .locator('div[class*="manifestRow"]', {
      hasText: 'Public Domain Jazz Standards',
    })
    .first();
  await expect(pdRow).toBeVisible({ timeout: 10_000 });
  await pdRow.getByRole('button', { name: 'Install' }).click();
  await expect(pdRow.getByRole('button', { name: 'Installed' })).toBeVisible({ timeout: 10_000 });

  // Switch to My Books and link sampleBookPdfPath to Concert (C) slot (distinct SHA-256 from set-dec-2026.pdf)
  await bookModal.getByRole('tab', { name: /My Books/i }).click();
  const cSlotBtn = bookModal.locator('button[title*="Concert (C) PDF scan"]').first();
  await expect(cSlotBtn).toBeVisible();
  const fcPromise = page.waitForEvent('filechooser');
  await cSlotBtn.click();
  const fc = await fcPromise;
  await fc.setFiles(sampleBookPdfPath);
  await expect(bookModal.getByTestId('unlink-book-pdf-btn')).toBeVisible({ timeout: 10_000 });
  await bookModal.getByLabel('Close', { exact: true }).click();
  await closeSidebarIfMobile(page);

  // 3. Import iReal Pro playlist ("Autumn Leaves" + "Indiana" for chord charts & duplicate cluster)
  await page.getByTestId('import-open-btn').click();
  await page.getByTestId('ireal-link-input').fill(SAMPLE_IREAL_PLAYLIST_URL);
  await page.getByTestId('ireal-import-btn').click();
  await expect(page.getByTestId('ireal-import-summary')).toBeVisible({ timeout: 10_000 });
  await page.getByLabel('Close', { exact: true }).click();

  // 4. Add a Section header and a Chartless Placeholder to the imported setlist
  await openSidebarIfMobile(page);
  await page.getByTestId('setlist-nav-item').click();
  await expect(page.getByTestId('setlist-item-row')).toHaveCount(29);

  await page.getByTestId('add-section-btn').click();
  await expect(page.getByTestId('setlist-item-row')).toHaveCount(30);

  await page.getByTestId('add-placeholder-btn').click();
  await page.getByPlaceholder('Title (e.g. Autumn Leaves)').fill('Autumn Leaves');
  await page.getByPlaceholder('Key (e.g. Gm or Bb)').fill('Gm');
  await page.getByPlaceholder('Stage Note (e.g. Drum intro)').fill('Bass intro · 4-bar vamp');
  await page.getByRole('button', { name: 'Add to Setlist' }).click();
  await expect(page.getByTestId('setlist-item-row')).toHaveCount(31);

  // Return to Library
  await page
    .getByRole('button', { name: /Library/i })
    .first()
    .click();
  await expect(page.getByTestId('library-table-body')).toBeVisible();
}

async function setTheme(page: Page, theme: 'dark' | 'light') {
  await page.emulateMedia({ colorScheme: theme });
  await openSidebarIfMobile(page);
  await page.getByTestId('nav-settings-btn').click();
  await expect(page.getByText('Display Theme')).toBeVisible();
  const btnName = theme === 'dark' ? 'Stage Dark' : 'Daylight';
  await page.getByRole('button', { name: btnName, exact: true }).click();
  if (theme === 'light') {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  } else {
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'light');
  }
  await page.getByRole('button', { name: 'Back to Library' }).click();
  await expect(page.getByTestId('library-table-body')).toBeVisible();
}

async function captureAllViewsForTheme(
  page: Page,
  viewportName: string,
  theme: 'dark' | 'light',
  diag?: ViewportDiagnostics,
) {
  const isTouchViewport = viewportName !== 'desktop-chromium';
  const outDir = path.resolve('test-results/screenshots', viewportName, theme);
  fs.mkdirSync(outDir, { recursive: true });
  const snap = async (name: string, isStage = false) => {
    await page.waitForTimeout(110);
    if (diag && theme === 'dark') {
      await collectDomAuditForScreen(page, name, isTouchViewport, isStage, diag);
    }
    await page.screenshot({ path: path.join(outDir, `${name}.png`), fullPage: false });
  };

  await setTheme(page, theme);

  // =========================================================================
  // 01. LIBRARY MODES & VIEWS
  // =========================================================================
  await openSidebarIfMobile(page);
  // Capture mobile/tablet sidebar drawer if it overlays
  if (await openSidebarCloseButton(page).isVisible()) {
    await snap('01a-library-sidebar-drawer');
  }
  await page
    .getByRole('button', { name: /All Projects/i })
    .first()
    .click();
  await closeSidebarIfMobile(page);
  await expect(page.getByTestId('song-row').first()).toBeVisible();
  await snap('01b-library-all-projects');

  // Tag Filter Popover
  const tagFilterBtn = page.getByTestId('tag-filter-btn');
  if (await tagFilterBtn.isVisible()) {
    await tagFilterBtn.click();
    await expect(page.getByTestId('tag-filter-popover')).toBeVisible();
    await snap('01c-library-tag-filter-popover');
    await page.locator('div[class*="tagPopoverBackdrop"]').click();
    await expect(page.getByTestId('tag-filter-popover')).toBeHidden();
  }

  // Book View + Offset & Anchors Panel
  await openSidebarIfMobile(page);
  await page.getByTestId('book-nav-item').first().click();
  await closeSidebarIfMobile(page);
  await expect(page.getByTestId('book-view-banner')).toBeVisible();
  await page.getByTestId('book-anchors-toggle').click();
  await expect(page.getByTestId('book-anchors-panel')).toBeVisible();
  await snap('01d-library-book-view-anchors');
  await page.getByTestId('book-anchors-toggle').click();

  // Setlist Packet View + Multi-Edition Row Expanded
  await openSidebarIfMobile(page);
  await page.getByTestId('sidebar-packet-item').first().click();
  await closeSidebarIfMobile(page);
  await expect(page.getByTestId('packet-view-banner')).toBeVisible();
  const pensativaSong = page.locator('[data-testid="song-row"]', { hasText: 'Pensativa' });
  if ((await pensativaSong.count()) > 0) {
    const songId = await pensativaSong.getAttribute('data-song-id');
    const expandedRows = page.locator(`div[class*="chartRow"][data-parent-song-id="${songId}"]`);
    if ((await expandedRows.count()) === 0) {
      await pensativaSong.click();
    }
  }
  await snap('01e-library-packet-view');

  // =========================================================================
  // 02. LIBRARY BULK-EDIT WORKFLOW
  // =========================================================================
  // Switch to All Projects so Projects/Setlists/Merge/Edit all have clean permanent songs
  await openSidebarIfMobile(page);
  await page
    .getByRole('button', { name: /All Projects/i })
    .first()
    .click();
  await closeSidebarIfMobile(page);

  const mobileSelectBtn = page.getByTestId('mobile-select-mode-btn');
  if (await mobileSelectBtn.isVisible()) {
    const btnText = (await mobileSelectBtn.textContent())?.trim() ?? '';
    if (/^select$/i.test(btnText)) {
      await mobileSelectBtn.click();
      await snap('02a0-library-bulk-select-mode-empty');
    }
  }

  await page.getByTestId('library-table-body').evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.waitForTimeout(50);

  const firstRow = page.getByTestId('song-row').nth(0);
  const secondRow = page.getByTestId('song-row').nth(1);
  const beforeBox = await firstRow.boundingBox();

  await firstRow.locator('input[type="checkbox"]').evaluate((el: HTMLInputElement) => el.click());
  await page.waitForTimeout(50);
  const afterBox = await firstRow.boundingBox();
  if (diag && theme === 'dark' && beforeBox && afterBox) {
    diag.bulkSelectionRowShiftPx = Math.round(afterBox.y - beforeBox.y);
    const barBox = await page.locator('div[class*="bulkActionBar"]').boundingBox();
    diag.bulkBarHeightPx = Math.round(barBox?.height ?? 0);
  }
  await snap('02a-library-bulk-1-selected');

  await secondRow.locator('input[type="checkbox"]').click();
  await snap('02b-library-bulk-multi-selected');

  const bulkMoreBtn = page.getByTestId('bulk-more-btn');
  if (await bulkMoreBtn.isVisible()) {
    await bulkMoreBtn.click();
    await expect(page.getByTestId('bulk-more-menu')).toBeVisible();
    await snap('02b2-library-bulk-more-menu');
    await page.locator('div[class*="bulkMoreBackdrop"]').click();
    await expect(page.getByTestId('bulk-more-menu')).toBeHidden();
  }

  // Bulk Edit Metadata Modal
  const desktopBulkEditBtn = page.getByTestId('bulk-edit-metadata-btn');
  if (await desktopBulkEditBtn.isVisible()) {
    await desktopBulkEditBtn.click();
  } else {
    await page
      .locator('div[class*="bulkActionsMobile"]')
      .getByRole('button', { name: 'Edit', exact: true })
      .click();
  }
  await expect(page.getByTestId('bulk-metadata-modal')).toBeVisible();
  await snap('02c-library-bulk-metadata-modal');
  await page
    .getByTestId('bulk-metadata-modal')
    .getByRole('button', { name: 'Cancel', exact: true })
    .click();

  // Merge Songs Modal
  const desktopMergeBtn = page.getByTestId('merge-songs-btn');
  if (await desktopMergeBtn.isVisible()) {
    await desktopMergeBtn.click();
  } else {
    await bulkMoreBtn.click();
    await page.getByTestId('bulk-more-menu').getByRole('menuitem', { name: /Merge/i }).click();
  }
  await expect(page.getByTestId('merge-songs-modal')).toBeVisible();
  await snap('02d-library-merge-songs-modal');
  await page.getByTestId('merge-cancel-btn').click();

  // Clear selection
  await page
    .locator('div[class*="bulkActionBar"]')
    .getByRole('button', { name: 'Clear', exact: true })
    .click();

  // =========================================================================
  // 03. LIBRARY MANAGEMENT MODALS
  // =========================================================================
  // Duplicate Triage Modal (populated with Indiana vs. Indiana (Back Home Again in Indiana))
  await openSidebarIfMobile(page);
  await page.getByTestId('open-duplicate-triage-btn').click();
  await expect(page.getByTestId('duplicate-triage-modal')).toBeVisible();
  await snap('03a-library-duplicate-triage');
  await page.getByTestId('close-duplicate-triage-btn').click();
  await closeSidebarIfMobile(page);

  // Import Modal
  await page.getByTestId('import-open-btn').click();
  await expect(page.getByTestId('import-modal-status')).toBeVisible();
  await snap('03b-library-import-modal');
  await page.getByLabel('Close', { exact: true }).click();

  // Single-Song Metadata Modal
  await page.getByTestId('song-edit-btn').first().click();
  await expect(page.getByTestId('metadata-modal')).toBeVisible();
  await snap('03c-library-metadata-modal');
  await page.getByTestId('metadata-cancel-btn').click();

  // Fakebook Manager — My Books & Shared Indexes tabs
  await openSidebarIfMobile(page);
  await page.getByTestId('books-manager-btn').click();
  const bookModal = page.getByTestId('book-manager-modal');
  await expect(bookModal).toBeVisible();
  await snap('03d-library-books-my-books');
  await bookModal.getByRole('tab', { name: 'Shared Indexes' }).click();
  await expect(bookModal.getByText('Public Domain Jazz Standards')).toBeVisible();
  await snap('03e-library-books-shared-indexes');
  await bookModal.getByLabel('Close', { exact: true }).click();
  await closeSidebarIfMobile(page);

  // =========================================================================
  // 04. SETLIST MODES & MODALS
  // =========================================================================
  await openSidebarIfMobile(page);
  await page.getByTestId('setlist-nav-item').click();
  await expect(page.getByTestId('setlist-item-row')).toHaveCount(31);
  await snap('04a-setlist-populated');

  // Inline Setlist Item Details Drawer (called key, stage note, instrument override)
  const inlineEditDetailsBtn = page.getByTestId('edit-item-details-btn').first();
  if (await inlineEditDetailsBtn.isVisible()) {
    await inlineEditDetailsBtn.click();
  } else {
    await page.getByRole('button', { name: 'Item options' }).first().click();
    await page.getByRole('menuitem', { name: /Edit details/i }).click();
  }
  await expect(page.getByTestId('item-details-drawer')).toBeVisible();
  await snap('04b-setlist-item-details-drawer');
  await page.getByTestId('edit-details-done-btn').click();

  // Setlist Export Modal
  const exportBtn = page.getByTestId('export-setlist-btn');
  if (await exportBtn.isVisible()) {
    await exportBtn.click();
  } else {
    await page.getByTestId('setlist-header-overflow-btn').click();
    await page.getByRole('menuitem', { name: /Export/i }).click();
  }
  await expect(page.getByTestId('setlist-export-modal')).toBeVisible();
  await snap('04c-setlist-export-modal');
  await page.getByLabel('Close export modal', { exact: true }).click();

  // =========================================================================
  // 05. STAGE READER MODES, DOCKS & POPOVERS
  // =========================================================================
  await page.getByTestId('play-setlist-btn').click();
  await verifyCanvasHasPixels(page);
  await ensureStageHudVisible(page);

  // Jump to "Along Came Betty" (2-page chart)
  for (let i = 0; i < 4; i++) {
    await page.getByTestId('next-tune-button').click();
  }
  await expect(page.getByText('Along Came Betty').first()).toBeVisible();
  await verifyCanvasHasPixels(page);
  await expect(page.locator('output[class*="toastBanner"]')).toBeHidden({ timeout: 3000 });
  await snap('05b-stage-reader-pdf-hud', true);

  // Clean reading surface (HUD hidden)
  await page.waitForTimeout(350);
  const stageContainer = page.getByTestId('stage-reader-container');
  const box = await stageContainer.boundingBox();
  const cx = (box?.x ?? 0) + (box?.width ?? 0) / 2;
  const cy = (box?.y ?? 0) + (box?.height ?? 0) / 2;
  await page.mouse.click(cx, cy);
  await expect(page.getByTestId('stage-hud')).toBeHidden();
  await snap('05a-stage-reader-pdf-clean', true);

  // Reveal HUD again & open Setlist / Search Drawer
  await ensureStageHudVisible(page);
  await page.getByTestId('search-button').click();
  await expect(page.getByTestId('setlist-drawer')).toBeVisible();
  await snap('05c-stage-reader-drawer', true);

  // Jump to "Trane's Blues" in drawer -> step next to Placeholder Stage Card
  await page
    .locator('[data-testid="setlist-drawer"] button', { hasText: "Trane's Blues" })
    .first()
    .click();
  await expect(page.getByText("Trane's Blues").first()).toBeVisible();
  await ensureStageHudVisible(page);
  await page.getByTestId('next-tune-button').click();
  await expect(page.getByTestId('placeholder-stage-card')).toBeVisible();
  await expect(page.locator('output[class*="toastBanner"]')).toBeHidden({ timeout: 3000 });
  await snap('05f-stage-reader-placeholder', true);

  // Exit Stage Reader back to Setlist -> Library
  await ensureStageHudVisible(page);
  await page.getByTestId('close-reader-button').click();
  await expect(page.getByTestId('setlist-item-row')).toHaveCount(31);
  await page
    .getByRole('button', { name: /Library/i })
    .first()
    .click();
  await expect(page.getByTestId('library-table-body')).toBeVisible();

  // Stage Reader — Quick Label Dock & Fix Page Offset Dock (open a Book chart from Library so !currentSetlist)
  await openSidebarIfMobile(page);
  await page.getByTestId('book-nav-item').first().click();
  await closeSidebarIfMobile(page);
  await page.locator('[data-testid="song-row"]', { hasText: 'St. Louis Blues' }).first().click();
  await verifyCanvasHasPixels(page);
  await ensureStageHudVisible(page);

  // Open Quick Label Dock
  const labelToggleBtn = page.getByTestId('label-dock-toggle-btn');
  if (await labelToggleBtn.isVisible()) {
    await labelToggleBtn.click();
  } else {
    await page.getByTestId('hud-mobile-more-btn').click();
    await page
      .getByTestId('hud-mobile-more-menu')
      .getByRole('menuitem', { name: /Quick Label/i })
      .click();
  }
  await expect(page.getByTestId('quick-label-dock')).toBeVisible();
  await snap('05d-stage-reader-quick-label-dock', true);
  await page.keyboard.press('Escape');
  if (await page.getByTestId('quick-label-dock').isVisible()) {
    await page.getByLabel('Close Quick Label dock').click();
  }
  await expect(page.getByTestId('quick-label-dock')).toBeHidden();

  // Open Fix Page Offset Dock
  await ensureStageHudVisible(page);
  const fixPageBtn = page.getByTestId('fix-page-button');
  if (await fixPageBtn.isVisible()) {
    await fixPageBtn.click();
  } else {
    await page.getByTestId('hud-mobile-more-btn').click();
    await page
      .getByTestId('hud-mobile-more-menu')
      .getByRole('menuitem', { name: /Fix Page/i })
      .click();
  }
  await expect(page.getByTestId('fix-page-dock')).toBeVisible();
  await snap('05e-stage-reader-fix-page-dock', true);
  await page.getByTestId('fix-page-cancel').click();
  await ensureStageHudVisible(page);
  await page.getByTestId('close-reader-button').click();

  // Stage Reader — iReal Pro Chord Chart + Live Transposition Key Popover
  await openSidebarIfMobile(page);
  await page
    .getByRole('button', { name: /All Projects/i })
    .first()
    .click();
  await closeSidebarIfMobile(page);
  const search = page.getByTestId('library-search-input');
  await search.fill('Autumn Leaves');
  await expect(page.getByTestId('clear-search-btn')).toBeVisible();
  await expect(page.getByTestId('song-row')).toHaveCount(1);
  await snap('01f-library-search-query');

  // Reuse the empty named project when taking the second theme's screenshots.
  await openSidebarIfMobile(page);
  const project = page.getByRole('button', { name: /Audit Quartet/ });
  if (await project.isVisible()) {
    await project.click();
  } else {
    await page.getByRole('button', { name: '+ New Project', exact: true }).click();
    await page.getByPlaceholder('Project name...').fill('Audit Quartet');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
  }
  await closeSidebarIfMobile(page);
  await expect(search).toHaveValue('Autumn Leaves');
  await expect(page.getByText('No matches in this project')).toBeVisible();
  await expect(page.getByTestId('other-projects-section').getByText('Autumn Leaves')).toBeVisible();
  await snap('01g-library-search-other-projects');

  await openSidebarIfMobile(page);
  await page
    .getByRole('button', { name: /All Projects/i })
    .first()
    .click();
  await closeSidebarIfMobile(page);
  const autumnLeavesRow = page
    .locator('[data-testid="song-row"]', { hasText: 'Autumn Leaves' })
    .first();
  await expect(autumnLeavesRow).toBeVisible();
  await autumnLeavesRow.click();
  await expect(page.getByTestId('chord-chart-canvas').first()).toBeVisible();
  await ensureStageHudVisible(page);
  await snap('05g-stage-reader-chord-chart', true);

  await page.getByTestId('chord-key-btn').click();
  await expect(page.getByTestId('chord-key-popover')).toBeVisible();
  await snap('05h-stage-reader-chord-key-popover', true);
  await page.keyboard.press('Escape');
  if (await page.getByTestId('chord-key-popover').isVisible()) {
    await page.locator('div[class*="popoverBackdrop"]').click({ position: { x: 8, y: 8 } });
  }
  await expect(page.getByTestId('chord-key-popover')).toBeHidden();
  await ensureStageHudVisible(page);
  await page.getByTestId('close-reader-button').click();
  await page.getByTestId('clear-search-btn').click();
  await expect(search).toBeEmpty();

  // =========================================================================
  // 06. SYSTEM VIEWS
  // =========================================================================
  await openSidebarIfMobile(page);
  await page.getByTestId('nav-transfer-btn').click();
  await expect(page.getByRole('heading', { name: /Transfer/i }).first()).toBeVisible();
  await snap('06a-transfer');
  await page.getByRole('button', { name: 'Back to Library' }).click();

  await openSidebarIfMobile(page);
  await page.getByTestId('nav-settings-btn').click();
  await expect(page.getByText('Display Theme')).toBeVisible();
  await snap('06b-settings');

  await page.getByTestId('open-onboarding-btn').click();
  await expect(page.getByTestId('onboarding-guide')).toBeVisible();
  await snap('06c-onboarding-modal');
  await page.getByTestId('onboarding-dismiss-btn').click();

  await page.getByRole('button', { name: 'Back to Library' }).click();
}

test('Capture full interaction state matrix in Stage Dark and Daylight themes', async ({
  page,
}, testInfo) => {
  await ensureSampleBookPdf();
  const vp = testInfo.project.name;
  const diag: ViewportDiagnostics = {
    viewport: vp,
    bulkSelectionRowShiftPx: 0,
    bulkBarHeightPx: 0,
    undersizedControls: [],
    overflowingControls: [],
  };

  await captureEmptyOnboardingBothThemes(page, vp);
  await seedRepresentativeData(page);
  await captureAllViewsForTheme(page, vp, 'dark', diag);
  await captureAllViewsForTheme(page, vp, 'light');

  const diagPath = path.resolve('test-results/screenshots', vp, 'diagnostics.json');
  fs.writeFileSync(diagPath, JSON.stringify(diag, null, 2), 'utf8');
});
