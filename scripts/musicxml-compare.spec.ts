import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const OUT_DIR = path.join(process.cwd(), 'test-results', 'musicxml-compare');
const FIXTURES_DIR = path.join(process.cwd(), 'src', 'fixtures', 'musicxml');

test.describe('MusicXML Pluggable Engraver Comparison (OSMD vs Verovio)', () => {
  test('imports .mxl lead sheets, switches OSMD <-> Verovio live, and transposes key / horn / clef', async ({
    page,
  }, testInfo) => {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const viewportTag = testInfo.project.name;

    await page.goto('/');
    await expect(page.getByTestId('import-open-btn')).toBeVisible({ timeout: 15_000 });

    // Open Import Modal and upload 3 verified pre-1931 US Public Domain .mxl lead sheets
    await page.getByTestId('import-open-btn').click();
    await page
      .getByTestId('import-file-input')
      .setInputFiles([
        path.join(FIXTURES_DIR, 'after-youve-gone-1918.mxl'),
        path.join(FIXTURES_DIR, 's-wonderful-1927.mxl'),
        path.join(FIXTURES_DIR, 'honeysuckle-rose-1929.mxl'),
      ]);

    await expect(page.getByRole('button', { name: /^Done$/i })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /^Done$/i }).click();

    // Open "After You've Gone" in Stage Reader
    const songRow = page
      .getByTestId('song-row')
      .filter({ hasText: /After You've Gone/i })
      .first();
    await expect(songRow).toBeVisible();
    await songRow.click();

    async function openKeyPopover() {
      const btn = page.getByTestId('chord-key-btn');
      if (!(await btn.isVisible())) {
        const vp = page.viewportSize() ?? { width: 1024, height: 768 };
        await page.mouse.click(vp.width / 2, vp.height / 2);
      }
      await expect(btn).toBeVisible();
      await btn.click();
      await expect(page.getByTestId('chord-key-popover')).toBeVisible();
    }

    async function hideHudIfOpen() {
      const hud = page.getByTestId('stage-hud');
      if (await hud.isVisible()) {
        const vp = page.viewportSize() ?? { width: 1024, height: 768 };
        await page.mouse.click(vp.width / 2, vp.height / 2);
        await expect(hud).toBeHidden();
      }
    }

    // 1. Default engine: OSMD (Original Key Bb, Concert C)
    const engineBadge = page.getByTestId('musicxml-engine-badge').first();
    await expect(engineBadge).toBeVisible({ timeout: 20_000 });
    await expect(engineBadge).toHaveAttribute('data-engine', 'osmd');
    await expect(page.getByTestId('musicxml-svg-page').first()).toBeVisible();
    await hideHudIfOpen();

    await page.screenshot({
      path: path.join(OUT_DIR, `${viewportTag}-01-after-youve-gone-Bb-osmd.png`),
    });

    // Open Transpose & Engine Popover
    await openKeyPopover();

    // Screenshot the popover showing 12-key + Horn + Lead Sheet Notation + OSMD/Verovio Engine switcher
    await page.screenshot({
      path: path.join(OUT_DIR, `${viewportTag}-02-transpose-and-engine-popover.png`),
    });

    // 2. Switch live to Verovio on the exact same tune & key (Bb)
    await page.getByTestId('mxl-engine-verovio').click();
    await expect(engineBadge).toHaveAttribute('data-engine', 'verovio', { timeout: 25_000 });
    // Close popover with Escape (verifying Escape only closes the popover, NOT Stage Reader!)
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('chord-key-popover')).toBeHidden();
    await expect(page.getByTestId('stage-reader-container')).toBeVisible();
    await hideHudIfOpen();

    await page.screenshot({
      path: path.join(OUT_DIR, `${viewportTag}-03-after-youve-gone-Bb-verovio.png`),
    });

    // 3. Transpose to Concert G + Eb Alto Sax -> Written E major (4 sharps!) -> compare Verovio vs OSMD!
    await openKeyPopover();
    await page.getByTestId('chord-key-option-G').click();
    await page.getByTestId('chord-instrument-Eb').click();
    await page.keyboard.press('Escape');
    await expect(engineBadge).toContainText(/Verovio · Written E/i);
    await hideHudIfOpen();
    await page.screenshot({
      path: path.join(OUT_DIR, `${viewportTag}-04-transposed-G-for-Eb-sax-written-E-verovio.png`),
    });

    // Flip to OSMD on that exact same transposed key (Concert G for Eb Alto -> Written E, 4 sharps!)
    await openKeyPopover();
    await page.getByTestId('mxl-engine-osmd').click();
    await expect(engineBadge).toHaveAttribute('data-engine', 'osmd', { timeout: 20_000 });
    await expect(engineBadge).toContainText(/OSMD · Written E/i);
    await page.keyboard.press('Escape');
    await hideHudIfOpen();
    await page.screenshot({
      path: path.join(OUT_DIR, `${viewportTag}-05-transposed-G-for-Eb-sax-written-E-osmd.png`),
    });

    // 4. Test Bass Clef + Lyrics Off in Verovio
    await openKeyPopover();
    await page.getByTestId('chord-instrument-Bass').click();
    await page.getByTestId('mxl-lyrics-toggle').click();
    await page.getByTestId('mxl-engine-verovio').click();
    await expect(engineBadge).toHaveAttribute('data-engine', 'verovio', { timeout: 20_000 });
    await page.keyboard.press('Escape');
    await hideHudIfOpen();
    await page.screenshot({
      path: path.join(OUT_DIR, `${viewportTag}-06-bass-clef-no-lyrics-verovio.png`),
    });
  });
});
