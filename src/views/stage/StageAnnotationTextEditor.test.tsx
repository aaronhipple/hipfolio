import { render } from 'preact';
import { useRef } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db, putChart, putSong } from '../../storage/db';
import styles from '../StageReaderView.module.css';
import {
  getDrawingSurface,
  pageMarkKey,
  StageAnnotationLayer,
  type SupportedMark,
  sweptAnnotationIds,
  type TextMark,
  textFitsSurface,
} from './StageAnnotationLayer';
import { StageAnnotationTextEditor } from './StageAnnotationTextEditor';
import { useStageAnnotationGestures, useStageMarks } from './useStageAnnotations';

const mark: TextMark = {
  id: 'label',
  chartId: 'chart',
  pageIndex: 0,
  updatedAt: 1,
  payloadVersion: 1,
  kind: 'text',
  data: { x: 0.32, y: 0.54, fontSize: 0.043, color: '#198754', text: 'Old text' },
};
const geometry = { width: 800, height: 1200, crop: { x: 0.1, y: 0.2, width: 0.8, height: 0.7 } };
const key = pageMarkKey(mark.chartId, mark.pageIndex);
const container = document.createElement('div');

afterEach(() => {
  act(() => render(null, container));
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WYSIWYG Stage text', () => {
  it('renders the preview through the exact saved-label renderer in a cropped SVG', () => {
    const data = { ...mark.data, x: 0.51, text: 'New text' };
    const layer = (saved: TextMark, preview = false) => (
      <StageAnnotationLayer
        overlay={{
          marks: new Map([[key, [saved]]]),
          draft: null,
          drawingChartId: mark.chartId,
          textPreview: preview ? { pageKey: key, replaces: mark.id, data } : null,
        }}
        chartId={mark.chartId}
        pageIndex={mark.pageIndex}
        geometry={geometry}
      />
    );
    act(() => render(layer(mark, true), container));
    const svg = container.querySelector('svg');
    expect(svg?.getAttribute('viewBox')).toBe('80 240 640 840');
    expect(svg?.querySelectorAll('text')).toHaveLength(1);
    const preview = svg?.querySelector('[data-testid="stage-annotation-text-preview"] text');
    expect(preview?.textContent).toBe('New text');
    expect(preview?.getAttribute('x')).toBe('408');
    expect(preview?.getAttribute('fill')).toBe(mark.data.color);
    const previewMarkup = preview?.outerHTML;

    act(() => render(layer({ ...mark, data }), container));
    expect(svg?.querySelector('[data-annotation-id="label"] text')?.outerHTML).toBe(previewMarkup);
  });

  it('keeps the label and editor above the keyboard, docking the actions when the landscape pane is too short', async () => {
    const screen = Object.assign(new EventTarget(), {
      width: 400,
      height: 600,
      offsetLeft: 0,
      offsetTop: 0,
    });
    vi.stubGlobal('visualViewport', screen);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.hasAttribute('data-editor-compact') ? 52 : 64;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(320);
    document.body.append(container);
    const data = { ...mark.data, y: 0.85 };
    const paint = (
      <div className={styles.zoomPanWrapper}>
        <StageAnnotationLayer
          overlay={{
            marks: new Map(),
            draft: null,
            drawingChartId: mark.chartId,
            textPreview: { pageKey: key, data },
          }}
          chartId={mark.chartId}
          pageIndex={mark.pageIndex}
          geometry={{ width: 400, height: 600, crop: null }}
        />
      </div>
    );
    const viewport = (editor = null as ReturnType<typeof StageAnnotationTextEditor> | null) => (
      <div className={styles.stageAnnotationViewport}>
        {paint}
        {editor}
      </div>
    );
    act(() => render(viewport(), container));
    const bounds = container.firstElementChild;
    const wrapper = container.querySelector<HTMLElement>(`.${styles.zoomPanWrapper}`);
    const surface = getDrawingSurface(container.querySelector('svg'));
    const ink = surface?.svg.querySelector('text');
    if (!bounds || !wrapper || !surface || !ink) throw new Error('Expected annotation viewport');
    const shiftName = '--annotation-editor-shift';
    const shiftY = () =>
      Number.parseFloat(wrapper.style.getPropertyValue(shiftName).split(' ')[1]) || 0;
    const paneBounds = vi
      .spyOn(bounds, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 400, 600));
    vi.spyOn(surface.svg, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, shiftY(), 400, 600),
    );
    // The actual glyphs extend below the SVG baseline (y = 510).
    vi.spyOn(ink, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(128, 478 + shiftY(), 90, 36),
    );
    const draft = { surface, data };
    const confirm = vi.fn();
    const cancel = vi.fn();
    act(() =>
      render(
        viewport(<StageAnnotationTextEditor draft={draft} confirm={confirm} cancel={cancel} />),
        container,
      ),
    );
    expect(wrapper.style.getPropertyValue(shiftName)).toBe('');

    screen.height = 350;
    screen.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(wrapper.style.getPropertyValue(shiftName)).toBe('0px -164px'));
    const editor = container.querySelector('form');
    expect(ink.getBoundingClientRect().bottom).toBe(350);
    expect(Number.parseFloat(editor?.style.top ?? 'NaN') + 64).toBeLessThan(
      ink.getBoundingClientRect().top,
    );
    expect(draft.data.y).toBe(0.85);

    // The HUD starts the pane below the visual viewport's top; only 27px of
    // score is visible, but there is room for a 52px action row above it.
    paneBounds.mockReturnValue(new DOMRect(0, 104, 400, 200));
    screen.offsetTop = 40;
    screen.height = 91;
    screen.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(editor?.hasAttribute('data-editor-docked')).toBe(true));
    if (!editor) throw new Error('Expected a docked editor');
    const rowTop = 104 + Number.parseFloat(editor.style.top);
    expect(rowTop).toBeGreaterThanOrEqual(screen.offsetTop);
    expect(rowTop + editor.offsetHeight).toBeLessThanOrEqual(screen.offsetTop + screen.height);
    expect(editor.offsetHeight).toBe(52);
    expect(wrapper.style.getPropertyValue(shiftName)).toBe('');
    expect(document.activeElement).toBe(editor.querySelector('input'));
    editor.querySelector<HTMLButtonElement>('[type="submit"]')?.click();
    editor.querySelector<HTMLButtonElement>('[type="button"]')?.click();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(draft, draft.data.text, draft.data.fontSize);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(draft);

    paneBounds.mockReturnValue(new DOMRect(0, 0, 400, 600));
    screen.offsetTop = 0;
    screen.height = 350;
    screen.dispatchEvent(new Event('resize'));
    await vi.waitFor(() => expect(editor.hasAttribute('data-editor-docked')).toBe(false));
    act(() => render(viewport(), container));
    expect(wrapper.style.getPropertyValue(shiftName)).toBe('');
  });

  it('allows partial glyph visibility but rejects a move fully outside the crop', () => {
    document.body.append(container);
    act(() =>
      render(
        <StageAnnotationLayer
          overlay={{ marks: new Map([[key, [mark]]]), draft: null, drawingChartId: mark.chartId }}
          chartId={mark.chartId}
          pageIndex={mark.pageIndex}
          geometry={geometry}
        />,
        container,
      ),
    );
    const svg = container.querySelector('svg');
    const label = svg?.querySelector('text');
    if (!svg || !label) throw new Error('Expected a rendered label');
    Object.defineProperty(svg, 'viewBox', {
      value: { baseVal: { x: 80, y: 240, width: 640, height: 840 } },
    });
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 320, 420));
    vi.spyOn(label, 'getBoundingClientRect').mockReturnValue(new DOMRect(188, 285, 70, 22));
    expect(textFitsSurface(svg, mark.id, { x: 0.895, y: mark.data.y })).toBe(true);
    expect(textFitsSurface(svg, mark.id, { x: 0.905, y: mark.data.y })).toBe(false);
    expect(textFitsSurface(svg, mark.id, { x: mark.data.x, y: 0.19 })).toBe(false);
  });

  it('clips both the sparse eraser path and candidate ink around a floating control', () => {
    document.body.append(container);
    const ids = ['before', 'behind', 'above', 'after', 'clipped'];
    const strokes = [
      { id: 'hidden-stroke', x: 0.5 },
      { id: 'exposed-edge', x: 0.326 },
    ].map(
      ({ id, x }): SupportedMark => ({
        ...mark,
        id,
        kind: 'stroke',
        data: {
          color: '#000',
          width: 0.01,
          points: [
            { x, y: 0.33 },
            { x, y: 0.37 },
          ],
        },
      }),
    );
    act(() =>
      render(
        <div className={styles.stageAnnotationViewport}>
          <StageAnnotationLayer
            overlay={{
              marks: new Map([[key, [...ids.map((id) => ({ ...mark, id })), ...strokes]]]),
              draft: null,
              drawingChartId: mark.chartId,
            }}
            chartId={mark.chartId}
            pageIndex={mark.pageIndex}
            geometry={{ width: 200, height: 100, crop: null }}
          />
        </div>,
        container,
      ),
    );
    const svg = container.querySelector('svg');
    if (!svg?.parentElement) throw new Error('Expected Stage viewport');
    Object.defineProperty(svg, 'viewBox', {
      value: { baseVal: { x: 0, y: 0, width: 200, height: 100 } },
    });
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 100));
    vi.spyOn(svg.parentElement, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 180, 100),
    );
    const labels = [
      new DOMRect(30, 31, 10, 7),
      new DOMRect(95, 32, 10, 5),
      new DOMRect(95, 23, 10, 5),
      new DOMRect(148, 31, 10, 7),
      new DOMRect(184, 31, 10, 7),
    ];
    svg.querySelectorAll('[data-annotation-kind="text"]').forEach((label, index) => {
      vi.spyOn(label, 'getBoundingClientRect').mockReturnValue(labels[index]);
    });
    svg.querySelectorAll('polyline').forEach((line, index) => {
      const x = index === 0 ? 100 : 65.2;
      const points = [
        { x, y: 33 },
        { x, y: 37 },
      ];
      Object.defineProperty(line, 'points', {
        value: { numberOfItems: 2, getItem: (i: number) => points[i] },
      });
    });
    const cover = new DOMRect(65, 30, 70, 52);
    expect([
      ...sweptAnnotationIds(
        svg,
        [
          [
            { x: 10, y: 34 },
            { x: 195, y: 34 },
          ],
        ],
        8,
        new Set(),
        [cover],
      ),
    ]).toEqual(['before', 'after', 'exposed-edge']);
    // An offset sweep outside the control still must not use the eraser's
    // margin to hit text entirely behind it.
    expect([
      ...sweptAnnotationIds(
        svg,
        [
          [
            { x: 72, y: 27 },
            { x: 125, y: 27 },
          ],
        ],
        8,
        new Set(),
        [cover],
      ),
    ]).toEqual(['above']);
  });

  it('rebases Stage history through two text Undos and then undoes the creation', async () => {
    const chartId = crypto.randomUUID();
    const songId = crypto.randomUUID();
    await putSong({ id: songId, title: 'Test', normalizedTitle: 'test', updatedAt: 1 });
    await putChart({ id: chartId, songId, pageCount: 1, updatedAt: 1 });
    const onEditError = vi.fn();
    let controller: ReturnType<typeof useStageAnnotationGestures> | undefined;
    function controls() {
      if (!controller) throw new Error('Expected annotation controller');
      return controller;
    }
    function Stage() {
      const stageRef = useRef<HTMLElement>(null);
      const marks = useStageMarks([chartId]);
      controller = useStageAnnotationGestures({
        stageRef,
        chartId,
        tuneScope: 'test',
        pageScope: 'test',
        marks,
        blocked: false,
        startPinch: () => () => {},
        onEditError,
      });
      return (
        <main ref={stageRef}>
          <StageAnnotationLayer
            overlay={controller}
            chartId={chartId}
            pageIndex={0}
            geometry={{ width: 400, height: 600, crop: null }}
          />
        </main>
      );
    }
    document.body.append(container);
    act(() => render(<Stage />, container));
    act(() => controls().enter());
    act(() => controls().chooseTool('text'));
    const svg = container.querySelector('svg');
    if (!svg) throw new Error('Expected annotation surface');
    Object.defineProperty(svg, 'viewBox', {
      value: { baseVal: { x: 0, y: 0, width: 400, height: 600 } },
    });
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 600));
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(svg);
    function tap() {
      act(() => {
        for (const type of ['pointerdown', 'pointerup']) {
          svg?.dispatchEvent(
            new PointerEvent(type, {
              clientX: 135,
              clientY: 320,
              button: 0,
              pointerId: 1,
              pointerType: 'mouse',
              bubbles: true,
            }),
          );
        }
      });
    }
    function confirm(text: string) {
      const draft = controls().textDraft;
      if (!draft) throw new Error('Expected text draft');
      act(() => controls().confirmText(draft, text));
    }
    const drawn = () => svg.querySelector('[data-annotation-id]');
    tap();
    confirm('First');
    await vi.waitFor(() => expect(drawn()?.textContent).toBe('First'));
    vi.spyOn(drawn() as SVGGElement, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(135, 305, 62, 17),
    );
    tap();
    const firstRevision = () => controls().marks.get(pageMarkKey(chartId, 0))?.[0]?.updatedAt ?? 0;
    for (const text of ['Second', 'Third']) {
      await vi.waitFor(() => expect(controls().editSelectedText).toBeTypeOf('function'));
      act(() => controls().editSelectedText?.());
      confirm(text);
      await vi.waitFor(() => expect(drawn()?.textContent).toBe(text));
    }
    for (const text of ['Second', 'First']) {
      const revision = firstRevision();
      await vi.waitFor(() => expect(controls().canUndo).toBe(true));
      act(() => controls().undo());
      await vi.waitFor(() => expect(drawn()?.textContent).toBe(text));
      expect(firstRevision()).toBeGreaterThan(revision);
    }
    await vi.waitFor(() => expect(controls().canUndo).toBe(true));
    act(() => controls().undo());
    await vi.waitFor(() => expect(drawn()).toBeNull());
    expect(onEditError).not.toHaveBeenCalled();
    expect(await db.annotations.where('chartId').equals(chartId).count()).toBe(0);
  });

  it('prefills existing text, reports input without committing, and distinguishes Done, Cancel, and blur', () => {
    document.body.append(container);
    const layer = (
      <div className={styles.zoomPanWrapper}>
        <StageAnnotationLayer
          overlay={{ marks: new Map([[key, [mark]]]), draft: null, drawingChartId: mark.chartId }}
          chartId={mark.chartId}
          pageIndex={mark.pageIndex}
          geometry={geometry}
        />
      </div>
    );
    act(() => render(<div>{layer}</div>, container));
    const surface = getDrawingSurface(container.querySelector('svg'));
    if (!surface) throw new Error('Expected annotation surface');
    const draft = { surface, data: mark.data, original: mark };
    const confirm = vi.fn();
    const cancel = vi.fn();
    const preview = vi.fn();
    act(() =>
      render(
        <div>
          {layer}
          <StageAnnotationTextEditor {...{ draft, confirm, cancel, preview }} />
        </div>,
        container,
      ),
    );
    const form = container.querySelector('form');
    const input = form?.querySelector('input');
    const size = form?.querySelector('select');
    if (!form || !input || !size) throw new Error('Expected annotation editor');
    expect(size.selectedOptions[0]?.text).toBe('Original');
    expect(input.value).toBe('Old text');
    expect(document.activeElement).toBe(input);
    input.value = 'New text';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(preview).toHaveBeenCalledWith(draft, 'New text', mark.data.fontSize);
    size.focus();
    size.value = '0.04';
    size.dispatchEvent(new Event('change', { bubbles: true }));
    expect(preview).toHaveBeenLastCalledWith(draft, 'New text', 0.04);
    expect(confirm).not.toHaveBeenCalled();

    form.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    expect(cancel).not.toHaveBeenCalled();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(confirm).toHaveBeenCalledWith(draft, 'New text', 0.04);
    form.querySelector<HTMLButtonElement>('button[type="button"]')?.click();
    expect(cancel).toHaveBeenCalledExactlyOnceWith(draft);
    input.focus();
    input.blur();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
