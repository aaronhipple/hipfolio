import { expect, test } from '@playwright/test';
import { SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

const DB_MODULE = '/src/storage/db.ts';
type DbModule = typeof import('../src/storage/db');

test.describe('Setlist annotation export warnings', () => {
  test.use({ actionTimeout: 15_000 });

  test('shows exact Compact and flattened PDF annotation warnings for an annotated setlist chart', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Skip First-Time Setup' }).click();
    await page.getByTestId('import-open-btn').click();
    await page
      .getByTestId('import-file-input')
      .setInputFiles([SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH]);
    await page.getByTestId('import-submit-btn').click();
    await expect(page.getByText('Setlist Imported Successfully')).toBeVisible({ timeout: 15_000 });
    await page.getByLabel('Close', { exact: true }).click();

    const setlistName = await page.evaluate(async (module) => {
      const { db, putAnnotation } = (await import(module)) as DbModule;
      const [setlist] = await db.setlists.toArray();
      const item = setlist?.items.find((entry) => entry.kind === 'chart');
      if (!setlist || !item || item.kind !== 'chart') {
        throw new Error('Expected imported fixture setlist with a chart item');
      }
      await putAnnotation({
        id: 'e2e-export-annotation',
        chartId: item.chartId,
        pageIndex: 0,
        kind: 'text',
        data: { x: 0.3, y: 0.4, text: 'Hold for solo', color: '#111', fontSize: 0.04 },
        updatedAt: 1,
        payloadVersion: 1,
      });
      return setlist.name;
    }, DB_MODULE);

    await page.reload();
    await expect(page.getByTestId('library-search-input')).toBeVisible();
    const menu = page.getByRole('button', { name: 'Open sidebar menu' });
    if (await menu.isVisible()) await menu.click();
    await page.getByTestId('setlist-nav-item').filter({ hasText: setlistName }).click();
    await expect(page.getByRole('textbox', { name: 'Setlist Name' })).toBeVisible();

    page.on('download', (download) => {
      void download.cancel();
    });

    await page.getByTestId('export-setlist-btn').click();
    const modal = page.getByTestId('setlist-export-modal');
    await expect(modal).toBeVisible();

    await page.getByTestId('export-format-hipfolio-packet').click();
    await expect(page.getByTestId('export-summary')).toContainText(
      'Stage annotations are excluded',
    );
    await page.getByTestId('export-confirm-btn').click();
    await expect(page.getByTestId('export-warnings')).toContainText(
      'Annotations are not included in Compact Gig Packets.',
    );
    await page.getByTestId('export-done-btn').click();
    await expect(modal).toBeHidden();

    await page.getByTestId('export-setlist-btn').click();
    await expect(modal).toBeVisible();
    await page.getByTestId('export-format-pdf').click();
    await page.getByTestId('export-confirm-btn').click();
    await expect(page.getByTestId('export-warnings')).toContainText(
      'Annotations are not included in exported PDFs.',
    );
  });
});
