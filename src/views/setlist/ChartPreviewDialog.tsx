import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconChevronLeft, IconChevronRight, IconX } from '../../components/Icons';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../../engine/bookPageResolver';
import { resolveChartPdfPages } from '../../engine/pageResolver';
import { sharedDocCache } from '../../pdf/docCache';
import {
  chartsSignal,
  pdfFilesSignal,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../../state/appState';
import { blobStore } from '../../storage/blobStore';
import { StagePagedViewport } from '../stage/StagePagedViewport';
import { resolvePagedStep } from '../stage/stageStepModel';
import styles from './ChartPreviewDialog.module.css';
import { TRANSPOSITION_LABELS } from './setlistModel';

export interface ChartPreviewTarget {
  chartId: string;
  title: string;
  source: string;
  setlistId: string;
  setlistName: string;
  trigger: HTMLButtonElement;
}

interface ChartPreviewDialogProps {
  target: ChartPreviewTarget;
  saving: boolean;
  focusFallback: () => void;
  onClose: () => void;
  onAdd: () => Promise<string | null>;
}

const DEFAULT_KEY = { pitchClass: 0, display: 'C', quality: 'maj' } as const;
const NO_PAN = { x: 0, y: 0 };
const landscape = () => window.innerWidth >= window.innerHeight;

type PdfPreviewState =
  | { state: 'loading' | 'missing' | 'storage-error' | 'open-error' }
  | { state: 'ready'; numPages: number };

function usePdfPreviewState(pdfId: string | undefined): PdfPreviewState {
  const [result, setResult] = useState<{ id: string; preview: PdfPreviewState }>();
  useEffect(() => {
    if (!pdfId) return;
    const controller = new AbortController();
    const publish = (preview: PdfPreviewState) => {
      if (!controller.signal.aborted) setResult({ id: pdfId, preview });
    };
    void blobStore.has(pdfId).then(
      async (available) => {
        if (controller.signal.aborted) return;
        if (!available) {
          publish({ state: 'missing' });
          return;
        }
        try {
          // Stage uses the same cache. Use the scan's actual length, not imported metadata.
          const handle = await sharedDocCache.getOrOpenBlob(
            pdfId,
            () => blobStore.getBlob(pdfId),
            () => blobStore.get(pdfId),
            controller.signal,
          );
          publish({ state: 'ready', numPages: handle.pageCount });
        } catch {
          publish({ state: 'open-error' });
        }
      },
      () => publish({ state: 'storage-error' }),
    );
    return () => controller.abort();
  }, [pdfId]);
  return pdfId && result?.id === pdfId ? result.preview : { state: 'loading' };
}

export function ChartPreviewDialog({
  target,
  saving,
  focusFallback,
  onClose,
  onAdd,
}: ChartPreviewDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [isLandscape, setIsLandscape] = useState(landscape);

  const chart = chartsSignal.value.find(({ id }) => id === target.chartId);
  const song = songsSignal.value.find(({ id }) => id === chart?.songId);
  const destination = setlistsSignal.value.find(({ id }) => id === target.setlistId);
  const pdfFiles = pdfFilesSignal.value;
  const { activeInstrument, autoCropMargins, landscapeSpreadStep } = settingsSignal.value;
  const pdf =
    chart && !chart.chordChart
      ? ((chart.bookId ? resolveActiveBookPdf(chart.bookId, pdfFiles, activeInstrument) : null) ??
        pdfFiles.find(({ id }) => id === chart.pdfId))
      : undefined;
  const missingBookPage = !!(chart?.bookId && pdf && isBookPageMissingInPdf(chart.bookPage, pdf));
  // Check for local bytes before opening, even if the renderer already has a warm handle.
  const pdfPreview = usePdfPreviewState(pdf?.id);
  const numPages = pdfPreview.state === 'ready' ? pdfPreview.numPages || pdf?.pageCount || 0 : 0;
  const { pages, omittedPages } = useMemo(() => {
    if (!chart || !pdf || missingBookPage || !numPages) return { pages: [], omittedPages: 0 };
    const resolved = resolveChartPdfPages(chart, pdf, {
      targetKey: chart.key,
      activeInstrument: pdf.writtenFor ?? chart.writtenFor ?? activeInstrument,
    });
    // Keep the resolved page numbers and their order, including noncontiguous page lists.
    const pages = resolved.filter((page) => page >= 1 && page <= numPages);
    return { pages, omittedPages: resolved.length - pages.length };
  }, [chart, pdf, activeInstrument, missingBookPage, numPages]);
  const pageCount = pages.length;
  const spread = isLandscape && pageCount > 1;
  const currentPage = Math.min(pageIndex, Math.max(0, pageCount - (spread ? 2 : 1)));
  const step = (direction: 'prev' | 'next') =>
    resolvePagedStep({
      direction,
      isLandscape,
      resolvedPageCount: pageCount,
      chartPageIndex: currentPage,
      landscapeSpreadStep,
      isCardOrChord: pageCount === 0,
    });
  const prev = step('prev');
  const next = step('next');
  const turn = (result: ReturnType<typeof resolvePagedStep>) => {
    if (result.kind === 'page') setPageIndex(result.pageIndex);
  };

  useEffect(() => {
    const syncOrientation = () => setIsLandscape(landscape());
    window.addEventListener('resize', syncOrientation);
    return () => window.removeEventListener('resize', syncOrientation);
  }, []);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', ''); // DOM test environments without native dialog support.
    titleRef.current?.focus();
    return () => {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
      queueMicrotask(() => {
        if (target.trigger.isConnected) target.trigger.focus({ preventScroll: true });
        else focusFallback();
      });
    };
  }, [target, focusFallback]);

  const title = song?.title || target.title;
  const key = chart?.chordChart?.preferredKey ?? chart?.key;
  const instrument = chart?.chordChart ? activeInstrument : (pdf?.writtenFor ?? chart?.writtenFor);
  const metadata = [
    ...new Set([
      chart?.chordChart ? 'Chord chart' : 'PDF',
      target.source,
      key && `Key: ${key.display}`,
      instrument && `Part: ${TRANSPOSITION_LABELS[instrument]}`,
      chart?.label,
      pdf?.filename,
    ]),
  ]
    .filter(Boolean)
    .join(' · ');
  const failure = saveError ?? (!destination ? 'This setlist no longer exists.' : null);

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Tab' && (event.altKey || event.ctrlKey || event.metaKey)) return;
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          onClose();
        } else if (event.key === 'Tab') {
          const controls = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled), [tabindex="0"]',
            ),
          );
          const focused = document.activeElement;
          const index = focused instanceof HTMLElement ? controls.indexOf(focused) : -1;
          event.preventDefault();
          (event.shiftKey
            ? (controls[index - 1] ?? controls.at(-1))
            : (controls[index + 1] ?? controls[0])
          )?.focus();
        } else if (pageCount && !event.altKey && !event.ctrlKey && !event.metaKey) {
          if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
            event.preventDefault();
            turn(prev);
          } else if (event.key === 'ArrowRight' || event.key === 'PageDown') {
            event.preventDefault();
            turn(next);
          }
        }
      }}
    >
      <header className={styles.header}>
        <div className={styles.heading}>
          <h2 id={titleId} ref={titleRef} tabIndex={-1}>
            Preview: {title}
          </h2>
          <p id={descriptionId} title={metadata}>
            {metadata}
          </p>
        </div>
        <button
          type="button"
          className={styles.control}
          aria-label="Close preview"
          aria-disabled={saving}
          onClick={onClose}
        >
          <IconX size={20} />
        </button>
      </header>

      <div
        className={`${styles.viewport} ${chart?.chordChart ? styles.chordViewport : ''}`}
        role={chart?.chordChart ? 'region' : undefined}
        aria-label={chart?.chordChart ? 'Chord chart' : undefined}
        tabIndex={chart?.chordChart ? 0 : undefined}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          touchStart.current =
            pageCount > 1 && event.touches.length === 1
              ? { x: touch.clientX, y: touch.clientY }
              : null;
        }}
        onTouchCancel={() => {
          touchStart.current = null;
        }}
        onTouchEnd={(event) => {
          const start = touchStart.current;
          touchStart.current = null;
          const touch = event.changedTouches[0];
          if (!start || !touch || event.touches.length) return;
          const dx = touch.clientX - start.x;
          const dy = touch.clientY - start.y;
          if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy)) turn(dx < 0 ? next : prev);
        }}
      >
        {!chart ? (
          <p className={styles.message} role="status">
            This chart no longer exists in your library.
          </p>
        ) : pdf && pdfPreview.state === 'loading' ? (
          <p className={styles.message} role="status">
            Loading PDF…
          </p>
        ) : pdfPreview.state === 'storage-error' || pdfPreview.state === 'open-error' ? (
          <p className={styles.message} role="alert">
            {pdfPreview.state === 'storage-error'
              ? 'Could not check the local PDF file.'
              : 'The local PDF could not be opened for preview.'}
          </p>
        ) : pdfPreview.state === 'ready' && pageCount === 0 ? (
          <p className={styles.message} role="status">
            {missingBookPage
              ? 'This chart is marked missing from the linked scan.'
              : omittedPages
                ? 'The chart’s page references are outside this PDF.'
                : 'No PDF pages are mapped to this chart.'}
          </p>
        ) : (
          <StagePagedViewport
            key={pdf?.id ?? chart.id}
            isSectionLanding={false}
            currentChart={chart}
            currentSong={song}
            currentPdfFile={pdfPreview.state === 'ready' ? pdf : null}
            missingPdfFilename={pdf?.filename}
            resolvedPages={pages}
            chartPageIndex={currentPage}
            isLandscape={isLandscape}
            landscapeSpreadStep={landscapeSpreadStep}
            autoCropMargins={autoCropMargins ?? false}
            chordConcertKey={key ?? DEFAULT_KEY}
            chordInstrument={activeInstrument}
            canGoPrev={prev.kind === 'page'}
            canGoNext={next.kind === 'page'}
            onGoToPrev={() => turn(prev)}
            onGoToNext={() => turn(next)}
            zoom={1}
            pan={NO_PAN}
          />
        )}
      </div>

      {pageCount > 0 && omittedPages > 0 && (
        <p className={styles.pageWarning} role="status">
          {omittedPages === 1 ? '1 chart page is' : `${omittedPages} chart pages are`} outside this
          PDF and not shown.
        </p>
      )}
      {failure && (
        <p className={styles.error} role="alert">
          {failure}
        </p>
      )}
      <footer className={styles.footer}>
        {pageCount > 0 && (
          <div className={styles.pages}>
            <button
              type="button"
              className={styles.control}
              aria-label="Previous page"
              aria-disabled={prev.kind !== 'page'}
              onClick={() => turn(prev)}
            >
              <IconChevronLeft size={20} />
            </button>
            <span role="status">
              {spread ? `Pages ${currentPage + 1}–${currentPage + 2}` : `Page ${currentPage + 1}`}{' '}
              of {pageCount}
            </span>
            <button
              type="button"
              className={styles.control}
              aria-label="Next page"
              aria-disabled={next.kind !== 'page'}
              onClick={() => turn(next)}
            >
              <IconChevronRight size={20} />
            </button>
          </div>
        )}
        <div className={styles.destination}>
          <span title={destination?.name ?? target.setlistName}>
            To: {destination?.name ?? target.setlistName}
          </span>
          <button
            type="button"
            className={`${styles.control} ${styles.add}`}
            aria-disabled={saving || !chart || !destination}
            onClick={async () => {
              if (saving || !chart || !destination) return;
              setSaveError(null);
              const error = await onAdd();
              if (error && dialogRef.current) setSaveError(error);
            }}
          >
            {saving ? 'Adding…' : 'Add to Setlist'}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
