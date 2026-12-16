import type { JSX } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ChordChartCanvas, formatChordChartKeyLabels } from '../components/ChordChartCanvas';
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconMaximize,
  IconMinimize,
  IconMoreVertical,
  IconX,
} from '../components/Icons';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../engine/bookPageResolver';
import { buildBookPdfsByBookId, sortChartsByPreference } from '../engine/chartPriority';
import { resolveChartPdfPages, upsertPageAnchor } from '../engine/pageResolver';
import { matchesQueryTokens, normalizeSearchText, searchIndexedSongs } from '../engine/searchIndex';
import {
  buildStageReel,
  findSlideIndexForPosition,
  isSlideInRenderWindow,
  type ReelSlidePdfPages,
} from '../engine/stageReel';
import { PITCH_CLASS_LABELS } from '../engine/transposition';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { useWakeLock } from '../hooks/useWakeLock';
import { ChartSchema, SongSchema } from '../model/schemas';
import type {
  Chart,
  InstrumentTransposition,
  MusicalKey,
  PdfFile,
  Setlist,
  SetlistItem,
  Song,
} from '../model/types';
import { sharedDocCache, sharedPageCache } from '../pdf/docCache';
import { blitCroppedCanvas, type ContentBounds, detectContentBounds } from '../pdf/marginCrop';
import { isDesktopNonTouch, PageCache } from '../pdf/pageCache';
import type { PdfDocumentHandle } from '../pdf/types';
import {
  booksSignal,
  chartsSignal,
  closeReader,
  openAudibleInReader,
  pdfFilesSignal,
  projectsSignal,
  readerState,
  returnToSetlist,
  searchIndexSignal,
  setlistsSignal,
  settingsSignal,
  songsSignal,
  switchChartInReader,
  updateSettings,
} from '../state/appState';
import { blobStore } from '../storage/blobStore';
import { putChart, putPdfFile, putSetlist, putSong } from '../storage/db';
import styles from './StageReaderView.module.css';

// Gesture Math Helpers
const clampPan = (
  newPan: { x: number; y: number },
  currentZoom: number,
  containerWidth: number,
  containerHeight: number,
): { x: number; y: number } => {
  if (currentZoom <= 1.0) {
    return { x: 0, y: 0 };
  }
  const maxX = (containerWidth * (currentZoom - 0.7)) / 2 + 50;
  const maxY = (containerHeight * (currentZoom - 0.7)) / 2 + 50;
  return {
    x: Math.max(-maxX, Math.min(maxX, newPan.x)),
    y: Math.max(-maxY, Math.min(maxY, newPan.y)),
  };
};

const getTouchDistance = (t1: Touch, t2: Touch): number => {
  return Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
};

const getTouchMidpoint = (t1: Touch, t2: Touch): { x: number; y: number } => {
  return {
    x: (t1.clientX + t2.clientX) / 2,
    y: (t1.clientY + t2.clientY) / 2,
  };
};

interface ToastMessage {
  title: string;
  subtitle?: string;
}

const contentBoundsCache = new Map<string, ContentBounds | null>();
const MAX_CONTENT_BOUNDS_CACHE = 500;

const TRANSPOSITION_ORDER: Record<InstrumentTransposition, number> = {
  C: 0,
  Bb: 1,
  Eb: 2,
  Bass: 3,
};

const TRANSPOSITION_LABELS: Record<InstrumentTransposition, string> = {
  C: 'C',
  Bb: 'B♭',
  Eb: 'E♭',
  Bass: 'Bass',
};

const INSTRUMENT_SHORT_LABELS: Record<InstrumentTransposition, string> = {
  C: 'C inst',
  Bb: 'B♭ inst',
  Eb: 'E♭ inst',
  Bass: 'Bass clef',
};

const INSTRUMENT_LONG_LABELS: Record<InstrumentTransposition, string> = {
  C: 'C instruments',
  Bb: 'B♭ instruments',
  Eb: 'E♭ instruments',
  Bass: 'Bass clef',
};

const INSTRUMENT_OPTIONS: readonly InstrumentTransposition[] = ['C', 'Bb', 'Eb', 'Bass'];

const QUICK_LABEL_TAGS = [
  'swing',
  'ballad',
  'bossa',
  'latin',
  'funk',
  'blues',
  'waltz',
  'bebop',
  'trad',
  'holiday',
] as const;

const PITCH_CLASS_OPTIONS: readonly { pc: MusicalKey['pitchClass']; label: string }[] = [
  { pc: 0, label: 'C' },
  { pc: 1, label: 'D♭' },
  { pc: 2, label: 'D' },
  { pc: 3, label: 'E♭' },
  { pc: 4, label: 'E' },
  { pc: 5, label: 'F' },
  { pc: 6, label: 'F♯' },
  { pc: 7, label: 'G' },
  { pc: 8, label: 'A♭' },
  { pc: 9, label: 'A' },
  { pc: 10, label: 'B♭' },
  { pc: 11, label: 'B' },
];

const CHORD_KEY_DISPLAY_LABELS: readonly string[] = [
  'C',
  'D♭',
  'D',
  'E♭',
  'E',
  'F',
  'G♭',
  'G',
  'A♭',
  'A',
  'B♭',
  'B',
];

interface ChartVariantOption {
  id: string;
  chart: Chart;
  pdfFile?: PdfFile;
  isFakebookScan: boolean;
  isChordChart?: boolean;
  title: string;
  writtenFor: InstrumentTransposition;
  keyDisplay?: string;
  pageCount: number;
  isActive: boolean;
}

/**
 * Quantize viewport target dimensions to 32px steps so tiny 1–2px Safari toolbar
 * animations or window-resize jitters do not invalidate the entire PageCache.
 */
function makeQuantizedBucket(width: number, height: number, dpr: number): string {
  const qW = Math.ceil(Math.max(100, width) / 32) * 32;
  const qH = Math.ceil(Math.max(100, height) / 32) * 32;
  return `${qW}x${qH}@${dpr}`;
}

/**
 * iPad-safe maximum backing-store dimension (in physical pixels) for any single rendered canvas.
 * 2400px on touch/iPad (including iPad with Magic Keyboard/trackpad) keeps a single canvas
 * under ~18MB RGBA even at 2x DPR + crop/zoom boost; 3200px on non-touch desktop monitors.
 */
function getMaxCanvasBackingDim(): number {
  return isDesktopNonTouch() ? 3200 : 2400;
}

/**
 * Compute a safe PDF.js render scale that fits `dims` into `targetW × targetH`,
 * optionally baking in known auto-crop zoom or post-zoom crispness while staying
 * strictly below the platform's GPU backing-store ceiling.
 */
function computeSafeRenderScale(
  dims: { width: number; height: number },
  targetW: number,
  targetH: number,
  effectiveDpr: number,
  cropBounds?: ContentBounds | null,
  zoomBoost = 1,
): number {
  const safeW = Math.max(1, dims.width);
  const safeH = Math.max(1, dims.height);
  const baseScale = Math.min(targetW / safeW, targetH / safeH);
  const cropFactor =
    cropBounds && cropBounds.width > 0 && cropBounds.height > 0
      ? Math.min(1 / Math.max(cropBounds.width, cropBounds.height), 1.35)
      : 1;
  const desiredScale = baseScale * cropFactor * Math.max(1, zoomBoost);
  const maxBackingDim = getMaxCanvasBackingDim();
  const maxPageDim = Math.max(safeW, safeH);
  const maxAllowedScale = maxBackingDim / (maxPageDim * Math.max(1, effectiveDpr));
  return Math.min(Math.max(0.01, desiredScale), maxAllowedScale);
}

function clearCanvasPixels(canvas: HTMLCanvasElement): void {
  if (canvas.width > 0 && canvas.height > 0) {
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }
}

/**
 * Abortable delay helper for debouncing cross-PDF background prefetches so rapid
 * setlist stepping does not cold-open skipped PDFs.
 */
function delayWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function applyCanvasSizing(canvas: HTMLCanvasElement, targetW?: number, targetH?: number): void {
  if (canvas.width <= 0 || canvas.height <= 0) return;
  if (targetW && targetH && targetW > 0 && targetH > 0) {
    const fitScale = Math.min(targetW / canvas.width, targetH / canvas.height);
    canvas.style.width = `${Math.round(canvas.width * fitScale)}px`;
    canvas.style.height = `${Math.round(canvas.height * fitScale)}px`;
    return;
  }
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const effectiveDpr = Math.min(dpr, 2);
  canvas.style.width = `${Math.round(canvas.width / effectiveDpr)}px`;
  canvas.style.height = `${Math.round(canvas.height / effectiveDpr)}px`;
}

function clearCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
  canvas.style.width = '';
  canvas.style.height = '';
}

function getOrDetectContentBounds(
  pdfId: string,
  pageNum: number,
  canvas: HTMLCanvasElement,
  autoCrop: boolean,
): ContentBounds | null {
  if (!autoCrop) return null;
  const key = `${pdfId}:${pageNum}`;
  if (contentBoundsCache.has(key)) {
    return contentBoundsCache.get(key) ?? null;
  }
  const bounds = detectContentBounds(canvas);
  if (contentBoundsCache.size >= MAX_CONTENT_BOUNDS_CACHE) {
    const oldestKey = contentBoundsCache.keys().next().value;
    if (oldestKey !== undefined) {
      contentBoundsCache.delete(oldestKey);
    }
  }
  contentBoundsCache.set(key, bounds);
  return bounds;
}

async function renderPageToOffscreenAndCache(
  handle: PdfDocumentHandle,
  pageNum: number,
  scale: number,
  signal: AbortSignal,
  cacheKey: string,
): Promise<HTMLCanvasElement | null> {
  const offscreen = document.createElement('canvas');
  try {
    await handle.renderPage(pageNum, offscreen, { scale, signal, maxDpr: 2 });
    if (signal.aborted) {
      offscreen.width = 0;
      offscreen.height = 0;
      return null;
    }
    sharedPageCache.set(cacheKey, offscreen);
    return offscreen;
  } catch (err) {
    offscreen.width = 0;
    offscreen.height = 0;
    throw err;
  }
}

function getNextTunePreviewForIndex(
  setlist: Setlist | null,
  fromIndex: number,
  charts: readonly Chart[],
  songs: readonly Song[],
): { title: string; key?: string } | null {
  if (!setlist) return null;
  for (let i = fromIndex + 1; i < setlist.items.length; i++) {
    const it = setlist.items[i];
    if (it.kind === 'chart') {
      const c = charts.find((chart) => chart.id === it.chartId);
      const s = songs.find((song) => song.id === c?.songId);
      const title = s?.title ?? c?.label ?? 'Chart';
      const key = it.targetKey?.display ?? c?.key?.display;
      return { title, key };
    }
    if (it.kind === 'placeholder') {
      return { title: it.title, key: it.key?.display };
    }
    if (it.kind === 'section') {
      return { title: it.title, key: undefined };
    }
  }
  return null;
}

const RIBBON_GAP_PX = 8;
const RIBBON_PADDING_PX = 8;

