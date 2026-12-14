import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chart, PdfFile, Setlist, Song } from '../model/types';
import {
  chartsSignal,
  pdfFilesSignal,
  readerState,
  setlistsSignal,
  songsSignal,
} from '../state/appState';
import { StageReaderView } from './StageReaderView';

vi.mock('../pdf/docCache', () => ({
  sharedDocCache: {
    getOrOpenBlob: vi.fn().mockResolvedValue({
      numPages: 10,
      getPageDimensions: vi.fn().mockResolvedValue({ width: 600, height: 800 }),
      renderPage: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
    }),
  },
  sharedPageCache: {
    get: vi.fn(),
    set: vi.fn(),
  },
}));

describe('StageReaderView - Smooth Touch Gestures & Zoom', () => {
  let container: HTMLDivElement;

  const mockSong: Song = {
    id: 'song-1',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const mockPdf: PdfFile = {
    id: 'pdf-1',
    filename: 'RealBook.pdf',
    aliases: [],
    byteSize: 1000,
    kind: 'fakebook',
    pageCount: 100,
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const mockChart: Chart = {
    id: 'chart-1',
    songId: 'song-1',
    pdfId: 'pdf-1',
    pageCount: 2,
    bookPage: 10,
    pdfStartPage: 10,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const mockSetlist: Setlist = {
    id: 'setlist-1',
    name: 'Gig 1',
    items: [
      { id: 'item-1', kind: 'chart', chartId: 'chart-1' },
      { id: 'item-2', kind: 'placeholder', title: 'By Ear Tune' },
    ],
    updatedAt: 1,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    songsSignal.value = [mockSong];
    pdfFilesSignal.value = [mockPdf];
    chartsSignal.value = [mockChart];
    setlistsSignal.value = [mockSetlist];
    readerState.value = {
      setlistId: 'setlist-1',
      itemIndex: 0,
      chartId: 'chart-1',
      audibleChartId: null,
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('renders zoomPanWrapper without transform style at 1x zoom and stageCanvasAreaPaged class', () => {
    render(<StageReaderView />, container);

    const canvasArea = container.querySelector('[class*="stageCanvasArea"]');
    expect(canvasArea).not.toBeNull();
    expect(canvasArea?.className).toContain('stageCanvasAreaPaged');

    const zoomWrapper = container.querySelector('[data-testid="zoom-pan-wrapper"]') as HTMLElement;
    expect(zoomWrapper).not.toBeNull();
    // At zoom = 1 and pan = { 0, 0 }, style transform is undefined (untouched 1x rendering)
    expect(zoomWrapper.style.transform).toBe('');

    // Reset button should NOT be visible at 1x
    const resetBtn = container.querySelector('[data-testid="reset-zoom-btn"]');
    expect(resetBtn).toBeNull();
  });

  it('adjusts zoom on Ctrl+Wheel and reveals the Reset Zoom pill', async () => {
    render(<StageReaderView />, container);

    const stageContainer = container.querySelector(
      '[data-testid="stage-reader-container"]',
    ) as HTMLElement;
    expect(stageContainer).not.toBeNull();

    // Dispatch Ctrl+Wheel event (zoom in: negative deltaY)
    const wheelEvent = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -100,
      clientX: 500,
      clientY: 400,
    });
    Object.defineProperty(wheelEvent, 'ctrlKey', { value: true });
    stageContainer.dispatchEvent(wheelEvent);

    // Reset Zoom pill should now be rendered
    await vi.waitFor(() => {
      const resetBtn = container.querySelector(
        '[data-testid="reset-zoom-btn"]',
      ) as HTMLButtonElement | null;
      expect(resetBtn).not.toBeNull();
      expect(resetBtn?.textContent).toContain('Reset');
    });

    const zoomWrapper = container.querySelector('[data-testid="zoom-pan-wrapper"]') as HTMLElement;
    expect(zoomWrapper.style.transform).toContain('scale(');
    expect(zoomWrapper.style.transform).toContain('translate3d(');

    // Clicking reset button immediately resets zoom to 1.0
    const resetBtn = container.querySelector(
      '[data-testid="reset-zoom-btn"]',
    ) as HTMLButtonElement | null;
    resetBtn?.click();

    await vi.waitFor(() => {
      const resetBtnAfter = container.querySelector('[data-testid="reset-zoom-btn"]');
      expect(resetBtnAfter).toBeNull();
      expect(zoomWrapper.style.transform).toBe('');
    });
  });

  it('toggles zoom between 1.0x and 1.8x on double-tap outside interactive elements', async () => {
    render(<StageReaderView />, container);

    const stageContainer = container.querySelector(
      '[data-testid="stage-reader-container"]',
    ) as HTMLElement;

    // Simulate double-click at center (cx = 500, cy = 400) within 150ms
    const click1 = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      clientX: 500,
      clientY: 400,
    });
    const click2 = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      clientX: 505,
      clientY: 402,
    });

    stageContainer.dispatchEvent(click1);
    stageContainer.dispatchEvent(click2);

    // Zoom should be 1.8x
    await vi.waitFor(() => {
      const zoomWrapper = container.querySelector(
        '[data-testid="zoom-pan-wrapper"]',
      ) as HTMLElement;
      expect(zoomWrapper.style.transform).toContain('scale(1.8)');
      const resetBtn = container.querySelector('[data-testid="reset-zoom-btn"]');
      expect(resetBtn).not.toBeNull();
      expect(resetBtn?.textContent).toContain('1.8×');
    });

    // Second double-tap resets zoom back to 1.0x
    const click3 = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      clientX: 505,
      clientY: 402,
    });
    const click4 = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      clientX: 508,
      clientY: 403,
    });

    stageContainer.dispatchEvent(click3);
    stageContainer.dispatchEvent(click4);

    await vi.waitFor(() => {
      const zoomWrapper = container.querySelector(
        '[data-testid="zoom-pan-wrapper"]',
      ) as HTMLElement;
      expect(zoomWrapper.style.transform).toBe('');
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).toBeNull();
    });
  });

  it('auto-resets zoom to 1.0 when itemIndex changes', async () => {
    render(<StageReaderView />, container);

    const stageContainer = container.querySelector(
      '[data-testid="stage-reader-container"]',
    ) as HTMLElement;

    // Zoom in via Ctrl+Wheel
    const wheelEvent = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -100,
      clientX: 500,
      clientY: 400,
    });
    Object.defineProperty(wheelEvent, 'ctrlKey', { value: true });
    stageContainer.dispatchEvent(wheelEvent);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).not.toBeNull();
    });

    // Switch setlist item
    readerState.value = {
      ...readerState.value,
      itemIndex: 1,
      chartId: null,
    };

    // Zoom should have auto-reset to 1.0
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).toBeNull();
    });
  });

  it('handles 2-finger pinch zoom and snaps back if pinched below 1.05', async () => {
    render(<StageReaderView />, container);

    const stageContainer = container.querySelector(
      '[data-testid="stage-reader-container"]',
    ) as HTMLElement;

    // Create 2 touches with distance 100
    const t1 = { clientX: 450, clientY: 400 } as Touch;
    const t2 = { clientX: 550, clientY: 400 } as Touch;

    const touchStart = new TouchEvent('touchstart', {
      bubbles: true,
      cancelable: true,
      touches: [t1, t2],
    });
    stageContainer.dispatchEvent(touchStart);

    // Pinch outward: distance 200 (scale 2.0x)
    const t1Out = { clientX: 400, clientY: 400 } as Touch;
    const t2Out = { clientX: 600, clientY: 400 } as Touch;

    const touchMove = new TouchEvent('touchmove', {
      bubbles: true,
      cancelable: true,
      touches: [t1Out, t2Out],
    });
    stageContainer.dispatchEvent(touchMove);

    await vi.waitFor(() => {
      const zoomWrapper = container.querySelector(
        '[data-testid="zoom-pan-wrapper"]',
      ) as HTMLElement;
      expect(zoomWrapper.style.transform).toContain('scale(2)');
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).not.toBeNull();
    });

    // Pinch inward below 1.05: distance 102 (scale 1.02)
    const t1In = { clientX: 449, clientY: 400 } as Touch;
    const t2In = { clientX: 551, clientY: 400 } as Touch;

    const touchMoveSnap = new TouchEvent('touchmove', {
      bubbles: true,
      cancelable: true,
      touches: [t1In, t2In],
    });
    stageContainer.dispatchEvent(touchMoveSnap);

    // Snapped back to 1.0
    await vi.waitFor(() => {
      const zoomWrapper = container.querySelector(
        '[data-testid="zoom-pan-wrapper"]',
      ) as HTMLElement;
      expect(zoomWrapper.style.transform).toBe('');
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).toBeNull();
    });
  });

  it('1-finger drag pans when zoomed > 1.05 and does not trigger page turns', async () => {
    render(<StageReaderView />, container);

    const stageContainer = container.querySelector(
      '[data-testid="stage-reader-container"]',
    ) as HTMLElement;

    // First double tap to zoom in to 1.8x
    stageContainer.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 400 }),
    );
    stageContainer.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 400 }),
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).not.toBeNull();
    });

    // 1-finger touch start at (500, 400)
    const t1 = { clientX: 500, clientY: 400 } as Touch;
    stageContainer.dispatchEvent(
      new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [t1] }),
    );

    // Drag to (400, 400) - horizontal movement of 100px
    const t1Move = { clientX: 400, clientY: 400 } as Touch;
    stageContainer.dispatchEvent(
      new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [t1Move] }),
    );

    // End touch
    stageContainer.dispatchEvent(
      new TouchEvent('touchend', {
        bubbles: true,
        cancelable: true,
        touches: [],
        changedTouches: [t1Move],
      }),
    );

    // Item index should NOT have changed (page turn was disabled while panning!)
    expect(readerState.value.itemIndex).toBe(0);

    // Pan should have adjusted
    const zoomWrapper = container.querySelector('[data-testid="zoom-pan-wrapper"]') as HTMLElement;
    expect(zoomWrapper.style.transform).toContain('translate3d(');
    expect(zoomWrapper.style.transform).toContain('scale(1.8)');
  });
});
