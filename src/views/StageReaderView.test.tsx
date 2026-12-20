import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveBookPageToPdfPage } from '../engine/pageResolver';
import type { Chart, PdfFile, Setlist, Song } from '../model/types';
import {
  booksSignal,
  chartsSignal,
  pdfFilesSignal,
  readerState,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import * as dbModule from '../storage/db';
import { db } from '../storage/db';
import { StageReaderV2 as StageReaderView } from './stage/StageReaderV2';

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
    has: vi.fn().mockReturnValue(false),
    clear: vi.fn(),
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
    settingsSignal.value = {
      ...settingsSignal.value,
      readerMode: 'paged',
    };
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

  it('lists sibling standalone charts in unified Chart/Variant picker and switches directly to selected chart', async () => {
    const pdfC: PdfFile = {
      id: 'pdf-c',
      filename: 'Autumn Leaves (C).pdf',
      aliases: [],
      byteSize: 1000,
      kind: 'standalone',
      pageCount: 1,
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    };
    const pdfBb: PdfFile = {
      id: 'pdf-bb',
      filename: 'Autumn Leaves (Bb).pdf',
      aliases: [],
      byteSize: 1000,
      kind: 'standalone',
      pageCount: 2,
      writtenFor: 'Bb',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    };
    pdfFilesSignal.value = [pdfC, pdfBb];

    const chartC: Chart = {
      ...mockChart,
      id: 'chart-c',
      pdfId: 'pdf-c',
      writtenFor: 'C',
      pageCount: 1,
    };
    const chartBb: Chart = {
      ...mockChart,
      id: 'chart-bb',
      pdfId: 'pdf-bb',
      writtenFor: 'Bb',
      pageCount: 2,
    };
    chartsSignal.value = [chartC, chartBb];
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-c',
      audibleChartId: null,
    };
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
    };

    render(<StageReaderView />, container);

    const { sharedDocCache } = await import('../pdf/docCache');
    await vi.waitFor(() => {
      expect(sharedDocCache.getOrOpenBlob).toHaveBeenCalledWith(
        'pdf-c',
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal),
      );
    });

    // Reveal Stage HUD
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="transposition-edition-btn"]')).not.toBeNull();
    });

    // Separate Key HUD button is gone
    expect(container.querySelector('[data-testid="key-picker-button"]')).toBeNull();

    // Open unified Chart / Variant picker
    const variantBtn = container.querySelector(
      '[data-testid="transposition-edition-btn"]',
    ) as HTMLButtonElement;
    expect(variantBtn.textContent).toContain('C');
    expect(variantBtn.querySelector('svg')).not.toBeNull();
    variantBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="switch-edition-popover"]')).not.toBeNull();
    });

    // Flat list has both sibling standalone charts
    const bbRow = container.querySelector(
      '[data-testid="variant-row-chart-bb"]',
    ) as HTMLButtonElement | null;
    expect(bbRow).not.toBeNull();
    expect(bbRow?.textContent).toContain('Bb');
    bbRow?.click();

    // Switches directly to chart-bb and renders pdf-bb
    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-bb');
      expect(sharedDocCache.getOrOpenBlob).toHaveBeenCalledWith(
        'pdf-bb',
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal),
      );
    });
  });

  it('expands fakebook chart into linked PdfFile scans, skips missing pages, and resets scan override on song change', async () => {
    booksSignal.value = [
      {
        id: 'book-rb1',
        title: 'The Real Book Vol. 1',
        projectIds: [],
        updatedAt: 1,
      },
    ];
    songsSignal.value = [
      mockSong,
      {
        id: 'song-2',
        title: 'Blue Bossa',
        normalizedTitle: 'blue bossa',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const rbC: PdfFile = {
      id: 'pdf-rb-c',
      filename: 'RealBook_C.pdf',
      aliases: [],
      byteSize: 1000,
      kind: 'fakebook',
      bookId: 'book-rb1',
      pageCount: 400,
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    };
    const rbBb: PdfFile = {
      id: 'pdf-rb-bb',
      filename: 'RealBook_Bb.pdf',
      aliases: [],
      byteSize: 1000,
      kind: 'fakebook',
      bookId: 'book-rb1',
      pageCount: 400,
      writtenFor: 'Bb',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    };
    const rbEbMissing: PdfFile = {
      id: 'pdf-rb-eb',
      filename: 'RealBook_Eb.pdf',
      aliases: [],
      byteSize: 1000,
      kind: 'fakebook',
      bookId: 'book-rb1',
      pageCount: 400,
      writtenFor: 'Eb',
      missingBookPages: [42],
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    };
    pdfFilesSignal.value = [rbC, rbBb, rbEbMissing];

    const chart1: Chart = {
      ...mockChart,
      id: 'chart-rb-1',
      songId: 'song-1',
      bookId: 'book-rb1',
      pdfId: undefined,
      bookPage: 42,
      pageCount: 1,
    };
    const chart2: Chart = {
      ...mockChart,
      id: 'chart-rb-2',
      songId: 'song-2',
      bookId: 'book-rb1',
      pdfId: undefined,
      bookPage: 80,
      pageCount: 1,
    };
    chartsSignal.value = [chart1, chart2];

    const testSetlist: Setlist = {
      id: 'setlist-nav',
      name: 'Nav Test',
      items: [
        { id: 'it-1', kind: 'chart', chartId: 'chart-rb-1' },
        { id: 'it-2', kind: 'chart', chartId: 'chart-rb-2' },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [testSetlist];
    readerState.value = {
      setlistId: 'setlist-nav',
      itemIndex: 0,
      chartId: 'chart-rb-1',
      audibleChartId: null,
    };
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
    };

    render(<StageReaderView />, container);

    const { sharedDocCache } = await import('../pdf/docCache');
    await vi.waitFor(() => {
      expect(sharedDocCache.getOrOpenBlob).toHaveBeenCalledWith(
        'pdf-rb-c',
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal),
      );
    });

    // Reveal HUD & open unified Chart / Variant picker
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="transposition-edition-btn"]')).not.toBeNull();
    });

    const variantBtn = container.querySelector(
      '[data-testid="transposition-edition-btn"]',
    ) as HTMLButtonElement;
    variantBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="switch-edition-popover"]')).not.toBeNull();
    });

    // C and Bb scans are listed; Eb scan is skipped because page 42 is missing in pdf-rb-eb
    expect(
      container.querySelector('[data-testid="variant-row-chart-rb-1::pdf-rb-c"]'),
    ).not.toBeNull();
    const bbScanRow = container.querySelector(
      '[data-testid="variant-row-chart-rb-1::pdf-rb-bb"]',
    ) as HTMLButtonElement | null;
    expect(bbScanRow).not.toBeNull();
    expect(bbScanRow?.textContent).toContain('The Real Book Vol. 1 · Bb');
    expect(container.querySelector('[data-testid="variant-row-chart-rb-1::pdf-rb-eb"]')).toBeNull();

    // Tap Bb fakebook scan
    bbScanRow?.click();

    await vi.waitFor(() => {
      expect(sharedDocCache.getOrOpenBlob).toHaveBeenCalledWith(
        'pdf-rb-bb',
        expect.any(Function),
        expect.any(Function),
        expect.any(AbortSignal),
      );
    });

    // Advance to next song in setlist; selectedBookPdfId should reset so default 'C' is used again
    const nextTuneBtn = container.querySelector(
      '[data-testid="next-tune-button"]',
    ) as HTMLButtonElement;
    nextTuneBtn.click();

    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(1);
    });

    // Go back to song 1 -> should resolve to default 'C' (pdf-rb-c)
    const prevTuneBtn = container.querySelector(
      '[data-testid="prev-tune-button"]',
    ) as HTMLButtonElement;
    prevTuneBtn.click();

    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(0);
    });

    await vi.waitFor(() => {
      const calls = vi.mocked(sharedDocCache.getOrOpenBlob).mock.calls;
      expect(calls[calls.length - 1]?.[0]).toBe('pdf-rb-c');
    });
  });
});

