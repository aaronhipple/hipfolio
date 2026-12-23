import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReelSlide } from '../../engine/stageReel';
import type {
  Book,
  Chart,
  InstrumentTransposition,
  PdfFile,
  Setlist,
  Song,
} from '../../model/types';
import * as setlistService from '../../services/setlistService';
import {
  activeView,
  booksSignal,
  chartsSignal,
  openQueueInReader,
  pdfFilesSignal,
  projectsSignal,
  readerState,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../../state/appState';
import * as dbModule from '../../storage/db';
import { db } from '../../storage/db';
import { StageReaderV2 } from './StageReaderV2';
import { buildVerticalRows, computeHystereticSlideIndex } from './StageRibbonViewport';
import { INSTRUMENT_LONG_LABELS, INSTRUMENT_OPTIONS, INSTRUMENT_SHORT_LABELS } from './stageTypes';

vi.mock('../../pdf/docCache', () => ({
  sharedDocCache: {
    getOrOpenBlob: vi.fn().mockResolvedValue({
      numPages: 100,
      getPageDimensions: vi.fn().mockResolvedValue({ width: 600, height: 800 }),
      renderPage: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
    }),
    evict: vi.fn().mockResolvedValue(undefined),
  },
  sharedPageCache: {
    get: vi.fn().mockReturnValue(undefined),
    set: vi.fn(),
    has: vi.fn().mockReturnValue(false),
    clear: vi.fn(),
  },
}));

function setViewportSize(width: number, height: number): void {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value: height,
  });
  window.dispatchEvent(new Event('resize'));
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 25));
}

