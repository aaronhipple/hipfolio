import type { JSX } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ChordChartCanvas } from '../../components/ChordChartCanvas';
import { IconChevronLeft, IconChevronRight } from '../../components/Icons';
import { MusicXmlCanvas } from '../../components/MusicXmlCanvas';
import {
  isSlideInRenderWindow,
  type ReelSlide,
  type ReelSlidePdfPages,
} from '../../engine/stageReel';
import type { Chart, Setlist, Song } from '../../model/types';
import { sharedDocCache, sharedPageCache } from '../../pdf/docCache';
import { PageCache } from '../../pdf/pageCache';
import { settingsSignal } from '../../state/appState';
import { blobStore } from '../../storage/blobStore';
import styles from '../StageReaderView.module.css';
import {
  applyCanvasSizing,
  blitCroppedCanvas,
  computeSafeRenderScale,
  contentBoundsCache,
  delayWithAbort,
  getOrDetectContentBounds,
  isExternalPdfCancelError,
  makeQuantizedBucket,
  renderPageToOffscreenAndCache,
} from './pdfCanvasHelpers';

const RIBBON_GAP_PX = 1;
const RIBBON_PADDING_PX = 0;
const VIRTUAL_SLIDE_THRESHOLD = 60;
const VIRTUAL_WINDOW_RADIUS = 24;
const VIRTUAL_VERTICAL_ROW_THRESHOLD = 40;
const VIRTUAL_VERTICAL_ROW_RADIUS = 16;

export function computeHystereticSlideIndex(
  rawRatio: number,
  currentIdx: number,
  maxIdx: number,
  deadband = 0.08,
): number {
  if (maxIdx <= 0) return 0;
  const clampedRatio = Math.max(0, Math.min(maxIdx, rawRatio));
  if (
    currentIdx >= 0 &&
    currentIdx <= maxIdx &&
    Math.abs(clampedRatio - currentIdx) <= 0.5 + deadband
  ) {
    return currentIdx;
  }
  return Math.max(0, Math.min(maxIdx, Math.round(clampedRatio)));
}

export interface VerticalSpreadRow {
  rowIndex: number;
  slideIndices: [number] | [number, number];
  fullWidth: boolean;
}

export function buildVerticalRows(
  slides: ReelSlide[],
  isTwoUp: boolean,
): { rows: VerticalSpreadRow[]; rowIndexBySlide: number[] } {
  const rows: VerticalSpreadRow[] = [];
  const rowIndexBySlide: number[] = new Array(slides.length).fill(0);

  if (!isTwoUp || slides.length <= 1) {
    for (let i = 0; i < slides.length; i++) {
      rows.push({
        rowIndex: i,
        slideIndices: [i],
        fullWidth: true,
      });
      rowIndexBySlide[i] = i;
    }
    return { rows, rowIndexBySlide };
  }

  let i = 0;
  while (i < slides.length) {
    const rowIndex = rows.length;
    const s = slides[i];
    if (s.kind === 'section' || s.kind === 'placeholder') {
      rows.push({ rowIndex, slideIndices: [i], fullWidth: true });
      rowIndexBySlide[i] = rowIndex;
      i += 1;
      continue;
    }

    const next = slides[i + 1];
    if (!next || next.kind === 'section' || next.kind === 'placeholder') {
      rows.push({ rowIndex, slideIndices: [i], fullWidth: false });
      rowIndexBySlide[i] = rowIndex;
      i += 1;
      continue;
    }

    if (
      next.kind === 'pdf-pages' &&
      next.pageOffset === 0 &&
      next.totalChartPages >= 2 &&
      !(
        s.kind === 'pdf-pages' &&
        s.setlistItemIndex === next.setlistItemIndex &&
        s.chartId === next.chartId
      )
    ) {
      // Start multi-page PDF charts on the left column of a fresh 2-up spread so pages 1 & 2 appear side-by-side without a mid-tune page turn
      rows.push({ rowIndex, slideIndices: [i], fullWidth: false });
      rowIndexBySlide[i] = rowIndex;
      i += 1;
      continue;
    }

    rows.push({ rowIndex, slideIndices: [i, i + 1], fullWidth: false });
    rowIndexBySlide[i] = rowIndex;
    rowIndexBySlide[i + 1] = rowIndex;
    i += 2;
  }

  return { rows, rowIndexBySlide };
}

export interface RibbonViewportHandle {
  scrollToSlide(idx: number, behavior?: 'smooth' | 'auto'): void;
  getLiveSlideIndex(): number;
  getContainer(): HTMLDivElement | null;
  snapToSlide(idx: number): void;
  getAdjacentRowSlideIndex(direction: 1 | -1): number | null;
}

export interface StageRibbonViewportProps {
  axis?: 'horizontal' | 'vertical';
  slides: ReelSlide[];
  activeSlideIndex: number;
  isLandscape: boolean;
  autoCropMargins: boolean;
  charts: Chart[];
  songs: Song[];
  setlist?: Setlist;
  zoom: number;
  pan: { x: number; y: number };
  onActiveSlideChange: (idx: number) => void;
  onGoToPrev: () => void;
  onGoToNext: () => void;
  onRegisterHandle: (handle: RibbonViewportHandle | null) => void;
  onContainerClick?: (e: MouseEvent) => void;
}