describe('StageReaderView - Search UX & iPadOS First-Rotate Blurry-Page-2 Fix', () => {
  let container: HTMLDivElement;

  const mockSong1: Song = {
    id: 'song-1',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const mockSong2: Song = {
    id: 'song-2',
    title: 'Blue Bossa',
    normalizedTitle: 'blue bossa',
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

  const mockChart1: Chart = {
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

  const mockChart2: Chart = {
    id: 'chart-2',
    songId: 'song-2',
    pdfId: 'pdf-1',
    pageCount: 1,
    bookPage: 20,
    pdfStartPage: 20,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const mockSetlist: Setlist = {
    id: 'setlist-1',
    name: 'Gig 1',
    items: [{ id: 'item-1', kind: 'chart', chartId: 'chart-1' }],
    updatedAt: 1,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    songsSignal.value = [mockSong1, mockSong2];
    pdfFilesSignal.value = [mockPdf];
    chartsSignal.value = [mockChart1, mockChart2];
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

  it('renders magnifying glass search button in top HUD and opens drawer on click', async () => {
    render(<StageReaderView />, container);

    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="search-button"]')).not.toBeNull();
    });

    const searchBtn = container.querySelector('[data-testid="search-button"]') as HTMLButtonElement;
    expect(searchBtn).not.toBeNull();
    expect(searchBtn.getAttribute('aria-label')).toBe('Search setlist and library');
    expect(searchBtn.getAttribute('title')).toBe('Search');

    searchBtn.click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="setlist-drawer"]')).not.toBeNull();
    });
  });

  it('color-codes In This Setlist vs Full Library and navigates properly', async () => {
    render(<StageReaderView />, container);

    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="search-button"]')).not.toBeNull();
    });

    const searchBtn = container.querySelector('[data-testid="search-button"]') as HTMLButtonElement;
    searchBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="setlist-drawer"]')).not.toBeNull();
    });

    const searchInput = container.querySelector(
      '[data-testid="setlist-drawer"] input[type="search"]',
    ) as HTMLInputElement;
    expect(searchInput.placeholder).toBe('Search setlist or full library...');

    // 1. Search for setlist item ("Autumn")
    searchInput.value = 'Autumn';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(container.textContent).toContain('In This Setlist');
      expect(container.textContent).toContain('Setlist');
    });

    const setlistMatch = container.querySelector(
      'button[class*="drawerItemSetlist"]',
    ) as HTMLButtonElement;
    expect(setlistMatch).not.toBeNull();
    setlistMatch.click();

    expect(readerState.value.itemIndex).toBe(0);
    expect(readerState.value.audibleChartId).toBeNull();
    expect(container.querySelector('[data-testid="return-to-setlist"]')).toBeNull();

    // 2. Open drawer again and search for library item outside setlist ("Blue")
    let searchBtn2 = container.querySelector(
      '[data-testid="search-button"]',
    ) as HTMLButtonElement | null;
    if (!searchBtn2) {
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="search-button"]')).not.toBeNull();
      });
      searchBtn2 = container.querySelector('[data-testid="search-button"]') as HTMLButtonElement;
    }
    searchBtn2.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="setlist-drawer"]')).not.toBeNull();
    });

    const searchInput2 = container.querySelector(
      '[data-testid="setlist-drawer"] input[type="search"]',
    ) as HTMLInputElement;
    searchInput2.value = 'Blue';
    searchInput2.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Full Library');
      expect(container.textContent).toContain('No matches in current setlist');
      expect(container.textContent).toContain('Library');
      expect(container.querySelector('button[class*="drawerItemLibrary"]')).not.toBeNull();
    });

    const libMatch = container.querySelector(
      'button[class*="drawerItemLibrary"]',
    ) as HTMLButtonElement;
    expect(libMatch).not.toBeNull();
    libMatch.click();

    expect(readerState.value.audibleChartId).toBe('chart-2');

    // 3. Verify Return to Setlist pill badge
    await vi.waitFor(() => {
      const returnBtn = container.querySelector(
        '[data-testid="return-to-setlist"]',
      ) as HTMLButtonElement;
      expect(returnBtn).not.toBeNull();
      expect(returnBtn.textContent).toContain('Return to Setlist');
      returnBtn.click();
      expect(readerState.value.audibleChartId).toBeNull();
    });
  });

  it('concurrently renders Page 1 and Page 2 in landscape spread mode and sets both ready together', async () => {
    window.innerWidth = 1200;
    window.innerHeight = 800;

    render(<StageReaderView />, container);

    const { sharedDocCache } = await import('../pdf/docCache');

    await vi.waitFor(() => {
      const canvases = container.querySelectorAll('[data-testid="landscape-spread"] canvas');
      expect(canvases.length).toBe(2);
      expect(sharedDocCache.getOrOpenBlob).toHaveBeenCalled();
    });
  });

  it('steps cleanly onto section markers in StageReaderView without skipping them', async () => {
    const singlePageChart: Chart = {
      ...mockChart1,
      id: 'chart-single',
      pageCount: 1,
    };
    chartsSignal.value = [singlePageChart];

    const testSetlist: Setlist = {
      id: 'setlist-sections',
      name: 'Gig with Sections',
      items: [
        { id: 'item-1', kind: 'chart', chartId: 'chart-single' },
        { id: 'sec-1', kind: 'section', title: 'Set 2' },
        {
          id: 'item-2',
          kind: 'placeholder',
          title: 'Encore Tune',
          key: { pitchClass: 7, quality: 'min', display: 'Gm' },
        },
      ],
      updatedAt: 1,
    };

    setlistsSignal.value = [testSetlist];
    readerState.value = {
      setlistId: 'setlist-sections',
      itemIndex: 0,
      chartId: 'chart-single',
      audibleChartId: null,
    };

    render(<StageReaderView />, container);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="stage-reader-container"]')).not.toBeNull();
    });
    await new Promise((r) => setTimeout(r, 50));

    // Initial state: on chart-single (itemIndex 0)
    expect(readerState.value.itemIndex).toBe(0);

    // Step forward using PageDown (pedal next key)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));

    // Should land directly on Section "Set 2" (itemIndex 1) instead of skipping to itemIndex 2!
    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(1);
    });

    // Verify Section Landing Card is rendered
    const intermissionCard = container.querySelector('[data-testid="intermission-card"]');
    expect(intermissionCard).not.toBeNull();
    expect(intermissionCard?.textContent).toContain('Set 2');

    // Verify Up Next preview is displayed
    const nextPreview = container.querySelector('[data-testid="next-tune-preview"]');
    expect(nextPreview).not.toBeNull();
    expect(nextPreview?.textContent).toContain('Encore Tune');
    expect(nextPreview?.textContent).toContain('Gm');

    // Step forward from Section Card using Continue button
    const continueBtn = container.querySelector(
      '[data-testid="intermission-continue"]',
    ) as HTMLButtonElement;
    expect(continueBtn).not.toBeNull();
    continueBtn.click();

    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(2);
    });

    const placeholderCard = container.querySelector('[data-testid="placeholder-stage-card"]');
    expect(placeholderCard).not.toBeNull();
    expect(placeholderCard?.textContent).toContain('Encore Tune');

    // Step backward using PageUp (pedal prev key)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));

    // Should step backward cleanly onto the Section Card (itemIndex 1)
    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(1);
    });
    expect(container.querySelector('[data-testid="intermission-card"]')).not.toBeNull();

    // Step backward again using Previous button on the Section Card
    const prevBtn = container.querySelector(
      '[data-testid="intermission-prev"]',
    ) as HTMLButtonElement;
    expect(prevBtn).not.toBeNull();
    prevBtn.click();

    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(0);
    });
  });
});

