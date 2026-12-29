import { expect, type Locator, type Page, test } from '@playwright/test';
import { SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

const dbModule = '/src/storage/db.ts';
type DbModule = typeof import('../src/storage/db');
const appStateModule = '/src/state/appState.ts';
type AppStateModule = typeof import('../src/state/appState');
type Point = { x: number; y: number };
type Mode = 'paged' | 'horizontal' | 'vertical';
type PrepareOptions = {
  reuseFirst?: boolean;
  landscapeTurnStep?: 1 | 2;
  landscapeSpreadStep?: 1 | 2;
};

async function prepare(page: Page, mode: Mode, options: PrepareOptions = {}) {
  const { reuseFirst = false, landscapeTurnStep = 1, landscapeSpreadStep = 1 } = options;
  await page.goto('/');
  await page.getByRole('button', { name: 'Skip First-Time Setup' }).click();
  await page.getByTestId('import-open-btn').click();
  await page
    .getByTestId('import-file-input')
    .setInputFiles([SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH]);
  await page.getByTestId('import-submit-btn').click();
  await expect(page.getByText('Setlist Imported Successfully')).toBeVisible({ timeout: 15_000 });
  const chartId = await page.evaluate(
    async ({ dbModule, reuseFirst }) => {
      const { db, putChart, putSetlist } = (await import(dbModule)) as DbModule;
      const [list] = await db.setlists.toArray();
      const chart = (await db.charts.toArray()).find(
        (candidate) => (candidate.pdfPages?.[0] ?? candidate.pdfStartPage) === 8,
      );
      if (!chart || !list) throw new Error('Expected imported three-page fixture chart');
      const sharedId = `${chart.id}-shared-page`;
      await putChart({
        ...chart,
        id: sharedId,
        label: 'Shared page',
        pdfPages: [9],
        pdfStartPage: 9,
        pageCount: 1,
      });
      const items = [
        { kind: 'chart', id: 'multi', chartId: chart.id },
        { kind: 'chart', id: 'reuse', chartId: sharedId },
        { kind: 'placeholder', id: 'card', title: 'Unscanned tune' },
      ];
      if (reuseFirst) {
        await putSetlist({
          ...list,
          items: [items[1], items[0], items[2]],
        });
      } else {
        await putSetlist({ ...list, items });
      }
      return chart.id;
    },
    { dbModule, reuseFirst },
  );
  await setMode(page, mode, landscapeTurnStep, landscapeSpreadStep);
  await setAnnotationPreview(page, true);
  await page.reload();
  return chartId;
}

async function setMode(
  page: Page,
  mode: Mode,
  landscapeTurnStep: 1 | 2,
  landscapeSpreadStep: 1 | 2,
) {
  await page.evaluate(
    async ({ dbModule, mode, landscapeTurnStep, landscapeSpreadStep }) => {
      const { db, putAppSettings } = (await import(dbModule)) as DbModule;
      await putAppSettings({
        ...(await db.settings.get('app')),
        id: 'app',
        readerMode: mode,
        autoCropMargins: false,
        landscapeSpreadStep,
        landscapeTurnStep,
      });
    },
    { dbModule, mode, landscapeTurnStep, landscapeSpreadStep },
  );
  await page.reload();
}

async function setAnnotationPreview(page: Page, enabled: boolean) {
  await expect(page.getByTestId('library-search-input')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Open sidebar menu' });
  if (await menu.isVisible()) await menu.click();
  await page.getByTestId('nav-settings-btn').click();
  const section = page.getByRole('region', { name: 'Experimental Features' });
  const toggle = section.getByRole('button', { name: 'Stage Annotations' });
  await expect(toggle).toHaveAttribute('aria-pressed', String(!enabled));
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', String(enabled));
  await page.getByRole('button', { name: 'Back to Library' }).click();
}

async function openStage(page: Page) {
  await expect(page.getByTestId('library-search-input')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Open sidebar menu' });
  if (await menu.isVisible()) await menu.click();
  await page.getByTestId('setlist-nav-item').click();
  await page.getByTestId('play-setlist-btn').click();
  const stage = page.getByTestId('stage-reader-container');
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Expected configured viewport');
  await stage.click({ position: { x: viewport.width / 2, y: viewport.height / 2 } });
  await expect(page.getByTestId('annotation-mode-toggle')).toHaveText('Annotate');
  return stage;
}

function layer(page: Page, chartId: string, pageIndex: number) {
  return page
    .getByTestId('stage-annotation-layer')
    .and(page.locator(`[data-chart-id="${chartId}"][data-page-index="${pageIndex}"]`));
}

async function boxOf(locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected a rendered element');
  return box;
}

async function activate(button: Locator, hasTouch: boolean) {
  if (hasTouch) await button.tap();
  else await button.click();
}

async function tapPage(page: Page, point: Point, hasTouch: boolean) {
  if (hasTouch) await page.touchscreen.tap(point.x, point.y);
  else await page.mouse.click(point.x, point.y);
}

async function contact(
  page: Page,
  type: 'down' | 'move' | 'up' | 'cancel',
  pointerId: number,
  point: Point,
) {
  await page.evaluate(
    ({ type, pointerId, point }) => {
      const target =
        type === 'down'
          ? document.elementFromPoint(point.x, point.y)
          : document.querySelector('[data-testid="stage-reader-container"]');
      if (!target) throw new Error(`No target for ${type} at ${JSON.stringify(point)}`);
      target.dispatchEvent(
        new PointerEvent(`pointer${type}`, {
          pointerType: 'touch',
          pointerId,
          isPrimary: pointerId === 71,
          bubbles: true,
          cancelable: true,
          clientX: point.x,
          clientY: point.y,
          button: type === 'move' ? -1 : 0,
          buttons: type === 'up' || type === 'cancel' ? 0 : 1,
        }),
      );
    },
    { type, pointerId, point },
  );
}

async function storedMarks(page: Page) {
  return page.evaluate(async (module) => {
    const { db } = (await import(module)) as DbModule;
    return db.annotations.toArray();
  }, dbModule);
}

for (const mode of ['paged', 'horizontal', 'vertical'] as const) {
  test(`${mode}: annotation page controls stay within chart pages and preserve undo`, async ({
    page,
    hasTouch,
  }) => {
    test.setTimeout(75_000);
    const chartId = await prepare(page, mode);
    const stage = await openStage(page);

    await expect(page.getByTestId('annotation-page-controls')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Previous Page', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Next Page', exact: true })).toHaveCount(0);

    const toggle = page.getByTestId('annotation-mode-toggle');
    await activate(toggle, hasTouch);

    const controls = page.getByTestId('annotation-page-controls');
    const prevPage = page.getByRole('button', { name: 'Previous Page', exact: true });
    const nextPage = page.getByRole('button', { name: 'Next Page', exact: true });
    const prevTune = page.getByTestId('prev-tune-button');
    const nextTune = page.getByTestId('next-tune-button');
    await expect(controls).toBeVisible();
    await expect(prevTune).toHaveAttribute('aria-label', 'Prev Tune');
    await expect(nextTune).toHaveAttribute('aria-label', 'Next Tune');
    await expect(prevPage).toBeDisabled();

    const stageBox = await boxOf(stage);
    const viewport = page.viewportSize();
    if (!viewport) throw new Error('Expected configured viewport');
    const controlsBox = await boxOf(controls);
    for (const button of [prevPage, nextPage]) {
      const box = await boxOf(button);
      expect(box.width).toBeGreaterThanOrEqual(52);
      expect(box.height).toBeGreaterThanOrEqual(52);
      expect(box.x).toBeGreaterThanOrEqual(stageBox.x);
      expect(box.y).toBeGreaterThanOrEqual(stageBox.y);
      expect(box.x + box.width).toBeLessThanOrEqual(stageBox.x + stageBox.width);
      expect(box.y + box.height).toBeLessThanOrEqual(stageBox.y + stageBox.height);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    }
    const first = layer(page, chartId, 0);
    const firstBox = await boxOf(first);
    expect(firstBox.y + firstBox.height).toBeLessThanOrEqual(controlsBox.y + 1);

    let turns = 0;
    while ((await nextPage.isEnabled()) && turns < 4) {
      await activate(nextPage, hasTouch);
      turns++;
    }
    expect(turns).toBeGreaterThan(0);
    await expect(nextPage).toBeDisabled();
    await expect(layer(page, chartId, 2)).toBeInViewport({ ratio: 0.4 });
    await expect(
      page.evaluate(async (module) => {
        const { readerState } = (await import(module)) as AppStateModule;
        return readerState.value.itemIndex;
      }, appStateModule),
    ).resolves.toBe(0);

    while (await prevPage.isEnabled()) {
      await activate(prevPage, hasTouch);
    }
    await expect(prevPage).toBeDisabled();
    await expect(first).toBeInViewport({ ratio: 0.4 });

    if (mode === 'horizontal') {
      await expect
        .poll(() =>
          page
            .locator('[data-testid="horizontal-scroll-container"]')
            .evaluate((el) => Math.abs((el as HTMLElement).scrollLeft)),
        )
        .toBeLessThan(0.5);
    } else if (mode === 'vertical') {
      await expect
        .poll(() =>
          page
            .locator('[data-testid="vertical-scroll-container"]')
            .evaluate((el) => Math.abs((el as HTMLElement).scrollTop)),
        )
        .toBeLessThan(0.5);
    }

    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    await expect(undo).toBeDisabled();
    const { x, y, width, height } = await boxOf(first);
    const at = (u: number, v: number) => ({ x: x + u * width, y: y + v * height });
    const strokeStart = at(0.3, 0.35);
    const strokeEnd = at(0.5, 0.35);
    await contact(page, 'down', 71, strokeStart);
    await contact(page, 'move', 71, strokeEnd);
    await contact(page, 'up', 71, strokeEnd);
    await expect.poll(async () => (await storedMarks(page)).length).toBe(1);
    await expect(undo).toBeEnabled();
    await expect(prevPage).toBeDisabled();

    // A text draft is transient: turning the page cancels it without saving or
    // clearing the same-chart Undo history.
    const tools = page.getByRole('group', { name: 'Annotation tools' });
    await activate(tools.getByRole('button', { name: 'Text', exact: true }), hasTouch);
    await tapPage(page, at(0.4, 0.5), hasTouch);
    const editor = page.getByRole('form', { name: 'Text annotation editor' });
    await expect(editor).toBeVisible();
    await editor.getByRole('textbox', { name: 'Annotation text' }).fill('Do not keep');
    await activate(nextPage, hasTouch);
    await expect(editor).toHaveCount(0);
    expect(await storedMarks(page)).toHaveLength(1);
    await expect(undo).toBeEnabled();
    await activate(prevPage, hasTouch);
    await expect(prevPage).toBeDisabled();
    if (mode === 'horizontal') {
      await expect
        .poll(() =>
          page
            .locator('[data-testid="horizontal-scroll-container"]')
            .evaluate((el) => Math.abs((el as HTMLElement).scrollLeft)),
        )
        .toBeLessThan(0.5);
    } else if (mode === 'vertical') {
      await expect
        .poll(() =>
          page
            .locator('[data-testid="vertical-scroll-container"]')
            .evaluate((el) => Math.abs((el as HTMLElement).scrollTop)),
        )
        .toBeLessThan(0.5);
    }
    await activate(tools.getByRole('button', { name: 'Pen', exact: true }), hasTouch);

    // An in-progress stroke draft is also cancelled by a page-control tap,
    // leaves no mark, and keeps the same-chart Undo entry available.
    const draftBox = await boxOf(first);
    const draftAt = (u: number, v: number) => ({
      x: draftBox.x + u * draftBox.width,
      y: draftBox.y + v * draftBox.height,
    });
    const draftStart = draftAt(0.3, 0.62);
    const draftEnd = draftAt(0.5, 0.62);
    await contact(page, 'down', 71, draftStart);
    await contact(page, 'move', 71, draftEnd);
    await expect(page.getByTestId('stage-annotation-draft')).toHaveCount(1);
    await nextPage.evaluate((button) => (button as HTMLButtonElement).click());
    await expect(page.getByTestId('stage-annotation-draft')).toHaveCount(0);
    await contact(page, 'up', 71, draftEnd);
    expect(await storedMarks(page)).toHaveLength(1);
    await expect(undo).toBeEnabled();
    await activate(prevPage, hasTouch);
    await expect(prevPage).toBeDisabled();

    await activate(undo, hasTouch);
    await expect.poll(async () => (await storedMarks(page)).length).toBe(0);
    await expect(undo).toBeDisabled();

    // Existing keyboard page turns remain unchanged.
    await toggle.focus();
    await page.keyboard.press('ArrowRight');
    await expect(prevPage).toBeEnabled();
    if (mode === 'horizontal') {
      await expect
        .poll(() =>
          page.locator('[data-testid="horizontal-scroll-container"]').evaluate((el) => {
            const slide = el.querySelector<HTMLElement>('[data-reel-slide-index]');
            const slideWidth = slide?.getBoundingClientRect().width ?? 0;
            const stepPx = slideWidth > 0 ? slideWidth + 1 : el.clientWidth;
            return (el as HTMLElement).scrollLeft / stepPx;
          }),
        )
        .toBeGreaterThan(0.75);
    } else if (mode === 'vertical') {
      await page.waitForTimeout(700);
    }
    await page.keyboard.press('ArrowLeft');
    await expect(prevPage).toBeDisabled();
  });
}

test('horizontal landscape: default and 2-page annotation controls clamp within the tune', async ({
  page,
  hasTouch,
}) => {
  test.setTimeout(75_000);
  const viewport = page.viewportSize();
  test.skip(!viewport || viewport.width < viewport.height, 'Landscape viewport only');

  const chartId = await prepare(page, 'horizontal', {
    reuseFirst: true,
    landscapeSpreadStep: 2,
  });
  const stage = await openStage(page);
  const toggle = page.getByTestId('annotation-mode-toggle');
  await expect(toggle).toHaveText('Annotate');

  // Move from the one-page opener onto the three-page tune (item index 1).
  await page.keyboard.press('ArrowRight');
  await expect
    .poll(() =>
      page.evaluate(async (module) => {
        const { readerState } = (await import(module)) as AppStateModule;
        return readerState.value.itemIndex;
      }, appStateModule),
    )
    .toBe(1);

  await activate(toggle, hasTouch);
  const controls = page.getByTestId('annotation-page-controls');
  const prevPage = page.getByRole('button', { name: 'Previous Page', exact: true });
  const nextPage = page.getByRole('button', { name: 'Next Page', exact: true });
  await expect(controls).toBeVisible();
  await expect(prevPage).toBeDisabled();
  await expect(nextPage).toBeEnabled();

  // Default 1-page continuous turn: page 1 -> page 2.
  await activate(nextPage, hasTouch);
  await expect(prevPage).toBeEnabled();
  await expect(nextPage).toBeEnabled();
  await expect
    .poll(() =>
      page.locator('[data-testid="horizontal-scroll-container"]').evaluate((el) => {
        const slide = el.querySelector<HTMLElement>('[data-reel-slide-index]');
        const slideWidth = slide?.getBoundingClientRect().width ?? 0;
        const stepPx = slideWidth > 0 ? slideWidth + 1 : el.clientWidth;
        return (el as HTMLElement).scrollLeft / stepPx;
      }),
    )
    .toBeGreaterThan(1.75);

  // Switch to the 2-page spread turn while active on page 2 (page offset 1).
  await page.evaluate(async (module) => {
    const { updateSettings } = (await import(module)) as AppStateModule;
    await updateSettings({ landscapeTurnStep: 2 });
  }, appStateModule);

  // The back step may only cross within this tune: page 2 -> page 1, never
  // resolving the preceding one-page tune and disabling Previous Page.
  await expect(prevPage).toBeEnabled();
  await expect(nextPage).toBeEnabled();
  await activate(prevPage, hasTouch);
  await expect(prevPage).toBeDisabled();
  await expect(layer(page, chartId, 0)).toBeInViewport({ ratio: 0.4 });

  // The forward step clamps to page 3 instead of crossing into the placeholder.
  await activate(nextPage, hasTouch);
  await expect(nextPage).toBeDisabled();
  await expect(layer(page, chartId, 2)).toBeInViewport({ ratio: 0.4 });

  // An even wider previous turn from the last page clamps within the tune.
  await activate(prevPage, hasTouch);
  await expect(prevPage).toBeDisabled();
  await expect(layer(page, chartId, 0)).toBeInViewport({ ratio: 0.4 });
  await expect(stage).toBeVisible();
});
