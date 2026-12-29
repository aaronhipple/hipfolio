import { expect, type Locator, type Page, test } from '@playwright/test';
import { SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH } from '../src/test/checkSyntheticE2eFixtures';

const dbModule = '/src/storage/db.ts';
type DbModule = typeof import('../src/storage/db');
type Point = { x: number; y: number };
type Mode = 'paged' | 'horizontal' | 'vertical';

async function prepare(page: Page, mode: Mode) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Skip First-Time Setup' }).click();
  await page.getByTestId('import-open-btn').click();
  await page
    .getByTestId('import-file-input')
    .setInputFiles([SYNTHETIC_IGBSET_PATH, SYNTHETIC_PDF_PATH]);
  await page.getByTestId('import-submit-btn').click();
  await expect(page.getByText('Setlist Imported Successfully')).toBeVisible({ timeout: 15_000 });
  const chartId = await page.evaluate(
    async ({ dbModule }) => {
      const { db, putChart, putSetlist } = (await import(dbModule)) as DbModule;
      const [list] = await db.setlists.toArray();
      const chart = (await db.charts.toArray()).find(
        (chart) => (chart.pdfPages?.[0] ?? chart.pdfStartPage) === 8,
      );
      if (!chart || !list) throw new Error('Expected imported three-page fixture chart');
      const sharedId = `${chart.id}-shared-page`;
      // Actual PDF page 9 is Three-Page Suite's second chart-relative page.
      await putChart({
        ...chart,
        id: sharedId,
        label: 'Shared page',
        pdfPages: [9],
        pdfStartPage: 9,
        pageCount: 1,
      });
      await putSetlist({
        ...list,
        items: [
          { kind: 'chart', id: 'multi', chartId: chart.id },
          { kind: 'chart', id: 'reuse', chartId: sharedId },
          { kind: 'placeholder', id: 'card', title: 'Unscanned tune' },
        ],
      });
      return chart.id;
    },
    { dbModule },
  );
  await setMode(page, mode, true);
  await setAnnotationPreview(page, true);
  await page.reload();
  return chartId;
}