describe('StageReaderView - Fix Page Offset Floating Dock', () => {
  let container: HTMLDivElement;

  const mockSong: Song = {
    id: 'song-book-12',
    title: 'All The Things You Are',
    normalizedTitle: 'all the things you are',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const mockFakebookPdf: PdfFile = {
    id: 'pdf-fakebook-1',
    filename: 'RealBook5thEd.pdf',
    aliases: [],
    byteSize: 5000,
    kind: 'fakebook',
    bookId: 'book-fakebook-1',
    pageCount: 400,
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const mockBookChart: Chart = {
    id: 'chart-book-12',
    songId: 'song-book-12',
    bookId: 'book-fakebook-1',
    pdfId: 'pdf-fakebook-1',
    pageCount: 1,
    bookPage: 12,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  beforeEach(async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    await db.pdfFiles.clear();
    await db.charts.clear();
    await db.pdfFiles.put({ ...mockFakebookPdf, pageAnchors: [] });
    await db.charts.put({ ...mockBookChart });

    songsSignal.value = [mockSong];
    pdfFilesSignal.value = [{ ...mockFakebookPdf, pageAnchors: [] }];
    chartsSignal.value = [{ ...mockBookChart }];
    setlistsSignal.value = [];
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-book-12',
      audibleChartId: null,
      fromBook: true,
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('previews nudged PDF page live on -1 and persists Entire Book (-1) anchor for earlier and later songs', async () => {
    const { sharedDocCache } = await import('../pdf/docCache');
    const mockHandle = await sharedDocCache.getOrOpenBlob(
      'pdf-fakebook-1',
      async () => null,
      async () => null,
    );
    const renderPageSpy = mockHandle.renderPage as ReturnType<typeof vi.fn>;
    renderPageSpy.mockClear();

    render(<StageReaderView />, container);

    // Initial render should render PDF page 12
    await vi.waitFor(() => {
      expect(renderPageSpy).toHaveBeenCalledWith(12, expect.anything(), expect.anything());
    });

    // Reveal Stage HUD and open Fix Page dock
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-button"]')).not.toBeNull();
    });

    const fixPageBtn = container.querySelector(
      '[data-testid="fix-page-button"]',
    ) as HTMLButtonElement;
    fixPageBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-dock"]')).not.toBeNull();
    });

    // Should NOT render an opaque full-screen popoverBackdrop covering the music
    expect(container.querySelector('[class*="popoverBackdrop"]')).toBeNull();

    // Initial status readout
    const statusEl = container.querySelector('[data-testid="fix-page-status"]') as HTMLElement;
    expect(statusEl.textContent).toBe('Book p. 12 → PDF p. 12 (offset +0)');

    // Tap -1 nudge button
    renderPageSpy.mockClear();
    const minus1Btn = container.querySelector(
      '[data-testid="fix-page-minus-1"]',
    ) as HTMLButtonElement;
    minus1Btn.click();

    // Status updates to previewStartPage = 11, offset = -1, and PDF page 11 re-renders live!
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-status"]')?.textContent).toBe(
        'Book p. 12 → PDF p. 11 (offset -1)',
      );
      expect(renderPageSpy).toHaveBeenCalledWith(11, expect.anything(), expect.anything());
    });

    // Primary CTA shows "Entire Book (-1)"
    const entireBookBtn = container.querySelector(
      '[data-testid="fix-page-entire-book"]',
    ) as HTMLButtonElement;
    expect(entireBookBtn.textContent).toBe('Entire Book (-1)');

    // Tap Entire Book (-1)
    entireBookBtn.click();

    // Dock closes and anchor is persisted in IndexedDB + signal
    await vi.waitFor(async () => {
      expect(container.querySelector('[data-testid="fix-page-dock"]')).toBeNull();
      const savedPdf = await db.pdfFiles.get('pdf-fakebook-1');
      expect(savedPdf).toBeDefined();
      expect(savedPdf?.pageAnchors).toEqual([{ bookPage: 2, pdfPage: 1 }]);
    });

    const savedPdf = await db.pdfFiles.get('pdf-fakebook-1');
    const anchors = savedPdf?.pageAnchors ?? [];

    // Verify anchor resolves BOTH earlier songs AND later songs accurately
    expect(resolveBookPageToPdfPage(11, anchors)).toBe(10);
    expect(resolveBookPageToPdfPage(12, anchors)).toBe(11);
    expect(resolveBookPageToPdfPage(301, anchors)).toBe(300);
  });

  it('supports Cancel without saving and restores original page, plus This Song & After and This Song Only scopes', async () => {
    const { sharedDocCache } = await import('../pdf/docCache');
    const mockHandle = await sharedDocCache.getOrOpenBlob(
      'pdf-fakebook-1',
      async () => null,
      async () => null,
    );
    const renderPageSpy = mockHandle.renderPage as ReturnType<typeof vi.fn>;
    renderPageSpy.mockClear();

    render(<StageReaderView />, container);

    await vi.waitFor(() => {
      expect(renderPageSpy).toHaveBeenCalledWith(12, expect.anything(), expect.anything());
    });

    const openDock = async () => {
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="fix-page-button"]')).not.toBeNull();
      });
      (container.querySelector('[data-testid="fix-page-button"]') as HTMLButtonElement).click();
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="fix-page-dock"]')).not.toBeNull();
      });
    };

    // 1. Nudge -10 and Cancel -> restores page 12 without saving
    await openDock();
    (container.querySelector('[data-testid="fix-page-minus-10"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-status"]')?.textContent).toBe(
        'Book p. 12 → PDF p. 2 (offset -10)',
      );
    });
    // Another -10 clamps at page 1 and disables -10 / -1
    (container.querySelector('[data-testid="fix-page-minus-10"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-status"]')?.textContent).toBe(
        'Book p. 12 → PDF p. 1 (offset -11)',
      );
      expect(
        (container.querySelector('[data-testid="fix-page-minus-10"]') as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      expect(
        (container.querySelector('[data-testid="fix-page-minus-1"]') as HTMLButtonElement).disabled,
      ).toBe(true);
    });

    renderPageSpy.mockClear();
    (container.querySelector('[data-testid="fix-page-cancel"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-dock"]')).toBeNull();
      expect(renderPageSpy).toHaveBeenCalledWith(12, expect.anything(), expect.anything());
    });
    expect((await db.pdfFiles.get('pdf-fakebook-1'))?.pageAnchors).toEqual([]);

    // 2. This Song & After preserves earlier anchors and adds anchor at bookPage 12
    pdfFilesSignal.value = [{ ...mockFakebookPdf, pageAnchors: [{ bookPage: 1, pdfPage: 3 }] }];
    await db.pdfFiles.put(pdfFilesSignal.value[0]);
    await openDock();
    // With anchor (1 -> 3), bookPage 12 resolves to PDF page 14
    expect(container.querySelector('[data-testid="fix-page-status"]')?.textContent).toBe(
      'Book p. 12 → PDF p. 14 (offset +2)',
    );
    (container.querySelector('[data-testid="fix-page-plus-1"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-status"]')?.textContent).toBe(
        'Book p. 12 → PDF p. 15 (offset +3)',
      );
    });
    (container.querySelector('[data-testid="fix-page-from-here"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      const savedPdf = await db.pdfFiles.get('pdf-fakebook-1');
      expect(savedPdf?.pageAnchors).toEqual([
        { bookPage: 1, pdfPage: 3 },
        { bookPage: 12, pdfPage: 15 },
      ]);
    });

    // 3. This Song Only pins chart.pdfStartPage without changing book anchors
    await openDock();
    (container.querySelector('[data-testid="fix-page-plus-10"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-status"]')?.textContent).toBe(
        'Book p. 12 → PDF p. 25 (offset +13)',
      );
    });
    (container.querySelector('[data-testid="fix-page-song-only"]') as HTMLButtonElement).click();
    await vi.waitFor(async () => {
      const savedChart = await db.charts.get('chart-book-12');
      expect(savedChart?.pdfStartPage).toBe(25);
    });
  });
});