function makeBaseFixtures() {
  const book1: Book = {
    id: 'book-rb1',
    title: 'Real Book Vol 1',
    projectIds: [],
    updatedAt: 1,
  };

  const pdfC: PdfFile = {
    id: 'pdf-rb1-c',
    filename: 'RealBook_C.pdf',
    aliases: [],
    byteSize: 1000,
    kind: 'fakebook',
    bookId: 'book-rb1',
    pageCount: 100,
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const pdfBb: PdfFile = {
    id: 'pdf-rb1-bb',
    filename: 'RealBook_Bb.pdf',
    aliases: [],
    byteSize: 1000,
    kind: 'fakebook',
    bookId: 'book-rb1',
    pageCount: 100,
    writtenFor: 'Bb',
    projectIds: [],
    pageAnchors: [],
    missingBookPages: [20], // Song 2 missing in Bb scan
    createdAt: 1,
  };

  const pdfStandalone: PdfFile = {
    id: 'pdf-stand-1',
    filename: 'AutumnLeaves_Lead.pdf',
    aliases: [],
    byteSize: 500,
    kind: 'standalone',
    pageCount: 2,
    writtenFor: 'Eb',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const song1: Song = {
    id: 'song-1',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: [],
    composer: 'Joseph Kosma',
    updatedAt: 1,
  };

  const song2: Song = {
    id: 'song-2',
    title: 'Blue Bossa',
    normalizedTitle: 'blue bossa',
    aliases: [],
    tags: ['bossa'],
    updatedAt: 1,
  };

  const song3: Song = {
    id: 'song-3',
    title: 'All The Things You Are',
    normalizedTitle: 'all the things you are',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const song4: Song = {
    id: 'song-4',
    title: 'Stella By Starlight',
    normalizedTitle: 'stella by starlight',
    aliases: [],
    tags: [],
    updatedAt: 1,
  };

  const chart1: Chart = {
    id: 'chart-1',
    songId: 'song-1',
    bookId: 'book-rb1',
    bookPage: 10,
    pageCount: 2,
    key: { pitchClass: 7, display: 'Gm', quality: 'min' },
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const chart1Standalone: Chart = {
    id: 'chart-1-eb',
    songId: 'song-1',
    pdfId: 'pdf-stand-1',
    label: 'Autumn Leaves (Eb Lead)',
    writtenFor: 'Eb',
    pageCount: 2,
    key: { pitchClass: 7, display: 'Gm', quality: 'min' },
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const chart2: Chart = {
    id: 'chart-2',
    songId: 'song-2',
    bookId: 'book-rb1',
    bookPage: 20,
    pageCount: 2,
    key: { pitchClass: 0, display: 'Cm', quality: 'min' },
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const chart3Chord: Chart = {
    id: 'chart-3-chord',
    songId: 'song-3',
    label: 'All The Things You Are (Chords)',
    pageCount: 1,
    key: { pitchClass: 8, display: 'Ab', quality: 'maj' },
    chordChart: {
      sourceFormat: 'ireal',
      style: 'Medium Swing',
      rawProgression: '*A[T44F-7 |Bb-7 |Eb7 |Ab^7 ]',
    },
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const chart4LibraryOnly: Chart = {
    id: 'chart-4-lib',
    songId: 'song-4',
    bookId: 'book-rb1',
    bookPage: 30,
    pageCount: 1,
    key: { pitchClass: 10, display: 'Bb', quality: 'maj' },
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1,
  };

  const setlist: Setlist = {
    id: 'setlist-1',
    name: 'Friday Gig',
    items: [
      { id: 'item-1', kind: 'chart', chartId: 'chart-1' },
      { id: 'item-2', kind: 'chart', chartId: 'chart-2' },
      { id: 'item-3', kind: 'chart', chartId: 'chart-3-chord' },
      {
        id: 'item-4',
        kind: 'placeholder',
        title: 'By Ear Blues',
        key: { pitchClass: 5, display: 'F', quality: 'maj' },
        tempo: '130 bpm',
      },
    ],
    updatedAt: 1,
  };

  return {
    book1,
    pdfC,
    pdfBb,
    pdfStandalone,
    song1,
    song2,
    song3,
    song4,
    chart1,
    chart1Standalone,
    chart2,
    chart3Chord,
    chart4LibraryOnly,
    setlist,
  };
}

describe('StageReaderV2 - Behavioral Parity Suite', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    setViewportSize(1024, 768);

    const f = makeBaseFixtures();
    booksSignal.value = [f.book1];
    pdfFilesSignal.value = [f.pdfC, f.pdfBb, f.pdfStandalone];
    songsSignal.value = [f.song1, f.song2, f.song3, f.song4];
    chartsSignal.value = [
      f.chart1,
      f.chart1Standalone,
      f.chart2,
      f.chart3Chord,
      f.chart4LibraryOnly,
    ];
    projectsSignal.value = [];
    setlistsSignal.value = [f.setlist];
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
      readerMode: 'horizontal',
      landscapeTurnStep: 1,
      landscapeSpreadStep: 2,
      autoCropMargins: false,
      cueRotateForMultiPage: true,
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
    vi.restoreAllMocks();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 1. CONTINUOUS PAGE RIBBON
  // ──────────────────────────────────────────────────────────────────────────
  describe('1. Continuous Page Ribbon (Horizontal Mode)', () => {
    it('renders single-page tiles, 4-tile landscape GPU window, and trailing spacer', () => {
      render(<StageReaderV2 />, container);

      const scroller = container.querySelector('[data-testid="horizontal-scroll-container"]');
      expect(scroller).not.toBeNull();
      expect(scroller?.getAttribute('data-landscape')).toBe('true');

      // 2p (chart-1) + 2p (chart-2) + 1 chord (chart-3) + 1 placeholder = 6 slides
      const slides = container.querySelectorAll('[data-reel-slide-index]');
      expect(slides.length).toBe(6);

      // Trailing spacer is rendered in landscape 2-up ribbon
      expect(container.querySelector('[data-testid="reel-trailing-spacer"]')).not.toBeNull();

      // Strict 4-tile GPU window in landscape at active=0: slides [0, 1, 2] mounted (3 canvases), slide 3+ placeholder
      const canvases = container.querySelectorAll('[data-testid="pdf-page-canvas"]');
      expect(canvases.length).toBe(3);
    });

    it('supports 1p vs 2p turn step and HUD toggle button', async () => {
      render(<StageReaderV2 />, container);

      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLDivElement;
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1000 });
      const scrollToSpy = vi.fn(({ left }: { left?: number }) => {
        if (typeof left === 'number') scroller.scrollLeft = left;
      });
      scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

      // Tap center to open HUD, then open overflow menu
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();

      const moreBtn = container.querySelector(
        '[data-testid="hud-mobile-more-btn"]',
      ) as HTMLButtonElement;
      expect(moreBtn).not.toBeNull();
      moreBtn.click();
      await flushMicrotasks();

      const stepToggle = container.querySelector(
        '[data-testid="hud-landscape-turn-step-toggle"]',
      ) as HTMLButtonElement;
      expect(stepToggle).not.toBeNull();
      expect(stepToggle.textContent).toContain('1p');

      // Step once with ArrowRight in 1p mode -> advances to slide 1
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();
      expect(scrollToSpy).toHaveBeenCalledTimes(1);
      const step1Left = scrollToSpy.mock.calls[0][0].left as number;
      expect(step1Left).toBeGreaterThan(0);

      // Toggle to 2p mode
      stepToggle.click();
      await vi.waitFor(() => {
        expect(settingsSignal.value.landscapeTurnStep).toBe(2);
      });

      // Re-open overflow menu to verify label updated to 2p
      moreBtn.click();
      await flushMicrotasks();
      expect(
        container.querySelector('[data-testid="hud-landscape-turn-step-toggle"]')?.textContent,
      ).toContain('2p');

      // Slide 1 is the last page of chart-1. A 2p turn must stop ON slide 2,
      // the first slide of chart-2, rather than skipping its first page.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();
      const step2Left = scrollToSpy.mock.calls[1][0].left as number;
      expect(step2Left).toBeCloseTo(step1Left * 2, 0);
      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBe('chart-2');
    });

    it('performs strictly one-way scroll updates without writing back to scrollLeft', async () => {
      render(<StageReaderV2 />, container);

      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLDivElement;
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1000 });
      // Trigger ResizeObserver / layout anchor first
      window.dispatchEvent(new Event('resize'));
      await flushMicrotasks();

      // Open HUD so we can observe title updates directly from slides[activeSlideIndex]
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="stage-hud"]')?.textContent).toContain(
        'Autumn Leaves',
      );

      // Simulate native user scroll to slide 2 (Blue Bossa, index 2 -> ~2 * 500.5px)
      const stepPx = (1000 - 0 - 1) / 2 + 1; // 500.5
      let scrollLeftVal = Math.round(stepPx * 2);
      const scrollLeftSetter = vi.fn((v: number) => {
        scrollLeftVal = v;
      });
      Object.defineProperty(scroller, 'scrollLeft', {
        configurable: true,
        get: () => scrollLeftVal,
        set: scrollLeftSetter,
      });

      scroller.dispatchEvent(new Event('scroll'));
      await flushMicrotasks();

      // HUD title updates to Blue Bossa via slides[2], and scrollLeft was NEVER written back!
      expect(container.querySelector('[data-testid="stage-hud"]')?.textContent).toContain(
        'Blue Bossa',
      );
      expect(scrollLeftSetter).not.toHaveBeenCalled();
    });

    it('uses live scrollLeft when stepping via tap/keyboard mid-scroll', async () => {
      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLDivElement;
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1000 });
      const stepPx = (1000 - 0 - 1) / 2 + 1; // 500.5

      const scrollToSpy = vi.fn();
      scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

      // User scrolled natively to slide 2 without firing scroll event yet
      scroller.scrollLeft = Math.round(stepPx * 2);

      // Pressing ArrowRight reads live scrollLeft (idx 2) and steps to idx 3
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();

      expect(scrollToSpy).toHaveBeenCalledWith({
        left: expect.closeTo(stepPx * 3, 1),
        behavior: 'smooth',
      });
    });
  });

  describe('Spec 02 item-ordered navigation', () => {
    const itemTitles = [
      'Autumn Leaves',
      'Set 2',
      'By Ear',
      'All The Things You Are',
      'Stella By Starlight',
      'Blue Bossa',
    ];
    const itemCharts: (string | null)[] = [
      'chart-1',
      null,
      null,
      'chart-3-chord',
      'chart-missing',
      'chart-2',
    ];
    const itemKinds = ['pdf-pages', 'section', 'placeholder', 'chord', 'missing-pdf', 'pdf-pages'];
    const slideItems = [0, 0, 0, 1, 2, 3, 4, 5];
    const slideKinds = [
      'pdf-pages',
      'pdf-pages',
      'pdf-pages',
      'section',
      'placeholder',
      'chord',
      'missing-pdf',
      'pdf-pages',
    ];

    const installItemOrderedFixture = (): void => {
      const oddChart = chartsSignal.value.find((chart) => chart.id === 'chart-1');
      const missingBase = chartsSignal.value.find((chart) => chart.id === 'chart-4-lib');
      const baseSetlist = setlistsSignal.value[0];
      if (!oddChart || !missingBase || !baseSetlist) {
        throw new Error('Base StageReaderV2 fixtures are required');
      }

      chartsSignal.value = chartsSignal.value.map((chart) => {
        if (chart.id === oddChart.id) return { ...chart, pageCount: 3 };
        if (chart.id === 'chart-2') return { ...chart, pageCount: 1 };
        return chart;
      });
      const missingChart: Chart = {
        ...missingBase,
        id: 'chart-missing',
        bookId: undefined,
        pdfId: 'pdf-not-mounted',
        pageCount: 1,
      };
      chartsSignal.value = [...chartsSignal.value, missingChart];
      setlistsSignal.value = [
        {
          ...baseSetlist,
          id: 'setlist-item-ordered',
          items: [
            { id: 'ordered-odd', kind: 'chart', chartId: 'chart-1' },
            { id: 'ordered-section', kind: 'section', title: 'Set 2' },
            { id: 'ordered-placeholder', kind: 'placeholder', title: 'By Ear' },
            { id: 'ordered-chord', kind: 'chart', chartId: 'chart-3-chord' },
            { id: 'ordered-missing', kind: 'chart', chartId: 'chart-missing' },
            { id: 'ordered-next-pdf', kind: 'chart', chartId: 'chart-2' },
          ],
        },
      ];
      readerState.value = {
        setlistId: 'setlist-item-ordered',
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
      };
    };

    const cardTestIdForKind = (kind: string): string | null => {
      if (kind === 'section') return 'intermission-card';
      if (kind === 'placeholder') return 'placeholder-stage-card';
      if (kind === 'chord') return 'stage-chord-chart-view';
      if (kind === 'missing-pdf') return 'missing-pdf-card';
      return null;
    };

    const expectReaderItem = (itemIndex: number): void => {
      expect(readerState.value.itemIndex).toBe(itemIndex);
      expect(readerState.value.chartId).toBe(itemCharts[itemIndex]);
      const hud = container.querySelector('[data-testid="stage-hud"]');
      expect(hud?.textContent).toContain(itemTitles[itemIndex]);
      expect(container.querySelector('[data-testid="setlist-button"]')?.textContent).toContain(
        `Setlist (${itemIndex + 1}/6)`,
      );
    };

    const expectRibbonLanding = (slideIndex: number, isLandscape: boolean): void => {
      const itemIndex = slideItems[slideIndex];
      const kind = slideKinds[slideIndex];
      expectReaderItem(itemIndex);
      const slide = container.querySelector<HTMLElement>(`[data-reel-slide-index="${slideIndex}"]`);
      if (!slide) throw new Error(`Missing reel slide ${slideIndex}`);
      expect(slide.dataset.reelSlideKind).toBe(kind);
      const cardTestId = cardTestIdForKind(kind);
      if (cardTestId) {
        expect(slide.querySelector(`[data-testid="${cardTestId}"]`)).not.toBeNull();
      }
      expect(
        container.querySelectorAll('[data-testid="pdf-page-canvas"]').length,
      ).toBeLessThanOrEqual(isLandscape ? 4 : 3);
    };

    const revealHud = async (): Promise<void> => {
      const stage = container.querySelector('[data-testid="stage-reader-container"]');
      stage?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="stage-hud"]')).not.toBeNull();
    };

    it.each([
      {
        label: 'portrait Horizontal 1p',
        width: 600,
        height: 900,
        landscape: false,
        turnStep: 2 as const,
        forward: [1, 2, 3, 4, 5, 6, 7],
        backward: [6, 5, 4, 3, 2, 1, 0],
      },
      {
        label: 'landscape Horizontal 1p',
        width: 1000,
        height: 700,
        landscape: true,
        turnStep: 1 as const,
        forward: [1, 2, 3, 4, 5, 6, 7],
        backward: [6, 5, 4, 3, 2, 1, 0],
      },
      {
        label: 'landscape Horizontal 2p',
        width: 1000,
        height: 700,
        landscape: true,
        turnStep: 2 as const,
        forward: [2, 3, 4, 5, 6, 7],
        backward: [6, 5, 4, 3, 2, 0],
      },
    ])('activates every item in $label without skipping boundaries', async (scenario) => {
      installItemOrderedFixture();
      setViewportSize(scenario.width, scenario.height);
      settingsSignal.value = {
        ...settingsSignal.value,
        readerMode: 'horizontal',
        landscapeTurnStep: scenario.turnStep,
      };
      render(<StageReaderV2 />, container);

      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLDivElement;
      Object.defineProperty(scroller, 'clientWidth', {
        configurable: true,
        value: scenario.width,
      });
      const scrollToSpy = vi.fn((options: ScrollToOptions) => {
        if (typeof options.left === 'number') scroller.scrollLeft = options.left;
      });
      scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;
      await revealHud();
      expectRibbonLanding(0, scenario.landscape);
      if (scenario.landscape) {
        expect(container.querySelector('[data-testid="reel-trailing-spacer"]')).not.toBeNull();
      }

      const stepPx = scenario.landscape ? (scenario.width - 1) / 2 + 1 : scenario.width + 1;
      const expectScrollLanding = (slideIndex: number): void => {
        const lastOptions = scrollToSpy.mock.calls.at(-1)?.[0];
        expect(lastOptions?.left).toBeCloseTo(slideIndex * stepPx, 0);
      };

      for (const slideIndex of scenario.forward) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
        await flushMicrotasks();
        expectRibbonLanding(slideIndex, scenario.landscape);
        expectScrollLanding(slideIndex);
      }
      const forwardCallCount = scrollToSpy.mock.calls.length;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();
      expect(scrollToSpy.mock.calls.length).toBe(forwardCallCount);
      expectRibbonLanding(7, scenario.landscape);

      for (const slideIndex of scenario.backward) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
        await flushMicrotasks();
        expectRibbonLanding(slideIndex, scenario.landscape);
        expectScrollLanding(slideIndex);
      }
      const backwardCallCount = scrollToSpy.mock.calls.length;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
      await flushMicrotasks();
      expect(scrollToSpy.mock.calls.length).toBe(backwardCallCount);
      expectRibbonLanding(0, scenario.landscape);
    });

    it.each([
      {
        label: 'portrait Vertical',
        width: 600,
        height: 900,
        landscape: false,
        rowBySlide: [0, 1, 2, 3, 4, 5, 6, 7],
      },
      {
        label: 'landscape Vertical paired rows',
        width: 1000,
        height: 700,
        landscape: true,
        rowBySlide: [0, 0, 1, 2, 3, 4, 4, 5],
      },
    ])('activates every slide in $label, including second tiles', async (scenario) => {
      installItemOrderedFixture();
      setViewportSize(scenario.width, scenario.height);
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'vertical' };
      render(<StageReaderV2 />, container);

      const scroller = container.querySelector(
        '[data-testid="vertical-scroll-container"]',
      ) as HTMLDivElement;
      Object.defineProperty(scroller, 'clientHeight', {
        configurable: true,
        value: scenario.height,
      });
      const scrollToSpy = vi.fn((options: ScrollToOptions) => {
        if (typeof options.top === 'number') scroller.scrollTop = options.top;
      });
      scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;
      await revealHud();
      expectRibbonLanding(0, scenario.landscape);
      const initialCanvases = Array.from(
        container.querySelectorAll<HTMLCanvasElement>('[data-testid="pdf-page-canvas"]'),
      );
      expect(initialCanvases.length).toBeGreaterThan(0);

      const rowStepPx = scenario.height + 1;
      const expectScrollLanding = (slideIndex: number): void => {
        const lastOptions = scrollToSpy.mock.calls.at(-1)?.[0];
        expect(lastOptions?.top).toBeCloseTo(scenario.rowBySlide[slideIndex] * rowStepPx, 0);
      };
      const forward = [1, 2, 3, 4, 5, 6, 7];
      const backward = [6, 5, 4, 3, 2, 1, 0];

      for (const slideIndex of forward) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
        await flushMicrotasks();
        expectRibbonLanding(slideIndex, scenario.landscape);
        expectScrollLanding(slideIndex);
        if (slideIndex === 4) {
          expect(container.querySelectorAll('[data-testid="pdf-page-canvas"]').length).toBe(0);
          for (const canvas of initialCanvases) {
            expect(canvas.width).toBe(0);
            expect(canvas.height).toBe(0);
          }
        }
      }
      for (const slideIndex of backward) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
        await flushMicrotasks();
        expectRibbonLanding(slideIndex, scenario.landscape);
        expectScrollLanding(slideIndex);
      }

      if (scenario.landscape) {
        for (const secondTileIndex of [1, 6]) {
          const secondTile = container.querySelector(
            `[data-reel-slide-index="${secondTileIndex}"]`,
          );
          expect(secondTile?.className).toContain('verticalRowSlotHalf');
        }
      }
    });

    it.each([
      { label: 'portrait Paged', width: 600, height: 900, landscape: false },
      { label: 'landscape Paged', width: 1000, height: 700, landscape: true },
    ])(
      'activates cards and odd-chart boundaries in $label in both directions',
      async (scenario) => {
        installItemOrderedFixture();
        setViewportSize(scenario.width, scenario.height);
        settingsSignal.value = {
          ...settingsSignal.value,
          readerMode: 'paged',
          landscapeSpreadStep: 2,
        };
        render(<StageReaderV2 />, container);
        await revealHud();
        expectReaderItem(0);

        const pageTurnsBeforeSection = scenario.landscape ? 1 : 2;
        for (let turn = 0; turn < pageTurnsBeforeSection; turn++) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
          await flushMicrotasks();
          expectReaderItem(0);
          expect(container.querySelectorAll('[data-testid="pdf-page-canvas"]').length).toBe(
            scenario.landscape ? 2 : 1,
          );
        }

        for (const itemIndex of [1, 2, 3, 4, 5]) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
          await flushMicrotasks();
          expectReaderItem(itemIndex);
          const cardTestId = cardTestIdForKind(itemKinds[itemIndex]);
          if (cardTestId) {
            expect(container.querySelector(`[data-testid="${cardTestId}"]`)).not.toBeNull();
          }
        }
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
        await flushMicrotasks();
        expectReaderItem(5);

        for (const itemIndex of [4, 3, 2, 1, 0]) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
          await flushMicrotasks();
          expectReaderItem(itemIndex);
          const cardTestId = cardTestIdForKind(itemKinds[itemIndex]);
          if (cardTestId) {
            expect(container.querySelector(`[data-testid="${cardTestId}"]`)).not.toBeNull();
          }
        }
        expect(container.querySelectorAll('[data-testid="pdf-page-canvas"]').length).toBe(
          scenario.landscape ? 2 : 1,
        );

        for (let turn = 0; turn < pageTurnsBeforeSection; turn++) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
          await flushMicrotasks();
          expectReaderItem(0);
        }
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
        await flushMicrotasks();
        expectReaderItem(0);
      },
    );

    it('does not leak a backward Paged landing across cards into a forward PDF turn', async () => {
      setViewportSize(600, 900);
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'paged' };
      setlistsSignal.value = [
        {
          id: 'setlist-paged-cards',
          name: 'Paged Cards',
          items: [
            { id: 'paged-card-a', kind: 'chart', chartId: 'chart-1' },
            { id: 'paged-card-section', kind: 'section', title: 'Set 2' },
            { id: 'paged-card-placeholder', kind: 'placeholder', title: 'By Ear' },
            { id: 'paged-card-b', kind: 'chart', chartId: 'chart-2' },
          ],
          updatedAt: 1,
        },
      ];
      readerState.value = {
        setlistId: 'setlist-paged-cards',
        itemIndex: 3,
        chartId: 'chart-2',
        audibleChartId: null,
      };
      render(<StageReaderV2 />, container);
      await revealHud();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(2);
      expect(readerState.value.chartId).toBeNull();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBeNull();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(2);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(3);
      expect(readerState.value.chartId).toBe('chart-2');

      // Paged -> Horizontal preserves chartPageIndex. From the correct first
      // page, Previous enters the placeholder; from a stale last page it would
      // remain on chart-2's first page instead.
      (container.querySelector('[data-testid="hud-mobile-more-btn"]') as HTMLButtonElement).click();
      await flushMicrotasks();
      (
        container.querySelector('[data-testid="hud-reader-mode-toggle"]') as HTMLButtonElement
      ).click();
      await flushMicrotasks();
      expect(settingsSignal.value.readerMode).toBe('horizontal');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(2);
      expect(readerState.value.chartId).toBeNull();
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 2. ZERO CHORD CHART KEY FLICKER
  // ──────────────────────────────────────────────────────────────────────────
  describe('2. Zero Chord Chart Key Flicker & 12-Key Live Transposer', () => {
    it('renders the exact same concert key when scrolling a Chord Chart from right slot (idx+1) into active slot (idx)', async () => {
      // Start at slide 3 (Blue Bossa p.2); right slot (slide 4) is All The Things You Are (Ab)
      readerState.value = {
        setlistId: 'setlist-1',
        itemIndex: 1,
        chartId: 'chart-2',
        audibleChartId: null,
      };
      render(<StageReaderV2 />, container);

      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLDivElement;
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1000 });
      const stepPx = (1000 - 16 - 8) / 2 + 8;

      // Step to slide 3 so slide 4 (chord chart) is visible in the right slot
      scroller.scrollLeft = Math.round(stepPx * 3);
      scroller.dispatchEvent(new Event('scroll'));
      await flushMicrotasks();

      const chordViewBefore = container.querySelector('[data-testid="stage-chord-chart-view"]');
      expect(chordViewBefore).not.toBeNull();
      const textBefore = chordViewBefore?.textContent ?? '';
      expect(textBefore).toContain('Fm7');
      expect(textBefore).toContain('A♭Δ7');

      // Now scroll slide 4 (chord chart) into the active left slot (idx = 4)
      scroller.scrollLeft = Math.round(stepPx * 4);
      scroller.dispatchEvent(new Event('scroll'));
      await flushMicrotasks();

      const chordViewAfter = container.querySelector('[data-testid="stage-chord-chart-view"]');
      expect(chordViewAfter).not.toBeNull();
      const textAfter = chordViewAfter?.textContent ?? '';
      expect(textAfter).toBe(textBefore);
    });

    it('transposes a Chord Chart live across 12 keys, switches horn, resets, and saves key to setlist', async () => {
      const putSetlistSpy = vi.spyOn(dbModule, 'putSetlist').mockResolvedValue('setlist-1');
      readerState.value = {
        setlistId: 'setlist-1',
        itemIndex: 2,
        chartId: 'chart-3-chord',
        audibleChartId: null,
      };
      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Open HUD via center click
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();

      const keyBtn = container.querySelector('[data-testid="chord-key-btn"]') as HTMLButtonElement;
      expect(keyBtn).not.toBeNull();
      keyBtn.click();
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="chord-key-popover"]')).not.toBeNull();

      // Transpose to C (up a major 3rd from Ab: Abmaj7 -> Cmaj7)
      const optC = container.querySelector(
        '[data-testid="chord-key-option-C"]',
      ) as HTMLButtonElement;
      optC.click();
      await flushMicrotasks();

      expect(
        container.querySelector('[data-testid="stage-chord-chart-view"]')?.textContent,
      ).toContain('Transposed to C');

      // Save key to setlist
      const saveBtn = container.querySelector(
        '[data-testid="chord-key-save-setlist-btn"]',
      ) as HTMLButtonElement;
      expect(saveBtn).not.toBeNull();
      saveBtn.click();
      await flushMicrotasks();
      expect(putSetlistSpy).toHaveBeenCalledTimes(1);

      // Switch instrument to Bb
      const bbBtn = container.querySelector(
        '[data-testid="chord-instrument-Bb"]',
      ) as HTMLButtonElement;
      bbBtn.click();
      await flushMicrotasks();
      expect(keyBtn.textContent).toContain('B♭');

      // Reset to original key (Ab)
      const resetBtn = container.querySelector(
        '[data-testid="chord-key-reset-btn"]',
      ) as HTMLButtonElement;
      resetBtn.click();
      await flushMicrotasks();
      expect(
        container.querySelector('[data-testid="stage-chord-chart-view"]')?.textContent,
      ).not.toContain('Transposed to C');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 3. PAGED MODE (SPREAD, NAVIGATION, ZOOM/PAN)
  // ──────────────────────────────────────────────────────────────────────────
  describe('3. Paged Mode (Spread, Navigation, Zoom & Pan)', () => {
    beforeEach(() => {
      settingsSignal.value = {
        ...settingsSignal.value,
        readerMode: 'paged',
      };
    });

    it('renders 2-page Landscape spread and navigates across tunes with keyboard and tap zones', async () => {
      setViewportSize(1024, 768);
      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="landscape-spread"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-testid="pdf-page-canvas"]').length).toBe(2);

      // Right tap advances past 2-page chart-1 into chart-2 (Blue Bossa)
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      Object.defineProperty(stage, 'getBoundingClientRect', {
        value: () => ({ left: 0, top: 0, width: 1024, height: 768, right: 1024, bottom: 768 }),
      });
      stage
        .querySelector('[class*="stageCanvasArea"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 900, clientY: 300 }));
      await flushMicrotasks();

      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBe('chart-2');

      // ArrowLeft returns to chart-1
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(0);
    });

    it('supports Ctrl+wheel zoom and Reset Zoom pill', async () => {
      setViewportSize(600, 900); // Portrait 1-page
      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).toBeNull();

      // Ctrl+wheel zoom in
      const wheelEvent = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: -120,
      });
      Object.defineProperty(wheelEvent, 'ctrlKey', { value: true });
      stage.dispatchEvent(wheelEvent);
      await flushMicrotasks();

      const resetBtn = container.querySelector(
        '[data-testid="reset-zoom-btn"]',
      ) as HTMLButtonElement;
      expect(resetBtn).not.toBeNull();
      expect(resetBtn.textContent).toContain('1.6×');

      // Click Reset Zoom pill -> returns to 1x
      resetBtn.click();
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="reset-zoom-btn"]')).toBeNull();
    });

    it('supports 2-finger pinch zoom and 1-finger pan when zoomed in', async () => {
      setViewportSize(600, 900);
      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 600 });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 900 });

      const startT1 = { clientX: 250, clientY: 400 } as Touch;
      const startT2 = { clientX: 350, clientY: 400 } as Touch;
      stage.dispatchEvent(
        new TouchEvent('touchstart', { bubbles: true, touches: [startT1, startT2] }),
      );

      // Pinch outward 2x (distance 100 -> 200)
      const moveT1 = { clientX: 200, clientY: 400 } as Touch;
      const moveT2 = { clientX: 400, clientY: 400 } as Touch;
      stage.dispatchEvent(
        new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [moveT1, moveT2] }),
      );
      stage.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [] }));
      await flushMicrotasks();

      const resetBtn = container.querySelector('[data-testid="reset-zoom-btn"]');
      expect(resetBtn).not.toBeNull();
      expect(resetBtn?.textContent).toContain('2.0×');
      const zoomWrapper = container.querySelector(
        '[data-testid="zoom-pan-wrapper"]',
      ) as HTMLElement;
      expect(zoomWrapper.style.transform).toContain('scale(2)');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 4. OVERLAYS: EDITIONS, FIX PAGE, DRAWER, BOOK MODE, LABEL DOCK
  // ──────────────────────────────────────────────────────────────────────────
  describe('4. Overlays, Book Mode, Fix Page & Quick-Label Dock', () => {
    it('opens Editions modal with standalone siblings + fakebook scans (filtering missing pages)', async () => {
      render(<StageReaderV2 />, container);

      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();

      // Editions modal is NOT mounted while closed
      expect(container.querySelector('[data-testid="switch-edition-popover"]')).toBeNull();

      const editionBtn = container.querySelector(
        '[data-testid="edition-picker-button"]',
      ) as HTMLButtonElement;
      expect(editionBtn).not.toBeNull();
      editionBtn.click();
      await flushMicrotasks();

      const popover = container.querySelector('[data-testid="switch-edition-popover"]');
      expect(popover).not.toBeNull();

      // Song 1 has: Real Book Vol 1 · C, Real Book Vol 1 · Bb, and Autumn Leaves (Eb Lead)
      const rows = popover?.querySelectorAll('[data-testid^="variant-row-"]');
      expect(rows?.length).toBe(3);

      // Select standalone Eb chart
      const ebRow = popover?.querySelector(
        '[data-testid="variant-row-chart-1-eb"]',
      ) as HTMLButtonElement;
      ebRow.click();
      await flushMicrotasks();

      // Modal closes and HUD reflects Eb inst
      expect(container.querySelector('[data-testid="switch-edition-popover"]')).toBeNull();
      expect(
        container.querySelector('[data-testid="transposition-edition-btn"]')?.textContent,
      ).toContain('E♭ inst');
    });

    it('calibrates fakebook offset in Fix Page dock (nudge, persist, cancel, mark missing)', async () => {
      await db.charts.clear();
      await db.pdfFiles.clear();
      const fixtureChart = chartsSignal.value.find((c) => c.id === 'chart-1');
      const fixturePdf = pdfFilesSignal.value.find((p) => p.id === 'pdf-rb1-c');
      if (!fixtureChart || !fixturePdf) throw new Error('Fixtures required');
      await db.charts.put(fixtureChart);
      await db.pdfFiles.put(fixturePdf);
      const putPdfSpy = vi.spyOn(dbModule, 'putPdfFile');
      const putChartSpy = vi.spyOn(dbModule, 'putChart');

      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        fromBook: true,
      };

      render(<StageReaderV2 />, container);
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="fix-page-dock"]')).toBeNull();

      const fixBtn = container.querySelector(
        '[data-testid="fix-page-button"]',
      ) as HTMLButtonElement;
      fixBtn.click();
      await flushMicrotasks();

      const dock = container.querySelector('[data-testid="fix-page-dock"]') as HTMLElement;
      expect(dock).not.toBeNull();
      expect(dock.querySelector('[data-testid="fix-page-status"]')?.textContent).toContain(
        'Book p. 10 → PDF p. 10 (offset +0)',
      );

      // Nudge +1 twice -> PDF p. 12 (+2)
      (dock.querySelector('[data-testid="fix-page-plus-1"]') as HTMLButtonElement).click();
      (dock.querySelector('[data-testid="fix-page-plus-1"]') as HTMLButtonElement).click();
      await flushMicrotasks();
      expect(dock.querySelector('[data-testid="fix-page-status"]')?.textContent).toContain(
        'Book p. 10 → PDF p. 12 (offset +2)',
      );

      // Save for Entire Book
      (dock.querySelector('[data-testid="fix-page-entire-book"]') as HTMLButtonElement).click();
      await flushMicrotasks();

      expect(putPdfSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="fix-page-dock"]')).toBeNull();
      expect(putChartSpy).not.toHaveBeenCalled();

      // Re-open Fix Page and test Mark Missing
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();
      (container.querySelector('[data-testid="fix-page-button"]') as HTMLButtonElement).click();
      await flushMicrotasks();
      (
        container.querySelector('[data-testid="fix-page-mark-missing"]') as HTMLButtonElement
      ).click();
      await flushMicrotasks();

      expect(putPdfSpy).toHaveBeenCalledTimes(2);
      const updatedPdf = pdfFilesSignal.value.find((p) => p.id === 'pdf-rb1-c');
      expect(updatedPdf?.missingBookPages).toContain(10);
    });

    it('patches freshly read calibration rows in one transaction while preserving concurrent unrelated fields', async () => {
      const basePdf = pdfFilesSignal.value.find((p) => p.id === 'pdf-rb1-c');
      const baseChart = chartsSignal.value.find((c) => c.id === 'chart-1');
      if (!basePdf || !baseChart) throw new Error('Fixtures required');
      const seededPdf: PdfFile = {
        ...basePdf,
        filename: 'RealBook_C.pdf',
        aliases: ['old-alias'],
        projectIds: ['proj-old'],
        missingBookPages: [5],
      };
      const seededChart: Chart = {
        ...baseChart,
        label: 'Original label',
        tags: ['old'],
        projectIds: ['proj-old'],
        pdfStartPage: 10,
      };
      pdfFilesSignal.value = pdfFilesSignal.value.map((p) =>
        p.id === seededPdf.id ? seededPdf : p,
      );
      chartsSignal.value = chartsSignal.value.map((c) =>
        c.id === seededChart.id ? seededChart : c,
      );
      await db.charts.clear();
      await db.pdfFiles.clear();
      await db.pdfFiles.put(seededPdf);
      await db.charts.put(seededChart);

      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        fromBook: true,
      };
      render(<StageReaderV2 />, container);
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();
      (container.querySelector('[data-testid="fix-page-button"]') as HTMLButtonElement).click();
      await flushMicrotasks();
      (container.querySelector('[data-testid="fix-page-plus-1"]') as HTMLButtonElement).click();
      (container.querySelector('[data-testid="fix-page-plus-1"]') as HTMLButtonElement).click();
      await flushMicrotasks();

      await db.pdfFiles.put({
        ...seededPdf,
        filename: 'Renamed Concurrent.pdf',
        aliases: ['old-alias', 'new-alias'],
        projectIds: ['proj-new'],
      });
      await db.charts.put({
        ...seededChart,
        label: 'Concurrent label',
        tags: ['old', 'new'],
        projectIds: ['proj-new'],
      });

      (
        container.querySelector('[data-testid="fix-page-entire-book"]') as HTMLButtonElement
      ).click();
      await flushMicrotasks();

      const savedPdf = await db.pdfFiles.get('pdf-rb1-c');
      expect(savedPdf?.pageAnchors).toEqual([{ bookPage: 1, pdfPage: 3 }]);
      expect(savedPdf?.filename).toBe('Renamed Concurrent.pdf');
      expect(savedPdf?.aliases).toEqual(['old-alias', 'new-alias']);
      expect(savedPdf?.projectIds).toEqual(['proj-new']);
      expect(savedPdf?.missingBookPages).toEqual([5]);

      const savedChart = await db.charts.get('chart-1');
      expect(savedChart?.pdfStartPage).toBeUndefined();
      expect(savedChart?.label).toBe('Concurrent label');
      expect(savedChart?.tags).toEqual(['old', 'new']);
      expect(savedChart?.projectIds).toEqual(['proj-new']);
      expect(savedChart?.updatedAt).not.toBe(seededChart.updatedAt);
      expect(savedPdf?.updatedAt).toBe(savedChart?.updatedAt);
      expect(chartsSignal.value.find((c) => c.id === 'chart-1')).toEqual(savedChart);
      expect(pdfFilesSignal.value.find((p) => p.id === 'pdf-rb1-c')).toEqual(savedPdf);
    });

    it('rejects calibration without writes when the viewed scan inputs changed', async () => {
      await db.charts.clear();
      await db.pdfFiles.clear();
      const fixtureChart = chartsSignal.value.find((c) => c.id === 'chart-1');
      const fixturePdf = pdfFilesSignal.value.find((p) => p.id === 'pdf-rb1-c');
      if (!fixtureChart || !fixturePdf) throw new Error('Fixtures required');
      await db.charts.put(fixtureChart);
      await db.pdfFiles.put(fixturePdf);

      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        fromBook: true,
      };
      render(<StageReaderV2 />, container);
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();
      (container.querySelector('[data-testid="fix-page-button"]') as HTMLButtonElement).click();
      await flushMicrotasks();
      (container.querySelector('[data-testid="fix-page-plus-1"]') as HTMLButtonElement).click();
      await flushMicrotasks();

      await db.pdfFiles.put({ ...fixturePdf, pageCount: 120 });

      (
        container.querySelector('[data-testid="fix-page-entire-book"]') as HTMLButtonElement
      ).click();
      await flushMicrotasks();

      const savedPdf = await db.pdfFiles.get('pdf-rb1-c');
      expect(savedPdf?.pageCount).toBe(120);
      expect(savedPdf?.pageAnchors).toEqual([]);
      expect(savedPdf?.updatedAt).toBe(fixturePdf.updatedAt);
      const savedChart = await db.charts.get('chart-1');
      expect(savedChart).toEqual(fixtureChart);
      expect(pdfFilesSignal.value.find((p) => p.id === 'pdf-rb1-c')?.pageAnchors).toEqual([]);
      expect(container.querySelector('[data-testid="fix-page-dock"]')).not.toBeNull();
    });

    it('rejects stale chart inputs for song-only calibration without writes', async () => {
      await db.charts.clear();
      await db.pdfFiles.clear();
      const fixtureChart = chartsSignal.value.find((c) => c.id === 'chart-1');
      const fixturePdf = pdfFilesSignal.value.find((p) => p.id === 'pdf-rb1-c');
      if (!fixtureChart || !fixturePdf) throw new Error('Fixtures required');
      await db.charts.put(fixtureChart);
      await db.pdfFiles.put(fixturePdf);

      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        fromBook: true,
      };
      render(<StageReaderV2 />, container);
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();
      (container.querySelector('[data-testid="fix-page-button"]') as HTMLButtonElement).click();
      await flushMicrotasks();
      (container.querySelector('[data-testid="fix-page-plus-1"]') as HTMLButtonElement).click();
      await flushMicrotasks();

      await db.charts.put({ ...fixtureChart, bookPage: 11 });

      (container.querySelector('[data-testid="fix-page-song-only"]') as HTMLButtonElement).click();
      await flushMicrotasks();

      const savedChart = await db.charts.get('chart-1');
      expect(savedChart).toEqual({ ...fixtureChart, bookPage: 11 });
      expect(savedChart?.pdfStartPage).toBeUndefined();
      expect(chartsSignal.value.find((c) => c.id === 'chart-1')?.pdfStartPage).toBeUndefined();
      expect(container.querySelector('[data-testid="fix-page-dock"]')).not.toBeNull();
    });

    it('mounts Setlist/Audible Drawer only when open, searches Setlist vs Library, and opens/returns from Audible', async () => {
      render(<StageReaderV2 />, container);
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1000 });
      const scrollToSpy = vi.fn((options: ScrollToOptions) => {
        if (typeof options.left === 'number') scroller.scrollLeft = options.left;
      });
      scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

      // Return must preserve the exact item and page, not merely the setlist source.
      for (let step = 0; step < 3; step++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
        await flushMicrotasks();
      }
      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBe('chart-2');
      expect(scrollToSpy).toHaveBeenCalledTimes(3);
      expect(container.querySelector('[data-testid="setlist-drawer"]')).toBeNull();

      // Open HUD -> Search button
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();
      (container.querySelector('[data-testid="search-button"]') as HTMLButtonElement).click();
      await flushMicrotasks();

      const drawer = container.querySelector('[data-testid="setlist-drawer"]');
      expect(drawer).not.toBeNull();

      // Search for library-only song "Stella"
      const input = drawer?.querySelector(
        '[data-testid="stage-drawer-search"]',
      ) as HTMLInputElement;
      input.value = 'Stella';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 160));

      expect(drawer?.textContent).toContain('Full Library');
      expect(drawer?.textContent).toContain('Stella By Starlight');

      // Click Stella to open as Audible
      const stellaBtn = Array.from(drawer?.querySelectorAll('button') ?? []).find((b) =>
        b.textContent?.includes('Stella By Starlight'),
      ) as HTMLButtonElement;
      stellaBtn.click();
      await flushMicrotasks();

      expect(readerState.value.audibleChartId).toBe('chart-4-lib');
      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBe('chart-2');
      expect(container.querySelector('[data-testid="setlist-drawer"]')).toBeNull();

      // Return to setlist pill is visible in HUD
      const returnBtn = container.querySelector(
        '[data-testid="return-to-setlist"]',
      ) as HTMLButtonElement;
      expect(returnBtn).not.toBeNull();
      returnBtn.click();
      await flushMicrotasks();
      expect(readerState.value.audibleChartId).toBeNull();
      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBe('chart-2');
      expect(scroller.scrollLeft).toBeCloseTo(3 * 500.5, 0);
      expect(container.querySelector('[data-testid="stage-hud"]')?.textContent).toContain(
        'Blue Bossa',
      );
    });

    it('steps across Book Mode adjacent charts at boundaries', async () => {
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
      };
      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // chart-1 has 2 pages (slides 0 and 1). Step to slide 1, then past end -> switches to chart-2!
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLDivElement;
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1000 });
      const stepPx = (1000 - 16 - 8) / 2 + 8;
      scroller.scrollLeft = Math.round(stepPx * 1);

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();

      expect(readerState.value.chartId).toBe('chart-2');
    });

    it('mounts Quick-Label Dock only when open, sets key with auto-advance, and toggles tags', async () => {
      const putChartSpy = vi.spyOn(dbModule, 'putChart').mockResolvedValue('chart-1');
      const putSongSpy = vi.spyOn(dbModule, 'putSong').mockResolvedValue('song-1');

      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        queueChartIds: ['chart-1', 'chart-2', 'chart-3-chord', 'chart-4-lib'],
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="quick-label-dock"]')).toBeNull();

      // Press 'l' to toggle Quick-Label Dock
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l' }));
      await flushMicrotasks();

      const dock = container.querySelector('[data-testid="quick-label-dock"]') as HTMLElement;
      expect(dock).not.toBeNull();
      expect(dock.querySelector('[data-testid="label-dock-progress"]')?.textContent).toBe('1 / 4');

      // Toggle 'swing' tag on song-1
      (dock.querySelector('[data-testid="label-tag-chip-swing"]') as HTMLButtonElement).click();
      await flushMicrotasks();
      expect(putSongSpy).toHaveBeenCalledTimes(1);
      expect(songsSignal.value.find((s) => s.id === 'song-1')?.tags).toContain('swing');

      // Enable Auto-next, then set key to F (pc 5) -> saves chart and auto-advances to item 2 (Blue Bossa)
      (dock.querySelector('[data-testid="label-auto-advance-toggle"]') as HTMLInputElement).click();
      await flushMicrotasks();
      (dock.querySelector('[data-testid="label-key-btn-5"]') as HTMLButtonElement).click();
      await flushMicrotasks();

      expect(putChartSpy).toHaveBeenCalledTimes(1);
      expect(chartsSignal.value.find((c) => c.id === 'chart-1')?.key?.display).toBe('Fm');
      expect(dock.querySelector('[data-testid="label-dock-progress"]')?.textContent).toBe('2 / 4');
    });

    it.each(['paged', 'horizontal'] as const)(
      'Quick Label resolves standalone Bb override and Eb PDF fallback in $readerMode flow without leaking writes',
      async (readerMode) => {
        const f = makeBaseFixtures();
        const chart = (
          id: string,
          songId: string,
          pdfId: string,
          extra: Partial<Chart> = {},
        ): Chart => ({
          ...f.chart1Standalone,
          id,
          songId,
          pdfId,
          label: undefined,
          writtenFor: undefined,
          key: undefined,
          pageCount: 1,
          ...extra,
        });
        const charts = [
          chart('chart-q-c-start', f.song1.id, f.pdfC.id),
          chart('chart-q-c-skip', f.song2.id, f.pdfC.id, {
            key: { pitchClass: 0, display: 'C', quality: 'maj' },
          }),
          chart('chart-q-bb', f.song3.id, f.pdfC.id, { writtenFor: 'Bb' }),
          chart('chart-q-eb', f.song4.id, f.pdfStandalone.id),
        ];
        const [, , targetChart, fallbackChart] = charts;
        const putChartSpy = vi.spyOn(dbModule, 'putChart').mockResolvedValue(targetChart.id);

        booksSignal.value = [];
        pdfFilesSignal.value = [f.pdfC, f.pdfStandalone];
        songsSignal.value = [f.song1, f.song2, f.song3, f.song4];
        chartsSignal.value = charts;
        setlistsSignal.value = [];
        settingsSignal.value = {
          ...settingsSignal.value,
          activeInstrument: 'C',
          readerMode,
          landscapeTurnStep: 1,
          landscapeSpreadStep: 2,
        };
        openQueueInReader(
          charts.map((c) => c.id),
          { openLabelDock: true },
        );

        render(<StageReaderV2 />, container);
        await flushMicrotasks();
        const stage = container.querySelector(
          '[data-testid="stage-reader-container"]',
        ) as HTMLElement;
        stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await flushMicrotasks();

        const dock = container.querySelector('[data-testid="quick-label-dock"]') as HTMLElement;
        expect(dock.querySelector('[data-testid="label-dock-progress"]')?.textContent).toBe(
          '1 / 4',
        );
        (
          dock.querySelector('[data-testid="label-skip-with-key-toggle"]') as HTMLInputElement
        ).click();
        await flushMicrotasks();
        (dock.querySelector('[data-testid="label-next-btn"]') as HTMLButtonElement).click();
        await flushMicrotasks();
        expect(readerState.value.chartId).toBe(targetChart.id);

        const expectInstrumentUi = async (
          chartId: string,
          instrument: InstrumentTransposition,
        ): Promise<void> => {
          const trigger = container.querySelector(
            '[data-testid="transposition-edition-btn"]',
          ) as HTMLButtonElement;
          expect(trigger.getAttribute('aria-label')).toContain(INSTRUMENT_LONG_LABELS[instrument]);
          expect(trigger.textContent).toContain(INSTRUMENT_SHORT_LABELS[instrument]);

          const currentDock = container.querySelector(
            '[data-testid="quick-label-dock"]',
          ) as HTMLElement;
          const pressed = INSTRUMENT_OPTIONS.filter(
            (option) =>
              currentDock
                .querySelector(`[data-testid="label-inst-btn-${option}"]`)
                ?.getAttribute('aria-pressed') === 'true',
          );
          expect(pressed).toEqual([instrument]);

          trigger.click();
          await flushMicrotasks();
          const activeRow = container.querySelector(
            `[data-testid="variant-row-${chartId}"]`,
          ) as HTMLButtonElement;
          expect(activeRow.dataset.variantWrittenFor).toBe(instrument);
          expect(activeRow.textContent).toContain('Active');

          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await flushMicrotasks();
        };

        await expectInstrumentUi(targetChart.id, 'Bb');

        (container.querySelector('[data-testid="label-inst-btn-C"]') as HTMLButtonElement).click();
        await flushMicrotasks();
        expect(putChartSpy).toHaveBeenCalledTimes(1);
        expect(putChartSpy.mock.calls[0]?.[0]).toMatchObject({
          id: targetChart.id,
          writtenFor: 'C',
        });
        expect(
          chartsSignal.value.find((c) => c.id === fallbackChart.id)?.writtenFor,
        ).toBeUndefined();

        (container.querySelector('[data-testid="label-next-btn"]') as HTMLButtonElement).click();
        await flushMicrotasks();
        expect(readerState.value.chartId).toBe(fallbackChart.id);
        await expectInstrumentUi(fallbackChart.id, 'Eb');
        expect(putChartSpy).toHaveBeenCalledTimes(1);
      },
    );

    it('hides Fix Page and Label in Setlist and Audible modes, and blocks L shortcut', async () => {
      // 1. Setlist mode (default in beforeEach)
      render(<StageReaderV2 />, container);
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="fix-page-button"]')).toBeNull();
      expect(container.querySelector('[data-testid="label-dock-toggle-btn"]')).toBeNull();

      // Pressing L in Setlist mode must NOT open Quick-Label Dock
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l' }));
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="quick-label-dock"]')).toBeNull();

      // 2. Audible mode (from a Setlist, even if audible chart is in a fakebook)
      readerState.value = {
        ...readerState.value,
        audibleChartId: 'chart-4-lib',
      };
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="fix-page-button"]')).toBeNull();
      expect(container.querySelector('[data-testid="label-dock-toggle-btn"]')).toBeNull();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'L' }));
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="quick-label-dock"]')).toBeNull();
    });

    it('shows Fix Page only when opened from a Book (fromBook: true) and shows Label in Library/Queue modes', async () => {
      // 1. Opened from All Charts (fromBook is undefined) -> Fix Page hidden, Label shown
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
      };
      render(<StageReaderV2 />, container);
      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      scroller.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }),
      );
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="fix-page-button"]')).toBeNull();
      expect(container.querySelector('[data-testid="label-dock-toggle-btn"]')).not.toBeNull();

      // 2. Opened from a specific Book (fromBook: true) -> both Fix Page and Label shown
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        fromBook: true,
      };
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="fix-page-button"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="label-dock-toggle-btn"]')).not.toBeNull();

      // 3. Opened in Quick-Label Queue mode -> Fix Page hidden, Label shown
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        queueChartIds: ['chart-1', 'chart-2'],
      };
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="fix-page-button"]')).toBeNull();
      expect(container.querySelector('[data-testid="label-dock-toggle-btn"]')).not.toBeNull();
    });

    it('opens a chord chart in chordChart.preferredKey and persists a new default via Set as Default', async () => {
      const putChartSpy = vi.spyOn(dbModule, 'putChart').mockResolvedValue('chart-3-chord');

      chartsSignal.value = chartsSignal.value.map((c) =>
        c.id === 'chart-3-chord' && c.chordChart
          ? {
              ...c,
              key: { pitchClass: 0, display: 'C', quality: 'maj' },
              chordChart: {
                ...c.chordChart,
                preferredKey: { pitchClass: 5, display: 'F', quality: 'maj' },
              },
            }
          : c,
      );

      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-3-chord',
        audibleChartId: null,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Reveal HUD by clicking center of stage
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();

      const keyBtn = container.querySelector('[data-testid="chord-key-btn"]') as HTMLButtonElement;
      expect(keyBtn).not.toBeNull();
      expect(keyBtn.textContent).toContain('F');

      // Open key popover -> Set as Default should not be visible yet (matches preferredKey)
      keyBtn.click();
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="chord-key-set-default-btn"]')).toBeNull();

      // Transpose live to Eb -> Set as Default appears
      const ebBtn = container.querySelector(
        '[data-testid="chord-key-option-Eb"]',
      ) as HTMLButtonElement;
      ebBtn.click();
      await flushMicrotasks();

      const setDefaultBtn = container.querySelector(
        '[data-testid="chord-key-set-default-btn"]',
      ) as HTMLButtonElement;
      expect(setDefaultBtn).not.toBeNull();

      // Click Set as Default -> persists chordChart.preferredKey while keeping chart.key untouched
      setDefaultBtn.click();
      await flushMicrotasks();

      expect(putChartSpy).toHaveBeenCalledTimes(1);
      const savedChart = chartsSignal.value.find((c) => c.id === 'chart-3-chord');
      expect(savedChart?.key?.display).toBe('C');
      expect(savedChart?.chordChart?.preferredKey?.display).toBe('Eb');
      expect(container.textContent).toContain('Saved default key: Eb');
    });

    it('Escape closes quick-label-dock (even from HUD or input) before closing the reader', async () => {
      activeView.value = 'reader';
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        fromBook: true,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Reveal HUD
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();

      // Open Quick-Label Dock via HUD button
      const labelBtn = container.querySelector(
        '[data-testid="label-dock-toggle-btn"]',
      ) as HTMLButtonElement;
      expect(labelBtn).not.toBeNull();
      labelBtn.click();
      await flushMicrotasks();

      const dock = container.querySelector('[data-testid="quick-label-dock"]');
      expect(dock).not.toBeNull();

      // Pressing Escape from inside an input in quick-label-dock closes the dock, NOT the reader
      const dockInput = dock?.querySelector('input') as HTMLInputElement | null;
      expect(dockInput).not.toBeNull();
      dockInput?.focus();
      dockInput?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="quick-label-dock"]')).toBeNull();
      expect(activeView.value).toBe('reader');

      // Pressing Escape again closes the reader
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushMicrotasks();
      expect(activeView.value).toBe('library');
    });

    it('Escape closes chord-key-popover (even when dispatched from HUD button) before closing the reader', async () => {
      activeView.value = 'reader';
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-3-chord',
        audibleChartId: null,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Reveal HUD
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();

      const keyBtn = container.querySelector('[data-testid="chord-key-btn"]') as HTMLButtonElement;
      expect(keyBtn).not.toBeNull();
      keyBtn.click();
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="chord-key-popover"]')).not.toBeNull();

      // Pressing Escape from the HUD button closes chord-key-popover, NOT the reader
      keyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="chord-key-popover"]')).toBeNull();
      expect(activeView.value).toBe('reader');

      // Pressing Escape again closes the reader
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flushMicrotasks();
      expect(activeView.value).toBe('library');
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // 5. CONTEXT-AWARE QUEUE & LARGE-QUEUE RIBBON VIRTUALIZATION
  // ──────────────────────────────────────────────────────────────────────────
  describe('5. Context-Aware Queue & Large-Queue Ribbon Virtualization', () => {
    it('virtualizes StageRibbonViewport DOM nodes for > 200-chart queues (<= 60 mounted slides)', async () => {
      const bulkSongs: Song[] = [];
      const bulkCharts: Chart[] = [];
      const queueIds: string[] = [];

      for (let i = 0; i < 220; i++) {
        const songId = `q-song-${i}`;
        const chartId = `q-chart-${i}`;
        bulkSongs.push({
          id: songId,
          title: `Queue Tune ${i}`,
          normalizedTitle: `queue tune ${i}`,
          aliases: [],
          tags: [],
          updatedAt: 1,
        });
        bulkCharts.push({
          id: chartId,
          songId,
          pdfId: 'pdf-1',
          pdfStartPage: 1,
          pageCount: 1,
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: 1,
        });
        queueIds.push(chartId);
      }

      songsSignal.value = bulkSongs;
      chartsSignal.value = bulkCharts;
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'horizontal' };
      activeView.value = 'reader';
      readerState.value = {
        setlistId: null,
        itemIndex: 50,
        chartId: 'q-chart-50',
        audibleChartId: null,
        queueChartIds: queueIds,
        queueId: 'q-large-test',
        queueLabel: 'All Charts',
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      const mountedSlides = container.querySelectorAll('[data-reel-slide-index]');
      expect(mountedSlides.length).toBeGreaterThan(0);
      expect(mountedSlides.length).toBeLessThanOrEqual(60);

      // True slide indices are preserved on mounted slides
      const indices = Array.from(mountedSlides).map((el) =>
        Number(el.getAttribute('data-reel-slide-index')),
      );
      expect(indices).toContain(50);
    });

    it('renders Current Queue and queueLabel in StageDrawer and supports advancing to next queue tune', async () => {
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'paged' };
      activeView.value = 'reader';
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        queueChartIds: ['chart-1', 'chart-2'],
        queueId: 'q-drawer-test',
        queueLabel: 'All Charts · "Blue"',
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Reveal HUD
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();

      // Open drawer via Setlist/Queue button
      const drawerBtn = container.querySelector(
        '[data-testid="setlist-button"]',
      ) as HTMLButtonElement;
      expect(drawerBtn).not.toBeNull();
      expect(drawerBtn.textContent).toContain('Search (1/2)');
      drawerBtn.click();
      await flushMicrotasks();

      const drawer = container.querySelector('[data-testid="setlist-drawer"]') as HTMLElement;
      expect(drawer).not.toBeNull();
      expect(drawer.textContent).toContain('All Charts · "Blue"');
      expect(drawer.textContent).toContain('Current Queue');
      expect(drawer.textContent).toContain('Blue Bossa');

      // Close drawer and advance to next tune in queue via ArrowRight
      const closeBtn = container.querySelector(
        '[data-testid="stage-drawer-close-btn"]',
      ) as HTMLButtonElement;
      closeBtn.click();
      await flushMicrotasks();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();

      expect(readerState.value.itemIndex).toBe(1);
      expect(readerState.value.chartId).toBe('chart-2');
    });

    it('formats contextual queue HUD labels for Library, Search, and Book/Project queues', async () => {
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'paged' };
      activeView.value = 'reader';

      // 1. Unset queueLabel -> Library (1/2)
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        queueChartIds: ['chart-1', 'chart-2'],
        queueId: 'q-lib',
      };
      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Reveal HUD
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="setlist-button"]')?.textContent).toContain(
        'Library (1/2)',
      );

      // 2. Search filter queueLabel -> Search (1/2)
      readerState.value = {
        ...readerState.value,
        queueLabel: 'Library · "jazz"',
      };
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="setlist-button"]')?.textContent).toContain(
        'Search (1/2)',
      );

      // 3. Book/Project queueLabel -> Real Book (1/2)
      readerState.value = {
        ...readerState.value,
        queueLabel: 'Real Book',
      };
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="setlist-button"]')?.textContent).toContain(
        'Real Book (1/2)',
      );
    });

    it('preserves Fix Page button for Book queues (fromBook: true) and switches editions via Edition Picker in Queue Mode', async () => {
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'paged' };
      activeView.value = 'reader';
      readerState.value = {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
        queueChartIds: ['chart-1', 'chart-2'],
        queueId: 'q-book-editions-test',
        queueLabel: 'Real Book Vol 1',
        fromBook: true,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Reveal HUD
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();

      // Fix Page button MUST be available when opened from a Book queue
      expect(container.querySelector('[data-testid="fix-page-button"]')).not.toBeNull();

      // Edition Picker MUST switch active chart variant in Queue Mode
      const editionBtn = container.querySelector(
        '[data-testid="edition-picker-button"]',
      ) as HTMLButtonElement;
      expect(editionBtn).not.toBeNull();
      editionBtn.click();
      await flushMicrotasks();

      const variantItems = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid^="variant-row-"]'),
      );
      const ebOption = variantItems.find((btn) =>
        btn.textContent?.includes('Autumn Leaves (Eb Lead)'),
      );
      expect(ebOption).toBeDefined();
      ebOption?.click();
      await flushMicrotasks();

      // Now active edition is standalone pdf-stand-1 (not fakebook), so Fix Page hides and Eb badge shows
      expect(container.querySelector('[data-testid="fix-page-button"]')).toBeNull();
      expect(container.textContent).toContain('Eb');
    });
  });

  describe('Vertical Scroll Mode', () => {
    it('buildVerticalRows pairs consecutive 1-page charts, starts multi-page PDF charts on left column, and keeps sections/placeholders full-width', () => {
      const pdfSingleA: ReelSlide = {
        id: 's-a',
        kind: 'pdf-pages',
        setlistItemIndex: 0,
        chartId: 'c-a',
        pdfId: 'p-a',
        pdfPages: [1],
        pageOffset: 0,
        totalChartPages: 1,
        title: 'Tune A',
      };
      const pdfSingleB: ReelSlide = {
        id: 's-b',
        kind: 'pdf-pages',
        setlistItemIndex: 1,
        chartId: 'c-b',
        pdfId: 'p-b',
        pdfPages: [1],
        pageOffset: 0,
        totalChartPages: 1,
        title: 'Tune B',
      };
      const pdfSingleC: ReelSlide = {
        id: 's-c',
        kind: 'pdf-pages',
        setlistItemIndex: 2,
        chartId: 'c-c',
        pdfId: 'p-c',
        pdfPages: [1],
        pageOffset: 0,
        totalChartPages: 1,
        title: 'Tune C',
      };
      const pdfMulti1: ReelSlide = {
        id: 's-m1',
        kind: 'pdf-pages',
        setlistItemIndex: 3,
        chartId: 'c-m',
        pdfId: 'p-m',
        pdfPages: [1],
        pageOffset: 0,
        totalChartPages: 2,
        title: 'Multi Tune',
      };
      const pdfMulti2: ReelSlide = {
        id: 's-m2',
        kind: 'pdf-pages',
        setlistItemIndex: 3,
        chartId: 'c-m',
        pdfId: 'p-m',
        pdfPages: [2],
        pageOffset: 1,
        totalChartPages: 2,
        title: 'Multi Tune',
      };
      const sectionSlide: ReelSlide = {
        id: 's-sec',
        kind: 'section',
        setlistItemIndex: 4,
        pageOffset: 0,
        title: 'Set 2',
      };
      const placeholderSlide: ReelSlide = {
        id: 's-ph',
        kind: 'placeholder',
        setlistItemIndex: 5,
        pageOffset: 0,
        title: 'By Ear',
      };

      const slides = [
        pdfSingleA,
        pdfSingleB,
        pdfSingleC,
        pdfMulti1,
        pdfMulti2,
        sectionSlide,
        placeholderSlide,
      ];

      // Portrait (1-up): every slide is its own full-width row
      const portrait = buildVerticalRows(slides, false);
      expect(portrait.rows).toEqual([
        { rowIndex: 0, slideIndices: [0], fullWidth: true },
        { rowIndex: 1, slideIndices: [1], fullWidth: true },
        { rowIndex: 2, slideIndices: [2], fullWidth: true },
        { rowIndex: 3, slideIndices: [3], fullWidth: true },
        { rowIndex: 4, slideIndices: [4], fullWidth: true },
        { rowIndex: 5, slideIndices: [5], fullWidth: true },
        { rowIndex: 6, slideIndices: [6], fullWidth: true },
      ]);
      expect(portrait.rowIndexBySlide).toEqual([0, 1, 2, 3, 4, 5, 6]);

      // Landscape (2-up):
      // Row 0: [0, 1] (two 1-page charts paired)
      // Row 1: [2] (1-page chart left alone because slide 3 is start of a 2-page PDF chart!)
      // Row 2: [3, 4] (pages 1 & 2 of Multi Tune side-by-side)
      // Row 3: [5] (section full-width)
      // Row 4: [6] (placeholder full-width)
      const landscape = buildVerticalRows(slides, true);
      expect(landscape.rows).toEqual([
        { rowIndex: 0, slideIndices: [0, 1], fullWidth: false },
        { rowIndex: 1, slideIndices: [2], fullWidth: false },
        { rowIndex: 2, slideIndices: [3, 4], fullWidth: false },
        { rowIndex: 3, slideIndices: [5], fullWidth: true },
        { rowIndex: 4, slideIndices: [6], fullWidth: true },
      ]);
      expect(landscape.rowIndexBySlide).toEqual([0, 0, 1, 2, 2, 3, 4]);
    });

    it('renders vertical-scroll-container and uses top-30% (Prev), bottom-30% (Next), and center-40% (Toggle HUD) tap zones', async () => {
      setViewportSize(768, 1024); // Portrait so each page is its own vertical row
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'vertical' };
      activeView.value = 'reader';
      readerState.value = {
        setlistId: 'setlist-1',
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      const verticalContainer = container.querySelector(
        '[data-testid="vertical-scroll-container"]',
      ) as HTMLElement;
      expect(verticalContainer).not.toBeNull();
      expect(verticalContainer.getAttribute('data-ribbon-axis')).toBe('vertical');

      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;

      // Center 40% tap EVEN near left edge (clientX = 20, clientY = 500 -> yRatio ~ 0.49) toggles HUD
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 20, clientY: 500 }));
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="stage-hud"]')).not.toBeNull();

      // Dismiss HUD via center tap (offset Y by 60px to avoid double-click zoom threshold)
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 20, clientY: 560 }));
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="stage-hud"]')).toBeNull();

      // Bottom 30% tap (clientY = 900 -> yRatio ~ 0.88) advances to next page/row
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 384, clientY: 900 }));
      await flushMicrotasks();
      // Slide 0 -> Slide 1 (still chart-1 page 2)
      const scrollSpy = vi.fn();
      verticalContainer.scrollTo = scrollSpy;
      // Offset X by > 40px so rapid tap doesn't trigger double-click zoom
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 450, clientY: 900 }));
      await flushMicrotasks();
      // Slide 1 -> Slide 2 (itemIndex 1: chart-2)
      expect(readerState.value.itemIndex).toBe(1);

      // Top 30% tap (clientY = 100 -> yRatio ~ 0.098) goes back to previous row
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 384, clientY: 100 }));
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(0);
    });

    it('HUD reader-mode-toggle cycles Horizontal -> Vertical -> Paged -> Horizontal', async () => {
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'horizontal' };
      activeView.value = 'reader';
      readerState.value = {
        setlistId: 'setlist-1',
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 380 }));
      await flushMicrotasks();

      const clickReaderModeToggle = async () => {
        if (!container.querySelector('[data-testid="hud-reader-mode-toggle"]')) {
          const moreBtn = container.querySelector(
            '[data-testid="hud-mobile-more-btn"]',
          ) as HTMLButtonElement | null;
          moreBtn?.click();
          await flushMicrotasks();
        }
        const btn = container.querySelector(
          '[data-testid="hud-reader-mode-toggle"]',
        ) as HTMLButtonElement | null;
        expect(btn).not.toBeNull();
        btn?.click();
        await flushMicrotasks();
      };

      await clickReaderModeToggle();
      expect(settingsSignal.value.readerMode).toBe('vertical');
      expect(container.querySelector('[data-testid="vertical-scroll-container"]')).not.toBeNull();

      await clickReaderModeToggle();
      expect(settingsSignal.value.readerMode).toBe('paged');
      expect(container.querySelector('[data-testid="vertical-scroll-container"]')).toBeNull();
      expect(container.querySelector('[data-testid="horizontal-scroll-container"]')).toBeNull();

      await clickReaderModeToggle();
      expect(settingsSignal.value.readerMode).toBe('horizontal');
      expect(container.querySelector('[data-testid="horizontal-scroll-container"]')).not.toBeNull();
    });

    it('horizontal swipe left/right in Vertical Scroll mode jumps directly to next/previous tune in setlist', async () => {
      setViewportSize(768, 1024);
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'vertical' };
      activeView.value = 'reader';
      readerState.value = {
        setlistId: 'setlist-1',
        itemIndex: 0, // chart-1 has 2 pages!
        chartId: 'chart-1',
        audibleChartId: null,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;

      // Swipe left (dx = -120, dy = 5) from page 1 of chart-1 -> jumps straight to itemIndex 1 (chart-2)
      stage.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          touches: [{ clientX: 500, clientY: 500 } as Touch],
        }),
      );
      stage.dispatchEvent(
        new TouchEvent('touchend', {
          bubbles: true,
          touches: [],
          changedTouches: [{ clientX: 380, clientY: 505 } as Touch],
        }),
      );
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(1);

      // Swipe right (dx = +120, dy = 5) -> jumps straight back to itemIndex 0 (chart-1)
      stage.dispatchEvent(
        new TouchEvent('touchstart', {
          bubbles: true,
          touches: [{ clientX: 300, clientY: 500 } as Touch],
        }),
      );
      stage.dispatchEvent(
        new TouchEvent('touchend', {
          bubbles: true,
          touches: [],
          changedTouches: [{ clientX: 420, clientY: 505 } as Touch],
        }),
      );
      await flushMicrotasks();
      expect(readerState.value.itemIndex).toBe(0);
    });

    it('computeHystereticSlideIndex prevents 0.50 midpoint bounce across 4.48 -> 4.59 -> 4.52 -> 4.49', () => {
      let idx = 4;
      idx = computeHystereticSlideIndex(4.48, idx, 10);
      expect(idx).toBe(4);
      idx = computeHystereticSlideIndex(4.59, idx, 10);
      expect(idx).toBe(5);
      idx = computeHystereticSlideIndex(4.52, idx, 10);
      expect(idx).toBe(5);
      idx = computeHystereticSlideIndex(4.49, idx, 10);
      expect(idx).toBe(5);
    });

    it('ignores intermediate smooth-scroll frames during scrollToSlide(1, "smooth") so activeSlideIndex does not revert to 0', async () => {
      setViewportSize(768, 1024);
      settingsSignal.value = { ...settingsSignal.value, readerMode: 'horizontal' };
      activeView.value = 'reader';
      readerState.value = {
        setlistId: 'setlist-1',
        itemIndex: 1,
        chartId: 'chart-2',
        audibleChartId: null,
      };

      render(<StageReaderV2 />, container);
      await flushMicrotasks();

      // Reveal HUD so setlist-button ("Setlist (2/4)" -> "Setlist (3/4)") is mounted
      const stage = container.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();

      const scroller = container.querySelector(
        '[data-testid="horizontal-scroll-container"]',
      ) as HTMLElement;
      expect(scroller).not.toBeNull();
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 1024 });
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 768 });
      let currentScrollLeft = 2050;
      Object.defineProperty(scroller, 'scrollLeft', {
        configurable: true,
        get: () => currentScrollLeft,
        set: (v: number) => {
          currentScrollLeft = v;
        },
      });
      const scrollToSpy = vi.fn();
      scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

      // Trigger smooth navigation to next slide (slide index 3)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      await flushMicrotasks();

      expect(scrollToSpy).toHaveBeenCalledWith(
        expect.objectContaining({ left: 3075, behavior: 'smooth' }),
      );
      expect(container.querySelector('[data-testid="setlist-button"]')?.textContent).toContain(
        'Setlist (2/4)',
      );

      // Simulate early smooth-scroll frame at scrollLeft = 120 (slide 0, well before 50% midpoint)
      currentScrollLeft = 120;
      scroller.dispatchEvent(new Event('scroll'));
      await flushMicrotasks();

      // Must NOT revert back to slide 0 ("Setlist (1/4)")
      expect(container.querySelector('[data-testid="setlist-button"]')?.textContent).toContain(
        'Setlist (2/4)',
      );
    });
  });
});

