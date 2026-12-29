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
    await expect(paintedMark).toHaveAttribute('data-annotation-selected');
    await page.keyboard.press('Escape');
    await expect(paintedMark).not.toHaveAttribute('data-annotation-selected');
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
    await expect(tools.getByRole('button', { name: 'Stroke' })).toHaveAttribute(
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

    await choose('Stroke');
    await drag(at(0.25, 0.38), at(0.45, 0.38), true);
    await expect(first.locator('[data-annotation-kind="stroke"]')).toHaveCount(1);

    await choose('D.S.');
    await drag(at(0.25, 0.5), at(0.45, 0.5), false);
    await choose('Coda');
    await drag(at(0.25, 0.5), at(0.45, 0.5), false);
    expect(await storedMarks(page)).toHaveLength(2);
    await tapPage(page, at(0.32, 0.55), hasTouch);
    await choose('D.S.');
    await tapPage(page, at(0.35, 0.65), hasTouch);
    await expect(first.locator('[data-annotation-kind="stamp"]')).toHaveCount(2);
    // Selection wins over the current stamp tool; a tap doesn't duplicate a mark.
    const stamp = first.getByText('D.S.', { exact: true });
    const stampBox = await boxOf(stamp);
    await tapPage(
      page,
      { x: stampBox.x + stampBox.width / 2, y: stampBox.y + stampBox.height / 2 },
      hasTouch,
    );
    await expect(stamp.locator('..')).toHaveAttribute('data-annotation-selected');
    expect(await storedMarks(page)).toHaveLength(4);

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
    expect(await storedMarks(page)).toHaveLength(4);
    await activate(editor.getByRole('button', { name: 'Done' }), hasTouch);
    await expect(editor).toHaveCount(0);
    await expect(first.getByText('Play twice')).toBeVisible();

    const records = await storedMarks(page);
    expect(records).toHaveLength(5);
    for (const mark of records)
      expect(mark).toMatchObject({ chartId, pageIndex: 0, payloadVersion: 1 });
    expect(
      records
        .filter((mark) => mark.kind === 'stamp')
        .map((mark) => mark.data.stamp)
        .sort(),
    ).toEqual(['CODA', 'DS']);
    await page.reload();
    await openStage(page);
    await expect(first.locator('[data-annotation-id]')).toHaveCount(5);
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
  const toggle = page.getByTestId('annotation-mode-toggle');
  await activate(toggle, hasTouch);
  const tools = page.getByRole('group', { name: 'Annotation tools' });
  const edits = page.getByRole('group', { name: 'Annotation edits' });
  const undo = edits.getByRole('button', { name: 'Undo' });
  const text = tools.getByRole('button', { name: 'Text', exact: true });
  const editor = page.getByRole('form', { name: 'Text annotation editor' });
  const input = editor.getByRole('textbox', { name: 'Annotation text' });
  const done = editor.getByRole('button', { name: 'Done' });
  const first = layer(page, chartId, 0);
  const second = layer(page, chartId, 1);
  const { x, y, width, height } = await boxOf(first);
  const point = (u: number, v: number) => ({ x: x + u * width, y: y + v * height });
  const dockButtons = tools.getByRole('button').or(edits.getByRole('button'));
  await expect(dockButtons).toHaveCount(7);
  for (const button of await dockButtons.all()) {
    const bounds = await boxOf(button);
    expect(bounds.width).toBeGreaterThanOrEqual(52);
    expect(bounds.height).toBeGreaterThanOrEqual(52);
    expect(bounds.y).toBeGreaterThanOrEqual(y + height - 1);
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await activate(text, hasTouch);
  const startText = async (anchor: Point, value: string) => {
    await tapPage(page, anchor, hasTouch);
    await expect(input).toBeFocused();
    await input.fill(value);
  };

  await startText(point(0.87, 0.9), 'Tab confirmation');
  for (const control of [input, done]) {
    const bounds = await boxOf(control);
    expect(bounds.width).toBeGreaterThanOrEqual(52);
    expect(bounds.height).toBeGreaterThanOrEqual(52);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual((await boxOf(tools)).y);
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  await page.keyboard.press('Tab');
  await expect(done).toBeFocused();
  await page.keyboard.press('Space');
  await expect(first.getByText('Tab confirmation')).toBeVisible();
  await startText(point(0.2, 0.25), 'Enter confirmation');
  await page.keyboard.press('Enter');
  await expect(first.getByText('Enter confirmation')).toBeVisible();
  const confirmed = await storedMarks(page);
  expect(confirmed).toHaveLength(2);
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
  await expect(done).toBeFocused();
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

test('Delete and Undo are scoped to one annotation session across explicit page turns', async ({
  page,
  hasTouch,
}) => {
  const chartId = await prepare(page, 'paged');
  await page.evaluate(
    async ({ dbModule, chartId }) => {
      const { db, putAnnotation } = (await import(dbModule)) as DbModule;
      const text = {
        id: 'selected-text',
        chartId,
        pageIndex: 0,
        kind: 'text',
        payloadVersion: 1,
        data: { x: 0.37, y: 0.58, text: 'Play twice', color: '#111', fontSize: 0.03 },
        updatedAt: 1,
        layout: { key: 'Bb' },
      };
      await putAnnotation(text);
      await putAnnotation({ ...text, id: 'other-page', pageIndex: 1 });
      await db.annotations.add({ ...text, id: 'opaque-text', payloadVersion: 9 });
    },
    { dbModule, chartId },
  );
  const baseline = await storedMarks(page);
  await openStage(page);
  const toggle = page.getByTestId('annotation-mode-toggle');
  await toggle.click();
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const remove = page.getByRole('button', { name: 'Delete', exact: true });
  for (const button of [undo, remove]) {
    const { width, height } = await boxOf(button);
    expect(width).toBeGreaterThanOrEqual(52);
    expect(height).toBeGreaterThanOrEqual(52);
    await expect(button).toBeDisabled();
  }

  const first = layer(page, chartId, 0);
  const text = first.locator('[data-annotation-id="selected-text"]');
  const selectText = async () => {
    const rect = await boxOf(text.locator('text'));
    const p = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    if (hasTouch) await page.touchscreen.tap(p.x, p.y);
    else await page.mouse.click(p.x, p.y);
    await expect(text).toHaveAttribute('data-annotation-selected');
    await expect(remove).toBeEnabled();
    return p;
  };

  const rect = await boxOf(first);
  const start = { x: rect.x + rect.width * 0.4, y: rect.y + rect.height * 0.45 };
  const end = { ...start, x: start.x + 30 };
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

  await selectText();
  await page.keyboard.press('ArrowRight');
  await expect(remove).toBeDisabled();
  await expect(toggle).toHaveText('Done');
  await expect(undo).toBeEnabled();
  await page.keyboard.press('ArrowLeft');
  const textPoint = await selectText();
  if (hasTouch) await remove.tap();
  else await remove.click();
  await expect(text).toHaveCount(0);
  const afterDelete = await storedMarks(page);
  expect(afterDelete).toHaveLength(3);
  const untouched = baseline.filter((row) => row.id !== 'selected-text');
  expect(afterDelete).toEqual(expect.arrayContaining(untouched));

  // A tap on the now-opaque-only spot does not select anything.
  await contact(page, 'down', 71, textPoint);
  await contact(page, 'up', 71, textPoint);
  await expect(remove).toBeDisabled();
  await page.keyboard.press('ArrowRight');
  await undo.click();
  await expect
    .poll(async () => (await storedMarks(page)).find((row) => row.id === 'selected-text'))
    .toEqual(baseline.find((row) => row.id === 'selected-text'));
  await undo.click();
  await expect.poll(() => storedMarks(page)).toEqual(baseline);
  await expect(undo).toBeDisabled();

  await page.keyboard.press('ArrowLeft');
  await selectText();
  await remove.click();
  await expect(text).toHaveCount(0);
  await expect(undo).toBeEnabled();
  await toggle.click();
  await expect(undo).toHaveCount(0);
  await toggle.click();
  await expect(undo).toBeDisabled();
  expect(await storedMarks(page)).toEqual(untouched);
});