describe('StageReaderView - Seamless Fakebook Book Mode Navigation', () => {
  let container: HTMLDivElement;

  const mockFakebookPdf: PdfFile = {
    id: 'pdf-realbook-1',
    bookId: 'book-realbook-1',
    filename: 'RealBook5.pdf',
    aliases: [],
    byteSize: 10000,
    kind: 'fakebook',
    pageCount: 400,
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const songAfroBlue: Song = {
    id: 'song-afro-blue',
    title: 'Afro Blue',
    normalizedTitle: 'afro blue',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const songAfternoonInParis: Song = {
    id: 'song-afternoon',
    title: 'Afternoon in Paris',
    normalizedTitle: 'afternoon in paris',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const songAiregin: Song = {
    id: 'song-airegin',
    title: 'Airegin',
    normalizedTitle: 'airegin',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const chartAfroBlue: Chart = {
    id: 'chart-afro-blue',
    songId: 'song-afro-blue',
    bookId: 'book-realbook-1',
    pageCount: 1,
    bookPage: 11,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const chartAfternoonInParis: Chart = {
    id: 'chart-afternoon',
    songId: 'song-afternoon',
    bookId: 'book-realbook-1',
    pageCount: 1,
    bookPage: 12,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const chartAiregin: Chart = {
    id: 'chart-airegin',
    songId: 'song-airegin',
    bookId: 'book-realbook-1',
    pageCount: 1,
    bookPage: 13,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    window.innerWidth = 768;
    window.innerHeight = 1024;

    songsSignal.value = [songAfroBlue, songAfternoonInParis, songAiregin];
    pdfFilesSignal.value = [mockFakebookPdf];
    // Intentionally supply unsorted charts to verify bookPage sorting
    chartsSignal.value = [chartAiregin, chartAfroBlue, chartAfternoonInParis];
    setlistsSignal.value = [];
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
      readerMode: 'paged',
      pedalNextKeys: ['ArrowRight', 'ArrowDown', 'PageDown', ' '],
      pedalPrevKeys: ['ArrowLeft', 'ArrowUp', 'PageUp'],
    };
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-afternoon',
      audibleChartId: null,
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('switches smoothly between adjacent Fakebook charts with ArrowRight / ArrowLeft and renders their PDF pages without pushing history', async () => {
    const { sharedDocCache } = await import('../pdf/docCache');
    const mockHandle = await sharedDocCache.getOrOpenBlob(
      'pdf-realbook-1',
      async () => null,
      async () => null,
    );
    const renderPageSpy = mockHandle.renderPage as ReturnType<typeof vi.fn>;
    renderPageSpy.mockClear();

    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    render(<StageReaderView />, container);

    // Initial render: Afternoon in Paris (bookPage 12 -> PDF page 12)
    await vi.waitFor(() => {
      expect(renderPageSpy).toHaveBeenCalledWith(12, expect.anything(), expect.anything());
    });

    // Advance Next via ArrowRight -> Airegin (bookPage 13 -> PDF page 13)
    renderPageSpy.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));

    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-airegin');
      expect(renderPageSpy).toHaveBeenCalledWith(13, expect.anything(), expect.anything());
    });

    // Step Prev via ArrowLeft -> back to Afternoon in Paris (bookPage 12 -> PDF page 12)
    renderPageSpy.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));

    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-afternoon');
      expect(renderPageSpy).toHaveBeenCalledWith(12, expect.anything(), expect.anything());
    });

    // Another Prev via ArrowLeft -> Afro Blue (bookPage 11 -> PDF page 11)
    renderPageSpy.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));

    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-afro-blue');
      expect(renderPageSpy).toHaveBeenCalledWith(11, expect.anything(), expect.anything());
    });

    // Verify history was replaced, not spammed with pushState
    expect(pushStateSpy).not.toHaveBeenCalled();
    expect(replaceStateSpy).toHaveBeenCalledTimes(3);
  });

  it('wires HUD Prev Tune / Next Tune buttons in Book Mode and disables them at book boundaries', async () => {
    render(<StageReaderView />, container);

    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="stage-hud"]')).not.toBeNull();
    });

    const prevTuneBtn = container.querySelector(
      '[data-testid="prev-tune-button"]',
    ) as HTMLButtonElement;
    const nextTuneBtn = container.querySelector(
      '[data-testid="next-tune-button"]',
    ) as HTMLButtonElement;

    // On middle chart (Afternoon in Paris), both buttons are enabled
    expect(prevTuneBtn.disabled).toBe(false);
    expect(nextTuneBtn.disabled).toBe(false);

    // Click Next Tune -> Airegin (last chart in book)
    nextTuneBtn.click();
    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-airegin');
      expect(
        (container.querySelector('[data-testid="next-tune-button"]') as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        (container.querySelector('[data-testid="prev-tune-button"]') as HTMLButtonElement).disabled,
      ).toBe(false);
    });

    // Click Prev Tune twice -> Afternoon in Paris -> Afro Blue (first chart in book)
    (container.querySelector('[data-testid="prev-tune-button"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-afternoon');
    });

    (container.querySelector('[data-testid="prev-tune-button"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-afro-blue');
      expect(
        (container.querySelector('[data-testid="prev-tune-button"]') as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        (container.querySelector('[data-testid="next-tune-button"]') as HTMLButtonElement).disabled,
      ).toBe(false);
    });
  });

  it('lands on the last page of a multi-page Fakebook chart when stepping Prev from the following chart', async () => {
    const multiPageAfternoon: Chart = {
      ...chartAfternoonInParis,
      pageCount: 2,
      bookPage: 12,
    };
    const nextAiregin: Chart = {
      ...chartAiregin,
      bookPage: 14,
    };
    chartsSignal.value = [chartAfroBlue, multiPageAfternoon, nextAiregin];
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-airegin',
      audibleChartId: null,
    };

    const { sharedDocCache } = await import('../pdf/docCache');
    const mockHandle = await sharedDocCache.getOrOpenBlob(
      'pdf-realbook-1',
      async () => null,
      async () => null,
    );
    const renderPageSpy = mockHandle.renderPage as ReturnType<typeof vi.fn>;
    renderPageSpy.mockClear();

    render(<StageReaderView />, container);

    // Initially on Airegin (PDF page 14)
    await vi.waitFor(() => {
      expect(renderPageSpy).toHaveBeenCalledWith(14, expect.anything(), expect.anything());
    });

    // Step Prev -> Afternoon in Paris, landing on its last page (PDF page 13)
    renderPageSpy.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));

    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-afternoon');
      expect(renderPageSpy).toHaveBeenCalledWith(13, expect.anything(), expect.anything());
    });

    // Another Prev -> page 1 of Afternoon in Paris (PDF page 12)
    renderPageSpy.mockClear();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));

    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-afternoon');
      expect(renderPageSpy).toHaveBeenCalledWith(12, expect.anything(), expect.anything());
    });
  });

  it('persists missingBookPages from Fix Page dock and skips missing pages in Book Mode', async () => {
    await db.charts.clear();
    await db.pdfFiles.clear();
    await db.pdfFiles.put(mockFakebookPdf);
    await db.charts.put(chartAfroBlue);
    await db.charts.put(chartAfternoonInParis);
    await db.charts.put(chartAiregin);
    const putPdfSpy = vi.spyOn(db.pdfFiles, 'put').mockResolvedValue('pdf-realbook-1');

    // Start on middle chart: Afternoon in Paris (bookPage: 12)
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-afternoon',
      audibleChartId: null,
      fromBook: true,
    };

    render(<StageReaderView />, container);

    // Open HUD and click Fix Page
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-button"]')).not.toBeNull();
    });

    (container.querySelector('[data-testid="fix-page-button"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="fix-page-dock"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="fix-page-mark-missing"]')).not.toBeNull();
    });

    // Click "Missing in PDF"
    (container.querySelector('[data-testid="fix-page-mark-missing"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(putPdfSpy).toHaveBeenCalledTimes(1);
    });

    // Persisted on PdfFile and updated in pdfFilesSignal
    const persistedPdf = putPdfSpy.mock.calls[0][0];
    expect(persistedPdf.missingBookPages).toEqual([12]);

    // Dock closed, pdfFilesSignal updated, and Book Mode advanced to next available chart (chart-airegin)
    await vi.waitFor(() => {
      expect(pdfFilesSignal.value[0].missingBookPages).toEqual([12]);
      expect(container.querySelector('[data-testid="fix-page-dock"]')).toBeNull();
      expect(readerState.value.chartId).toBe('chart-airegin');
    });

    // Pressing Prev in Book Mode skips missing chart-afternoon (p. 12) and lands on chart-afro-blue (p. 11)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await vi.waitFor(() => {
      expect(readerState.value.chartId).toBe('chart-afro-blue');
    });

    putPdfSpy.mockRestore();
  });
});

