import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../engine/bookPageResolver';
import { resolveChartPdfPages, upsertPageAnchor } from '../engine/pageResolver';
import { PITCH_CLASS_LABELS } from '../engine/transposition';
import { useWakeLock } from '../hooks/useWakeLock';
import type { Chart, InstrumentTransposition, MusicalKey, PdfFile, Song } from '../model/types';
import { sharedDocCache, sharedPageCache } from '../pdf/docCache';
import { blitCroppedCanvas, type ContentBounds, detectContentBounds } from '../pdf/marginCrop';
import { PageCache } from '../pdf/pageCache';
import {
  booksSignal,
  chartsSignal,
  closeReader,
  openAudibleInReader,
  pdfFilesSignal,
  readerState,
  returnToSetlist,
  setlistsSignal,
  settingsSignal,
  songsSignal,
  switchChartInReader,
  updateSettings,
} from '../state/appState';
import { blobStore } from '../storage/blobStore';
import { putChart, putPdfFile, putSetlist } from '../storage/db';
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

const ALL_TRANSPOSITIONS: readonly InstrumentTransposition[] = ['C', 'Bb', 'Eb', 'Bass'] as const;

function getChartTranspositions(chart: Chart, allPdfs: PdfFile[]): InstrumentTransposition[] {
  const set = new Set<InstrumentTransposition>();
  for (const t of ALL_TRANSPOSITIONS) {
    const pdfId = chart.instrumentTranspositions?.[t];
    if (pdfId && allPdfs.some((p) => p.id === pdfId)) {
      set.add(t);
    }
  }
  if (chart.pdfId) {
    set.add(chart.writtenFor ?? 'C');
  }
  return ALL_TRANSPOSITIONS.filter((t) => set.has(t));
}