describe('StageReaderV2 — Add to Setlist curation', () => {
  let curationContainer: HTMLDivElement;

  const renderReader = async (state: Partial<typeof readerState.value> = {}): Promise<void> => {
    render(null, curationContainer);
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-1',
      audibleChartId: null,
      ...state,
    };
    render(<StageReaderV2 />, curationContainer);
    await flushMicrotasks();
  };

  const ensureHudVisible = async (): Promise<void> => {
    if (!curationContainer.querySelector('[data-testid="stage-hud"]')) {
      const stage = curationContainer.querySelector(
        '[data-testid="stage-reader-container"]',
      ) as HTMLElement;
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 500, clientY: 300 }));
      await flushMicrotasks();
    }
  };

  const openOverflowMenu = async (): Promise<void> => {
    await ensureHudVisible();
    if (!curationContainer.querySelector('[data-testid="hud-mobile-more-menu"]')) {
      const more = curationContainer.querySelector(
        '[data-testid="hud-mobile-more-btn"]',
      ) as HTMLButtonElement | null;
      expect(more).not.toBeNull();
      more?.click();
      await flushMicrotasks();
    }
  };

  const findAddMenuItem = (): HTMLButtonElement | undefined =>
    Array.from(curationContainer.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.trim() === 'Add to Setlist',
    );

  const openChooser = async (): Promise<HTMLDialogElement> => {
    await openOverflowMenu();
    const menuItem = findAddMenuItem();
    expect(menuItem).toBeDefined();
    menuItem?.click();
    await flushMicrotasks();
    const dialog = curationContainer.querySelector('dialog');
    expect(dialog).not.toBeNull();
    return dialog as HTMLDialogElement;
  };

  const selectDestination = async (dialog: HTMLElement, name: string): Promise<void> => {
    const destination = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes(name),
    );
    expect(destination).toBeDefined();
    destination?.click();
    await flushMicrotasks();
  };

  const confirmAddButton = (dialog: HTMLElement): HTMLButtonElement => {
    const button = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button')).find(
      (candidate) => candidate.textContent?.includes('Add Chart'),
    );
    expect(button).toBeDefined();
    return button as HTMLButtonElement;
  };

  beforeEach(async () => {
    curationContainer = document.createElement('div');
    document.body.appendChild(curationContainer);
    setViewportSize(1024, 768);
    await db.libraryControl.clear();
    await db.setlists.clear();
    await db.charts.clear();

    const f = makeBaseFixtures();
    booksSignal.value = [f.book1];
    pdfFilesSignal.value = [f.pdfC, f.pdfBb, f.pdfStandalone];
    songsSignal.value = [f.song1, f.song2, f.song3, f.song4];
    chartsSignal.value = [
      f.chart1,
      f.chart1Standalone,
      f.chart2,
      f.chart3Chord,
      f.chart4LibraryOnly,
    ];
    projectsSignal.value = [];
    setlistsSignal.value = [f.setlist];
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
      readerMode: 'horizontal',
      landscapeTurnStep: 1,
      landscapeSpreadStep: 2,
      autoCropMargins: false,
      cueRotateForMultiPage: true,
    };
    readerState.value = {
      setlistId: null,
      itemIndex: 0,
      chartId: 'chart-1',
      audibleChartId: null,
    };
    activeView.value = 'reader';
  });

  afterEach(async () => {
    render(null, curationContainer);
    curationContainer.remove();
    await db.setlists.clear();
    await db.charts.clear();
    await db.libraryControl.clear();
    vi.restoreAllMocks();
  });

  it('offers Add to Setlist while browsing Library and Book/Project queues', async () => {
    await renderReader({ setlistId: null, chartId: 'chart-1' });
    await openOverflowMenu();
    expect(findAddMenuItem()).toBeDefined();

    await renderReader({
      setlistId: null,
      chartId: 'chart-1',
      fromBook: true,
      originProjectId: 'proj-1',
      queueChartIds: ['chart-1', 'chart-2'],
      queueId: 'queue-book',
      queueLabel: 'Real Book Vol 1',
    });
    const dialog = await openChooser();
    expect(dialog.querySelector('header p')?.textContent).toContain(
      'Autumn Leaves · Real Book Vol 1 · C · RealBook_C.pdf · Gm',
    );
  });

  it('shows duplicate destinations by contents and update time, numbering only unresolved ties', async () => {
    const setlist = { ...makeBaseFixtures().setlist, projectId: 'proj-1' };
    projectsSignal.value = [{ id: 'proj-1', name: 'Quartet', color: '#3b82f6' }];
    const updatedAt = new Date(2026, 5, 14, 19).getTime();
    const chartItem = { id: 'slot-1', kind: 'chart', chartId: 'chart-1' } as const;
    setlistsSignal.value = [
      { ...setlist, id: 'a', items: [chartItem], updatedAt },
      {
        ...setlist,
        id: 'b',
        items: [{ id: 'slot-2', kind: 'placeholder', title: 'Encore Tune' }],
        updatedAt,
      },
      { ...setlist, id: 'c', items: [chartItem], updatedAt: updatedAt + 86_400_000 },
      { ...setlist, id: 'd', items: [], updatedAt: Number.MAX_SAFE_INTEGER },
      { ...setlist, id: 'e', items: [], updatedAt: Number.MAX_SAFE_INTEGER },
    ];
    await renderReader();
    const dialog = await openChooser();
    const [first, encore, later, empty1, empty2] =
      dialog.querySelectorAll<HTMLButtonElement>('li button');
    expect(first.textContent).toContain('Quartet');
    expect(first.textContent).toContain('1 tune: Autumn Leaves · Updated');
    expect(encore.textContent).toContain('1 tune: Encore Tune · Updated');
    expect(later.textContent).toContain('1 tune: Autumn Leaves · Updated');
    expect(first.textContent).not.toBe(later.textContent);
    for (const button of [first, encore, later]) expect(button.textContent).not.toContain('List ');
    expect(empty1.textContent).toContain('No tunes · List 1');
    expect(empty2.textContent).toContain('No tunes · List 2');
    expect(empty1.textContent).not.toContain('Updated');

    expect(encore.querySelector('svg')).toBeNull();
    encore.click();
    await flushMicrotasks();
    expect(encore.getAttribute('aria-pressed')).toBe('true');
    expect(encore.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('hides Add to Setlist during active setlist playback and Audible flows', async () => {
    const hiddenStates: Array<Partial<typeof readerState.value>> = [
      {
        setlistId: 'setlist-1',
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: null,
      },
      {
        setlistId: 'setlist-1',
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: 'chart-4-lib',
      },
      {
        setlistId: null,
        itemIndex: 0,
        chartId: 'chart-1',
        audibleChartId: 'chart-4-lib',
      },
    ];

    for (const state of hiddenStates) {
      await renderReader(state);
      await openOverflowMenu();
      expect(findAddMenuItem()).toBeUndefined();
      expect(curationContainer.querySelector('dialog')).toBeNull();
    }
  });

  it('appends the displayed edition after an edition switch, keeps the reader in place, and supports intentional repeats', async () => {
    const f = makeBaseFixtures();
    await db.charts.bulkPut(chartsSignal.value);
    await db.setlists.put(f.setlist);
    const originalItemCount = f.setlist.items.length;

    await renderReader({ setlistId: null, chartId: 'chart-1' });
    await ensureHudVisible();
    const editionButton = curationContainer.querySelector(
      '[data-testid="edition-picker-button"]',
    ) as HTMLButtonElement | null;
    expect(editionButton).not.toBeNull();
    editionButton?.click();
    await flushMicrotasks();
    const ebVariant = curationContainer.querySelector(
      '[data-testid="variant-row-chart-1-eb"]',
    ) as HTMLButtonElement | null;
    expect(ebVariant).not.toBeNull();
    ebVariant?.click();
    await flushMicrotasks();
    expect(readerState.value.chartId).toBe('chart-1-eb');

    const dialog = await openChooser();
    expect(dialog.querySelector('header p')?.textContent).toContain(
      'Autumn Leaves · Autumn Leaves (Eb Lead) · AutumnLeaves_Lead.pdf · Gm · E♭ instruments',
    );
    await selectDestination(dialog, 'Friday Gig');
    confirmAddButton(dialog).click();
    await vi.waitFor(async () => {
      expect((await db.setlists.get('setlist-1'))?.items).toHaveLength(originalItemCount + 1);
      expect(curationContainer.querySelector('dialog')).toBeNull();
    });
    await vi.waitFor(() => {
      expect(curationContainer.textContent).toContain('Added to Setlist');
      expect(curationContainer.textContent).toContain('Friday Gig');
    });

    const afterFirst = await db.setlists.get('setlist-1');
    expect(afterFirst?.items.slice(0, originalItemCount)).toEqual(f.setlist.items);
    expect(afterFirst?.items.at(-1)).toMatchObject({ kind: 'chart', chartId: 'chart-1-eb' });
    expect(readerState.value.chartId).toBe('chart-1-eb');
    expect(activeView.value).toBe('reader');

    await renderReader({ setlistId: null, chartId: 'chart-1-eb' });
    const repeatDialog = await openChooser();
    await selectDestination(repeatDialog, 'Friday Gig');
    confirmAddButton(repeatDialog).click();
    await vi.waitFor(async () => {
      expect((await db.setlists.get('setlist-1'))?.items).toHaveLength(originalItemCount + 2);
      expect(curationContainer.querySelector('dialog')).toBeNull();
    });

    const afterSecond = await db.setlists.get('setlist-1');
    const firstAdded = afterFirst?.items.at(-1);
    const secondAdded = afterSecond?.items.at(-1);
    expect(firstAdded).toMatchObject({ kind: 'chart', chartId: 'chart-1-eb' });
    expect(secondAdded).toMatchObject({ kind: 'chart', chartId: 'chart-1-eb' });
    expect(firstAdded?.id).not.toBe(secondAdded?.id);
    expect(afterSecond?.name).toBe('Friday Gig');
  });

  it('guards against double submission while saving', async () => {
    const f = makeBaseFixtures();
    await db.charts.bulkPut([f.chart1]);
    await db.setlists.put(f.setlist);
    await renderReader({ setlistId: null, chartId: 'chart-1' });

    const actualAppend = setlistService.appendChartToSetlist;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const appendSpy = vi
      .spyOn(setlistService, 'appendChartToSetlist')
      .mockImplementation(async (setlistId, chartId, targetDb) => {
        await gate;
        return await actualAppend(setlistId, chartId, targetDb);
      });

    const dialog = await openChooser();
    await selectDestination(dialog, 'Friday Gig');
    const confirm = confirmAddButton(dialog);
    confirm.click();
    await flushMicrotasks();
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(confirm.textContent).toContain('Adding');

    confirm.click();
    await flushMicrotasks();
    expect(appendSpy).toHaveBeenCalledTimes(1);

    release();
    await vi.waitFor(async () => {
      expect((await db.setlists.get('setlist-1'))?.items).toHaveLength(f.setlist.items.length + 1);
      expect(curationContainer.querySelector('dialog')).toBeNull();
    });
    expect(appendSpy).toHaveBeenCalledTimes(1);
  });

  it('reports failure without claiming success when the displayed chart disappears before confirmation', async () => {
    const f = makeBaseFixtures();
    await db.charts.bulkPut([f.chart1]);
    await db.setlists.put(f.setlist);
    await renderReader({ setlistId: null, chartId: 'chart-1' });

    const dialog = await openChooser();
    await selectDestination(dialog, 'Friday Gig');
    await db.charts.delete('chart-1');
    confirmAddButton(dialog).click();
    await vi.waitFor(() => {
      expect(curationContainer.querySelector('[role="alert"]')?.textContent).toBe(
        'This chart no longer exists in your library.',
      );
    });

    expect(curationContainer.querySelector('dialog')).not.toBeNull();
    expect(curationContainer.textContent).not.toContain('Added to Setlist');
    expect(await db.setlists.get('setlist-1')).toEqual(f.setlist);
  });

  it('reports failure when the destination setlist disappears before confirmation', async () => {
    const f = makeBaseFixtures();
    await db.charts.bulkPut([f.chart1]);
    await db.setlists.put(f.setlist);
    await renderReader({ setlistId: null, chartId: 'chart-1' });

    const dialog = await openChooser();
    await selectDestination(dialog, 'Friday Gig');
    await db.setlists.delete('setlist-1');
    confirmAddButton(dialog).click();
    await vi.waitFor(() => {
      expect(curationContainer.querySelector('[role="alert"]')?.textContent).toBe(
        'That setlist no longer exists. Choose another setlist.',
      );
    });

    expect(curationContainer.querySelector('dialog')).not.toBeNull();
    expect(curationContainer.textContent).not.toContain('Added to Setlist');
    expect(await db.setlists.get('setlist-1')).toBeUndefined();
    expect(await db.charts.get('chart-1')).toEqual(f.chart1);
  });
});