function getRibbonStepPx(container: HTMLElement, isTwoUp: boolean): number {
  const firstSlide = container.querySelector<HTMLElement>('[data-reel-slide-index]');
  if (firstSlide) {
    const rectWidth = firstSlide.getBoundingClientRect().width;
    const slideWidth = rectWidth > 0 ? rectWidth : firstSlide.offsetWidth;
    if (slideWidth > 0) return slideWidth + RIBBON_GAP_PX;
  }
  const clientWidth = container.clientWidth;
  if (clientWidth <= 0) return 0;
  if (isTwoUp) {
    return Math.max(1, (clientWidth - RIBBON_PADDING_PX * 2 - RIBBON_GAP_PX) / 2 + RIBBON_GAP_PX);
  }
  return Math.max(1, clientWidth - RIBBON_PADDING_PX * 2 + RIBBON_GAP_PX);
}

export function getVerticalRowStepPx(container: HTMLElement): number {
  const firstRow = container.querySelector<HTMLElement>('[data-vertical-row-index]');
  if (firstRow) {
    const rectHeight = firstRow.getBoundingClientRect().height;
    const rowHeight = rectHeight > 0 ? rectHeight : firstRow.offsetHeight;
    if (rowHeight > 0) return rowHeight + RIBBON_GAP_PX;
  }
  const clientHeight = container.clientHeight;
  if (clientHeight <= 0) return 0;
  return Math.max(1, clientHeight - RIBBON_PADDING_PX * 2 + RIBBON_GAP_PX);
}

function getNextTunePreview(
  setlist: Setlist | undefined,
  fromIndex: number,
  chartsById: Map<string, Chart>,
  songsById: Map<string, Song>,
): { title: string; key?: string } | null {
  if (!setlist) return null;
  for (let i = fromIndex + 1; i < setlist.items.length; i++) {
    const it = setlist.items[i];
    if (it.kind === 'chart') {
      const c = chartsById.get(it.chartId);
      const s = c ? songsById.get(c.songId) : undefined;
      return {
        title: s?.title ?? c?.label ?? 'Chart',
        key:
          it.targetKey?.display ??
          c?.chordChart?.preferredKey?.display ??
          c?.musicXmlChart?.preferredKey?.display ??
          c?.key?.display,
      };
    }
    if (it.kind === 'placeholder') {
      return { title: it.title, key: it.key?.display };
    }
    if (it.kind === 'section') {
      return { title: it.title };
    }
  }
  return null;
}

interface ReelPdfSlideProps {
  slide: ReelSlidePdfPages;
  tileWidth: number;
  tileHeight: number;
  autoCropMargins: boolean;
}

function ReelPdfSlide({
  slide,
  tileWidth,
  tileHeight,
  autoCropMargins,
}: ReelPdfSlideProps): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [ready, setReady] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const pageNum = slide.pdfPages[0];

  // Strict iPadOS GPU memory cleanup on unmount and error recovery
  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [renderError]);

  useEffect(() => {
    const abortController = new AbortController();
    const signal = abortController.signal;
    let isActive = true;
    setRenderError(null);

    if (pageNum === undefined) {
      return () => {
        isActive = false;
        abortController.abort();
      };
    }

    const targetPageW = Math.max(100, tileWidth);
    const targetPageH = Math.max(100, tileHeight);
    const effectiveDpr = Math.min(
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      2,
    );
    const bucket = makeQuantizedBucket(targetPageW, targetPageH, effectiveDpr);
    const cacheKey = PageCache.createKey(slide.pdfId, pageNum, bucket);

    const paintFromCache = (): boolean => {
      const canvas = canvasRef.current;
      if (!canvas) return false;
      const cached = sharedPageCache.get(cacheKey);
      if (cached && cached.width > 0 && cached.height > 0) {
        const bounds = getOrDetectContentBounds(slide.pdfId, pageNum, cached, autoCropMargins);
        blitCroppedCanvas(cached, canvas, bounds);
        applyCanvasSizing(canvas, targetPageW, targetPageH);
        setReady(true);
        return true;
      }
      return false;
    };

    if (paintFromCache()) {
      return () => {
        isActive = false;
        abortController.abort();
      };
    }

    setReady(false);

    const renderMissing = async (attempt = 0): Promise<void> => {
      try {
        const handle = await sharedDocCache.getOrOpenBlob(
          slide.pdfId,
          () => blobStore.getBlob(slide.pdfId),
          () => blobStore.get(slide.pdfId),
          signal,
        );
        if (!isActive || signal.aborted) return;

        const canvas = canvasRef.current;
        if (!canvas || signal.aborted) return;
        if (paintFromCache()) return;

        const dims = await handle.getPageDimensions(pageNum);
        if (!isActive || signal.aborted) return;

        const knownBounds = autoCropMargins
          ? (contentBoundsCache.get(`${slide.pdfId}:${pageNum}`) ?? null)
          : null;
        const scale = computeSafeRenderScale(
          dims,
          targetPageW,
          targetPageH,
          effectiveDpr,
          knownBounds,
        );
        const offscreen = await renderPageToOffscreenAndCache(
          handle,
          pageNum,
          scale,
          signal,
          cacheKey,
        );
        if (!offscreen || !isActive || signal.aborted) return;

        const bounds = getOrDetectContentBounds(slide.pdfId, pageNum, offscreen, autoCropMargins);
        blitCroppedCanvas(offscreen, canvas, bounds);
        applyCanvasSizing(canvas, targetPageW, targetPageH);
        setReady(true);
      } catch (err) {
        if (!isActive || signal.aborted) return;
        if (isExternalPdfCancelError(err) && attempt === 0) {
          await sharedDocCache.evict(slide.pdfId);
          if (!isActive || signal.aborted) return;
          return renderMissing(1);
        }
        if (canvasRef.current) {
          canvasRef.current.width = 0;
          canvasRef.current.height = 0;
        }
        setRenderError(
          err instanceof Error && err.message ? err.message : 'Unable to render PDF page.',
        );
      }
    };

    void renderMissing();

    return () => {
      isActive = false;
      abortController.abort();
    };
  }, [slide.pdfId, pageNum, tileWidth, tileHeight, autoCropMargins]);

  if (renderError) {
    return (
      <div className={styles.reelCardFrame}>
        <div className={styles.missingPdfCard} data-testid="reel-pdf-error">
          <div className={styles.missingPdfBadge}>PDF Render Error</div>
          <p className={styles.missingPdfHint}>{renderError}</p>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.reelPdfTile}>
      <canvas
        ref={canvasRef}
        data-testid="pdf-page-canvas"
        className={`${styles.horizontalCanvas} ${ready ? styles.horizontalCanvasReady : ''}`}
      />
    </div>
  );
}

