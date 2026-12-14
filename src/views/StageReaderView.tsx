import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  resolveBookPageToPdfPage,
  resolveChartPdfPages,
  upsertPageAnchor,
} from '../engine/pageResolver';
import { PITCH_CLASS_LABELS } from '../engine/transposition';
import { useWakeLock } from '../hooks/useWakeLock';
import type { Chart, MusicalKey, PdfFile, Song } from '../model/types';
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
} from '../state/appState';
import { blobStore } from '../storage/blobStore';
import { putChart, putPdfFile, putSetlist } from '../storage/db';
import styles from './StageReaderView.module.css';

interface ToastMessage {
  title: string;
  subtitle?: string;
}

const contentBoundsCache = new Map<string, ContentBounds | null>();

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
  const [chartPageIndex, setChartPageIndex] = useState(0);
  const [transientKey, setTransientKey] = useState<MusicalKey | null>(null);
  const [calibrationDelta, setCalibrationDelta] = useState(0);
  const [rotateCueDismissed, setRotateCueDismissed] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [canvas1Ready, setCanvas1Ready] = useState(false);
  const [canvas2Ready, setCanvas2Ready] = useState(false);

  // Viewport orientation & container sizing
  const containerRef = useRef<HTMLDivElement | null>(null);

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

  // Resolve PDF for chart via chart.pdfId or chart.bookId + activeInstrument
  const resolvePdfForChart = useCallback(
    (chart: Chart): PdfFile | undefined => {
      if (chart.pdfId) {
        const match = pdfFiles.find((p) => p.id === chart.pdfId);
        if (match) return match;
      }
      if (chart.bookId) {
        const matching = pdfFiles.filter((p) => p.bookId === chart.bookId);
        if (matching.length > 0) {
          const activeInst = settings.activeInstrument;
          const instMatch = matching.find((p) => p.writtenFor === activeInst);
          if (instMatch) return instMatch;
          const cMatch = matching.find((p) => p.writtenFor === 'C');
          if (cMatch) return cMatch;
          return matching[0];
        }
      }
      return undefined;
    },
    [pdfFiles, settings.activeInstrument],
  );

  const currentPdfFile = useMemo(() => {
    if (!currentChart) return null;
    return resolvePdfForChart(currentChart);
  }, [currentChart, resolvePdfForChart]);

  // Available editions for switch edition popover
  const editions = useMemo(() => {
    if (!currentSong) return [];
    return charts.filter((c) => c.songId === currentSong.id);
  }, [currentSong, charts]);

  const currentBook = useMemo(() => {
    if (!currentChart?.bookId) return undefined;
    return books.find((b) => b.id === currentChart.bookId);
  }, [currentChart, books]);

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
      activeInstrument: settings.activeInstrument,
    });
  }, [currentChart, currentPdfFile, activeKey, settings.activeInstrument]);

  const isContinuous =
    settings.multiPageScrollMode === 'continuous' &&
    resolvedPages.length >= 2 &&
    !isSectionLanding &&
    currentItem?.kind !== 'placeholder';

  const isLandscapeSpread = isLandscape && resolvedPages.length >= 2;
  const page1Num =
    resolvedPages.length > 0
      ? resolvedPages[Math.min(chartPageIndex, resolvedPages.length - 1)]
      : undefined;
  const page2Num = isLandscapeSpread ? resolvedPages[chartPageIndex + 1] : undefined;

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
    setChartPageIndex(0);
    setTransientKey(null);
    setCalibrationDelta(0);
    setRotateCueDismissed(false);
    if (continuousContainerRef.current) {
      continuousContainerRef.current.scrollTop = 0;
    }
  }, [effectiveChartId]);

  useEffect(() => {
    setContinuousReady(new Array(resolvedPages.length).fill(false));
  }, [resolvedPages.length, effectiveChartId]);

  // Navigation handlers
  const goToNext = useCallback(() => {
    setIsHudVisible(false);
    setIsDrawerOpen(false);
    setIsKeyPickerOpen(false);
    setIsFixPageOpen(false);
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

    // End of chart reached -> step to next item in setlist
    if (isAudible || !currentSetlist) {
      return;
    }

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
      readerState.value = {
        ...readerState.value,
        itemIndex: nextIdx,
        chartId: nextItem.kind === 'chart' ? nextItem.chartId : null,
      };
    } else {
      showToast('End of Setlist');
    }
  }, [
    isContinuous,
    resolvedPages.length,
    isLandscape,
    isLandscapeSpread,
    settings.landscapeSpreadStep,
    chartPageIndex,
    isAudible,
    currentSetlist,
    itemIndex,
    charts,
    songs,
    showToast,
  ]);

  const goToPrev = useCallback(() => {
    setIsHudVisible(false);
    setIsDrawerOpen(false);
    setIsKeyPickerOpen(false);
    setIsFixPageOpen(false);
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

    // Beginning of chart reached -> step to prev item in setlist
    if (isAudible || !currentSetlist) {
      return;
    }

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
      readerState.value = {
        ...readerState.value,
        itemIndex: prevIdx,
        chartId: prevItem.kind === 'chart' ? prevItem.chartId : null,
      };
    } else {
      showToast('Start of Setlist');
    }
  }, [
    isContinuous,
    resolvedPages.length,
    isLandscape,
    isLandscapeSpread,
    settings.landscapeSpreadStep,
    chartPageIndex,
    isAudible,
    currentSetlist,
    itemIndex,
    charts,
    songs,
    showToast,
  ]);

  const goToNextTune = useCallback(() => {
    if (isAudible || !currentSetlist) return;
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
      readerState.value = {
        ...readerState.value,
        itemIndex: nextIdx,
        chartId: nextItem.kind === 'chart' ? nextItem.chartId : null,
      };
    } else {
      showToast('End of Setlist');
    }
  }, [isAudible, currentSetlist, itemIndex, charts, songs, showToast]);

  const goToPrevTune = useCallback(() => {
    if (isAudible || !currentSetlist) return;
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
      readerState.value = {
        ...readerState.value,
        itemIndex: prevIdx,
        chartId: prevItem.kind === 'chart' ? prevItem.chartId : null,
      };
    } else {
      showToast('Start of Setlist');
    }
  }, [isAudible, currentSetlist, itemIndex, charts, songs, showToast]);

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
        goToPrev();
      } else if (isNext) {
        e.preventDefault();
        goToNext();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (isDrawerOpen) setIsDrawerOpen(false);
        else if (isEditionPickerOpen) setIsEditionPickerOpen(false);
        else if (isKeyPickerOpen) setIsKeyPickerOpen(false);
        else if (isFixPageOpen) setIsFixPageOpen(false);
        else setIsHudVisible((v) => !v);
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

  // Touch Swipe & Tap gesture handlers
  const handleTouchStart = (e: TouchEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, [data-interactive="true"]')) {
      touchStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
  };

  const handleTouchEnd = (e: TouchEvent) => {
    if (!touchStartRef.current) return;
    const start = touchStartRef.current;
    touchStartRef.current = null;

    const touch = e.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    const dt = Date.now() - start.time;

    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) && dt < 800) {
      didSwipeRef.current = true;
      if (dx > 0) {
        goToPrev();
      } else {
        goToNext();
      }
    }
  };

  const handleContainerClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, textarea, [data-interactive="true"]')) {
      return;
    }

    if (didSwipeRef.current) {
      didSwipeRef.current = false;
      return;
    }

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
  };

  // 4. PDF Rendering Effect
  useEffect(() => {
    abortControllerRef.current?.abort();
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const signal = abortController.signal;

    const c1 = canvas1Ref.current;
    const c2 = canvas2Ref.current;

    if (
      !currentChart ||
      !currentPdfFile ||
      resolvedPages.length === 0 ||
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
      setContinuousReady(new Array(resolvedPages.length).fill(false));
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
          resolvedPages.forEach((pNum, idx) => {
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
              clearCanvas(canvas);
            }
          });

          const handle = await sharedDocCache.getOrOpenBlob(
            currentPdfFile.id,
            () => blobStore.getBlob(currentPdfFile.id),
            () => blobStore.get(currentPdfFile.id),
          );
          if (!isEffectActive || signal.aborted) return;

          for (let i = 0; i < resolvedPages.length; i++) {
            if (signal.aborted) break;
            const pNum = resolvedPages[i];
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

        // Check for instant cache hits before doing async doc open
        let page1Blitted = false;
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
            page1Blitted = true;
          } else {
            clearCanvas(canvas1Ref.current);
            setCanvas1Ready(false);
          }
        }

        let page2Blitted = false;
        if (isLandscapeSpread && page2Num !== undefined && canvas2Ref.current) {
          const cacheKey2 = PageCache.createKey(currentPdfFile.id, page2Num, bucket);
          const cached2 = sharedPageCache.get(cacheKey2);
          if (cached2 && cached2.width > 0 && cached2.height > 0) {
            const bounds2 = getOrDetectContentBounds(
              currentPdfFile.id,
              page2Num,
              cached2,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(cached2, canvas2Ref.current, bounds2);
            applyCanvasSizing(canvas2Ref.current);
            setCanvas2Ready(true);
            page2Blitted = true;
          } else {
            clearCanvas(canvas2Ref.current);
            setCanvas2Ready(false);
          }
        } else {
          if (canvas2Ref.current) {
            clearCanvas(canvas2Ref.current);
          }
          setCanvas2Ready(false);
        }

        // Open or reuse PDF Document Handle via sharedDocCache
        const handle = await sharedDocCache.getOrOpenBlob(
          currentPdfFile.id,
          () => blobStore.getBlob(currentPdfFile.id),
          () => blobStore.get(currentPdfFile.id),
        );
        if (!isEffectActive || signal.aborted) return;

        // Helper to render one page to a target canvas
        const renderToCanvas = async (
          pageNum: number,
          canvas: HTMLCanvasElement,
          setReady: (ready: boolean) => void,
        ) => {
          if (signal.aborted) return;
          const cacheKey = PageCache.createKey(currentPdfFile.id, pageNum, bucket);

          const cached = sharedPageCache.get(cacheKey);
          if (cached && cached.width > 0 && cached.height > 0) {
            if (signal.aborted) return;
            const bounds = getOrDetectContentBounds(
              currentPdfFile.id,
              pageNum,
              cached,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(cached, canvas, bounds);
            applyCanvasSizing(canvas);
            setReady(true);
            return;
          }

          const dims = await handle.getPageDimensions(pageNum);
          if (signal.aborted) return;

          const scale = Math.min(targetPageW / dims.width, targetPageH / dims.height);
          const offscreen = document.createElement('canvas');
          await handle.renderPage(pageNum, offscreen, { scale, signal, maxDpr: 2 });
          if (signal.aborted) return;

          sharedPageCache.set(cacheKey, offscreen);

          if (!signal.aborted) {
            const bounds = getOrDetectContentBounds(
              currentPdfFile.id,
              pageNum,
              offscreen,
              settings.autoCropMargins,
            );
            blitCroppedCanvas(offscreen, canvas, bounds);
            applyCanvasSizing(canvas);
            setReady(true);
          }
        };

        // Render Page 1 if not already blitted from cache
        if (!page1Blitted && page1Num !== undefined && canvas1Ref.current) {
          await renderToCanvas(page1Num, canvas1Ref.current, setCanvas1Ready);
        }

        // Render Page 2 (if landscape spread)
        if (!page2Blitted && isLandscapeSpread && canvas2Ref.current && page2Num !== undefined) {
          await renderToCanvas(page2Num, canvas2Ref.current, setCanvas2Ready);
        }

        // Background pre-render next page(s)
        const preRenderBackground = async () => {
          if (signal.aborted) return;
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
      if (c1) {
        clearCanvas(c1);
      }
      if (c2) {
        clearCanvas(c2);
      }
    };
  }, [
    currentChart,
    currentPdfFile,
    resolvedPages,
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
    settings.activeInstrument,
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

  // Quick search results for mid-gig audible
  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const results: Array<{ chart: Chart; song?: Song; bookTitle?: string }> = [];

    for (const chart of charts) {
      const song = songs.find((s) => s.id === chart.songId);
      const book = books.find((b) => b.id === chart.bookId);

      const titleMatch =
        song?.title.toLowerCase().includes(q) || song?.normalizedTitle.toLowerCase().includes(q);
      const composerMatch = song?.composer?.toLowerCase().includes(q);
      const labelMatch = chart.label?.toLowerCase().includes(q);
      const tagMatch = chart.tags?.some((t) => t.toLowerCase().includes(q));
      const bookMatch = book?.title.toLowerCase().includes(q);

      if (titleMatch || composerMatch || labelMatch || tagMatch || bookMatch) {
        results.push({ chart, song, bookTitle: book?.title });
        if (results.length >= 25) break;
      }
    }
    return results;
  }, [searchQuery, charts, songs, books]);

  // Fix Page calibration actions
  const handleFixJustThisChart = async () => {
    if (!currentChart) return;
    const currentStart = currentChart.pdfStartPage ?? currentChart.bookPage ?? 1;
    const newStart = Math.max(1, currentStart + calibrationDelta);
    await putChart({
      ...currentChart,
      pdfStartPage: newStart,
      updatedAt: Date.now(),
    });
    showToast(`Chart calibrated to PDF page ${newStart}`);
    setIsFixPageOpen(false);
    setCalibrationDelta(0);
  };

  const handleFixAllFollowing = async () => {
    if (!currentChart || !currentPdfFile) return;
    const bookPage = currentChart.bookPage ?? 1;
    const currentPdfPage = resolveBookPageToPdfPage(bookPage, currentPdfFile.pageAnchors ?? []);
    const newPdfPage = Math.max(1, currentPdfPage + calibrationDelta);
    const updatedAnchors = upsertPageAnchor(currentPdfFile.pageAnchors ?? [], bookPage, newPdfPage);
    await putPdfFile({
      ...currentPdfFile,
      pageAnchors: updatedAnchors,
    });
    showToast(`Book anchor calibrated to PDF page ${newPdfPage}`);
    setIsFixPageOpen(false);
    setCalibrationDelta(0);
  };

  // Tune title for top bar HUD
  const topBarTitle = useMemo(() => {
    if (isAudible) {
      return currentSong?.title ?? currentChart?.label ?? 'Audible Tune';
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
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          setIsHudVisible((v) => !v);
        }
      }}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      aria-label="Stage Sheet Music Reader"
      data-testid="stage-reader-container"
    >
      {/* 1. Stage Canvas & Card Area */}
      <div className={styles.stageCanvasArea}>
        {isSectionLanding && (
          <div className={styles.intermissionCard} data-testid="intermission-card">
            <div className={styles.intermissionBadge}>Intermission / Set Section</div>
            <h1 className={styles.intermissionTitle}>{currentItem.title}</h1>
            <button
              type="button"
              className={styles.continueButton}
              onClick={goToNextTune}
              data-testid="intermission-continue"
            >
              Continue ►
            </button>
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
              {resolvedPages.map((pageNum, idx) => (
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
          ) : isLandscape ? (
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
          ))}
      </div>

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
                  ↩ Return to Setlist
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

            {/* Top Right: Key & Fix Page */}
            <div className={styles.hudRightGroup}>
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
                  onClick={() => setIsFixPageOpen((v) => !v)}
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
              disabled={!currentSetlist || itemIndex <= 0}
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
              disabled={!currentSetlist || itemIndex >= currentSetlist.items.length - 1}
            >
              Next Tune ►
            </button>
          </div>
        </div>
      )}

      {/* 5. Switch Edition Popover */}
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
                <h3 className={styles.popoverTitle}>Switch Edition</h3>
                <div className={styles.popoverSubtitle}>
                  Multiple arrangements for {currentSong?.title}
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

            <div className={styles.editionList}>
              {editions.map((ed) => {
                const book = books.find((b) => b.id === ed.bookId);
                const isActive = ed.id === currentChart?.id;
                return (
                  <button
                    key={ed.id}
                    type="button"
                    className={`${styles.editionItem} ${isActive ? styles.editionItemActive : ''}`}
                    onClick={() => {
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
                      setIsEditionPickerOpen(false);
                      showToast(`Switched to ${ed.label || book?.title || 'Edition'}`);
                    }}
                  >
                    <div className={styles.editionItemTitle}>
                      <span>{ed.label || book?.title || 'Edition'}</span>
                      {isActive && <span className={styles.placeholderBadge}>Active</span>}
                    </div>
                    <div className={styles.editionItemMeta}>
                      {ed.writtenFor ? `[${ed.writtenFor}] ` : ''}
                      {ed.key ? `Key: ${ed.key.display} · ` : ''}
                      {ed.pageCount} {ed.pageCount === 1 ? 'page' : 'pages'}
                    </div>
                  </button>
                );
              })}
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

      {/* 7. Fix Page Popover */}
      {isFixPageOpen && (
        <div
          className={styles.popoverBackdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsFixPageOpen(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setIsFixPageOpen(false);
          }}
        >
          <div className={styles.popover} data-testid="fix-page-popover" data-interactive="true">
            <div className={styles.popoverHeader}>
              <div>
                <h3 className={styles.popoverTitle}>Fix Page Alignment</h3>
                <div className={styles.popoverSubtitle}>
                  Calibrate scan offset for drift correction
                </div>
              </div>
              <button
                type="button"
                className={styles.popoverCloseBtn}
                onClick={() => setIsFixPageOpen(false)}
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <div className={styles.fixPageContainer}>
              <div className={styles.stepperRow}>
                <button
                  type="button"
                  className={styles.stepperButton}
                  onClick={() => setCalibrationDelta((d) => d - 1)}
                >
                  -1
                </button>
                <div className={styles.stepperReadout}>
                  <div className={styles.stepperValue}>
                    Page {Math.max(1, (resolvedPages[chartPageIndex] ?? 1) + calibrationDelta)}
                  </div>
                  <div className={styles.stepperDelta}>
                    {calibrationDelta > 0 ? `+${calibrationDelta}` : calibrationDelta.toString()}
                  </div>
                </div>
                <button
                  type="button"
                  className={styles.stepperButton}
                  onClick={() => setCalibrationDelta((d) => d + 1)}
                >
                  +1
                </button>
              </div>

              <div className={styles.fixActionButtons}>
                <button
                  type="button"
                  className={styles.fixActionButton}
                  onClick={handleFixJustThisChart}
                >
                  Just this chart
                </button>
                <button
                  type="button"
                  className={styles.fixActionButton}
                  onClick={handleFixAllFollowing}
                >
                  This & all following in book
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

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
              <h2 className={styles.drawerTitle}>{currentSetlist?.name ?? 'Gig Setlist'}</h2>
              <button
                type="button"
                className={styles.popoverCloseBtn}
                onClick={() => setIsDrawerOpen(false)}
                aria-label="Close setlist drawer"
              >
                ✕
              </button>
            </div>

            {/* Quick search input across all charts for audibles */}
            <div className={styles.drawerSearchContainer}>
              <input
                type="search"
                className={styles.drawerSearchInput}
                placeholder="Quick search library for audible..."
                value={searchQuery}
                onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
              />
            </div>

            <div className={styles.drawerList}>
              {searchQuery.trim().length > 0 ? (
                <>
                  <div className={styles.drawerSectionHeader}>
                    Library Search Results (Audibles)
                  </div>
                  {searchResults.length === 0 ? (
                    <div className={styles.emptyStateMessage}>No matches found</div>
                  ) : (
                    searchResults.map(({ chart, song, bookTitle }) => (
                      <button
                        key={chart.id}
                        type="button"
                        className={styles.drawerItem}
                        onClick={() => {
                          openAudibleInReader(chart.id);
                          setIsDrawerOpen(false);
                          setSearchQuery('');
                        }}
                      >
                        <div className={styles.drawerItemContent}>
                          <div className={styles.drawerItemTitle}>
                            {song?.title ?? chart.label ?? 'Chart'}
                          </div>
                          <div className={styles.drawerItemSubtitle}>
                            {chart.key ? `Key: ${chart.key.display} · ` : ''}
                            {bookTitle ?? chart.label ?? 'Chart'}
                          </div>
                        </div>
                        <span className={styles.placeholderBadge}>Audible</span>
                      </button>
                    ))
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
                  Standalone chart mode. Search library above to call mid-gig audibles.
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </main>
  );
}
