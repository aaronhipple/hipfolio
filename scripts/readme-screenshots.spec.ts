import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';

// 100% US Public-Domain pre-1930 compositions for public README screenshots:
// - "St. Louis Blues" (W. C. Handy, 1914) — 8-bar / 12-bar section boundaries so A/B/C align cleanly on left margin
// - "After You've Gone" (Turner Layton & Henry Creamer, 1918)
const ST_LOUIS_BLUES_PROG =
  '{*AT44G7 |C7 |G7 |G7 |C7 |C7 |G7 |D7 }[*BG- |G- |D7 |D7 |D7 |D7 |G- |D7 ][*CG7 |C7 |G7 |G7 |C7 |C7 |G7 D7 |G7 Z';
const AFTER_YOUVE_GONE_PROG =
  '[*AT44Eb^7 |Ab7 |Bb^7 |G7 |C7 |F7 |Bb^7 |Bb7 ][*BEb^7 |Ab7 |Bb^7 |G7 |C-7 G7 |C-7 Eb-6 |Bb^7/F G7 |C7 F7 |Bb6 |F7 Z';

const PD_IREAL_PLAYLIST_URL = `irealb://${encodeURIComponent(
  [
    `St. Louis Blues=W. C. Handy==Blues=G==${ST_LOUIS_BLUES_PROG}=Jazz-Blues=108=3`,
    `After You've Gone=Turner Layton==Medium Up Swing=Bb==${AFTER_YOUVE_GONE_PROG}=Jazz-Medium Up Swing=168=3`,
    'Trad & Early Jazz',
  ].join('==='),
)}`;

const pdScanPath = path.resolve('test-results/pd-readme-scan.pdf');
const outDir = path.resolve('docs/images');

async function ensurePdScanPdf() {
  fs.mkdirSync(path.dirname(pdScanPath), { recursive: true });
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
  }
  fs.writeFileSync(pdScanPath, await doc.save());
}

test('Generate public-domain README hero screenshots (ipad-landscape)', async ({ page }) => {
  await ensurePdScanPdf();
  fs.mkdirSync(outDir, { recursive: true });

  await page.goto('/');

  // 1. Install Public Domain Jazz Standards book & link synthetic PDF scan
  await page.getByTestId('books-manager-btn').click();
  const bookModal = page.getByTestId('book-manager-modal');
  await expect(bookModal).toBeVisible();
  await bookModal.getByRole('tab', { name: 'Shared Indexes' }).click();
  const pdRow = bookModal
    .locator('div[class*="manifestRow"]', { hasText: 'Public Domain Jazz Standards' })
    .first();
  await expect(pdRow).toBeVisible({ timeout: 10_000 });
  await pdRow.getByRole('button', { name: 'Install' }).click();
  await expect(pdRow.getByRole('button', { name: 'Installed' })).toBeVisible({ timeout: 10_000 });

  await bookModal.getByRole('tab', { name: /My Books/i }).click();
  const cSlotBtn = bookModal.locator('button[title*="Concert (C) PDF scan"]').first();
  const fcPromise = page.waitForEvent('filechooser');
  await cSlotBtn.click();
  const fc = await fcPromise;
  await fc.setFiles(pdScanPath);
  await expect(bookModal.getByTestId('unlink-book-pdf-btn')).toBeVisible({ timeout: 10_000 });
  await bookModal.getByLabel('Close', { exact: true }).click();

  // 2. Import public-domain iReal chord charts
  await page.getByTestId('import-open-btn').click();
  await page.getByTestId('ireal-link-input').fill(PD_IREAL_PLAYLIST_URL);
  await page.getByTestId('ireal-import-btn').click();
  await expect(page.getByTestId('ireal-import-summary')).toBeVisible({ timeout: 10_000 });
  await page.getByLabel('Close', { exact: true }).click();

  // 3. Create two realistic Projects in the sidebar
  for (const projName of ['Friday Quartet', 'Riverboat Brass']) {
    await page.getByRole('button', { name: '+ New Project' }).click();
    const input = page.getByPlaceholder('Project name...');
    await input.fill(projName);
    await input.press('Enter');
  }
  await page
    .getByRole('button', { name: /All Projects/i })
    .first()
    .click();

  // 4. Create a realistic public-domain gig Setlist ("Friday @ Blue Room") — Enter opens SetlistView automatically
  await page.getByRole('button', { name: '+ New Setlist' }).click();
  const slInput = page.getByPlaceholder('Setlist name...');
  await slInput.fill('Friday @ Blue Room');
  await slInput.press('Enter');
  await expect(page.getByTestId('play-setlist-btn')).toBeVisible();

  for (const title of [
    'St. Louis Blues',
    "After You've Gone",
    'Sweet Georgia Brown',
    'Limehouse Blues',
    'The Charleston',
    'Tiger Rag',
  ]) {
    await page.locator(`button[aria-label="Add ${title} to setlist"]`).click();
  }
  await expect(page.getByTestId('setlist-item-row')).toHaveCount(6);

  // Switch slot 1 ("St. Louis Blues") to the transposing Chord Chart edition
  await page.getByTestId('row-source-btn').first().click();
  await expect(page.getByTestId('choose-chart-modal')).toBeVisible();
  await page
    .locator('[data-testid="choose-chart-option"]', { hasText: 'Trad & Early Jazz' })
    .first()
    .click();
  await expect(page.getByTestId('choose-chart-modal')).toBeHidden();

  // 5. Return to Library and open St. Louis Blues Chord Chart in Stage Dark
  await page
    .getByRole('button', { name: /Library/i })
    .first()
    .click();
  await page.emulateMedia({ colorScheme: 'dark' });
  const stLouisParent = page
    .locator('[data-testid="song-row"]', { hasText: 'St. Louis Blues' })
    .first();
  await stLouisParent.click();
  await page.locator('div[class*="subRow"]', { hasText: 'Trad & Early Jazz' }).first().click();
  await expect(page.getByTestId('chord-chart-canvas').first()).toBeVisible();
  await page.waitForTimeout(350);
  const stageBox = await page.getByTestId('stage-reader-container').boundingBox();
  await page.mouse.click(
    (stageBox?.x ?? 0) + (stageBox?.width ?? 0) / 2,
    (stageBox?.y ?? 0) + (stageBox?.height ?? 0) / 2,
  );
  await expect(page.getByTestId('stage-hud')).toBeVisible();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(outDir, 'stage-dark.png'), fullPage: false });

  // Exit back to Library
  await page.getByTestId('close-reader-button').click();

  // 6. Switch to Daylight mode and capture Shot 1 (Library View with multi-edition row expanded)
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByTestId('nav-settings-btn').click();
  await page.getByRole('button', { name: 'Daylight', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Back to Library' }).click();

  // Ensure St. Louis Blues multi-edition row is expanded for Shot 1
  const stLouisRow = page
    .locator('[data-testid="song-row"]', { hasText: 'St. Louis Blues' })
    .first();
  if ((await stLouisRow.getAttribute('aria-expanded')) !== 'true') {
    await stLouisRow.click();
  }

  // Assign 2 tunes to Friday Quartet so project counts look realistic, then clear selection
  await page.getByTestId('song-row').nth(0).locator('input[type="checkbox"]').click();
  await page.getByTestId('song-row').nth(1).locator('input[type="checkbox"]').click();
  await page.getByTestId('bulk-assign-project-select').selectOption({ label: 'Friday Quartet' });
  const clearBtn = page
    .locator('div[class*="bulkActionBar"]')
    .getByRole('button', { name: 'Clear', exact: true });
  if (await clearBtn.isVisible()) {
    await clearBtn.click();
  }

  await page.mouse.move(0, 0);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(outDir, 'library-daylight.png'), fullPage: false });
});