interface MemoChordSlideProps {
  slide: Extract<ReelSlide, { kind: 'chord' }>;
  chart: Chart;
}

function MemoChordSlide({ slide, chart }: MemoChordSlideProps): JSX.Element {
  const chordChart = chart.chordChart;
  const originalKey = chart.key;
  return useMemo(() => {
    if (!chordChart) {
      return <div className={styles.reelSlidePlaceholder} aria-hidden="true" />;
    }
    return (
      <div className={styles.chordChartStageWrapper} data-testid="stage-chord-chart-view">
        <ChordChartCanvas
          title={slide.title}
          composer={slide.composer}
          chordChart={chordChart}
          originalKey={originalKey}
          targetConcertKey={slide.concertKey}
          activeInstrument={slide.instrument}
          note={slide.note}
          tempo={slide.tempo}
        />
      </div>
    );
  }, [
    slide.title,
    slide.composer,
    slide.concertKey,
    slide.instrument,
    slide.note,
    slide.tempo,
    chordChart,
    originalKey,
  ]);
}

interface MemoMusicXmlSlideProps {
  slide: Extract<ReelSlide, { kind: 'musicxml' }>;
  chart: Chart;
}

function MemoMusicXmlSlide({ slide, chart }: MemoMusicXmlSlideProps): JSX.Element {
  const musicXmlChart = chart.musicXmlChart;
  const originalKey = chart.key;
  const engineId = settingsSignal.value.musicXmlEngine ?? 'osmd';
  const avoidDoubleAccidentals = settingsSignal.value.musicXmlAvoidDoubleAccidentals ?? true;

  return useMemo(() => {
    if (!musicXmlChart) {
      return <div className={styles.reelSlidePlaceholder} aria-hidden="true" />;
    }
    return (
      <div className={styles.chordChartStageWrapper} data-testid="stage-musicxml-chart-view">
        <MusicXmlCanvas
          title={slide.title}
          composer={slide.composer}
          musicXmlChart={musicXmlChart}
          originalKey={originalKey}
          targetConcertKey={slide.concertKey}
          activeInstrument={slide.instrument}
          engineId={engineId}
          avoidDoubleAccidentals={avoidDoubleAccidentals}
          octaveShift={musicXmlChart.octaveShift}
          clef={musicXmlChart.clef}
          showLyrics={musicXmlChart.showLyrics}
          note={slide.note}
          tempo={slide.tempo}
        />
      </div>
    );
  }, [
    slide.title,
    slide.composer,
    slide.concertKey,
    slide.instrument,
    slide.note,
    slide.tempo,
    musicXmlChart,
    originalKey,
    engineId,
    avoidDoubleAccidentals,
  ]);
}

