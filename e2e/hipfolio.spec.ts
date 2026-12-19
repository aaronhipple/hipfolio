import { expect, type Page, test } from '@playwright/test';
import { SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

const SETLIST_ITEM_COUNT = 17;
const CHART_COUNT = 15;
const TWO_PAGE_START_SLIDE_INDEX = 4;
const THREE_PAGE_START_SLIDE_INDEX = 7;

// Helper to perform the initial dual-file import
async function performImport(page: Page) {
  await page.goto('/');
  // Each test starts with a clean library. The setup guide appears only after IndexedDB
  // hydration; dismiss it before interacting with the toolbar to avoid a startup race.
  const skipSetup = page.getByRole('button', { name: 'Skip First-Time Setup' });
  await skipSetup.click();
  await expect(skipSetup).toBeHidden();
  await page.getByTestId('import-open-btn').click();

  const importModal = page.getByRole('dialog', { name: 'Import Music' });
  await expect(importModal).toBeVisible();
  const box = await importModal.boundingBox();
  const vp = page.viewportSize();
  if (!box || !vp) throw new Error('Cannot measure the import dialog against its viewport');
  const modalCenterX = box.x + box.width / 2;
  expect(Math.abs(modalCenterX - vp.width / 2)).toBeLessThan(40);

  const fileInput = page.getByTestId('import-file-input');
  await fileInput.setInputFiles([SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH]);
  await expect(page.getByText('synthetic-gig.igbset')).toBeVisible();
  await page.getByTestId('import-submit-btn').click();
  await expect(page.getByText('Setlist Imported Successfully')).toBeVisible({ timeout: 15000 });
}

async function getActiveSlideIndex(page: Page): Promise<number> {
  return await page.evaluate(() => {
    const container = document.querySelector<HTMLElement>(
      '[data-testid="horizontal-scroll-container"]',
    );
    if (!container) return -1;
    const containerRect = container.getBoundingClientRect();
    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const slide of Array.from(
      container.querySelectorAll<HTMLElement>('[data-reel-slide-index]'),
    )) {
      const rect = slide.getBoundingClientRect();
      if (rect.width <= 0) continue;
      const distance = Math.abs(rect.left - containerRect.left);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = Number(slide.getAttribute('data-reel-slide-index'));
      }
    }
    // Wait for the snap to settle; the nearest slide can change mid-animation.
    return bestDistance <= 2 ? bestIndex : -1;
  });
}

async function expectActiveSlide(page: Page, expectedIndex: number, expectedKind: string) {
  await expect.poll(() => getActiveSlideIndex(page), { timeout: 10000 }).toBe(expectedIndex);
  const slide = page.locator(
    `[data-testid="horizontal-scroll-container"] [data-reel-slide-index="${expectedIndex}"]`,
  );
  await expect(slide).toBeVisible();
  await expect(slide).toHaveAttribute('data-reel-slide-kind', expectedKind);
  return slide;
}

// Inspect only non-zero canvases that intersect the ribbon and browser viewport.
// The ribbon also mounts neighboring panes that are clipped off-screen.
async function readVisiblePanes(page: Page, targetIndex: number | null = null) {
  return page.getByTestId('horizontal-scroll-container').evaluate((ribbon, target) => {
    const viewport = ribbon.getBoundingClientRect();
    return Array.from(
      ribbon.querySelectorAll<HTMLCanvasElement>('[data-testid="pdf-page-canvas"]'),
    ).flatMap((canvas) => {
      const index = Number(
        canvas.closest('[data-reel-slide-index]')?.getAttribute('data-reel-slide-index'),
      );
      if ((target !== null && target !== index) || !canvas.width || !canvas.height) return [];
      const rect = canvas.getBoundingClientRect();
      const width =
        Math.min(rect.right, viewport.right, innerWidth) - Math.max(rect.left, viewport.left, 0);
      const height =
        Math.min(rect.bottom, viewport.bottom, innerHeight) - Math.max(rect.top, viewport.top, 0);
      // Ignore a subpixel sliver caused by fractional layout at a snap point.
      if (width <= 1 || height <= 1) return [];
      const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data;
      let darkPixels = 0;
      let fingerprint = 0;
      if (data) {
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] && Math.min(data[i], data[i + 1], data[i + 2]) < 180) darkPixels++;
          if (target === null && darkPixels > 100) break;
          // For page navigation, also distinguish all three rendered synthetic pages.
          if (target !== null && i % 64 === 0) {
            fingerprint = (Math.imul(fingerprint, 31) + data[i]) >>> 0;
          }
        }
      }
      return [{ index, painted: darkPixels > 100, fingerprint }];
    });
  }, targetIndex);
}