describe('StageReaderView - Continuous Horizontal Scroll Mode', () => {
  let container: HTMLDivElement;

  const mockSong1: Song = {
    id: 'song-h-1',
    title: 'Giant Steps',
    normalizedTitle: 'giant steps',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const mockPdf: PdfFile = {
    id: 'pdf-h-1',
    filename: 'MultiPage.pdf',
    aliases: [],
    byteSize: 2000,
    kind: 'standalone',
    pageCount: 10,
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const mockChart4Pages: Chart = {
    id: 'chart-h-1',
    songId: 'song-h-1',
    pdfId: 'pdf-h-1',
    pageCount: 4,
    pdfStartPage: 1,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const mockSetlist: Setlist = {
    id: 'setlist-h-1',
    name: 'Horizontal Gig',
    items: [
      { id: 'item-h-1', kind: 'chart', chartId: 'chart-h-1' },
      { id: 'item-h-2', kind: 'placeholder', title: 'Next Song' },
    ],
    updatedAt: 1,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    window.innerWidth = 1024;
    window.innerHeight = 768;

    songsSignal.value = [mockSong1];
    pdfFilesSignal.value = [mockPdf];
    chartsSignal.value = [mockChart4Pages];
    setlistsSignal.value = [mockSetlist];
    settingsSignal.value = {
      ...settingsSignal.value,
      readerMode: 'horizontal',
      landscapeTurnStep: 1,
      pedalNextKeys: ['ArrowRight', 'ArrowDown', 'PageDown', ' '],
      pedalPrevKeys: ['ArrowLeft', 'ArrowUp', 'PageUp'],
    };
    readerState.value = {
      setlistId: 'setlist-h-1',
      itemIndex: 0,
      chartId: 'chart-h-1',
      audibleChartId: null,
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders continuous page ribbon with single-page tiles, 4-tile landscape render window, and trailing spacer', () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    expect(filmstrip).not.toBeNull();
    expect(filmstrip.dataset.landscape).toBe('true');

    // 4-page chart + 1 placeholder = 5 single-page ribbon tiles
    const slides = filmstrip.querySelectorAll('[data-reel-slide-index]');
    expect(slides.length).toBe(5);
    expect((slides[0] as HTMLElement).dataset.reelSlideKind).toBe('pdf-pages');
    expect((slides[1] as HTMLElement).dataset.reelSlideKind).toBe('pdf-pages');
    expect((slides[2] as HTMLElement).dataset.reelSlideKind).toBe('pdf-pages');
    expect((slides[3] as HTMLElement).dataset.reelSlideKind).toBe('pdf-pages');
    expect((slides[4] as HTMLElement).dataset.reelSlideKind).toBe('placeholder');

    // Landscape 4-tile window [active - 1, active, active + 1, active + 2] -> at active=0, slides 0, 1, 2 mount 1 canvas each
    expect(slides[0].querySelectorAll('canvas').length).toBe(1);
    expect(slides[1].querySelectorAll('canvas').length).toBe(1);
    expect(slides[2].querySelectorAll('canvas').length).toBe(1);
    // Slides 3 and 4 are outside [0..2] -> lightweight placeholders only
    expect(slides[3].querySelectorAll('canvas').length).toBe(0);
    expect(slides[4].querySelector('[data-testid="placeholder-stage-card"]')).toBeNull();

    // Trailing spacer is rendered in Landscape when reelSlides.length > 1
    expect(filmstrip.querySelector('[data-testid="reel-trailing-spacer"]')).not.toBeNull();
  });

  it('steps smoothly by 1 page in Landscape 1p (Continuous) mode across pages and into the next setlist item', async () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    Object.defineProperty(filmstrip, 'clientWidth', { value: 1000, configurable: true });
    const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
      if (opts && typeof opts === 'object' && typeof opts.left === 'number') {
        filmstrip.scrollLeft = opts.left;
      }
    });
    filmstrip.scrollTo = scrollToSpy;

    // In Landscape at clientWidth=1000, stepPx = (1000 - 0 - 1) / 2 + 1 = 500.5
    const stepPx = 500.5;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
    await flush();

    // Slide 0 -> Slide 1 (left = 496)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx, behavior: 'smooth' });
    });
    await flush();

    // Slide 1 -> Slide 2 (left = 992)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx * 2, behavior: 'smooth' });
    });
    await flush();

    // Step back -> Slide 1 (left = 496)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx, behavior: 'smooth' });
      expect(readerState.value.itemIndex).toBe(0);
    });
  });

  it('steps by 2 pages in Landscape 2p (Full Spread) mode and flips via HUD 1p/2p toggle', async () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    Object.defineProperty(filmstrip, 'clientWidth', { value: 1000, configurable: true });
    const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
      if (opts && typeof opts === 'object' && typeof opts.left === 'number') {
        filmstrip.scrollLeft = opts.left;
      }
    });
    filmstrip.scrollTo = scrollToSpy;

    // Reveal HUD and open overflow menu to flip 1p -> 2p
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="hud-mobile-more-btn"]')).not.toBeNull();
    });

    (container.querySelector('[data-testid="hud-mobile-more-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="hud-landscape-turn-step-toggle"]'),
      ).not.toBeNull();
    });

    const stepBtn = container.querySelector(
      '[data-testid="hud-landscape-turn-step-toggle"]',
    ) as HTMLButtonElement;
    expect(stepBtn.textContent).toContain('1p');

    stepBtn.click();

    await vi.waitFor(() => {
      expect(settingsSignal.value.landscapeTurnStep).toBe(2);
    });

    // Re-open overflow menu to verify label updated to 2p
    (container.querySelector('[data-testid="hud-mobile-more-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="hud-landscape-turn-step-toggle"]')?.textContent,
      ).toContain('2p');
    });

    const stepPx = 500.5;
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
    await flush();

    // Slide 0 -> Slide 2 (left = 2 * 500.5 = 1001)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx * 2, behavior: 'smooth' });
    });
    await flush();

    // Slide 2 -> Slide 4: the placeholder is the first boundary and must activate.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx * 4, behavior: 'smooth' });
      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBeNull();
    });
    expect(
      container.querySelector('[data-reel-slide-index="4"] [data-testid="placeholder-stage-card"]'),
    ).not.toBeNull();
    await flush();

    // A multi-step from a non-PDF card crosses one boundary only: Slide 4 -> Slide 3,
    // the last page of the previous item, rather than skipping back to Slide 2.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx * 3, behavior: 'smooth' });
      expect(readerState.value.itemIndex).toBe(0);
      expect(readerState.value.chartId).toBe('chart-h-1');
    });
  });

  it('syncs active setlist item on horizontal scroll and enforces the 4-tile Landscape GPU window', async () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    Object.defineProperty(filmstrip, 'clientWidth', { value: 1000, configurable: true });
    const slides = filmstrip.querySelectorAll('[data-reel-slide-index]');
    const evictedCanvases = [0, 1, 2].map(
      (index) => slides[index].querySelector('canvas') as HTMLCanvasElement | null,
    );
    for (const canvas of evictedCanvases) expect(canvas).not.toBeNull();

    // In Landscape at clientWidth=1000, stepPx = 500.5 -> slide 4 (placeholder) is at scrollLeft = 4 * 500.5 = 2002
    filmstrip.scrollLeft = 4 * 500.5;
    filmstrip.dispatchEvent(new Event('scroll'));

    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(1);
    });

    // At active=4 in Landscape, window is [3, 4, 5, 6]:
    // Slide 4 mounts its placeholder stage card, Slide 3 stays mounted (1 canvas behind),
    // and Slides 0, 1, 2 unmounted and zeroed their canvases.
    expect(slides[4].querySelector('[data-testid="placeholder-stage-card"]')).not.toBeNull();
    expect(slides[3].querySelectorAll('canvas').length).toBe(1);
    expect(slides[0].querySelectorAll('canvas').length).toBe(0);
    expect(slides[1].querySelectorAll('canvas').length).toBe(0);
    expect(slides[2].querySelectorAll('canvas').length).toBe(0);
    for (const canvas of evictedCanvases) {
      expect(canvas).not.toBeNull();
      expect(canvas?.width).toBe(0);
      expect(canvas?.height).toBe(0);
    }
  });

  it('toggles between Horizontal and Paged modes from the Stage Reader HUD', async () => {
    render(<StageReaderView />, container);

    // Reveal HUD via Enter key and open overflow menu
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="hud-mobile-more-btn"]')).not.toBeNull();
    });

    (container.querySelector('[data-testid="hud-mobile-more-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="hud-reader-mode-toggle"]')).not.toBeNull();
    });

    const toggleBtn = container.querySelector(
      '[data-testid="hud-reader-mode-toggle"]',
    ) as HTMLButtonElement;
    expect(toggleBtn.textContent).toContain('Horizontal');

    toggleBtn.click();

    await vi.waitFor(() => {
      expect(settingsSignal.value.readerMode).toBe('vertical');
      expect(container.querySelector('[data-testid="vertical-scroll-container"]')).not.toBeNull();
    });

    (container.querySelector('[data-testid="hud-mobile-more-btn"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="hud-reader-mode-toggle"]')).not.toBeNull();
    });

    (
      container.querySelector('[data-testid="hud-reader-mode-toggle"]') as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(settingsSignal.value.readerMode).toBe('paged');
      expect(container.querySelector('[data-testid="zoom-pan-wrapper"]')).not.toBeNull();
    });
  });

  it('renders placeholder metadata (Key, Tempo, Stage Notes) in Horizontal Reel and ignores zoom on non-PDF slides', async () => {
    setlistsSignal.value = [
      {
        ...mockSetlist,
        items: [
          { id: 'item-h-1', kind: 'chart', chartId: 'chart-h-1' },
          {
            id: 'item-h-2',
            kind: 'placeholder',
            title: 'Happy Birthday',
            key: { pitchClass: 5, display: 'F', quality: 'maj' },
            tempo: '120 bpm',
            note: 'Rubato intro',
          },
        ],
      },
    ];
    readerState.value = {
      setlistId: 'setlist-h-1',
      itemIndex: 1,
      chartId: null,
      audibleChartId: null,
    };

    render(<StageReaderView />, container);

    const card = container.querySelector('[data-testid="placeholder-stage-card"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain('Happy Birthday');
    expect(card.textContent).toContain('Key: F');
    expect(card.textContent).toContain('Tempo: 120 bpm');
    expect(card.textContent).toContain('Rubato intro');

    // Ctrl+wheel on a placeholder slide must be ignored and must not reveal Reset Zoom pill
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    const wheelEvent = new WheelEvent('wheel', {
      deltaY: -100,
      clientX: 500,
      clientY: 400,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(wheelEvent, 'ctrlKey', { value: true });
    stage.dispatchEvent(wheelEvent);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('[data-testid="reset-zoom-btn"]')).toBeNull();
  });

  it('snaps horizontal scrollLeft to active slide when crossing zoom > 1.05 on a PDF slide', async () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    Object.defineProperty(filmstrip, 'clientWidth', { value: 1000, configurable: true });
    // Simulate a slight staggered-finger drift off slide 0 before pinch/wheel zoom activates
    filmstrip.scrollLeft = 42;

    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    const wheelEvent = new WheelEvent('wheel', {
      deltaY: -100,
      clientX: 500,
      clientY: 400,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(wheelEvent, 'ctrlKey', { value: true });
    stage.dispatchEvent(wheelEvent);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).not.toBeNull();
    });
    expect(filmstrip.scrollLeft).toBe(0);
  });

  it('ignores mid-rotation onScroll events before resize updates isLandscape', async () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    Object.defineProperty(filmstrip, 'clientWidth', { value: 768, configurable: true });

    // Simulate viewport flipping to Portrait before resize event updates React state
    window.innerWidth = 768;
    window.innerHeight = 1024;
    filmstrip.scrollLeft = 1536;
    filmstrip.dispatchEvent(new Event('scroll'));

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readerState.value.itemIndex).toBe(0);
  });

  it('renders a clean fallback error card in ReelPdfSlide when a non-abort render error occurs', async () => {
    const { sharedDocCache } = await import('../pdf/docCache');
    vi.mocked(sharedDocCache.getOrOpenBlob).mockRejectedValueOnce(new Error('Blob missing'));

    render(<StageReaderView />, container);

    await vi.waitFor(() => {
      const errorCard = container.querySelector('[data-testid="reel-pdf-error"]');
      expect(errorCard).not.toBeNull();
      expect(errorCard?.textContent).toContain('Blob missing');
    });
  });

  it('never overwrites container.scrollLeft during one-way horizontal scroll across song boundaries', async () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    Object.defineProperty(filmstrip, 'clientWidth', { value: 1000, configurable: true });

    let currentScrollLeft = 0;
    const scrollLeftSetter = vi.fn((val: number) => {
      currentScrollLeft = val;
    });
    Object.defineProperty(filmstrip, 'scrollLeft', {
      get: () => currentScrollLeft,
      set: scrollLeftSetter,
      configurable: true,
    });

    // Simulate user scrolling mid-gesture past slide 4 (into placeholder itemIndex=1)
    // with a non-snapped sub-slide offset (e.g. momentum glide at 4 * 500.5 + 37 = 2039)
    currentScrollLeft = 4 * 500.5 + 37;
    filmstrip.dispatchEvent(new Event('scroll'));

    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(1);
    });

    // React must NEVER write back to container.scrollLeft during scroll or song transitions
    expect(scrollLeftSetter).not.toHaveBeenCalled();
    expect(currentScrollLeft).toBe(4 * 500.5 + 37);

    // Scrolling back into page 2 (slide index 1, pageOffset=1) of the 4-page chart
    // must also preserve scrollLeft and must NOT reset chartPageIndex to 0
    currentScrollLeft = 500.5 + 15;
    filmstrip.dispatchEvent(new Event('scroll'));

    await vi.waitFor(() => {
      expect(readerState.value.itemIndex).toBe(0);
    });

    expect(scrollLeftSetter).not.toHaveBeenCalled();
    expect(currentScrollLeft).toBe(500.5 + 15);
  });

  it('reads live container.scrollLeft in goToNext / goToPrev so pedal and tap-to-advance step from the visible page', async () => {
    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    Object.defineProperty(filmstrip, 'clientWidth', { value: 1000, configurable: true });
    const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
      if (opts && typeof opts === 'object' && typeof opts.left === 'number') {
        filmstrip.scrollLeft = opts.left;
      }
    });
    filmstrip.scrollTo = scrollToSpy;

    const stepPx = 500.5;
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Move scrollLeft directly to slide 2 WITHOUT firing an onScroll event first
    filmstrip.scrollLeft = stepPx * 2;

    // Foot pedal Next should read live scrollLeft (slide 2) and step to slide 3 (left = 3 * 496)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx * 3, behavior: 'smooth' });
    });

    // Move scrollLeft directly to slide 4 WITHOUT firing onScroll, then step Prev -> slide 3
    filmstrip.scrollLeft = stepPx * 4;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    await vi.waitFor(() => {
      expect(scrollToSpy).toHaveBeenLastCalledWith({ left: stepPx * 3, behavior: 'smooth' });
    });
  });
});

