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

async function orderedMarks(page: Page) {
  return (await storedMarks(page)).slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

type SeededAnnotation = {
  id: string;
  kind: 'stroke' | 'highlight' | 'text' | 'stamp';
  data: Record<string, unknown>;
  pageIndex?: number;
};

async function seedAnnotations(page: Page, chartId: string, annotations: SeededAnnotation[]) {
  await page.evaluate(
    async ({ dbModule, chartId, annotations }) => {
      const { putAnnotation } = (await import(dbModule)) as DbModule;
      for (const [index, annotation] of annotations.entries()) {
        await putAnnotation({
          id: annotation.id,
          chartId,
          pageIndex: annotation.pageIndex ?? 0,
          kind: annotation.kind,
          payloadVersion: 1,
          data: annotation.data,
          updatedAt: index + 1,
        });
      }
    },
    { dbModule, chartId, annotations },
  );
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

async function surfacePoint(svg: Locator, x: number, y: number) {
  const box = await boxOf(svg);
  const crop = ((await svg.getAttribute('data-crop')) ?? '').split(' ').map(Number);
  if (crop.length !== 4 || !(crop[2] > 0) || !(crop[3] > 0))
    throw new Error('Expected cropped annotation surface');
  const [cropX, cropY, cropWidth, cropHeight] = crop;
  return {
    x: box.x + ((x - cropX) / cropWidth) * box.width,
    y: box.y + ((y - cropY) / cropHeight) * box.height,
  };
}

async function activate(button: Locator, hasTouch: boolean) {
  if (hasTouch) await button.tap();
  else await button.click();
}

async function tapPage(page: Page, point: Point, hasTouch: boolean) {
  if (hasTouch) await page.touchscreen.tap(point.x, point.y);
  else await page.mouse.click(point.x, point.y);
}

async function expectZoom(layer: Locator, original: Awaited<ReturnType<typeof boxOf>>) {
  await expect.poll(async () => (await boxOf(layer)).width / original.width).toBeGreaterThan(1.2);
}

async function expectLayerAligned(layer: Locator) {
  await expect
    .poll(() =>
      layer.evaluate((svg) => {
        const canvas = svg.parentElement?.querySelector('canvas');
        if (!canvas) return Infinity; // A paint can replace the element during the poll.
        const a = svg.getBoundingClientRect();
        const b = canvas.getBoundingClientRect();
        return Math.max(
          ...[a.left - b.left, a.top - b.top, a.width - b.width, a.height - b.height].map(Math.abs),
        );
      }),
    )
    .toBeLessThan(1);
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
    await expectLayerAligned(first);
    // Entering annotation mode turns the HUD into flow rows; wait for the PDF
    // tile to refit between them before measuring page geometry.
    await expect
      .poll(() =>
        first.evaluate((svg) => {
          const wrapper = svg.closest(
            '[data-testid="zoom-pan-wrapper"], [class*="zoomPanWrapper"]',
          );
          if (!wrapper) return Infinity;
          const a = svg.getBoundingClientRect();
          const b = wrapper.getBoundingClientRect();
          return Math.max(
            b.left - a.left,
            b.top - a.top,
            a.right - b.right,
            a.bottom - b.bottom,
            0,
          );
        }),
      )
      .toBeLessThanOrEqual(1);
    const restBox = await boxOf(first);

    for (const [firstLift, firstEnd] of [
      [71, 'up'],
      [72, 'up'],
      [71, 'cancel'],
      [72, 'cancel'],
    ] as const) {
      await expectLayerAligned(first);
      const original = await boxOf(first);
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
      // Reset clears the button before the zoom transform has fully settled.
      await expect
        .poll(async () => {
          const rect = await boxOf(first);
          return Math.max(
            Math.abs(rect.width - restBox.width),
            Math.abs(rect.height - restBox.height),
          );
        })
        .toBeLessThan(1);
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
    const paintedMark = secondPage.locator('[data-annotation-id]');
    await expect(paintedMark).toHaveCount(1);
    const inkMid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    await contact(page, 'down', 71, inkMid);
    await contact(page, 'up', 71, inkMid);
    await expect(paintedMark).toHaveCount(1);
    expect(await storedMarks(page)).toEqual([mark]);
    if (mode === 'paged') {
      await activate(page.getByRole('button', { name: 'Eraser', exact: true }), hasTouch);
      const nearZoomedInk = await paintedMark.locator('polyline').evaluate((el) => {
        const line = el as SVGPolylineElement;
        const matrix = line.getScreenCTM();
        if (!matrix) throw new Error('Expected visible zoomed ink');
        const a = line.points.getItem(0);
        const b = line.points.getItem(line.points.numberOfItems - 1);
        const mid = new DOMPoint((a.x + b.x) / 2, (a.y + b.y) / 2).matrixTransform(matrix);
        return { x: mid.x, y: mid.y + 21 };
      });
      await contact(page, 'down', 71, nearZoomedInk);
      await contact(page, 'up', 71, nearZoomedInk);
      await expect(paintedMark).toHaveCount(0);
      await activate(page.getByRole('button', { name: 'Undo', exact: true }), hasTouch);
      await expect(paintedMark).toHaveCount(1);
      expect(await storedMarks(page)).toEqual([mark]);
    }
    await expect(toggle).toHaveText('Done');
    await toggle.click();
    await expect(toggle).toHaveText('Annotate');

    // Reopen the same annotation uncropped, in a different viewport implementation.
    const reopenMode = mode === 'paged' ? 'vertical' : 'paged';
    await setMode(page, reopenMode, false);
    await openStage(page);
    const persisted = layer(page, chartId, 1);
    if (center.x < center.y) {
      if (reopenMode === 'paged') {
        // A cold reload can still be painting the first PDF page when the HUD appears.
        await expect(page.getByTestId('pdf-page-canvas').first()).toHaveCSS(
          'background-color',
          'rgb(255, 255, 255)',
          { timeout: 15_000 },
        );
      }
      await page.keyboard.press('ArrowRight');
    }
    await expect(persisted.locator('[data-annotation-id]')).toHaveAttribute(
      'data-annotation-id',
      mark.id,
      { timeout: 15_000 },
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

for (const mode of ['paged', 'horizontal', 'vertical'] as const) {
  test(`${mode}: annotation tools create and reload their own marks`, async ({
    page,
    hasTouch,
  }) => {
    test.setTimeout(60_000);
    const chartId = await prepare(page, mode);
    await openStage(page);
    const modeToggle = page.getByTestId('annotation-mode-toggle');
    await activate(modeToggle, hasTouch);
    const first = layer(page, chartId, 0);
    const { x, y, width, height } = await boxOf(first);
    const at = (u: number, v: number) => ({ x: x + u * width, y: y + v * height });
    const tools = page.getByRole('group', { name: 'Annotation tools' });
    for (const button of await tools.getByRole('button').all()) {
      const bounds = await boxOf(button);
      expect(Math.min(bounds.width, bounds.height)).toBeGreaterThanOrEqual(52);
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    const choose = async (name: string) => {
      const tool = tools.getByRole('button', { name, exact: true });
      await activate(tool, hasTouch);
      await expect(tool).toHaveAttribute('aria-pressed', 'true');
    };
    const drag = async (start: Point, end: Point, draftExpected: boolean) => {
      await contact(page, 'down', 71, start);
      await contact(page, 'move', 71, end);
      await expect(page.getByTestId('stage-annotation-draft')).toHaveCount(draftExpected ? 1 : 0);
      await contact(page, 'up', 71, end);
    };
    await expect(tools.getByRole('button')).toHaveText([
      'Pen',
      'Highlighter',
      'Text',
      'Eraser',
      'Color',
    ]);
    await expect(tools.getByRole('button', { name: 'Pen' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await tapPage(page, at(0.25, 0.25), hasTouch);
    await choose('Highlighter');
    await tapPage(page, at(0.25, 0.25), hasTouch);
    expect(await storedMarks(page)).toHaveLength(0);
    await drag(at(0.25, 0.25), at(0.45, 0.25), true);
    const highlight = first.locator('[data-annotation-kind="highlight"]');
    await expect(highlight).toHaveAttribute('opacity', '0.35');
    await expect(highlight.locator('polyline')).toHaveAttribute('stroke-width', /[1-9]/);

    await choose('Pen');
    await drag(at(0.25, 0.38), at(0.45, 0.38), true);
    await expect(first.locator('[data-annotation-kind="stroke"]')).toHaveCount(1);

    await choose('Eraser');
    await drag(at(0.25, 0.38), at(0.45, 0.25), false);
    await expect(first.locator('[data-annotation-id]')).toHaveCount(0);
    await expect.poll(async () => (await storedMarks(page)).length).toBe(0);
    await tapPage(page, at(0.32, 0.55), hasTouch);
    expect(await storedMarks(page)).toHaveLength(0);

    await choose('Text');
    await drag(at(0.25, 0.72), at(0.45, 0.72), false);
    const editor = page.getByRole('form', { name: 'Text annotation editor' });
    await expect(editor).toHaveCount(0);
    await tapPage(page, at(0.25, 0.76), hasTouch);
    const input = editor.getByRole('textbox', { name: 'Annotation text' });
    await expect(input).toBeFocused();
    await input.fill('Play once');
    await input.fill('Play twice');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowRight');
    await expect(input).toBeFocused();
    expect(await storedMarks(page)).toHaveLength(0);
    await activate(editor.getByRole('button', { name: 'Done' }), hasTouch);
    await expect(editor).toHaveCount(0);
    await expect(first.getByText('Play twice')).toBeVisible();

    const records = await storedMarks(page);
    expect(records).toHaveLength(1);
    for (const mark of records)
      expect(mark).toMatchObject({ chartId, pageIndex: 0, payloadVersion: 1 });
    expect(records.map((mark) => mark.kind)).toEqual(['text']);
    await page.reload();
    await openStage(page);
    await expect(first.locator('[data-annotation-id]')).toHaveCount(1);
    await expect(first).toBeInViewport({ ratio: 0.5 });
    await expect(first.getByText('Play twice')).toBeVisible();
    expect(await storedMarks(page)).toEqual(records);
  });
}

test('inline text confirmation, cancellation and Undo at a narrow Stage width', async ({
  page,
  hasTouch,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 760 });
  const chartId = await prepare(page, 'paged');
  const stage = await openStage(page);
  // Emulate the Stage root's safe-area padding, since Playwright supplies zero env insets.
  await stage.evaluate((el) => {
    el.style.paddingInline = '20px';
    el.style.paddingBottom = '24px';
  });
  const toggle = page.getByTestId('annotation-mode-toggle');
  await activate(toggle, hasTouch);
  const tools = page.getByRole('group', { name: 'Annotation tools' });
  const edits = page.getByRole('group', { name: 'Annotation edits' });
  const undo = edits.getByRole('button', { name: 'Undo' });
  const text = tools.getByRole('button', { name: 'Text', exact: true });
  const editor = page.getByRole('form', { name: 'Text annotation editor' });
  const input = editor.getByRole('textbox', { name: 'Annotation text' });
  const done = editor.getByRole('button', { name: 'Done' });
  const cancel = editor.getByRole('button', { name: 'Cancel' });
  const first = layer(page, chartId, 0);
  const second = layer(page, chartId, 1);
  const { x, y, width, height } = await boxOf(first);
  const point = (u: number, v: number) => ({ x: x + u * width, y: y + v * height });
  const dockButtons = tools.getByRole('button').or(edits.getByRole('button'));
  await expect(dockButtons).toHaveCount(6);
  for (const button of await dockButtons.all()) {
    const bounds = await boxOf(button);
    expect(bounds.width).toBeGreaterThanOrEqual(52);
    expect(bounds.height).toBeGreaterThanOrEqual(52);
    expect(bounds.y).toBeGreaterThanOrEqual(y + height - 1);
    expect(bounds.x).toBeGreaterThanOrEqual(20);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(370);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(736);
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await activate(text, hasTouch);
  const startText = async (anchor: Point, value: string) => {
    await tapPage(page, anchor, hasTouch);
    await expect(input).toBeFocused();
    await input.fill(value);
  };

  const size = editor.getByRole('combobox', { name: 'Text size' });
  await startText(point(0.87, 0.9), 'Tab confirmation');
  for (const control of [input, size, done]) {
    const bounds = await boxOf(control);
    expect(bounds.width).toBeGreaterThanOrEqual(52);
    expect(bounds.height).toBeGreaterThanOrEqual(52);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual((await boxOf(tools)).y);
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await page.keyboard.press('Tab');
  await expect(size).toBeFocused();
  await size.selectOption({ label: 'Small' });
  await page.keyboard.press('Tab');
  await expect(done).toBeFocused();
  await page.keyboard.press('Space');
  await expect(first.getByText('Tab confirmation')).toBeVisible();
  await startText(point(0.2, 0.25), 'Enter confirmation');
  await page.keyboard.press('Enter');
  await expect(first.getByText('Enter confirmation')).toBeVisible();
  const confirmed = await storedMarks(page);
  expect(confirmed).toHaveLength(2);
  expect(confirmed.find((mark) => mark.data.text === 'Tab confirmation')?.data.fontSize).toBe(0.02);
  const expectCancelled = async () => {
    await expect(editor).toHaveCount(0);
    expect(await storedMarks(page)).toEqual(confirmed);
  };

  const anchor = point(0.33, 0.56);
  await startText(anchor, '   ');
  await page.keyboard.press('Enter');
  expect(await storedMarks(page)).toEqual(confirmed);
  await input.evaluate((element) => (element as HTMLInputElement).blur());
  await expectCancelled();
  await startText(anchor, 'Cancel on blur');
  await page.keyboard.press('Tab');
  await expect(size).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(done).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  // One more Tab past Cancel leaves the editor and blurs it.
  await page.keyboard.press('Tab');
  await expectCancelled();
  await startText(anchor, 'Cancel on Escape');
  await page.keyboard.press('Escape');
  await expectCancelled();
  await expect(toggle).toHaveText('Done');
  await expect(stage).toBeVisible();

  await startText(anchor, 'Cancel on second contact');
  const inputBox = await boxOf(input);
  const onInput = { x: inputBox.x + 15, y: inputBox.y + 15 };
  await contact(page, 'down', 71, onInput);
  await expect(editor).toBeVisible();
  await contact(page, 'down', 72, point(0.38, 0.3));
  await expectCancelled();
  await contact(page, 'move', 72, point(0.17, 0.12));
  const reset = page.getByTestId('reset-zoom-btn');
  await expect(reset).toBeVisible();
  await contact(page, 'up', 72, point(0.17, 0.12));
  await contact(page, 'up', 71, onInput);
  await expectCancelled();
  await activate(reset, hasTouch);
  await expect(reset).toHaveCount(0);

  await startText(anchor, 'Cancel on Undo');
  await activate(undo, hasTouch);
  await expectCancelled();
  await expect(undo).toBeEnabled();
  await startText(anchor, 'Cancel on Undo after focus transfer');
  await undo.press('Enter');
  await expectCancelled();
  await expect(undo).toBeEnabled();

  await startText(anchor, 'Cancel on page navigation');
  // Move focus to the Stage and use a pedal key; input arrows themselves are guarded.
  await toggle.focus();
  await page.keyboard.press('ArrowRight');
  await expect(second).toBeVisible();
  await expectCancelled();
  await page.keyboard.press('ArrowLeft');
  await expect(first).toBeVisible();
  await startText(anchor, 'Cancel on exit');
  await activate(toggle, hasTouch);
  await expect(toggle).toHaveText('Annotate');
  await expectCancelled();
});

test('one Stage color follows the drawing tools, snapshots drafts and survives reload', async ({
  page,
  hasTouch,
}) => {
  test.setTimeout(60_000);
  const chartId = await prepare(page, 'paged');
  await openStage(page);
  const toggle = page.getByTestId('annotation-mode-toggle');
  await activate(toggle, hasTouch);
  const tools = page.getByRole('group', { name: 'Annotation tools' });
  const color = tools.getByRole('button', { name: 'Color', exact: true });
  const palette = page.getByRole('group', { name: 'Annotation color palette' });
  const hex = palette.getByRole('textbox', { name: 'Custom hex' });
  const first = layer(page, chartId, 0);
  const { x, y, width, height } = await boxOf(first);
  const point = (u: number, v: number) => ({ x: x + u * width, y: y + v * height });
  const marks = (kind: string) => first.locator(`[data-annotation-kind="${kind}"]`);
  const beginLine = async (v: number, ink: string) => {
    await contact(page, 'down', 71, point(0.22, v));
    await contact(page, 'move', 71, point(0.4, v));
    const preview = first.getByTestId('stage-annotation-draft');
    await expect(preview.locator('polyline')).toHaveAttribute('stroke', ink);
    return preview;
  };
  const endLine = (v: number) => contact(page, 'up', 71, point(0.45, v));
  const chooseTool = (name: string) =>
    activate(tools.getByRole('button', { name, exact: true }), hasTouch);
  const expectInk = (kind: string, index: number, ink: string) =>
    expect(
      marks(kind)
        .nth(index)
        .locator(kind === 'text' ? 'text' : 'polyline'),
    ).toHaveAttribute(kind === 'text' ? 'fill' : 'stroke', ink);

  await expect(color).toHaveAccessibleDescription('Current color: Red');
  await beginLine(0.23, '#c12637');
  await endLine(0.23);
  await expectInk('stroke', 0, '#c12637');
  const before = await storedMarks(page);

  await color.press('Enter');
  await expect(color).toHaveAttribute('aria-expanded', 'true');
  await expect(palette.getByRole('button', { name: 'Red' })).toBeFocused();
  for (const control of [...(await palette.getByRole('button').all()), hex]) {
    const bounds = await boxOf(control);
    expect(bounds.width).toBeGreaterThanOrEqual(52);
    expect(bounds.height).toBeGreaterThanOrEqual(52);
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await page.keyboard.press('Tab');
  const gold = palette.getByRole('button', { name: 'Gold' });
  await expect(gold).toBeFocused();
  await page.keyboard.press('ArrowRight'); // Foot-pedal mapping must not turn a page.
  await expect(gold).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(color).toBeFocused();
  await expect(palette).toHaveCount(0);
  await expect(toggle).toHaveText('Done');
  await chooseTool('Text');
  const editor = page.getByRole('form', { name: 'Text annotation editor' });
  await activate(color, hasTouch);
  await tapPage(page, point(0.5, 0.35), hasTouch); // Dismiss; do not start a mark or turn.
  await expect(palette).toHaveCount(0);
  await expect(first).toBeInViewport();
  await expect(editor).toHaveCount(0);
  expect(await storedMarks(page)).toEqual(before);

  await activate(color, hasTouch);
  await activate(palette.getByRole('button', { name: 'Blue' }), hasTouch);
  await expect(color).toHaveAccessibleDescription('Current color: Blue');
  await chooseTool('Highlighter');
  const highlight = await beginLine(0.32, '#245fca');
  await expect(highlight).toHaveAttribute('opacity', '0.35');
  // Change the preference mid-gesture. This mark must keep its initial blue.
  await color.press('Enter');
  await palette.getByRole('button', { name: 'Green' }).press('Enter');
  await expect(highlight.locator('polyline')).toHaveAttribute('stroke', '#245fca');
  await endLine(0.32);
  await expectInk('highlight', 0, '#245fca');
  await expect(marks('highlight')).toHaveAttribute('opacity', '0.35');

  await chooseTool('Text');
  const text = editor.getByRole('textbox', { name: 'Annotation text' });
  await tapPage(page, point(0.24, 0.45), hasTouch);
  await text.fill('Green draft');
  await activate(color, hasTouch);
  await hex.fill('not hex');
  await hex.press('Enter');
  await expect(palette).toBeVisible();
  await expect(color).toHaveAccessibleDescription('Current color: Green');
  await hex.fill('#9C24DE');
  await hex.press('Enter');
  await expect(palette).toHaveCount(0);
  await expect(color).toHaveAccessibleDescription('Current color: #9c24de');
  await expect(text).toHaveValue('Green draft');
  await activate(editor.getByRole('button', { name: 'Done' }), hasTouch);
  await expectInk('text', 0, '#198754');

  await tapPage(page, point(0.24, 0.59), hasTouch);
  await text.fill('Custom text');
  await text.press('Enter');
  await expect(first.getByText('Custom text')).toHaveAttribute('fill', '#9c24de');
  await chooseTool('Pen');
  await beginLine(0.68, '#9c24de');
  await endLine(0.68);
  await expect(marks('stroke')).toHaveCount(2);
  const saved = await storedMarks(page);
  expect(saved).toHaveLength(5);
  expect(saved).toContainEqual(before[0]);

  await page.reload();
  await openStage(page);
  await activate(toggle, hasTouch);
  await expect(color).toHaveAccessibleDescription('Current color: #9c24de');
  await expect(marks('stroke')).toHaveCount(2);
  expect(await storedMarks(page)).toEqual(saved);
});

test('Eraser targets nearby ink on release; Undo restores a stamp across explicit turns', async ({
  page,
  hasTouch,
}) => {
  const chartId = await prepare(page, 'paged');
  await page.evaluate(
    async ({ dbModule, chartId }) => {
      const { db, putAnnotation } = (await import(dbModule)) as DbModule;
      const stamp = {
        id: '0-old-stamp',
        chartId,
        pageIndex: 0,
        kind: 'stamp',
        payloadVersion: 1,
        data: { x: 0.37, y: 0.58, stamp: 'DS', color: '#111' },
        updatedAt: 1,
        layout: { key: 'Bb' },
      };
      await putAnnotation(stamp);
      await putAnnotation({
        ...stamp,
        id: 'other-page',
        pageIndex: 1,
        data: { ...stamp.data, stamp: 'CODA' },
      });
      await db.annotations.add({ ...stamp, id: 'opaque-stamp', payloadVersion: 9 });
    },
    { dbModule, chartId },
  );
  const baseline = await storedMarks(page);
  await openStage(page);
  const toggle = page.getByTestId('annotation-mode-toggle');
  await activate(toggle, hasTouch);
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const eraser = page.getByRole('button', { name: 'Eraser', exact: true });
  await expect(undo).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);

  const first = layer(page, chartId, 0);
  const stamp = first.locator('[data-annotation-id="0-old-stamp"]');
  await expect(stamp).toHaveText('D.S.');
  const stampPoint = async () => {
    const box = await boxOf(stamp.locator('text'));
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const stampBox = await boxOf(stamp.locator('text'));
  const middle = await stampPoint();
  // The stroke is within the Eraser margin too, but farther from the near-miss tap.
  const start = { x: middle.x - 16, y: stampBox.y - 41 };
  const end = { ...start, x: start.x + 32 };
  await contact(page, 'down', 71, start);
  await contact(page, 'move', 71, end);
  await contact(page, 'up', 71, end);
  await expect.poll(async () => (await storedMarks(page)).length).toBe(4);
  await expect(undo).toBeEnabled();

  // Undo cancels an active draft but leaves the earlier successful create on history.
  await contact(page, 'down', 71, { ...start, y: start.y - 24 });
  await contact(page, 'move', 71, { ...end, y: end.y - 24 });
  const draft = page.getByTestId('stage-annotation-draft');
  await expect(draft).toHaveCount(1);
  await undo.press('Enter');
  await expect(draft).toHaveCount(0);
  await contact(page, 'up', 71, end);
  expect(await storedMarks(page)).toHaveLength(4);

  const beforeErase = await storedMarks(page);
  // The ID order puts the competing stroke above the stamp in SVG paint order.
  await expect(first.locator('[data-annotation-id]').last()).toHaveAttribute(
    'data-annotation-kind',
    'stroke',
  );
  await activate(eraser, hasTouch);
  await expect(eraser).toHaveAttribute('aria-pressed', 'true');
  const secondFinger = { x: middle.x + 40, y: middle.y + 30 };
  for (const firstLift of [71, 72]) {
    await contact(page, 'down', 71, middle);
    await expect(stamp).toHaveCount(1);
    await contact(page, 'down', 72, secondFinger);
    await contact(page, 'up', firstLift, firstLift === 71 ? middle : secondFinger);
    await contact(page, 'up', firstLift === 71 ? 72 : 71, middle);
    await expect(stamp).toHaveCount(1);
  }
  expect(await storedMarks(page)).toEqual(beforeErase);

  await toggle.focus();
  await contact(page, 'down', 71, middle);
  await page.keyboard.press('ArrowRight');
  await expect(layer(page, chartId, 1).getByText('𝄌 CODA')).toBeVisible();
  await contact(page, 'up', 71, middle);
  expect(await storedMarks(page)).toEqual(beforeErase);
  await expect(toggle).toHaveText('Done');
  await expect(undo).toBeEnabled();
  await page.keyboard.press('ArrowLeft');
  const bounds = await boxOf(stamp.locator('text'));
  const nearMiss = { x: bounds.x + bounds.width / 2, y: bounds.y - 18 };
  await contact(page, 'down', 71, nearMiss);
  expect(await storedMarks(page)).toEqual(beforeErase);
  await contact(page, 'up', 71, nearMiss);
  await expect(stamp).toHaveCount(0);
  await expect(undo).toBeEnabled();
  const afterErase = beforeErase.filter((row) => row.id !== '0-old-stamp');
  expect(await storedMarks(page)).toEqual(afterErase);

  // The remaining coincident opaque record is not rendered or erasable.
  await tapPage(page, { x: nearMiss.x, y: bounds.y + bounds.height / 2 }, hasTouch);
  await expect(page.getByRole('form', { name: 'Text annotation editor' })).toHaveCount(0);
  expect(await storedMarks(page)).toEqual(afterErase);
  await page.keyboard.press('ArrowRight');
  await activate(undo, hasTouch);
  await expect.poll(() => storedMarks(page)).toEqual(beforeErase);
  await expect(undo).toBeEnabled();
  await activate(undo, hasTouch);
  await expect.poll(() => storedMarks(page)).toEqual(baseline);
  await expect(undo).toBeDisabled();

  await toggle.focus();
  await page.keyboard.press('ArrowLeft');
  await tapPage(page, await stampPoint(), hasTouch);
  await expect(stamp).toHaveCount(0);
  await expect(undo).toBeEnabled();
  await activate(toggle, hasTouch);
  await expect(undo).toHaveCount(0);
  await activate(toggle, hasTouch);
  await expect(undo).toBeDisabled();
  expect(await storedMarks(page)).toEqual(baseline.filter((row) => row.id !== '0-old-stamp'));
});

test('Eraser fast continuous sweep previews immediately and groups Undo', async ({
  page,
  hasTouch,
}) => {
  test.setTimeout(60_000);
  const chartId = await prepare(page, 'paged');
  await seedAnnotations(page, chartId, [
    {
      id: 'sweep-a',
      kind: 'stroke',
      data: {
        points: [
          { x: 0.28, y: 0.3 },
          { x: 0.28, y: 0.7 },
        ],
        color: '#111111',
        width: 0.004,
      },
    },
    {
      id: 'sweep-b',
      kind: 'stroke',
      data: {
        points: [
          { x: 0.5, y: 0.3 },
          { x: 0.5, y: 0.7 },
        ],
        color: '#111111',
        width: 0.004,
      },
    },
    {
      id: 'sweep-c',
      kind: 'stroke',
      data: {
        points: [
          { x: 0.72, y: 0.3 },
          { x: 0.72, y: 0.7 },
        ],
        color: '#111111',
        width: 0.004,
      },
    },
    {
      id: 'keep-me',
      kind: 'stroke',
      data: {
        points: [
          { x: 0.3, y: 0.82 },
          { x: 0.7, y: 0.82 },
        ],
        color: '#111111',
        width: 0.004,
      },
    },
  ]);
  const before = await orderedMarks(page);
  await openStage(page);
  const toggle = page.getByTestId('annotation-mode-toggle');
  await activate(toggle, hasTouch);
  const tools = page.getByRole('group', { name: 'Annotation tools' });
  const eraser = tools.getByRole('button', { name: 'Eraser', exact: true });
  await activate(eraser, hasTouch);
  await expect(eraser).toHaveAttribute('aria-pressed', 'true');
  const undo = page
    .getByRole('group', { name: 'Annotation edits' })
    .getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeDisabled();
  const first = layer(page, chartId, 0);
  await expect(first.locator('[data-annotation-id]')).toHaveCount(4);

  // One large move between sparse samples must hit every mark crossed by the sweep.
  const start = await surfacePoint(first, 0.18, 0.5);
  const end = await surfacePoint(first, 0.82, 0.5);
  await contact(page, 'down', 71, start);
  await contact(page, 'move', 71, end);
  for (const id of ['sweep-a', 'sweep-b', 'sweep-c']) {
    await expect(first.locator(`[data-annotation-id="${id}"]`)).toHaveCount(0);
  }
  await expect(first.locator('[data-annotation-id="keep-me"]')).toHaveCount(1);
  await contact(page, 'up', 71, end);
  await expect
    .poll(async () => (await storedMarks(page)).map((mark) => mark.id))
    .toEqual(['keep-me']);
  await expect(undo).toBeEnabled();

  // One Undo restores the whole sweep, and a second Undo has nothing left to revert.
  await activate(undo, hasTouch);
  await expect.poll(() => orderedMarks(page)).toEqual(before);
  await expect(first.locator('[data-annotation-id]')).toHaveCount(4);
  await expect(undo).toBeDisabled();
  expect(await orderedMarks(page)).toEqual(before);
});

test('Eraser sweep handles overlapping ink under auto-crop and zoom', async ({
  page,
  hasTouch,
}) => {
  test.setTimeout(60_000);
  const chartId = await prepare(page, 'paged');
  await seedAnnotations(page, chartId, [
    {
      id: 'overlap-v',
      kind: 'stroke',
      data: {
        points: [
          { x: 0.45, y: 0.3 },
          { x: 0.45, y: 0.7 },
        ],
        color: '#111111',
        width: 0.004,
      },
    },
    {
      id: 'overlap-h',
      kind: 'stroke',
      data: {
        points: [
          { x: 0.3, y: 0.5 },
          { x: 0.6, y: 0.5 },
        ],
        color: '#222222',
        width: 0.004,
      },
    },
    {
      id: 'crop-keep',
      kind: 'stroke',
      data: {
        points: [
          { x: 0.25, y: 0.78 },
          { x: 0.75, y: 0.78 },
        ],
        color: '#111111',
        width: 0.004,
      },
    },
  ]);
  const before = await orderedMarks(page);
  await openStage(page);
  const toggle = page.getByTestId('annotation-mode-toggle');
  await activate(toggle, hasTouch);
  const stage = page.getByTestId('stage-reader-container');
  const tools = page.getByRole('group', { name: 'Annotation tools' });
  const eraser = tools.getByRole('button', { name: 'Eraser', exact: true });
  await activate(eraser, hasTouch);
  const undo = page
    .getByRole('group', { name: 'Annotation edits' })
    .getByRole('button', { name: 'Undo', exact: true });
  const first = layer(page, chartId, 0);
  const [, , cropWidth, cropHeight] = ((await first.getAttribute('data-crop')) ?? '')
    .split(' ')
    .map(Number);
  expect(cropWidth * cropHeight).toBeLessThan(0.95);
  await expect(first.locator('[data-annotation-id]')).toHaveCount(3);

  const sweepOverlap = async () => {
    const from = await surfacePoint(first, 0.37, 0.5);
    const to = await surfacePoint(first, 0.53, 0.5);
    await contact(page, 'down', 71, from);
    await contact(page, 'move', 71, to);
    await expect(first.locator('[data-annotation-id="overlap-v"]')).toHaveCount(0);
    await expect(first.locator('[data-annotation-id="overlap-h"]')).toHaveCount(0);
    await expect(first.locator('[data-annotation-id="crop-keep"]')).toHaveCount(1);
    await contact(page, 'up', 71, to);
    await expect
      .poll(async () => (await storedMarks(page)).map((mark) => mark.id))
      .toEqual(['crop-keep']);
    await activate(undo, hasTouch);
    await expect.poll(() => orderedMarks(page)).toEqual(before);
    await expect(first.locator('[data-annotation-id]')).toHaveCount(3);
    await expect(undo).toBeDisabled();
  };

  await sweepOverlap();
  const unzoomed = await boxOf(first);
  await stage.evaluate((el) =>
    el.dispatchEvent(
      new WheelEvent('wheel', {
        ctrlKey: true,
        deltaY: -110,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await expectZoom(first, unzoomed);
  await expectLayerAligned(first);
  await sweepOverlap();
});

test('Selected text supports explicit edit, move, Cancel/blur, and Undo across reload', async ({
  page,
  hasTouch,
}) => {
  test.setTimeout(75_000);
  const chartId = await prepare(page, 'paged');
  await openStage(page);
  const toggle = page.getByTestId('annotation-mode-toggle');
  await activate(toggle, hasTouch);
  const tools = page.getByRole('group', { name: 'Annotation tools' });
  const undo = page
    .getByRole('group', { name: 'Annotation edits' })
    .getByRole('button', { name: 'Undo', exact: true });
  const first = layer(page, chartId, 0);
  const textMarkPoint = async (id: string) => {
    const box = await boxOf(first.locator(`[data-annotation-id="${id}"] text`));
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  const color = tools.getByRole('button', { name: 'Color', exact: true });
  const palette = page.getByRole('group', { name: 'Annotation color palette' });
  await activate(color, hasTouch);
  await activate(palette.getByRole('button', { name: 'Blue' }), hasTouch);
  await expect(color).toHaveAccessibleDescription('Current color: Blue');
  await activate(tools.getByRole('button', { name: 'Text', exact: true }), hasTouch);
  await tapPage(page, await surfacePoint(first, 0.3, 0.34), hasTouch);

  const editor = page.getByRole('form', { name: 'Text annotation editor' });
  const input = editor.getByRole('textbox', { name: 'Annotation text' });
  const done = editor.getByRole('button', { name: 'Done', exact: true });
  const cancel = editor.getByRole('button', { name: 'Cancel', exact: true });
  await expect(input).toBeFocused();
  await input.fill('Draft wording');
  await activate(done, hasTouch);
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await storedMarks(page)).length).toBe(1);
  const [created] = await storedMarks(page);
  expect(created).toMatchObject({ chartId, pageIndex: 0, kind: 'text', payloadVersion: 1 });
  expect(created.data).toMatchObject({ text: 'Draft wording', color: '#245fca' });
  const markId = String(created.id);
  const textMark = first.locator(`[data-annotation-id="${markId}"]`);
  await expect(textMark.locator('text')).toHaveText('Draft wording');
  await expect(textMark.locator('text')).toHaveAttribute('fill', '#245fca');

  // Editing an existing blue mark must keep its stored color when the tool color changes.
  await activate(color, hasTouch);
  await activate(palette.getByRole('button', { name: 'Green' }), hasTouch);
  await expect(color).toHaveAccessibleDescription('Current color: Green');
  // Existing text is selected and moved with the Text tool, not the drawing tools.
  await activate(tools.getByRole('button', { name: 'Text', exact: true }), hasTouch);

  const editButton = page.getByRole('button', { name: 'Edit', exact: true });
  const selectText = async () => {
    await expect(editButton)
      .toBeVisible({ timeout: 500 })
      .catch(() => undefined);
    const ready =
      (await editButton.isVisible().catch(() => false)) &&
      (await editButton.isEnabled().catch(() => false));
    if (!ready) await tapPage(page, await textMarkPoint(markId), hasTouch);
    await expect(editButton).toBeVisible();
    await expect(editButton).toBeEnabled();
  };

  await selectText();
  await expect(editor).toHaveCount(0);
  expect(await orderedMarks(page)).toEqual([created]);

  await activate(editButton, hasTouch);
  await expect(editor).toBeVisible();
  await expect(input).toHaveValue('Draft wording');
  await input.fill('Cancelled wording');
  await editor.getByRole('combobox', { name: 'Text size' }).selectOption({ label: 'Small' });
  await activate(cancel, hasTouch);
  await expect(editor).toHaveCount(0);
  await expect(textMark.locator('text')).toHaveText('Draft wording');
  await expect.poll(() => orderedMarks(page)).toEqual([created]);

  await selectText();
  await activate(editButton, hasTouch);
  await expect(input).toHaveValue('Draft wording');
  await input.fill('Blurred wording');
  await input.evaluate((element) => (element as HTMLInputElement).blur());
  await expect(editor).toHaveCount(0);
  await expect(textMark.locator('text')).toHaveText('Draft wording');
  await expect.poll(() => orderedMarks(page)).toEqual([created]);

  await selectText();
  await activate(editButton, hasTouch);
  await expect(input).toHaveValue('Draft wording');
  await input.fill('Edited wording');
  // Done itself can blur the input; explicit confirmation must still win.
  await activate(done, hasTouch);
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await storedMarks(page))[0]?.data.text).toBe('Edited wording');
  const afterEdit = await storedMarks(page);
  expect(afterEdit).toHaveLength(1);
  expect(afterEdit[0]).toMatchObject({
    id: markId,
    chartId,
    pageIndex: 0,
    kind: 'text',
    payloadVersion: 1,
  });
  expect(afterEdit[0].data).toEqual({ ...created.data, text: 'Edited wording' });
  await expect(textMark.locator('text')).toHaveText('Edited wording');
  await expect(textMark.locator('text')).toHaveAttribute('fill', '#245fca');
  await expect(color).toHaveAccessibleDescription('Current color: Green');

  await expect(undo).toBeEnabled();
  await activate(undo, hasTouch);
  await expect.poll(async () => (await storedMarks(page))[0]?.data.text).toBe('Draft wording');
  const afterUndoEdit = await storedMarks(page);
  expect(afterUndoEdit).toHaveLength(1);
  expect(afterUndoEdit[0]).toMatchObject({
    id: markId,
    chartId,
    pageIndex: 0,
    kind: 'text',
    payloadVersion: 1,
  });
  expect(afterUndoEdit[0].data).toEqual(created.data);
  await expect(textMark.locator('text')).toHaveText('Draft wording');

  // A size-only edit previews on the score, persists, and has its own Undo.
  const normalFont = Number(await textMark.locator('text').getAttribute('font-size'));
  await selectText();
  await activate(editButton, hasTouch);
  await editor.getByRole('combobox', { name: 'Text size' }).selectOption({ label: 'Large' });
  const preview = first.locator('[data-annotation-text-preview] text');
  await expect(preview).toHaveText('Draft wording');
  const previewFont = Number(await preview.getAttribute('font-size'));
  expect(previewFont).toBeGreaterThan(normalFont);
  expect(await orderedMarks(page)).toEqual(afterUndoEdit);
  await activate(done, hasTouch);
  await expect.poll(async () => (await storedMarks(page))[0]?.data.fontSize).toBe(0.04);
  await expect(textMark.locator('text')).toHaveAttribute('font-size', String(previewFont));
  await activate(undo, hasTouch);
  await expect.poll(async () => (await storedMarks(page))[0]?.data).toEqual(created.data);

  const beforeMove = (await storedMarks(page))[0];
  await selectText();
  const layerBox = await boxOf(first);
  const [, , cropWidth, cropHeight] = ((await first.getAttribute('data-crop')) ?? '')
    .split(' ')
    .map(Number);
  const moveDelta = { x: 42, y: 26 };
  const moveStart = await textMarkPoint(markId);
  const moveEnd = { x: moveStart.x + moveDelta.x, y: moveStart.y + moveDelta.y };
  await contact(page, 'down', 71, moveStart);
  await contact(page, 'move', 71, {
    x: moveStart.x + moveDelta.x / 2,
    y: moveStart.y + moveDelta.y / 2,
  });
  await contact(page, 'move', 71, moveEnd);
  await contact(page, 'up', 71, moveEnd);
  const expectedMove = {
    x: Number(beforeMove.data.x) + moveDelta.x * (cropWidth / layerBox.width),
    y: Number(beforeMove.data.y) + moveDelta.y * (cropHeight / layerBox.height),
  };
  await expect
    .poll(async () => {
      const [mark] = await storedMarks(page);
      return mark ? Math.abs(Number(mark.data.x) - Number(beforeMove.data.x)) : 0;
    })
    .toBeGreaterThan(0.02);
  const afterMove = await storedMarks(page);
  expect(afterMove).toHaveLength(1);
  expect(afterMove[0]).toMatchObject({
    id: markId,
    chartId,
    pageIndex: 0,
    kind: 'text',
    payloadVersion: 1,
  });
  expect(afterMove[0].data).toMatchObject({ text: 'Draft wording', color: '#245fca' });
  expect(Number(afterMove[0].data.x)).toBeCloseTo(expectedMove.x, 2);
  expect(Number(afterMove[0].data.y)).toBeCloseTo(expectedMove.y, 2);

  await activate(undo, hasTouch);
  await expect
    .poll(async () => {
      const [mark] = await storedMarks(page);
      return mark ? mark.data : null;
    })
    .toEqual(beforeMove.data);
  expect(await storedMarks(page)).toHaveLength(1);

  await selectText();
  await activate(editButton, hasTouch);
  await expect(input).toHaveValue('Draft wording');
  await input.fill('Final wording');
  await editor.getByRole('combobox', { name: 'Text size' }).selectOption({ label: 'Large' });
  await activate(done, hasTouch);
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await storedMarks(page))[0]?.data.text).toBe('Final wording');
  await selectText();
  const finalStart = await textMarkPoint(markId);
  const finalEnd = { x: finalStart.x + moveDelta.x, y: finalStart.y + moveDelta.y };
  await contact(page, 'down', 71, finalStart);
  await contact(page, 'move', 71, finalEnd);
  await contact(page, 'up', 71, finalEnd);
  await expect
    .poll(async () => {
      const [mark] = await storedMarks(page);
      return mark ? Math.abs(Number(mark.data.x) - Number(beforeMove.data.x)) : 0;
    })
    .toBeGreaterThan(0.02);
  const finalMark = (await storedMarks(page))[0];
  expect(finalMark).toMatchObject({
    id: markId,
    chartId,
    pageIndex: 0,
    kind: 'text',
    payloadVersion: 1,
  });
  expect(finalMark.data).toMatchObject({ text: 'Final wording', color: '#245fca' });
  expect(Number(finalMark.data.x)).toBeCloseTo(expectedMove.x, 2);
  expect(Number(finalMark.data.y)).toBeCloseTo(expectedMove.y, 2);

  await page.reload();
  await openStage(page);
  const saved = await storedMarks(page);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({
    id: markId,
    chartId,
    pageIndex: 0,
    kind: 'text',
    payloadVersion: 1,
  });
  expect(saved[0].data).toEqual(finalMark.data);
  await expect(textMark.locator('text')).toHaveText('Final wording');
  await expect(textMark.locator('text')).toHaveAttribute('fill', '#245fca');
  const rendered = await textMark.locator('text').evaluate((element) => {
    const text = element as SVGTextElement;
    const svg = text.ownerSVGElement;
    if (!svg) throw new Error('Expected annotation SVG');
    const [, , cw, ch] = (svg.dataset.crop ?? '').split(' ').map(Number);
    const viewBox = svg.viewBox.baseVal;
    return {
      x: text.x.baseVal.getItem(0).value / (viewBox.width / cw),
      y: text.y.baseVal.getItem(0).value / (viewBox.height / ch),
    };
  });
  expect(rendered.x).toBeCloseTo(Number(finalMark.data.x), 4);
  expect(rendered.y).toBeCloseTo(Number(finalMark.data.y), 4);
});
