import { expect, type Locator, type Page, test } from '@playwright/test';
import { SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ReadGateController {
  arm: (fileName: string) => void;
  release: () => void;
  readonly started: boolean;
}

const SYNTHETIC_METADATA_FILENAME = 'synthetic-metadata.json';
const SYNTHETIC_METADATA_JSON = Buffer.from(
  JSON.stringify({
    schemaVersion: 1,
    exportedAt: 1,
    scope: 'full',
    projects: [
      {
        id: 'synthetic-e2e-project',
        name: 'Synthetic E2E Project',
        color: '#112233',
        updatedAt: 1,
      },
    ],
    books: [],
    pdfFiles: [],
    songs: [],
    charts: [],
    setlists: [],
    audioTracks: [],
    annotations: [],
  }),
);

function boxOf(locator: Locator, label: string): Promise<Rect> {
  return locator.boundingBox().then((box) => {
    if (!box) throw new Error(`Expected ${label} to have a bounding box`);
    return box;
  });
}

function expectRectsClose(actual: Rect, expected: Rect, tolerance: number, label: string): void {
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    expect(
      Math.abs(actual[key] - expected[key]),
      `${label}.${key} (actual ${actual[key]}, expected ${expected[key]})`,
    ).toBeLessThanOrEqual(tolerance);
  }
}

/**
 * Deterministically holds Blob/File reads only for a named upload and any Blob
 * slices derived from it, so the selected fixture is read through the real
 * browser path while the test observes the pending UI.
 */
async function installFileReadGate(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = {
      targetName: null as string | null,
      started: false,
      released: true,
      waiters: [] as Array<() => void>,
    };
    const gatedSlices = new WeakSet<Blob>();
    const originalFileArrayBuffer = File.prototype.arrayBuffer;
    const originalBlobArrayBuffer = Blob.prototype.arrayBuffer;
    const originalSlice = Blob.prototype.slice;

    const waitIfTarget = (blob: Blob): Promise<void> | null => {
      const isTarget =
        (blob instanceof File && state.targetName !== null && blob.name === state.targetName) ||
        gatedSlices.has(blob);
      if (!isTarget) return null;
      state.started = true;
      if (state.released) return Promise.resolve();
      return new Promise<void>((resolve) => {
        state.waiters.push(resolve);
      });
    };

    File.prototype.arrayBuffer = function (this: File) {
      const wait = waitIfTarget(this);
      if (wait) {
        return wait.then(() => originalFileArrayBuffer.call(this));
      }
      return originalFileArrayBuffer.call(this);
    };

    Blob.prototype.slice = function (this: Blob, ...args: Parameters<Blob['slice']>) {
      const result = originalSlice.apply(this, args);
      if (this instanceof File && state.targetName !== null && this.name === state.targetName) {
        gatedSlices.add(result);
      }
      return result;
    };

    Blob.prototype.arrayBuffer = function (this: Blob) {
      const wait = waitIfTarget(this);
      if (wait) {
        return wait.then(() => originalBlobArrayBuffer.call(this));
      }
      return originalBlobArrayBuffer.call(this);
    };

    const gate: ReadGateController = {
      arm(name: string) {
        state.targetName = name;
        state.started = false;
        state.released = false;
      },
      release() {
        state.released = true;
        for (const resolve of state.waiters.splice(0)) resolve();
      },
      get started() {
        return state.started;
      },
    };
    (window as unknown as { __hipfolioFileReadGate?: ReadGateController }).__hipfolioFileReadGate =
      gate;
  });
}

async function armReadGate(page: Page, fileName: string): Promise<void> {
  await page.evaluate((name) => {
    const gate = (window as unknown as { __hipfolioFileReadGate?: ReadGateController })
      .__hipfolioFileReadGate;
    if (!gate) throw new Error('File read gate is not installed');
    gate.arm(name);
  }, fileName);
}

async function expectReadGateStarted(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const gate = (window as unknown as { __hipfolioFileReadGate?: ReadGateController })
          .__hipfolioFileReadGate;
        return gate?.started === true;
      }),
    )
    .toBe(true);
}

async function releaseReadGate(page: Page): Promise<void> {
  await page.evaluate(() => {
    const gate = (window as unknown as { __hipfolioFileReadGate?: ReadGateController })
      .__hipfolioFileReadGate;
    if (!gate) throw new Error('File read gate is not installed');
    gate.release();
  });
}

async function openFreshLibrary(page: Page): Promise<void> {
  await page.goto('/');
  const skipSetup = page.getByRole('button', { name: 'Skip First-Time Setup' });
  await expect(skipSetup).toBeVisible({ timeout: 15_000 });
  await skipSetup.click();
  await expect(skipSetup).toBeHidden();
  await expect(page.getByTestId('import-open-btn')).toBeVisible({ timeout: 15_000 });
}

