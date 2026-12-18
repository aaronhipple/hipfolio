import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ChordChartCanvas } from '../../components/ChordChartCanvas';
import { IconChevronLeft, IconChevronRight } from '../../components/Icons';
import { MusicXmlCanvas } from '../../components/MusicXmlCanvas';
import type {
  Chart,
  InstrumentTransposition,
  MusicalKey,
  PdfFile,
  SetlistItem,
  Song,
} from '../../model/types';
import { sharedDocCache, sharedPageCache } from '../../pdf/docCache';
import { PageCache } from '../../pdf/pageCache';
import { settingsSignal } from '../../state/appState';
import { blobStore } from '../../storage/blobStore';
import styles from '../StageReaderView.module.css';
import {
  applyCanvasSizing,
  blitCroppedCanvas,
  clearCanvas,
  clearCanvasPixels,
  computeSafeRenderScale,
  contentBoundsCache,
  delayWithAbort,
  getOrDetectContentBounds,
  isExternalPdfCancelError,
  makeQuantizedBucket,
  renderPageToOffscreenAndCache,
} from './pdfCanvasHelpers';

export interface StagePagedViewportProps {
  currentItem?: SetlistItem;
  isSectionLanding: boolean;
  currentChart?: Chart | null;
  currentSong?: Song | null;
  currentPdfFile?: PdfFile | null;
  missingPdfFilename?: string;
  resolvedPages: number[];
  chartPageIndex: number;
  isLandscape: boolean;
  landscapeSpreadStep?: 1 | 2;
  autoCropMargins: boolean;
  chordConcertKey: MusicalKey;
  chordInstrument: InstrumentTransposition;
  chordNote?: string;
  chordTempo?: string;
  nextTunePreview?: { title: string; key?: string } | null;
  canGoPrev: boolean;
  canGoNext: boolean;
  onGoToPrev: () => void;
  onGoToNext: () => void;
  zoom: number;
  pan: { x: number; y: number };
  onContainerClick?: (e: MouseEvent) => void;
  nextChartPrefetch?: { pdfId: string; pages: number[] } | null;
}