function getRibbonStepPx(container: HTMLElement, isTwoUp: boolean): number {
  const firstSlide = container.querySelector<HTMLElement>('[data-reel-slide-index]');
  if (firstSlide) {
    const rectWidth = firstSlide.getBoundingClientRect().width;
    const slideWidth = rectWidth > 0 ? rectWidth : firstSlide.offsetWidth;
    if (slideWidth > 0) {
      return slideWidth + RIBBON_GAP_PX;
    }
  }
  const clientWidth = container.clientWidth;
  if (clientWidth <= 0) return 0;
  if (isTwoUp) {
    return Math.max(1, (clientWidth - RIBBON_PADDING_PX * 2 - RIBBON_GAP_PX) / 2 + RIBBON_GAP_PX);
  }
  return Math.max(1, clientWidth - RIBBON_PADDING_PX * 2 + RIBBON_GAP_PX);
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

  // Strict iPadOS GPU memory cleanup on unmount (and after renderError recovery)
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

    const paintFromCache = (): boolean => {
      const canvas = canvasRef.current;
      if (!canvas) return false;
      const cacheKey = PageCache.createKey(slide.pdfId, pageNum, bucket);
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

        const cacheKey = PageCache.createKey(slide.pdfId, pageNum, bucket);
        const cached = sharedPageCache.get(cacheKey);
        if (cached && cached.width > 0 && cached.height > 0) {
          const bounds = getOrDetectContentBounds(slide.pdfId, pageNum, cached, autoCropMargins);
          blitCroppedCanvas(cached, canvas, bounds);
          applyCanvasSizing(canvas, targetPageW, targetPageH);
          setReady(true);
          return;
        }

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
        const isExternalCancel =
          err instanceof Error &&
          (err.name === 'AbortError' ||
            err.name === 'RenderingCancelledException' ||
            /worker was destroyed|transport destroyed/i.test(err.message));
        // If our AbortController did NOT abort, the handle was evicted externally mid-render — retry once!
        if (isExternalCancel && attempt === 0) {
          await sharedDocCache.evict(slide.pdfId);
          if (!isActive || signal.aborted) return;
          return renderMissing(1);
        }
        if (canvasRef.current) {
          canvasRef.current.width = 0;
          canvasRef.current.height = 0;
        }
        const message =
          err instanceof Error && err.message ? err.message : 'Unable to render PDF page.';
        setRenderError(message);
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

export function StageReaderView(): JSX.Element {
  // 1. Keep iPad screen awake while mounted
  useWakeLock(true);

  // 2. State & Signals
  const { setlistId, itemIndex, chartId, audibleChartId, queueChartIds, openLabelDock } =
    readerState.value;
  const setlists = setlistsSignal.value;
  const charts = chartsSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const songs = songsSignal.value;
  const books = booksSignal.value;
  const settings = settingsSignal.value;

  const [isHudVisible, setIsHudVisible] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isFixPageOpen, setIsFixPageOpen] = useState(false);
  const [isEditionPickerOpen, setIsEditionPickerOpen] = useState(false);
  const [isChordKeyPickerOpen, setIsChordKeyPickerOpen] = useState(false);
  const [isLabelDockOpen, setIsLabelDockOpen] = useState(Boolean(openLabelDock));
  const [isMobileHudMenuOpen, setIsMobileHudMenuOpen] = useState(false);
  useEffect(() => {
    if (openLabelDock !== undefined) {
      setIsLabelDockOpen(Boolean(openLabelDock));
    }
  }, [openLabelDock]);
  const [labelKeyQuality, setLabelKeyQuality] = useState<'maj' | 'min'>('maj');
  const [labelComposer, setLabelComposer] = useState('');
  const [labelLyricist, setLabelLyricist] = useState('');
  const [labelNewTag, setLabelNewTag] = useState('');
  const [labelSkipWithKey, setLabelSkipWithKey] = useState(false);
  const [labelAutoAdvance, setLabelAutoAdvance] = useState(false);
  const [liveConcertKey, setLiveConcertKey] = useState<MusicalKey | null>(null);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 90);
  const [showAllLibraryMatches, setShowAllLibraryMatches] = useState(false);
  const [chartPageIndex, setChartPageIndex] = useState(0);
  const [selectedBookPdfId, setSelectedBookPdfId] = useState<string | null>(null);
  const [sessionVariant, setSessionVariant] = useState<{
    itemIndex: number;
    chartId: string;
  } | null>(null);
  const [sessionInstrumentOverride, setSessionInstrumentOverride] =
    useState<InstrumentTransposition | null>(null);
  const [dismissedCalledKey, setDismissedCalledKey] = useState(false);
  const [fixPageDelta, setFixPageDelta] = useState(0);
  const [rotateCueDismissed, setRotateCueDismissed] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [canvas1Ready, setCanvas1Ready] = useState(false);
  const [canvas2Ready, setCanvas2Ready] = useState(false);

  // Viewport orientation & container sizing
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageCanvasAreaRef = useRef<HTMLDivElement | null>(null);
  const drawerSearchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setShowAllLibraryMatches(false);
  }, [searchQuery]);

  useEffect(() => {
    if (isDrawerOpen) {
      const timer = window.setTimeout(() => {
        drawerSearchInputRef.current?.focus();
      }, 50);
      return () => window.clearTimeout(timer);
    }
  }, [isDrawerOpen]);

  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? window.innerHeight : 768,
  }));

  useEffect(() => {
    let rafId: number | null = null;
    let orientationTimeoutId: number | null = null;

    const updateViewportSize = () => {
      const el = containerRef.current;
      const width =
        el && el.clientWidth > 0
          ? el.clientWidth
          : typeof window !== 'undefined'
            ? window.innerWidth
            : 1024;
      const height =
        el && el.clientHeight > 0
          ? el.clientHeight
          : typeof window !== 'undefined'
            ? window.innerHeight
            : 768;

      setViewportSize((prev) => {
        if (prev.width === width && prev.height === height) {
          return prev;
        }
        return { width, height };
      });
    };

    const scheduleUpdate = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        updateViewportSize();
      });
    };

    const handleResize = () => {
      scheduleUpdate();
    };

    const handleOrientationChange = () => {
      scheduleUpdate();
      if (orientationTimeoutId !== null) {
        clearTimeout(orientationTimeoutId);
      }
      orientationTimeoutId = window.setTimeout(() => {
        orientationTimeoutId = null;
        updateViewportSize();
      }, 150);
    };

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleOrientationChange);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      resizeObserver = new ResizeObserver(() => {
        scheduleUpdate();
      });
      resizeObserver.observe(containerRef.current);
    }

    updateViewportSize();

    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleOrientationChange);
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      if (orientationTimeoutId !== null) {
        clearTimeout(orientationTimeoutId);
      }
    };
  }, []);

  // Fullscreen support & tracking
  useEffect(() => {
    const isStandalone =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
    const enabled =
      typeof document !== 'undefined' && Boolean(document.fullscreenEnabled) && !isStandalone;
    setCanFullscreen(enabled);
    setIsFullscreen(typeof document !== 'undefined' && Boolean(document.fullscreenElement));

    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const handleToggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          await document.documentElement.requestFullscreen();
        }
      } else {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        }
      }
    } catch (err) {
      console.warn('Fullscreen toggle failed:', err);
    }
  };

  const isLandscape = viewportSize.width >= viewportSize.height;

  // Refs for rendering
  const canvas1Ref = useRef<HTMLCanvasElement | null>(null);
  const canvas2Ref = useRef<HTMLCanvasElement | null>(null);
  const horizontalContainerRef = useRef<HTMLDivElement | null>(null);
  const programmaticScrollTargetRef = useRef<{ idx: number; until: number } | null>(null);
  const scrollSyncRef = useRef<{ itemIndex: number; pageOffset: number } | null>(null);
  const isUserTouchingReelRef = useRef<boolean>(false);
  const lastScrollEventAtRef = useRef<number>(0);
  const scrollSettleTimerRef = useRef<number | null>(null);
  const lastAnchoredWidthRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const lastPaintedChartKeyRef = useRef<string | null>(null);
  const isZoomUpgradedRef = useRef<boolean>(false);
  const toastTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number; time: number; scrollLeft?: number } | null>(
    null,
  );
  const didSwipeRef = useRef<boolean>(false);

  // Stage Zoom & Pan State (1.0 to 3.0)
  const [zoom, setZoom] = useState<number>(1.0);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef<number>(1.0);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const pinchStartRef = useRef<{
    dist: number;
    midpoint: { x: number; y: number };
    zoom: number;
    pan: { x: number; y: number };
  } | null>(null);
  const panStartRef = useRef<{ x: number; y: number } | null>(null);
  const isPinchingRef = useRef<boolean>(false);
  const isPanningRef = useRef<boolean>(false);
  const didPanRef = useRef<boolean>(false);
  const lastTapRef = useRef<{
    time: number;
    x: number;
    y: number;
    hudToggled: boolean;
    prevHudVisible: boolean;
  } | null>(null);

  // 3. Current Item Resolution
  const isAudible = Boolean(audibleChartId);

  const currentSetlist = useMemo(() => {
    if (!setlistId) return null;
    return setlists.find((s) => s.id === setlistId) ?? null;
  }, [setlistId, setlists]);

  const currentItem = useMemo(() => {
    if (isAudible || !currentSetlist) return null;
    return currentSetlist.items[itemIndex] ?? null;
  }, [isAudible, currentSetlist, itemIndex]);

  // Check if landing directly on a section
  const isSectionLanding = currentItem?.kind === 'section';

  const nextTunePreview = useMemo(
    () => getNextTunePreviewForIndex(currentSetlist, itemIndex, charts, songs),
    [currentSetlist, itemIndex, charts, songs],
  );

  const currentItemInstrumentOverride =
    !isAudible && currentItem?.kind === 'chart' ? currentItem.instrumentOverride : undefined;

  const desiredInstrument: InstrumentTransposition =
    sessionInstrumentOverride ?? currentItemInstrumentOverride ?? settings.activeInstrument;

  const effectiveChartId = useMemo(() => {
    if (audibleChartId) return audibleChartId;
    if (sessionVariant && sessionVariant.itemIndex === itemIndex) {
      return sessionVariant.chartId;
    }
    if (currentItem) {
      if (currentItem.kind !== 'chart') return null;
      const baseChart = charts.find((c) => c.id === currentItem.chartId);
      // For standalone PDFs with a per-slot horn override, resolve matching sibling chart if available
      if (
        baseChart &&
        !baseChart.bookId &&
        !baseChart.chordChart &&
        currentItem.instrumentOverride
      ) {
        const basePdf = baseChart.pdfId
          ? pdfFiles.find((p) => p.id === baseChart.pdfId)
          : undefined;
        const baseHorn = baseChart.writtenFor ?? basePdf?.writtenFor;
        if (baseHorn !== currentItem.instrumentOverride) {
          const siblingMatch = charts.find((c) => {
            if (c.songId !== baseChart.songId || c.bookId || c.chordChart) return false;
            const sibPdf = c.pdfId ? pdfFiles.find((p) => p.id === c.pdfId) : undefined;
            return (c.writtenFor ?? sibPdf?.writtenFor) === currentItem.instrumentOverride;
          });
          if (siblingMatch) return siblingMatch.id;
        }
      }
      return currentItem.chartId;
    }
    if (chartId) return chartId;
    return null;
  }, [audibleChartId, sessionVariant, itemIndex, currentItem, charts, pdfFiles, chartId]);

  const currentChart = useMemo(() => {
    if (!effectiveChartId) return null;
    return charts.find((c) => c.id === effectiveChartId) ?? null;
  }, [effectiveChartId, charts]);

  const currentSong = useMemo(() => {
    if (!currentChart) return null;
    return songs.find((s) => s.id === currentChart.songId) ?? null;
  }, [currentChart, songs]);

  // Resolve PDF for chart:
  // Precedence for fakebook charts:
  // (1) local session horn override (selectedBookPdfId)
  // (2) setlist item instrumentOverride
  // (3) settings.activeInstrument
  // (4) fallback to C or first linked PDF for that book
  const resolvePdfForChart = useCallback(
    (
      chart: Chart,
      bookPdfIdOverride?: string | null,
      instrumentOverride?: InstrumentTransposition,
    ): PdfFile | undefined => {
      if (chart.bookId) {
        const matching = pdfFiles.filter((p) => p.bookId === chart.bookId);
        if (matching.length > 0) {
          if (bookPdfIdOverride) {
            const explicit = matching.find((p) => p.id === bookPdfIdOverride);
            if (explicit) return explicit;
          }
          if (instrumentOverride) {
            const overrideMatch = matching.find((p) => p.writtenFor === instrumentOverride);
            if (overrideMatch) return overrideMatch;
          }
          const instMatch = matching.find((p) => p.writtenFor === settings.activeInstrument);
          if (instMatch) return instMatch;
          const cMatch = matching.find((p) => p.writtenFor === 'C');
          if (cMatch) return cMatch;
          return matching[0];
        }
      }
      if (chart.pdfId) {
        const match = pdfFiles.find((p) => p.id === chart.pdfId);
        if (match) return match;
      }
      return undefined;
    },
    [pdfFiles, settings.activeInstrument],
  );

  const isChordChart = Boolean(currentChart?.chordChart);

  const currentPdfFile = useMemo(() => {
    if (!currentChart || currentChart.chordChart) return null;
    return resolvePdfForChart(currentChart, selectedBookPdfId, desiredInstrument);
  }, [currentChart, resolvePdfForChart, selectedBookPdfId, desiredInstrument]);

  const activeWrittenFor: InstrumentTransposition =
    currentPdfFile?.writtenFor ?? currentChart?.writtenFor ?? settings.activeInstrument;

  const activeChordInstrument: InstrumentTransposition = desiredInstrument;

  const calledKeyMismatchLabel = useMemo<string | null>(() => {
    if (isChordChart || isAudible || currentItem?.kind !== 'chart') return null;
    const target = currentItem.targetKey;
    const printed = currentChart?.key;
    if (!target) return null;
    if (!printed) {
      return `PLAY IN ${target.display}`;
    }
    if (target.pitchClass !== printed.pitchClass || target.quality !== printed.quality) {
      return `PLAY IN ${target.display} (chart in ${printed.display})`;
    }
    return null;
  }, [isChordChart, isAudible, currentItem, currentChart?.key]);

  const effectiveChordConcertKey: MusicalKey = useMemo(() => {
    if (liveConcertKey) return liveConcertKey;
    if (!isAudible && currentItem?.kind === 'chart' && currentItem.targetKey) {
      return currentItem.targetKey;
    }
    return currentChart?.key ?? { pitchClass: 0, display: 'C', quality: 'maj' };
  }, [liveConcertKey, isAudible, currentItem, currentChart?.key]);

  const chordKeyHudLabel = useMemo(() => {
    const { concertDisplay, writtenDisplay, instrumentLabel } = formatChordChartKeyLabels(
      effectiveChordConcertKey,
      activeChordInstrument,
    );
    if (activeChordInstrument === 'Bb' || activeChordInstrument === 'Eb') {
      return `${writtenDisplay} (${instrumentLabel})`;
    }
    return concertDisplay;
  }, [effectiveChordConcertKey, activeChordInstrument]);

  const isChartMissingInBookPdf = useCallback(
    (chart: Chart): boolean => {
      if (chart.chordChart || !chart.bookId) return false;
      const resolvedBookPdf = resolveActiveBookPdf(
        chart.bookId,
        pdfFiles,
        settings.activeInstrument,
      );
      return isBookPageMissingInPdf(chart.bookPage, resolvedBookPdf);
    },
    [pdfFiles, settings.activeInstrument],
  );

  // Unified flat list of every available chart/variant for currentSong:
  // - Standalone sibling Charts: 1 row per chart
  // - Fakebook Charts: 1 row per linked PdfFile scan where the page is not missing
  const chartVariants = useMemo<ChartVariantOption[]>(() => {
    if (!currentSong) return [];
    const bookTitlesById = new Map(books.map((b) => [b.id, b.title]));
    const pdfFilesById = new Map(pdfFiles.map((p) => [p.id, p]));
    const bookPdfsByBookId = buildBookPdfsByBookId(pdfFiles);
    const songCharts = sortChartsByPreference(
      charts.filter((c) => c.songId === currentSong.id),
      {
        preferredBookIds: settings.preferredBookIds,
        activeInstrument: settings.activeInstrument,
        bookTitlesById,
        pdfFilesById,
        bookPdfsByBookId,
      },
    );
    const variants: ChartVariantOption[] = [];

    for (const c of songCharts) {
      if (c.chordChart) {
        const book = c.bookId ? books.find((b) => b.id === c.bookId) : undefined;
        const title = book?.title || c.label || 'Chord Chart';
        variants.push({
          id: c.id,
          chart: c,
          isFakebookScan: false,
          isChordChart: true,
          title,
          writtenFor: settings.activeInstrument,
          keyDisplay: c.key?.display,
          pageCount: c.pageCount,
          isActive: c.id === currentChart?.id,
        });
        continue;
      }

      if (c.bookId) {
        const book = books.find((b) => b.id === c.bookId);
        const bookPdfs = pdfFiles
          .filter((p) => p.bookId === c.bookId)
          .sort(
            (a, b) =>
              (TRANSPOSITION_ORDER[a.writtenFor] ?? 99) -
                (TRANSPOSITION_ORDER[b.writtenFor] ?? 99) || a.filename.localeCompare(b.filename),
          );

        for (const pdfFile of bookPdfs) {
          if (isBookPageMissingInPdf(c.bookPage, pdfFile)) continue;
          const baseTitle = book?.title || c.label || pdfFile.filename.replace(/\.pdf$/i, '');
          variants.push({
            id: `${c.id}::${pdfFile.id}`,
            chart: c,
            pdfFile,
            isFakebookScan: true,
            title: `${baseTitle} · ${pdfFile.writtenFor}`,
            writtenFor: pdfFile.writtenFor,
            keyDisplay: c.key?.display,
            pageCount: c.pageCount,
            isActive: c.id === currentChart?.id && currentPdfFile?.id === pdfFile.id,
          });
        }
      } else {
        const pdfFile = c.pdfId ? pdfFiles.find((p) => p.id === c.pdfId) : undefined;
        const writtenFor: InstrumentTransposition = c.writtenFor ?? pdfFile?.writtenFor ?? 'C';
        const title = c.label || pdfFile?.filename?.replace(/\.pdf$/i, '') || 'Standalone Chart';
        variants.push({
          id: c.id,
          chart: c,
          pdfFile,
          isFakebookScan: false,
          title,
          writtenFor,
          keyDisplay: c.key?.display,
          pageCount: c.pageCount,
          isActive: c.id === currentChart?.id,
        });
      }
    }

    return variants;
  }, [
    currentSong,
    charts,
    books,
    pdfFiles,
    currentChart?.id,
    currentPdfFile?.id,
    settings.preferredBookIds,
    settings.activeInstrument,
  ]);

  const isQueueMode = Boolean(
    !currentSetlist && !isAudible && queueChartIds && queueChartIds.length > 0,
  );
  const isBookMode = Boolean(
    !isQueueMode && currentChart?.bookId && (!currentSetlist || isAudible),
  );

  const bookCharts = useMemo(() => {
    if (!isBookMode || !currentChart?.bookId) return [];
    const bookId = currentChart.bookId;
    return charts
      .filter((c) => c.bookId === bookId && !isChartMissingInBookPdf(c))
      .sort((a, b) => {
        const pageA = a.bookPage ?? a.pdfStartPage ?? 0;
        const pageB = b.bookPage ?? b.pdfStartPage ?? 0;
        if (pageA !== pageB) return pageA - pageB;
        return a.id.localeCompare(b.id);
      });
  }, [isBookMode, currentChart?.bookId, charts, isChartMissingInBookPdf]);

  const currentBookChartIdx = useMemo(() => {
    if (!currentChart || bookCharts.length === 0) return -1;
    return bookCharts.findIndex((c) => c.id === currentChart.id);
  }, [currentChart, bookCharts]);

  const pendingStartPageIndexRef = useRef<number | null>(null);

  // Active key
  const activeKey = useMemo(() => {
    if (currentItem && currentItem.kind === 'chart' && currentItem.targetKey) {
      return currentItem.targetKey;
    }
    if (currentItem && currentItem.kind === 'placeholder' && currentItem.key) {
      return currentItem.key;
    }
    return currentChart?.key ?? null;
  }, [currentItem, currentChart]);

  // Resolved 1-indexed PDF page numbers
  const resolvedPages = useMemo(() => {
    if (!currentChart || !currentPdfFile) return [];
    return resolveChartPdfPages(currentChart, currentPdfFile, {
      targetKey: activeKey ?? undefined,
      activeInstrument: activeWrittenFor,
    });
  }, [currentChart, currentPdfFile, activeKey, activeWrittenFor]);

  const resolvedStartPage = resolvedPages[0] ?? 1;
  const fixPageMaxPdfPage = Math.max(1, currentPdfFile?.pageCount || resolvedStartPage);
  const previewStartPage = Math.max(
    1,
    Math.min(fixPageMaxPdfPage, resolvedStartPage + fixPageDelta),
  );

  // Apply live fixPageDelta while Fix Page dock is open so the canvas re-renders immediately
  const displayPages = useMemo(() => {
    if (!isFixPageOpen || !currentPdfFile || fixPageDelta === 0) {
      return resolvedPages;
    }
    const effectiveDelta = previewStartPage - resolvedStartPage;
    return resolvedPages.map((p) => Math.max(1, Math.min(fixPageMaxPdfPage, p + effectiveDelta)));
  }, [
    isFixPageOpen,
    currentPdfFile,
    fixPageDelta,
    resolvedPages,
    resolvedStartPage,
    previewStartPage,
    fixPageMaxPdfPage,
  ]);

  const isHorizontalMode = settings.readerMode === 'horizontal';

  const isLandscapeSpread = isLandscape && displayPages.length >= 2;
  const page1Num =
    displayPages.length > 0
      ? displayPages[Math.min(chartPageIndex, displayPages.length - 1)]
      : undefined;
  const page2Num = isLandscapeSpread ? displayPages[chartPageIndex + 1] : undefined;

  // Build Continuous Setlist Reel slides (used in Horizontal mode)
  const queueSetlistItems = useMemo<SetlistItem[] | undefined>(() => {
    if (!isQueueMode || !queueChartIds || queueChartIds.length === 0) return undefined;
    return queueChartIds.map((cid, idx) => ({
      id: `queue-${idx}-${cid}`,
      kind: 'chart' as const,
      chartId: cid,
    }));
  }, [isQueueMode, queueChartIds]);

  const activeReelItemIndex = isAudible ? 0 : itemIndex;

  const reelSlides = useMemo(() => {
    if (!isHorizontalMode) return [];
    const setlistItems = !isAudible ? (currentSetlist?.items ?? queueSetlistItems) : undefined;
    return buildStageReel({
      setlistItems,
      standaloneChartId: setlistItems ? null : effectiveChartId,
      charts,
      songs,
      pdfFiles,
      activeInstrument: settings.activeInstrument,
      sessionVariant: !isAudible ? sessionVariant : null,
      selectedBookPdfOverride: selectedBookPdfId
        ? { itemIndex: activeReelItemIndex, pdfId: selectedBookPdfId }
        : null,
      sessionInstrumentOverride: sessionInstrumentOverride
        ? { itemIndex: activeReelItemIndex, instrument: sessionInstrumentOverride }
        : null,
      fixPageOverride:
        isFixPageOpen && fixPageDelta !== 0
          ? { itemIndex: activeReelItemIndex, delta: fixPageDelta }
          : null,
    });
  }, [
    isHorizontalMode,
    isAudible,
    currentSetlist?.items,
    queueSetlistItems,
    effectiveChartId,
    charts,
    songs,
    pdfFiles,
    settings.activeInstrument,
    sessionVariant,
    selectedBookPdfId,
    sessionInstrumentOverride,
    activeReelItemIndex,
    isFixPageOpen,
    fixPageDelta,
  ]);

  const isTwoUpRibbon = isLandscape && reelSlides.length > 1;

  const [activeSlideIndex, setActiveSlideIndex] = useState<number>(() =>
    findSlideIndexForPosition(reelSlides, activeReelItemIndex, chartPageIndex),
  );
  const activeSlideIndexRef = useRef<number>(activeSlideIndex);
  activeSlideIndexRef.current = activeSlideIndex;

  const syncReaderStateToSlide = useCallback(
    (slide: (typeof reelSlides)[number]) => {
      scrollSyncRef.current = {
        itemIndex: slide.setlistItemIndex,
        pageOffset: slide.pageOffset,
      };
      setChartPageIndex((prev) => (prev === slide.pageOffset ? prev : slide.pageOffset));

      if (!isAudible && currentSetlist && slide.setlistItemIndex !== readerState.value.itemIndex) {
        const targetItem = currentSetlist.items[slide.setlistItemIndex];
        if (targetItem) {
          readerState.value = {
            ...readerState.value,
            itemIndex: slide.setlistItemIndex,
            chartId: targetItem.kind === 'chart' ? targetItem.chartId : null,
          };
        }
      } else if (
        !isAudible &&
        isQueueMode &&
        queueChartIds &&
        slide.setlistItemIndex !== readerState.value.itemIndex
      ) {
        const targetChartId = queueChartIds[slide.setlistItemIndex] ?? null;
        readerState.value = {
          ...readerState.value,
          itemIndex: slide.setlistItemIndex,
          chartId: targetChartId,
        };
      }
    },
    [isAudible, currentSetlist, isQueueMode, queueChartIds],
  );

  const handleHorizontalScroll = useCallback(() => {
    const container = horizontalContainerRef.current;
    if (!container || !isHorizontalMode || reelSlides.length === 0) return;

    const containerWidth = container.clientWidth;
    if (containerWidth <= 0) return;

    // Guard against mid-rotation / resize `onScroll` races before re-anchor `useLayoutEffect` runs
    if (
      lastAnchoredWidthRef.current > 0 &&
      Math.abs(containerWidth - lastAnchoredWidthRef.current) > 2
    ) {
      return;
    }
    if (
      typeof window !== 'undefined' &&
      window.innerWidth > 0 &&
      window.innerHeight > 0 &&
      window.innerWidth >= window.innerHeight !== isLandscape
    ) {
      return;
    }

    const stepPx = getRibbonStepPx(container, isTwoUpRibbon);
    if (stepPx <= 0) return;

    lastScrollEventAtRef.current = Date.now();

    const nextSlideIdx = Math.max(
      0,
      Math.min(reelSlides.length - 1, Math.round(container.scrollLeft / stepPx)),
    );

    const progTarget = programmaticScrollTargetRef.current;
    if (progTarget && Date.now() < progTarget.until) {
      if (nextSlideIdx === progTarget.idx) {
        programmaticScrollTargetRef.current = null;
      }
      return;
    }
    programmaticScrollTargetRef.current = null;

    if (nextSlideIdx !== activeSlideIndexRef.current) {
      activeSlideIndexRef.current = nextSlideIdx;
      // Defer React state + offscreen <canvas> mount/unmount until iPadOS Safari's
      // scroll gesture/momentum pauses (~120ms) so zero <canvas> DOM mutations occur
      // mid-gesture (prevents WebKit UIScrollView scroll-snap wedging on consecutive PDFs).
      if (scrollSettleTimerRef.current !== null) {
        window.clearTimeout(scrollSettleTimerRef.current);
      }
      const pendingIdx = nextSlideIdx;
      scrollSettleTimerRef.current = window.setTimeout(() => {
        scrollSettleTimerRef.current = null;
        const settledIdx = activeSlideIndexRef.current;
        const idxToCommit = settledIdx === pendingIdx ? pendingIdx : settledIdx;
        setActiveSlideIndex(idxToCommit);
        const slide = reelSlides[idxToCommit];
        if (slide) {
          syncReaderStateToSlide(slide);
        }
        // Gently align to the exact tile boundary once momentum pauses and finger is up
        // (replaces WebKit's buggy `mandatory` snap-lock on iPadOS Safari).
        const el = horizontalContainerRef.current;
        if (el && !isUserTouchingReelRef.current && typeof el.scrollTo === 'function') {
          const currentStepPx = getRibbonStepPx(el, isTwoUpRibbon);
          const alignedLeft = idxToCommit * currentStepPx;
          if (Math.abs(el.scrollLeft - alignedLeft) > 2) {
            programmaticScrollTargetRef.current = { idx: idxToCommit, until: Date.now() + 300 };
            el.scrollTo({ left: alignedLeft, behavior: 'smooth' });
          }
        }
      }, 140);
    }
  }, [isHorizontalMode, isLandscape, isTwoUpRibbon, reelSlides, syncReaderStateToSlide]);

  useEffect(() => {
    return () => {
      if (scrollSettleTimerRef.current !== null) {
        window.clearTimeout(scrollSettleTimerRef.current);
        scrollSettleTimerRef.current = null;
      }
    };
  }, []);

  const scrollToReelSlide = useCallback(
    (targetIdx: number, behavior: 'smooth' | 'auto' = 'smooth') => {
      if (reelSlides.length === 0) return;
      const clampedIdx = Math.max(0, Math.min(reelSlides.length - 1, targetIdx));
      const targetSlide = reelSlides[clampedIdx];
      if (!targetSlide) return;

      activeSlideIndexRef.current = clampedIdx;
      setActiveSlideIndex(clampedIdx);
      syncReaderStateToSlide(targetSlide);

      const container = horizontalContainerRef.current;
      if (container) {
        const stepPx = getRibbonStepPx(container, isTwoUpRibbon);
        const left = clampedIdx * stepPx;
        if (behavior === 'smooth' && typeof container.scrollTo === 'function') {
          programmaticScrollTargetRef.current = { idx: clampedIdx, until: Date.now() + 450 };
          container.scrollTo({ left, behavior: 'smooth' });
        } else if (typeof container.scrollTo === 'function') {
          programmaticScrollTargetRef.current = null;
          container.scrollTo({ left, behavior: 'auto' });
        } else {
          programmaticScrollTargetRef.current = null;
          container.scrollLeft = left;
        }
      }
    },
    [isTwoUpRibbon, reelSlides, syncReaderStateToSlide],
  );

  const resetZoom = useCallback(() => {
    setZoom(1.0);
    setPan({ x: 0, y: 0 });
    zoomRef.current = 1.0;
    panRef.current = { x: 0, y: 0 };
  }, []);

  const prevNavRef = useRef({
    chartPageIndex,
    itemIndex,
    chartId: currentChart?.id,
    isLandscape,
    activeSlideIndex,
  });

  // Auto-reset zoom & pan whenever navigation position or orientation changes
  useEffect(() => {
    const prev = prevNavRef.current;
    const changed =
      prev.chartPageIndex !== chartPageIndex ||
      prev.itemIndex !== itemIndex ||
      prev.chartId !== currentChart?.id ||
      prev.isLandscape !== isLandscape ||
      prev.activeSlideIndex !== activeSlideIndex;

    prevNavRef.current = {
      chartPageIndex,
      itemIndex,
      chartId: currentChart?.id,
      isLandscape,
      activeSlideIndex,
    };

    if (changed) {
      resetZoom();
    }
  }, [chartPageIndex, itemIndex, currentChart?.id, isLandscape, activeSlideIndex, resetZoom]);

  // Toast banner trigger
  const showToast = useCallback((title: string, subtitle?: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ title, subtitle });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 1500);
  }, []);

  // Reset ephemeral stage overrides whenever the active song or setlist slot changes
  const currentSongId = currentSong?.id ?? null;
  useEffect(() => {
    void currentSongId;
    void itemIndex;
    setSelectedBookPdfId(null);
    setSessionVariant(null);
    setSessionInstrumentOverride(null);
    setDismissedCalledKey(false);
  }, [currentSongId, itemIndex]);

  // Reset page index and UI dock state on external chart switch (preserving scroll-driven pageOffset)
  useLayoutEffect(() => {
    if (effectiveChartId) {
      // Trigger reset on chart change
    }
    const scrollSynced = scrollSyncRef.current;
    if (scrollSynced && scrollSynced.itemIndex === itemIndex) {
      setChartPageIndex(scrollSynced.pageOffset);
    } else {
      const initialPageIndex = pendingStartPageIndexRef.current ?? 0;
      pendingStartPageIndexRef.current = null;
      setChartPageIndex(initialPageIndex);
      programmaticScrollTargetRef.current = null;
    }
    setIsFixPageOpen(false);
    setIsChordKeyPickerOpen(false);
    setLiveConcertKey(null);
    setFixPageDelta(0);
    setRotateCueDismissed(false);
  }, [effectiveChartId, itemIndex]);

  // Re-anchor horizontal reel scrollLeft on initial open, orientation flips, drawer jumps,
  // mode toggles, and Audible open/return (synchronous before paint -> zero jump).
  const prevAnchorLayoutRef = useRef({
    isLandscape,
    width: viewportSize.width,
    isHorizontalMode,
    isAudible,
    setlistId: currentSetlist?.id ?? null,
  });

  useLayoutEffect(() => {
    const prevLayout = prevAnchorLayoutRef.current;
    const layoutChanged =
      prevLayout.isLandscape !== isLandscape ||
      prevLayout.width !== viewportSize.width ||
      prevLayout.isHorizontalMode !== isHorizontalMode ||
      prevLayout.isAudible !== isAudible ||
      prevLayout.setlistId !== (currentSetlist?.id ?? null);

    prevAnchorLayoutRef.current = {
      isLandscape,
      width: viewportSize.width,
      isHorizontalMode,
      isAudible,
      setlistId: currentSetlist?.id ?? null,
    };

    if (!isHorizontalMode || reelSlides.length === 0) {
      scrollSyncRef.current = null;
      lastAnchoredWidthRef.current = 0;
      return;
    }

    const synced = scrollSyncRef.current;
    if (
      !layoutChanged &&
      synced &&
      synced.itemIndex === activeReelItemIndex &&
      synced.pageOffset === chartPageIndex
    ) {
      scrollSyncRef.current = null;
      return;
    }

    // Never hijack container.scrollLeft while the user is actively dragging/scrolling
    // or while iPadOS Safari's post-lift momentum inertia is still gliding,
    // unless a real layout/orientation/setlist change requires re-anchoring.
    if (
      !layoutChanged &&
      (isUserTouchingReelRef.current || Date.now() - lastScrollEventAtRef.current < 800)
    ) {
      return;
    }

    scrollSyncRef.current = null;
    const targetSlideIdx = findSlideIndexForPosition(
      reelSlides,
      activeReelItemIndex,
      chartPageIndex,
    );

    // If the ribbon is already positioned on this exact slide and layout didn't change,
    // do NOT overwrite container.scrollLeft (setting scrollLeft kills iPadOS momentum!).
    if (!layoutChanged && activeSlideIndexRef.current === targetSlideIdx) {
      return;
    }

    activeSlideIndexRef.current = targetSlideIdx;
    setActiveSlideIndex(targetSlideIdx);
    programmaticScrollTargetRef.current = null;

    const container = horizontalContainerRef.current;
    if (container) {
      if (container.clientWidth > 0) {
        lastAnchoredWidthRef.current = container.clientWidth;
      }
      container.scrollLeft = targetSlideIdx * getRibbonStepPx(container, isTwoUpRibbon);
    }
  }, [
    isHorizontalMode,
    isLandscape,
    isTwoUpRibbon,
    viewportSize.width,
    isAudible,
    currentSetlist?.id,
    activeReelItemIndex,
    chartPageIndex,
    effectiveChartId,
    reelSlides,
  ]);

  const switchToBookChart = useCallback(
    (targetChart: Chart, landOnLastPage: boolean) => {
      const s = songs.find((song) => song.id === targetChart.songId);
      const toastTitle = s?.title ?? targetChart.label ?? 'Chart';
      const toastSub = targetChart.key?.display ? `Key: ${targetChart.key.display}` : '';
      showToast(toastTitle, toastSub);

      let targetPageIndex = 0;
      if (landOnLastPage) {
        const targetPdf = resolvePdfForChart(targetChart);
        if (targetPdf) {
          const targetPages = resolveChartPdfPages(targetChart, targetPdf, {
            targetKey: targetChart.key ?? undefined,
            activeInstrument: targetPdf.writtenFor ?? settings.activeInstrument,
          });
          if (targetPages.length > 1) {
            targetPageIndex = isLandscape
              ? Math.max(0, targetPages.length - 2)
              : targetPages.length - 1;
          }
        }
      }

      pendingStartPageIndexRef.current = targetPageIndex;
      setChartPageIndex(targetPageIndex);
      setSelectedBookPdfId(null);
      setFixPageDelta(0);
      setIsFixPageOpen(false);
      resetZoom();
      switchChartInReader(targetChart.id);
    },
    [songs, showToast, resolvePdfForChart, settings.activeInstrument, isLandscape, resetZoom],
  );

  // Navigation handlers
  const goToNext = useCallback(() => {
    setIsHudVisible(false);
    setIsDrawerOpen(false);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
    setIsEditionPickerOpen(false);

    if (isHorizontalMode) {
      const turnStep = isLandscape ? (settings.landscapeTurnStep ?? 1) : 1;
      if (reelSlides.length > 0 && activeSlideIndexRef.current < reelSlides.length - 1) {
        const nextIdx = Math.min(reelSlides.length - 1, activeSlideIndexRef.current + turnStep);
        scrollToReelSlide(nextIdx, 'smooth');
        return;
      }
      if (currentSetlist && !isAudible) {
        showToast('End of Setlist');
        return;
      }
      if (isBookMode && bookCharts.length > 1) {
        if (currentBookChartIdx >= 0 && currentBookChartIdx < bookCharts.length - 1) {
          switchToBookChart(bookCharts[currentBookChartIdx + 1], false);
        } else {
          showToast('End of Book');
        }
        return;
      }
      if (isQueueMode && queueChartIds && queueChartIds.length > 1) {
        showToast('End of Queue');
      }
      return;
    }

    const step = settings.landscapeSpreadStep ?? 2;
    // If multi-page chart and not on last page
    if (resolvedPages.length > 0) {
      if (isLandscapeSpread) {
        if (chartPageIndex + step < resolvedPages.length) {
          setChartPageIndex((p) => Math.min(resolvedPages.length - 1, p + step));
          return;
        }
      } else {
        if (chartPageIndex < resolvedPages.length - 1) {
          setChartPageIndex((p) => p + 1);
          return;
        }
      }
    }

    // End of chart reached -> step to next item in setlist, or next chart in book
    if (currentSetlist && !isAudible) {
      const currentIdx = readerState.value.itemIndex;
      const nextIdx = currentIdx + 1;
      if (nextIdx < currentSetlist.items.length) {
        const nextItem = currentSetlist.items[nextIdx];
        let toastTitle = '';
        let toastSub = '';

        if (nextItem.kind === 'section') {
          toastTitle = nextItem.title;
          toastSub = 'Section';
        } else if (nextItem.kind === 'placeholder') {
          toastTitle = nextItem.title;
          toastSub = nextItem.key?.display ? `Key: ${nextItem.key.display}` : '';
        } else if (nextItem.kind === 'chart') {
          const c = charts.find((chart) => chart.id === nextItem.chartId);
          const s = songs.find((song) => song.id === c?.songId);
          toastTitle = s?.title ?? c?.label ?? 'Chart';
          const keyDisplay = nextItem.targetKey?.display ?? c?.key?.display;
          toastSub = keyDisplay ? `Key: ${keyDisplay}` : '';
        }

        showToast(toastTitle, toastSub);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: nextIdx,
          chartId: nextItem.kind === 'chart' ? nextItem.chartId : null,
        };
      } else {
        showToast('End of Setlist');
      }
      return;
    }

    if (isBookMode && bookCharts.length > 1) {
      if (currentBookChartIdx >= 0 && currentBookChartIdx < bookCharts.length - 1) {
        switchToBookChart(bookCharts[currentBookChartIdx + 1], false);
      } else {
        showToast('End of Book');
      }
      return;
    }

    if (!currentSetlist && !isAudible && queueChartIds && queueChartIds.length > 1) {
      const nextIdx = itemIndex + 1;
      if (nextIdx < queueChartIds.length) {
        const nextChartId = queueChartIds[nextIdx];
        const c = charts.find((chart) => chart.id === nextChartId);
        const s = songs.find((song) => song.id === c?.songId);
        showToast(s?.title ?? c?.label ?? 'Chart', `${nextIdx + 1} / ${queueChartIds.length}`);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: nextIdx,
          chartId: nextChartId,
        };
      } else {
        showToast('End of Queue');
      }
    }
  }, [
    isHorizontalMode,
    isLandscape,
    reelSlides.length,
    scrollToReelSlide,
    resolvedPages.length,
    isLandscapeSpread,
    settings.landscapeSpreadStep,
    settings.landscapeTurnStep,
    chartPageIndex,
    isAudible,
    currentSetlist,
    isQueueMode,
    queueChartIds,
    itemIndex,
    charts,
    songs,
    showToast,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
  ]);

  const goToPrev = useCallback(() => {
    setIsHudVisible(false);
    setIsDrawerOpen(false);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
    setIsEditionPickerOpen(false);

    if (isHorizontalMode) {
      const turnStep = isLandscape ? (settings.landscapeTurnStep ?? 1) : 1;
      if (reelSlides.length > 0 && activeSlideIndexRef.current > 0) {
        const prevIdx = Math.max(0, activeSlideIndexRef.current - turnStep);
        scrollToReelSlide(prevIdx, 'smooth');
        return;
      }
      if (currentSetlist && !isAudible) {
        showToast('Start of Setlist');
        return;
      }
      if (isBookMode && bookCharts.length > 1) {
        if (currentBookChartIdx > 0) {
          switchToBookChart(bookCharts[currentBookChartIdx - 1], true);
        } else {
          showToast('Start of Book');
        }
        return;
      }
      if (isQueueMode && queueChartIds && queueChartIds.length > 1) {
        showToast('Start of Queue');
      }
      return;
    }

    const step = settings.landscapeSpreadStep ?? 2;
    // If multi-page chart and not on first page
    if (resolvedPages.length > 0) {
      if (isLandscapeSpread) {
        if (chartPageIndex > 0) {
          setChartPageIndex((p) => Math.max(0, p - step));
          return;
        }
      } else {
        if (chartPageIndex > 0) {
          setChartPageIndex((p) => p - 1);
          return;
        }
      }
    }

    // Beginning of chart reached -> step to prev item in setlist, or prev chart in book
    if (currentSetlist && !isAudible) {
      const currentIdx = readerState.value.itemIndex;
      const prevIdx = currentIdx - 1;
      if (prevIdx >= 0) {
        const prevItem = currentSetlist.items[prevIdx];
        let toastTitle = '';
        let toastSub = '';

        if (prevItem.kind === 'section') {
          toastTitle = prevItem.title;
          toastSub = 'Section';
        } else if (prevItem.kind === 'placeholder') {
          toastTitle = prevItem.title;
          toastSub = prevItem.key?.display ? `Key: ${prevItem.key.display}` : '';
        } else if (prevItem.kind === 'chart') {
          const c = charts.find((chart) => chart.id === prevItem.chartId);
          const s = songs.find((song) => song.id === c?.songId);
          toastTitle = s?.title ?? c?.label ?? 'Chart';
          const keyDisplay = prevItem.targetKey?.display ?? c?.key?.display;
          toastSub = keyDisplay ? `Key: ${keyDisplay}` : '';
        }

        showToast(toastTitle, toastSub);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: prevIdx,
          chartId: prevItem.kind === 'chart' ? prevItem.chartId : null,
        };
      } else {
        showToast('Start of Setlist');
      }
      return;
    }

    if (isBookMode && bookCharts.length > 1) {
      if (currentBookChartIdx > 0) {
        switchToBookChart(bookCharts[currentBookChartIdx - 1], true);
      } else {
        showToast('Start of Book');
      }
      return;
    }

    if (isQueueMode && queueChartIds && queueChartIds.length > 1) {
      const prevIdx = itemIndex - 1;
      if (prevIdx >= 0) {
        const prevChartId = queueChartIds[prevIdx];
        const c = charts.find((chart) => chart.id === prevChartId);
        const s = songs.find((song) => song.id === c?.songId);
        showToast(s?.title ?? c?.label ?? 'Chart', `${prevIdx + 1} / ${queueChartIds.length}`);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: prevIdx,
          chartId: prevChartId,
        };
      } else {
        showToast('Start of Queue');
      }
    }
  }, [
    isHorizontalMode,
    isLandscape,
    reelSlides.length,
    scrollToReelSlide,
    resolvedPages.length,
    isLandscapeSpread,
    settings.landscapeSpreadStep,
    settings.landscapeTurnStep,
    chartPageIndex,
    isAudible,
    currentSetlist,
    isQueueMode,
    queueChartIds,
    itemIndex,
    charts,
    songs,
    showToast,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
  ]);

  const goToNextTune = useCallback(() => {
    setIsFixPageOpen(false);
    setFixPageDelta(0);

    if (currentSetlist && !isAudible) {
      let nextIdx = itemIndex + 1;
      while (nextIdx < currentSetlist.items.length) {
        const item = currentSetlist.items[nextIdx];
        if (item.kind === 'section') {
          showToast(item.title, 'Section');
          nextIdx++;
        } else {
          break;
        }
      }
      if (nextIdx < currentSetlist.items.length) {
        const nextItem = currentSetlist.items[nextIdx];
        let toastTitle = '';
        let toastSub = '';
        if (nextItem.kind === 'placeholder') {
          toastTitle = nextItem.title;
          toastSub = nextItem.key?.display ? `Key: ${nextItem.key.display}` : '';
        } else if (nextItem.kind === 'chart') {
          const c = charts.find((chart) => chart.id === nextItem.chartId);
          const s = songs.find((song) => song.id === c?.songId);
          toastTitle = s?.title ?? c?.label ?? 'Chart';
          const keyDisplay = nextItem.targetKey?.display ?? c?.key?.display;
          toastSub = keyDisplay ? `Key: ${keyDisplay}` : '';
        }
        showToast(toastTitle, toastSub);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: nextIdx,
          chartId: nextItem.kind === 'chart' ? nextItem.chartId : null,
        };
      } else {
        showToast('End of Setlist');
      }
      return;
    }

    if (isBookMode && bookCharts.length > 1) {
      if (currentBookChartIdx >= 0 && currentBookChartIdx < bookCharts.length - 1) {
        switchToBookChart(bookCharts[currentBookChartIdx + 1], false);
      } else {
        showToast('End of Book');
      }
      return;
    }

    if (!currentSetlist && !isAudible && queueChartIds && queueChartIds.length > 1) {
      const nextIdx = itemIndex + 1;
      if (nextIdx < queueChartIds.length) {
        const nextChartId = queueChartIds[nextIdx];
        const c = charts.find((chart) => chart.id === nextChartId);
        const s = songs.find((song) => song.id === c?.songId);
        showToast(s?.title ?? c?.label ?? 'Chart', `${nextIdx + 1} / ${queueChartIds.length}`);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: nextIdx,
          chartId: nextChartId,
        };
      } else {
        showToast('End of Queue');
      }
    }
  }, [
    isAudible,
    currentSetlist,
    queueChartIds,
    itemIndex,
    charts,
    songs,
    showToast,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
  ]);

  const goToPrevTune = useCallback(() => {
    setIsFixPageOpen(false);
    setFixPageDelta(0);

    if (currentSetlist && !isAudible) {
      let prevIdx = itemIndex - 1;
      while (prevIdx >= 0) {
        const item = currentSetlist.items[prevIdx];
        if (item.kind === 'section') {
          showToast(item.title, 'Section');
          prevIdx--;
        } else {
          break;
        }
      }
      if (prevIdx >= 0) {
        const prevItem = currentSetlist.items[prevIdx];
        let toastTitle = '';
        let toastSub = '';
        if (prevItem.kind === 'placeholder') {
          toastTitle = prevItem.title;
          toastSub = prevItem.key?.display ? `Key: ${prevItem.key.display}` : '';
        } else if (prevItem.kind === 'chart') {
          const c = charts.find((chart) => chart.id === prevItem.chartId);
          const s = songs.find((song) => song.id === c?.songId);
          toastTitle = s?.title ?? c?.label ?? 'Chart';
          const keyDisplay = prevItem.targetKey?.display ?? c?.key?.display;
          toastSub = keyDisplay ? `Key: ${keyDisplay}` : '';
        }
        showToast(toastTitle, toastSub);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: prevIdx,
          chartId: prevItem.kind === 'chart' ? prevItem.chartId : null,
        };
      } else {
        showToast('Start of Setlist');
      }
      return;
    }

    if (isBookMode && bookCharts.length > 1) {
      if (currentBookChartIdx > 0) {
        switchToBookChart(bookCharts[currentBookChartIdx - 1], false);
      } else {
        showToast('Start of Book');
      }
      return;
    }

    if (!currentSetlist && !isAudible && queueChartIds && queueChartIds.length > 1) {
      const prevIdx = itemIndex - 1;
      if (prevIdx >= 0) {
        const prevChartId = queueChartIds[prevIdx];
        const c = charts.find((chart) => chart.id === prevChartId);
        const s = songs.find((song) => song.id === c?.songId);
        showToast(s?.title ?? c?.label ?? 'Chart', `${prevIdx + 1} / ${queueChartIds.length}`);
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        readerState.value = {
          ...readerState.value,
          itemIndex: prevIdx,
          chartId: prevChartId,
        };
      } else {
        showToast('Start of Queue');
      }
    }
  }, [
    isAudible,
    currentSetlist,
    queueChartIds,
    itemIndex,
    charts,
    songs,
    showToast,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
  ]);

  // Touch Swipe, Pinch Zoom, Pan & Tap gesture handlers
  const isZoomableSlide = isHorizontalMode
    ? reelSlides[activeSlideIndex]?.kind === 'pdf-pages'
    : !isChordChart && !isSectionLanding && currentItem?.kind !== 'placeholder';
  const isHorizontalModeRef = useRef(isHorizontalMode);
  const isTwoUpRibbonRef = useRef(isTwoUpRibbon);
  const isBookModeRef = useRef(isBookMode);
  const isChordChartRef = useRef(isChordChart);
  const isZoomableSlideRef = useRef(isZoomableSlide);
  const goToPrevRef = useRef(goToPrev);
  const goToNextRef = useRef(goToNext);
  const isHudVisibleRef = useRef(isHudVisible);

  useLayoutEffect(() => {
    isHorizontalModeRef.current = isHorizontalMode;
    isTwoUpRibbonRef.current = isTwoUpRibbon;
    isBookModeRef.current = isBookMode;
    isChordChartRef.current = isChordChart;
    isZoomableSlideRef.current = isZoomableSlide;
    goToPrevRef.current = goToPrev;
    goToNextRef.current = goToNext;
    isHudVisibleRef.current = isHudVisible;
  });

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable
      ) {
        return;
      }

      const matchKey = (key: string, evt: KeyboardEvent) => {
        if (key === evt.key || key === evt.code) return true;
        if ((key === ' ' || key === 'Space') && (evt.key === ' ' || evt.code === 'Space')) {
          return true;
        }
        return false;
      };

      const isPrev = (settings.pedalPrevKeys || []).some((k) => matchKey(k, e));
      const isNext = (settings.pedalNextKeys || []).some((k) => matchKey(k, e));

      if (isPrev) {
        e.preventDefault();
        goToPrevRef.current();
      } else if (isNext) {
        e.preventDefault();
        goToNextRef.current();
      } else if (
        (e.key === 'l' || e.key === 'L') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        currentChart
      ) {
        e.preventDefault();
        setIsLabelDockOpen((v) => !v);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (isDrawerOpen) setIsDrawerOpen(false);
        else if (isEditionPickerOpen) setIsEditionPickerOpen(false);
        else if (isLabelDockOpen) setIsLabelDockOpen(false);
        else if (isFixPageOpen) {
          setIsFixPageOpen(false);
          setFixPageDelta(0);
        } else setIsHudVisible((v) => !v);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isDrawerOpen,
    isEditionPickerOpen,
    isLabelDockOpen,
    isFixPageOpen,
    settings.pedalNextKeys,
    settings.pedalPrevKeys,
  ]);

  const handleTouchStart = (e: TouchEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, [data-interactive="true"]')) {
      touchStartRef.current = null;
      pinchStartRef.current = null;
      return;
    }

    if (e.touches.length === 2 && isZoomableSlideRef.current) {
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const dist = getTouchDistance(t1, t2);
      const midpoint = getTouchMidpoint(t1, t2);
      pinchStartRef.current = {
        dist,
        midpoint,
        zoom: zoomRef.current,
        pan: { ...panRef.current },
      };
      isPinchingRef.current = true;
      touchStartRef.current = null;
      return;
    }

    if (e.touches.length === 1) {
      const touch = e.touches[0];
      const scrollEl = horizontalContainerRef.current;
      touchStartRef.current = {
        x: touch.clientX,
        y: touch.clientY,
        time: Date.now(),
        scrollLeft: scrollEl ? scrollEl.scrollLeft : 0,
      };
      panStartRef.current = { ...panRef.current };
      isPanningRef.current = false;
      didPanRef.current = false;
      isUserTouchingReelRef.current = isHorizontalModeRef.current;
    }
  };

  const handleTouchMove = (e: TouchEvent) => {
    if (isChordChartRef.current) {
      if (e.touches.length === 1 && touchStartRef.current) {
        const touch = e.touches[0];
        const dx = touch.clientX - touchStartRef.current.x;
        const dy = touch.clientY - touchStartRef.current.y;
        if (Math.hypot(dx, dy) > 10) {
          didPanRef.current = true;
        }
      }
      return;
    }

    // 1. Two-finger Pinch Zoom (both Paged and Horizontal Reel modes, PDF slides only)
    if (e.touches.length === 2 && pinchStartRef.current && isZoomableSlideRef.current) {
      if (e.cancelable) {
        e.preventDefault();
      }

      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const currentDist = getTouchDistance(t1, t2);
      const currentMidpoint = getTouchMidpoint(t1, t2);

      const {
        dist: startDist,
        midpoint: startMidpoint,
        zoom: startZoom,
        pan: startPan,
      } = pinchStartRef.current;
      if (startDist <= 0) return;

      const scaleRatio = currentDist / startDist;
      const rawZoom = startZoom * scaleRatio;
      const clampedZoom = Math.max(1.0, Math.min(3.0, rawZoom));

      if (clampedZoom < 1.05) {
        setZoom(1.0);
        setPan({ x: 0, y: 0 });
        zoomRef.current = 1.0;
        panRef.current = { x: 0, y: 0 };
      } else {
        const prevZoom = zoomRef.current;
        const rect = containerRef.current?.getBoundingClientRect();
        const width = rect?.width || window.innerWidth || 1024;
        const height = rect?.height || window.innerHeight || 768;
        const cx = (rect?.left ?? 0) + width / 2;
        const cy = (rect?.top ?? 0) + height / 2;

        const scaleChange = clampedZoom / startZoom;
        const newPanX = currentMidpoint.x - cx - (startMidpoint.x - cx - startPan.x) * scaleChange;
        const newPanY = currentMidpoint.y - cy - (startMidpoint.y - cy - startPan.y) * scaleChange;

        const clampedPan = clampPan({ x: newPanX, y: newPanY }, clampedZoom, width, height);
        setZoom(clampedZoom);
        setPan(clampedPan);
        zoomRef.current = clampedZoom;
        panRef.current = clampedPan;

        if (isHorizontalModeRef.current && prevZoom <= 1.05 && clampedZoom > 1.05) {
          const scrollEl = horizontalContainerRef.current;
          if (scrollEl && scrollEl.clientWidth > 0) {
            scrollEl.scrollLeft =
              activeSlideIndexRef.current * getRibbonStepPx(scrollEl, isTwoUpRibbonRef.current);
          }
        }
      }
      return;
    }

    // 2. One-finger Pan when zoomed (zoom > 1.05), or native horizontal scroll at 1x
    if (e.touches.length === 1 && touchStartRef.current) {
      const touch = e.touches[0];
      const dx = touch.clientX - touchStartRef.current.x;
      const dy = touch.clientY - touchStartRef.current.y;
      const moveDist = Math.hypot(dx, dy);

      if (moveDist > 6) {
        if (zoomRef.current > 1.05) {
          if (e.cancelable) {
            e.preventDefault();
          }
          isPanningRef.current = true;
          didPanRef.current = true;

          const rect = containerRef.current?.getBoundingClientRect();
          const width = rect?.width || window.innerWidth || 1024;
          const height = rect?.height || window.innerHeight || 768;

          const initialPan = panStartRef.current || { x: 0, y: 0 };
          const rawPan = {
            x: initialPan.x + dx,
            y: initialPan.y + dy,
          };
          const clamped = clampPan(rawPan, zoomRef.current, width, height);
          setPan(clamped);
          panRef.current = clamped;
        } else if (moveDist > (isHorizontalModeRef.current ? 10 : 15)) {
          didPanRef.current = true;
        }
      }
    }
  };

  const handleTouchEnd = (e: TouchEvent) => {
    if (isPinchingRef.current) {
      if (e.touches.length === 0) {
        isPinchingRef.current = false;
        pinchStartRef.current = null;
        didPanRef.current = true;
      } else if (e.touches.length === 1) {
        const remaining = e.touches[0];
        touchStartRef.current = {
          x: remaining.clientX,
          y: remaining.clientY,
          time: Date.now(),
        };
        panStartRef.current = { ...panRef.current };
        pinchStartRef.current = null;
        didPanRef.current = true;
      }
      return;
    }

    if (isHorizontalModeRef.current) {
      isUserTouchingReelRef.current = false;
      if (isPanningRef.current || zoomRef.current > 1.05) {
        isPanningRef.current = false;
        touchStartRef.current = null;
        return;
      }
      if (touchStartRef.current && e.changedTouches[0]) {
        const start = touchStartRef.current;
        const touch = e.changedTouches[0];
        const dx = touch.clientX - start.x;
        const dy = touch.clientY - start.y;
        const dt = Date.now() - start.time;
        if (Math.hypot(dx, dy) > 10) {
          didPanRef.current = true;
        }
        // In single-chart Book Mode, let a boundary swipe step to the previous/next chart in the book
        if (isBookModeRef.current && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) && dt < 800) {
          const scrollEl = horizontalContainerRef.current;
          const maxScroll = scrollEl ? Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth) : 0;
          const startScrollLeft = start.scrollLeft ?? 0;
          const isSingleView = maxScroll <= 4;
          if (dx < 0 && (isSingleView || startScrollLeft >= maxScroll - 4)) {
            didSwipeRef.current = true;
            goToNextRef.current();
          } else if (dx > 0 && (isSingleView || startScrollLeft <= 4)) {
            didSwipeRef.current = true;
            goToPrevRef.current();
          }
        }
      }
      touchStartRef.current = null;
      return;
    }

    if (!touchStartRef.current) return;
    const start = touchStartRef.current;
    touchStartRef.current = null;

    if (isPanningRef.current || zoomRef.current > 1.05) {
      isPanningRef.current = false;
      return;
    }

    const touch = e.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const dt = Date.now() - start.time;

    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) && dt < 800) {
      didSwipeRef.current = true;
      if (dx > 0) {
        goToPrevRef.current();
      } else {
        goToNextRef.current();
      }
    }
  };

  const handleTouchCancel = () => {
    isUserTouchingReelRef.current = false;
    touchStartRef.current = null;
    pinchStartRef.current = null;
    isPinchingRef.current = false;
    isPanningRef.current = false;
  };

  const handleWheel = (e: WheelEvent) => {
    if (!isZoomableSlideRef.current) return;
    if (!e.ctrlKey && !e.metaKey) return;

    e.preventDefault();

    const currentZoom = zoomRef.current;
    const factor = 1 - e.deltaY * 0.005;
    const newZoom = Math.max(1.0, Math.min(3.0, currentZoom * factor));

    if (newZoom < 1.05) {
      resetZoom();
      return;
    }

    const rect = containerRef.current?.getBoundingClientRect();
    const width = rect?.width || window.innerWidth || 1024;
    const height = rect?.height || window.innerHeight || 768;
    const cx = (rect?.left ?? 0) + width / 2;
    const cy = (rect?.top ?? 0) + height / 2;

    const mx = e.clientX - cx;
    const my = e.clientY - cy;

    const currentPan = panRef.current;
    const scaleChange = newZoom / currentZoom;
    const rawPanX = mx - (mx - currentPan.x) * scaleChange;
    const rawPanY = my - (my - currentPan.y) * scaleChange;

    const clampedPan = clampPan({ x: rawPanX, y: rawPanY }, newZoom, width, height);
    setZoom(newZoom);
    setPan(clampedPan);
    zoomRef.current = newZoom;
    panRef.current = clampedPan;

    if (isHorizontalModeRef.current && currentZoom <= 1.05 && newZoom > 1.05) {
      const scrollEl = horizontalContainerRef.current;
      if (scrollEl && scrollEl.clientWidth > 0) {
        scrollEl.scrollLeft =
          activeSlideIndexRef.current * getRibbonStepPx(scrollEl, isTwoUpRibbonRef.current);
      }
    }
  };

  // Attach touch and wheel listeners to stage container with non-passive flags
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => handleTouchStart(e);
    const onTouchMove = (e: TouchEvent) => handleTouchMove(e);
    const onTouchEnd = (e: TouchEvent) => handleTouchEnd(e);
    const onTouchCancel = () => handleTouchCancel();
    const onWheel = (e: WheelEvent) => handleWheel(e);

    const needsNonPassiveTouchMove = !isHorizontalMode || zoom > 1.05;
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: !needsNonPassiveTouchMove });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchCancel, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchCancel);
      el.removeEventListener('wheel', onWheel);
    };
  }, [isHorizontalMode, zoom > 1.05]);

  const handleContainerClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, [data-interactive="true"]')) {
      return;
    }

    if (isFixPageOpen) {
      return;
    }

    if (didSwipeRef.current) {
      didSwipeRef.current = false;
      return;
    }

    if (didPanRef.current) {
      didPanRef.current = false;
      return;
    }

    if (isChordChart) {
      if (currentSetlist && !isAudible) {
        const rect = containerRef.current?.getBoundingClientRect();
        const width = rect && rect.width > 0 ? rect.width : window.innerWidth || 1024;
        const clickX = rect && rect.width > 0 ? e.clientX - rect.left : e.clientX;
        const ratio = clickX / width;

        if (ratio < 0.25) {
          goToPrev();
          return;
        }
        if (ratio > 0.75) {
          goToNext();
          return;
        }
      }
      setIsHudVisible((v) => !v);
      return;
    }

    if (isHorizontalModeRef.current) {
      const rect = containerRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : window.innerWidth || 1024;
      const clickX = rect && rect.width > 0 ? e.clientX - rect.left : e.clientX;
      const ratio = clickX / width;

      if (zoomRef.current > 1.05) {
        if (ratio >= 0.25 && ratio <= 0.75) {
          setIsHudVisible((v) => !v);
        }
        return;
      }

      if (ratio < 0.25) {
        goToPrev();
      } else if (ratio > 0.75) {
        goToNext();
      } else {
        setIsHudVisible((v) => !v);
      }
      return;
    }

    const rect = containerRef.current?.getBoundingClientRect();
    const width =
      rect && rect.width > 0
        ? rect.width
        : typeof window !== 'undefined'
          ? window.innerWidth
          : 1024;
    const height =
      rect && rect.height > 0
        ? rect.height
        : typeof window !== 'undefined'
          ? window.innerHeight
          : 768;
    const clickX = rect && rect.width > 0 ? e.clientX - rect.left : e.clientX;
    const clickY = rect && rect.height > 0 ? e.clientY - rect.top : e.clientY;
    const ratio = clickX / width;

    const now = Date.now();
    const lastTap = lastTapRef.current;
    const isDoubleTap =
      lastTap !== null &&
      now - lastTap.time < 300 &&
      Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30;

    if (isDoubleTap && isZoomableSlideRef.current) {
      lastTapRef.current = null;
      if (zoomRef.current > 1.05) {
        resetZoom();
        if (lastTap.hudToggled) {
          setIsHudVisible(lastTap.prevHudVisible);
        }
      } else {
        const cx = width / 2;
        const cy = height / 2;
        const dx = clickX - cx;
        const dy = clickY - cy;
        const targetPan = clampPan({ x: -dx * 0.8, y: -dy * 0.8 }, 1.8, width, height);
        setZoom(1.8);
        setPan(targetPan);
        zoomRef.current = 1.8;
        panRef.current = targetPan;
        if (lastTap.hudToggled) {
          setIsHudVisible(lastTap.prevHudVisible);
        }
      }
      return;
    }

    // Single Tap
    if (zoomRef.current > 1.05) {
      // Zoomed in: edge page turns are disabled to prevent accidents while reading zoomed
      if (ratio >= 0.25 && ratio <= 0.75) {
        const prevHud = isHudVisibleRef.current;
        setIsHudVisible((v) => !v);
        lastTapRef.current = {
          time: now,
          x: e.clientX,
          y: e.clientY,
          hudToggled: true,
          prevHudVisible: prevHud,
        };
      } else {
        lastTapRef.current = {
          time: now,
          x: e.clientX,
          y: e.clientY,
          hudToggled: false,
          prevHudVisible: isHudVisibleRef.current,
        };
      }
    } else {
      // Normal 1x zoom
      if (ratio < 0.25) {
        goToPrev();
        lastTapRef.current = null;
      } else if (ratio > 0.75) {
        goToNext();
        lastTapRef.current = null;
      } else {
        const prevHud = isHudVisibleRef.current;
        setIsHudVisible((v) => !v);
        lastTapRef.current = {
          time: now,
          x: e.clientX,
          y: e.clientY,
          hudToggled: true,
          prevHudVisible: prevHud,
        };
      }
    }
  };

  // 4a. Horizontal Ribbon Cross-Song Prefetch Effect
  // Because `isSlideInRenderWindow` already mounts `[active - 1 .. active + 1]` in Portrait
  // and `[active - 1 .. active + 2]` in Landscape, look ahead starting at `active + (isLandscape ? 3 : 2)`
  // (and 1 tile past that if it is a non-PDF card) so we pre-warm across songs without duplicating renders.
  useEffect(() => {
    if (!isHorizontalMode || reelSlides.length === 0) return;

    const abortController = new AbortController();
    const signal = abortController.signal;
    let isEffectActive = true;

    const prefetchNextSlide = async () => {
      try {
        const lookStart = activeSlideIndex + (isLandscape ? 3 : 2);
        const lookEnd = Math.min(reelSlides.length - 1, lookStart + 1);
        let candidateSlide: ReelSlidePdfPages | null = null;
        for (let lookIdx = lookStart; lookIdx <= lookEnd; lookIdx++) {
          const s = reelSlides[lookIdx];
          if (s && s.kind === 'pdf-pages') {
            candidateSlide = s;
            break;
          }
        }
        if (!candidateSlide || candidateSlide.pdfPages.length === 0) return;

        const container =
          horizontalContainerRef.current || stageCanvasAreaRef.current || containerRef.current;
        const containerW =
          container && container.clientWidth > 0 ? container.clientWidth : viewportSize.width;
        const containerH =
          container && container.clientHeight > 0 ? container.clientHeight : viewportSize.height;
        const availW = Math.max(100, containerW - RIBBON_PADDING_PX * 2);
        const availH = Math.max(100, containerH - RIBBON_PADDING_PX * 2);
        const targetPageW = isLandscape ? Math.max(100, (availW - RIBBON_GAP_PX) / 2) : availW;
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
          const knownBounds = settings.autoCropMargins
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
        // Non-fatal cross-song prefetch error
      }
    };

    void prefetchNextSlide();

    return () => {
      isEffectActive = false;
      abortController.abort();
    };
  }, [
    isHorizontalMode,
    isLandscape,
    reelSlides,
    activeSlideIndex,
    viewportSize.width,
    viewportSize.height,
    settings.autoCropMargins,
  ]);

  // 4b. PDF Rendering Effect (Paged mode)
  useEffect(() => {
    abortControllerRef.current?.abort();
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const signal = abortController.signal;

    if (
      isHorizontalMode ||
      !currentChart ||
      isChordChart ||
      !currentPdfFile ||
      displayPages.length === 0 ||
      currentItem?.kind === 'placeholder' ||
      isSectionLanding
    ) {
      if (isChordChart || isHorizontalMode) {
        setErrorMsg(null);
      }
      if (canvas1Ref.current) {
        clearCanvas(canvas1Ref.current);
      }
      if (canvas2Ref.current) {
        clearCanvas(canvas2Ref.current);
      }
      setCanvas1Ready(false);
      setCanvas2Ready(false);
      return;
    }

    let isEffectActive = true;

    const renderDocument = async () => {
      try {
        setErrorMsg(null);

        // Determine available unobstructed canvas dimensions
        const container = stageCanvasAreaRef.current || containerRef.current;
        const containerW = container ? container.clientWidth : viewportSize.width;
        const containerH = container ? container.clientHeight : viewportSize.height;

        // Paged mode rendering

        const availW = Math.max(100, containerW - 16);
        const availH = Math.max(100, containerH - 16);
        const targetPageW = isLandscapeSpread ? Math.max(100, (availW - 16) / 2) : availW;
        const targetPageH = availH;
        const effectiveDpr = Math.min(
          typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
          2,
        );
        const bucket = makeQuantizedBucket(targetPageW, targetPageH, effectiveDpr);

        const currentChartKey = `${effectiveChartId ?? ''}:${currentPdfFile.id}`;
        const isSwitchingChart =
          lastPaintedChartKeyRef.current !== null &&
          lastPaintedChartKeyRef.current !== currentChartKey;

        if (isLandscapeSpread && page2Num !== undefined && canvas2Ref.current) {
          const cacheKey1 =
            page1Num !== undefined
              ? PageCache.createKey(currentPdfFile.id, page1Num, bucket)
              : null;
          const cached1 = cacheKey1 ? sharedPageCache.get(cacheKey1) : null;
          const cacheKey2 = PageCache.createKey(currentPdfFile.id, page2Num, bucket);
          const cached2 = sharedPageCache.get(cacheKey2);
          if (
            cached1 &&
            cached1.width > 0 &&
            cached1.height > 0 &&
            cached2 &&
            cached2.width > 0 &&
            cached2.height > 0 &&
            canvas1Ref.current &&
            canvas2Ref.current &&
            page1Num !== undefined
          ) {
            const bounds1 = getOrDetectContentBounds(
              currentPdfFile.id,
              page1Num,
              cached1,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(cached1, canvas1Ref.current, bounds1);
            applyCanvasSizing(canvas1Ref.current, targetPageW, targetPageH);

            const bounds2 = getOrDetectContentBounds(
              currentPdfFile.id,
              page2Num,
              cached2,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(cached2, canvas2Ref.current, bounds2);
            applyCanvasSizing(canvas2Ref.current, targetPageW, targetPageH);

            lastPaintedChartKeyRef.current = currentChartKey;
            isZoomUpgradedRef.current = false;
            setCanvas1Ready(true);
            setCanvas2Ready(true);
          } else {
            // Prevent "ghost chart" when switching to a different song/chart on cache miss,
            // while keeping outgoing spread painted on intra-chart page turns (zero black flash).
            if (isSwitchingChart) {
              if (canvas1Ref.current) {
                clearCanvasPixels(canvas1Ref.current);
                setCanvas1Ready(false);
              }
              if (canvas2Ref.current) {
                clearCanvasPixels(canvas2Ref.current);
                setCanvas2Ready(false);
              }
            }
            const handle = await sharedDocCache.getOrOpenBlob(
              currentPdfFile.id,
              () => blobStore.getBlob(currentPdfFile.id),
              () => blobStore.get(currentPdfFile.id),
              signal,
            );
            if (!isEffectActive || signal.aborted) return;

            const renderPageOffscreen = async (pageNum: number) => {
              if (signal.aborted) throw new Error('aborted');
              const key = PageCache.createKey(currentPdfFile.id, pageNum, bucket);
              let off = sharedPageCache.get(key);
              if (!off || off.width === 0 || off.height === 0) {
                const dims = await handle.getPageDimensions(pageNum);
                if (signal.aborted) throw new Error('aborted');
                const knownBounds = settings.autoCropMargins
                  ? (contentBoundsCache.get(`${currentPdfFile.id}:${pageNum}`) ?? null)
                  : null;
                const scale = computeSafeRenderScale(
                  dims,
                  targetPageW,
                  targetPageH,
                  effectiveDpr,
                  knownBounds,
                );
                const rendered = await renderPageToOffscreenAndCache(
                  handle,
                  pageNum,
                  scale,
                  signal,
                  key,
                );
                if (!rendered || signal.aborted) throw new Error('aborted');
                off = rendered;
              }
              const bounds = getOrDetectContentBounds(
                currentPdfFile.id,
                pageNum,
                off,
                settings.autoCropMargins,
              );
              return { offscreen: off, bounds };
            };

            if (page1Num !== undefined) {
              // Concurrently render Page 1 and Page 2 in landscape spread mode
              const [p1Res, p2Res] = await Promise.all([
                renderPageOffscreen(page1Num),
                renderPageOffscreen(page2Num),
              ]);
              if (!isEffectActive || signal.aborted) return;

              if (canvas1Ref.current && canvas2Ref.current) {
                blitCroppedCanvas(p1Res.offscreen, canvas1Ref.current, p1Res.bounds);
                applyCanvasSizing(canvas1Ref.current, targetPageW, targetPageH);
                blitCroppedCanvas(p2Res.offscreen, canvas2Ref.current, p2Res.bounds);
                applyCanvasSizing(canvas2Ref.current, targetPageW, targetPageH);

                lastPaintedChartKeyRef.current = currentChartKey;
                isZoomUpgradedRef.current = false;
                // Only call setCanvas1Ready/setCanvas2Ready AFTER both offscreen renders
                // have been blitted and sized, so WebKit never paints an intermediate frame!
                setCanvas1Ready(true);
                setCanvas2Ready(true);
              }
            }
          }
        } else {
          // Single-page mode (portrait or 1-page chart in landscape)
          if (canvas2Ref.current) {
            clearCanvas(canvas2Ref.current);
          }
          setCanvas2Ready(false);

          if (page1Num !== undefined && canvas1Ref.current) {
            const cacheKey1 = PageCache.createKey(currentPdfFile.id, page1Num, bucket);
            const cached1 = sharedPageCache.get(cacheKey1);
            if (cached1 && cached1.width > 0 && cached1.height > 0) {
              const bounds1 = getOrDetectContentBounds(
                currentPdfFile.id,
                page1Num,
                cached1,
                settings.autoCropMargins,
              );
              blitCroppedCanvas(cached1, canvas1Ref.current, bounds1);
              applyCanvasSizing(canvas1Ref.current, targetPageW, targetPageH);
              lastPaintedChartKeyRef.current = currentChartKey;
              isZoomUpgradedRef.current = false;
              setCanvas1Ready(true);
            } else {
              // Prevent "ghost chart" on song switch; keep outgoing page on intra-chart page turn
              if (isSwitchingChart) {
                clearCanvasPixels(canvas1Ref.current);
                setCanvas1Ready(false);
              }
              const handle = await sharedDocCache.getOrOpenBlob(
                currentPdfFile.id,
                () => blobStore.getBlob(currentPdfFile.id),
                () => blobStore.get(currentPdfFile.id),
                signal,
              );
              if (!isEffectActive || signal.aborted) return;

              const dims = await handle.getPageDimensions(page1Num);
              if (signal.aborted) return;

              const knownBounds = settings.autoCropMargins
                ? (contentBoundsCache.get(`${currentPdfFile.id}:${page1Num}`) ?? null)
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
                page1Num,
                scale,
                signal,
                cacheKey1,
              );
              if (!offscreen || signal.aborted) return;

              if (canvas1Ref.current) {
                const bounds = getOrDetectContentBounds(
                  currentPdfFile.id,
                  page1Num,
                  offscreen,
                  settings.autoCropMargins,
                );
                blitCroppedCanvas(offscreen, canvas1Ref.current, bounds);
                applyCanvasSizing(canvas1Ref.current, targetPageW, targetPageH);
                lastPaintedChartKeyRef.current = currentChartKey;
                isZoomUpgradedRef.current = false;
                setCanvas1Ready(true);
              }
            }
          }
        }

        // Background pre-render next page(s)
        const preRenderBackground = async () => {
          try {
            if (signal.aborted) return;
            const handle = await sharedDocCache.getOrOpenBlob(
              currentPdfFile.id,
              () => blobStore.getBlob(currentPdfFile.id),
              () => blobStore.get(currentPdfFile.id),
              signal,
            );
            if (!isEffectActive || signal.aborted) return;
            const nextPages: number[] = [];

            if (isLandscapeSpread) {
              const step = settings.landscapeSpreadStep ?? 2;
              if (chartPageIndex + step < resolvedPages.length) {
                nextPages.push(resolvedPages[chartPageIndex + step]);
                if (chartPageIndex + step + 1 < resolvedPages.length) {
                  nextPages.push(resolvedPages[chartPageIndex + step + 1]);
                }
              }
            } else {
              if (chartPageIndex + 1 < resolvedPages.length) {
                nextPages.push(resolvedPages[chartPageIndex + 1]);
              }
            }

            for (const np of nextPages) {
              if (signal.aborted) break;
              const npKey = PageCache.createKey(currentPdfFile.id, np, bucket);
              if (!sharedPageCache.has(npKey)) {
                try {
                  const dims = await handle.getPageDimensions(np);
                  if (signal.aborted) break;
                  const knownBounds = settings.autoCropMargins
                    ? (contentBoundsCache.get(`${currentPdfFile.id}:${np}`) ?? null)
                    : null;
                  const scale = computeSafeRenderScale(
                    dims,
                    targetPageW,
                    targetPageH,
                    effectiveDpr,
                    knownBounds,
                  );
                  await renderPageToOffscreenAndCache(handle, np, scale, signal, npKey);
                } catch {
                  // Non-fatal pre-render error
                }
              }
            }

            // If on the last page of this chart in a setlist, pre-render next chart's opening spread
            const isLastPage = isLandscapeSpread
              ? chartPageIndex + 2 >= resolvedPages.length
              : chartPageIndex + 1 >= resolvedPages.length;

            if (isLastPage && currentSetlist && itemIndex < currentSetlist.items.length - 1) {
              for (let idx = itemIndex + 1; idx < currentSetlist.items.length; idx++) {
                const it = currentSetlist.items[idx];
                if (it.kind === 'chart') {
                  const nextChart = charts.find((c) => c.id === it.chartId);
                  if (nextChart) {
                    const nextPdf = resolvePdfForChart(nextChart, null, it.instrumentOverride);
                    if (nextPdf) {
                      const nextPagesList = resolveChartPdfPages(nextChart, nextPdf, {
                        targetKey: it.targetKey,
                        activeInstrument:
                          nextPdf.writtenFor ?? it.instrumentOverride ?? settings.activeInstrument,
                      });
                      if (nextPagesList.length > 0) {
                        const nextIsSpread = isLandscape && nextPagesList.length >= 2;
                        const nextTargetW = nextIsSpread
                          ? Math.max(100, (availW - 16) / 2)
                          : availW;
                        const nextBucket = makeQuantizedBucket(
                          nextTargetW,
                          targetPageH,
                          effectiveDpr,
                        );
                        const pagesToPreRender =
                          nextIsSpread && nextPagesList.length >= 2
                            ? [nextPagesList[0], nextPagesList[1]]
                            : [nextPagesList[0]];
                        const missingNextPages = pagesToPreRender.filter(
                          (p) =>
                            !sharedPageCache.has(PageCache.createKey(nextPdf.id, p, nextBucket)),
                        );
                        if (missingNextPages.length > 0 && !signal.aborted) {
                          try {
                            if (nextPdf.id !== currentPdfFile.id) {
                              const shouldContinue = await delayWithAbort(200, signal);
                              if (!shouldContinue) break;
                            }
                            const nextHandle =
                              nextPdf.id === currentPdfFile.id
                                ? handle
                                : await sharedDocCache.getOrOpenBlob(
                                    nextPdf.id,
                                    () => blobStore.getBlob(nextPdf.id),
                                    () => blobStore.get(nextPdf.id),
                                    signal,
                                  );
                            for (const p of missingNextPages) {
                              if (signal.aborted) break;
                              const pKey = PageCache.createKey(nextPdf.id, p, nextBucket);
                              if (!sharedPageCache.has(pKey)) {
                                const dims = await nextHandle.getPageDimensions(p);
                                if (signal.aborted) break;
                                const knownBounds = settings.autoCropMargins
                                  ? (contentBoundsCache.get(`${nextPdf.id}:${p}`) ?? null)
                                  : null;
                                const scale = computeSafeRenderScale(
                                  dims,
                                  nextTargetW,
                                  targetPageH,
                                  effectiveDpr,
                                  knownBounds,
                                );
                                await renderPageToOffscreenAndCache(
                                  nextHandle,
                                  p,
                                  scale,
                                  signal,
                                  pKey,
                                );
                              }
                            }
                          } catch {
                            // Non-fatal pre-render error
                          }
                        }
                      }
                    }
                  }
                  break;
                }
              }
            }
          } catch {
            // Non-fatal background pre-render / abort error
          }
        };

        void preRenderBackground();
      } catch (err: unknown) {
        if (!signal.aborted) {
          console.error('PDF rendering error:', err);
          setErrorMsg(err instanceof Error ? err.message : 'Error rendering PDF');
        }
      }
    };

    void renderDocument();

    return () => {
      isEffectActive = false;
      abortController.abort();
    };
  }, [
    currentChart,
    isChordChart,
    currentPdfFile,
    resolvedPages,
    displayPages,
    chartPageIndex,
    isLandscape,
    isLandscapeSpread,
    page1Num,
    page2Num,
    viewportSize,
    currentSetlist,
    currentItem,
    isSectionLanding,
    isHorizontalMode,
    itemIndex,
    charts,
    settings.landscapeSpreadStep,
    activeWrittenFor,
    settings.autoCropMargins,
    settings.readerMode,
    isLabelDockOpen,
    resolvePdfForChart,
  ]);

  // Debounced vector-sharp post-zoom re-render (Paged mode):
  // During live pinch/pan, CSS transform runs at 60/120fps; 180ms after zoom settles
  // (> 1.15x), silently re-render visible page(s) sequentially at higher backing resolution
  // (capped strictly for iPad GPU memory, ephemeral offscreen canvas immediately zeroed).
  // When zoom returns to <= 1.15x, immediately restore 1x cached bitmaps to reclaim GPU memory.
  useEffect(() => {
    if (
      isHorizontalMode ||
      isChordChart ||
      isSectionLanding ||
      currentItem?.kind === 'placeholder' ||
      !currentPdfFile
    ) {
      return;
    }

    const container = stageCanvasAreaRef.current || containerRef.current;
    const containerW = container ? container.clientWidth : viewportSize.width;
    const containerH = container ? container.clientHeight : viewportSize.height;
    const availW = Math.max(100, containerW - 16);
    const availH = Math.max(100, containerH - 16);
    const targetPageW = isLandscapeSpread ? Math.max(100, (availW - 16) / 2) : availW;
    const targetPageH = availH;
    const effectiveDpr = Math.min(
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      2,
    );

    if (zoom <= 1.15) {
      if (isZoomUpgradedRef.current) {
        const bucket = makeQuantizedBucket(targetPageW, targetPageH, effectiveDpr);
        if (page1Num !== undefined && canvas1Ref.current) {
          const cached1 = sharedPageCache.get(
            PageCache.createKey(currentPdfFile.id, page1Num, bucket),
          );
          if (cached1 && cached1.width > 0 && cached1.height > 0) {
            const bounds1 = getOrDetectContentBounds(
              currentPdfFile.id,
              page1Num,
              cached1,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(cached1, canvas1Ref.current, bounds1);
            applyCanvasSizing(canvas1Ref.current, targetPageW, targetPageH);
          }
        }
        if (isLandscapeSpread && page2Num !== undefined && canvas2Ref.current) {
          const cached2 = sharedPageCache.get(
            PageCache.createKey(currentPdfFile.id, page2Num, bucket),
          );
          if (cached2 && cached2.width > 0 && cached2.height > 0) {
            const bounds2 = getOrDetectContentBounds(
              currentPdfFile.id,
              page2Num,
              cached2,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(cached2, canvas2Ref.current, bounds2);
            applyCanvasSizing(canvas2Ref.current, targetPageW, targetPageH);
          }
        }
        isZoomUpgradedRef.current = false;
      }
      return;
    }

    let isActive = true;
    const zoomAbort = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const zoomBoost = Math.min(zoom, 2.0);
          const handle = await sharedDocCache.getOrOpenBlob(
            currentPdfFile.id,
            () => blobStore.getBlob(currentPdfFile.id),
            () => blobStore.get(currentPdfFile.id),
            zoomAbort.signal,
          );
          if (!isActive || zoomAbort.signal.aborted) return;

          const rerenderCrisp = async (pageNum: number, targetCanvas: HTMLCanvasElement) => {
            const dims = await handle.getPageDimensions(pageNum);
            if (!isActive || zoomAbort.signal.aborted) return;
            const knownBounds = settings.autoCropMargins
              ? (contentBoundsCache.get(`${currentPdfFile.id}:${pageNum}`) ?? null)
              : null;
            const scale = computeSafeRenderScale(
              dims,
              targetPageW,
              targetPageH,
              effectiveDpr,
              knownBounds,
              zoomBoost,
            );
            const offscreen = document.createElement('canvas');
            try {
              await handle.renderPage(pageNum, offscreen, {
                scale,
                signal: zoomAbort.signal,
                maxDpr: 2,
              });
              if (!isActive || zoomAbort.signal.aborted) return;
              const bounds = getOrDetectContentBounds(
                currentPdfFile.id,
                pageNum,
                offscreen,
                settings.autoCropMargins,
              );
              blitCroppedCanvas(offscreen, targetCanvas, bounds);
              // Keep CSS layout size locked to 1x so CSS transform: scale(zoom) stays seamless
              applyCanvasSizing(targetCanvas, targetPageW, targetPageH);
              isZoomUpgradedRef.current = true;
            } finally {
              // Immediately release ephemeral offscreen GPU backing store
              offscreen.width = 0;
              offscreen.height = 0;
            }
          };

          // Re-render sequentially so only one ephemeral high-res offscreen canvas exists at a time
          if (page1Num !== undefined && canvas1Ref.current) {
            await rerenderCrisp(page1Num, canvas1Ref.current);
          }
          if (
            isActive &&
            !zoomAbort.signal.aborted &&
            isLandscapeSpread &&
            page2Num !== undefined &&
            canvas2Ref.current
          ) {
            await rerenderCrisp(page2Num, canvas2Ref.current);
          }
        } catch {
          // Non-fatal / aborted zoom re-render
        }
      })();
    }, 180);

    return () => {
      isActive = false;
      window.clearTimeout(timer);
      zoomAbort.abort();
    };
  }, [
    zoom,
    isHorizontalMode,
    isChordChart,
    isSectionLanding,
    currentItem?.kind,
    currentPdfFile,
    page1Num,
    page2Num,
    isLandscapeSpread,
    viewportSize.width,
    viewportSize.height,
    settings.autoCropMargins,
  ]);

  // Cleanup WebKit GPU memory on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      if (canvas1Ref.current) {
        clearCanvas(canvas1Ref.current);
      }
      if (canvas2Ref.current) {
        clearCanvas(canvas2Ref.current);
      }
      sharedPageCache.clear();
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const searchIndex = searchIndexSignal.value;

  // Setlist and Library search results (uses shared pre-normalized index + debounced query + O(1) maps)
  const { setlistMatches, libraryMatches } = useMemo(() => {
    const normQuery = normalizeSearchText(debouncedSearchQuery);
    if (!normQuery) {
      return { setlistMatches: [], libraryMatches: [] };
    }
    const queryTokens = normQuery.split(' ').filter(Boolean);
    if (queryTokens.length === 0) {
      return { setlistMatches: [], libraryMatches: [] };
    }

    const chartsById = new Map<string, Chart>(charts.map((c) => [c.id, c]));
    const songsById = new Map<string, Song>(songs.map((s) => [s.id, s]));
    const booksById = new Map(books.map((b) => [b.id, b]));
    const projectsById = new Map(projectsSignal.value.map((p) => [p.id, p.name]));

    const setlistResults: Array<{
      itemIndex: number;
      chart?: Chart;
      song?: Song;
      bookTitle?: string;
      title: string;
      subtitle: string;
    }> = [];

    const matchedChartIds = new Set<string>();

    if (currentSetlist) {
      currentSetlist.items.forEach((item, idx) => {
        if (item.kind === 'placeholder') {
          const itemHaystack = normalizeSearchText(`${item.title} ${item.note ?? ''}`);
          if (matchesQueryTokens(itemHaystack, queryTokens)) {
            const sub = [item.key ? `Key: ${item.key.display}` : '', item.tempo]
              .filter(Boolean)
              .join(' · ');
            setlistResults.push({
              itemIndex: idx,
              title: item.title,
              subtitle: sub,
            });
          }
        } else if (item.kind === 'chart') {
          const chart = chartsById.get(item.chartId);
          const song = chart ? songsById.get(chart.songId) : undefined;
          const book = chart?.bookId ? booksById.get(chart.bookId) : undefined;
          const baseHaystack = searchIndex.chartHaystackById.get(item.chartId) ?? '';
          const noteNorm = item.note ? normalizeSearchText(item.note) : '';
          const fullHaystack = noteNorm ? `${baseHaystack} ${noteNorm}` : baseHaystack;

          if (matchesQueryTokens(fullHaystack, queryTokens)) {
            matchedChartIds.add(item.chartId);
            const chartKey = item.targetKey ?? chart?.key;
            const sub = [
              chartKey ? `Key: ${chartKey.display}` : '',
              book?.title ?? chart?.label ?? '',
              item.note ?? '',
            ]
              .filter(Boolean)
              .join(' · ');
            setlistResults.push({
              itemIndex: idx,
              chart,
              song,
              bookTitle: book?.title,
              title: song?.title ?? chart?.label ?? 'Chart',
              subtitle: sub,
            });
          }
        }
      });
    }

    const activeProjectId = currentSetlist?.projectId;
    const boostProjectIds = activeProjectId ? new Set([activeProjectId]) : undefined;
    const rankedSongs = searchIndexedSongs(searchIndex, debouncedSearchQuery, {
      boostProjectIds,
      limit: 40,
    });

    const libResults: Array<{
      chart: Chart;
      song?: Song;
      bookTitle?: string;
      title: string;
      subtitle: string;
    }> = [];

    for (const match of rankedSongs) {
      const entry = searchIndex.bySongId.get(match.songId);
      if (!entry) continue;
      const song = songsById.get(match.songId);

      const eligibleCharts: Chart[] = [];
      for (const cid of entry.chartIds) {
        if (matchedChartIds.has(cid)) continue;
        const c = chartsById.get(cid);
        if (!c || isChartMissingInBookPdf(c)) continue;
        eligibleCharts.push(c);
      }
      if (eligibleCharts.length === 0) continue;

      let bestChart = eligibleCharts[0];
      let bestInProj = Boolean(
        activeProjectId &&
          (bestChart.projectIds.includes(activeProjectId) ||
            (bestChart.bookId
              ? (booksById.get(bestChart.bookId)?.projectIds.includes(activeProjectId) ?? false)
              : false)),
      );
      for (let i = 1; i < eligibleCharts.length; i++) {
        const candidate = eligibleCharts[i];
        const candInProj = Boolean(
          activeProjectId &&
            (candidate.projectIds.includes(activeProjectId) ||
              (candidate.bookId
                ? (booksById.get(candidate.bookId)?.projectIds.includes(activeProjectId) ?? false)
                : false)),
        );
        const prefersCandidate =
          (candInProj && !bestInProj) ||
          (candInProj === bestInProj &&
            candidate.writtenFor === settings.activeInstrument &&
            bestChart.writtenFor !== settings.activeInstrument);
        if (prefersCandidate) {
          bestChart = candidate;
          bestInProj = candInProj;
        }
      }

      const book = bestChart.bookId ? booksById.get(bestChart.bookId) : undefined;
      const projectNames = bestChart.projectIds
        .map((pid) => projectsById.get(pid))
        .filter((n): n is string => Boolean(n));
      const sourceLabel =
        book?.title ??
        (projectNames.length > 0 ? projectNames.join(', ') : (bestChart.label ?? ''));
      const baseSub = [bestChart.key ? `Key: ${bestChart.key.display}` : '', sourceLabel]
        .filter(Boolean)
        .join(' · ');

      libResults.push({
        chart: bestChart,
        song,
        bookTitle: book?.title,
        title: song?.title ?? bestChart.label ?? 'Chart',
        subtitle:
          eligibleCharts.length > 1 ? `${baseSub} · ${eligibleCharts.length} editions` : baseSub,
      });

      if (libResults.length >= 25) break;
    }

    return { setlistMatches: setlistResults, libraryMatches: libResults };
  }, [
    debouncedSearchQuery,
    searchIndex,
    currentSetlist,
    charts,
    songs,
    books,
    projectsSignal.value,
    isChartMissingInBookPdf,
    settings.activeInstrument,
  ]);

  // Fix Page calibration actions
  const openFixPage = () => {
    setFixPageDelta(0);
    setChartPageIndex(0);
    setIsHudVisible(false);
    setIsFixPageOpen(true);
  };

  const handleCancelFixPage = () => {
    setFixPageDelta(0);
    setIsFixPageOpen(false);
  };

  const nudgeFixPage = (step: number) => {
    if (!currentPdfFile) return;
    setFixPageDelta((prevDelta) => {
      const currentPreview = Math.max(
        1,
        Math.min(fixPageMaxPdfPage, resolvedStartPage + prevDelta),
      );
      const nextPreview = Math.max(1, Math.min(fixPageMaxPdfPage, currentPreview + step));
      return nextPreview - resolvedStartPage;
    });
  };

  const handleFixEntireBook = async () => {
    if (!currentChart || !currentPdfFile) return;
    const bookPage = currentChart.bookPage ?? 1;
    const offset = previewStartPage - bookPage;
    const globalAnchor = {
      bookPage: Math.max(1, 1 - offset),
      pdfPage: Math.max(1, 1 + offset),
    };
    const updatedPdf: PdfFile = {
      ...currentPdfFile,
      pageAnchors: [globalAnchor],
      updatedAt: Date.now(),
    };
    await putPdfFile(updatedPdf);
    pdfFilesSignal.value = pdfFilesSignal.value.map((p) =>
      p.id === updatedPdf.id ? updatedPdf : p,
    );

    // Clear pinned pdfStartPage on current chart so it follows the book offset cleanly
    if (currentChart.pdfStartPage !== undefined) {
      const { pdfStartPage: _cleared, ...chartWithoutPin } = currentChart;
      const updatedChart: Chart = {
        ...chartWithoutPin,
        updatedAt: Date.now(),
      };
      await putChart(updatedChart);
      chartsSignal.value = chartsSignal.value.map((c) =>
        c.id === updatedChart.id ? updatedChart : c,
      );
    }

    const formattedOffset = `${offset >= 0 ? '+' : ''}${offset}`;
    showToast(`Entire book offset set to ${formattedOffset}`);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
  };

  const handleFixFromHere = async () => {
    if (!currentChart || !currentPdfFile) return;
    const bookPage = currentChart.bookPage ?? 1;
    const updatedAnchors = upsertPageAnchor(
      currentPdfFile.pageAnchors ?? [],
      bookPage,
      previewStartPage,
    );
    const updatedPdf: PdfFile = {
      ...currentPdfFile,
      pageAnchors: updatedAnchors,
      updatedAt: Date.now(),
    };
    await putPdfFile(updatedPdf);
    pdfFilesSignal.value = pdfFilesSignal.value.map((p) =>
      p.id === updatedPdf.id ? updatedPdf : p,
    );

    if (currentChart.pdfStartPage !== undefined) {
      const { pdfStartPage: _cleared, ...chartWithoutPin } = currentChart;
      const updatedChart: Chart = {
        ...chartWithoutPin,
        updatedAt: Date.now(),
      };
      await putChart(updatedChart);
      chartsSignal.value = chartsSignal.value.map((c) =>
        c.id === updatedChart.id ? updatedChart : c,
      );
    }

    showToast(`Book p. ${bookPage} & after → PDF p. ${previewStartPage}`);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
  };

  const handleFixSongOnly = async () => {
    if (!currentChart) return;
    const updatedChart: Chart = {
      ...currentChart,
      pdfStartPage: previewStartPage,
      updatedAt: Date.now(),
    };
    await putChart(updatedChart);
    chartsSignal.value = chartsSignal.value.map((c) =>
      c.id === updatedChart.id ? updatedChart : c,
    );
    showToast(`This song pinned to PDF p. ${previewStartPage}`);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
  };

  const handleMarkCurrentPageMissing = async () => {
    if (!currentChart || !currentPdfFile || currentChart.bookPage === undefined) return;
    const bookPage = currentChart.bookPage;
    const existing = currentPdfFile.missingBookPages ?? [];
    const nextMissing = Array.from(new Set([...existing, bookPage])).sort((a, b) => a - b);
    const updatedPdf: PdfFile = {
      ...currentPdfFile,
      missingBookPages: nextMissing,
      updatedAt: Date.now(),
    };
    await putPdfFile(updatedPdf);
    pdfFilesSignal.value = pdfFilesSignal.value.map((p) =>
      p.id === updatedPdf.id ? updatedPdf : p,
    );

    setFixPageDelta(0);
    setIsFixPageOpen(false);

    if (isBookMode) {
      const nextChart = bookCharts
        .slice(currentBookChartIdx + 1)
        .find((c) => !isBookPageMissingInPdf(c.bookPage, updatedPdf));
      const prevChart =
        currentBookChartIdx > 0
          ? [...bookCharts.slice(0, currentBookChartIdx)]
              .reverse()
              .find((c) => !isBookPageMissingInPdf(c.bookPage, updatedPdf))
          : undefined;
      const targetChart = nextChart ?? prevChart;
      if (targetChart) {
        pendingStartPageIndexRef.current = 0;
        setChartPageIndex(0);
        setSelectedBookPdfId(null);
        resetZoom();
        switchChartInReader(targetChart.id);
        showToast(`Marked book p. ${bookPage} missing in ${updatedPdf.filename}`);
      } else {
        showToast(`Marked book p. ${bookPage} missing in ${updatedPdf.filename}`);
        closeReader();
      }
    } else {
      showToast(`Marked book p. ${bookPage} missing in ${updatedPdf.filename}`);
    }
  };

  // Sync Quick-Label Dock key quality only when switching charts or when the chart's saved key quality changes
  const prevLabelChartIdRef = useRef<string | null>(currentChart?.id ?? null);
  useEffect(() => {
    const nextId = currentChart?.id ?? null;
    if (prevLabelChartIdRef.current !== nextId) {
      prevLabelChartIdRef.current = nextId;
      setLabelKeyQuality(currentChart?.key?.quality ?? 'maj');
    } else if (currentChart?.key?.quality) {
      setLabelKeyQuality(currentChart.key.quality);
    }
  }, [currentChart?.id, currentChart?.key?.quality]);

  // Sync Quick-Label Dock credit inputs when active song changes
  useEffect(() => {
    setLabelComposer(currentSong?.composer ?? '');
    setLabelLyricist(currentSong?.lyricist ?? '');
    setLabelNewTag('');
  }, [currentSong?.id, currentSong?.composer, currentSong?.lyricist]);

  const libraryComposers = useMemo(() => {
    const set = new Set<string>();
    for (const s of songs) {
      const c = s.composer?.trim();
      if (c) set.add(c);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [songs]);

  const libraryLyricists = useMemo(() => {
    const set = new Set<string>();
    for (const s of songs) {
      const l = s.lyricist?.trim();
      if (l) set.add(l);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [songs]);

  const labelProgressText = useMemo(() => {
    if (isQueueMode && queueChartIds) {
      return `${itemIndex + 1} / ${queueChartIds.length}`;
    }
    if (currentSetlist && !isAudible) {
      return `${itemIndex + 1} / ${currentSetlist.items.length}`;
    }
    if (isBookMode && bookCharts.length > 0 && currentBookChartIdx >= 0) {
      return `${currentBookChartIdx + 1} / ${bookCharts.length}`;
    }
    return null;
  }, [
    isQueueMode,
    queueChartIds,
    itemIndex,
    currentSetlist,
    isAudible,
    isBookMode,
    bookCharts.length,
    currentBookChartIdx,
  ]);

  const handleQuickSaveCredits = useCallback(async () => {
    if (!currentSong) return;
    const nextComposer = labelComposer.trim();
    const nextLyricist = labelLyricist.trim();
    if (
      nextComposer === (currentSong.composer ?? '') &&
      nextLyricist === (currentSong.lyricist ?? '')
    ) {
      return;
    }
    const { composer: _oldC, lyricist: _oldL, ...rest } = currentSong;
    const updated = SongSchema.parse({
      ...rest,
      ...(nextComposer ? { composer: nextComposer } : {}),
      ...(nextLyricist ? { lyricist: nextLyricist } : {}),
      updatedAt: Date.now(),
    });
    await putSong(updated);
    songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    showToast('Saved credits');
  }, [currentSong, labelComposer, labelLyricist, showToast]);

  const stepLabelTune = useCallback(
    async (dir: 1 | -1) => {
      // Flush any unsaved Composer/Lyricist edits before navigating (important on iPadOS Safari
      // where tapping a button does not blur a focused text input).
      await handleQuickSaveCredits();

      // Stepping backward always goes back 1 tune unconditionally so users can fix typos
      if (dir === -1 || !labelSkipWithKey) {
        if (dir === 1) goToNextTune();
        else goToPrevTune();
        return;
      }

      if (isQueueMode && queueChartIds && queueChartIds.length > 1) {
        for (let idx = itemIndex + 1; idx < queueChartIds.length; idx++) {
          const c = charts.find((ch) => ch.id === queueChartIds[idx]);
          if (c && !c.key) {
            setChartPageIndex(0);
            setSelectedBookPdfId(null);
            readerState.value = { ...readerState.value, itemIndex: idx, chartId: c.id };
            return;
          }
        }
        showToast('No more unlabeled charts in queue');
        return;
      }

      if (currentSetlist && !isAudible) {
        for (let idx = itemIndex + 1; idx < currentSetlist.items.length; idx++) {
          const it = currentSetlist.items[idx];
          if (it.kind === 'chart') {
            const c = charts.find((ch) => ch.id === it.chartId);
            if (c && !c.key) {
              setChartPageIndex(0);
              setSelectedBookPdfId(null);
              readerState.value = { ...readerState.value, itemIndex: idx, chartId: c.id };
              return;
            }
          }
        }
        showToast('No more unlabeled charts in setlist');
        return;
      }

      if (isBookMode && bookCharts.length > 1 && currentBookChartIdx >= 0) {
        for (let idx = currentBookChartIdx + 1; idx < bookCharts.length; idx++) {
          if (!bookCharts[idx].key) {
            switchToBookChart(bookCharts[idx], false);
            return;
          }
        }
        showToast('No more unlabeled charts in book');
      }
    },
    [
      handleQuickSaveCredits,
      labelSkipWithKey,
      goToNextTune,
      goToPrevTune,
      isQueueMode,
      queueChartIds,
      itemIndex,
      charts,
      currentSetlist,
      isAudible,
      isBookMode,
      bookCharts,
      currentBookChartIdx,
      switchToBookChart,
      showToast,
    ],
  );

  const handleQuickSetKey = useCallback(
    async (pc: MusicalKey['pitchClass'], quality: 'maj' | 'min', skipAutoAdvance = false) => {
      if (!currentChart) return;
      const rootLabel = PITCH_CLASS_OPTIONS.find((p) => p.pc === pc)?.label ?? 'C';
      const display = quality === 'min' ? `${rootLabel}m` : rootLabel;
      const nextKey: MusicalKey = { pitchClass: pc, quality, display };
      const updated = ChartSchema.parse({
        ...currentChart,
        key: nextKey,
        updatedAt: Date.now(),
      });
      await putChart(updated);
      chartsSignal.value = chartsSignal.value.map((c) => (c.id === updated.id ? updated : c));
      showToast(`Key set to ${display}`);
      if (labelAutoAdvance && !skipAutoAdvance) {
        await stepLabelTune(1);
      }
    },
    [currentChart, showToast, labelAutoAdvance, stepLabelTune],
  );

  const handleQuickClearKey = useCallback(async () => {
    if (!currentChart?.key) return;
    const { key: _removed, ...rest } = currentChart;
    const updated = ChartSchema.parse({
      ...rest,
      updatedAt: Date.now(),
    });
    await putChart(updated);
    chartsSignal.value = chartsSignal.value.map((c) => (c.id === updated.id ? updated : c));
    showToast('Key cleared');
  }, [currentChart, showToast]);

  const handleQuickToggleTag = useCallback(
    async (tag: string) => {
      if (!currentSong) return;
      const normalized = tag.trim().toLowerCase();
      if (!normalized) return;
      const exists = currentSong.tags.includes(normalized);
      const nextTags = exists
        ? currentSong.tags.filter((t) => t !== normalized)
        : [...currentSong.tags, normalized];
      const updated = SongSchema.parse({
        ...currentSong,
        tags: nextTags,
        updatedAt: Date.now(),
      });
      await putSong(updated);
      songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    },
    [currentSong],
  );

  const handleQuickAddTag = useCallback(async () => {
    const raw = labelNewTag.trim().toLowerCase();
    if (!raw || !currentSong) return;
    const additions = raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (additions.length === 0) return;
    const nextTags = Array.from(new Set([...currentSong.tags, ...additions]));
    const updated = SongSchema.parse({
      ...currentSong,
      tags: nextTags,
      updatedAt: Date.now(),
    });
    await putSong(updated);
    songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    setLabelNewTag('');
  }, [labelNewTag, currentSong]);

  const handleQuickSetWrittenFor = useCallback(
    async (inst: InstrumentTransposition) => {
      if (!currentChart || currentChart.chordChart) return;
      if (currentChart.writtenFor === inst) return;
      const updated = ChartSchema.parse({
        ...currentChart,
        writtenFor: inst,
        updatedAt: Date.now(),
      });
      await putChart(updated);
      chartsSignal.value = chartsSignal.value.map((c) => (c.id === updated.id ? updated : c));
      showToast(`Set to ${INSTRUMENT_LONG_LABELS[inst]}`);
    },
    [currentChart, showToast],
  );

  const canGoPrevTune =
    currentSetlist && !isAudible
      ? itemIndex > 0
      : isQueueMode && queueChartIds && queueChartIds.length > 1
        ? itemIndex > 0
        : isBookMode && bookCharts.length > 1 && currentBookChartIdx > 0;

  const canGoNextTune =
    currentSetlist && !isAudible
      ? itemIndex < currentSetlist.items.length - 1
      : isQueueMode && queueChartIds && queueChartIds.length > 1
        ? itemIndex < queueChartIds.length - 1
        : isBookMode &&
          bookCharts.length > 1 &&
          currentBookChartIdx >= 0 &&
          currentBookChartIdx < bookCharts.length - 1;

  // Tune title for top bar HUD
  const topBarTitle = useMemo(() => {
    if (isAudible) {
      return currentSong?.title ?? currentChart?.label ?? 'Library Jump';
    }
    if (currentItem?.kind === 'placeholder') {
      return currentItem.title;
    }
    if (currentItem?.kind === 'section') {
      return currentItem.title;
    }
    return currentSong?.title ?? currentChart?.label ?? 'Chart';
  }, [isAudible, currentItem, currentSong, currentChart]);

  return (
    <main
      ref={containerRef}
      className={`${styles.stageContainer} ${isLabelDockOpen && currentChart ? styles.stageContainerWithLabelDock : ''}`}
      onClick={handleContainerClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          const target = e.target as HTMLElement | null;
          if (target?.closest('input, textarea, select, button, [data-interactive="true"]')) {
            return;
          }
          setIsHudVisible((v) => !v);
        }
      }}
      aria-label="Stage Sheet Music Reader"
      data-testid="stage-reader-container"
    >
      {/* 1. Stage Canvas & Card Area */}
      <div
        ref={stageCanvasAreaRef}
        className={`${styles.stageCanvasArea} ${!isHorizontalMode ? styles.stageCanvasAreaPaged : ''}`}
      >
        {isHorizontalMode ? (
          <div
            ref={horizontalContainerRef}
            onScroll={handleHorizontalScroll}
            className={`${styles.horizontalScrollContainer} ${
              zoom > 1.05 ? styles.horizontalScrollContainerZoomed : ''
            }`}
            data-testid="horizontal-scroll-container"
            data-landscape={isLandscape ? 'true' : 'false'}
          >
            {(() => {
              const containerW =
                stageCanvasAreaRef.current?.clientWidth || viewportSize.width || 1024;
              const containerH =
                stageCanvasAreaRef.current?.clientHeight || viewportSize.height || 768;
              const availW = Math.max(100, containerW - RIBBON_PADDING_PX * 2);
              const tileWidth = isTwoUpRibbon
                ? Math.max(100, (availW - RIBBON_GAP_PX) / 2)
                : availW;
              const tileHeight = Math.max(100, containerH - RIBBON_PADDING_PX * 2);

              return reelSlides.map((slide, idx) => {
                const inWindow = isSlideInRenderWindow(idx, activeSlideIndex, isLandscape);
                const isActiveSlide = idx === activeSlideIndex;
                const zoomStyle =
                  isActiveSlide && (zoom !== 1 || pan.x !== 0 || pan.y !== 0)
                    ? {
                        transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                        transformOrigin: 'center center',
                      }
                    : undefined;

                return (
                  <div
                    key={slide.id}
                    data-reel-slide-index={idx}
                    data-reel-slide-kind={slide.kind}
                    data-page-slot-index={idx}
                    className={`${styles.reelSlide} ${isTwoUpRibbon ? styles.reelSlideLandscape : ''}`}
                  >
                    {!inWindow ? (
                      <div className={styles.reelSlidePlaceholder} aria-hidden="true" />
                    ) : slide.kind === 'pdf-pages' ? (
                      <div className={styles.zoomPanWrapper} style={zoomStyle}>
                        <ReelPdfSlide
                          slide={slide}
                          tileWidth={tileWidth}
                          tileHeight={tileHeight}
                          autoCropMargins={settings.autoCropMargins}
                        />
                      </div>
                    ) : slide.kind === 'chord' ? (
                      (() => {
                        const slideChart = charts.find((c) => c.id === slide.chartId);
                        if (!slideChart?.chordChart) {
                          return <div className={styles.reelSlidePlaceholder} aria-hidden="true" />;
                        }
                        const slideSong = songs.find((s) => s.id === slideChart.songId);
                        const slideItem = !isAudible
                          ? currentSetlist?.items[slide.setlistItemIndex]
                          : undefined;
                        const slideConcertKey: MusicalKey = isActiveSlide
                          ? effectiveChordConcertKey
                          : ((slideItem?.kind === 'chart' ? slideItem.targetKey : undefined) ??
                            slideChart.key ?? { pitchClass: 0, display: 'C', quality: 'maj' });
                        const slideInstrument: InstrumentTransposition = isActiveSlide
                          ? activeChordInstrument
                          : ((slideItem?.kind === 'chart'
                              ? slideItem.instrumentOverride
                              : undefined) ?? settings.activeInstrument);
                        return (
                          <div
                            className={styles.chordChartStageWrapper}
                            data-testid="stage-chord-chart-view"
                          >
                            <ChordChartCanvas
                              title={slideSong?.title ?? slideChart.label ?? 'Chord Chart'}
                              composer={slideSong?.composer}
                              chordChart={slideChart.chordChart}
                              originalKey={slideChart.key}
                              targetConcertKey={slideConcertKey}
                              activeInstrument={slideInstrument}
                              note={slideItem?.kind === 'chart' ? slideItem.note : undefined}
                              tempo={slideItem?.kind === 'chart' ? slideItem.tempo : undefined}
                            />
                          </div>
                        );
                      })()
                    ) : slide.kind === 'section' ? (
                      (() => {
                        const preview = getNextTunePreviewForIndex(
                          currentSetlist,
                          slide.setlistItemIndex,
                          charts,
                          songs,
                        );
                        return (
                          <div className={styles.reelCardFrame}>
                            <div
                              className={styles.intermissionCard}
                              data-testid="intermission-card"
                            >
                              <div className={styles.intermissionBadge}>Set Section</div>
                              <h1 className={styles.intermissionTitle}>{slide.title}</h1>

                              {preview && (
                                <div
                                  className={styles.nextTunePreview}
                                  data-testid="next-tune-preview"
                                >
                                  <span className={styles.nextTuneLabel}>Up Next</span>
                                  <span className={styles.nextTuneTitle}>{preview.title}</span>
                                  {preview.key && (
                                    <span className={styles.nextTuneKey}>Key: {preview.key}</span>
                                  )}
                                </div>
                              )}

                              <div className={styles.intermissionActions}>
                                <button
                                  type="button"
                                  className={styles.intermissionPrevButton}
                                  onClick={goToPrev}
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
                                  onClick={goToNext}
                                  disabled={idx >= reelSlides.length - 1}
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
                      })()
                    ) : slide.kind === 'placeholder' ? (
                      <div className={styles.reelCardFrame}>
                        <div
                          className={styles.placeholderStageCard}
                          data-testid="placeholder-stage-card"
                        >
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
                    ) : (
                      <div className={styles.reelCardFrame}>
                        <div className={styles.missingPdfCard} data-testid="missing-pdf-card">
                          <div className={styles.missingPdfBadge}>Missing PDF</div>
                          <h1 className={styles.missingPdfTitle}>{slide.title}</h1>
                          {slide.filename && (
                            <div className={styles.missingPdfFilename}>{slide.filename}</div>
                          )}
                          <p className={styles.missingPdfHint}>
                            This chart&apos;s PDF scan is not available on this device.
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                );
              });
            })()}
            {isTwoUpRibbon && (
              <div
                className={styles.reelTrailingSpacer}
                data-testid="reel-trailing-spacer"
                aria-hidden="true"
              />
            )}
          </div>
        ) : (
          <>
            {isSectionLanding && (
              <div className={styles.intermissionCard} data-testid="intermission-card">
                <div className={styles.intermissionBadge}>Set Section</div>
                <h1 className={styles.intermissionTitle}>{currentItem.title}</h1>

                {nextTunePreview && (
                  <div className={styles.nextTunePreview} data-testid="next-tune-preview">
                    <span className={styles.nextTuneLabel}>Up Next</span>
                    <span className={styles.nextTuneTitle}>{nextTunePreview.title}</span>
                    {nextTunePreview.key && (
                      <span className={styles.nextTuneKey}>Key: {nextTunePreview.key}</span>
                    )}
                  </div>
                )}

                <div className={styles.intermissionActions}>
                  <button
                    type="button"
                    className={styles.intermissionPrevButton}
                    onClick={goToPrev}
                    disabled={itemIndex <= 0}
                    data-testid="intermission-prev"
                    aria-label="Previous item"
                  >
                    <IconChevronLeft size={18} />
                    Previous
                  </button>
                  <button
                    type="button"
                    className={styles.continueButton}
                    onClick={goToNext}
                    disabled={!currentSetlist || itemIndex >= currentSetlist.items.length - 1}
                    data-testid="intermission-continue"
                    aria-label="Continue to next item"
                  >
                    Continue
                    <IconChevronRight size={18} />
                  </button>
                </div>
              </div>
            )}

            {!isSectionLanding && currentItem?.kind === 'placeholder' && (
              <div className={styles.placeholderStageCard} data-testid="placeholder-stage-card">
                <div className={styles.placeholderHeader}>
                  <span className={styles.placeholderBadge}>Chartless / By Ear</span>
                  {currentItem.key && (
                    <span className={styles.metaPill}>Key: {currentItem.key.display}</span>
                  )}
                  {currentItem.tempo && (
                    <span className={styles.metaPill}>Tempo: {currentItem.tempo}</span>
                  )}
                </div>
                <h1 className={styles.placeholderTitle}>{currentItem.title}</h1>
                {currentItem.note && (
                  <div className={styles.stageNotes}>
                    <div className={styles.stageNotesLabel}>Stage Notes</div>
                    <p className={styles.stageNotesText}>{currentItem.note}</p>
                  </div>
                )}
              </div>
            )}

            {!isSectionLanding &&
              currentItem?.kind !== 'placeholder' &&
              (isChordChart && currentChart?.chordChart ? (
                <div className={styles.chordChartStageWrapper} data-testid="stage-chord-chart-view">
                  <ChordChartCanvas
                    title={currentSong?.title ?? currentChart.label ?? 'Chord Chart'}
                    composer={currentSong?.composer}
                    chordChart={currentChart.chordChart}
                    originalKey={currentChart.key}
                    targetConcertKey={effectiveChordConcertKey}
                    activeInstrument={activeChordInstrument}
                    note={
                      !isAudible && currentItem?.kind === 'chart' ? currentItem.note : undefined
                    }
                    tempo={
                      !isAudible && currentItem?.kind === 'chart' ? currentItem.tempo : undefined
                    }
                  />
                </div>
              ) : errorMsg ? (
                <div className={styles.emptyStateMessage}>{errorMsg}</div>
              ) : (
                <div
                  className={styles.zoomPanWrapper}
                  style={
                    zoom === 1 && pan.x === 0 && pan.y === 0
                      ? undefined
                      : {
                          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                          transformOrigin: 'center center',
                        }
                  }
                  data-testid="zoom-pan-wrapper"
                >
                  {isLandscape ? (
                    <div className={styles.landscapeSpread} data-testid="landscape-spread">
                      <canvas
                        ref={canvas1Ref}
                        key="p1-landscape"
                        data-testid="pdf-page-canvas"
                        className={`${styles.pageCanvas} ${canvas1Ready ? styles.pageCanvasReady : ''}`}
                      />
                      {isLandscapeSpread && page2Num !== undefined && (
                        <canvas
                          ref={canvas2Ref}
                          key="p2-landscape"
                          data-testid="pdf-page-canvas"
                          className={`${styles.pageCanvas} ${canvas2Ready ? styles.pageCanvasReady : ''}`}
                        />
                      )}
                    </div>
                  ) : (
                    <div className={styles.singlePageContainer}>
                      <canvas
                        ref={canvas1Ref}
                        key="p1-portrait"
                        data-testid="pdf-page-canvas"
                        className={`${styles.pageCanvas} ${canvas1Ready ? styles.pageCanvasReady : ''}`}
                      />
                    </div>
                  )}
                </div>
              ))}
          </>
        )}
      </div>

      {/* Zoom Reset Pill (when zoomed > 1.05) */}
      {zoom > 1.05 && (
        <button
          type="button"
          className={`${styles.resetZoomPill} ${isHudVisible ? styles.resetZoomPillWithHud : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            resetZoom();
          }}
          data-testid="reset-zoom-btn"
          aria-label={`Reset zoom (${zoom.toFixed(1)}x) to 1x`}
        >
          <span className={styles.resetZoomText}>{zoom.toFixed(1)}×</span>
          <span className={styles.resetZoomLabel}>Reset</span>
        </button>
      )}

      {/* 2. Subtle Corner Rotate Cue Icon (Portrait & 2+ pages) */}
      {!isChordChart &&
        !isLandscape &&
        resolvedPages.length >= 2 &&
        settings.cueRotateForMultiPage &&
        !rotateCueDismissed && (
          <button
            type="button"
            className={`${styles.rotateCue} ${isHudVisible ? styles.rotateCueWithHud : ''}`}
            data-testid="rotate-cue"
            aria-label={`${resolvedPages.length} pages — rotate to landscape for 2-page spread. Tap to dismiss.`}
            title={`${resolvedPages.length} pages — rotate for 2-page spread`}
            onClick={(e) => {
              e.stopPropagation();
              setRotateCueDismissed(true);
            }}
          >
            <svg
              className={styles.rotateCueIcon}
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="7" y="4" width="10" height="16" rx="2" />
              <path d="M19 9a7 7 0 0 0-3-3.5" />
              <polyline points="19 5.5 19 9 15.5 9" />
            </svg>
            <span className={styles.rotateCueCount} aria-hidden="true">
              {resolvedPages.length}
            </span>
          </button>
        )}

      {/* 2.5 Persistent Stage Status Pills (Audible Return when HUD hidden, dismissible Called Key) */}
      {((isAudible && !isHudVisible) || (calledKeyMismatchLabel && !dismissedCalledKey)) && (
        <div
          className={`${styles.stageAlertBar} ${isHudVisible ? styles.stageAlertBarWithHud : ''}`}
          data-interactive="true"
        >
          {isAudible && !isHudVisible && (
            <button
              type="button"
              className={styles.floatingAudiblePill}
              data-testid="floating-audible-pill"
              onClick={returnToSetlist}
            >
              <IconChevronLeft size={16} />
              <span className={styles.floatingAudibleText}>
                Audible: {currentSong?.title ?? currentChart?.label ?? 'Chart'} · Return
              </span>
            </button>
          )}
          {calledKeyMismatchLabel && !dismissedCalledKey && (
            <button
              type="button"
              className={styles.stageWarningPill}
              data-testid="called-key-badge"
              onClick={() => setDismissedCalledKey(true)}
              title="Tap to dismiss"
              aria-label={`${calledKeyMismatchLabel}. Tap to dismiss.`}
            >
              <span>{calledKeyMismatchLabel}</span>
              <IconX size={13} />
            </button>
          )}
        </div>
      )}

      {/* 3. Toast Banner (1.5s tune advance or section header notification) */}
      {toast && (
        <output
          className={`${styles.toastBanner} ${isHudVisible ? styles.toastBannerWithHud : ''}`}
        >
          <span className={styles.toastTitle}>{toast.title}</span>
          {toast.subtitle && <span className={styles.toastSubtitle}> — {toast.subtitle}</span>}
        </output>
      )}

      {/* 4. Oversized Stage HUD */}
      {isHudVisible && (
        <div
          className={styles.stageHud}
          data-testid="stage-hud"
          data-interactive="true"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          role="toolbar"
          aria-label="Stage HUD"
        >
          {/* Top Bar */}
          <div className={styles.hudTop}>
            <div className={styles.hudLeftGroup}>
              <button
                type="button"
                className={styles.hudButton}
                onClick={closeReader}
                data-testid="close-reader-button"
                aria-label="Back"
              >
                <IconChevronLeft size={18} />
                <span className={styles.hudBackLabel}>Back</span>
              </button>

              {isAudible && (
                <button
                  type="button"
                  className={styles.audibleReturnPill}
                  onClick={returnToSetlist}
                  data-testid="return-to-setlist"
                >
                  <IconChevronLeft size={16} />
                  Return to Setlist
                </button>
              )}
            </div>

            {/* Tune Title & Switch Variant */}
            <div className={styles.titleContainer}>
              {chartVariants.length > 1 ? (
                <button
                  type="button"
                  className={styles.titleEditionButton}
                  onClick={() => setIsEditionPickerOpen((v) => !v)}
                  data-testid="edition-picker-button"
                >
                  <span className={styles.titleEditionText}>{topBarTitle}</span>
                  <IconChevronDown size={14} className={styles.dropdownArrow} />
                </button>
              ) : (
                <div className={styles.titleDisplay}>{topBarTitle}</div>
              )}
            </div>

            {/* Top Right: Search, Unified Chart/Variant Pill & Fix Page */}
            <div className={styles.hudRightGroup}>
              <button
                type="button"
                className={styles.hudButton}
                onClick={() => setIsDrawerOpen(true)}
                data-testid="search-button"
                aria-label="Search setlist and library"
                title="Search"
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </button>

              {isChordChart && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.transpositionBtn}`}
                  onClick={() => {
                    setIsEditionPickerOpen(false);
                    setIsChordKeyPickerOpen((v) => !v);
                  }}
                  data-testid="chord-key-btn"
                  aria-label={`Transpose key and horn (${chordKeyHudLabel})`}
                  title="Transpose Key & Horn"
                >
                  <span className={styles.transpositionText}>{chordKeyHudLabel}</span>
                  <span className={styles.transpositionSubtleIndicator}> ▾</span>
                </button>
              )}

              {currentChart && (!isChordChart || chartVariants.length > 1) && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.transpositionBtn} ${isChordChart ? styles.hudDesktopOnly : ''}`}
                  onClick={() => {
                    setIsChordKeyPickerOpen(false);
                    setIsMobileHudMenuOpen(false);
                    setIsEditionPickerOpen((v) => !v);
                  }}
                  data-testid="transposition-edition-btn"
                  aria-label={
                    isChordChart
                      ? 'Charts and editions'
                      : `${activeKey?.display ? `Key ${activeKey.display}, ` : ''}${INSTRUMENT_LONG_LABELS[activeWrittenFor]}. Open editions picker`
                  }
                  title="Chart & Editions"
                >
                  {isChordChart ? (
                    <span className={styles.transpositionText}>Editions</span>
                  ) : activeKey?.display ? (
                    <span className={styles.transpositionLabelRow}>
                      <span className={styles.transpositionKeyText}>{activeKey.display}</span>
                      <span className={styles.transpositionDivider} aria-hidden="true" />
                      <span className={styles.transpositionEditionSub}>
                        {INSTRUMENT_SHORT_LABELS[activeWrittenFor]}
                      </span>
                    </span>
                  ) : (
                    <span className={styles.transpositionText}>
                      {INSTRUMENT_SHORT_LABELS[activeWrittenFor]}
                    </span>
                  )}
                  {chartVariants.length > 1 && (
                    <span className={styles.transpositionSubtleIndicator}>▾</span>
                  )}
                </button>
              )}

              {!isChordChart &&
                currentChart &&
                currentPdfFile &&
                currentPdfFile.kind === 'fakebook' && (
                  <button
                    type="button"
                    className={`${styles.hudButton} ${styles.hudDesktopOnly}`}
                    onClick={openFixPage}
                    data-testid="fix-page-button"
                  >
                    Fix Page
                  </button>
                )}

              {currentChart && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.hudDesktopOnly} ${isLabelDockOpen ? styles.hudButtonActive : ''}`}
                  onClick={() => {
                    setIsEditionPickerOpen(false);
                    setIsChordKeyPickerOpen(false);
                    setIsLabelDockOpen((v) => !v);
                  }}
                  data-testid="label-dock-toggle-btn"
                  aria-pressed={isLabelDockOpen}
                  title="Quick Label (L)"
                >
                  Label
                </button>
              )}

              {isHorizontalMode && isLandscape && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.hudDesktopOnly}`}
                  onClick={() => {
                    const nextStep: 1 | 2 = (settings.landscapeTurnStep ?? 1) === 1 ? 2 : 1;
                    void updateSettings({ landscapeTurnStep: nextStep });
                    showToast(nextStep === 1 ? '1-Page Continuous Turn' : '2-Page Spread Turn');
                  }}
                  data-testid="hud-landscape-turn-step-toggle"
                  aria-label={`Landscape turn step: ${settings.landscapeTurnStep ?? 1} page${(settings.landscapeTurnStep ?? 1) === 2 ? 's' : ''}. Tap to switch.`}
                  title="Switch Landscape Turn Step (1p / 2p)"
                >
                  {(settings.landscapeTurnStep ?? 1) === 1 ? '1p' : '2p'}
                </button>
              )}

              {!isChordChart && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.hudDesktopOnly}`}
                  onClick={() => {
                    const nextMode = settings.readerMode === 'horizontal' ? 'paged' : 'horizontal';
                    void updateSettings({ readerMode: nextMode });
                    showToast(nextMode === 'horizontal' ? 'Horizontal Scroll' : 'Paged Mode');
                  }}
                  data-testid="hud-reader-mode-toggle"
                  aria-label={`Reading mode: ${settings.readerMode === 'horizontal' ? 'Horizontal' : 'Paged'}. Tap to switch.`}
                  title="Switch Reading Mode"
                >
                  {settings.readerMode === 'horizontal' ? 'Horizontal' : 'Paged'}
                </button>
              )}

              {canFullscreen && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.hudDesktopOnly}`}
                  onClick={handleToggleFullscreen}
                  data-testid="fullscreen-btn"
                  title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                  aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                >
                  {isFullscreen ? (
                    <>
                      <IconMinimize size={16} />
                      <span className={styles.fullscreenBtnLabel}>Exit</span>
                    </>
                  ) : (
                    <>
                      <IconMaximize size={16} />
                      <span className={styles.fullscreenBtnLabel}>Fullscreen</span>
                    </>
                  )}
                </button>
              )}

              {/* Compact overflow menu on phones (<= 640px) to keep top HUD spacious */}
              <div className={styles.hudMobileOverflowWrap}>
                <button
                  type="button"
                  className={`${styles.hudButton} ${isMobileHudMenuOpen ? styles.hudButtonActive : ''}`}
                  data-testid="hud-mobile-more-btn"
                  aria-label="More reader controls"
                  aria-haspopup="menu"
                  aria-expanded={isMobileHudMenuOpen}
                  onClick={() => {
                    setIsEditionPickerOpen(false);
                    setIsChordKeyPickerOpen(false);
                    setIsMobileHudMenuOpen((v) => !v);
                  }}
                >
                  <IconMoreVertical size={18} />
                </button>
                {isMobileHudMenuOpen && (
                  <>
                    <div
                      className={styles.hudMobileOverflowBackdrop}
                      onClick={() => setIsMobileHudMenuOpen(false)}
                    />
                    <div
                      className={styles.hudMobileOverflowMenu}
                      role="menu"
                      data-testid="hud-mobile-more-menu"
                    >
                      {isChordChart && chartVariants.length > 1 && (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.hudMobileOverflowItem}
                          onClick={() => {
                            setIsMobileHudMenuOpen(false);
                            setIsEditionPickerOpen(true);
                          }}
                        >
                          Editions ({chartVariants.length})
                        </button>
                      )}
                      {!isChordChart &&
                        currentChart &&
                        currentPdfFile &&
                        currentPdfFile.kind === 'fakebook' && (
                          <button
                            type="button"
                            role="menuitem"
                            className={styles.hudMobileOverflowItem}
                            onClick={() => {
                              setIsMobileHudMenuOpen(false);
                              openFixPage();
                            }}
                          >
                            Fix Page Offset
                          </button>
                        )}
                      {currentChart && (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.hudMobileOverflowItem}
                          onClick={() => {
                            setIsMobileHudMenuOpen(false);
                            setIsLabelDockOpen((v) => !v);
                          }}
                        >
                          {isLabelDockOpen ? 'Hide Quick Label' : 'Quick Label'}
                        </button>
                      )}
                      {isHorizontalMode && isLandscape && (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.hudMobileOverflowItem}
                          data-testid="hud-mobile-landscape-turn-step-toggle"
                          onClick={() => {
                            setIsMobileHudMenuOpen(false);
                            const nextStep: 1 | 2 = (settings.landscapeTurnStep ?? 1) === 1 ? 2 : 1;
                            void updateSettings({ landscapeTurnStep: nextStep });
                            showToast(
                              nextStep === 1 ? '1-Page Continuous Turn' : '2-Page Spread Turn',
                            );
                          }}
                        >
                          Turn Step:{' '}
                          {(settings.landscapeTurnStep ?? 1) === 1
                            ? '1p (Continuous)'
                            : '2p (Spread)'}
                        </button>
                      )}
                      {!isChordChart && (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.hudMobileOverflowItem}
                          onClick={() => {
                            setIsMobileHudMenuOpen(false);
                            const nextMode =
                              settings.readerMode === 'horizontal' ? 'paged' : 'horizontal';
                            void updateSettings({ readerMode: nextMode });
                            showToast(
                              nextMode === 'horizontal' ? 'Horizontal Scroll' : 'Paged Mode',
                            );
                          }}
                        >
                          Mode: {settings.readerMode === 'horizontal' ? 'Horizontal' : 'Paged'}
                        </button>
                      )}
                      {canFullscreen && (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.hudMobileOverflowItem}
                          onClick={() => {
                            setIsMobileHudMenuOpen(false);
                            handleToggleFullscreen();
                          }}
                        >
                          {isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Bottom Bar */}
          <div className={styles.hudBottom}>
            <button
              type="button"
              className={styles.hudButton}
              onClick={goToPrevTune}
              data-testid="prev-tune-button"
              disabled={!canGoPrevTune}
            >
              <IconChevronLeft size={18} />
              Prev Tune
            </button>

            <button
              type="button"
              className={styles.hudButton}
              onClick={() => setIsDrawerOpen(true)}
              data-testid="setlist-button"
            >
              {currentSetlist
                ? `Setlist (${itemIndex + 1}/${currentSetlist.items.length})`
                : 'Setlist / Library'}
            </button>

            <button
              type="button"
              className={styles.hudButton}
              onClick={goToNextTune}
              data-testid="next-tune-button"
              disabled={!canGoNextTune}
            >
              Next Tune
              <IconChevronRight size={18} />
            </button>
          </div>
        </div>
      )}

      {/* 5. Unified Flat Chart / Variant Picker Popover */}
      {isEditionPickerOpen && (
        <div
          className={styles.popoverBackdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsEditionPickerOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setIsEditionPickerOpen(false);
          }}
        >
          <div
            className={styles.popover}
            data-testid="switch-edition-popover"
            data-interactive="true"
          >
            <div className={styles.popoverHeader}>
              <div>
                <h3 className={styles.popoverTitle}>Charts & Variants</h3>
                <div className={styles.popoverSubtitle}>
                  {currentSong?.title || currentChart?.label || 'Chart Options'}
                </div>
              </div>
              <button
                type="button"
                className={styles.popoverCloseBtn}
                onClick={() => setIsEditionPickerOpen(false)}
                aria-label="Close"
              >
                <IconX size={18} />
              </button>
            </div>

            <div className={styles.popoverScrollContent}>
              <div className={styles.editionList} data-testid="chart-variant-list">
                {chartVariants.map((variant) => (
                  <button
                    key={variant.id}
                    type="button"
                    className={`${styles.editionItem} ${variant.isActive ? styles.editionItemActive : ''}`}
                    data-testid={`variant-row-${variant.id}`}
                    data-variant-written-for={variant.writtenFor}
                    onClick={() => {
                      // Ephemeral session override on stage (never mutates the saved setlist)
                      if (currentSetlist && !isAudible) {
                        setSessionVariant({ itemIndex, chartId: variant.chart.id });
                      } else if (isAudible) {
                        readerState.value = {
                          ...readerState.value,
                          audibleChartId: variant.chart.id,
                        };
                      } else {
                        readerState.value = {
                          ...readerState.value,
                          chartId: variant.chart.id,
                        };
                      }

                      if (variant.isFakebookScan && variant.pdfFile) {
                        setSelectedBookPdfId(variant.pdfFile.id);
                      } else {
                        setSelectedBookPdfId(null);
                      }

                      setChartPageIndex(0);
                      setIsEditionPickerOpen(false);
                      showToast(`Switched to ${variant.title}`);
                    }}
                  >
                    <div className={styles.editionItemTitle}>
                      <span>{variant.title}</span>
                      <span className={styles.variantBadges}>
                        {variant.isChordChart && (
                          <span className={styles.variantChordBadge}>Chords</span>
                        )}
                        {variant.isActive && (
                          <span className={styles.placeholderBadge}>Active</span>
                        )}
                      </span>
                    </div>
                    <div className={styles.editionItemMeta}>
                      {variant.isChordChart ? (
                        <>
                          {variant.keyDisplay && (
                            <>
                              <span className={styles.editionKeyPrimary}>{variant.keyDisplay}</span>
                              <span className={styles.editionMetaSep}>·</span>
                            </>
                          )}
                          <span>Interactive Chords · 12-Key</span>
                        </>
                      ) : (
                        <>
                          {variant.keyDisplay && (
                            <>
                              <span className={styles.editionKeyPrimary}>{variant.keyDisplay}</span>
                              <span className={styles.editionMetaSep}>·</span>
                            </>
                          )}
                          <span className={styles.editionInstrumentSub}>
                            {INSTRUMENT_LONG_LABELS[variant.writtenFor]}
                          </span>
                          <span className={styles.editionMetaSep}>·</span>
                          <span>
                            {variant.pageCount} {variant.pageCount === 1 ? 'page' : 'pages'}
                          </span>
                        </>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 6. 12-Key Live Transposition & Instrument Picker (Chord Charts) */}
      {isChordChart && isChordKeyPickerOpen && (
        <div
          className={styles.popoverBackdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsChordKeyPickerOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setIsChordKeyPickerOpen(false);
          }}
        >
          <div className={styles.popover} data-testid="chord-key-popover" data-interactive="true">
            <div className={styles.popoverHeader}>
              <div>
                <h3 className={styles.popoverTitle}>Transpose Key & Horn</h3>
                <div className={styles.popoverSubtitle}>
                  {currentSong?.title || currentChart?.label || 'Chord Chart'} · Concert Key
                </div>
              </div>
              <button
                type="button"
                className={styles.popoverCloseBtn}
                onClick={() => setIsChordKeyPickerOpen(false)}
                aria-label="Close"
              >
                <IconX size={18} />
              </button>
            </div>

            <div className={styles.popoverScrollContent}>
              <div className={styles.popoverSection}>
                <div className={styles.popoverSectionHeader}>
                  Concert Key ({effectiveChordConcertKey.quality === 'min' ? 'Minor' : 'Major'})
                </div>
                <div className={styles.chordKeyGrid}>
                  {PITCH_CLASS_LABELS.map(({ pitchClass, label }) => {
                    const isMinor = effectiveChordConcertKey.quality === 'min';
                    const prettyRoot = CHORD_KEY_DISPLAY_LABELS[pitchClass] ?? label;
                    const displayLabel = isMinor ? `${prettyRoot}m` : prettyRoot;
                    const canonicalDisplay = isMinor ? `${label}m` : label;
                    const isSelected = effectiveChordConcertKey.pitchClass === pitchClass;

                    return (
                      <button
                        key={pitchClass}
                        type="button"
                        className={`${styles.chordKeyBtn} ${isSelected ? styles.chordKeyBtnActive : ''}`}
                        data-testid={`chord-key-option-${label}`}
                        aria-label={`Transpose to ${displayLabel}`}
                        onClick={() => {
                          setLiveConcertKey({
                            pitchClass,
                            display: canonicalDisplay,
                            quality: effectiveChordConcertKey.quality,
                          });
                        }}
                      >
                        {displayLabel}
                      </button>
                    );
                  })}
                </div>

                <div className={styles.chordKeyActionsRow}>
                  <button
                    type="button"
                    className={styles.chordKeyActionBtn}
                    data-testid="chord-key-reset-btn"
                    onClick={() => {
                      const original = currentChart?.key ?? {
                        pitchClass: 0,
                        display: 'C',
                        quality: 'maj' as const,
                      };
                      const setlistTarget =
                        !isAudible && currentItem?.kind === 'chart'
                          ? currentItem.targetKey
                          : undefined;
                      if (setlistTarget && setlistTarget.pitchClass !== original.pitchClass) {
                        setLiveConcertKey(original);
                      } else {
                        setLiveConcertKey(null);
                      }
                      showToast(`Reset to original key (${original.display})`);
                    }}
                  >
                    Reset to Original
                  </button>

                  {currentSetlist &&
                    !isAudible &&
                    currentItem?.kind === 'chart' &&
                    liveConcertKey !== null && (
                      <button
                        type="button"
                        className={styles.chordKeySaveBtn}
                        data-testid="chord-key-save-setlist-btn"
                        onClick={() => {
                          const updatedItems = [...currentSetlist.items];
                          updatedItems[itemIndex] = {
                            ...currentItem,
                            targetKey: liveConcertKey,
                          };
                          const updatedSetlist = {
                            ...currentSetlist,
                            items: updatedItems,
                            updatedAt: Date.now(),
                          };
                          setlistsSignal.value = setlistsSignal.value.map((s) =>
                            s.id === updatedSetlist.id ? updatedSetlist : s,
                          );
                          void putSetlist(updatedSetlist);
                          showToast(`Saved key ${liveConcertKey.display} to setlist`);
                        }}
                      >
                        Save Key to Setlist
                      </button>
                    )}
                </div>
              </div>

              <div className={styles.popoverSection}>
                <div className={styles.popoverSectionHeader}>Instrument Transposition</div>
                <div className={styles.chordInstrumentGrid}>
                  {INSTRUMENT_OPTIONS.map((inst) => {
                    const isSelected = activeChordInstrument === inst;
                    return (
                      <button
                        key={inst}
                        type="button"
                        className={`${styles.chordInstrumentBtn} ${isSelected ? styles.chordInstrumentBtnActive : ''}`}
                        data-testid={`chord-instrument-${inst}`}
                        onClick={() => {
                          setSessionInstrumentOverride(inst);
                          showToast(`Tune instrument: ${TRANSPOSITION_LABELS[inst]}`);
                        }}
                      >
                        {TRANSPOSITION_LABELS[inst]}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 7. Fix Page Floating Bottom Dock (No opaque backdrop so music stays visible) */}
      {isFixPageOpen &&
        currentChart &&
        currentPdfFile &&
        (() => {
          const bookPage = currentChart.bookPage ?? 1;
          const offset = previewStartPage - bookPage;
          const formattedOffset = `${offset >= 0 ? '+' : ''}${offset}`;
          const atMin = previewStartPage <= 1;
          const atMax = previewStartPage >= fixPageMaxPdfPage;

          return (
            <div
              className={styles.fixPageDock}
              data-testid="fix-page-dock"
              data-interactive="true"
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  handleCancelFixPage();
                }
              }}
              role="dialog"
              aria-label="Fix Page Offset"
            >
              <div className={styles.fixPageTopRow}>
                <div className={styles.fixPageHeaderText}>
                  <div className={styles.fixPageSongTitle} data-testid="fix-page-song-title">
                    {currentSong?.title || currentChart?.label || 'Chart'}
                  </div>
                  <div className={styles.fixPageStatus} data-testid="fix-page-status">
                    Book p. {bookPage} → PDF p. {previewStartPage} (offset {formattedOffset})
                  </div>
                </div>

                <div className={styles.fixPageNudgeGroup}>
                  <button
                    type="button"
                    className={styles.fixPageNudgeBtn}
                    onClick={() => nudgeFixPage(-10)}
                    disabled={atMin}
                    data-testid="fix-page-minus-10"
                    aria-label="Back 10 PDF pages"
                  >
                    -10
                  </button>
                  <button
                    type="button"
                    className={styles.fixPageNudgeBtn}
                    onClick={() => nudgeFixPage(-1)}
                    disabled={atMin}
                    data-testid="fix-page-minus-1"
                    aria-label="Back 1 PDF page"
                  >
                    -1
                  </button>
                  <button
                    type="button"
                    className={styles.fixPageNudgeBtn}
                    onClick={() => nudgeFixPage(1)}
                    disabled={atMax}
                    data-testid="fix-page-plus-1"
                    aria-label="Forward 1 PDF page"
                  >
                    +1
                  </button>
                  <button
                    type="button"
                    className={styles.fixPageNudgeBtn}
                    onClick={() => nudgeFixPage(10)}
                    disabled={atMax}
                    data-testid="fix-page-plus-10"
                    aria-label="Forward 10 PDF pages"
                  >
                    +10
                  </button>
                </div>
              </div>

              <div className={styles.fixPageScopeRow}>
                <button
                  type="button"
                  className={styles.fixPagePrimaryBtn}
                  onClick={() => void handleFixEntireBook()}
                  data-testid="fix-page-entire-book"
                >
                  Entire Book ({formattedOffset})
                </button>
                <button
                  type="button"
                  className={styles.fixPageScopeBtn}
                  onClick={() => void handleFixFromHere()}
                  data-testid="fix-page-from-here"
                >
                  This Song &amp; After
                </button>
                <button
                  type="button"
                  className={styles.fixPageScopeBtn}
                  onClick={() => void handleFixSongOnly()}
                  data-testid="fix-page-song-only"
                >
                  This Song Only
                </button>
                {currentChart.bookPage !== undefined && (
                  <button
                    type="button"
                    className={styles.fixPageMissingBtn}
                    onClick={() => void handleMarkCurrentPageMissing()}
                    data-testid="fix-page-mark-missing"
                  >
                    Missing in PDF
                  </button>
                )}
                <button
                  type="button"
                  className={styles.fixPageCancelBtn}
                  onClick={handleCancelFixPage}
                  data-testid="fix-page-cancel"
                >
                  Cancel
                </button>
              </div>
            </div>
          );
        })()}

      {/* 8. Slide-Over Setlist Drawer */}
      {isDrawerOpen && (
        <div
          className={styles.drawerOverlay}
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsDrawerOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setIsDrawerOpen(false);
          }}
          data-testid="setlist-drawer-backdrop"
        >
          <aside className={styles.drawer} data-testid="setlist-drawer" data-interactive="true">
            <div className={styles.drawerHeader}>
              <h2 className={styles.drawerTitle}>
                {searchQuery.trim().length > 0
                  ? 'Search Setlist & Library'
                  : (currentSetlist?.name ?? 'Search Setlist & Library')}
              </h2>
              <button
                type="button"
                className={styles.popoverCloseBtn}
                onClick={() => setIsDrawerOpen(false)}
                aria-label="Close setlist drawer"
              >
                <IconX size={18} />
              </button>
            </div>

            {/* Quick search input across all charts and setlist */}
            <div className={styles.drawerSearchContainer}>
              <input
                ref={drawerSearchInputRef}
                type="search"
                className={styles.drawerSearchInput}
                placeholder="Search setlist or full library..."
                value={searchQuery}
                onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
              />
            </div>

            <div className={styles.drawerList}>
              {searchQuery.trim().length > 0 ? (
                <>
                  {/* Matches in current setlist */}
                  {setlistMatches.length > 0 && (
                    <>
                      <div className={styles.drawerSectionHeader}>In This Setlist</div>
                      {setlistMatches.map((match) => (
                        <button
                          key={`setlist-${match.itemIndex}`}
                          type="button"
                          className={`${styles.drawerItem} ${styles.drawerItemSetlist}`}
                          onClick={() => {
                            readerState.value = {
                              ...readerState.value,
                              itemIndex: match.itemIndex,
                              chartId: match.chart ? match.chart.id : null,
                              audibleChartId: null,
                            };
                            setChartPageIndex(0);
                            setIsDrawerOpen(false);
                            setSearchQuery('');
                          }}
                        >
                          <div className={styles.drawerItemContent}>
                            <div className={styles.drawerItemTitle}>{match.title}</div>
                            {match.subtitle && (
                              <div className={styles.drawerItemSubtitle}>{match.subtitle}</div>
                            )}
                          </div>
                          <span className={styles.badgeSetlist}>Setlist</span>
                        </button>
                      ))}

                      {/* If there are also Full Library matches */}
                      {libraryMatches.length > 0 &&
                        (!showAllLibraryMatches ? (
                          <button
                            type="button"
                            className={styles.showMoreButton}
                            onClick={() => setShowAllLibraryMatches(true)}
                          >
                            Show {libraryMatches.length} more in Full Library
                            <IconChevronDown size={15} />
                          </button>
                        ) : (
                          <>
                            <div className={styles.drawerSectionHeader}>Full Library</div>
                            {libraryMatches.map(({ chart, title, subtitle }) => (
                              <button
                                key={`lib-${chart.id}`}
                                type="button"
                                className={`${styles.drawerItem} ${styles.drawerItemLibrary}`}
                                onClick={() => {
                                  openAudibleInReader(chart.id);
                                  setIsDrawerOpen(false);
                                  setSearchQuery('');
                                }}
                              >
                                <div className={styles.drawerItemContent}>
                                  <div className={styles.drawerItemTitle}>{title}</div>
                                  {subtitle && (
                                    <div className={styles.drawerItemSubtitle}>{subtitle}</div>
                                  )}
                                </div>
                                <span className={styles.badgeLibrary}>Library</span>
                              </button>
                            ))}
                          </>
                        ))}
                    </>
                  )}

                  {/* No matches in current setlist */}
                  {setlistMatches.length === 0 && (
                    <>
                      <div className={styles.drawerSectionHeader}>Full Library</div>
                      {currentSetlist && (
                        <div className={styles.searchSubNote}>No matches in current setlist</div>
                      )}
                      {libraryMatches.length === 0 ? (
                        <div className={styles.emptyStateMessage}>No matches found</div>
                      ) : (
                        libraryMatches.map(({ chart, title, subtitle }) => (
                          <button
                            key={`lib-${chart.id}`}
                            type="button"
                            className={`${styles.drawerItem} ${styles.drawerItemLibrary}`}
                            onClick={() => {
                              openAudibleInReader(chart.id);
                              setIsDrawerOpen(false);
                              setSearchQuery('');
                            }}
                          >
                            <div className={styles.drawerItemContent}>
                              <div className={styles.drawerItemTitle}>{title}</div>
                              {subtitle && (
                                <div className={styles.drawerItemSubtitle}>{subtitle}</div>
                              )}
                            </div>
                            <span className={styles.badgeLibrary}>Library</span>
                          </button>
                        ))
                      )}
                    </>
                  )}
                </>
              ) : currentSetlist ? (
                currentSetlist.items.map((item, idx) => {
                  if (item.kind === 'section') {
                    return (
                      <div key={item.id} className={styles.drawerSectionHeader}>
                        — {item.title} —
                      </div>
                    );
                  }

                  const isCurrent = !isAudible && itemIndex === idx;

                  if (item.kind === 'placeholder') {
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`${styles.drawerItem} ${isCurrent ? styles.drawerItemActive : ''}`}
                        onClick={() => {
                          readerState.value = {
                            ...readerState.value,
                            itemIndex: idx,
                            chartId: null,
                            audibleChartId: null,
                          };
                          setChartPageIndex(0);
                          setIsDrawerOpen(false);
                        }}
                      >
                        <div className={styles.drawerItemContent}>
                          <div className={styles.drawerItemTitle}>{item.title}</div>
                          <div className={styles.drawerItemSubtitle}>
                            {item.key ? `Key: ${item.key.display}` : ''}
                            {item.tempo ? ` · ${item.tempo}` : ''}
                          </div>
                        </div>
                        <span className={styles.badgePlaceholder}>Card</span>
                      </button>
                    );
                  }

                  const c = charts.find((chart) => chart.id === item.chartId);
                  const s = songs.find((song) => song.id === c?.songId);
                  const chartKey = item.targetKey ?? c?.key;

                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`${styles.drawerItem} ${isCurrent ? styles.drawerItemActive : ''}`}
                      onClick={() => {
                        readerState.value = {
                          ...readerState.value,
                          itemIndex: idx,
                          chartId: item.chartId,
                          audibleChartId: null,
                        };
                        setChartPageIndex(0);
                        setIsDrawerOpen(false);
                      }}
                    >
                      <div className={styles.drawerItemContent}>
                        <div className={styles.drawerItemTitle}>
                          {s?.title ?? c?.label ?? 'Chart'}
                        </div>
                        <div className={styles.drawerItemSubtitle}>
                          {chartKey ? `Key: ${chartKey.display}` : ''}
                          {item.note ? ` · ${item.note}` : ''}
                        </div>
                      </div>
                      {isCurrent && <span className={styles.placeholderBadge}>Now</span>}
                    </button>
                  );
                })
              ) : (
                <div className={styles.emptyStateMessage}>
                  Standalone chart mode. Search library above to jump to any tune.
                </div>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* 8. Non-Blocking Quick-Label Dock (Key, Tags, Credits & Speedrun Queue) */}
      {isLabelDockOpen && currentChart && (
        <aside
          className={styles.labelDock}
          data-testid="quick-label-dock"
          data-interactive="true"
          aria-label="Quick Label Dock"
          onClick={(e) => e.stopPropagation()}
        >
          <div className={styles.labelDockHeader}>
            <div className={styles.labelDockTitleGroup}>
              <span className={styles.labelDockTitle}>{topBarTitle}</span>
              {labelProgressText && (
                <span className={styles.labelDockProgress} data-testid="label-dock-progress">
                  {labelProgressText}
                </span>
              )}
            </div>
            <button
              type="button"
              className={styles.labelDockCloseBtn}
              onClick={() => setIsLabelDockOpen(false)}
              aria-label="Close Quick Label dock"
            >
              <IconX size={16} />
            </button>
          </div>

          <div className={styles.labelDockBody}>
            {/* 1. 1-Tap Key Signature Picker */}
            <div className={styles.labelSection}>
              <div className={styles.labelSectionHeader}>
                <span>Key Signature</span>
                <div className={styles.labelQualityGroup}>
                  <button
                    type="button"
                    data-testid="label-quality-maj"
                    aria-pressed={labelKeyQuality === 'maj'}
                    className={`${styles.labelQualityBtn} ${labelKeyQuality === 'maj' ? styles.labelQualityBtnActive : ''}`}
                    onClick={() => {
                      setLabelKeyQuality('maj');
                      if (currentChart.key && currentChart.key.quality !== 'maj') {
                        void handleQuickSetKey(currentChart.key.pitchClass, 'maj', true);
                      }
                    }}
                  >
                    Maj
                  </button>
                  <button
                    type="button"
                    data-testid="label-quality-min"
                    aria-pressed={labelKeyQuality === 'min'}
                    className={`${styles.labelQualityBtn} ${labelKeyQuality === 'min' ? styles.labelQualityBtnActive : ''}`}
                    onClick={() => {
                      setLabelKeyQuality('min');
                      if (currentChart.key && currentChart.key.quality !== 'min') {
                        void handleQuickSetKey(currentChart.key.pitchClass, 'min', true);
                      }
                    }}
                  >
                    Min
                  </button>
                  {currentChart.key && (
                    <button
                      type="button"
                      data-testid="label-clear-key-btn"
                      className={styles.labelClearBtn}
                      onClick={() => void handleQuickClearKey()}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              <div className={styles.labelKeyGrid}>
                {PITCH_CLASS_OPTIONS.map(({ pc, label }) => {
                  const isActive =
                    currentChart.key?.pitchClass === pc &&
                    currentChart.key?.quality === labelKeyQuality;
                  return (
                    <button
                      key={pc}
                      type="button"
                      data-testid={`label-key-btn-${pc}`}
                      aria-pressed={isActive}
                      className={`${styles.labelKeyBtn} ${isActive ? styles.labelKeyBtnActive : ''}`}
                      onClick={() => void handleQuickSetKey(pc, labelKeyQuality)}
                    >
                      {labelKeyQuality === 'min' ? `${label}m` : label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. 1-Tap Style & Custom Tags */}
            {currentSong && (
              <div className={styles.labelSection}>
                <div className={styles.labelSectionHeader}>
                  <span>Tags</span>
                </div>
                <div className={styles.labelTagChips}>
                  {Array.from(new Set([...QUICK_LABEL_TAGS, ...currentSong.tags])).map((tag) => {
                    const active = currentSong.tags.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        data-testid={`label-tag-chip-${tag}`}
                        aria-pressed={active}
                        className={`${styles.labelTagChip} ${active ? styles.labelTagChipActive : ''}`}
                        onClick={() => void handleQuickToggleTag(tag)}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
                <div className={styles.labelTagInputRow}>
                  <input
                    type="text"
                    className={styles.labelInput}
                    data-testid="label-add-tag-input"
                    placeholder="+ Add tag (Enter)"
                    value={labelNewTag}
                    onInput={(e) => setLabelNewTag(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleQuickAddTag();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className={styles.labelSmallBtn}
                    disabled={!labelNewTag.trim()}
                    onClick={() => void handleQuickAddTag()}
                  >
                    Add
                  </button>
                </div>
              </div>
            )}

            {/* 3. Composer, Lyricist & Written For */}
            {currentSong && (
              <div className={styles.labelSection}>
                <div className={styles.labelSectionHeader}>
                  <span>Credits</span>
                </div>
                <input
                  type="text"
                  list="label-composer-list"
                  className={styles.labelInput}
                  data-testid="label-composer-input"
                  placeholder="Composer"
                  value={labelComposer}
                  onInput={(e) => setLabelComposer(e.currentTarget.value)}
                  onBlur={() => void handleQuickSaveCredits()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleQuickSaveCredits();
                    }
                  }}
                />
                <datalist id="label-composer-list">
                  {libraryComposers.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>

                <input
                  type="text"
                  list="label-lyricist-list"
                  className={styles.labelInput}
                  data-testid="label-lyricist-input"
                  placeholder="Lyricist"
                  value={labelLyricist}
                  onInput={(e) => setLabelLyricist(e.currentTarget.value)}
                  onBlur={() => void handleQuickSaveCredits()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleQuickSaveCredits();
                    }
                  }}
                />
                <datalist id="label-lyricist-list">
                  {libraryLyricists.map((l) => (
                    <option key={l} value={l} />
                  ))}
                </datalist>
              </div>
            )}

            {!isChordChart && (
              <div className={styles.labelSection}>
                <div className={styles.labelSectionHeader}>
                  <span>Written For</span>
                </div>
                <div className={styles.labelInstRow}>
                  {INSTRUMENT_OPTIONS.map((inst) => {
                    const active = activeWrittenFor === inst;
                    return (
                      <button
                        key={inst}
                        type="button"
                        data-testid={`label-inst-btn-${inst}`}
                        aria-pressed={active}
                        className={`${styles.labelInstBtn} ${active ? styles.labelInstBtnActive : ''}`}
                        onClick={() => void handleQuickSetWrittenFor(inst)}
                      >
                        {TRANSPOSITION_LABELS[inst]}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 4. Speedrun Footer */}
          <div className={styles.labelDockFooter}>
            <div className={styles.labelSpeedToggles}>
              <label className={styles.labelToggleCheck}>
                <input
                  type="checkbox"
                  data-testid="label-skip-with-key-toggle"
                  checked={labelSkipWithKey}
                  onChange={(e) => setLabelSkipWithKey(e.currentTarget.checked)}
                />
                <span>Skip w/ key</span>
              </label>
              <label className={styles.labelToggleCheck}>
                <input
                  type="checkbox"
                  data-testid="label-auto-advance-toggle"
                  checked={labelAutoAdvance}
                  onChange={(e) => setLabelAutoAdvance(e.currentTarget.checked)}
                />
                <span>Auto-next</span>
              </label>
            </div>
            <div className={styles.labelNavRow}>
              <button
                type="button"
                className={styles.labelNavBtn}
                data-testid="label-prev-btn"
                disabled={!canGoPrevTune}
                onClick={() => void stepLabelTune(-1)}
              >
                <IconChevronLeft size={16} />
                Prev
              </button>
              <button
                type="button"
                className={`${styles.labelNavBtn} ${styles.labelNavBtnPrimary}`}
                data-testid="label-next-btn"
                disabled={!canGoNextTune}
                onClick={() => void stepLabelTune(1)}
              >
                Next
                <IconChevronRight size={16} />
              </button>
            </div>
          </div>
        </aside>
      )}
    </main>
  );
}