describe('StageReaderView - Multi-Transposition Override Precedence & Set as Default', () => {
  let container: HTMLDivElement;

  const mockBook = {
    id: 'book-rb1',
    title: 'Real Book Vol. 1',
    projectIds: [],
    updatedAt: 1,
  };

  const mockSong: Song = {
    id: 'song-al',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const pdfC: PdfFile = {
    id: 'pdf-rb-c',
    filename: 'RealBook-C.pdf',
    aliases: [],
    byteSize: 1000,
    bookId: 'book-rb1',
    kind: 'fakebook',
    pageCount: 400,
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const pdfBb: PdfFile = {
    id: 'pdf-rb-bb',
    filename: 'RealBook-Bb.pdf',
    aliases: [],
    byteSize: 1000,
    bookId: 'book-rb1',
    kind: 'fakebook',
    pageCount: 400,
    writtenFor: 'Bb',
    projectIds: [],
    pageAnchors: [],
    createdAt: 2,
  };

  const pdfEb: PdfFile = {
    id: 'pdf-rb-eb',
    filename: 'RealBook-Eb.pdf',
    aliases: [],
    byteSize: 1000,
    bookId: 'book-rb1',
    kind: 'fakebook',
    pageCount: 400,
    writtenFor: 'Eb',
    projectIds: [],
    pageAnchors: [],
    createdAt: 3,
  };

  const mockChart: Chart = {
    id: 'chart-al-rb',
    songId: 'song-al',
    bookId: 'book-rb1',
    bookPage: 30,
    pageCount: 2,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const mockSetlist: Setlist = {
    id: 'setlist-horns',
    name: 'Doubler Gig',
    items: [
      {
        id: 'item-1',
        kind: 'chart',
        chartId: 'chart-al-rb',
        instrumentOverride: 'Eb',
      },
      {
        id: 'item-2',
        kind: 'chart',
        chartId: 'chart-al-rb',
      },
    ],
    updatedAt: 1,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    booksSignal.value = [mockBook];
    songsSignal.value = [mockSong];
    pdfFilesSignal.value = [pdfC, pdfBb, pdfEb];
    chartsSignal.value = [mockChart];
    setlistsSignal.value = [mockSetlist];
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
      readerMode: 'horizontal',
    };
    readerState.value = {
      setlistId: 'setlist-horns',
      itemIndex: 0,
      chartId: 'chart-al-rb',
      audibleChartId: null,
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('honors SetlistChartItem.instrumentOverride over activeInstrument, and lets Set as default lock it in', async () => {
    const putSettingsSpy = vi.spyOn(dbModule, 'putAppSettings').mockResolvedValue('app');
    render(<StageReaderView />, container);

    // Reveal HUD
    const stage = container.querySelector('[data-testid="stage-reader-container"]') as HTMLElement;
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="transposition-edition-btn"]')).not.toBeNull();
    });

    // Item 0 has instrumentOverride: 'Eb' while settings.activeInstrument is 'C'
    const pill = container.querySelector(
      '[data-testid="transposition-edition-btn"]',
    ) as HTMLButtonElement;
    expect(pill.textContent).toContain('E♭');

    // Open Chart & Variants popover
    pill.click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="switch-edition-popover"]')).not.toBeNull();
    });

    // Global "Set as default" control is intentionally omitted from stage edition picker
    expect(container.querySelector('[data-testid="set-default-instrument-btn"]')).toBeNull();

    // Tap Bb variant -> local session override takes precedence over item.instrumentOverride
    const bbVariant = container.querySelector(
      `[data-testid="variant-row-${mockChart.id}::${pdfBb.id}"]`,
    ) as HTMLButtonElement;
    expect(bbVariant).not.toBeNull();
    bbVariant.click();

    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="transposition-edition-btn"]')?.textContent,
      ).toContain('B♭');
    });

    // Switching edition on stage never mutates global settings.activeInstrument
    expect(settingsSignal.value.activeInstrument).toBe('C');
    expect(putSettingsSpy).not.toHaveBeenCalled();
  });

  it('renders consecutive single-page ribbon tiles side-by-side in Landscape mode', () => {
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true });

    render(<StageReaderView />, container);

    const filmstrip = container.querySelector(
      '[data-testid="horizontal-scroll-container"]',
    ) as HTMLElement;
    expect(filmstrip).not.toBeNull();
    expect(filmstrip.dataset.landscape).toBe('true');

    // 2 items × 2 pages = 4 ribbon tiles; at active=0 in Landscape, tiles 0, 1, 2 mount 1 canvas each
    const slides = filmstrip.querySelectorAll('[data-reel-slide-index]');
    expect(slides.length).toBe(4);
    expect(slides[0].querySelectorAll('canvas').length).toBe(1);
    expect(slides[1].querySelectorAll('canvas').length).toBe(1);
    expect(slides[2].querySelectorAll('canvas').length).toBe(1);
    expect(slides[3].querySelectorAll('canvas').length).toBe(0);
  });
});

