import { batch } from '@preact/signals';
import type { JSX } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { formatChordChartKeyLabels } from '../../components/ChordChartCanvas';
import { IconChevronLeft, IconChevronRight } from '../../components/Icons';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../../engine/bookPageResolver';
import { buildBookPdfsByBookId, sortChartsByPreference } from '../../engine/chartPriority';
import { resolveChartWrittenFor } from '../../engine/chartWrittenFor';
import { resolveChartPdfPages, upsertPageAnchor } from '../../engine/pageResolver';
import {
  buildStageReel,
  findSlideIndexForPosition,
  isSlideInRenderWindow,
} from '../../engine/stageReel';
import { useWakeLock } from '../../hooks/useWakeLock';
import type {
  Chart,
  InstrumentTransposition,
  MusicalKey,
  PdfFile,
  Setlist,
  SetlistItem,
} from '../../model/types';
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
} from '../../state/appState';
import { isStageAnnotationsEnabled } from '../../state/experimentalFeatures';
import { db, putChart, putPdfFile, putSetlist } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import styles from '../StageReaderView.module.css';
import { StageAddToSetlistModal, type StageSetlistChart } from './StageAddToSetlistModal';
import annotationPageStyles from './StageAnnotationPageControls.module.css';
import { StageAnnotationTextEditor } from './StageAnnotationTextEditor';
import { StageDrawer } from './StageDrawer';
import { StageChordKeyPopover, StageEditionsModal } from './StageEditionsModal';
import { StageFixPageDock } from './StageFixPageDock';
import { StageHud, StageResetZoom } from './StageHud';
import { StageLabelDock } from './StageLabelDock';
import { StagePagedViewport } from './StagePagedViewport';
import { type RibbonViewportHandle, StageRibbonViewport } from './StageRibbonViewport';
import {
  resolveAdjacentBookChartIndex,
  resolveAdjacentItemTarget,
  resolvePagedStep,
  resolveRibbonStepTarget,
} from './stageStepModel';
import {
  type ChartVariantOption,
  INSTRUMENT_LONG_LABELS,
  type ToastMessage,
  TRANSPOSITION_LABELS,
  TRANSPOSITION_ORDER,
} from './stageTypes';
import { useStageAnnotationGestures, useStageMarks } from './useStageAnnotations';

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

const getTouchDistance = (t1: Touch, t2: Touch): number =>
  Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

const formatQueueHudPrefix = (queueLabel?: string, fromBook?: boolean): string => {
  const trimmed = queueLabel?.trim() ?? '';
  if (!trimmed || trimmed === 'Library Queue' || trimmed === 'All Charts') {
    return fromBook ? 'Book' : 'Library';
  }
  if (trimmed.includes(' · ')) {
    return 'Search';
  }
  if (trimmed === 'Selected Charts') {
    return 'Selected';
  }
  return trimmed.length > 20 ? `${trimmed.slice(0, 19).trimEnd()}…` : trimmed;
};

const getTouchMidpoint = (t1: Touch, t2: Touch): { x: number; y: number } => ({
  x: (t1.clientX + t2.clientX) / 2,
  y: (t1.clientY + t2.clientY) / 2,
});

type CalibrationRowsPatch = {
  chart?: Chart;
  pdfFile?: PdfFile;
};

class StaleCalibrationTargetError extends Error {
  constructor() {
    super('Viewed chart or scan changed before calibration could be saved');
    this.name = 'StaleCalibrationTargetError';
  }
}

const calibrationChartInputs = (chart: Chart) => ({
  bookId: chart.bookId,
  pdfId: chart.pdfId,
  bookPage: chart.bookPage,
  pdfStartPage: chart.pdfStartPage,
  pdfPages: chart.pdfPages,
  pageCount: chart.pageCount,
  key: chart.key,
  writtenFor: chart.writtenFor,
  chordChart: chart.chordChart,
});

const calibrationPdfInputs = (pdf: PdfFile) => ({
  bookId: pdf.bookId,
  kind: pdf.kind,
  pageCount: pdf.pageCount,
  writtenFor: pdf.writtenFor,
  pageAnchors: pdf.pageAnchors,
  missingBookPages: pdf.missingBookPages,
  twelveKeyLayout: pdf.twelveKeyLayout,
});

function calibrationValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => calibrationValuesEqual(item, b[index]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined);
  const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (key) => Object.hasOwn(bRecord, key) && calibrationValuesEqual(aRecord[key], bRecord[key]),
    )
  );
}