export function StagePagedViewport({
  currentItem,
  isSectionLanding,
  currentChart,
  currentSong,
  currentPdfFile,
  missingPdfFilename,
  resolvedPages,
  chartPageIndex,
  isLandscape,
  landscapeSpreadStep = 2,
  autoCropMargins,
  chordConcertKey,
  chordInstrument,
  chordNote,
  chordTempo,
  nextTunePreview,
  canGoPrev,
  canGoNext,
  onGoToPrev,
  onGoToNext,
  zoom,
  pan,
  onContainerClick,
  nextChartPrefetch,
}: StagePagedViewportProps): JSX.Element {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvas1Ref = useRef<HTMLCanvasElement | null>(null);
  const canvas2Ref = useRef<HTMLCanvasElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const lastPaintedChartKeyRef = useRef<string | null>(null);
  const isZoomUpgradedRef = useRef<boolean>(false);

  const [canvas1Ready, setCanvas1Ready] = useState(false);
  const [canvas2Ready, setCanvas2Ready] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? window.innerHeight : 768,
  }));

  const isChordChart = Boolean(currentChart?.chordChart);
  const isMusicXmlChart = Boolean(currentChart?.musicXmlChart);
  const isTransposableChart = isChordChart || isMusicXmlChart;
  const isPlaceholder = !isSectionLanding && currentItem?.kind === 'placeholder';
  const isLandscapeSpread = isLandscape && resolvedPages.length >= 2;
  const page1Num = resolvedPages[chartPageIndex];
  const page2Num = isLandscapeSpread ? resolvedPages[chartPageIndex + 1] : undefined;
  const isMissingPdf =
    !isSectionLanding &&
    !isPlaceholder &&
    !isTransposableChart &&
    Boolean(currentChart) &&
    (!currentPdfFile || resolvedPages.length === 0);

  // Track viewport container size for responsive PDF fit
  useEffect(() => {
    const el = viewportRef.current;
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

  const hasPage2 = page2Num !== undefined;
  const hasError = Boolean(errorMsg);

  // Strict iPadOS WebKit GPU canvas cleanup on unmount or canvas remount (orientation, spread, error)
  useEffect(() => {
    void isLandscape;
    void isLandscapeSpread;
    void hasPage2;
    void hasError;
    const canvas1 = canvas1Ref.current;
    const canvas2 = canvas2Ref.current;
    return () => {
      if (canvas1) clearCanvas(canvas1);
      if (canvas2) clearCanvas(canvas2);
    };
  }, [isLandscape, isLandscapeSpread, hasPage2, hasError]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  // Primary PDF rendering effect (single-page Portrait or concurrent 2-page Landscape spread)
  useEffect(() => {
    abortControllerRef.current?.abort();
    const abortController = new AbortController();
    abortControllerRef.current = abortController;
    const signal = abortController.signal;

    if (
      !currentChart ||
      isTransposableChart ||
      !currentPdfFile ||
      resolvedPages.length === 0 ||
      isPlaceholder ||
      isSectionLanding
    ) {
      if (isTransposableChart || isPlaceholder || isSectionLanding) {
        setErrorMsg(null);
      }
      if (canvas1Ref.current) clearCanvas(canvas1Ref.current);
      if (canvas2Ref.current) clearCanvas(canvas2Ref.current);
      setCanvas1Ready(false);
      setCanvas2Ready(false);
      return;
    }

    let isEffectActive = true;
    const availW = Math.max(100, containerSize.width);
    const availH = Math.max(100, containerSize.height);
    const targetPageW = isLandscapeSpread ? Math.max(100, availW / 2) : availW;
    const targetPageH = availH;
    const effectiveDpr = Math.min(
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      2,
    );
    const bucket = makeQuantizedBucket(targetPageW, targetPageH, effectiveDpr);
    const currentChartKey = `${currentChart.id}:${currentPdfFile.id}`;
    const isSwitchingChart =
      lastPaintedChartKeyRef.current !== null && lastPaintedChartKeyRef.current !== currentChartKey;

    const blitCached = (pageNum: number, target: HTMLCanvasElement): boolean => {
      const cached = sharedPageCache.get(PageCache.createKey(currentPdfFile.id, pageNum, bucket));
      if (!cached || cached.width === 0 || cached.height === 0) return false;
      const bounds = getOrDetectContentBounds(currentPdfFile.id, pageNum, cached, autoCropMargins);
      blitCroppedCanvas(cached, target, bounds);
      applyCanvasSizing(target, targetPageW, targetPageH);
      return true;
    };

    const renderDocument = async (attempt = 0): Promise<void> => {
      try {
        setErrorMsg(null);

        if (
          isLandscapeSpread &&
          page1Num !== undefined &&
          page2Num !== undefined &&
          canvas1Ref.current &&
          canvas2Ref.current
        ) {
          const hit1 = blitCached(page1Num, canvas1Ref.current);
          const hit2 = hit1 && blitCached(page2Num, canvas2Ref.current);
          if (hit1 && hit2) {
            lastPaintedChartKeyRef.current = currentChartKey;
            isZoomUpgradedRef.current = false;
            setCanvas1Ready(true);
            setCanvas2Ready(true);
          } else {
            if (isSwitchingChart) {
              clearCanvasPixels(canvas1Ref.current);
              clearCanvasPixels(canvas2Ref.current);
              setCanvas1Ready(false);
              setCanvas2Ready(false);
            }
            const handle = await sharedDocCache.getOrOpenBlob(
              currentPdfFile.id,
              () => blobStore.getBlob(currentPdfFile.id),
              () => blobStore.get(currentPdfFile.id),
              signal,
            );
            if (!isEffectActive || signal.aborted) return;

            const renderOffscreen = async (pageNum: number) => {
              const key = PageCache.createKey(currentPdfFile.id, pageNum, bucket);
              let off = sharedPageCache.get(key);
              if (!off || off.width === 0 || off.height === 0) {
                const dims = await handle.getPageDimensions(pageNum);
                if (signal.aborted) throw new Error('aborted');
                const knownBounds = autoCropMargins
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
                autoCropMargins,
              );
              return { offscreen: off, bounds };
            };

            const [p1Res, p2Res] = await Promise.all([
              renderOffscreen(page1Num),
              renderOffscreen(page2Num),
            ]);
            if (!isEffectActive || signal.aborted) return;

            if (canvas1Ref.current && canvas2Ref.current) {
              blitCroppedCanvas(p1Res.offscreen, canvas1Ref.current, p1Res.bounds);
              applyCanvasSizing(canvas1Ref.current, targetPageW, targetPageH);
              blitCroppedCanvas(p2Res.offscreen, canvas2Ref.current, p2Res.bounds);
              applyCanvasSizing(canvas2Ref.current, targetPageW, targetPageH);
              lastPaintedChartKeyRef.current = currentChartKey;
              isZoomUpgradedRef.current = false;
              setCanvas1Ready(true);
              setCanvas2Ready(true);
            }
          }
        } else {
          if (canvas2Ref.current) clearCanvas(canvas2Ref.current);
          setCanvas2Ready(false);

          if (page1Num !== undefined && canvas1Ref.current) {
            if (blitCached(page1Num, canvas1Ref.current)) {
              lastPaintedChartKeyRef.current = currentChartKey;
              isZoomUpgradedRef.current = false;
              setCanvas1Ready(true);
            } else {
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
              if (!isEffectActive || signal.aborted) return;
              const knownBounds = autoCropMargins
                ? (contentBoundsCache.get(`${currentPdfFile.id}:${page1Num}`) ?? null)
                : null;
              const scale = computeSafeRenderScale(
                dims,
                targetPageW,
                targetPageH,
                effectiveDpr,
                knownBounds,
              );
              const cacheKey1 = PageCache.createKey(currentPdfFile.id, page1Num, bucket);
              const offscreen = await renderPageToOffscreenAndCache(
                handle,
                page1Num,
                scale,
                signal,
                cacheKey1,
              );
              if (!offscreen || !isEffectActive || signal.aborted) return;

              if (canvas1Ref.current) {
                const bounds = getOrDetectContentBounds(
                  currentPdfFile.id,
                  page1Num,
                  offscreen,
                  autoCropMargins,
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

        // Background pre-render next page(s) in current chart + optional next chart
        void (async () => {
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
              if (chartPageIndex + landscapeSpreadStep < resolvedPages.length) {
                nextPages.push(resolvedPages[chartPageIndex + landscapeSpreadStep]);
                if (chartPageIndex + landscapeSpreadStep + 1 < resolvedPages.length) {
                  nextPages.push(resolvedPages[chartPageIndex + landscapeSpreadStep + 1]);
                }
              }
            } else if (chartPageIndex + 1 < resolvedPages.length) {
              nextPages.push(resolvedPages[chartPageIndex + 1]);
            }

            for (const np of nextPages) {
              if (signal.aborted) break;
              const npKey = PageCache.createKey(currentPdfFile.id, np, bucket);
              if (sharedPageCache.has(npKey)) continue;
              const dims = await handle.getPageDimensions(np);
              if (signal.aborted) break;
              const knownBounds = autoCropMargins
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
            }

            const isLastPage = isLandscapeSpread
              ? chartPageIndex + 2 >= resolvedPages.length
              : chartPageIndex + 1 >= resolvedPages.length;
            if (
              isLastPage &&
              nextChartPrefetch &&
              nextChartPrefetch.pages.length > 0 &&
              !signal.aborted
            ) {
              const nextIsSpread = isLandscape && nextChartPrefetch.pages.length >= 2;
              const nextTargetW = nextIsSpread ? Math.max(100, availW / 2) : availW;
              const nextBucket = makeQuantizedBucket(nextTargetW, targetPageH, effectiveDpr);
              const pagesToPreRender = nextIsSpread
                ? [nextChartPrefetch.pages[0], nextChartPrefetch.pages[1]]
                : [nextChartPrefetch.pages[0]];
              const missingNext = pagesToPreRender.filter(
                (p) =>
                  !sharedPageCache.has(PageCache.createKey(nextChartPrefetch.pdfId, p, nextBucket)),
              );
              if (missingNext.length > 0) {
                if (nextChartPrefetch.pdfId !== currentPdfFile.id) {
                  const ok = await delayWithAbort(200, signal);
                  if (!ok) return;
                }
                const nextHandle =
                  nextChartPrefetch.pdfId === currentPdfFile.id
                    ? handle
                    : await sharedDocCache.getOrOpenBlob(
                        nextChartPrefetch.pdfId,
                        () => blobStore.getBlob(nextChartPrefetch.pdfId),
                        () => blobStore.get(nextChartPrefetch.pdfId),
                        signal,
                      );
                for (const p of missingNext) {
                  if (signal.aborted) break;
                  const pKey = PageCache.createKey(nextChartPrefetch.pdfId, p, nextBucket);
                  if (sharedPageCache.has(pKey)) continue;
                  const dims = await nextHandle.getPageDimensions(p);
                  if (signal.aborted) break;
                  const knownBounds = autoCropMargins
                    ? (contentBoundsCache.get(`${nextChartPrefetch.pdfId}:${p}`) ?? null)
                    : null;
                  const scale = computeSafeRenderScale(
                    dims,
                    nextTargetW,
                    targetPageH,
                    effectiveDpr,
                    knownBounds,
                  );
                  await renderPageToOffscreenAndCache(nextHandle, p, scale, signal, pKey);
                }
              }
            }
          } catch {
            // Non-fatal background pre-render error
          }
        })();
      } catch (err: unknown) {
        if (!isEffectActive || signal.aborted) return;
        if (isExternalPdfCancelError(err) && attempt === 0) {
          await sharedDocCache.evict(currentPdfFile.id);
          if (!isEffectActive || signal.aborted) return;
          return renderDocument(1);
        }
        if (canvas1Ref.current) clearCanvas(canvas1Ref.current);
        if (canvas2Ref.current) clearCanvas(canvas2Ref.current);
        setErrorMsg(err instanceof Error ? err.message : 'Error rendering PDF');
      }
    };

    void renderDocument();
    return () => {
      isEffectActive = false;
      abortController.abort();
    };
  }, [
    currentChart,
    isTransposableChart,
    currentPdfFile,
    resolvedPages,
    chartPageIndex,
    isLandscape,
    isLandscapeSpread,
    landscapeSpreadStep,
    page1Num,
    page2Num,
    containerSize.width,
    containerSize.height,
    isPlaceholder,
    isSectionLanding,
    autoCropMargins,
    nextChartPrefetch,
  ]);

  // Debounced vector-sharp post-zoom re-render (> 1.15x) & instant 1x restore on zoom reset
  useEffect(() => {
    if (isTransposableChart || isSectionLanding || isPlaceholder || !currentPdfFile) return;

    const availW = Math.max(100, containerSize.width);
    const availH = Math.max(100, containerSize.height);
    const targetPageW = isLandscapeSpread ? Math.max(100, availW / 2) : availW;
    const targetPageH = availH;
    const effectiveDpr = Math.min(
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      2,
    );

    if (zoom <= 1.15) {
      if (isZoomUpgradedRef.current) {
        const bucket = makeQuantizedBucket(targetPageW, targetPageH, effectiveDpr);
        const restore = (pageNum: number | undefined, target: HTMLCanvasElement | null) => {
          if (pageNum === undefined || !target) return;
          const cached = sharedPageCache.get(
            PageCache.createKey(currentPdfFile.id, pageNum, bucket),
          );
          if (cached && cached.width > 0 && cached.height > 0) {
            const bounds = getOrDetectContentBounds(
              currentPdfFile.id,
              pageNum,
              cached,
              autoCropMargins,
            );
            blitCroppedCanvas(cached, target, bounds);
            applyCanvasSizing(target, targetPageW, targetPageH);
          }
        };
        restore(page1Num, canvas1Ref.current);
        if (isLandscapeSpread) restore(page2Num, canvas2Ref.current);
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
            const knownBounds = autoCropMargins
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
                autoCropMargins,
              );
              blitCroppedCanvas(offscreen, targetCanvas, bounds);
              applyCanvasSizing(targetCanvas, targetPageW, targetPageH);
              isZoomUpgradedRef.current = true;
            } finally {
              offscreen.width = 0;
              offscreen.height = 0;
            }
          };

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
    isTransposableChart,
    isSectionLanding,
    isPlaceholder,
    currentPdfFile,
    page1Num,
    page2Num,
    isLandscapeSpread,
    containerSize.width,
    containerSize.height,
    autoCropMargins,
  ]);

  const zoomStyle =
    zoom === 1 && pan.x === 0 && pan.y === 0
      ? undefined
      : {
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          transformOrigin: 'center center',
        };

  const isPdfSheetView =
    !isSectionLanding && !isPlaceholder && !isTransposableChart && !isMissingPdf && !errorMsg;

  return (
    <div
      ref={viewportRef}
      onClick={onContainerClick}
      className={`${styles.stageCanvasArea} ${styles.stageCanvasAreaPaged} ${
        isPdfSheetView ? styles.stageCanvasAreaSheet : ''
      }`}
    >
      {isSectionLanding && currentItem?.kind === 'section' ? (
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
              onClick={onGoToPrev}
              disabled={!canGoPrev}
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
              disabled={!canGoNext}
              data-testid="intermission-continue"
              aria-label="Continue to next item"
            >
              Continue
              <IconChevronRight size={18} />
            </button>
          </div>
        </div>
      ) : isPlaceholder && currentItem?.kind === 'placeholder' ? (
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
      ) : isChordChart && currentChart?.chordChart ? (
        <div className={styles.chordChartStageWrapper} data-testid="stage-chord-chart-view">
          <ChordChartCanvas
            title={currentSong?.title ?? currentChart.label ?? 'Chord Chart'}
            composer={currentSong?.composer}
            chordChart={currentChart.chordChart}
            originalKey={currentChart.key}
            targetConcertKey={chordConcertKey}
            activeInstrument={chordInstrument}
            note={chordNote}
            tempo={chordTempo}
          />
        </div>
      ) : isMusicXmlChart && currentChart?.musicXmlChart ? (
        <div className={styles.chordChartStageWrapper} data-testid="stage-musicxml-chart-view">
          <MusicXmlCanvas
            title={currentSong?.title ?? currentChart.label ?? 'Lead Sheet'}
            composer={currentSong?.composer}
            musicXmlChart={currentChart.musicXmlChart}
            originalKey={currentChart.key}
            targetConcertKey={chordConcertKey}
            activeInstrument={chordInstrument}
            engineId={settingsSignal.value.musicXmlEngine ?? 'osmd'}
            avoidDoubleAccidentals={settingsSignal.value.musicXmlAvoidDoubleAccidentals ?? true}
            octaveShift={currentChart.musicXmlChart.octaveShift}
            clef={currentChart.musicXmlChart.clef}
            showLyrics={currentChart.musicXmlChart.showLyrics}
            note={chordNote}
            tempo={chordTempo}
          />
        </div>
      ) : isMissingPdf ? (
        <div className={styles.missingPdfCard} data-testid="missing-pdf-card">
          <div className={styles.missingPdfBadge}>Missing PDF</div>
          <h1 className={styles.missingPdfTitle}>
            {currentSong?.title ?? currentChart?.label ?? 'Chart'}
          </h1>
          {missingPdfFilename && (
            <div className={styles.missingPdfFilename}>{missingPdfFilename}</div>
          )}
          <p className={styles.missingPdfHint}>
            This chart&apos;s PDF scan is not available on this device.
          </p>
        </div>
      ) : errorMsg ? (
        <div className={styles.emptyStateMessage}>{errorMsg}</div>
      ) : (
        <div className={styles.zoomPanWrapper} style={zoomStyle} data-testid="zoom-pan-wrapper">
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
      )}
    </div>
  );
}