export function StageRibbonViewport({
  axis = 'horizontal',
  slides,
  activeSlideIndex,
  isLandscape,
  autoCropMargins,
  charts,
  songs,
  setlist,
  zoom,
  pan,
  onActiveSlideChange,
  onGoToPrev,
  onGoToNext,
  onRegisterHandle,
  onContainerClick,
}: StageRibbonViewportProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastAnchoredWidthRef = useRef<number>(0);
  const lastAnchoredHeightRef = useRef<number>(0);
  const programmaticScrollRef = useRef<{ targetPosPx: number; expiresAt: number } | null>(null);

  const isTwoUpRibbon = isLandscape && slides.length > 1;
  const verticalLayout = useMemo(
    () => buildVerticalRows(slides, isTwoUpRibbon),
    [slides, isTwoUpRibbon],
  );
  const verticalRows = verticalLayout.rows;
  const rowIndexBySlide = verticalLayout.rowIndexBySlide;

  const axisRef = useRef(axis);
  axisRef.current = axis;
  const slidesRef = useRef(slides);
  slidesRef.current = slides;
  const activeSlideIndexRef = useRef(activeSlideIndex);
  activeSlideIndexRef.current = activeSlideIndex;
  const isTwoUpRibbonRef = useRef(isTwoUpRibbon);
  isTwoUpRibbonRef.current = isTwoUpRibbon;
  const verticalLayoutRef = useRef(verticalLayout);
  verticalLayoutRef.current = verticalLayout;
  const onActiveSlideChangeRef = useRef(onActiveSlideChange);
  onActiveSlideChangeRef.current = onActiveSlideChange;

  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? window.innerHeight : 768,
  }));

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const syncSize = () => {
      const w = el.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1024);
      const h = el.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 768);
      setContainerSize((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h },
      );
    };
    syncSize();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(syncSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', syncSize);
    return () => window.removeEventListener('resize', syncSize);
  }, []);

  // Register imperative RibbonViewportHandle synchronously on mount; clean up on unmount
  useLayoutEffect(() => {
    const handle: RibbonViewportHandle = {
      scrollToSlide(idx: number, behavior: 'smooth' | 'auto' = 'smooth') {
        const currentSlides = slidesRef.current;
        if (currentSlides.length === 0) return;
        const clampedIdx = Math.max(0, Math.min(currentSlides.length - 1, idx));
        activeSlideIndexRef.current = clampedIdx;
        const container = containerRef.current;
        if (!container) return;

        if (axisRef.current === 'vertical') {
          const rowIdx = verticalLayoutRef.current.rowIndexBySlide[clampedIdx] ?? 0;
          const top = rowIdx * getVerticalRowStepPx(container);
          const maxScrollY = Math.max(0, container.scrollHeight - container.clientHeight);
          const targetTop = maxScrollY > 0 ? Math.min(top, maxScrollY) : top;
          programmaticScrollRef.current =
            behavior === 'smooth' && typeof container.scrollTo === 'function'
              ? { targetPosPx: targetTop, expiresAt: Date.now() + 650 }
              : null;
          if (typeof container.scrollTo === 'function') {
            container.scrollTo({ top, behavior });
          } else {
            container.scrollTop = top;
          }
          return;
        }

        const left = clampedIdx * getRibbonStepPx(container, isTwoUpRibbonRef.current);
        const maxScrollX = Math.max(0, container.scrollWidth - container.clientWidth);
        const targetLeft = maxScrollX > 0 ? Math.min(left, maxScrollX) : left;
        programmaticScrollRef.current =
          behavior === 'smooth' && typeof container.scrollTo === 'function'
            ? { targetPosPx: targetLeft, expiresAt: Date.now() + 650 }
            : null;
        if (typeof container.scrollTo === 'function') {
          container.scrollTo({ left, behavior });
        } else {
          container.scrollLeft = left;
        }
      },
      snapToSlide(idx: number) {
        const currentSlides = slidesRef.current;
        if (currentSlides.length === 0) return;
        const clampedIdx = Math.max(0, Math.min(currentSlides.length - 1, idx));
        activeSlideIndexRef.current = clampedIdx;
        programmaticScrollRef.current = null;
        const container = containerRef.current;
        if (!container) return;

        if (axisRef.current === 'vertical') {
          if (container.clientHeight > 0) {
            lastAnchoredHeightRef.current = container.clientHeight;
          }
          const rowIdx = verticalLayoutRef.current.rowIndexBySlide[clampedIdx] ?? 0;
          container.scrollTop = rowIdx * getVerticalRowStepPx(container);
          return;
        }

        if (container.clientWidth > 0) {
          lastAnchoredWidthRef.current = container.clientWidth;
        }
        container.scrollLeft = clampedIdx * getRibbonStepPx(container, isTwoUpRibbonRef.current);
      },
      getLiveSlideIndex(): number {
        const currentSlides = slidesRef.current;
        if (currentSlides.length === 0) return 0;
        const container = containerRef.current;

        if (axisRef.current === 'vertical') {
          const { rows, rowIndexBySlide: bySlide } = verticalLayoutRef.current;
          if (rows.length === 0) return 0;
          if (container && container.clientHeight > 0) {
            const stepPx = getVerticalRowStepPx(container);
            if (stepPx > 0) {
              const liveRow = Math.max(
                0,
                Math.min(rows.length - 1, Math.round(container.scrollTop / stepPx)),
              );
              if (bySlide[activeSlideIndexRef.current] === liveRow) {
                return activeSlideIndexRef.current;
              }
              return rows[liveRow]?.slideIndices[0] ?? 0;
            }
          }
          return activeSlideIndexRef.current;
        }

        if (container && container.clientWidth > 0) {
          const stepPx = getRibbonStepPx(container, isTwoUpRibbonRef.current);
          if (stepPx > 0) {
            return Math.max(
              0,
              Math.min(currentSlides.length - 1, Math.round(container.scrollLeft / stepPx)),
            );
          }
        }
        return activeSlideIndexRef.current;
      },
      getAdjacentRowSlideIndex(direction: 1 | -1): number | null {
        const currentSlides = slidesRef.current;
        if (currentSlides.length === 0) return null;

        if (axisRef.current === 'vertical') {
          const { rows, rowIndexBySlide: bySlide } = verticalLayoutRef.current;
          if (rows.length === 0) return null;
          const liveRow = bySlide[handle.getLiveSlideIndex()] ?? 0;
          const targetRow = liveRow + direction;
          return targetRow >= 0 && targetRow < rows.length ? rows[targetRow].slideIndices[0] : null;
        }

        const liveIdx = handle.getLiveSlideIndex();
        const next = liveIdx + direction;
        return next >= 0 && next < currentSlides.length ? next : null;
      },
      getContainer() {
        return containerRef.current;
      },
    };
    onRegisterHandle(handle);
    return () => onRegisterHandle(null);
  }, [onRegisterHandle]);

  // Layout-only re-anchor on initial mount, orientation flip, axis change, or container resize
  // (NEVER runs in response to user scroll / activeSlideIndex updates)
  useLayoutEffect(() => {
    void isLandscape;
    void containerSize.width;
    void containerSize.height;
    void verticalRows.length;
    const container = containerRef.current;
    if (!container || slidesRef.current.length === 0) {
      lastAnchoredWidthRef.current = 0;
      lastAnchoredHeightRef.current = 0;
      return;
    }
    const clampedIdx = Math.max(
      0,
      Math.min(slidesRef.current.length - 1, activeSlideIndexRef.current),
    );
    programmaticScrollRef.current = null;

    if (axis === 'vertical') {
      if (container.clientHeight > 0) {
        lastAnchoredHeightRef.current = container.clientHeight;
      }
      const rowIdx = verticalLayoutRef.current.rowIndexBySlide[clampedIdx] ?? 0;
      container.scrollLeft = 0;
      container.scrollTop = rowIdx * getVerticalRowStepPx(container);
      return;
    }

    if (container.clientWidth > 0) {
      lastAnchoredWidthRef.current = container.clientWidth;
    }
    container.scrollTop = 0;
    container.scrollLeft = clampedIdx * getRibbonStepPx(container, isTwoUpRibbon);
  }, [
    axis,
    isLandscape,
    isTwoUpRibbon,
    containerSize.width,
    containerSize.height,
    verticalRows.length,
  ]);

  // Clear programmatic smooth-scroll guard immediately if user touches or wheels
  useEffect(() => {
    void axis;
    const container = containerRef.current;
    if (!container) return;
    const clearProgrammatic = () => {
      programmaticScrollRef.current = null;
    };
    container.addEventListener('touchstart', clearProgrammatic, { passive: true });
    container.addEventListener('wheel', clearProgrammatic, { passive: true });
    return () => {
      container.removeEventListener('touchstart', clearProgrammatic);
      container.removeEventListener('wheel', clearProgrammatic);
    };
  }, [axis]);

  // Strictly one-way scroll -> onActiveSlideChange (ZERO write-back to scrollLeft/scrollTop)
  const handleScroll = useCallback(() => {
    const container = containerRef.current;
    const currentSlides = slidesRef.current;
    if (!container || currentSlides.length === 0) return;

    if (
      typeof window !== 'undefined' &&
      window.innerWidth > 0 &&
      window.innerHeight > 0 &&
      window.innerWidth >= window.innerHeight !== isLandscape
    ) {
      return;
    }

    const prog = programmaticScrollRef.current;
    const scrollPos = axis === 'vertical' ? container.scrollTop : container.scrollLeft;
    if (prog !== null) {
      if (Date.now() >= prog.expiresAt || Math.abs(scrollPos - prog.targetPosPx) <= 4) {
        programmaticScrollRef.current = null;
      } else {
        return;
      }
    }

    if (axis === 'vertical') {
      const containerHeight = container.clientHeight;
      if (containerHeight <= 0) return;

      if (
        lastAnchoredHeightRef.current > 0 &&
        Math.abs(containerHeight - lastAnchoredHeightRef.current) > 2
      ) {
        return;
      }

      const { rows, rowIndexBySlide: bySlide } = verticalLayoutRef.current;
      if (rows.length === 0) return;

      const stepPx = getVerticalRowStepPx(container);
      if (stepPx <= 0) return;

      const currentRow = bySlide[activeSlideIndexRef.current] ?? 0;
      const nextRow = computeHystereticSlideIndex(
        container.scrollTop / stepPx,
        currentRow,
        rows.length - 1,
      );
      if (nextRow !== currentRow) {
        const nextSlideIdx = rows[nextRow].slideIndices[0];
        activeSlideIndexRef.current = nextSlideIdx;
        onActiveSlideChangeRef.current(nextSlideIdx);
      }
      return;
    }

    const containerWidth = container.clientWidth;
    if (containerWidth <= 0) return;

    // Guard against mid-rotation / resize onScroll races before layout re-anchor runs
    if (
      lastAnchoredWidthRef.current > 0 &&
      Math.abs(containerWidth - lastAnchoredWidthRef.current) > 2
    ) {
      return;
    }

    const stepPx = getRibbonStepPx(container, isTwoUpRibbon);
    if (stepPx <= 0) return;

    const nextIdx = computeHystereticSlideIndex(
      container.scrollLeft / stepPx,
      activeSlideIndexRef.current,
      currentSlides.length - 1,
    );
    if (nextIdx !== activeSlideIndexRef.current) {
      activeSlideIndexRef.current = nextIdx;
      onActiveSlideChangeRef.current(nextIdx);
    }
  }, [axis, isLandscape, isTwoUpRibbon]);

  // Cross-song +2/+3 lookahead prefetch into sharedPageCache
  useEffect(() => {
    if (slides.length === 0) return;
    const abortController = new AbortController();
    const signal = abortController.signal;
    let isEffectActive = true;

    const prefetchAhead = async () => {
      try {
        let candidateSlide: ReelSlidePdfPages | null = null;
        if (axis === 'vertical') {
          const curRowIdx = rowIndexBySlide[activeSlideIndex] ?? 0;
          const lookRowStart = curRowIdx + (isTwoUpRibbon ? 2 : 3);
          const lookRow = verticalRows[lookRowStart];
          if (lookRow) {
            for (const sIdx of lookRow.slideIndices) {
              const s = slides[sIdx];
              if (s && s.kind === 'pdf-pages') {
                candidateSlide = s;
                break;
              }
            }
          }
        } else {
          const lookStart = activeSlideIndex + (isLandscape ? 3 : 2);
          const lookEnd = Math.min(slides.length - 1, lookStart + 1);
          for (let idx = lookStart; idx <= lookEnd; idx++) {
            const s = slides[idx];
            if (s && s.kind === 'pdf-pages') {
              candidateSlide = s;
              break;
            }
          }
        }
        if (!candidateSlide || candidateSlide.pdfPages.length === 0) return;

        const availW = Math.max(100, containerSize.width - RIBBON_PADDING_PX * 2);
        const availH = Math.max(100, containerSize.height - RIBBON_PADDING_PX * 2);
        const targetPageW = isTwoUpRibbon ? Math.max(100, (availW - RIBBON_GAP_PX) / 2) : availW;
        const targetPageH = availH;
        const effectiveDpr = Math.min(
          typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
          2,
        );
        const bucket = makeQuantizedBucket(targetPageW, targetPageH, effectiveDpr);

        const missingPages = candidateSlide.pdfPages.filter(
          (p) => !sharedPageCache.has(PageCache.createKey(candidateSlide.pdfId, p, bucket)),
        );
        if (missingPages.length === 0) return;

        const shouldContinue = await delayWithAbort(180, signal);
        if (!shouldContinue || !isEffectActive || signal.aborted) return;

        const handle = await sharedDocCache.getOrOpenBlob(
          candidateSlide.pdfId,
          () => blobStore.getBlob(candidateSlide.pdfId),
          () => blobStore.get(candidateSlide.pdfId),
          signal,
        );
        if (!isEffectActive || signal.aborted) return;

        for (const p of missingPages) {
          if (!isEffectActive || signal.aborted) break;
          const pKey = PageCache.createKey(candidateSlide.pdfId, p, bucket);
          if (sharedPageCache.has(pKey)) continue;
          const dims = await handle.getPageDimensions(p);
          if (!isEffectActive || signal.aborted) break;
          const knownBounds = autoCropMargins
            ? (contentBoundsCache.get(`${candidateSlide.pdfId}:${p}`) ?? null)
            : null;
          const scale = computeSafeRenderScale(
            dims,
            targetPageW,
            targetPageH,
            effectiveDpr,
            knownBounds,
          );
          await renderPageToOffscreenAndCache(handle, p, scale, signal, pKey);
        }
      } catch {
        // Non-fatal lookahead prefetch error
      }
    };

    void prefetchAhead();
    return () => {
      isEffectActive = false;
      abortController.abort();
    };
  }, [
    axis,
    slides,
    activeSlideIndex,
    isLandscape,
    isTwoUpRibbon,
    verticalRows,
    rowIndexBySlide,
    containerSize.width,
    containerSize.height,
    autoCropMargins,
  ]);

  const chartsById = useMemo(() => new Map(charts.map((c) => [c.id, c])), [charts]);
  const songsById = useMemo(() => new Map(songs.map((s) => [s.id, s])), [songs]);

  const availW = Math.max(100, containerSize.width - RIBBON_PADDING_PX * 2);
  const tileWidth = isTwoUpRibbon ? Math.max(100, (availW - RIBBON_GAP_PX) / 2) : availW;
  const tileHeight = Math.max(100, containerSize.height - RIBBON_PADDING_PX * 2);

  const renderSlideInner = useCallback(
    (slide: ReelSlide, idx: number, inWindow: boolean) => {
      if (!inWindow) {
        return <div className={styles.reelSlidePlaceholder} aria-hidden="true" />;
      }

      const isActiveSlide = idx === activeSlideIndex;
      const zoomStyle =
        isActiveSlide && (zoom !== 1 || pan.x !== 0 || pan.y !== 0)
          ? {
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: 'center center',
            }
          : undefined;

      if (slide.kind === 'pdf-pages') {
        return (
          <div className={styles.zoomPanWrapper} style={zoomStyle}>
            <ReelPdfSlide
              slide={slide}
              tileWidth={tileWidth}
              tileHeight={tileHeight}
              autoCropMargins={autoCropMargins}
            />
          </div>
        );
      }

      if (slide.kind === 'chord') {
        const slideChart = chartsById.get(slide.chartId);
        if (!slideChart?.chordChart) {
          return <div className={styles.reelSlidePlaceholder} aria-hidden="true" />;
        }
        return <MemoChordSlide slide={slide} chart={slideChart} />;
      }

      if (slide.kind === 'musicxml') {
        const slideChart = chartsById.get(slide.chartId);
        if (!slideChart?.musicXmlChart) {
          return <div className={styles.reelSlidePlaceholder} aria-hidden="true" />;
        }
        return <MemoMusicXmlSlide slide={slide} chart={slideChart} />;
      }

      if (slide.kind === 'section') {
        const preview = getNextTunePreview(setlist, slide.setlistItemIndex, chartsById, songsById);
        return (
          <div className={styles.reelCardFrame}>
            <div className={styles.intermissionCard} data-testid="intermission-card">
              <div className={styles.intermissionBadge}>Set Section</div>
              <h1 className={styles.intermissionTitle}>{slide.title}</h1>
              {preview && (
                <div className={styles.nextTunePreview} data-testid="next-tune-preview">
                  <span className={styles.nextTuneLabel}>Up Next</span>
                  <span className={styles.nextTuneTitle}>{preview.title}</span>
                  {preview.key && <span className={styles.nextTuneKey}>Key: {preview.key}</span>}
                </div>
              )}
              <div className={styles.intermissionActions}>
                <button
                  type="button"
                  className={styles.intermissionPrevButton}
                  onClick={onGoToPrev}
                  disabled={idx <= 0}
                  data-testid="intermission-prev"
                  aria-label="Previous item"
                >
                  <IconChevronLeft size={18} />
                  Previous
                </button>
                <button
                  type="button"
                  className={styles.continueButton}
                  onClick={onGoToNext}
                  disabled={idx >= slides.length - 1}
                  data-testid="intermission-continue"
                  aria-label="Continue to next item"
                >
                  Continue
                  <IconChevronRight size={18} />
                </button>
              </div>
            </div>
          </div>
        );
      }

      if (slide.kind === 'placeholder') {
        return (
          <div className={styles.reelCardFrame}>
            <div className={styles.placeholderStageCard} data-testid="placeholder-stage-card">
              <div className={styles.placeholderHeader}>
                <span className={styles.placeholderBadge}>Chartless / By Ear</span>
                {slide.overrideKey && (
                  <span className={styles.metaPill}>Key: {slide.overrideKey}</span>
                )}
                {(slide.tempoLabel || slide.tempoBpm !== undefined) && (
                  <span className={styles.metaPill}>
                    Tempo: {slide.tempoLabel ?? `${slide.tempoBpm} bpm`}
                  </span>
                )}
              </div>
              <h1 className={styles.placeholderTitle}>{slide.title}</h1>
              {slide.notes && (
                <div className={styles.stageNotes}>
                  <div className={styles.stageNotesLabel}>Stage Notes</div>
                  <p className={styles.stageNotesText}>{slide.notes}</p>
                </div>
              )}
            </div>
          </div>
        );
      }

      return (
        <div className={styles.reelCardFrame}>
          <div className={styles.missingPdfCard} data-testid="missing-pdf-card">
            <div className={styles.missingPdfBadge}>Missing PDF</div>
            <h1 className={styles.missingPdfTitle}>{slide.title}</h1>
            {slide.filename && <div className={styles.missingPdfFilename}>{slide.filename}</div>}
            <p className={styles.missingPdfHint}>
              This chart&apos;s PDF scan is not available on this device.
            </p>
          </div>
        </div>
      );
    },
    [
      activeSlideIndex,
      zoom,
      pan.x,
      pan.y,
      tileWidth,
      tileHeight,
      autoCropMargins,
      chartsById,
      songsById,
      setlist,
      onGoToPrev,
      onGoToNext,
      slides.length,
    ],
  );

  const isVirtualized = slides.length > VIRTUAL_SLIDE_THRESHOLD;
  const domStart = isVirtualized ? Math.max(0, activeSlideIndex - VIRTUAL_WINDOW_RADIUS) : 0;
  const domEnd = isVirtualized
    ? Math.min(slides.length, activeSlideIndex + VIRTUAL_WINDOW_RADIUS + 1)
    : slides.length;

  const renderedSlides = useMemo(() => {
    if (axis === 'vertical') return null;
    return slides.slice(domStart, domEnd).map((slide, offset) => {
      const idx = domStart + offset;
      const inWindow = isSlideInRenderWindow(idx, activeSlideIndex, isLandscape);
      return (
        <div
          key={slide.id}
          data-reel-slide-index={idx}
          data-reel-slide-kind={slide.kind}
          data-page-slot-index={idx}
          className={`${styles.reelSlide} ${isTwoUpRibbon ? styles.reelSlideLandscape : ''}`}
        >
          {renderSlideInner(slide, idx, inWindow)}
        </div>
      );
    });
  }, [
    axis,
    slides,
    domStart,
    domEnd,
    activeSlideIndex,
    isLandscape,
    isTwoUpRibbon,
    renderSlideInner,
  ]);

  const activeRowIdx = rowIndexBySlide[activeSlideIndex] ?? 0;
  const isVerticalVirtualized = verticalRows.length > VIRTUAL_VERTICAL_ROW_THRESHOLD;
  const domRowStart = isVerticalVirtualized
    ? Math.max(0, activeRowIdx - VIRTUAL_VERTICAL_ROW_RADIUS)
    : 0;
  const domRowEnd = isVerticalVirtualized
    ? Math.min(verticalRows.length, activeRowIdx + VIRTUAL_VERTICAL_ROW_RADIUS + 1)
    : verticalRows.length;

  const renderedVerticalRows = useMemo(() => {
    if (axis !== 'vertical') return null;
    const afterRowRadius = isTwoUpRibbon ? 1 : 2;
    return verticalRows.slice(domRowStart, domRowEnd).map((row) => {
      const inWindow =
        row.rowIndex >= activeRowIdx - 1 && row.rowIndex <= activeRowIdx + afterRowRadius;
      const singleSlide =
        !row.fullWidth && row.slideIndices.length === 1 ? slides[row.slideIndices[0]] : undefined;
      return (
        <div
          key={`vrow-${row.rowIndex}`}
          data-vertical-row-index={row.rowIndex}
          className={styles.verticalSpreadRow}
        >
          {row.slideIndices.map((slideIdx) => {
            const slide = slides[slideIdx];
            if (!slide) return null;
            return (
              <div
                key={slide.id}
                data-reel-slide-index={slideIdx}
                data-reel-slide-kind={slide.kind}
                data-page-slot-index={slideIdx}
                className={`${styles.verticalRowSlot} ${
                  !row.fullWidth ? styles.verticalRowSlotHalf : ''
                }`}
              >
                {renderSlideInner(slide, slideIdx, inWindow)}
              </div>
            );
          })}
          {!row.fullWidth && row.slideIndices.length === 1 && (
            <div
              className={`${styles.verticalRowTrailingSpacer} ${
                singleSlide?.kind === 'pdf-pages' ? styles.reelTrailingSpacerPdf : ''
              }`}
              data-testid="reel-trailing-spacer"
              aria-hidden="true"
            />
          )}
        </div>
      );
    });
  }, [axis, verticalRows, domRowStart, domRowEnd, activeRowIdx, slides, renderSlideInner]);

  if (axis === 'vertical') {
    return (
      <div
        ref={containerRef}
        onScroll={handleScroll}
        onClick={onContainerClick}
        className={`${styles.verticalScrollContainer} ${
          zoom > 1.05 ? styles.verticalScrollContainerZoomed : ''
        }`}
        data-testid="vertical-scroll-container"
        data-ribbon-axis="vertical"
        data-landscape={isLandscape ? 'true' : 'false'}
      >
        {domRowStart > 0 && (
          <div
            key="virtual-vlead"
            aria-hidden="true"
            style={{
              flex: `0 0 calc(${domRowStart} * (100% + ${RIBBON_GAP_PX}px) - ${RIBBON_GAP_PX}px)`,
              width: '100%',
              pointerEvents: 'none',
            }}
          />
        )}
        {renderedVerticalRows}
        {domRowEnd < verticalRows.length && (
          <div
            key="virtual-vtrail"
            aria-hidden="true"
            style={{
              flex: `0 0 calc(${verticalRows.length - domRowEnd} * (100% + ${RIBBON_GAP_PX}px) - ${RIBBON_GAP_PX}px)`,
              width: '100%',
              pointerEvents: 'none',
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      onScroll={handleScroll}
      onClick={onContainerClick}
      className={`${styles.horizontalScrollContainer} ${
        zoom > 1.05 ? styles.horizontalScrollContainerZoomed : ''
      }`}
      data-testid="horizontal-scroll-container"
      data-ribbon-axis="horizontal"
      data-landscape={isLandscape ? 'true' : 'false'}
    >
      {domStart > 0 && (
        <div
          key="virtual-lead"
          aria-hidden="true"
          style={{
            flex: isTwoUpRibbon
              ? `0 0 calc(${domStart} * (100% + ${RIBBON_GAP_PX}px) / 2 - ${RIBBON_GAP_PX}px)`
              : `0 0 calc(${domStart} * (100% + ${RIBBON_GAP_PX}px) - ${RIBBON_GAP_PX}px)`,
            height: '100%',
            pointerEvents: 'none',
          }}
        />
      )}
      {renderedSlides}
      {domEnd < slides.length && (
        <div
          key="virtual-trail"
          aria-hidden="true"
          style={{
            flex: isTwoUpRibbon
              ? `0 0 calc(${slides.length - domEnd} * (100% + ${RIBBON_GAP_PX}px) / 2 - ${RIBBON_GAP_PX}px)`
              : `0 0 calc(${slides.length - domEnd} * (100% + ${RIBBON_GAP_PX}px) - ${RIBBON_GAP_PX}px)`,
            height: '100%',
            pointerEvents: 'none',
          }}
        />
      )}
      {isTwoUpRibbon && (
        <div
          className={`${styles.reelTrailingSpacer} ${
            slides[slides.length - 1]?.kind === 'pdf-pages' ? styles.reelTrailingSpacerPdf : ''
          }`}
          data-testid="reel-trailing-spacer"
          aria-hidden="true"
        />
      )}
    </div>
  );
}