export function StageReaderV2(): JSX.Element {
  useWakeLock(true);

  const reader = readerState.value;
  const setlists = setlistsSignal.value;
  const charts = chartsSignal.value;
  const songs = songsSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const books = booksSignal.value;
  const settings = settingsSignal.value;

  const isHorizontalMode = settings.readerMode === 'horizontal';
  const isVerticalMode = settings.readerMode === 'vertical';
  const isRibbonMode = isHorizontalMode || isVerticalMode;
  const isAudible = Boolean(reader.audibleChartId);
  const isBrowsing = !reader.setlistId && !isAudible;
  const currentSetlist = reader.setlistId
    ? setlists.find((s) => s.id === reader.setlistId)
    : undefined;
  const queueChartIds = reader.queueChartIds;
  const hasQueue = Boolean(!currentSetlist && queueChartIds && queueChartIds.length > 0);
  const isQueueMode = Boolean(hasQueue && !isAudible);

  // Viewport orientation
  const [isLandscape, setIsLandscape] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= window.innerHeight : true,
  );

  useEffect(() => {
    const syncOrientation = () => {
      setIsLandscape(window.innerWidth >= window.innerHeight);
    };
    window.addEventListener('resize', syncOrientation);
    window.addEventListener('orientationchange', syncOrientation);
    return () => {
      window.removeEventListener('resize', syncOrientation);
      window.removeEventListener('orientationchange', syncOrientation);
    };
  }, []);

  // Fullscreen state
  const canFullscreen = typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() =>
    typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const handleToggleFullscreen = useCallback(async () => {
    if (typeof document === 'undefined' || !document.fullscreenEnabled) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Non-fatal browser restriction
    }
  }, []);

  // Overlay & ephemeral stage state
  const stageContainerRef = useRef<HTMLElement | null>(null);
  const [isHudVisible, setIsHudVisible] = useState(false);
  const [addToSetlistChart, setAddToSetlistChart] = useState<StageSetlistChart | null>(null);
  // Keep a synchronous modal lock through opening, dismissal and focus restoration.
  const addToSetlistOpenerRef = useRef<HTMLButtonElement | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isEditionPickerOpen, setIsEditionPickerOpen] = useState(false);
  const [isChordKeyPickerOpen, setIsChordKeyPickerOpen] = useState(false);
  const [isFixPageOpen, setIsFixPageOpen] = useState(false);
  const [isLabelDockOpen, setIsLabelDockOpen] = useState(() => Boolean(reader.openLabelDock));
  const [rotateCueDismissed, setRotateCueDismissed] = useState(false);

  useLayoutEffect(() => {
    if (reader.openLabelDock) {
      setIsLabelDockOpen(true);
    }
  }, [reader.openLabelDock]);
  const [dismissedCalledKey, setDismissedCalledKey] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((title: string, subtitle?: string, duration = 1500) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ title, subtitle });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, duration);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Ephemeral item-scoped stage overrides (itemIndex-tagged so scrolling never leaks across tunes!)
  const [sessionVariant, setSessionVariant] = useState<{
    itemIndex: number;
    chartId: string;
  } | null>(null);
  const [selectedBookPdfOverride, setSelectedBookPdfOverride] = useState<{
    itemIndex: number;
    pdfId: string;
  } | null>(null);
  const [sessionInstrumentOverride, setSessionInstrumentOverride] = useState<{
    itemIndex: number;
    instrument: InstrumentTransposition;
  } | null>(null);
  const [liveConcertKeyOverride, setLiveConcertKeyOverride] = useState<{
    itemIndex: number;
    key: MusicalKey;
  } | null>(null);
  const [fixPageDelta, setFixPageDelta] = useState(0);

  // Paged mode page offset within the active chart
  const [chartPageIndex, setChartPageIndex] = useState(0);
  const pendingStartPageIndexRef = useRef<number | null>(null);
  const preAudiblePageOffsetRef = useRef<number>(0);

  // Zoom & Pan state
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // Build the Stage Reel (single source of truth for Horizontal Ribbon mode)
  const reelSetlistItems = useMemo<readonly SetlistItem[] | undefined>(() => {
    if (isAudible) return undefined;
    if (currentSetlist) return currentSetlist.items;
    if (isQueueMode && queueChartIds) {
      return queueChartIds.map((cid, idx) => ({
        id: `queue-${idx}-${cid}`,
        kind: 'chart' as const,
        chartId: cid,
      }));
    }
    return undefined;
  }, [isAudible, currentSetlist, isQueueMode, queueChartIds]);

  const reelStandaloneChartId = isAudible
    ? reader.audibleChartId
    : reelSetlistItems
      ? null
      : reader.chartId;

  // Determine the item index that Fix Page is currently previewing
  const [fixPageItemIndex, setFixPageItemIndex] = useState<number>(0);

  const reelSlides = useMemo(
    () =>
      buildStageReel({
        setlistItems: reelSetlistItems,
        standaloneChartId: reelStandaloneChartId,
        charts,
        songs,
        pdfFiles,
        activeInstrument: settings.activeInstrument,
        sessionVariant,
        selectedBookPdfOverride,
        sessionInstrumentOverride,
        fixPageOverride:
          isFixPageOpen && fixPageDelta !== 0
            ? { itemIndex: fixPageItemIndex, delta: fixPageDelta }
            : null,
        liveConcertKeyOverride,
      }),
    [
      reelSetlistItems,
      reelStandaloneChartId,
      charts,
      songs,
      pdfFiles,
      settings.activeInstrument,
      sessionVariant,
      selectedBookPdfOverride,
      sessionInstrumentOverride,
      isFixPageOpen,
      fixPageItemIndex,
      fixPageDelta,
      liveConcertKeyOverride,
    ],
  );
  const reelSlidesRef = useRef(reelSlides);
  reelSlidesRef.current = reelSlides;
  const isAudibleRef = useRef(isAudible);
  isAudibleRef.current = isAudible;

  // Track active slide index in Ribbon modes (initialized synchronously for instant first paint)
  const [activeSlideIndex, setActiveSlideIndex] = useState(() => {
    if (!isRibbonMode || reelSlides.length === 0) return 0;
    const targetItemIdx = isAudible ? 0 : reader.itemIndex;
    return findSlideIndexForPosition(reelSlides, targetItemIdx, 0);
  });
  const activeSlideIndexRef = useRef(activeSlideIndex);
  activeSlideIndexRef.current = activeSlideIndex;

  // Clamp activeSlideIndex if reel shrinks
  const clampedActiveSlideIndex =
    reelSlides.length === 0 ? 0 : Math.min(activeSlideIndex, reelSlides.length - 1);
  const activeReelSlide =
    isRibbonMode && reelSlides.length > 0 ? reelSlides[clampedActiveSlideIndex] : undefined;

  // Imperative handle registered by StageRibbonViewport
  const ribbonHandleRef = useRef<RibbonViewportHandle | null>(null);
  const handleRegisterRibbon = useCallback((handle: RibbonViewportHandle | null) => {
    ribbonHandleRef.current = handle;
  }, []);

  // Re-anchor ribbon when opening a new setlist / audible / standalone chart / queue
  const reelSourceKey = `${reader.setlistId ?? ''}|${reader.audibleChartId ?? ''}|${
    reelSetlistItems ? '' : (reader.chartId ?? '')
  }|${
    isQueueMode
      ? (reader.queueId ??
        (queueChartIds
          ? `${queueChartIds.length}:${queueChartIds[0] ?? ''}:${queueChartIds[queueChartIds.length - 1] ?? ''}`
          : ''))
      : ''
  }`;
  const lastReelSourceKeyRef = useRef<string | null>(null);

  // Reset ephemeral per-item overrides whenever the reel source changes (e.g., Audible / Book Mode / new setlist)
  useLayoutEffect(() => {
    void reelSourceKey;
    setSessionVariant(null);
    setSelectedBookPdfOverride(null);
    setSessionInstrumentOverride(null);
    setLiveConcertKeyOverride(null);
  }, [reelSourceKey]);

  useLayoutEffect(() => {
    if (!isRibbonMode) {
      lastReelSourceKeyRef.current = reelSourceKey;
      return;
    }
    if (lastReelSourceKeyRef.current !== reelSourceKey) {
      lastReelSourceKeyRef.current = reelSourceKey;
      const startPage =
        pendingStartPageIndexRef.current !== null ? pendingStartPageIndexRef.current : 0;
      pendingStartPageIndexRef.current = null;
      const targetItemIdx = isAudible ? 0 : reader.itemIndex;
      const targetIdx =
        startPage < 0
          ? Math.max(0, reelSlides.length - 1)
          : findSlideIndexForPosition(reelSlides, targetItemIdx, startPage);
      setActiveSlideIndex(targetIdx);
      activeSlideIndexRef.current = targetIdx;
      ribbonHandleRef.current?.snapToSlide(targetIdx);
    }
  }, [isRibbonMode, reelSourceKey, isAudible, reader.itemIndex, reelSlides]);

  const syncReaderStateToSlide = useCallback((slideIdx: number): void => {
    const slide = reelSlidesRef.current[slideIdx];
    if (!slide || isAudibleRef.current) return;
    const chartId = 'chartId' in slide ? slide.chartId : null;
    if (
      readerState.value.itemIndex === slide.setlistItemIndex &&
      readerState.value.chartId === chartId
    ) {
      return;
    }
    readerState.value = {
      ...readerState.value,
      itemIndex: slide.setlistItemIndex,
      chartId,
    };
  }, []);

  // Strict one-way scroll callback from StageRibbonViewport (ZERO write-back to scrollLeft)
  const handleRibbonActiveSlideChange = useCallback(
    (nextIdx: number) => {
      if (addToSetlistOpenerRef.current) return;
      setActiveSlideIndex(nextIdx);
      activeSlideIndexRef.current = nextIdx;
      syncReaderStateToSlide(nextIdx);
      if (zoomRef.current > 1.05) {
        setZoom(1);
        setPan({ x: 0, y: 0 });
      }
    },
    [syncReaderStateToSlide],
  );

  const scrollToSlideAndSync = useCallback(
    (targetIdx: number, behavior: 'smooth' | 'auto' = 'smooth') => {
      if (reelSlides.length === 0) return;
      const clamped = Math.max(0, Math.min(reelSlides.length - 1, targetIdx));
      setActiveSlideIndex(clamped);
      activeSlideIndexRef.current = clamped;
      syncReaderStateToSlide(clamped);
      if (zoomRef.current > 1.05) {
        resetZoom();
      }
      ribbonHandleRef.current?.scrollToSlide(clamped, behavior);
    },
    [reelSlides, resetZoom, syncReaderStateToSlide],
  );

  // Derive single-source-of-truth itemIndex & active metadata
  const effectiveItemIndex =
    isRibbonMode && activeReelSlide ? activeReelSlide.setlistItemIndex : reader.itemIndex;

  const currentItem: SetlistItem | undefined = useMemo(() => {
    if (isAudible) return undefined;
    if (currentSetlist) return currentSetlist.items[effectiveItemIndex];
    if (isQueueMode && queueChartIds?.[effectiveItemIndex]) {
      const cid = queueChartIds[effectiveItemIndex];
      return { id: `queue-${effectiveItemIndex}-${cid}`, kind: 'chart', chartId: cid };
    }
    return undefined;
  }, [isAudible, currentSetlist, isQueueMode, queueChartIds, effectiveItemIndex]);

  const isSectionLanding = !isAudible && currentItem?.kind === 'section';
  const isPlaceholder = !isAudible && currentItem?.kind === 'placeholder';

  const effectiveChartId = useMemo<string | null>(() => {
    if (
      isRibbonMode &&
      activeReelSlide &&
      (activeReelSlide.kind === 'pdf-pages' ||
        activeReelSlide.kind === 'chord' ||
        activeReelSlide.kind === 'missing-pdf')
    ) {
      return activeReelSlide.chartId;
    }
    if (isAudible) return reader.audibleChartId ?? null;
    if (currentItem?.kind === 'chart') {
      if (sessionVariant && sessionVariant.itemIndex === effectiveItemIndex) {
        return sessionVariant.chartId;
      }
      return currentItem.chartId;
    }
    if (currentItem?.kind === 'section' || currentItem?.kind === 'placeholder') {
      return null;
    }
    return reader.chartId ?? null;
  }, [
    isRibbonMode,
    activeReelSlide,
    isAudible,
    reader.audibleChartId,
    reader.chartId,
    currentItem,
    sessionVariant,
    effectiveItemIndex,
  ]);

  const currentChart = useMemo(
    () => (effectiveChartId ? (charts.find((c) => c.id === effectiveChartId) ?? null) : null),
    [effectiveChartId, charts],
  );

  const currentSong = useMemo(
    () => (currentChart ? (songs.find((s) => s.id === currentChart.songId) ?? null) : null),
    [currentChart, songs],
  );

  const isChordChart = Boolean(currentChart?.chordChart);

  const isChartMissingInBookPdf = useCallback(
    (chart: Chart): boolean => {
      if (!chart.bookId) return false;
      const pdf = resolveActiveBookPdf(chart.bookId, pdfFiles, settings.activeInstrument);
      if (!pdf) return false;
      return isBookPageMissingInPdf(chart.bookPage, pdf);
    },
    [pdfFiles, settings.activeInstrument],
  );

  const activeBookPdfOverrideId =
    selectedBookPdfOverride && selectedBookPdfOverride.itemIndex === effectiveItemIndex
      ? selectedBookPdfOverride.pdfId
      : null;

  const activeInstrumentOverride =
    sessionInstrumentOverride && sessionInstrumentOverride.itemIndex === effectiveItemIndex
      ? sessionInstrumentOverride.instrument
      : currentItem?.kind === 'chart'
        ? currentItem.instrumentOverride
        : undefined;

  const currentPdfFile = useMemo<PdfFile | null>(() => {
    if (!currentChart || isChordChart) return null;
    if (isRibbonMode && activeReelSlide?.kind === 'pdf-pages') {
      return pdfFiles.find((p) => p.id === activeReelSlide.pdfId) ?? null;
    }
    if (currentChart.bookId) {
      const bookPdfs = pdfFiles.filter((p) => p.bookId === currentChart.bookId);
      if (bookPdfs.length > 0) {
        if (activeBookPdfOverrideId) {
          const explicit = bookPdfs.find((p) => p.id === activeBookPdfOverrideId);
          if (explicit) return explicit;
        }
        if (activeInstrumentOverride) {
          const instOverride = bookPdfs.find((p) => p.writtenFor === activeInstrumentOverride);
          if (instOverride) return instOverride;
        }
        const preferred = resolveActiveBookPdf(
          currentChart.bookId,
          pdfFiles,
          settings.activeInstrument,
        );
        if (preferred) return preferred;
      }
    }
    if (currentChart.pdfId) {
      return pdfFiles.find((p) => p.id === currentChart.pdfId) ?? null;
    }
    return null;
  }, [
    currentChart,
    isChordChart,
    isRibbonMode,
    activeReelSlide,
    pdfFiles,
    activeBookPdfOverrideId,
    activeInstrumentOverride,
    settings.activeInstrument,
  ]);

  // Chord Chart live override (declared before activeKey so precedence stays unified)
  const activeLiveConcertKey =
    liveConcertKeyOverride && liveConcertKeyOverride.itemIndex === effectiveItemIndex
      ? liveConcertKeyOverride.key
      : null;

  // Active key & writtenFor
  const activeKey = useMemo<MusicalKey | null>(() => {
    if (isChordChart && activeLiveConcertKey) {
      return activeLiveConcertKey;
    }
    if (!isAudible && currentItem?.kind === 'chart' && currentItem.targetKey) {
      return currentItem.targetKey;
    }
    if (!isAudible && currentItem?.kind === 'placeholder' && currentItem.key) {
      return currentItem.key;
    }
    if (currentChart?.chordChart?.preferredKey) {
      return currentChart.chordChart.preferredKey;
    }
    return currentChart?.key ?? null;
  }, [isChordChart, activeLiveConcertKey, isAudible, currentItem, currentChart]);

  const activeWrittenFor: InstrumentTransposition = useMemo(() => {
    if (isChordChart) {
      return activeInstrumentOverride ?? settings.activeInstrument;
    }
    return (
      resolveChartWrittenFor(currentChart, currentPdfFile) ??
      (currentChart?.bookId ? settings.activeInstrument : 'C')
    );
  }, [
    isChordChart,
    activeInstrumentOverride,
    settings.activeInstrument,
    currentPdfFile?.writtenFor,
    currentChart?.writtenFor,
    currentChart?.bookId,
  ]);

  // Resolved PDF pages (for Paged mode, rotate cue, and Fix Page calibration).
  // Use the physical scan's instrument for 12-key page selection, not the display label.
  const baseResolvedPages = useMemo<number[]>(() => {
    if (!currentChart || isChordChart || !currentPdfFile) return [];
    if (currentChart.bookId && isBookPageMissingInPdf(currentChart.bookPage, currentPdfFile)) {
      return [];
    }
    const pageWrittenFor =
      currentPdfFile.writtenFor ?? currentChart.writtenFor ?? settings.activeInstrument;
    return resolveChartPdfPages(currentChart, currentPdfFile, {
      targetKey: activeKey ?? undefined,
      activeInstrument: pageWrittenFor,
    });
  }, [currentChart, isChordChart, currentPdfFile, activeKey, settings.activeInstrument]);

  const resolvedStartPage = baseResolvedPages[0] ?? 1;
  const fixPageMaxPdfPage = Math.max(1, currentPdfFile?.pageCount || resolvedStartPage);
  const previewStartPage = Math.max(
    1,
    Math.min(fixPageMaxPdfPage, resolvedStartPage + fixPageDelta),
  );

  const resolvedPages = useMemo<number[]>(() => {
    if (!isFixPageOpen || fixPageDelta === 0 || baseResolvedPages.length === 0) {
      return baseResolvedPages;
    }
    const effectiveDelta = previewStartPage - resolvedStartPage;
    return baseResolvedPages.map((p) =>
      Math.max(1, Math.min(fixPageMaxPdfPage, p + effectiveDelta)),
    );
  }, [
    isFixPageOpen,
    fixPageDelta,
    baseResolvedPages,
    previewStartPage,
    resolvedStartPage,
    fixPageMaxPdfPage,
  ]);

  // Chord Chart effective key & instrument
  const effectiveChordConcertKey: MusicalKey = useMemo(() => {
    if (isRibbonMode && activeReelSlide?.kind === 'chord') {
      return activeReelSlide.concertKey;
    }
    if (activeLiveConcertKey) return activeLiveConcertKey;
    if (!isAudible && currentItem?.kind === 'chart' && currentItem.targetKey) {
      return currentItem.targetKey;
    }
    return (
      currentChart?.chordChart?.preferredKey ??
      currentChart?.key ?? { pitchClass: 0, display: 'C', quality: 'maj' }
    );
  }, [
    isRibbonMode,
    activeReelSlide,
    activeLiveConcertKey,
    isAudible,
    currentItem,
    currentChart?.chordChart?.preferredKey,
    currentChart?.key,
  ]);

  const activeChordInstrument: InstrumentTransposition = useMemo(() => {
    if (isRibbonMode && activeReelSlide?.kind === 'chord') {
      return activeReelSlide.instrument;
    }
    return activeInstrumentOverride ?? settings.activeInstrument;
  }, [isRibbonMode, activeReelSlide, activeInstrumentOverride, settings.activeInstrument]);

  const chordKeyHudLabel = useMemo(() => {
    if (!isChordChart) return '';
    const { concertDisplay, writtenDisplay, instrumentLabel } = formatChordChartKeyLabels(
      effectiveChordConcertKey,
      activeChordInstrument,
    );
    if (activeChordInstrument === 'Bb' || activeChordInstrument === 'Eb') {
      return `${writtenDisplay} (${instrumentLabel})`;
    }
    return concertDisplay;
  }, [isChordChart, effectiveChordConcertKey, activeChordInstrument]);

  // Called key mismatch pill
  const calledKeyMismatchLabel = useMemo<string | null>(() => {
    if (isRibbonMode && activeReelSlide?.kind === 'pdf-pages') {
      return activeReelSlide.calledKeyMismatchLabel ?? null;
    }
    if (isChordChart || !currentItem || currentItem.kind !== 'chart') return null;
    const target = currentItem.targetKey;
    const printed = currentChart?.key;
    if (!target) return null;
    if (!printed) return `PLAY IN ${target.display}`;
    if (target.pitchClass !== printed.pitchClass || target.quality !== printed.quality) {
      return `PLAY IN ${target.display} (chart in ${printed.display})`;
    }
    return null;
  }, [isRibbonMode, activeReelSlide, isChordChart, currentItem, currentChart?.key]);

  // Reset per-tune dismissed states when tune changes
  const prevTuneKeyRef = useRef<string>('');
  const currentTuneKey = `${effectiveItemIndex}|${effectiveChartId ?? ''}`;
  useEffect(() => {
    if (prevTuneKeyRef.current !== currentTuneKey) {
      prevTuneKeyRef.current = currentTuneKey;
      setDismissedCalledKey(false);
      setRotateCueDismissed(false);
    }
  }, [currentTuneKey]);

  // Top bar title
  const topBarTitle = useMemo(() => {
    if (isRibbonMode && activeReelSlide) {
      if (activeReelSlide.kind === 'section' || activeReelSlide.kind === 'placeholder') {
        return activeReelSlide.title;
      }
      if (activeReelSlide.kind === 'chord' || activeReelSlide.kind === 'missing-pdf') {
        return activeReelSlide.title;
      }
      if (activeReelSlide.kind === 'pdf-pages' && activeReelSlide.title) {
        return activeReelSlide.title;
      }
    }
    if (isSectionLanding && currentItem?.kind === 'section') return currentItem.title;
    if (isPlaceholder && currentItem?.kind === 'placeholder') return currentItem.title;
    return currentSong?.title ?? currentChart?.label ?? 'Stage Reader';
  }, [
    isRibbonMode,
    activeReelSlide,
    isSectionLanding,
    isPlaceholder,
    currentItem,
    currentSong?.title,
    currentChart?.label,
  ]);

  // Unified Chart Variants (for Editions Modal)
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
          keyDisplay: c.chordChart.preferredKey?.display ?? c.key?.display,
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
        const writtenFor: InstrumentTransposition = resolveChartWrittenFor(c, pdfFile) ?? 'C';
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

  // Book Mode adjacent charts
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

  const switchToBookChart = useCallback(
    (targetChart: Chart, landOnLastPage: boolean) => {
      pendingStartPageIndexRef.current = landOnLastPage ? -1 : 0;
      setChartPageIndex(0);
      setSelectedBookPdfOverride(null);
      setLiveConcertKeyOverride(null);
      setSessionInstrumentOverride(null);
      resetZoom();
      switchChartInReader(targetChart.id);
      const targetSong = songs.find((s) => s.id === targetChart.songId);
      showToast(targetSong?.title ?? targetChart.label ?? 'Chart');
    },
    [resetZoom, songs, showToast],
  );

  // Auto-reset zoom when navigating to another setlist item / chart / audible
  useEffect(() => {
    if (zoomRef.current > 1.05) {
      resetZoom();
    }
  }, [reader.itemIndex, reader.chartId, reader.audibleChartId, resetZoom]);

  // Sync Paged mode start page when landing on last page of previous chart
  useEffect(() => {
    if (isRibbonMode) return;
    if (pendingStartPageIndexRef.current === -1) {
      pendingStartPageIndexRef.current = null;
      const maxIdx = Math.max(0, resolvedPages.length - 1);
      const isSpread = isLandscape && resolvedPages.length >= 2;
      setChartPageIndex(isSpread ? Math.max(0, resolvedPages.length - 2) : maxIdx);
    } else if (pendingStartPageIndexRef.current !== null) {
      const target = pendingStartPageIndexRef.current;
      pendingStartPageIndexRef.current = null;
      setChartPageIndex(Math.max(0, Math.min(Math.max(0, resolvedPages.length - 1), target)));
    }
  }, [isRibbonMode, currentChart?.id, resolvedPages.length, isLandscape]);

  // Next tune preview (for Paged mode section cards)
  const nextTunePreview = useMemo(() => {
    if (!currentSetlist || !isSectionLanding) return null;
    for (let i = effectiveItemIndex + 1; i < currentSetlist.items.length; i++) {
      const it = currentSetlist.items[i];
      if (it.kind === 'chart') {
        const c = charts.find((ch) => ch.id === it.chartId);
        const s = c ? songs.find((sg) => sg.id === c.songId) : undefined;
        return {
          title: s?.title ?? c?.label ?? 'Chart',
          key: it.targetKey?.display ?? c?.chordChart?.preferredKey?.display ?? c?.key?.display,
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
  }, [currentSetlist, isSectionLanding, effectiveItemIndex, charts, songs]);

  // Next chart prefetch hint for Paged mode
  const nextChartPrefetch = useMemo<{ pdfId: string; pages: number[] } | null>(() => {
    if (isRibbonMode || !reelSetlistItems || isAudible) return null;
    for (let i = effectiveItemIndex + 1; i < reelSetlistItems.length; i++) {
      const it = reelSetlistItems[i];
      if (it.kind !== 'chart') continue;
      const c = charts.find((ch) => ch.id === it.chartId);
      if (!c || c.chordChart) return null;
      const pdf = c.bookId
        ? resolveActiveBookPdf(c.bookId, pdfFiles, settings.activeInstrument)
        : c.pdfId
          ? pdfFiles.find((p) => p.id === c.pdfId)
          : undefined;
      if (!pdf) return null;
      const pages = resolveChartPdfPages(c, pdf, {
        targetKey: it.targetKey ?? c.key,
        activeInstrument: pdf.writtenFor ?? c.writtenFor ?? settings.activeInstrument,
      });
      return pages.length > 0 ? { pdfId: pdf.id, pages } : null;
    }
    return null;
  }, [
    isRibbonMode,
    reelSetlistItems,
    isAudible,
    effectiveItemIndex,
    charts,
    pdfFiles,
    settings.activeInstrument,
  ]);

  // Navigation: Next / Prev Page & Tune
  const totalItemsCount =
    currentSetlist && !isAudible
      ? currentSetlist.items.length
      : isQueueMode && queueChartIds
        ? queueChartIds.length
        : 0;

  const canGoPrevTune =
    totalItemsCount > 0
      ? resolveAdjacentItemTarget({
          items: currentSetlist?.items,
          totalItemsCount,
          effectiveItemIndex,
          direction: 'prev',
          isQueueMode,
          queueChartIds,
        }) !== null
      : isBookMode &&
        resolveAdjacentBookChartIndex({
          bookChartCount: bookCharts.length,
          currentBookChartIdx,
          direction: 'prev',
        }) !== null;

  const canGoNextTune =
    totalItemsCount > 0
      ? resolveAdjacentItemTarget({
          items: currentSetlist?.items,
          totalItemsCount,
          effectiveItemIndex,
          direction: 'next',
          isQueueMode,
          queueChartIds,
        }) !== null
      : isBookMode &&
        resolveAdjacentBookChartIndex({
          bookChartCount: bookCharts.length,
          currentBookChartIdx,
          direction: 'next',
        }) !== null;

  const jumpToSetlistItem = useCallback(
    (targetIdx: number, chartId: string | null) => {
      resetZoom();
      if (isAudible) {
        returnToSetlist();
      }
      if (isRibbonMode) {
        const slideIdx = findSlideIndexForPosition(reelSlides, targetIdx, 0);
        scrollToSlideAndSync(slideIdx, 'auto');
      } else {
        pendingStartPageIndexRef.current = 0;
        setChartPageIndex(0);
        readerState.value = {
          ...readerState.value,
          audibleChartId: null,
          itemIndex: targetIdx,
          chartId,
        };
      }
    },
    [isAudible, isRibbonMode, reelSlides, resetZoom, scrollToSlideAndSync],
  );

  const goToNextTune = useCallback(() => {
    if (addToSetlistOpenerRef.current) return;
    if (totalItemsCount > 0) {
      const target = resolveAdjacentItemTarget({
        items: currentSetlist?.items,
        totalItemsCount,
        effectiveItemIndex,
        direction: 'next',
        isQueueMode,
        queueChartIds,
      });
      if (target) {
        jumpToSetlistItem(target.itemIndex, target.chartId);
      }
      return;
    }
    if (isBookMode) {
      const nextBookChartIdx = resolveAdjacentBookChartIndex({
        bookChartCount: bookCharts.length,
        currentBookChartIdx,
        direction: 'next',
      });
      if (nextBookChartIdx !== null) {
        switchToBookChart(bookCharts[nextBookChartIdx], false);
      }
    }
  }, [
    totalItemsCount,
    effectiveItemIndex,
    currentSetlist,
    isQueueMode,
    queueChartIds,
    jumpToSetlistItem,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
  ]);

  const goToPrevTune = useCallback(() => {
    if (addToSetlistOpenerRef.current) return;
    if (totalItemsCount > 0) {
      const target = resolveAdjacentItemTarget({
        items: currentSetlist?.items,
        totalItemsCount,
        effectiveItemIndex,
        direction: 'prev',
        isQueueMode,
        queueChartIds,
      });
      if (target) {
        jumpToSetlistItem(target.itemIndex, target.chartId);
      }
      return;
    }
    if (isBookMode) {
      const prevBookChartIdx = resolveAdjacentBookChartIndex({
        bookChartCount: bookCharts.length,
        currentBookChartIdx,
        direction: 'prev',
      });
      if (prevBookChartIdx !== null) {
        switchToBookChart(bookCharts[prevBookChartIdx], false);
      }
    }
  }, [
    totalItemsCount,
    effectiveItemIndex,
    currentSetlist,
    isQueueMode,
    queueChartIds,
    jumpToSetlistItem,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
  ]);

  const goToNextPage = useCallback(() => {
    if (addToSetlistOpenerRef.current) return;
    if (isVerticalMode) {
      const liveIdx = ribbonHandleRef.current?.getLiveSlideIndex() ?? activeSlideIndexRef.current;
      const nextIdx = resolveRibbonStepTarget({
        liveIdx,
        slides: reelSlides,
        step: 1,
        direction: 'next',
      });
      if (nextIdx !== null && nextIdx !== liveIdx) {
        scrollToSlideAndSync(nextIdx, 'smooth');
        return;
      }
      if (isBookMode) {
        const nextBookChartIdx = resolveAdjacentBookChartIndex({
          bookChartCount: bookCharts.length,
          currentBookChartIdx,
          direction: 'next',
        });
        if (nextBookChartIdx !== null) {
          switchToBookChart(bookCharts[nextBookChartIdx], false);
        }
      }
      return;
    }

    if (isHorizontalMode) {
      const liveIdx = ribbonHandleRef.current?.getLiveSlideIndex() ?? activeSlideIndexRef.current;
      const step = isLandscape ? (settings.landscapeTurnStep ?? 1) : 1;
      const targetIdx = resolveRibbonStepTarget({
        liveIdx,
        slides: reelSlides,
        step,
        direction: 'next',
      });
      if (targetIdx !== null && targetIdx !== liveIdx) {
        scrollToSlideAndSync(targetIdx, 'smooth');
        return;
      }
      if (isBookMode) {
        const nextBookChartIdx = resolveAdjacentBookChartIndex({
          bookChartCount: bookCharts.length,
          currentBookChartIdx,
          direction: 'next',
        });
        if (nextBookChartIdx !== null) {
          switchToBookChart(bookCharts[nextBookChartIdx], false);
        }
      }
      return;
    }

    // Paged mode
    const stepResult = resolvePagedStep({
      direction: 'next',
      isLandscape,
      resolvedPageCount: resolvedPages.length,
      chartPageIndex,
      landscapeSpreadStep: settings.landscapeSpreadStep,
      isCardOrChord: isSectionLanding || isPlaceholder || isChordChart,
    });

    if (stepResult.kind === 'page') {
      setChartPageIndex(stepResult.pageIndex);
      resetZoom();
      return;
    }

    // At end of current chart/card -> advance to next tune
    goToNextTune();
  }, [
    isVerticalMode,
    isHorizontalMode,
    isLandscape,
    settings.landscapeTurnStep,
    settings.landscapeSpreadStep,
    reelSlides,
    scrollToSlideAndSync,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
    resolvedPages.length,
    chartPageIndex,
    isSectionLanding,
    isPlaceholder,
    isChordChart,
    resetZoom,
    goToNextTune,
  ]);

  const goToPrevPage = useCallback(() => {
    if (addToSetlistOpenerRef.current) return;
    if (isVerticalMode) {
      const liveIdx = ribbonHandleRef.current?.getLiveSlideIndex() ?? activeSlideIndexRef.current;
      const prevIdx = resolveRibbonStepTarget({
        liveIdx,
        slides: reelSlides,
        step: 1,
        direction: 'prev',
      });
      if (prevIdx !== null && prevIdx !== liveIdx) {
        scrollToSlideAndSync(prevIdx, 'smooth');
        return;
      }
      if (isBookMode) {
        const prevBookChartIdx = resolveAdjacentBookChartIndex({
          bookChartCount: bookCharts.length,
          currentBookChartIdx,
          direction: 'prev',
        });
        if (prevBookChartIdx !== null) {
          switchToBookChart(bookCharts[prevBookChartIdx], true);
        }
      }
      return;
    }

    if (isHorizontalMode) {
      const liveIdx = ribbonHandleRef.current?.getLiveSlideIndex() ?? activeSlideIndexRef.current;
      const step = isLandscape ? (settings.landscapeTurnStep ?? 1) : 1;
      const targetIdx = resolveRibbonStepTarget({
        liveIdx,
        slides: reelSlides,
        step,
        direction: 'prev',
      });
      if (targetIdx !== null && targetIdx !== liveIdx) {
        scrollToSlideAndSync(targetIdx, 'smooth');
        return;
      }
      if (isBookMode) {
        const prevBookChartIdx = resolveAdjacentBookChartIndex({
          bookChartCount: bookCharts.length,
          currentBookChartIdx,
          direction: 'prev',
        });
        if (prevBookChartIdx !== null) {
          switchToBookChart(bookCharts[prevBookChartIdx], true);
        }
      }
      return;
    }

    // Paged mode
    const stepResult = resolvePagedStep({
      direction: 'prev',
      isLandscape,
      resolvedPageCount: resolvedPages.length,
      chartPageIndex,
      landscapeSpreadStep: settings.landscapeSpreadStep,
      isCardOrChord: isSectionLanding || isPlaceholder || isChordChart,
    });

    if (stepResult.kind === 'page') {
      setChartPageIndex(stepResult.pageIndex);
      resetZoom();
      return;
    }

    // At start of current chart/card -> move to previous tune (last page)
    if (totalItemsCount > 0 && effectiveItemIndex > 0) {
      const target = resolveAdjacentItemTarget({
        items: currentSetlist?.items,
        totalItemsCount,
        effectiveItemIndex,
        direction: 'prev',
        isQueueMode,
        queueChartIds,
      });
      if (target) {
        pendingStartPageIndexRef.current = -1;
        resetZoom();
        readerState.value = {
          ...readerState.value,
          audibleChartId: null,
          itemIndex: target.itemIndex,
          chartId: target.chartId,
        };
      }
      return;
    }

    if (isBookMode) {
      const prevBookChartIdx = resolveAdjacentBookChartIndex({
        bookChartCount: bookCharts.length,
        currentBookChartIdx,
        direction: 'prev',
      });
      if (prevBookChartIdx !== null) {
        switchToBookChart(bookCharts[prevBookChartIdx], true);
      }
    }
  }, [
    isVerticalMode,
    isHorizontalMode,
    isLandscape,
    settings.landscapeTurnStep,
    settings.landscapeSpreadStep,
    reelSlides,
    scrollToSlideAndSync,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    switchToBookChart,
    resolvedPages.length,
    chartPageIndex,
    isSectionLanding,
    isPlaceholder,
    isChordChart,
    resetZoom,
    totalItemsCount,
    effectiveItemIndex,
    currentSetlist,
    isQueueMode,
    queueChartIds,
  ]);

  // Audible open / return
  const handleOpenAudible = useCallback(
    (chartId: string) => {
      if (!isAudible) {
        preAudiblePageOffsetRef.current = activeReelSlide?.pageOffset ?? chartPageIndex;
        readerState.value = {
          ...readerState.value,
          itemIndex: effectiveItemIndex,
        };
      }
      setChartPageIndex(0);
      resetZoom();
      openAudibleInReader(chartId);
    },
    [isAudible, activeReelSlide?.pageOffset, chartPageIndex, effectiveItemIndex, resetZoom],
  );

  const handleReturnToSetlist = useCallback(() => {
    pendingStartPageIndexRef.current = preAudiblePageOffsetRef.current;
    setChartPageIndex(0);
    resetZoom();
    returnToSetlist();
  }, [resetZoom]);

  // Toggle reading mode while preserving current tune & page
  const handleToggleReaderMode = useCallback(() => {
    const nextMode =
      settings.readerMode === 'horizontal'
        ? 'vertical'
        : settings.readerMode === 'vertical'
          ? 'paged'
          : 'horizontal';
    if (nextMode === 'paged' && isRibbonMode && activeReelSlide) {
      const nextItemIdx = activeReelSlide.setlistItemIndex;
      const nextPageOffset = activeReelSlide.pageOffset;
      setChartPageIndex(nextPageOffset);
      if (!isAudible) {
        readerState.value = {
          ...readerState.value,
          itemIndex: nextItemIdx,
          chartId: 'chartId' in activeReelSlide ? activeReelSlide.chartId : null,
        };
      }
    } else if (nextMode !== 'paged' && !isRibbonMode) {
      const targetIdx = findSlideIndexForPosition(reelSlides, effectiveItemIndex, chartPageIndex);
      setActiveSlideIndex(targetIdx);
      activeSlideIndexRef.current = targetIdx;
    }
    void updateSettings({ readerMode: nextMode });
    showToast(
      nextMode === 'horizontal'
        ? 'Horizontal Scroll'
        : nextMode === 'vertical'
          ? 'Vertical Scroll'
          : 'Paged Mode',
    );
  }, [
    settings.readerMode,
    isRibbonMode,
    activeReelSlide,
    isAudible,
    reelSlides,
    effectiveItemIndex,
    chartPageIndex,
    showToast,
  ]);

  // Editions selection
  const handleSelectVariant = useCallback(
    (variant: ChartVariantOption) => {
      if ((currentSetlist || isQueueMode) && !isAudible) {
        setSessionVariant({ itemIndex: effectiveItemIndex, chartId: variant.chart.id });
      } else if (isAudible) {
        readerState.value = { ...readerState.value, audibleChartId: variant.chart.id };
      } else {
        readerState.value = { ...readerState.value, chartId: variant.chart.id };
      }

      if (variant.isFakebookScan && variant.pdfFile) {
        setSelectedBookPdfOverride({ itemIndex: effectiveItemIndex, pdfId: variant.pdfFile.id });
      } else {
        setSelectedBookPdfOverride(null);
      }

      setChartPageIndex(0);
      setIsEditionPickerOpen(false);
      showToast(`Switched to ${variant.title}`);
    },
    [currentSetlist, isQueueMode, isAudible, effectiveItemIndex, showToast],
  );

  // Fix Page calibration handlers
  const handleOpenFixPage = useCallback(() => {
    setFixPageDelta(0);
    setFixPageItemIndex(effectiveItemIndex);
    setChartPageIndex(0);
    setIsHudVisible(false);
    setIsFixPageOpen(true);
  }, [effectiveItemIndex]);

  const handleCancelFixPage = useCallback(() => {
    setFixPageDelta(0);
    setIsFixPageOpen(false);
  }, []);

  const handleNudgeFixPage = useCallback(
    (step: number) => {
      if (!currentPdfFile) return;
      setFixPageDelta((prevDelta) => {
        const currentPreview = Math.max(
          1,
          Math.min(fixPageMaxPdfPage, resolvedStartPage + prevDelta),
        );
        const nextPreview = Math.max(1, Math.min(fixPageMaxPdfPage, currentPreview + step));
        return nextPreview - resolvedStartPage;
      });
    },
    [currentPdfFile, fixPageMaxPdfPage, resolvedStartPage],
  );

  const commitCalibration = useCallback(
    async (
      viewedChart: Chart,
      viewedPdf: PdfFile | null,
      buildPatch: (
        current: { chart: Chart; pdf: PdfFile | null },
        now: number,
      ) => CalibrationRowsPatch,
    ): Promise<CalibrationRowsPatch> => {
      const committed = await withLibrary(db, 'rw', ['charts', 'pdfFiles'], async (tables) => {
        const currentChart = await tables.charts.get(viewedChart.id);
        if (
          !currentChart ||
          !calibrationValuesEqual(
            calibrationChartInputs(viewedChart),
            calibrationChartInputs(currentChart),
          )
        ) {
          throw new StaleCalibrationTargetError();
        }

        let currentPdf: PdfFile | null = null;
        if (viewedPdf) {
          currentPdf = (await tables.pdfFiles.get(viewedPdf.id)) ?? null;
          if (
            !currentPdf ||
            !calibrationValuesEqual(
              calibrationPdfInputs(viewedPdf),
              calibrationPdfInputs(currentPdf),
            )
          ) {
            throw new StaleCalibrationTargetError();
          }
        }

        const patch = buildPatch({ chart: currentChart, pdf: currentPdf }, Date.now());
        if (patch.pdfFile) {
          await putPdfFile(patch.pdfFile);
        }
        if (patch.chart) {
          await putChart(patch.chart);
        }
        return patch;
      });

      batch(() => {
        if (committed.pdfFile) {
          const nextPdf = committed.pdfFile;
          pdfFilesSignal.value = pdfFilesSignal.value.map((p) =>
            p.id === nextPdf.id ? nextPdf : p,
          );
        }
        if (committed.chart) {
          const nextChart = committed.chart;
          chartsSignal.value = chartsSignal.value.map((c) =>
            c.id === nextChart.id ? nextChart : c,
          );
        }
      });

      return committed;
    },
    [],
  );

  const runCalibrationSave = useCallback(
    async (save: () => Promise<CalibrationRowsPatch>): Promise<CalibrationRowsPatch | null> => {
      try {
        return await save();
      } catch (error) {
        if (error instanceof StaleCalibrationTargetError) {
          showToast('Calibration not saved', 'Chart or scan changed — reopen Fix Page');
          return null;
        }
        throw error;
      }
    },
    [showToast],
  );

  const handleFixEntireBook = useCallback(async () => {
    if (!currentChart || !currentPdfFile) return;
    const viewedChart = currentChart;
    const viewedPdf = currentPdfFile;
    const bookPage = viewedChart.bookPage ?? 1;
    const offset = previewStartPage - bookPage;
    const globalAnchor = {
      bookPage: Math.max(1, 1 - offset),
      pdfPage: Math.max(1, 1 + offset),
    };
    const saved = await runCalibrationSave(() =>
      commitCalibration(viewedChart, viewedPdf, ({ chart, pdf }, now) => {
        if (!pdf) {
          throw new StaleCalibrationTargetError();
        }
        const patch: CalibrationRowsPatch = {
          pdfFile: {
            ...pdf,
            pageAnchors: [globalAnchor],
            updatedAt: now,
          },
        };
        if (chart.pdfStartPage !== undefined) {
          const { pdfStartPage: _cleared, ...chartWithoutPin } = chart;
          patch.chart = { ...chartWithoutPin, updatedAt: now };
        }
        return patch;
      }),
    );
    if (!saved) return;

    const formattedOffset = `${offset >= 0 ? '+' : ''}${offset}`;
    showToast(`Entire book offset set to ${formattedOffset}`);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
  }, [
    commitCalibration,
    currentChart,
    currentPdfFile,
    previewStartPage,
    runCalibrationSave,
    showToast,
  ]);

  const handleFixFromHere = useCallback(async () => {
    if (!currentChart || !currentPdfFile) return;
    const viewedChart = currentChart;
    const viewedPdf = currentPdfFile;
    const bookPage = viewedChart.bookPage ?? 1;
    const saved = await runCalibrationSave(() =>
      commitCalibration(viewedChart, viewedPdf, ({ chart, pdf }, now) => {
        if (!pdf) {
          throw new StaleCalibrationTargetError();
        }
        const patch: CalibrationRowsPatch = {
          pdfFile: {
            ...pdf,
            pageAnchors: upsertPageAnchor(pdf.pageAnchors ?? [], bookPage, previewStartPage),
            updatedAt: now,
          },
        };
        if (chart.pdfStartPage !== undefined) {
          const { pdfStartPage: _cleared, ...chartWithoutPin } = chart;
          patch.chart = { ...chartWithoutPin, updatedAt: now };
        }
        return patch;
      }),
    );
    if (!saved) return;

    showToast(`Book p. ${bookPage} & after → PDF p. ${previewStartPage}`);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
  }, [
    commitCalibration,
    currentChart,
    currentPdfFile,
    previewStartPage,
    runCalibrationSave,
    showToast,
  ]);

  const handleFixSongOnly = useCallback(async () => {
    if (!currentChart) return;
    const viewedChart = currentChart;
    const saved = await runCalibrationSave(() =>
      commitCalibration(viewedChart, currentPdfFile, ({ chart }, now) => ({
        chart: {
          ...chart,
          pdfStartPage: previewStartPage,
          updatedAt: now,
        },
      })),
    );
    if (!saved) return;

    showToast(`This song pinned to PDF p. ${previewStartPage}`);
    setIsFixPageOpen(false);
    setFixPageDelta(0);
  }, [
    commitCalibration,
    currentChart,
    currentPdfFile,
    previewStartPage,
    runCalibrationSave,
    showToast,
  ]);

  const handleMarkCurrentPageMissing = useCallback(async () => {
    if (!currentChart || !currentPdfFile || currentChart.bookPage === undefined) return;
    const viewedChart = currentChart;
    const viewedPdf = currentPdfFile;
    const bookPage = viewedChart.bookPage;
    if (bookPage === undefined) return;
    const saved = await runCalibrationSave(() =>
      commitCalibration(viewedChart, viewedPdf, ({ pdf }, now) => {
        if (!pdf) {
          throw new StaleCalibrationTargetError();
        }
        const existing = pdf.missingBookPages ?? [];
        const nextMissing = Array.from(new Set([...existing, bookPage])).sort((a, b) => a - b);
        return {
          pdfFile: {
            ...pdf,
            missingBookPages: nextMissing,
            updatedAt: now,
          },
        };
      }),
    );
    const updatedPdf = saved?.pdfFile;
    if (!updatedPdf) return;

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
        switchToBookChart(targetChart, false);
        showToast(`Marked book p. ${bookPage} missing in ${updatedPdf.filename}`);
      } else {
        showToast(`Marked book p. ${bookPage} missing in ${updatedPdf.filename}`);
        closeReader();
      }
    } else {
      showToast(`Marked book p. ${bookPage} missing in ${updatedPdf.filename}`);
    }
  }, [
    commitCalibration,
    currentChart,
    currentPdfFile,
    isBookMode,
    bookCharts,
    currentBookChartIdx,
    runCalibrationSave,
    switchToBookChart,
    showToast,
  ]);

  // Quick-Label Dock step handler
  const handleLabelStepTune = useCallback(
    (dir: 1 | -1, skipWithKey: boolean) => {
      if (dir === -1 || !skipWithKey) {
        if (dir === 1) goToNextTune();
        else goToPrevTune();
        return;
      }

      if (isQueueMode && queueChartIds && queueChartIds.length > 1) {
        for (let idx = effectiveItemIndex + 1; idx < queueChartIds.length; idx++) {
          const c = charts.find((ch) => ch.id === queueChartIds[idx]);
          if (c && !c.key) {
            setSelectedBookPdfOverride(null);
            jumpToSetlistItem(idx, c.id);
            return;
          }
        }
        showToast('No more unlabeled charts in queue');
        return;
      }

      if (currentSetlist && !isAudible) {
        for (let idx = effectiveItemIndex + 1; idx < currentSetlist.items.length; idx++) {
          const it = currentSetlist.items[idx];
          if (it.kind === 'chart') {
            const c = charts.find((ch) => ch.id === it.chartId);
            if (c && !c.key) {
              setSelectedBookPdfOverride(null);
              jumpToSetlistItem(idx, c.id);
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
      goToNextTune,
      goToPrevTune,
      isQueueMode,
      queueChartIds,
      effectiveItemIndex,
      charts,
      jumpToSetlistItem,
      showToast,
      currentSetlist,
      isAudible,
      isBookMode,
      bookCharts,
      currentBookChartIdx,
      switchToBookChart,
    ],
  );

  const labelProgressText = useMemo(() => {
    if (isQueueMode && queueChartIds) {
      return `${effectiveItemIndex + 1} / ${queueChartIds.length}`;
    }
    if (currentSetlist && !isAudible) {
      return `${effectiveItemIndex + 1} / ${currentSetlist.items.length}`;
    }
    if (isBookMode && bookCharts.length > 0 && currentBookChartIdx >= 0) {
      return `${currentBookChartIdx + 1} / ${bookCharts.length}`;
    }
    return null;
  }, [
    isQueueMode,
    queueChartIds,
    effectiveItemIndex,
    currentSetlist,
    isAudible,
    isBookMode,
    bookCharts.length,
    currentBookChartIdx,
  ]);

  const canLabel = Boolean(currentChart && !currentSetlist && !isAudible);

  const pagedPdf =
    !isSectionLanding &&
    !isPlaceholder &&
    !isChordChart &&
    currentPdfFile &&
    resolvedPages[chartPageIndex] !== undefined;
  const activePdf = isRibbonMode
    ? activeReelSlide?.kind === 'pdf-pages'
      ? activeReelSlide
      : null
    : null;
  const pdfChartId = isRibbonMode ? activePdf?.chartId : pagedPdf ? currentChart?.id : undefined;
  const pageScope = JSON.stringify([
    settings.readerMode,
    effectiveItemIndex,
    pdfChartId,
    isRibbonMode ? activePdf?.pdfId : currentPdfFile?.id,
    isRibbonMode ? activePdf?.pageOffset : chartPageIndex,
    isRibbonMode ? activePdf?.pdfPages[0] : resolvedPages[chartPageIndex],
    isLandscape,
  ]);
  const [failedPdfScope, setFailedPdfScope] = useState<string | null>(null);
  const onActivePdfError = useCallback(
    (failed: boolean) => {
      setFailedPdfScope((previous) =>
        failed ? pageScope : previous === pageScope ? null : previous,
      );
    },
    [pageScope],
  );
  const [annotationsEnabled] = useState(isStageAnnotationsEnabled);
  const annotationChartId =
    annotationsEnabled && failedPdfScope !== pageScope ? (pdfChartId ?? null) : null;
  const startAnnotationPinch = useCallback(() => {
    const initialZoom = zoomRef.current;
    const initialPan = panRef.current;
    let wasZoomed = initialZoom > 1.05;
    return (ratio: number, delta: { x: number; y: number }) => {
      const el = stageContainerRef.current;
      if (!el) return;
      const nextZoom = Math.max(1, Math.min(3, initialZoom * ratio));
      if (nextZoom <= 1.05) {
        wasZoomed = false;
        resetZoom();
      } else {
        if (isRibbonMode && !wasZoomed)
          ribbonHandleRef.current?.snapToSlide(activeSlideIndexRef.current);
        wasZoomed = true;
        setZoom(nextZoom);
        setPan(
          clampPan(
            { x: initialPan.x + delta.x, y: initialPan.y + delta.y },
            nextZoom,
            el.clientWidth,
            el.clientHeight,
          ),
        );
      }
    };
  }, [isRibbonMode, resetZoom]);
  const annotationChartIds = useMemo(() => {
    if (!annotationsEnabled) return [];
    if (!isRibbonMode) return pdfChartId ? [pdfChartId] : [];
    const ids = new Set<string>();
    for (
      let index = Math.max(0, clampedActiveSlideIndex - 1);
      index < reelSlides.length &&
      isSlideInRenderWindow(index, clampedActiveSlideIndex, isLandscape);
      index++
    ) {
      const slide = reelSlides[index];
      if (slide.kind === 'pdf-pages') ids.add(slide.chartId);
    }
    return [...ids].sort();
  }, [
    annotationsEnabled,
    isRibbonMode,
    pdfChartId,
    reelSlides,
    clampedActiveSlideIndex,
    isLandscape,
  ]);
  const rawMarks = useStageMarks(annotationChartIds);
  const {
    marks,
    drawingChartId,
    draft,
    textDraft,
    textPreview,
    previewText,
    selectedTextId,
    editSelectedText,
    clearTextSelection,
    confirmText,
    cancelText,
    tool,
    chooseTool,
    color,
    chooseColor,
    cancelDraft,
    exit: exitAnnotations,
    enter: enterAnnotations,
    canUndo,
    undo,
    ownsContacts: annotationOwnsContacts,
    suppressClick: suppressAnnotationClick,
  } = useStageAnnotationGestures({
    stageRef: stageContainerRef,
    chartId: annotationChartId,
    tuneScope: JSON.stringify([reelSourceKey, effectiveItemIndex, currentItem?.id]),
    pageScope,
    marks: rawMarks,
    blocked:
      isDrawerOpen ||
      isEditionPickerOpen ||
      isFixPageOpen ||
      isLabelDockOpen ||
      Boolean(addToSetlistChart),
    startPinch: startAnnotationPinch,
    onEditError: showToast,
  });
  const isAnnotating = drawingChartId !== null;
  const annotationOverlay = useMemo(
    () => ({ marks, draft, drawingChartId, textPreview, selectedTextId }),
    [marks, draft, drawingChartId, textPreview, selectedTextId],
  );

  // Annotation-mode page controls stay within the active chart so they never
  // masquerade as tune turns. Disabled at the first/last chart page.
  const resolveRibbonAnnotationPageTarget = (
    liveIdx: number,
    direction: 'prev' | 'next',
  ): number | null => {
    if (!isRibbonMode) return null;
    const current = reelSlides[liveIdx];
    if (current?.kind !== 'pdf-pages') return null;
    const step = isHorizontalMode && isLandscape ? (settings.landscapeTurnStep ?? 1) : 1;
    const pageDelta = direction === 'next' ? 1 : -1;
    let targetIdx = liveIdx;
    // Walk at most `step` pages, but stop at the chart/PDF boundary so a wide
    // landscape turn clamps to the last same-tune page instead of rejecting.
    for (let moved = 0; moved < step; moved++) {
      const nextIdx = resolveRibbonStepTarget({
        liveIdx: targetIdx,
        slides: reelSlides,
        step: 1,
        direction,
      });
      if (nextIdx === null || nextIdx === targetIdx) break;
      const previous = reelSlides[targetIdx];
      const next = reelSlides[nextIdx];
      if (
        previous?.kind !== 'pdf-pages' ||
        next?.kind !== 'pdf-pages' ||
        next.chartId !== current.chartId ||
        next.pdfId !== current.pdfId ||
        next.setlistItemIndex !== current.setlistItemIndex ||
        next.pageOffset !== previous.pageOffset + pageDelta
      ) {
        break;
      }
      targetIdx = nextIdx;
    }
    return targetIdx === liveIdx ? null : targetIdx;
  };
  const resolvePagedAnnotationPageStep = (direction: 'prev' | 'next') =>
    resolvePagedStep({
      direction,
      isLandscape,
      resolvedPageCount: resolvedPages.length,
      chartPageIndex,
      landscapeSpreadStep: settings.landscapeSpreadStep,
      isCardOrChord: isSectionLanding || isPlaceholder || isChordChart,
    });
  const canGoPrevAnnotationPage =
    isAnnotating &&
    (isRibbonMode
      ? resolveRibbonAnnotationPageTarget(clampedActiveSlideIndex, 'prev') !== null
      : resolvePagedAnnotationPageStep('prev').kind === 'page');
  const canGoNextAnnotationPage =
    isAnnotating &&
    (isRibbonMode
      ? resolveRibbonAnnotationPageTarget(clampedActiveSlideIndex, 'next') !== null
      : resolvePagedAnnotationPageStep('next').kind === 'page');
  const goToAnnotationPage = (direction: 'prev' | 'next') => {
    if (addToSetlistOpenerRef.current) return;
    cancelDraft();
    if (isRibbonMode) {
      const currentIdx = Math.max(0, Math.min(reelSlides.length - 1, activeSlideIndexRef.current));
      const targetIdx = resolveRibbonAnnotationPageTarget(currentIdx, direction);
      if (targetIdx === null) return;
      scrollToSlideAndSync(targetIdx, 'smooth');
      return;
    }
    const stepResult = resolvePagedAnnotationPageStep(direction);
    if (stepResult.kind !== 'page') return;
    setChartPageIndex(stepResult.pageIndex);
    resetZoom();
  };

  // Keyboard & Bluetooth foot-pedal support (useLayoutEffect so rapid pedal presses never hit stale closures)
  useLayoutEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (addToSetlistOpenerRef.current) return;
      const target = e.target as HTMLElement | null;
      const isEditableTarget = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      );

      if (e.key === 'Escape') {
        e.preventDefault();
        if (isAnnotating) {
          const cancelled = cancelDraft();
          const deselected = clearTextSelection();
          if (cancelled || deselected) return;
        }
        if (isEditableTarget && target) {
          target.blur();
        }
        if (isChordKeyPickerOpen) {
          setIsChordKeyPickerOpen(false);
        } else if (isEditionPickerOpen) {
          setIsEditionPickerOpen(false);
        } else if (isFixPageOpen) {
          handleCancelFixPage();
        } else if (isLabelDockOpen) {
          setIsLabelDockOpen(false);
        } else if (isDrawerOpen) {
          setIsDrawerOpen(false);
        } else if (isAnnotating) {
          exitAnnotations();
        } else if (isFullscreen && typeof document !== 'undefined' && document.fullscreenElement) {
          void document.exitFullscreen();
        } else {
          closeReader();
        }
        return;
      }

      if (isEditableTarget) {
        return;
      }

      if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !e.altKey && canLabel) {
        e.preventDefault();
        setIsEditionPickerOpen(false);
        setIsChordKeyPickerOpen(false);
        setIsLabelDockOpen((v) => !v);
        return;
      }

      if (isDrawerOpen || isEditionPickerOpen || isChordKeyPickerOpen || isFixPageOpen) {
        return;
      }

      if (settings.pedalNextKeys.includes(e.key)) {
        e.preventDefault();
        goToNextPage();
      } else if (settings.pedalPrevKeys.includes(e.key)) {
        e.preventDefault();
        goToPrevPage();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    isFixPageOpen,
    handleCancelFixPage,
    isLabelDockOpen,
    isEditionPickerOpen,
    isChordKeyPickerOpen,
    isDrawerOpen,
    isFullscreen,
    isAnnotating,
    cancelDraft,
    clearTextSelection,
    exitAnnotations,
    canLabel,
    settings.pedalNextKeys,
    settings.pedalPrevKeys,
    goToNextPage,
    goToPrevPage,
  ]);

  // Gestures: STRICT iPadOS Safari discipline!
  // - In Horizontal Ribbon mode at 1x zoom: ZERO 1-finger touch listeners (native scroll only!).
  // - Pinch-zoom (2 fingers) & Ctrl+wheel zoom on PDF slides (`isZoomableSlide`).
  // - Custom 1-finger swipe / pan / double-tap ONLY in Paged mode or when zoomed > 1.05.
  const justDraggedRef = useRef(false);
  const lastTapTimeRef = useRef(0);
  const lastTapPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const isZoomableSlide = Boolean(
    !isSectionLanding &&
      !isPlaceholder &&
      !isChordChart &&
      (isRibbonMode ? activeReelSlide?.kind === 'pdf-pages' : Boolean(currentPdfFile)),
  );
  const isZoomableSlideRef = useRef(isZoomableSlide);
  isZoomableSlideRef.current = isZoomableSlide;

  // 1) Ctrl+wheel zoom (desktop trackpad pinch / wheel zoom on PDF slides)
  useLayoutEffect(() => {
    const el = stageContainerRef.current;
    if (!el || !isZoomableSlide) return;

    const handleWheel = (e: WheelEvent) => {
      if (addToSetlistOpenerRef.current || (!e.ctrlKey && !e.metaKey)) return;
      e.preventDefault();
      cancelDraft();
      const delta = -e.deltaY * 0.005;
      const nextZoom = Math.max(1, Math.min(3, zoomRef.current + delta));
      if (nextZoom < 1.05) {
        setZoom(1);
        setPan({ x: 0, y: 0 });
      } else {
        if (isRibbonMode && zoomRef.current <= 1.05) {
          ribbonHandleRef.current?.snapToSlide(activeSlideIndexRef.current);
        }
        setZoom(nextZoom);
        setPan((prev) => clampPan(prev, nextZoom, el.clientWidth, el.clientHeight));
      }
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [isZoomableSlide, isRibbonMode, cancelDraft]);

  // 2) Touch gestures:
  //    - When `isRibbonMode && zoom <= 1.05`: ZERO permanent `{ passive: false }` touchmove!
  //      Only passive touchstart/touchend/touchcancel, dynamically attaching touchmove during a 2-finger pinch.
  //    - When `!isRibbonMode || zoom > 1.05`: permanent `{ passive: false }` touchmove for pinch + 1-finger pan/swipe + double-tap.
  const isCustomSingleTouchMode = !isRibbonMode || zoom > 1.05;

  useLayoutEffect(() => {
    const el = stageContainerRef.current;
    if (!el || isAnnotating) return;

    let isPinching = false;
    let hasDynamicTouchMove = false;
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let pinchStartPan = { x: 0, y: 0 };
    let pinchStartMid = { x: 0, y: 0 };

    let isSingleTouch = false;
    let verticalSwipeTrack = false;
    let touchStartX = 0;
    let touchStartY = 0;
    let panStartX = 0;
    let panStartY = 0;
    let hasMoved = false;

    const isInteractiveTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      return Boolean(
        target.closest('[data-interactive="true"], button, a, input, select, textarea'),
      );
    };

    const attachDynamicTouchMove = () => {
      if (!isCustomSingleTouchMode && !hasDynamicTouchMove) {
        el.addEventListener('touchmove', handleTouchMove, { passive: false });
        hasDynamicTouchMove = true;
      }
    };

    const detachDynamicTouchMove = () => {
      if (hasDynamicTouchMove) {
        el.removeEventListener('touchmove', handleTouchMove);
        hasDynamicTouchMove = false;
      }
    };

    const handleTouchStart = (e: TouchEvent) => {
      if (
        annotationOwnsContacts.current ||
        addToSetlistOpenerRef.current ||
        isInteractiveTarget(e.target)
      )
        return;

      if (e.touches.length === 2 && isZoomableSlideRef.current) {
        isPinching = true;
        isSingleTouch = false;
        verticalSwipeTrack = false;
        pinchStartDist = getTouchDistance(e.touches[0], e.touches[1]);
        pinchStartZoom = zoomRef.current;
        pinchStartPan = { ...panRef.current };
        pinchStartMid = getTouchMidpoint(e.touches[0], e.touches[1]);
        attachDynamicTouchMove();
        return;
      }

      if (!isCustomSingleTouchMode) {
        if (isVerticalMode && e.touches.length === 1) {
          verticalSwipeTrack = true;
          touchStartX = e.touches[0].clientX;
          touchStartY = e.touches[0].clientY;
        } else {
          verticalSwipeTrack = false;
        }
        return;
      }

      if (e.touches.length === 1) {
        isSingleTouch = true;
        hasMoved = false;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        panStartX = panRef.current.x;
        panStartY = panRef.current.y;
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (addToSetlistOpenerRef.current) return;
      if (isPinching && e.touches.length === 2 && isZoomableSlideRef.current) {
        e.preventDefault();
        const dist = getTouchDistance(e.touches[0], e.touches[1]);
        if (pinchStartDist > 0) {
          const ratio = dist / pinchStartDist;
          const nextZoom = Math.max(1, Math.min(3, pinchStartZoom * ratio));
          const mid = getTouchMidpoint(e.touches[0], e.touches[1]);
          const dx = mid.x - pinchStartMid.x;
          const dy = mid.y - pinchStartMid.y;
          if (nextZoom < 1.05) {
            setZoom(1);
            setPan({ x: 0, y: 0 });
          } else {
            if (isRibbonMode && zoomRef.current <= 1.05) {
              ribbonHandleRef.current?.snapToSlide(activeSlideIndexRef.current);
            }
            setZoom(nextZoom);
            setPan(
              clampPan(
                { x: pinchStartPan.x + dx, y: pinchStartPan.y + dy },
                nextZoom,
                el.clientWidth,
                el.clientHeight,
              ),
            );
          }
          justDraggedRef.current = true;
        }
        return;
      }

      if (!isCustomSingleTouchMode || !isSingleTouch || e.touches.length !== 1) return;

      const dx = e.touches[0].clientX - touchStartX;
      const dy = e.touches[0].clientY - touchStartY;

      if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
        hasMoved = true;
      }

      if (zoomRef.current > 1.05) {
        e.preventDefault();
        justDraggedRef.current = true;
        setPan(
          clampPan(
            { x: panStartX + dx, y: panStartY + dy },
            zoomRef.current,
            el.clientWidth,
            el.clientHeight,
          ),
        );
      }
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (addToSetlistOpenerRef.current) {
        handleTouchCancel();
        return;
      }
      if (isPinching) {
        if (e.touches.length < 2) {
          isPinching = false;
          verticalSwipeTrack = false;
          detachDynamicTouchMove();
          window.setTimeout(() => {
            justDraggedRef.current = false;
          }, 80);
        }
        return;
      }

      if (!isCustomSingleTouchMode) {
        if (verticalSwipeTrack) {
          verticalSwipeTrack = false;
          const touch = e.changedTouches[0];
          if (e.touches.length === 0 && touch && zoomRef.current <= 1.05) {
            const dx = touch.clientX - touchStartX;
            const dy = touch.clientY - touchStartY;
            if (Math.abs(dx) > 64 && Math.abs(dx) > Math.abs(dy) * 1.8) {
              justDraggedRef.current = true;
              if (dx < 0) goToNextTune();
              else goToPrevTune();
              window.setTimeout(() => {
                justDraggedRef.current = false;
              }, 80);
            }
          }
        }
        return;
      }

      if (!isSingleTouch) return;
      isSingleTouch = false;

      const touch = e.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - touchStartX;
      const dy = touch.clientY - touchStartY;

      // Paged mode 1-finger swipe at 1x zoom
      if (
        !isRibbonMode &&
        zoomRef.current <= 1.05 &&
        Math.abs(dx) > 48 &&
        Math.abs(dx) > Math.abs(dy) * 1.2
      ) {
        justDraggedRef.current = true;
        if (dx < 0) goToNextPage();
        else goToPrevPage();
        window.setTimeout(() => {
          justDraggedRef.current = false;
        }, 80);
        return;
      }

      // Double-tap zoom toggle (Paged mode or while zoomed)
      if (!hasMoved && isZoomableSlideRef.current) {
        const now = Date.now();
        const dt = now - lastTapTimeRef.current;
        const dist = Math.hypot(
          touch.clientX - lastTapPosRef.current.x,
          touch.clientY - lastTapPosRef.current.y,
        );
        if (dt > 0 && dt < 300 && dist < 40) {
          lastTapTimeRef.current = 0;
          justDraggedRef.current = true;
          if (zoomRef.current > 1.05) {
            resetZoom();
          } else {
            setZoom(1.8);
            setPan({ x: 0, y: 0 });
          }
          window.setTimeout(() => {
            justDraggedRef.current = false;
          }, 120);
          return;
        }
        lastTapTimeRef.current = now;
        lastTapPosRef.current = { x: touch.clientX, y: touch.clientY };
      }

      if (justDraggedRef.current) {
        window.setTimeout(() => {
          justDraggedRef.current = false;
        }, 80);
      }
    };

    const handleTouchCancel = () => {
      if (isPinching) {
        isPinching = false;
        detachDynamicTouchMove();
        window.setTimeout(() => {
          justDraggedRef.current = false;
        }, 80);
      }
      isSingleTouch = false;
      verticalSwipeTrack = false;
    };

    el.addEventListener('touchstart', handleTouchStart, { passive: true });
    if (isCustomSingleTouchMode) {
      el.addEventListener('touchmove', handleTouchMove, { passive: false });
    }
    el.addEventListener('touchend', handleTouchEnd, { passive: true });
    el.addEventListener('touchcancel', handleTouchCancel, { passive: true });
    return () => {
      el.removeEventListener('touchstart', handleTouchStart);
      if (isCustomSingleTouchMode) {
        el.removeEventListener('touchmove', handleTouchMove);
      } else {
        detachDynamicTouchMove();
      }
      el.removeEventListener('touchend', handleTouchEnd);
      el.removeEventListener('touchcancel', handleTouchCancel);
    };
  }, [
    isCustomSingleTouchMode,
    isAnnotating,
    annotationOwnsContacts,
    isRibbonMode,
    isVerticalMode,
    goToNextPage,
    goToPrevPage,
    goToNextTune,
    goToPrevTune,
    resetZoom,
  ]);

  // Tap zones:
  // - Vertical mode: top 30% = Prev, bottom 30% = Next, center 40% = Toggle HUD
  // - Horizontal / Paged: left 25% = Prev, right 25% = Next, center 50% = Toggle HUD
  // + double-click zoom
  const lastClickTimeRef = useRef(0);
  const lastClickPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  useLayoutEffect(() => {
    void isAnnotating;
    lastTapTimeRef.current = 0;
    lastClickTimeRef.current = 0;
  }, [isAnnotating]);

  const handleViewportClick = useCallback(
    (e: MouseEvent) => {
      if (
        addToSetlistOpenerRef.current ||
        justDraggedRef.current ||
        isAnnotating ||
        (e.detail > 0 && suppressAnnotationClick.current)
      )
        return;
      const target = e.target as Element | null;
      if (target?.closest('[data-interactive="true"], button, a, input, select, textarea')) {
        lastClickTimeRef.current = 0;
        return;
      }

      if (e.clientX === 0 && e.clientY === 0) {
        lastClickTimeRef.current = 0;
        setIsHudVisible((v) => !v);
        return;
      }

      if (isZoomableSlideRef.current) {
        const now = Date.now();
        const dt = now - lastClickTimeRef.current;
        const dist = Math.hypot(
          e.clientX - lastClickPosRef.current.x,
          e.clientY - lastClickPosRef.current.y,
        );
        if (lastClickTimeRef.current > 0 && dt >= 0 && dt < 300 && dist < 40) {
          lastClickTimeRef.current = 0;
          if (zoomRef.current > 1.05) {
            resetZoom();
          } else {
            if (isRibbonMode) {
              ribbonHandleRef.current?.snapToSlide(activeSlideIndexRef.current);
            }
            setZoom(1.8);
            setPan({ x: 0, y: 0 });
          }
          return;
        }
        lastClickTimeRef.current = now;
        lastClickPosRef.current = { x: e.clientX, y: e.clientY };
      }

      if (zoomRef.current > 1.05) {
        setIsHudVisible((v) => !v);
        return;
      }

      const rect = stageContainerRef.current?.getBoundingClientRect();
      if (isVerticalMode) {
        const height = rect && rect.height > 0 ? rect.height : window.innerHeight;
        const y = rect ? e.clientY - rect.top : e.clientY;
        const yRatio = height > 0 ? y / height : 0.5;

        if (yRatio < 0.3) {
          goToPrevPage();
        } else if (yRatio > 0.7) {
          goToNextPage();
        } else {
          setIsHudVisible((v) => !v);
        }
        return;
      }

      const width = rect && rect.width > 0 ? rect.width : window.innerWidth;
      const x = rect ? e.clientX - rect.left : e.clientX;
      const ratio = width > 0 ? x / width : 0.5;

      if (ratio < 0.25) {
        goToPrevPage();
      } else if (ratio > 0.75) {
        goToNextPage();
      } else {
        setIsHudVisible((v) => !v);
      }
    },
    [
      goToPrevPage,
      goToNextPage,
      isRibbonMode,
      isVerticalMode,
      resetZoom,
      isAnnotating,
      suppressAnnotationClick,
    ],
  );

  const openAddToSetlist = (opener: HTMLButtonElement) => {
    if (!currentChart || !isBrowsing || addToSetlistOpenerRef.current) return;
    addToSetlistOpenerRef.current = opener;
    // Stop any in-flight ribbon turn at the slide used to resolve currentChart.
    if (isRibbonMode) ribbonHandleRef.current?.snapToSlide(clampedActiveSlideIndex);
    const variant = chartVariants.find((candidate) => candidate.isActive);
    const title = currentSong?.title ?? currentChart.label ?? 'Chart';
    const bookTitle = books.find((book) => book.id === currentChart.bookId)?.title;
    const filename = currentPdfFile?.filename;
    const writtenFor = variant?.writtenFor ?? currentPdfFile?.writtenFor ?? currentChart.writtenFor;
    const source =
      variant?.title ??
      bookTitle ??
      currentChart.label ??
      filename?.replace(/\.pdf$/i, '') ??
      (isChordChart ? 'Chord Chart' : currentChart.bookId ? 'Book Chart' : 'Standalone Chart');
    const edition = [
      source,
      currentChart.label !== title && currentChart.label !== source && currentChart.label,
      filename?.replace(/\.pdf$/i, '') !== source && filename,
      variant?.keyDisplay ??
        currentChart.chordChart?.preferredKey?.display ??
        currentChart.key?.display,
      isChordChart
        ? 'Interactive Chords'
        : !variant?.isFakebookScan && writtenFor && INSTRUMENT_LONG_LABELS[writtenFor],
    ]
      .filter(Boolean)
      .join(' · ');
    setAddToSetlistChart({
      chartId: currentChart.id,
      title,
      edition,
      originProjectId: reader.originProjectId,
    });
  };

  const closeAddToSetlist = () => {
    if (isRibbonMode) ribbonHandleRef.current?.snapToSlide(clampedActiveSlideIndex);
    setAddToSetlistChart(null);
  };

  useLayoutEffect(() => {
    const opener = addToSetlistOpenerRef.current;
    if (!isBrowsing && addToSetlistChart) {
      setAddToSetlistChart(null);
    } else if (!addToSetlistChart && opener) {
      addToSetlistOpenerRef.current = null;
      (opener.isConnected ? opener : stageContainerRef.current)?.focus({ preventScroll: true });
    }
  }, [addToSetlistChart, isBrowsing]);

  // Derived HUD flags
  const canFixPage = Boolean(
    reader.fromBook &&
      !currentSetlist &&
      !isAudible &&
      !isChordChart &&
      currentChart?.bookId &&
      currentPdfFile &&
      currentPdfFile.kind === 'fakebook',
  );
  const showRotateCue = Boolean(
    !isChordChart &&
      !isLandscape &&
      resolvedPages.length >= 2 &&
      settings.cueRotateForMultiPage &&
      !rotateCueDismissed,
  );

  const setlistButtonLabel = currentSetlist
    ? `Setlist (${effectiveItemIndex + 1}/${currentSetlist.items.length})`
    : hasQueue && queueChartIds
      ? `${formatQueueHudPrefix(reader.queueLabel, reader.fromBook)} (${effectiveItemIndex + 1}/${queueChartIds.length})`
      : 'Setlist / Library';

  const drawerSetlist = useMemo<Setlist | undefined>(
    () =>
      currentSetlist ??
      (hasQueue && queueChartIds
        ? {
            id: reader.queueId ?? 'library-queue',
            name: reader.queueLabel ?? (reader.fromBook ? 'Book' : 'Library'),
            items: queueChartIds.map((cid, idx) => ({
              id: `queue-${idx}-${cid}`,
              kind: 'chart' as const,
              chartId: cid,
            })),
            updatedAt: 0,
          }
        : undefined),
    [currentSetlist, hasQueue, queueChartIds, reader.queueId, reader.queueLabel, reader.fromBook],
  );

  const canGoPrevPaged = canGoPrevTune || chartPageIndex > 0;
  const canGoNextPaged =
    canGoNextTune ||
    (!isSectionLanding &&
      !isPlaceholder &&
      !isChordChart &&
      chartPageIndex < resolvedPages.length - 1);

  const memoizedRibbonViewport = useMemo(
    () =>
      isRibbonMode ? (
        <StageRibbonViewport
          axis={isVerticalMode ? 'vertical' : 'horizontal'}
          slides={reelSlides}
          activeSlideIndex={clampedActiveSlideIndex}
          isLandscape={isLandscape}
          autoCropMargins={settings.autoCropMargins}
          charts={charts}
          songs={songs}
          setlist={currentSetlist}
          zoom={zoom}
          pan={pan}
          onActiveSlideChange={handleRibbonActiveSlideChange}
          onGoToPrev={goToPrevPage}
          onGoToNext={goToNextPage}
          onRegisterHandle={handleRegisterRibbon}
          annotationOverlay={annotationOverlay}
          onActivePdfError={onActivePdfError}
        />
      ) : null,
    [
      isRibbonMode,
      isVerticalMode,
      reelSlides,
      clampedActiveSlideIndex,
      isLandscape,
      settings.autoCropMargins,
      charts,
      songs,
      currentSetlist,
      zoom,
      pan,
      handleRibbonActiveSlideChange,
      goToPrevPage,
      goToNextPage,
      handleRegisterRibbon,
      annotationOverlay,
      onActivePdfError,
    ],
  );

  return (
    <main
      ref={stageContainerRef}
      className={`${styles.stageContainer} ${isLabelDockOpen && canLabel && currentChart ? styles.stageContainerWithLabelDock : ''} ${addToSetlistChart ? styles.stageContainerWithSetlistModal : ''}`}
      data-testid="stage-reader-container"
      tabIndex={isBrowsing ? -1 : undefined}
      data-reader-engine="v2"
      data-annotating={isAnnotating ? '' : undefined}
      onClickCapture={(e) => {
        const target = e.target as Element | null;
        if (target?.closest('[data-interactive="true"], button, a, input, select, textarea')) {
          lastClickTimeRef.current = 0;
        }
      }}
      onClick={handleViewportClick}
      onKeyDown={(e) => {
        if (addToSetlistOpenerRef.current) return;
        if (e.key === 'Enter') {
          const target = e.target as HTMLElement | null;
          if (
            target &&
            target !== stageContainerRef.current &&
            target.closest('button, a, input, select, textarea, [data-interactive="true"]')
          ) {
            return;
          }
          e.preventDefault();
          setIsHudVisible((v) => !v);
        }
      }}
    >
      {/* 1. Primary Viewport: Ribbon (Horizontal/Vertical) OR Classic Paged */}
      <div className={styles.stageAnnotationViewport}>
        {isRibbonMode ? (
          memoizedRibbonViewport
        ) : (
          <StagePagedViewport
            currentItem={currentItem}
            isSectionLanding={isSectionLanding}
            currentChart={currentChart}
            currentSong={currentSong}
            currentPdfFile={currentPdfFile}
            missingPdfFilename={currentPdfFile?.filename}
            resolvedPages={resolvedPages}
            chartPageIndex={chartPageIndex}
            isLandscape={isLandscape}
            landscapeSpreadStep={settings.landscapeSpreadStep}
            autoCropMargins={settings.autoCropMargins}
            chordConcertKey={effectiveChordConcertKey}
            chordInstrument={activeChordInstrument}
            chordNote={currentItem?.kind === 'chart' ? currentItem.note : undefined}
            chordTempo={currentItem?.kind === 'chart' ? currentItem.tempo : undefined}
            nextTunePreview={nextTunePreview}
            canGoPrev={canGoPrevPaged}
            canGoNext={canGoNextPaged}
            onGoToPrev={goToPrevPage}
            onGoToNext={goToNextPage}
            zoom={zoom}
            pan={pan}
            nextChartPrefetch={nextChartPrefetch}
            annotationOverlay={annotationOverlay}
            onActivePdfError={onActivePdfError}
          />
        )}
        <StageResetZoom
          zoom={zoom}
          isHudVisible={isHudVisible && !isAnnotating}
          onResetZoom={() => {
            cancelDraft();
            resetZoom();
          }}
        />
        {isAnnotating && textDraft && (
          <StageAnnotationTextEditor
            draft={textDraft}
            preview={previewText}
            confirm={confirmText}
            cancel={cancelText}
          />
        )}
      </div>

      {isAnnotating && (
        <div
          className={annotationPageStyles.controls}
          role="group"
          aria-label="Annotation page navigation"
          data-testid="annotation-page-controls"
          data-interactive="true"
        >
          <button
            type="button"
            className={annotationPageStyles.button}
            data-testid="annotation-prev-page"
            aria-label="Previous Page"
            onClick={() => goToAnnotationPage('prev')}
            disabled={!canGoPrevAnnotationPage}
          >
            <IconChevronLeft size={18} />
            <span>Previous Page</span>
          </button>
          <button
            type="button"
            className={annotationPageStyles.button}
            data-testid="annotation-next-page"
            aria-label="Next Page"
            onClick={() => goToAnnotationPage('next')}
            disabled={!canGoNextAnnotationPage}
          >
            <span>Next Page</span>
            <IconChevronRight size={18} />
          </button>
        </div>
      )}

      {/* 2. Stage HUD + Persistent Alert Bar + Rotate Cue + Toast */}
      <StageHud
        isHudVisible={isHudVisible || isAnnotating}
        isAnnotating={isAnnotating}
        onToggleAnnotations={
          annotationChartId ? (isAnnotating ? exitAnnotations : enterAnnotations) : undefined
        }
        annotationActions={
          isAnnotating
            ? {
                tool,
                chooseTool,
                color,
                chooseColor,
                hasTextDraft: Boolean(textDraft),
                hasTextSelection: Boolean(selectedTextId),
                editSelectedText,
                canUndo,
                undo,
              }
            : undefined
        }
        showRotateCue={showRotateCue}
        resolvedPageCount={resolvedPages.length}
        onDismissRotateCue={() => setRotateCueDismissed(true)}
        isAudible={isAudible}
        audibleTitle={currentSong?.title ?? currentChart?.label ?? 'Chart'}
        onReturnToSetlist={handleReturnToSetlist}
        calledKeyMismatchLabel={calledKeyMismatchLabel}
        dismissedCalledKey={dismissedCalledKey}
        onDismissCalledKey={() => setDismissedCalledKey(true)}
        toast={toast}
        topBarTitle={topBarTitle}
        onCloseReader={closeReader}
        chartVariantsCount={chartVariants.length}
        hasCurrentChart={Boolean(currentChart)}
        isChordChart={isChordChart}
        chordKeyHudLabel={chordKeyHudLabel}
        activeKey={activeKey}
        activeWrittenFor={activeWrittenFor}
        canFixPage={canFixPage}
        canLabel={canLabel}
        isLabelDockOpen={isLabelDockOpen}
        isHorizontalMode={isHorizontalMode}
        isLandscape={isLandscape}
        landscapeTurnStep={settings.landscapeTurnStep ?? 1}
        readerMode={settings.readerMode}
        canFullscreen={canFullscreen}
        isFullscreen={isFullscreen}
        onAddToSetlist={currentChart && isBrowsing ? openAddToSetlist : undefined}
        onToggleEditionPicker={() => {
          setIsChordKeyPickerOpen(false);
          setIsEditionPickerOpen((v) => !v);
        }}
        onOpenDrawer={() => setIsDrawerOpen(true)}
        onToggleChordKeyPicker={() => {
          setIsEditionPickerOpen(false);
          setIsChordKeyPickerOpen((v) => !v);
        }}
        onOpenFixPage={handleOpenFixPage}
        onToggleLabelDock={() => {
          setIsEditionPickerOpen(false);
          setIsChordKeyPickerOpen(false);
          setIsLabelDockOpen((v) => !v);
        }}
        onToggleLandscapeTurnStep={() => {
          const nextStep: 1 | 2 = (settings.landscapeTurnStep ?? 1) === 1 ? 2 : 1;
          void updateSettings({ landscapeTurnStep: nextStep });
          showToast(nextStep === 1 ? '1-Page Continuous Turn' : '2-Page Spread Turn');
        }}
        onToggleReaderMode={handleToggleReaderMode}
        onToggleFullscreen={() => void handleToggleFullscreen()}
        canGoPrevTune={canGoPrevTune}
        canGoNextTune={canGoNextTune}
        onGoToPrevTune={goToPrevTune}
        onGoToNextTune={goToNextTune}
        setlistButtonLabel={setlistButtonLabel}
      />

      {/* 3. Editions / Variant Picker Modal (only mounted when open) */}
      {isEditionPickerOpen && (
        <StageEditionsModal
          subtitle={currentSong?.title || currentChart?.label || 'Chart Options'}
          variants={chartVariants}
          onSelectVariant={handleSelectVariant}
          onClose={() => setIsEditionPickerOpen(false)}
        />
      )}

      {/* 4. 12-Key Live Transposition & Instrument Popover (only mounted when open) */}
      {isChordChart && isChordKeyPickerOpen && (
        <StageChordKeyPopover
          subtitle={currentSong?.title || currentChart?.label || 'Chord Chart'}
          effectiveConcertKey={effectiveChordConcertKey}
          activeInstrument={activeChordInstrument}
          canSetAsDefault={Boolean(
            currentChart?.chordChart &&
              activeLiveConcertKey !== null &&
              (() => {
                const defaultKey = currentChart.chordChart.preferredKey ?? currentChart.key;
                return (
                  !defaultKey ||
                  activeLiveConcertKey.pitchClass !== defaultKey.pitchClass ||
                  activeLiveConcertKey.quality !== defaultKey.quality
                );
              })(),
          )}
          canSaveToSetlist={Boolean(
            currentSetlist &&
              !isAudible &&
              currentItem?.kind === 'chart' &&
              activeLiveConcertKey !== null,
          )}
          onSelectConcertKey={(key) => {
            setLiveConcertKeyOverride({ itemIndex: effectiveItemIndex, key });
          }}
          onResetToOriginal={() => {
            const original = currentChart?.key ?? {
              pitchClass: 0,
              display: 'C',
              quality: 'maj' as const,
            };
            const setlistTarget =
              !isAudible && currentItem?.kind === 'chart' ? currentItem.targetKey : undefined;
            const fallbackKey = setlistTarget ?? currentChart?.chordChart?.preferredKey;
            if (
              fallbackKey &&
              (fallbackKey.pitchClass !== original.pitchClass ||
                fallbackKey.quality !== original.quality)
            ) {
              setLiveConcertKeyOverride({ itemIndex: effectiveItemIndex, key: original });
            } else {
              setLiveConcertKeyOverride(null);
            }
            showToast(`Reset to original key (${original.display})`);
          }}
          onSetAsDefault={() => {
            if (!currentChart?.chordChart || !activeLiveConcertKey) {
              return;
            }
            const updatedChart: Chart = {
              ...currentChart,
              chordChart: {
                ...currentChart.chordChart,
                preferredKey: activeLiveConcertKey,
              },
              updatedAt: Date.now(),
            };
            chartsSignal.value = chartsSignal.value.map((c) =>
              c.id === updatedChart.id ? updatedChart : c,
            );
            void putChart(updatedChart);
            const hasSetlistTarget = Boolean(
              currentSetlist &&
                !isAudible &&
                currentItem?.kind === 'chart' &&
                currentItem.targetKey,
            );
            if (!hasSetlistTarget) {
              setLiveConcertKeyOverride(null);
            }
            showToast(`Saved default key: ${activeLiveConcertKey.display}`);
          }}
          onSaveKeyToSetlist={() => {
            if (
              !currentSetlist ||
              isAudible ||
              currentItem?.kind !== 'chart' ||
              !activeLiveConcertKey
            ) {
              return;
            }
            const updatedItems = [...currentSetlist.items];
            updatedItems[effectiveItemIndex] = {
              ...currentItem,
              targetKey: activeLiveConcertKey,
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
            showToast(`Saved key ${activeLiveConcertKey.display} to setlist`);
          }}
          onSelectInstrument={(inst) => {
            setSessionInstrumentOverride({ itemIndex: effectiveItemIndex, instrument: inst });
            showToast(`Tune instrument: ${TRANSPOSITION_LABELS[inst]}`);
          }}
          onClose={() => setIsChordKeyPickerOpen(false)}
        />
      )}

      {/* 5. Fix Page Floating Bottom Dock (only mounted when open) */}
      {isFixPageOpen && currentChart && currentPdfFile && (
        <StageFixPageDock
          songTitle={currentSong?.title || currentChart.label || 'Chart'}
          bookPage={currentChart.bookPage ?? 1}
          hasBookPage={currentChart.bookPage !== undefined}
          previewStartPage={previewStartPage}
          maxPdfPage={fixPageMaxPdfPage}
          onNudge={handleNudgeFixPage}
          onFixEntireBook={() => void handleFixEntireBook()}
          onFixFromHere={() => void handleFixFromHere()}
          onFixSongOnly={() => void handleFixSongOnly()}
          onMarkMissing={() => void handleMarkCurrentPageMissing()}
          onCancel={handleCancelFixPage}
        />
      )}

      {/* 6. Setlist & Audible Library Drawer (only mounted when open) */}
      {isDrawerOpen && (
        <StageDrawer
          currentSetlist={drawerSetlist}
          isQueueMode={isQueueMode}
          itemIndex={effectiveItemIndex}
          isAudible={isAudible}
          charts={charts}
          songs={songs}
          books={books}
          activeInstrument={settings.activeInstrument}
          isChartMissingInBookPdf={isChartMissingInBookPdf}
          onJumpToSetlistItem={jumpToSetlistItem}
          onOpenAudible={handleOpenAudible}
          onClose={() => setIsDrawerOpen(false)}
        />
      )}

      {/* 7. Quick-Label Dock (only mounted when open) */}
      {isLabelDockOpen && canLabel && currentChart && (
        <StageLabelDock
          topBarTitle={topBarTitle}
          labelProgressText={labelProgressText}
          currentChart={currentChart}
          currentSong={currentSong}
          allSongs={songs}
          isChordChart={isChordChart}
          activeWrittenFor={activeWrittenFor}
          canGoPrevTune={canGoPrevTune}
          canGoNextTune={canGoNextTune}
          onStepTune={handleLabelStepTune}
          onShowToast={showToast}
          onClose={() => setIsLabelDockOpen(false)}
        />
      )}

      {addToSetlistChart && isBrowsing && (
        <StageAddToSetlistModal
          chart={addToSetlistChart}
          onCancel={closeAddToSetlist}
          onAdded={(setlistName) => {
            showToast('Added to Setlist', setlistName, 3500);
            closeAddToSetlist();
          }}
        />
      )}
    </main>
  );
}