async function expectSlideCanvasPainted(page: Page, slideIndex: number) {
  let fingerprint: number | undefined;
  await expect
    .poll(
      async () => {
        const [pane] = await readVisiblePanes(page, slideIndex);
        fingerprint = pane?.fingerprint;
        return pane?.painted;
      },
      { timeout: 15000 },
    )
    .toBe(true);
  return fingerprint;
}

async function expectInViewportPaintedPanes(page: Page, indices: number[]) {
  await expect
    .poll(
      async () => (await readVisiblePanes(page)).map(({ index, painted }) => ({ index, painted })),
      { timeout: 15000 },
    )
    .toEqual(indices.map((index) => ({ index, painted: true })));
}

test.describe('HipFolio Phase 1 E2E Suite', () => {
  test('1. Synthetic .igbset + PDF Import & Deduplication', async ({ page }, testInfo) => {
    await performImport(page);

    // Verify summary stats: 17 items, 1 PDF imported, 0 reused, 15 charts
    const statValues = await page.locator('div[class*="statValue"]').allInnerTexts();
    expect(statValues[0]).toBe(String(SETLIST_ITEM_COUNT)); // Setlist items
    expect(statValues[1]).toBe('1'); // PDFs imported
    expect(statValues[2]).toBe('0'); // PDFs reused
    expect(statValues[3]).toBe(String(CHART_COUNT)); // Charts created
    await expect(
      page.getByText('2 unmatched entries converted to Stage Placeholders.'),
    ).toBeVisible();

    // Close import modal to inspect LibraryView deduplication
    await page.getByLabel('Close', { exact: true }).click();

    // Verify compact Library rows render cleanly with no "Standard Edition" text
    await expect(page.getByText('Standard Edition')).toHaveCount(0);

    // Verify Duplicate Theme is grouped under 1 Song (collapsed by default) with 2 distinct chart editions when expanded
    const duplicateSong = page.locator('[data-testid="song-row"]', { hasText: 'Duplicate Theme' });
    await expect(duplicateSong).toHaveCount(1);
    const duplicateSongId = await duplicateSong.getAttribute('data-song-id');
    expect(duplicateSongId).toBeTruthy();
    const duplicateCharts = page.locator(
      `div[class*="chartRow"][data-parent-song-id="${duplicateSongId}"]`,
    );
    await expect(duplicateCharts).toHaveCount(0);
    await duplicateSong.click();
    await expect(duplicateCharts).toHaveCount(2);

    // Capture Visual QA screenshot of Library View
    await page.screenshot({
      path: testInfo.outputPath('library-view.png'),
      fullPage: false,
    });

    if (testInfo.project.name === 'ipad-portrait') {
      await page.screenshot({
        path: testInfo.outputPath('library-ipad-portrait.png'),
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

    const duplicateTitleText = duplicateSong.locator('span[class*="songTitleText"]').first();
    const duplicateTitleBox = await duplicateTitleText.boundingBox();
    expect(duplicateTitleBox).not.toBeNull();
    expect(duplicateTitleBox?.width).toBeGreaterThanOrEqual(150);

    // Verify library table scrolling on desktop-chromium (1280x800).
    // The synthetic fixture alone may not overflow, so deterministically constrain the
    // table height before asserting real overflow and scroll-to-final-row behavior.
    const tableBody = page.getByTestId('library-table-body');
    await expect(tableBody).toBeVisible();

    if (testInfo.project.name === 'desktop-chromium') {
      await tableBody.evaluate((el) => {
        el.style.flex = '0 0 160px';
        el.style.height = '160px';
        el.style.maxHeight = '160px';
      });

      await expect
        .poll(() => tableBody.evaluate((el) => el.scrollHeight > el.clientHeight))
        .toBe(true);

      const finalTune = page.getByTestId('song-row').filter({ hasText: 'Last Call' });
      await finalTune.scrollIntoViewIfNeeded();
      await expect(finalTune).toBeInViewport();
      const lastSong = page.getByTestId('song-row').last();
      await expect(lastSong).toContainText('Two-Page Feature');
      await lastSong.scrollIntoViewIfNeeded();
      await expect(lastSong).toBeInViewport();
      await expect.poll(() => tableBody.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    }

    // Navigate to imported setlist via sidebar
    const menuBtn = page.getByLabel('Open sidebar menu');
    if (await menuBtn.isVisible()) {
      await menuBtn.click();
    }
    const setlistNavItem = page.getByTestId('setlist-nav-item');
    await expect(setlistNavItem).toBeVisible();
    await setlistNavItem.click();

    // Verify exactly 17 setlist items appear
    await expect(page.getByTestId('setlist-item-row')).toHaveCount(SETLIST_ITEM_COUNT);
  });

  test('2. Stage Reader PDF Rendering & Navigation & HUD', async ({ page }, testInfo) => {
    test.setTimeout(60_000); // Headroom for real WebKit rendering and ribbon turns on CI.
    await performImport(page);

    // Open the imported setlist
    await page.getByRole('button', { name: 'Open Setlist' }).click();
    await expect(page.getByTestId('setlist-item-row')).toHaveCount(SETLIST_ITEM_COUNT);

    // Verify Setlists are independent of Projects (no project assign dropdown in header)
    await expect(page.locator('select[aria-label="Assign to Project"]')).toHaveCount(0);

    // On portrait the chart picker is behind the Add Charts tab, not the split pane.
    const addChartsTab = page
      .getByRole('navigation', { name: 'View Switcher' })
      .getByRole('button', { name: '+ Add Charts' });
    if (await addChartsTab.isVisible()) await addChartsTab.click();
    const prioritizeSelect = page.getByRole('combobox', { name: 'Prioritize project' });
    await expect(prioritizeSelect).toBeVisible();
    await expect(prioritizeSelect.locator('option')).toHaveText(['All Projects']);

    // Launch Stage Reader via play-setlist-btn
    await page.getByTestId('play-setlist-btn').click();
    await expect(page.getByTestId('stage-hud')).toBeHidden();

    // Verify PDF canvas renders non-blank pixels
    await expectSlideCanvasPainted(page, 0);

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

    // Navigate to "Two-Page Feature" (item index 4, a 2-page chart)
    for (let i = 0; i < TWO_PAGE_START_SLIDE_INDEX; i++) {
      await page.getByTestId('next-tune-button').click();
    }
    await expect(page.getByText('Two-Page Feature').first()).toBeVisible();
    await expectActiveSlide(page, TWO_PAGE_START_SLIDE_INDEX, 'pdf-pages');

    // Verify PDF canvas renders Two-Page Feature pixels
    await expectSlideCanvasPainted(page, TWO_PAGE_START_SLIDE_INDEX);
    // Wait for the transient tune toast notification to dismiss
    await expect(page.locator('output[class*="toastBanner"]')).toBeHidden({ timeout: 3000 });

    const vp = page.viewportSize();
    const isLandscape = vp ? vp.width >= vp.height : false;

    if (!isLandscape) {
      // iPad portrait (820x1180): verify rotate cue appears!
      await expect(page.getByTestId('rotate-cue')).toBeVisible();
      // Capture Visual QA screenshot of Stage Reader in Portrait with HUD
      await page.screenshot({
        path: testInfo.outputPath('stage-reader-portrait-hud.png'),
      });
    } else {
      // iPad landscape (1180x820) / Desktop: verify horizontal filmstrip renders 2-page spread
      await expect(page.getByTestId('horizontal-scroll-container')).toBeVisible();
      await expectInViewportPaintedPanes(page, [
        TWO_PAGE_START_SLIDE_INDEX,
        TWO_PAGE_START_SLIDE_INDEX + 1,
      ]);

      // Capture Visual QA screenshot of 2-page spread
      await page.screenshot({
        path: testInfo.outputPath('stage-reader-landscape-spread.png'),
      });
    }

    // Toggle HUD by tapping center of screen
    // Click center -> HUD hides
    await page.mouse.click(cx, cy);
    await expect(page.getByTestId('stage-hud')).toBeHidden();

    // Stay in the center zone but avoid triggering double-click zoom.
    await page.mouse.click(cx, cy + 60);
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
          expect(btnBox.width).toBeGreaterThanOrEqual(52);
        }
      }
    }

    // Open Setlist Drawer via top HUD search icon button
    await page.getByTestId('search-button').click();
    await expect(page.getByTestId('setlist-drawer')).toBeVisible();

    // Test search in drawer: In This Setlist match jumps directly to itemIndex
    const drawerSearch = page.locator('[data-testid="setlist-drawer"] input[type="search"]');
    await drawerSearch.fill('Green Room Bossa');
    const setlistItem = page.locator('[data-testid="setlist-drawer"] button', {
      hasText: 'Green Room Bossa',
    });
    await expect(setlistItem).toBeVisible();
    await expect(page.locator('[data-testid="setlist-drawer"]')).toContainText('In This Setlist');
    await setlistItem.click();

    // Verify the jump activates the matched setlist item rather than an audible.
    await expect(page.getByTestId('setlist-drawer')).toBeHidden();
    await expectActiveSlide(page, 2, 'pdf-pages');
    await expectSlideCanvasPainted(page, 2);

    // Ensure HUD remains available for item stepping to the odd 3-page chart
    if (!(await page.getByTestId('stage-hud').isVisible())) {
      await page.mouse.click(cx, cy);
    }
    await expect(page.getByTestId('stage-hud')).toContainText('Green Room Bossa');
    await expect(page.getByTestId('return-to-setlist')).toBeHidden();

    // Navigate from Green Room Bossa (item 2) to Three-Page Suite (item 6, odd 3-page chart)
    for (let i = 0; i < 4; i++) {
      await page.getByTestId('next-tune-button').click();
    }
    await expect(page.getByTestId('stage-hud')).toContainText('Three-Page Suite');

    // Use the reader's default 1-page turns via its outer tap zones. Alternate the Y
    // position within each zone so successive taps never trigger double-click zoom.
    const turn = (direction: 'next' | 'prev', offset: number) =>
      stageContainer.click({
        position: {
          x: (box?.width ?? 0) * (direction === 'next' ? 0.9 : 0.1),
          y: (box?.height ?? 0) / 2 + offset,
        },
      });
    const oddStart = THREE_PAGE_START_SLIDE_INDEX;
    await expectActiveSlide(page, oddStart, 'pdf-pages');
    const oddPage1 = await expectSlideCanvasPainted(page, oddStart);

    await turn('next', -60);
    await expectActiveSlide(page, oddStart + 1, 'pdf-pages');
    const oddPage2 = await expectSlideCanvasPainted(page, oddStart + 1);

    await turn('next', 60);
    await expectActiveSlide(page, oddStart + 2, 'pdf-pages');
    const oddPage3 = await expectSlideCanvasPainted(page, oddStart + 2);
    expect(new Set([oddPage1, oddPage2, oddPage3]).size).toBe(3);

    // Next step leaves the 3-page chart onto the next tune instead of blank/out-of-range
    await turn('next', -60);
    await expectActiveSlide(page, oddStart + 3, 'pdf-pages');
    await expect(page.getByTestId('stage-hud')).toContainText('Almost There');
    await expectSlideCanvasPainted(page, oddStart + 3);

    // Reverse through all three odd chart pages
    await turn('prev', -60);
    await expectActiveSlide(page, oddStart + 2, 'pdf-pages');
    await expect(page.getByTestId('stage-hud')).toContainText('Three-Page Suite');
    const backPage3 = await expectSlideCanvasPainted(page, oddStart + 2);

    await turn('prev', 60);
    await expectActiveSlide(page, oddStart + 1, 'pdf-pages');
    const backPage2 = await expectSlideCanvasPainted(page, oddStart + 1);

    await turn('prev', -60);
    await expectActiveSlide(page, oddStart, 'pdf-pages');
    const backPage1 = await expectSlideCanvasPainted(page, oddStart);
    expect([backPage1, backPage2, backPage3]).toEqual([oddPage1, oddPage2, oddPage3]);

    // Previous step leaves the 3-page chart onto the previous tune instead of blank/clamped
    await turn('prev', 60);
    await expectActiveSlide(page, oddStart - 1, 'pdf-pages');
    await expect(page.getByTestId('stage-hud')).toContainText('One Page Interlude');
    await expectSlideCanvasPainted(page, oddStart - 1);
  });

  test('3. Chartless Placeholder Stage Card (Never Skipped)', async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    await performImport(page);
    await page.getByRole('button', { name: 'Open Setlist' }).click();

    const itemRows = page.getByTestId('setlist-item-row');
    await expect(itemRows).toHaveCount(SETLIST_ITEM_COUNT);
    // Imported placeholders are present (one with a note/subtitle)
    await expect(itemRows.nth(15)).toContainText('Impromptu Encore');
    await expect(itemRows.nth(15)).toContainText('By Ear');
    await expect(itemRows.nth(16)).toContainText('House Lights');

    // Add a Section ("Set 1")
    await page.getByTestId('add-section-btn').click();
    await expect(itemRows).toHaveCount(SETLIST_ITEM_COUNT + 1);

    // Add a Chartless Placeholder ("Closing Cue", key "Gm", note "Bass intro")
    await page.getByTestId('add-placeholder-btn').click();
    await page.getByPlaceholder('Title (e.g. Autumn Leaves)').fill('Closing Cue');
    await page.getByPlaceholder('Key (e.g. Gm or Bb)').fill('Gm');
    await page.getByPlaceholder('Stage Note (e.g. Drum intro)').fill('Bass intro');
    await page.getByRole('button', { name: 'Add to Setlist' }).click();

    await expect(itemRows).toHaveCount(SETLIST_ITEM_COUNT + 2);
    await expect(itemRows.nth(SETLIST_ITEM_COUNT + 1)).toContainText('Closing Cue');

    // Launch reader from the item right before the trailing placeholder/section run (Last Call at index 14)
    const beforeRunRow = itemRows.nth(14);
    await beforeRunRow.locator('button[title*="Open in Stage Reader"]').click();

    await expect(page.getByTestId('stage-hud')).toBeHidden();

    // Tap center of viewport to reveal stage-hud
    const stageContainer = page.getByTestId('stage-reader-container');
    const box = await stageContainer.boundingBox();
    expect(box).not.toBeNull();
    const cx = (box?.x ?? 0) + (box?.width ?? 0) / 2;
    const cy = (box?.y ?? 0) + (box?.height ?? 0) / 2;
    await page.mouse.click(cx, cy);

    await expect(page.getByTestId('stage-hud')).toBeVisible();
    await expect(page.getByTestId('stage-hud')).toContainText('Last Call');

    const viewport = page.viewportSize();
    const useTwoPageTurns = viewport ? viewport.width >= viewport.height : false;
    if (useTwoPageTurns) {
      // Spec 02 regression: Last Call (slide 17) is a one-page PDF immediately
      // before slide 18. Raw +2 arithmetic skipped that first placeholder.
      await page.getByTestId('hud-mobile-more-btn').click();
      const turnStepToggle = page.getByTestId('hud-landscape-turn-step-toggle');
      await expect(turnStepToggle).toContainText('1p');
      await turnStepToggle.click();
      await expect(page.getByTestId('hud-mobile-more-btn')).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      await expect(page.locator('output[class*="toastBanner"]')).toBeHidden({ timeout: 3000 });
    }

    let turnCount = 0;
    const stepItemOrPage = async (direction: 'next' | 'prev') => {
      if (!useTwoPageTurns) {
        await page.getByTestId(`${direction}-tune-button`).click();
        return;
      }
      const offset = turnCount % 2 === 0 ? -60 : 60;
      turnCount++;
      await stageContainer.click({
        position: {
          x: (box?.width ?? 0) * (direction === 'next' ? 0.9 : 0.1),
          y: (box?.height ?? 0) / 2 + offset,
        },
      });
    };
    const expectHudLandmark = async (title: string, itemPosition: number) => {
      await expect(page.getByTestId('stage-hud')).toContainText(title);
      await expect(page.getByTestId('setlist-button')).toContainText(
        `Setlist (${itemPosition}/19)`,
      );
    };

    // Portrait retains Spec 03's item-stepping baseline. Landscape uses real 2p
    // page turns and must activate every boundary card in both directions.
    await stepItemOrPage('next');
    const importedPlaceholderSlide = await expectActiveSlide(page, 18, 'placeholder');
    const importedPlaceholderCard = importedPlaceholderSlide.getByTestId('placeholder-stage-card');
    await expect(importedPlaceholderCard).toBeVisible();
    await expect(importedPlaceholderCard).toContainText('Impromptu Encore');
    await expect(importedPlaceholderCard).toContainText('By Ear');
    await expectHudLandmark('Impromptu Encore', 16);

    await stepItemOrPage('next');
    const houseLightsSlide = await expectActiveSlide(page, 19, 'placeholder');
    const houseLightsCard = houseLightsSlide.getByTestId('placeholder-stage-card');
    await expect(houseLightsCard).toBeVisible();
    await expect(houseLightsCard).toContainText('House Lights');
    await expectHudLandmark('House Lights', 17);

    await stepItemOrPage('next');
    const sectionSlide = await expectActiveSlide(page, 20, 'section');
    const intermissionCard = sectionSlide.getByTestId('intermission-card');
    await expect(intermissionCard).toBeVisible();
    await expect(intermissionCard).toContainText('Set 1');
    await expectHudLandmark('Set 1', 18);

    // Preserve the section's Continue action in the portrait baseline; the
    // landscape regression enters through the same outer page-turn zone.
    if (useTwoPageTurns) {
      await stepItemOrPage('next');
    } else {
      await intermissionCard.getByTestId('intermission-continue').click();
    }
    const manualPlaceholderSlide = await expectActiveSlide(page, 21, 'placeholder');
    const manualPlaceholderCard = manualPlaceholderSlide.getByTestId('placeholder-stage-card');
    await expect(manualPlaceholderCard).toBeVisible();
    await expect(manualPlaceholderCard).toContainText('Closing Cue');
    await expect(manualPlaceholderCard).toContainText('Bass intro');
    await expect(manualPlaceholderCard).toContainText('Key: Gm');
    await expectHudLandmark('Closing Cue', 19);

    // Capture Visual QA screenshot of Placeholder Stage Card
    await page.screenshot({
      path: testInfo.outputPath('placeholder-stage-card.png'),
    });

    await stepItemOrPage('prev');
    const backSectionSlide = await expectActiveSlide(page, 20, 'section');
    const backIntermissionCard = backSectionSlide.getByTestId('intermission-card');
    await expect(backIntermissionCard).toBeVisible();
    await expect(backIntermissionCard).toContainText('Set 1');
    await expectHudLandmark('Set 1', 18);

    await stepItemOrPage('prev');
    const backHouseLightsSlide = await expectActiveSlide(page, 19, 'placeholder');
    await expect(backHouseLightsSlide.getByTestId('placeholder-stage-card')).toContainText(
      'House Lights',
    );
    await expectHudLandmark('House Lights', 17);

    await stepItemOrPage('prev');
    const backImportedPlaceholderSlide = await expectActiveSlide(page, 18, 'placeholder');
    const backImportedPlaceholderCard =
      backImportedPlaceholderSlide.getByTestId('placeholder-stage-card');
    await expect(backImportedPlaceholderCard).toContainText('Impromptu Encore');
    await expect(backImportedPlaceholderCard).toContainText('By Ear');
    await expectHudLandmark('Impromptu Encore', 16);

    await stepItemOrPage('prev');
    await expectActiveSlide(page, 17, 'pdf-pages');
    await expectHudLandmark('Last Call', 15);
    await expectSlideCanvasPainted(page, 17);
  });

  test('4. SettingsView and TransferView scrolling and navigation', async ({ page }) => {
    await performImport(page);
    await page.getByLabel('Close', { exact: true }).click();
    await expect(page.getByTestId('import-open-btn')).toBeVisible();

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

    // Verify synthetic fixture import is reflected in Settings statistics
    const settingsStats = await settingsStatsGrid.evaluate((el) => {
      const stats: Record<string, string> = {};
      for (const card of Array.from(el.children)) {
        const value = card.children[0]?.textContent?.trim() ?? '';
        const label = card.children[1]?.textContent?.trim() ?? '';
        if (label) stats[label] = value;
      }
      return stats;
    });
    expect(settingsStats.PDFs).toBe('1');
    expect(settingsStats.Songs).toBe('16');
    expect(settingsStats.Charts).toBe(String(CHART_COUNT));
    expect(settingsStats.Setlists).toBe('1');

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

    // Verify synthetic fixture import is reflected in Transfer statistics
    const transferStatsText = (await transferStatsGrid.innerText()).replace(/\s+/g, ' ');
    expect(transferStatsText).toContain('1 PDFs');
    expect(transferStatsText).toContain('16 Songs');
    expect(transferStatsText).toContain(`${CHART_COUNT} Charts`);
    expect(transferStatsText).toContain('1 Setlists');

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