async function runLibraryPickerReadScenario(page: Page): Promise<void> {
  await openFreshLibrary(page);
  await installFileReadGate(page);

  await page.getByTestId('import-open-btn').click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toBeVisible();

  const browse = dialog.getByRole('button', { name: 'Browse Files' });
  const folder = dialog.getByTestId('import-folder-btn');
  const footer = dialog.locator('footer');
  const cancel = footer.getByRole('button', { name: 'Cancel' });
  const status = dialog.getByTestId('import-modal-status');

  await expect(browse).toBeVisible();
  await expect(folder).toBeVisible();
  await expect(cancel).toBeVisible();
  await expect(status).toHaveAttribute('role', 'status');
  await expect(status).toHaveText('');

  const before = {
    browse: await boxOf(browse, 'Browse Files before read'),
    folder: await boxOf(folder, 'Select Folder before read'),
    footer: await boxOf(footer, 'Import footer before read'),
    cancel: await boxOf(cancel, 'Cancel before read'),
  };
  expect(before.browse.height).toBeGreaterThanOrEqual(52);
  expect(before.folder.height).toBeGreaterThanOrEqual(52);
  expect(before.cancel.height).toBeGreaterThanOrEqual(52);

  await armReadGate(page, 'synthetic-gig.igbset');
  await dialog.getByTestId('import-file-input').setInputFiles(SYNTHETIC_IGBSET_PATH);
  await expectReadGateStarted(page);
  await expect(status).toHaveText('Reading selected files... Keep this tab open.');
  await expect(browse).toBeDisabled();
  await expect(folder).toBeDisabled();
  await expect(cancel).toBeEnabled();

  const during = {
    browse: await boxOf(browse, 'Browse Files during read'),
    folder: await boxOf(folder, 'Select Folder during read'),
    footer: await boxOf(footer, 'Import footer during read'),
    cancel: await boxOf(cancel, 'Cancel during read'),
  };
  expectRectsClose(during.browse, before.browse, 0.5, 'Browse Files');
  expectRectsClose(during.folder, before.folder, 0.5, 'Select Folder');
  expectRectsClose(during.footer, before.footer, 0.5, 'Import footer');
  expectRectsClose(during.cancel, before.cancel, 0.5, 'Cancel');

  await releaseReadGate(page);
  await expect(dialog.getByRole('heading', { name: 'Import .igbset Setlist' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(dialog.getByTestId('import-submit-btn')).toHaveText('Import Setlist');
  await expect(status).toHaveCount(0);
}

async function openTransferView(page: Page): Promise<void> {
  const menuButton = page.getByLabel('Open sidebar menu');
  if (await menuButton.isVisible().catch(() => false)) {
    await menuButton.click();
  }
  const transferNav = page.getByTestId('nav-transfer-btn');
  await expect(transferNav).toBeVisible();
  await transferNav.click();
  await expect(page.getByRole('heading', { name: 'Transfer & Backup' })).toBeVisible();
}

test.describe('Import progress geometry stability', () => {
  test('Library Import keeps idle picker buttons and footer stable while reading synthetic-gig.igbset', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));

    await runLibraryPickerReadScenario(page);
    expect(pageErrors).toEqual([]);
  });

  test('a slow Library import preserves the browser Forward path to Setlist and Stage', async ({
    page,
  }) => {
    await openFreshLibrary(page);
    await installFileReadGate(page);
    const openImport = page.getByTestId('import-open-btn');
    const dialog = page.locator('dialog[open]');
    const picker = dialog.getByTestId('import-file-input');
    await openImport.click();
    await picker.setInputFiles([SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH]);
    await dialog.getByTestId('import-submit-btn').click();
    await dialog.getByRole('button', { name: 'Open Setlist' }).click();
    await page.getByTestId('play-setlist-btn').click();
    const stage = page.getByTestId('stage-reader-container');
    await expect(stage).toBeVisible();

    const traverse = (direction: 'back' | 'forward') =>
      page.evaluate((step) => {
        return new Promise<string>((resolve) => {
          window.addEventListener('popstate', (event) => resolve(event.state.view), { once: true });
          history[step]();
        });
      }, direction);
    expect(await traverse('back')).toBe('setlist');
    expect(await traverse('back')).toBe('library');
    const length = await page.evaluate(() => history.length);
    await openImport.click();
    await picker.setInputFiles({
      name: SYNTHETIC_METADATA_FILENAME,
      mimeType: 'application/json',
      buffer: SYNTHETIC_METADATA_JSON,
    });
    const confirm = dialog.getByTestId('bundle-preview-confirm-btn');
    await expect(confirm).toBeEnabled();
    await armReadGate(page, SYNTHETIC_METADATA_FILENAME);
    await confirm.click();
    await expectReadGateStarted(page);

    expect(await traverse('forward')).toBe('setlist');
    await expect.poll(() => page.evaluate(() => history.state.view)).toBe('library');
    expect(await page.evaluate(() => history.length)).toBe(length);
    await expect(confirm).toBeDisabled();
    await expect(stage).toBeHidden();

    await releaseReadGate(page);
    await dialog.getByTestId('bundle-import-done-btn').click();
    expect(await traverse('forward')).toBe('setlist');
    await expect(page.getByTestId('play-setlist-btn')).toBeVisible();
    expect(await traverse('forward')).toBe('reader');
    await expect(stage).toBeVisible();
  });

  test('Transfer picker and legacy confirm controls keep bounds while reading synthetic metadata JSON', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));

    await openFreshLibrary(page);
    await installFileReadGate(page);
    await openTransferView(page);

    const dropzone = page.getByTestId('transfer-import-dropzone');
    const pickerTitle = page.getByTestId('transfer-import-status');
    const pickerAnnouncement = page.locator(
      '[data-testid="transfer-import-dropzone"] + p[role="status"]',
    );
    await dropzone.scrollIntoViewIfNeeded();
    await expect(dropzone).toBeVisible();
    await expect(dropzone).toHaveAttribute('aria-disabled', 'false');
    await expect(pickerTitle).toContainText('click to browse');
    await expect(pickerAnnouncement).toHaveText('');

    const pickerBefore = {
      dropzone: await boxOf(dropzone, 'Transfer picker before read'),
      title: await boxOf(pickerTitle, 'Transfer picker title before read'),
    };

    await armReadGate(page, SYNTHETIC_METADATA_FILENAME);
    await page.getByTestId('transfer-import-input').setInputFiles({
      name: SYNTHETIC_METADATA_FILENAME,
      mimeType: 'application/json',
      buffer: SYNTHETIC_METADATA_JSON,
    });
    await expectReadGateStarted(page);
    await expect(dropzone).toHaveAttribute('aria-disabled', 'true');
    await expect(pickerAnnouncement).toHaveText('Inspecting bundle...');
    await expect(dropzone.getByText('Inspecting bundle...')).toBeVisible();

    const pickerDuring = {
      dropzone: await boxOf(dropzone, 'Transfer picker during read'),
      title: await boxOf(pickerTitle, 'Transfer picker title during read'),
    };
    expectRectsClose(pickerDuring.dropzone, pickerBefore.dropzone, 0.5, 'Transfer picker');
    expectRectsClose(pickerDuring.title, pickerBefore.title, 0.5, 'Transfer picker title');

    await releaseReadGate(page);
    const preview = page.getByTestId('bundle-import-preview');
    await expect(preview).toBeVisible({ timeout: 15_000 });
    await expect(preview).toContainText(SYNTHETIC_METADATA_FILENAME);
    await expect(dropzone).toHaveAttribute('aria-disabled', 'false');
    await expect(pickerAnnouncement).toHaveText('');

    const confirm = preview.getByTestId('confirm-import-bundle-btn');
    const cancel = preview.getByTestId('bundle-preview-cancel-btn');
    const previewStatus = preview.getByRole('status');
    await expect(confirm).toHaveText('Import Full Backup');
    await expect(previewStatus).toHaveText('');

    await preview.scrollIntoViewIfNeeded();
    const confirmBefore = {
      preview: await boxOf(preview, 'Bundle preview before confirm'),
      confirm: await boxOf(confirm, 'Confirm import before progress'),
      cancel: await boxOf(cancel, 'Cancel preview before progress'),
    };

    await armReadGate(page, SYNTHETIC_METADATA_FILENAME);
    await confirm.click();
    await expectReadGateStarted(page);
    await expect(previewStatus).toHaveText('Reading backup file...');
    await expect(confirm).toBeDisabled();
    await expect(cancel).toBeDisabled();
    await expect(confirm).toHaveText('Import Full Backup');

    const confirmDuring = {
      preview: await boxOf(preview, 'Bundle preview during confirm'),
      confirm: await boxOf(confirm, 'Confirm import during progress'),
      cancel: await boxOf(cancel, 'Cancel preview during progress'),
    };
    expectRectsClose(confirmDuring.preview, confirmBefore.preview, 0.5, 'Bundle preview');
    expectRectsClose(confirmDuring.confirm, confirmBefore.confirm, 0.5, 'Confirm import');
    expectRectsClose(confirmDuring.cancel, confirmBefore.cancel, 0.5, 'Cancel preview');

    await releaseReadGate(page);
    await expect(page.getByTestId('import-summary')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('import-summary')).toContainText(/Full Library|imported/i);
    expect(pageErrors).toEqual([]);
  });
});

test.describe('Import progress geometry stability at 320px', () => {
  test.use({ viewport: { width: 320, height: 640 } });

  test('Library Import keeps idle picker controls and footer stable in a 320px narrow layout', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));

    await runLibraryPickerReadScenario(page);
    expect(pageErrors).toEqual([]);
  });
});