function applyCanvasSizing(canvas: HTMLCanvasElement): void {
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

function clearCanvasPixels(canvas: HTMLCanvasElement): void {
  if (canvas.width > 0 && canvas.height > 0) {
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }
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
  contentBoundsCache.set(key, bounds);
  return bounds;
}

export function StageReaderView(): JSX.Element {
  // 1. Keep iPad screen awake while mounted
  useWakeLock(true);

  // 2. State & Signals
  const { setlistId, itemIndex, chartId, audibleChartId } = readerState.value;
  const setlists = setlistsSignal.value;
  const charts = chartsSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const songs = songsSignal.value;
  const books = booksSignal.value;
  const settings = settingsSignal.value;

  const [isHudVisible, setIsHudVisible] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isKeyPickerOpen, setIsKeyPickerOpen] = useState(false);
  const [isFixPageOpen, setIsFixPageOpen] = useState(false);
  const [isEditionPickerOpen, setIsEditionPickerOpen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [showAllLibraryMatches, setShowAllLibraryMatches] = useState(false);
  const [chartPageIndex, setChartPageIndex] = useState(0);
  const [transientKey, setTransientKey] = useState<MusicalKey | null>(null);
  const [transientTransposition, setTransientTransposition] =
    useState<InstrumentTransposition | null>(null);
  const [fixPageDelta, setFixPageDelta] = useState(0);
  const [rotateCueDismissed, setRotateCueDismissed] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [canvas1Ready, setCanvas1Ready] = useState(false);
  const [canvas2Ready, setCanvas2Ready] = useState(false);

  // Viewport orientation & container sizing
  const containerRef = useRef<HTMLDivElement | null>(null);
  const drawerSearchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setShowAllLibraryMatches(false);
  }, [searchQuery]);

  useEffect(() => {
    if (isDrawerOpen) {
      setTimeout(() => {
        drawerSearchInputRef.current?.focus();
      }, 50);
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
  const continuousCanvasRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  const continuousContainerRef = useRef<HTMLDivElement | null>(null);
  const [continuousReady, setContinuousReady] = useState<boolean[]>([]);
  const abortControllerRef = useRef<AbortController | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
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

  const nextTunePreview = useMemo(() => {
    if (!currentSetlist) return null;
    for (let i = itemIndex + 1; i < currentSetlist.items.length; i++) {
      const it = currentSetlist.items[i];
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
  }, [currentSetlist, itemIndex, charts, songs]);

  const effectiveChartId = useMemo(() => {
    if (audibleChartId) return audibleChartId;
    if (currentItem) {
      return currentItem.kind === 'chart' ? currentItem.chartId : null;
    }
    if (chartId) return chartId;
    return null;
  }, [audibleChartId, currentItem, chartId]);

  const currentChart = useMemo(() => {
    if (!effectiveChartId) return null;
    return charts.find((c) => c.id === effectiveChartId) ?? null;
  }, [effectiveChartId, charts]);

  const currentSong = useMemo(() => {
    if (!currentChart) return null;
    return songs.find((s) => s.id === currentChart.songId) ?? null;
  }, [currentChart, songs]);

  const effectiveTransposition: InstrumentTransposition =
    transientTransposition ?? settings.activeInstrument;

  // Resolve PDF for chart via chart.instrumentTranspositions, chart.bookId + effectiveTransposition, or chart.pdfId
  const resolvePdfForChart = useCallback(
    (chart: Chart, instrumentOverride?: InstrumentTransposition): PdfFile | undefined => {
      const targetInst = instrumentOverride ?? effectiveTransposition;
      const activeTransPdfId = chart.instrumentTranspositions?.[targetInst];
      if (activeTransPdfId) {
        const transMatch = pdfFiles.find((p) => p.id === activeTransPdfId);
        if (transMatch) return transMatch;
      }
      if (chart.bookId) {
        const matching = pdfFiles.filter((p) => p.bookId === chart.bookId);
        if (matching.length > 0) {
          const instMatch = matching.find((p) => p.writtenFor === targetInst);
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
    [pdfFiles, effectiveTransposition],
  );

  const currentPdfFile = useMemo(() => {
    if (!currentChart) return null;
    return resolvePdfForChart(currentChart);
  }, [currentChart, resolvePdfForChart]);

  const isChartMissingInBookPdf = useCallback(
    (chart: Chart): boolean => {
      if (!chart.bookId) return false;
      const resolvedBookPdf = resolveActiveBookPdf(chart.bookId, pdfFiles, effectiveTransposition);
      return isBookPageMissingInPdf(chart.bookPage, resolvedBookPdf);
    },
    [pdfFiles, effectiveTransposition],
  );

  // Available editions for switch edition popover
  const editions = useMemo(() => {
    if (!currentSong) return [];
    return charts.filter((c) => c.songId === currentSong.id && !isChartMissingInBookPdf(c));
  }, [currentSong, charts, isChartMissingInBookPdf]);

  const sameSongCharts = editions;

  const availableTranspositions = useMemo<InstrumentTransposition[]>(() => {
    if (!currentChart) return [];
    return getChartTranspositions(currentChart, pdfFiles);
  }, [currentChart, pdfFiles]);

  const currentBook = useMemo(() => {
    if (!currentChart?.bookId) return undefined;
    return books.find((b) => b.id === currentChart.bookId);
  }, [currentChart, books]);

  const isBookMode = Boolean(currentChart?.bookId && (!currentSetlist || isAudible));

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

  const effectiveTwelveKeyLayout = useMemo(() => {
    return currentPdfFile?.twelveKeyLayout ?? currentBook?.twelveKeyLayout;
  }, [currentPdfFile, currentBook]);

  const hasMultipleKeys = useMemo(() => {
    if (!editions || editions.length <= 1) return false;
    const keys = new Set(editions.map((e) => e.key?.display).filter(Boolean));
    return keys.size > 1;
  }, [editions]);

  const canTranspose = Boolean(
    effectiveTwelveKeyLayout || hasMultipleKeys || currentItem?.kind === 'placeholder',
  );

  // Active key
  const activeKey = useMemo(() => {
    if (transientKey) return transientKey;
    if (currentItem && currentItem.kind === 'chart' && currentItem.targetKey) {
      return currentItem.targetKey;
    }
    if (currentItem && currentItem.kind === 'placeholder' && currentItem.key) {
      return currentItem.key;
    }
    return currentChart?.key ?? null;
  }, [transientKey, currentItem, currentChart]);

  // Resolved 1-indexed PDF page numbers
  const resolvedPages = useMemo(() => {
    if (!currentChart || !currentPdfFile) return [];
    return resolveChartPdfPages(currentChart, currentPdfFile, {
      targetKey: activeKey ?? undefined,
      activeInstrument: effectiveTransposition,
    });
  }, [currentChart, currentPdfFile, activeKey, effectiveTransposition]);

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

  const isContinuous =
    settings.multiPageScrollMode === 'continuous' &&
    displayPages.length >= 2 &&
    !isSectionLanding &&
    currentItem?.kind !== 'placeholder';

  const isLandscapeSpread = isLandscape && displayPages.length >= 2;
  const page1Num =
    displayPages.length > 0
      ? displayPages[Math.min(chartPageIndex, displayPages.length - 1)]
      : undefined;
  const page2Num = isLandscapeSpread ? displayPages[chartPageIndex + 1] : undefined;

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
  });

  // Auto-reset zoom & pan whenever chartPageIndex, itemIndex, currentChart?.id, or isLandscape changes
  useEffect(() => {
    const prev = prevNavRef.current;
    const changed =
      prev.chartPageIndex !== chartPageIndex ||
      prev.itemIndex !== itemIndex ||
      prev.chartId !== currentChart?.id ||
      prev.isLandscape !== isLandscape;

    prevNavRef.current = {
      chartPageIndex,
      itemIndex,
      chartId: currentChart?.id,
      isLandscape,
    };

    if (changed) {
      resetZoom();
    }
  }, [chartPageIndex, itemIndex, currentChart?.id, isLandscape, resetZoom]);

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

  // Reset page index and transient key on chart switch
  useEffect(() => {
    if (effectiveChartId) {
      // Trigger reset on chart change
    }
    const initialPageIndex = pendingStartPageIndexRef.current ?? 0;
    pendingStartPageIndexRef.current = null;
    setChartPageIndex(initialPageIndex);
    setTransientKey(null);
    setTransientTransposition(null);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
    setRotateCueDismissed(false);
    if (continuousContainerRef.current) {
      continuousContainerRef.current.scrollTop = 0;
    }
  }, [effectiveChartId, itemIndex]);

  useEffect(() => {
    setContinuousReady(new Array(resolvedPages.length).fill(false));
  }, [resolvedPages.length, effectiveChartId]);

  const switchToBookChart = useCallback(
    (targetChart: Chart, landOnLastPage: boolean) => {
      const s = songs.find((song) => song.id === targetChart.songId);
      const toastTitle = s?.title ?? targetChart.label ?? 'Chart';
      const toastSub = targetChart.key?.display ? `Key: ${targetChart.key.display}` : '';
      showToast(toastTitle, toastSub);

      let targetPageIndex = 0;
      if (landOnLastPage) {
        const targetPdf = resolvePdfForChart(targetChart, settings.activeInstrument);
        if (targetPdf) {
          const targetPages = resolveChartPdfPages(targetChart, targetPdf, {
            targetKey: targetChart.key ?? undefined,
            activeInstrument: settings.activeInstrument,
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
      setTransientKey(null);
      setTransientTransposition(null);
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
    setIsKeyPickerOpen(false);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
    setIsEditionPickerOpen(false);

    if (isContinuous && continuousContainerRef.current) {
      const container = continuousContainerRef.current;
      const canScrollDown =
        container.scrollTop + container.clientHeight < container.scrollHeight - 30;
      if (canScrollDown) {
        container.scrollBy({ top: container.clientHeight * 0.8, behavior: 'smooth' });
        return;
      }
    } else {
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
        setTransientKey(null);
        setTransientTransposition(null);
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
    }
  }, [
    isContinuous,
    resolvedPages.length,
    isLandscapeSpread,
    settings.landscapeSpreadStep,
    chartPageIndex,
    isAudible,
    currentSetlist,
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
    setIsKeyPickerOpen(false);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
    setIsEditionPickerOpen(false);

    if (isContinuous && continuousContainerRef.current) {
      const container = continuousContainerRef.current;
      const canScrollUp = container.scrollTop > 30;
      if (canScrollUp) {
        container.scrollBy({ top: -container.clientHeight * 0.8, behavior: 'smooth' });
        return;
      }
    } else {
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
        setTransientKey(null);
        setTransientTransposition(null);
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
    }
  }, [
    isContinuous,
    resolvedPages.length,
    isLandscapeSpread,
    settings.landscapeSpreadStep,
    chartPageIndex,
    isAudible,
    currentSetlist,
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
        setTransientKey(null);
        setTransientTransposition(null);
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
    }
  }, [
    isAudible,
    currentSetlist,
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
        setTransientKey(null);
        setTransientTransposition(null);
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
    }
  }, [
    isAudible,
    currentSetlist,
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
  const isContinuousRef = useRef(isContinuous);
  const goToPrevRef = useRef(goToPrev);
  const goToNextRef = useRef(goToNext);
  const isHudVisibleRef = useRef(isHudVisible);

  useEffect(() => {
    isContinuousRef.current = isContinuous;
  }, [isContinuous]);

  useEffect(() => {
    goToPrevRef.current = goToPrev;
  }, [goToPrev]);

  useEffect(() => {
    goToNextRef.current = goToNext;
  }, [goToNext]);

  useEffect(() => {
    isHudVisibleRef.current = isHudVisible;
  }, [isHudVisible]);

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
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (isDrawerOpen) setIsDrawerOpen(false);
        else if (isEditionPickerOpen) setIsEditionPickerOpen(false);
        else if (isKeyPickerOpen) setIsKeyPickerOpen(false);
        else if (isFixPageOpen) {
          setIsFixPageOpen(false);
          setFixPageDelta(0);
        } else setIsHudVisible((v) => !v);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    goToPrev,
    goToNext,
    isDrawerOpen,
    isEditionPickerOpen,
    isKeyPickerOpen,
    isFixPageOpen,
    settings.pedalNextKeys,
    settings.pedalPrevKeys,
  ]);

  const handleTouchStart = (e: TouchEvent) => {
    if (isContinuousRef.current) return;

    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, [data-interactive="true"]')) {
      touchStartRef.current = null;
      pinchStartRef.current = null;
      return;
    }

    if (e.touches.length === 2) {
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
      touchStartRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
      panStartRef.current = { ...panRef.current };
      isPanningRef.current = false;
      didPanRef.current = false;
    }
  };

  const handleTouchMove = (e: TouchEvent) => {
    if (isContinuousRef.current) return;

    // 1. Two-finger Pinch Zoom
    if (e.touches.length === 2 && pinchStartRef.current) {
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
      }
      return;
    }

    // 2. One-finger Pan when zoomed (zoom > 1.05)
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
        } else if (moveDist > 15) {
          didPanRef.current = true;
        }
      }
    }
  };

  const handleTouchEnd = (e: TouchEvent) => {
    if (isContinuousRef.current) return;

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
    touchStartRef.current = null;
    pinchStartRef.current = null;
    isPinchingRef.current = false;
    isPanningRef.current = false;
  };

  const handleWheel = (e: WheelEvent) => {
    if (isContinuousRef.current) return;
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
  };

  // Attach touch and wheel listeners to stage container with non-passive flags
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onTouchStart = (e: TouchEvent) => handleTouchStart(e);
    const onTouchMove = (e: TouchEvent) => handleTouchMove(e);
    const onTouchEnd = (e: TouchEvent) => handleTouchEnd(e);
    const onTouchCancel = () => handleTouchCancel();
    const onWheel = (e: WheelEvent) => handleWheel(e);

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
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
  }, []);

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

    if (isContinuousRef.current) {
      const rect = containerRef.current?.getBoundingClientRect();
      const width = rect ? rect.width : window.innerWidth || 1024;
      const clickX = rect ? e.clientX - rect.left : e.clientX;
      const ratio = clickX / width;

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

    if (isDoubleTap) {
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

  // 4. PDF Rendering Effect
  useEffect(() => {
    abortControllerRef.current?.abort();
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const signal = abortController.signal;

    if (
      !currentChart ||
      !currentPdfFile ||
      displayPages.length === 0 ||
      currentItem?.kind === 'placeholder' ||
      isSectionLanding
    ) {
      if (canvas1Ref.current) {
        clearCanvas(canvas1Ref.current);
      }
      if (canvas2Ref.current) {
        clearCanvas(canvas2Ref.current);
      }
      for (const canvas of continuousCanvasRefs.current) {
        if (canvas) {
          clearCanvas(canvas);
        }
      }
      setCanvas1Ready(false);
      setCanvas2Ready(false);
      setContinuousReady(new Array(displayPages.length).fill(false));
      return;
    }

    let isEffectActive = true;

    const renderDocument = async () => {
      try {
        setErrorMsg(null);

        // Determine available container dimensions
        const container = isContinuous
          ? continuousContainerRef.current || containerRef.current
          : containerRef.current;
        const containerW = container ? container.clientWidth : viewportSize.width;
        const containerH = container ? container.clientHeight : viewportSize.height;

        if (isContinuous) {
          if (canvas1Ref.current) {
            clearCanvas(canvas1Ref.current);
          }
          if (canvas2Ref.current) {
            clearCanvas(canvas2Ref.current);
          }
          setCanvas1Ready(false);
          setCanvas2Ready(false);

          const targetPageW = Math.min(containerW > 0 ? containerW : 800, 960);
          const bucket = Math.round(targetPageW);

          // Fast cache check for all pages in continuous view
          displayPages.forEach((pNum, idx) => {
            const canvas = continuousCanvasRefs.current[idx];
            if (!canvas) return;
            const cKey = PageCache.createKey(currentPdfFile.id, pNum, bucket);
            const cached = sharedPageCache.get(cKey);
            if (cached && cached.width > 0 && cached.height > 0) {
              const bounds = getOrDetectContentBounds(
                currentPdfFile.id,
                pNum,
                cached,
                settings.autoCropMargins,
              );
              blitCroppedCanvas(cached, canvas, bounds);
              applyCanvasSizing(canvas);
              setContinuousReady((prev) => {
                const next = [...prev];
                next[idx] = true;
                return next;
              });
            } else {
              clearCanvasPixels(canvas);
            }
          });

          const handle = await sharedDocCache.getOrOpenBlob(
            currentPdfFile.id,
            () => blobStore.getBlob(currentPdfFile.id),
            () => blobStore.get(currentPdfFile.id),
          );
          if (!isEffectActive || signal.aborted) return;

          for (let i = 0; i < displayPages.length; i++) {
            if (signal.aborted) break;
            const pNum = displayPages[i];
            const canvas = continuousCanvasRefs.current[i];
            if (!canvas) continue;

            const cKey = PageCache.createKey(currentPdfFile.id, pNum, bucket);
            const cached = sharedPageCache.get(cKey);
            if (cached && cached.width > 0 && cached.height > 0) {
              const bounds = getOrDetectContentBounds(
                currentPdfFile.id,
                pNum,
                cached,
                settings.autoCropMargins,
              );
              blitCroppedCanvas(cached, canvas, bounds);
              applyCanvasSizing(canvas);
              setContinuousReady((prev) => {
                const next = [...prev];
                next[i] = true;
                return next;
              });
              continue;
            }

            const dims = await handle.getPageDimensions(pNum);
            if (signal.aborted) break;

            const scale = targetPageW / dims.width;
            const offscreen = document.createElement('canvas');
            await handle.renderPage(pNum, offscreen, { scale, signal, maxDpr: 2 });
            if (signal.aborted) break;

            sharedPageCache.set(cKey, offscreen);

            if (!signal.aborted) {
              const bounds = getOrDetectContentBounds(
                currentPdfFile.id,
                pNum,
                offscreen,
                settings.autoCropMargins,
              );
              blitCroppedCanvas(offscreen, canvas, bounds);
              applyCanvasSizing(canvas);
              setContinuousReady((prev) => {
                const next = [...prev];
                next[i] = true;
                return next;
              });
            }
          }

          // Pre-render page 1 of next chart if in a setlist
          if (currentSetlist && itemIndex < currentSetlist.items.length - 1) {
            for (let idx = itemIndex + 1; idx < currentSetlist.items.length; idx++) {
              const it = currentSetlist.items[idx];
              if (it.kind === 'chart') {
                const nextChart = charts.find((c) => c.id === it.chartId);
                if (nextChart) {
                  const nextPdf = resolvePdfForChart(nextChart);
                  if (nextPdf && nextPdf.id === currentPdfFile.id) {
                    const nextPagesList = resolveChartPdfPages(nextChart, nextPdf, {
                      targetKey: it.targetKey,
                      activeInstrument: settings.activeInstrument,
                    });
                    if (nextPagesList.length > 0) {
                      const p1 = nextPagesList[0];
                      const p1Key = PageCache.createKey(currentPdfFile.id, p1, bucket);
                      if (!sharedPageCache.has(p1Key)) {
                        try {
                          const dims = await handle.getPageDimensions(p1);
                          if (signal.aborted) break;
                          const scale = targetPageW / dims.width;
                          const offscreen = document.createElement('canvas');
                          await handle.renderPage(p1, offscreen, { scale, signal, maxDpr: 2 });
                          if (!signal.aborted) {
                            sharedPageCache.set(p1Key, offscreen);
                          }
                        } catch {
                          // Ignore
                        }
                      }
                    }
                  }
                }
                break;
              }
            }
          }

          return;
        }

        // Paged mode rendering
        for (const canvas of continuousCanvasRefs.current) {
          if (canvas) {
            clearCanvas(canvas);
          }
        }

        const availW = Math.max(100, containerW - 16);
        const availH = Math.max(100, containerH - 16);
        const targetPageW = isLandscapeSpread ? Math.max(100, (availW - 16) / 2) : availW;
        const targetPageH = availH;
        const effectiveDpr = Math.min(
          typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
          2,
        );
        const bucket = `${Math.round(targetPageW)}x${Math.round(targetPageH)}@${effectiveDpr}`;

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
            applyCanvasSizing(canvas1Ref.current);

            const bounds2 = getOrDetectContentBounds(
              currentPdfFile.id,
              page2Num,
              cached2,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(cached2, canvas2Ref.current, bounds2);
            applyCanvasSizing(canvas2Ref.current);

            setCanvas1Ready(true);
            setCanvas2Ready(true);
          } else {
            // Cache miss for at least one active DOM canvas:
            // Do NOT call clearCanvas (which zeroes width = 0; height = 0 and causes
            // WebKit to create a contentsScale: 1.0 layer). Clear pixels instead.
            if (canvas1Ref.current) {
              clearCanvasPixels(canvas1Ref.current);
              setCanvas1Ready(false);
            }
            if (canvas2Ref.current) {
              clearCanvasPixels(canvas2Ref.current);
              setCanvas2Ready(false);
            }

            const handle = await sharedDocCache.getOrOpenBlob(
              currentPdfFile.id,
              () => blobStore.getBlob(currentPdfFile.id),
              () => blobStore.get(currentPdfFile.id),
            );
            if (!isEffectActive || signal.aborted) return;

            const renderPageOffscreen = async (pageNum: number) => {
              if (signal.aborted) throw new Error('aborted');
              const key = PageCache.createKey(currentPdfFile.id, pageNum, bucket);
              let off = sharedPageCache.get(key);
              if (!off || off.width === 0 || off.height === 0) {
                const dims = await handle.getPageDimensions(pageNum);
                if (signal.aborted) throw new Error('aborted');
                const scale = Math.min(targetPageW / dims.width, targetPageH / dims.height);
                off = document.createElement('canvas');
                await handle.renderPage(pageNum, off, { scale, signal, maxDpr: 2 });
                if (signal.aborted) throw new Error('aborted');
                sharedPageCache.set(key, off);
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
                applyCanvasSizing(canvas1Ref.current);
                blitCroppedCanvas(p2Res.offscreen, canvas2Ref.current, p2Res.bounds);
                applyCanvasSizing(canvas2Ref.current);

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
              applyCanvasSizing(canvas1Ref.current);
              setCanvas1Ready(true);
            } else {
              clearCanvasPixels(canvas1Ref.current);
              setCanvas1Ready(false);

              const handle = await sharedDocCache.getOrOpenBlob(
                currentPdfFile.id,
                () => blobStore.getBlob(currentPdfFile.id),
                () => blobStore.get(currentPdfFile.id),
              );
              if (!isEffectActive || signal.aborted) return;

              const dims = await handle.getPageDimensions(page1Num);
              if (signal.aborted) return;

              const scale = Math.min(targetPageW / dims.width, targetPageH / dims.height);
              const offscreen = document.createElement('canvas');
              await handle.renderPage(page1Num, offscreen, { scale, signal, maxDpr: 2 });
              if (signal.aborted) return;

              sharedPageCache.set(cacheKey1, offscreen);

              if (!signal.aborted && canvas1Ref.current) {
                const bounds = getOrDetectContentBounds(
                  currentPdfFile.id,
                  page1Num,
                  offscreen,
                  settings.autoCropMargins,
                );
                blitCroppedCanvas(offscreen, canvas1Ref.current, bounds);
                applyCanvasSizing(canvas1Ref.current);
                setCanvas1Ready(true);
              }
            }
          }
        }

        // Background pre-render next page(s)
        const preRenderBackground = async () => {
          if (signal.aborted) return;
          const handle = await sharedDocCache.getOrOpenBlob(
            currentPdfFile.id,
            () => blobStore.getBlob(currentPdfFile.id),
            () => blobStore.get(currentPdfFile.id),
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
                const scale = Math.min(targetPageW / dims.width, targetPageH / dims.height);
                const offscreen = document.createElement('canvas');
                await handle.renderPage(np, offscreen, { scale, signal, maxDpr: 2 });
                if (!signal.aborted) {
                  sharedPageCache.set(npKey, offscreen);
                }
              } catch {
                // Non-fatal pre-render error
              }
            }
          }

          // If on the last page of this chart in a setlist, pre-render page 1 of next chart
          const isLastPage = isLandscapeSpread
            ? chartPageIndex + 2 >= resolvedPages.length
            : chartPageIndex + 1 >= resolvedPages.length;

          if (isLastPage && currentSetlist && itemIndex < currentSetlist.items.length - 1) {
            for (let idx = itemIndex + 1; idx < currentSetlist.items.length; idx++) {
              const it = currentSetlist.items[idx];
              if (it.kind === 'chart') {
                const nextChart = charts.find((c) => c.id === it.chartId);
                if (nextChart) {
                  const nextPdf = resolvePdfForChart(nextChart);
                  if (nextPdf && nextPdf.id === currentPdfFile.id) {
                    const nextPagesList = resolveChartPdfPages(nextChart, nextPdf, {
                      targetKey: it.targetKey,
                      activeInstrument: settings.activeInstrument,
                    });
                    if (nextPagesList.length > 0) {
                      const nextIsSpread = isLandscape && nextPagesList.length >= 2;
                      const nextTargetW = nextIsSpread ? Math.max(100, (availW - 16) / 2) : availW;
                      const nextBucket = `${Math.round(nextTargetW)}x${Math.round(targetPageH)}@${effectiveDpr}`;
                      const pagesToPreRender =
                        nextIsSpread && nextPagesList.length >= 2
                          ? [nextPagesList[0], nextPagesList[1]]
                          : [nextPagesList[0]];

                      for (const p of pagesToPreRender) {
                        if (signal.aborted) break;
                        const pKey = PageCache.createKey(currentPdfFile.id, p, nextBucket);
                        if (!sharedPageCache.has(pKey)) {
                          try {
                            const dims = await handle.getPageDimensions(p);
                            if (signal.aborted) break;
                            const scale = Math.min(
                              nextTargetW / dims.width,
                              targetPageH / dims.height,
                            );
                            const offscreen = document.createElement('canvas');
                            await handle.renderPage(p, offscreen, { scale, signal, maxDpr: 2 });
                            if (!signal.aborted) {
                              sharedPageCache.set(pKey, offscreen);
                            }
                          } catch {
                            // Non-fatal pre-render error
                          }
                        }
                      }
                    }
                  }
                }
                break;
              }
            }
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
    isContinuous,
    itemIndex,
    charts,
    settings.landscapeSpreadStep,
    effectiveTransposition,
    settings.autoCropMargins,
    settings.multiPageScrollMode,
    resolvePdfForChart,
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
      for (const canvas of continuousCanvasRefs.current) {
        if (canvas) {
          clearCanvas(canvas);
        }
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Setlist and Library search results
  const { setlistMatches, libraryMatches } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return { setlistMatches: [], libraryMatches: [] };
    }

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
          const titleMatch = item.title.toLowerCase().includes(q);
          const noteMatch = item.note?.toLowerCase().includes(q);
          if (titleMatch || noteMatch) {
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
          const chart = charts.find((c) => c.id === item.chartId);
          const song = songs.find((s) => s.id === chart?.songId);
          const book = books.find((b) => b.id === chart?.bookId);

          const titleMatch =
            song?.title.toLowerCase().includes(q) ||
            song?.normalizedTitle.toLowerCase().includes(q);
          const composerMatch = song?.composer?.toLowerCase().includes(q);
          const labelMatch = chart?.label?.toLowerCase().includes(q);
          const tagMatch = chart?.tags?.some((t) => t.toLowerCase().includes(q));
          const bookMatch = book?.title.toLowerCase().includes(q);
          const noteMatch = item.note?.toLowerCase().includes(q);

          if (titleMatch || composerMatch || labelMatch || tagMatch || bookMatch || noteMatch) {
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

    const libResults: Array<{
      chart: Chart;
      song?: Song;
      bookTitle?: string;
      title: string;
      subtitle: string;
    }> = [];

    for (const chart of charts) {
      if (matchedChartIds.has(chart.id)) continue;
      if (isChartMissingInBookPdf(chart)) continue;

      const song = songs.find((s) => s.id === chart.songId);
      const book = books.find((b) => b.id === chart.bookId);

      const titleMatch =
        song?.title.toLowerCase().includes(q) || song?.normalizedTitle.toLowerCase().includes(q);
      const composerMatch = song?.composer?.toLowerCase().includes(q);
      const labelMatch = chart.label?.toLowerCase().includes(q);
      const tagMatch = chart.tags?.some((t) => t.toLowerCase().includes(q));
      const bookMatch = book?.title.toLowerCase().includes(q);

      if (titleMatch || composerMatch || labelMatch || tagMatch || bookMatch) {
        const sub = [chart.key ? `Key: ${chart.key.display}` : '', book?.title ?? chart.label ?? '']
          .filter(Boolean)
          .join(' · ');
        libResults.push({
          chart,
          song,
          bookTitle: book?.title,
          title: song?.title ?? chart.label ?? 'Chart',
          subtitle: sub,
        });
        if (libResults.length >= 25) break;
      }
    }

    return { setlistMatches: setlistResults, libraryMatches: libResults };
  }, [searchQuery, currentSetlist, charts, songs, books, isChartMissingInBookPdf]);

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
        setTransientKey(null);
        setTransientTransposition(null);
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

  const canGoPrevTune =
    currentSetlist && !isAudible
      ? itemIndex > 0
      : isBookMode && bookCharts.length > 1 && currentBookChartIdx > 0;

  const canGoNextTune =
    currentSetlist && !isAudible
      ? itemIndex < currentSetlist.items.length - 1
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
      className={styles.stageContainer}
      onClick={handleContainerClick}
      onWheel={handleWheel}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchCancel}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          setIsHudVisible((v) => !v);
        }
      }}
      aria-label="Stage Sheet Music Reader"
      data-testid="stage-reader-container"
    >
      {/* 1. Stage Canvas & Card Area */}
      <div
        className={`${styles.stageCanvasArea} ${!isContinuous ? styles.stageCanvasAreaPaged : ''}`}
      >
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
                ◄ Previous
              </button>
              <button
                type="button"
                className={styles.continueButton}
                onClick={goToNext}
                disabled={!currentSetlist || itemIndex >= currentSetlist.items.length - 1}
                data-testid="intermission-continue"
                aria-label="Continue to next item"
              >
                Continue ►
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
          (errorMsg ? (
            <div className={styles.emptyStateMessage}>{errorMsg}</div>
          ) : isContinuous ? (
            <div
              ref={continuousContainerRef}
              className={styles.continuousScrollContainer}
              data-testid="continuous-scroll-container"
            >
              {displayPages.map((pageNum, idx) => (
                <div
                  key={`${currentPdfFile?.id ?? ''}-${pageNum}-${idx}`}
                  className={styles.continuousPageWrapper}
                >
                  <canvas
                    ref={(el) => {
                      continuousCanvasRefs.current[idx] = el;
                    }}
                    width={0}
                    height={0}
                    data-testid="pdf-page-canvas"
                    className={`${styles.continuousCanvas} ${continuousReady[idx] ? styles.continuousCanvasReady : ''}`}
                  />
                </div>
              ))}
            </div>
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
                    key={`p1-${currentPdfFile?.id ?? ''}-${page1Num ?? ''}-${viewportSize.width}x${viewportSize.height}`}
                    data-testid="pdf-page-canvas"
                    className={`${styles.pageCanvas} ${canvas1Ready ? styles.pageCanvasReady : ''}`}
                  />
                  {isLandscapeSpread && page2Num !== undefined && (
                    <canvas
                      ref={canvas2Ref}
                      key={`p2-${currentPdfFile?.id ?? ''}-${page2Num}-${viewportSize.width}x${viewportSize.height}`}
                      data-testid="pdf-page-canvas"
                      className={`${styles.pageCanvas} ${canvas2Ready ? styles.pageCanvasReady : ''}`}
                    />
                  )}
                </div>
              ) : (
                <div className={styles.singlePageContainer}>
                  <canvas
                    ref={canvas1Ref}
                    key={`p1-${currentPdfFile?.id ?? ''}-${page1Num ?? ''}-${viewportSize.width}x${viewportSize.height}`}
                    data-testid="pdf-page-canvas"
                    className={`${styles.pageCanvas} ${canvas1Ready ? styles.pageCanvasReady : ''}`}
                  />
                </div>
              )}
            </div>
          ))}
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
      {!isLandscape &&
        resolvedPages.length >= 2 &&
        settings.multiPageScrollMode !== 'continuous' &&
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
              >
                ← Back
              </button>

              {isAudible && (
                <button
                  type="button"
                  className={styles.audibleReturnPill}
                  onClick={returnToSetlist}
                  data-testid="return-to-setlist"
                >
                  ↩ Library Jump · Return to Setlist
                </button>
              )}
            </div>

            {/* Tune Title & Switch Edition */}
            <div className={styles.titleContainer}>
              {editions.length > 1 ? (
                <button
                  type="button"
                  className={styles.titleEditionButton}
                  onClick={() => setIsEditionPickerOpen((v) => !v)}
                  data-testid="edition-picker-button"
                >
                  <span className={styles.titleEditionText}>{topBarTitle}</span>
                  <span className={styles.dropdownArrow}>▾</span>
                </button>
              ) : (
                <div className={styles.titleDisplay}>{topBarTitle}</div>
              )}
            </div>

            {/* Top Right: Search, Transposition / Editions, Key & Fix Page */}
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

              {currentChart && (
                <button
                  type="button"
                  className={`${styles.hudButton} ${styles.transpositionBtn}`}
                  onClick={() => setIsEditionPickerOpen((v) => !v)}
                  data-testid="transposition-edition-btn"
                  aria-label={`Transposition: ${effectiveTransposition}. Open transposition and chart editions`}
                  title="Transposition & Editions"
                >
                  <span className={styles.transpositionText}>{effectiveTransposition}</span>
                  {sameSongCharts.length > 1 && availableTranspositions.length > 1 ? (
                    <span className={styles.transpositionSubtleIndicator}>
                      {' '}
                      · {sameSongCharts.length} ▾
                    </span>
                  ) : sameSongCharts.length > 1 ? (
                    <span className={styles.transpositionSubtleIndicator}>
                      {' '}
                      · {sameSongCharts.length}
                    </span>
                  ) : availableTranspositions.length > 1 ? (
                    <span className={styles.transpositionSubtleIndicator}> ▾</span>
                  ) : null}
                </button>
              )}

              {!isSectionLanding &&
                (canTranspose ? (
                  <button
                    type="button"
                    className={styles.hudButton}
                    onClick={() => setIsKeyPickerOpen((v) => !v)}
                    data-testid="key-picker-button"
                  >
                    {activeKey?.display ? `Key: ${activeKey.display}` : 'Key'}
                  </button>
                ) : activeKey?.display ? (
                  <span className={styles.hudKeyBadge} data-testid="key-badge">
                    Key: {activeKey.display}
                  </span>
                ) : null)}

              {currentChart && currentPdfFile && currentPdfFile.kind === 'fakebook' && (
                <button
                  type="button"
                  className={styles.hudButton}
                  onClick={openFixPage}
                  data-testid="fix-page-button"
                >
                  Fix Page
                </button>
              )}

              {canFullscreen && (
                <button
                  type="button"
                  className={styles.hudButton}
                  onClick={handleToggleFullscreen}
                  data-testid="fullscreen-btn"
                  title={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                  aria-label={isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}
                >
                  {isFullscreen ? '⛶ Exit' : '⛶ Fullscreen'}
                </button>
              )}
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
              ◄ Prev Tune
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
              Next Tune ►
            </button>
          </div>
        </div>
      )}

      {/* 5. Transposition & Editions Popover */}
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
                <h3 className={styles.popoverTitle}>Transposition & Editions</h3>
                <div className={styles.popoverSubtitle}>
                  {currentSong?.title || currentChart?.label || 'Tune Options'}
                </div>
              </div>
              <button
                type="button"
                className={styles.popoverCloseBtn}
                onClick={() => setIsEditionPickerOpen(false)}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <div className={styles.popoverScrollContent}>
              {/* Section 1: Transpositions */}
              {availableTranspositions.length > 0 && (
                <section className={styles.popoverSection} data-testid="transposition-section">
                  <div className={styles.popoverSectionHeader}>Transposition</div>
                  <div className={styles.transpositionGrid}>
                    {availableTranspositions.map((t) => {
                      const isCurrent = effectiveTransposition === t;
                      return (
                        <button
                          key={t}
                          type="button"
                          className={`${styles.transpositionPill} ${isCurrent ? styles.transpositionPillActive : ''}`}
                          onClick={() => {
                            setTransientTransposition(t);
                          }}
                          data-testid={`transposition-btn-${t}`}
                          aria-pressed={isCurrent}
                        >
                          {t}
                        </button>
                      );
                    })}
                  </div>

                  {transientTransposition &&
                    transientTransposition !== settings.activeInstrument && (
                      <button
                        type="button"
                        className={styles.setDefaultTranspositionBtn}
                        onClick={async () => {
                          const newInst = transientTransposition;
                          await updateSettings({ activeInstrument: newInst });
                          setTransientTransposition(null);
                          showToast(`Default instrument set to ${newInst}`);
                        }}
                        data-testid="set-default-transposition-btn"
                      >
                        Use {transientTransposition} as default for all songs
                      </button>
                    )}
                </section>
              )}

              {/* Section 2: Other Charts / Editions for This Song */}
              {sameSongCharts.length > 1 && (
                <section className={styles.popoverSection} data-testid="editions-section">
                  <div className={styles.popoverSectionHeader}>
                    {availableTranspositions.length > 0
                      ? 'Other Charts / Editions for This Song'
                      : 'Charts & Editions'}
                  </div>
                  <div className={styles.editionList}>
                    {sameSongCharts.map((ed) => {
                      const book = books.find((b) => b.id === ed.bookId);
                      const isActive = ed.id === currentChart?.id;
                      const edTranspositions = getChartTranspositions(ed, pdfFiles);

                      return (
                        <button
                          key={ed.id}
                          type="button"
                          className={`${styles.editionItem} ${isActive ? styles.editionItemActive : ''}`}
                          onClick={() => {
                            if (currentSetlist && !isAudible && currentItem?.kind === 'chart') {
                              const updatedItems = [...currentSetlist.items];
                              updatedItems[itemIndex] = {
                                ...currentItem,
                                chartId: ed.id,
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
                            }

                            if (isAudible) {
                              readerState.value = {
                                ...readerState.value,
                                audibleChartId: ed.id,
                              };
                            } else {
                              readerState.value = {
                                ...readerState.value,
                                chartId: ed.id,
                              };
                            }
                            setChartPageIndex(0);
                            setTransientTransposition(null);
                            setIsEditionPickerOpen(false);
                            showToast(`Switched to ${ed.label || book?.title || 'Edition'}`);
                          }}
                        >
                          <div className={styles.editionItemTitle}>
                            <span>{ed.label || book?.title || 'Edition'}</span>
                            {isActive && <span className={styles.placeholderBadge}>Active</span>}
                          </div>
                          <div className={styles.editionItemMeta}>
                            {book?.title && ed.label ? `${book.title} · ` : ''}
                            {ed.key ? `Key: ${ed.key.display} · ` : ''}
                            {edTranspositions.length > 0
                              ? `Transpositions: ${edTranspositions.join(', ')} · `
                              : ed.writtenFor
                                ? `[${ed.writtenFor}] `
                                : ''}
                            {ed.pageCount} {ed.pageCount === 1 ? 'page' : 'pages'}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 6. 12-Key Transpose Grid Popover */}
      {isKeyPickerOpen && (
        <div
          className={styles.popoverBackdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsKeyPickerOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setIsKeyPickerOpen(false);
          }}
        >
          <div className={styles.popover} data-testid="key-picker-grid" data-interactive="true">
            <div className={styles.popoverHeader}>
              <div>
                <h3 className={styles.popoverTitle}>Transpose Key</h3>
                <div className={styles.popoverSubtitle}>
                  Active Instrument: {settings.activeInstrument}
                </div>
              </div>
              <button
                type="button"
                className={styles.popoverCloseBtn}
                onClick={() => setIsKeyPickerOpen(false)}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <div className={styles.keyGrid}>
              {PITCH_CLASS_LABELS.map((item) => {
                const isSelected = activeKey?.pitchClass === item.pitchClass;
                return (
                  <button
                    key={item.pitchClass}
                    type="button"
                    className={`${styles.keyGridButton} ${isSelected ? styles.keyGridButtonActive : ''}`}
                    onClick={() => {
                      const newTargetKey: MusicalKey = {
                        pitchClass: item.pitchClass,
                        display: item.label,
                        quality: activeKey?.quality ?? 'maj',
                      };
                      setTransientKey(newTargetKey);

                      if (currentSetlist) {
                        if (currentItem?.kind === 'chart') {
                          const updatedItems = [...currentSetlist.items];
                          updatedItems[itemIndex] = {
                            ...currentItem,
                            targetKey: newTargetKey,
                          };
                          void putSetlist({
                            ...currentSetlist,
                            items: updatedItems,
                            updatedAt: Date.now(),
                          });
                        } else if (currentItem?.kind === 'placeholder') {
                          const updatedItems = [...currentSetlist.items];
                          updatedItems[itemIndex] = {
                            ...currentItem,
                            key: newTargetKey,
                          };
                          void putSetlist({
                            ...currentSetlist,
                            items: updatedItems,
                            updatedAt: Date.now(),
                          });
                        }
                      }

                      showToast(`Transposed to ${newTargetKey.display}`);
                      setIsKeyPickerOpen(false);
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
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
                ✕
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
                            Show {libraryMatches.length} more in Full Library ▼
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
    </main>
  );
}