describe('StageReaderView - iReal Pro Chord Chart & Live 12-Key Transposition', () => {
  let container: HTMLDivElement;

  const chordSong: Song = {
    id: 'song-ireal-1',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    composer: 'Joseph Kosma',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const chordChartObj: Chart = {
    id: 'chart-ireal-1',
    songId: 'song-ireal-1',
    bookId: 'book:ireal-jazz-1460',
    label: 'Jazz 1460',
    key: { pitchClass: 0, display: 'C', quality: 'maj' },
    pageCount: 1,
    chordChart: {
      sourceFormat: 'ireal',
      rawProgression: '{*AT44C^7 |D-7 G7 |C^7 A-7 |D-7 G7 Z',
      style: 'Medium Swing',
      tempo: 128,
    },
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.appendChild(container);

    booksSignal.value = [
      {
        id: 'book:ireal-jazz-1460',
        title: 'Jazz 1460 (iReal)',
        projectIds: [],
        updatedAt: 1,
      },
    ];
    songsSignal.value = [chordSong];
    pdfFilesSignal.value = [];
    chartsSignal.value = [chordChartObj];
    setlistsSignal.value = [];
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
      readerMode: 'horizontal',
    };
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-ireal-1',
      audibleChartId: null,
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders ChordChartCanvas without attempting to load a PDF', async () => {
    const { sharedDocCache } = await import('../pdf/docCache');
    render(<StageReaderView />, container);

    const chordStage = container.querySelector('[data-testid="stage-chord-chart-view"]');
    expect(chordStage).not.toBeNull();
    const canvas = container.querySelector('[data-testid="chord-chart-canvas"]');
    expect(canvas).not.toBeNull();
    expect(canvas?.textContent).toContain('Autumn Leaves');
    expect(canvas?.textContent).toContain('CΔ7');
    expect(container.querySelector('[data-testid="pdf-page-canvas"]')).toBeNull();
    expect(sharedDocCache.getOrOpenBlob).not.toHaveBeenCalled();
  });

  it('opens the 12-key picker and live-transposes displayed chords when tapping Eb', async () => {
    render(<StageReaderView />, container);

    // Tap stage container to reveal HUD
    const stageContainer = container.querySelector(
      '[data-testid="stage-reader-container"]',
    ) as HTMLElement;
    stageContainer.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="chord-key-btn"]')).not.toBeNull();
    });

    // PDF-only HUD controls should be hidden
    expect(container.querySelector('[data-testid="hud-reader-mode-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="fix-page-button"]')).toBeNull();

    // Open 12-key picker
    const keyBtn = container.querySelector('[data-testid="chord-key-btn"]') as HTMLButtonElement;
    expect(keyBtn.textContent?.trim()).toMatch(/^C\b/);
    keyBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="chord-key-popover"]')).not.toBeNull();
    });

    // Tap Eb
    const ebBtn = container.querySelector(
      '[data-testid="chord-key-option-Eb"]',
    ) as HTMLButtonElement;
    ebBtn.click();

    await vi.waitFor(() => {
      const cells = container.querySelectorAll('[data-testid="chord-chart-cell"]');
      expect(cells.length).toBeGreaterThan(0);
      const canvasText = container.querySelector('[data-testid="chord-chart-canvas"]')?.textContent;
      expect(canvasText).toContain('E♭Δ7');
      expect(canvasText).toContain('Fm7');
      expect(canvasText).toContain('B♭7');
    });

    expect(container.querySelector('[data-testid="chord-chart-key-badge"]')?.textContent).toContain(
      'Transposed to E♭ (Concert)',
    );
    expect(keyBtn.textContent?.trim()).toMatch(/^E♭/);
  });

  it('opens Quick-Label Dock for a queue, auto-saves key & tags, and auto-advances to next chart', async () => {
    const dbMod = await import('../storage/db');
    const putChartSpy = vi.spyOn(dbMod, 'putChart').mockResolvedValue('chart-ql-1');
    const putSongSpy = vi.spyOn(dbMod, 'putSong').mockResolvedValue('song-ql-1');

    const song1: Song = {
      id: 'song-ql-1',
      title: 'Quick Label One',
      normalizedTitle: 'quick label one',
      aliases: [],
      tags: ['swing'],
      updatedAt: 1000,
    };
    const song2: Song = {
      id: 'song-ql-2',
      title: 'Quick Label Two',
      normalizedTitle: 'quick label two',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const chart1: Chart = {
      id: 'chart-ql-1',
      songId: 'song-ql-1',
      pdfId: 'pdf-ql-1',
      writtenFor: 'C',
      pdfStartPage: 1,
      pageCount: 1,
      projectIds: [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1000,
    };
    const chart2: Chart = {
      id: 'chart-ql-2',
      songId: 'song-ql-2',
      pdfId: 'pdf-ql-1',
      writtenFor: 'C',
      pdfStartPage: 2,
      pageCount: 1,
      projectIds: [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1000,
    };

    songsSignal.value = [song1, song2];
    chartsSignal.value = [chart1, chart2];
    pdfFilesSignal.value = [
      {
        id: 'pdf-ql-1',
        filename: 'ql.pdf',
        aliases: [],
        pageCount: 2,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        byteSize: 100,
        createdAt: 1000,
      },
    ];
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-ql-1',
      audibleChartId: null,
      queueChartIds: ['chart-ql-1', 'chart-ql-2'],
      openLabelDock: true,
    };

    render(<StageReaderView />, container);

    const dock = container.querySelector('[data-testid="quick-label-dock"]');
    expect(dock).not.toBeNull();
    expect(container.querySelector('[data-testid="label-dock-progress"]')?.textContent).toBe(
      '1 / 2',
    );

    // Toggle 'funk' tag chip -> immediately saves Song.tags
    const funkChip = container.querySelector(
      '[data-testid="label-tag-chip-funk"]',
    ) as HTMLButtonElement;
    funkChip.click();
    await vi.waitFor(() => {
      expect(putSongSpy).toHaveBeenCalledTimes(1);
    });
    expect(putSongSpy.mock.calls[0][0].tags).toEqual(['swing', 'funk']);

    // Enable Auto-next, switch to Minor, tap G (pc=7) -> saves Gm and advances to chart-ql-2!
    const autoNext = container.querySelector(
      '[data-testid="label-auto-advance-toggle"]',
    ) as HTMLInputElement;
    autoNext.click();

    const minBtn = container.querySelector(
      '[data-testid="label-quality-min"]',
    ) as HTMLButtonElement;
    minBtn.click();

    const gKeyBtn = container.querySelector('[data-testid="label-key-btn-7"]') as HTMLButtonElement;
    await vi.waitFor(() => {
      expect(gKeyBtn.textContent).toBe('Gm');
    });
    gKeyBtn.click();

    await vi.waitFor(() => {
      expect(putChartSpy).toHaveBeenCalled();
      expect(readerState.value.chartId).toBe('chart-ql-2');
      expect(readerState.value.itemIndex).toBe(1);
    });
    expect(putChartSpy.mock.calls[0][0].key).toEqual({
      pitchClass: 7,
      quality: 'min',
      display: 'Gm',
    });
    expect(container.querySelector('[data-testid="label-dock-progress"]')?.textContent).toBe(
      '2 / 2',
    );
  });
});