async function setMode(page: Page, mode: Mode, autoCropMargins: boolean) {
  await page.evaluate(
    async ({ dbModule, mode, autoCropMargins }) => {
      const { db, putAppSettings } = (await import(dbModule)) as DbModule;
      await putAppSettings({
        ...(await db.settings.get('app')),
        id: 'app',
        readerMode: mode,
        autoCropMargins,
        landscapeSpreadStep: 1,
        landscapeTurnStep: 1,
      });
    },
    { dbModule, mode, autoCropMargins },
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

async function openStage(page: Page, annotationsEnabled = true) {
  await expect(page.getByTestId('library-search-input')).toBeVisible();
  const menu = page.getByRole('button', { name: 'Open sidebar menu' });
  if (await menu.isVisible()) await menu.click();
  await page.getByTestId('setlist-nav-item').click();
  await page.getByTestId('play-setlist-btn').click();
  const stage = page.getByTestId('stage-reader-container');
  await stage.click({ position: stageCenter(page) });
  const toggle = page.getByTestId('annotation-mode-toggle');
  if (annotationsEnabled) await expect(toggle).toHaveText('Annotate');
  else {
    await expect(page.getByRole('toolbar', { name: 'Stage HUD' })).toBeVisible();
    await expect(toggle).toHaveCount(0);
  }
  return stage;
}

function stageCenter(page: Page): Point {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Expected configured viewport');
  return { x: viewport.width / 2, y: viewport.height / 2 };
}

function layer(page: Page, chartId: string, pageIndex: number) {
  return page
    .getByTestId('stage-annotation-layer')
    .and(page.locator(`[data-chart-id="${chartId}"][data-page-index="${pageIndex}"]`));
}

async function storedMarks(page: Page) {
  return page.evaluate(async (module) => {
    const { db } = (await import(module)) as DbModule;
    return db.annotations.toArray();
  }, dbModule);
}

// Playwright has no native multipoint touchscreen API. Use distinct PointerEvent
// contacts on the mounted Stage, with follow-up events routed to the capture root.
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

async function boxOf(locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected a rendered PDF surface');
  return box;
}

async function expectZoom(layer: Locator, original: Awaited<ReturnType<typeof boxOf>>) {
  await expect.poll(async () => (await boxOf(layer)).width / original.width).toBeGreaterThan(1.2);
}

async function expectLayerAligned(layer: Locator) {
  const differences = await layer.evaluate((svg) => {
    const canvas = svg.parentElement?.querySelector('canvas');
    if (!canvas) throw new Error('Expected sibling PDF canvas');
    const a = svg.getBoundingClientRect();
    const b = canvas.getBoundingClientRect();
    return [a.left - b.left, a.top - b.top, a.width - b.width, a.height - b.height];
  });
  for (const difference of differences) expect(Math.abs(difference)).toBeLessThan(1);
}

for (const mode of ['paged', 'horizontal', 'vertical'] as const) {
  test(`${mode}: annotation ownership, real pinch/pan, and chart-relative cropped ink`, async ({
    page,
    hasTouch,
  }) => {
    test.setTimeout(75_000);
    const chartId = await prepare(page, mode);
    const stage = await openStage(page);
    const toggle = page.getByTestId('annotation-mode-toggle');
    const toggleBox = await boxOf(toggle);
    expect(toggleBox.width).toBeGreaterThanOrEqual(52);
    expect(toggleBox.height).toBeGreaterThanOrEqual(52);
    if (hasTouch) await toggle.tap();
    else await toggle.click();
    const first = layer(page, chartId, 0);
    const draft = page.getByTestId('stage-annotation-draft');
    const reset = page.getByTestId('reset-zoom-btn');
    const center = stageCenter(page);

    for (const [firstLift, firstEnd] of [
      [71, 'up'],
      [72, 'up'],
      [71, 'cancel'],
      [72, 'cancel'],
    ] as const) {
      const original = await boxOf(first);
      await expectLayerAligned(first);
      const crossPane = center.x > center.y && firstLift === 72 && firstEnd === 'cancel';
      const anchor = {
        x: original.x + original.width * (crossPane ? 0.8 : 0.45),
        y: original.y + original.height * 0.46,
      };
      const outside =
        original.x > 8
          ? { x: original.x - 4, y: anchor.y }
          : original.x + original.width < center.x * 2 - 8
            ? { x: original.x + original.width + 4, y: anchor.y }
            : { x: anchor.x, y: original.y - 4 };
      await contact(page, 'down', 71, anchor);
      await contact(page, 'move', 71, { x: anchor.x + 20, y: anchor.y });
      await expect(draft).toHaveCount(1);
      const polyline = draft.locator('polyline');
      const points = await polyline.getAttribute('points');
      expect(
        outside.x < original.x || outside.x > original.x + original.width || outside.y < original.y,
      ).toBeTruthy();
      expect(outside.x).toBeGreaterThan(0);
      expect(outside.y).toBeGreaterThan(0);
      await contact(page, 'move', 71, outside);
      await expect(polyline).not.toHaveAttribute('points', points ?? '');
      // Return to a known separation before adding the second finger.
      await contact(page, 'move', 71, anchor);
      const adjacent = crossPane ? await boxOf(layer(page, chartId, 1)) : null;
      const second = {
        x: adjacent ? adjacent.x + 25 : anchor.x + 40,
        y: anchor.y + 40,
      };
      await contact(page, 'down', 72, second);
      await expect(draft).toHaveCount(0);
      const movedFirst = { x: anchor.x - 10, y: anchor.y - 20 };
      const movedSecond = { x: second.x + 70, y: second.y + 50 };
      await contact(page, 'move', 71, movedFirst);
      await contact(page, 'move', 72, movedSecond);
      await expectZoom(first, original);
      await expect(reset).toBeVisible();
      const afterZoom = await boxOf(first);
      const shiftedFirst = { x: movedFirst.x + 26, y: movedFirst.y + 19 };
      const shiftedSecond = { x: movedSecond.x + 26, y: movedSecond.y + 19 };
      await contact(page, 'move', 71, shiftedFirst);
      await contact(page, 'move', 72, shiftedSecond);
      // Check rendered translation after Ribbon has already crossed the zoom threshold.
      await expect
        .poll(async () => Math.abs((await boxOf(first)).x - afterZoom.x - 26))
        .toBeLessThan(2);
      await expect
        .poll(async () => Math.abs((await boxOf(first)).y - afterZoom.y - 19))
        .toBeLessThan(2);
      const lastLift = firstLift === 71 ? 72 : 71;
      await contact(page, firstEnd, firstLift, firstLift === 71 ? shiftedFirst : shiftedSecond);
      await contact(page, 'move', lastLift, anchor);
      await expect(draft).toHaveCount(0);
      await contact(page, 'up', lastLift, anchor);
      await expect(toggle).toHaveText('Done');
      await expectZoom(first, original);
      if (hasTouch) await reset.tap();
      else await reset.click();
      await expect(reset).toBeHidden();
      expect(await storedMarks(page)).toEqual([]);
    }

    // No-movement tap and an explicit same-chart turn while a fresh draft is open.
    const box = await boxOf(first);
    const p = { x: box.x + box.width * 0.4, y: box.y + box.height * 0.48 };
    await contact(page, 'down', 71, p);
    await contact(page, 'up', 71, p);
    expect(await storedMarks(page)).toEqual([]);
    await contact(page, 'down', 71, p);
    await contact(page, 'move', 71, { ...p, x: p.x + 30 });
    await expect(draft).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(draft).toHaveCount(0);
    await expect(toggle).toHaveText('Done');
    await contact(page, 'up', 71, p);
    await contact(page, 'down', 71, p);
    await contact(page, 'move', 71, { ...p, x: p.x + 30 });
    await expect(draft).toHaveCount(1);
    await page.keyboard.press('ArrowRight');
    await expect(draft).toHaveCount(0);
    await contact(page, 'up', 71, p);
    await expect(toggle).toHaveText('Done');
    expect(await storedMarks(page)).toEqual([]);

    const secondPage = layer(page, chartId, 1);
    // Wait for page 1's actual turn, not merely an off-screen Ribbon tile or the initial spread.
    await expect
      .poll(async () => {
        const rect = await boxOf(secondPage);
        return mode === 'vertical' ? rect.y + rect.height / 2 : rect.x + rect.width / 2;
      })
      .toBeLessThan((mode === 'vertical' ? center.y : center.x) + 2);
    const unzoomed = await boxOf(secondPage);
    await stage.evaluate((el) =>
      el.dispatchEvent(
        new WheelEvent('wheel', { ctrlKey: true, deltaY: -110, bubbles: true, cancelable: true }),
      ),
    );
    await expectZoom(secondPage, unzoomed);
    const zoomed = await boxOf(secondPage);
    await expectLayerAligned(secondPage);
    await secondPage.evaluate((svg) => {
      // Capture the painted page rect at pointer-down, since Ribbon can finish
      // snapping after the first zoomed rect is visible to Playwright.
      svg.addEventListener(
        'pointerdown',
        (event) => {
          const { clientX, clientY } = event as PointerEvent;
          const { left, top, width, height } = svg.getBoundingClientRect();
          document.documentElement.dataset.testInkDown = JSON.stringify({
            clientX,
            clientY,
            left,
            top,
            width,
            height,
            crop: svg.getAttribute('data-crop'),
          });
        },
        { once: true },
      );
    });
    const start = { x: zoomed.x + zoomed.width * 0.5, y: zoomed.y + zoomed.height * 0.5 };
    const end = { x: start.x + 32, y: start.y + 17 };
    if (hasTouch) {
      await contact(page, 'down', 71, start);
      await contact(page, 'move', 71, end);
    } else {
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 4 });
    }
    await expect(draft).toHaveCount(1);
    if (hasTouch) await contact(page, 'up', 71, end);
    else await page.mouse.up();
    await expect.poll(async () => (await storedMarks(page)).length).toBe(1);
    const [mark] = await storedMarks(page);
    expect(mark).toMatchObject({ chartId, pageIndex: 1, kind: 'stroke', payloadVersion: 1 });
    const [point] = mark.data.points as Point[];
    const { clientX, clientY, left, top, width, height, crop } = await page.evaluate(() => {
      const snapshot = document.documentElement.dataset.testInkDown;
      if (!snapshot) throw new Error('Expected pointer-down on the annotated page');
      return JSON.parse(snapshot) as {
        clientX: number;
        clientY: number;
        left: number;
        top: number;
        width: number;
        height: number;
        crop: string;
      };
    });
    const [cropX, cropY, cropW, cropH] = crop.split(' ').map(Number);
    expect(cropW * cropH).toBeLessThan(0.95);
    expect(point.x).toBeCloseTo(cropX + (cropW * (clientX - left)) / width, 5);
    expect(point.y).toBeCloseTo(cropY + (cropH * (clientY - top)) / height, 5);
    await expect(secondPage.locator('[data-annotation-id]')).toHaveCount(1);
    await toggle.click();
    await expect(toggle).toHaveText('Annotate');

    // Reopen the same annotation uncropped, in a different viewport implementation.
    const reopenMode = mode === 'paged' ? 'vertical' : 'paged';
    await setMode(page, reopenMode, false);
    await openStage(page);
    const persisted = layer(page, chartId, 1);
    if (center.x < center.y) await page.keyboard.press('ArrowRight');
    await expect(persisted.locator('[data-annotation-id]')).toHaveAttribute(
      'data-annotation-id',
      mark.id,
    );
    await expect(persisted).toHaveAttribute('data-crop', '0 0 1 1');
    await expect(persisted).toBeInViewport({ ratio: 0.5 });
    await expectLayerAligned(persisted);
    const normalized = await persisted.locator('polyline').evaluate((line) => {
      const polyline = line as SVGPolylineElement;
      const svg = polyline.ownerSVGElement;
      if (!svg) throw new Error('Expected an SVG page');
      const first = polyline.points.getItem(0);
      return { x: first.x / svg.viewBox.baseVal.width, y: first.y / svg.viewBox.baseVal.height };
    });
    expect(normalized.x).toBeCloseTo(point.x, 5);
    expect(normalized.y).toBeCloseTo(point.y, 5);
    expect(await storedMarks(page)).toEqual([mark]);

    // Exercise live reads on the currently rendered page, including the opaque
    // import path. Only valid v1 marks should show, regardless of extra fields.
    await page.evaluate(
      async ({ dbModule, mark }) => {
        const { db, putAnnotation } = (await import(dbModule)) as DbModule;
        const text = { x: 0.4, y: 0.6, text: 'Play twice', color: '#111', fontSize: 0.03 };
        await putAnnotation({
          ...mark,
          id: 'known-text',
          kind: 'text',
          data: text,
          layout: { key: 'Bb' },
        });
        await putAnnotation({
          ...mark,
          id: 'known-stamp',
          kind: 'stamp',
          data: { x: 0.5, y: 0.6, stamp: 'DS', color: '#111' },
        });
        await putAnnotation({ ...mark, id: 'known-highlight', kind: 'highlight' });
        await db.annotations.bulkPut([
          { ...mark, id: 'opaque-kind', kind: 'future-kind' },
          { ...mark, id: 'opaque-version', payloadVersion: 9 },
          { ...mark, id: 'legacy', payloadVersion: undefined },
          { ...mark, id: 'invalid-v1', kind: 'text', data: { ...text, x: 2 } },
        ]);
      },
      { dbModule, mark },
    );
    await expect(persisted.locator('[data-annotation-id="known-text"]')).toHaveText('Play twice');
    await expect(persisted.locator('[data-annotation-id="known-stamp"]')).toHaveText('D.S.');
    await expect(persisted.locator('[data-annotation-id="known-highlight"] polyline')).toHaveCount(
      1,
    );
    await expect(persisted.locator('[data-annotation-id]')).toHaveCount(4);
    const stored = await storedMarks(page);
    expect(stored).toHaveLength(8);
    expect(stored.find((row) => row.id === 'known-text')).toHaveProperty('layout', { key: 'Bb' });

    // The same physical PDF page is also the first page of a different chart.
    await page.getByTestId('next-tune-button').click();
    await toggle.click();
    const reused = layer(page, `${chartId}-shared-page`, 0);
    await expect(reused).toBeVisible();
    await expect(reused.locator('[data-annotation-id]')).toHaveCount(0);
    await page.getByTestId('next-tune-button').click();
    await expect(toggle).toHaveCount(0);
    await expect(stage).not.toHaveAttribute('data-annotating');
    expect(await storedMarks(page)).toEqual(stored);

    if (mode === 'paged') {
      await page.keyboard.press('Escape');
      await expect(stage).toBeHidden();
      await page.reload();
      await setAnnotationPreview(page, false);
      await page.reload();
      await openStage(page, false);
      await expect(page.getByTestId('stage-annotation-layer')).toHaveCount(0);
      expect(await storedMarks(page)).toEqual(stored);
    }
  });
}
