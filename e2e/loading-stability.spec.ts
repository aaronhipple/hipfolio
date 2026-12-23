import { expect, type Locator, type Page, test } from '@playwright/test';

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface StartupGeometry {
  shell: Rect;
  bar: Rect;
  body: Rect;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface ModuleGate {
  requestSeen: Promise<void>;
  release: () => void;
}

// Register before navigation so eager preloads cannot race past the gate.
async function holdModule(page: Page, pattern: RegExp): Promise<ModuleGate> {
  const seen = deferred();
  const released = deferred();
  await page.route(pattern, async (route) => {
    seen.resolve();
    await released.promise;
    await route.continue();
  });
  return {
    requestSeen: seen.promise,
    release: () => released.resolve(),
  };
}

async function measureStartupShell(page: Page, selector: string): Promise<StartupGeometry> {
  return page.locator(selector).evaluate((shell) => {
    const rectOf = (element: Element | null, label: string): Rect => {
      if (!element) throw new Error(`Missing ${label}`);
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    };
    return {
      shell: rectOf(shell, 'startup shell'),
      bar: rectOf(shell.querySelector('.boot-bar'), 'boot bar'),
      body: rectOf(shell.querySelector('.boot-body'), 'boot body'),
    };
  });
}

async function boxOf(locator: Locator, label: string): Promise<Rect> {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Expected ${label} to have a bounding box`);
  return box;
}

function expectRectsClose(actual: Rect, expected: Rect, tolerance: number, label: string): void {
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    expect(
      Math.abs(actual[key] - expected[key]),
      `${label}.${key} (actual ${actual[key]}, expected ${expected[key]})`,
    ).toBeLessThanOrEqual(tolerance);
  }
}

const RUNTIME_ENTRY_PATTERN = /\/src\/main\.tsx(?:\?.*)?$/;
const LIBRARY_MODULE_PATTERN = /\/src\/views\/LibraryView\.tsx(?:\?.*)?$/;
const IMPORT_MODAL_PATTERN = /\/src\/components\/ImportModal\.tsx(?:\?.*)?$/;

test.describe('Loading stability', () => {
  test('cold boot keeps static and mounted boot bar/body geometry stable while holding runtime and Library modules', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));

    const runtimeGate = await holdModule(page, RUNTIME_ENTRY_PATTERN);
    const libraryGate = await holdModule(page, LIBRARY_MODULE_PATTERN);

    try {
      await page.goto('/', { waitUntil: 'commit' });
      const staticBar = page.locator('#app .boot-shell .boot-bar');
      await expect(staticBar).toBeVisible();
      await runtimeGate.requestSeen;
      await expect(page.locator('#app .boot-shell .boot-body')).toHaveText('Loading library…');
      const staticGeometry = await measureStartupShell(page, '#app .boot-shell');

      runtimeGate.release();
      await libraryGate.requestSeen;

      const mountedShell = page.getByTestId('startup-shell');
      await expect(mountedShell).toBeVisible();
      await expect(mountedShell.locator('.boot-body')).toHaveText('Loading library…');
      const mountedGeometry = await measureStartupShell(page, '[data-testid="startup-shell"]');

      expectRectsClose(mountedGeometry.shell, staticGeometry.shell, 0.5, 'shell');
      expectRectsClose(mountedGeometry.bar, staticGeometry.bar, 0.5, 'bar');
      expectRectsClose(mountedGeometry.body, staticGeometry.body, 0.5, 'body');
      expect(mountedGeometry.bar.height).toBeGreaterThanOrEqual(52);

      libraryGate.release();
      await expect(page.getByTestId('import-open-btn')).toBeVisible({ timeout: 15_000 });
      await expect(mountedShell).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    } finally {
      runtimeGate.release();
      libraryGate.release();
    }
  });

  test('cold Import dialog pending status leaves underlying Import control bounds unchanged until dialog opens', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));

    const importGate = await holdModule(page, IMPORT_MODAL_PATTERN);

    try {
      await page.goto('/');
      const skipSetup = page.getByRole('button', { name: 'Skip First-Time Setup' });
      await expect(skipSetup).toBeVisible({ timeout: 15_000 });
      await skipSetup.click();
      await expect(skipSetup).toBeHidden();

      const importButton = page.getByTestId('import-open-btn');
      await expect(importButton).toBeVisible();
      const beforePending = await boxOf(importButton, 'Import control before opening');

      await importButton.click();
      await importGate.requestSeen;

      const pending = page.getByTestId('lazy-dialog-pending');
      await expect(pending).toHaveAttribute('role', 'status');
      await expect(pending).toHaveText('Loading…');
      await expect(page.locator('#import-dialog-title')).toHaveCount(0);

      const duringPending = await boxOf(importButton, 'Import control during pending');
      expectRectsClose(duringPending, beforePending, 0.5, 'Import control');

      importGate.release();
      await expect(page.locator('#import-dialog-title')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('dialog', { name: 'Import Music' })).toBeVisible();
      await expect(pending).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    } finally {
      importGate.release();
    }
  });
});
