import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  type TransferFields,
  type TransferTrace,
  transferErrorCode,
} from '../diagnostics/transferTrace';
import {
  BLOB_URL_REVOKE_DELAY_MS,
  computeStagingDurationMs,
  formatExportByteSize,
  type PreparedExport,
  STAGING_FLICKER_GUARD_MS,
  sharePreparedExport,
  triggerBlobDownload,
} from '../utils/exportDelivery';
import styles from './ExportDeliveryCard.module.css';
import { IconCheck, IconDownload, IconShare } from './Icons';

export interface ExportDeliveryCardProps {
  item: PreparedExport;
  className?: string;
  downloadFn?: (blob: Blob, filename: string) => void;
}

type DeliveryStatus = 'ready' | 'staging' | 'downloaded' | 'shared';

function isAbortError(err: unknown): boolean {
  try {
    if (err instanceof Error) return err.name === 'AbortError';
    if (typeof err === 'object' && err !== null) {
      return (err as { name?: unknown }).name === 'AbortError';
    }
  } catch {
    /* hostile values remain unknown */
  }
  return false;
}

function safeTraceEvent(
  trace: TransferTrace | undefined,
  phase: Parameters<TransferTrace['event']>[0],
  outcome: Parameters<TransferTrace['event']>[1],
  fields?: TransferFields,
): void {
  if (!trace) return;
  try {
    trace.event(phase, outcome, fields);
  } catch {
    /* diagnostics never disrupt export handoff */
  }
}

export function ExportDeliveryCard({ item, className, downloadFn }: ExportDeliveryCardProps) {
  const [status, setStatus] = useState<DeliveryStatus>(() =>
    item.autoDownloaded ? 'downloaded' : 'ready',
  );
  const [isSharing, setIsSharing] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [urlEntry, setUrlEntry] = useState<{ item: PreparedExport; url: string } | null>(null);

  const isSharingRef = useRef(false);
  const isStagingRef = useRef(false);
  const activeItemRef = useRef(item);
  const clickedUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    activeItemRef.current = item;
    isSharingRef.current = false;
    isStagingRef.current = false;
    setIsSharing(false);
    setShareError(null);
    setStatus(item.autoDownloaded ? 'downloaded' : 'ready');
  }, [item]);

  const showNativeAnchor =
    (!item.autoDownloaded && !item.canShare) ||
    (item.canShare && (!item.isAppleStandalone || shareError !== null));

  useLayoutEffect(() => {
    if (!showNativeAnchor) {
      setUrlEntry(null);
      return;
    }

    const url = URL.createObjectURL(item.blob);
    setUrlEntry({ item, url });

    return () => {
      if (clickedUrlsRef.current.has(url)) {
        window.setTimeout(() => {
          clickedUrlsRef.current.delete(url);
          URL.revokeObjectURL(url);
        }, BLOB_URL_REVOKE_DELAY_MS);
      } else {
        URL.revokeObjectURL(url);
      }
    };
  }, [item, showNativeAnchor]);

  // Auto-dismiss the iPadOS staging spinner when returning from the full-screen
  // "Open in…" / "Save to Files" sheet (ignoring any <1.5s initial menubar flicker),
  // with a size-scaled fallback timer so the loading state can never get stuck.
  useEffect(() => {
    if (status !== 'staging') {
      isStagingRef.current = false;
      return;
    }

    isStagingRef.current = true;
    const startedAt = Date.now();
    let sawAwayTransition = false;

    const settle = () => {
      isStagingRef.current = false;
      setStatus('downloaded');
    };

    const onVisibilityChange = () => {
      const elapsed = Date.now() - startedAt;
      if (document.visibilityState === 'hidden') {
        if (elapsed >= 400) {
          sawAwayTransition = true;
        }
        return;
      }
      if (
        document.visibilityState === 'visible' &&
        (sawAwayTransition || elapsed >= STAGING_FLICKER_GUARD_MS)
      ) {
        settle();
      }
    };

    const onWindowBlur = () => {
      if (Date.now() - startedAt >= 800) {
        sawAwayTransition = true;
      }
    };

    const onWindowFocus = () => {
      if (sawAwayTransition && Date.now() - startedAt >= STAGING_FLICKER_GUARD_MS) {
        settle();
      }
    };

    const fallbackTimer = window.setTimeout(settle, computeStagingDurationMs(item.sizeBytes));

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('pageshow', onWindowFocus);

    return () => {
      window.clearTimeout(fallbackTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('pageshow', onWindowFocus);
    };
  }, [status, item.sizeBytes]);

  const activeObjectUrl = urlEntry?.item === item ? urlEntry.url : null;

  const handleShare = async () => {
    if (isSharingRef.current) {
      return;
    }
    const targetItem = item;
    isSharingRef.current = true;
    setIsSharing(true);
    setShareError(null);

    try {
      const result = await sharePreparedExport(targetItem);
      if (activeItemRef.current !== targetItem) {
        return;
      }
      if (result === 'shared') {
        setStatus('shared');
      } else if (result === 'unsupported') {
        setShareError('Share sheet unavailable on this browser. Tap Download instead.');
      }
    } catch (err) {
      if (activeItemRef.current !== targetItem) {
        return;
      }
      setShareError(
        err instanceof Error ? err.message : 'Unable to open Share sheet. Tap Download instead.',
      );
    } finally {
      if (activeItemRef.current === targetItem) {
        isSharingRef.current = false;
        setIsSharing(false);
      }
    }
  };

  const handleNativeAnchorClick = (e: MouseEvent) => {
    if (isStagingRef.current) {
      e.preventDefault();
      return;
    }
    if (activeObjectUrl) {
      clickedUrlsRef.current.add(activeObjectUrl);
    }
    safeTraceEvent(item.trace, 'handoff', 'started', {
      delivery: 'download',
      handoff: 'requested',
    });
    safeTraceEvent(item.trace, 'handoff', 'ok', {
      delivery: 'download',
      handoff: 'unconfirmed',
    });
    if (item.isAppleStandalone || item.exceedsShareSizeLimit) {
      isStagingRef.current = true;
      setStatus('staging');
    } else {
      setStatus('downloaded');
    }
  };

  const handleAutoDownloadedAgain = () => {
    safeTraceEvent(item.trace, 'handoff', 'started', {
      delivery: 'download',
      handoff: 'requested',
    });
    try {
      (downloadFn ?? triggerBlobDownload)(item.blob, item.filename);
    } catch (err) {
      if (isAbortError(err)) {
        // Record interruption/cancellation without claiming the user dismissed a prompt.
        safeTraceEvent(item.trace, 'handoff', 'cancelled', { delivery: 'download' });
        return;
      }
      const code = transferErrorCode(err);
      safeTraceEvent(item.trace, 'handoff', 'error', {
        code,
        delivery: 'download',
        handoff: 'unavailable',
      });
      throw err;
    }
    safeTraceEvent(item.trace, 'handoff', 'ok', {
      delivery: 'download',
      handoff: 'unconfirmed',
    });
    setStatus('downloaded');
  };

  const sizeLabel = formatExportByteSize(item.sizeBytes);
  const isStaging = status === 'staging';

  let detailText: string | null = null;
  if (isStaging) {
    detailText = item.isAppleStandalone
      ? 'Keep HipFolio open — large files take several seconds before iPadOS opens the full-screen "Open in…" screen (then tap Save to Files).'
      : 'Keep HipFolio open — large files take several seconds while iPadOS prepares the download prompt.';
  } else if (item.exceedsShareSizeLimit && item.isAppleStandalone) {
    detailText =
      'Large file (> 50 MB) — expect a several-second delay after tapping Download before iPadOS shows its full-screen "Open in…" screen (or export fewer books at once for the instant Save to Files popover).';
  } else if (item.exceedsShareSizeLimit) {
    detailText =
      'Large file (> 50 MB) — expect a several-second delay after tapping Download while iPadOS prepares the file.';
  } else {
    detailText =
      item.detail ??
      (status === 'ready' && item.canShare ? 'Opens iPadOS Save to Files & AirDrop.' : null);
  }

  const isDone = status === 'downloaded' || status === 'shared';
  const rootClassName = [
    styles.card,
    isStaging ? styles.cardStaging : '',
    isDone ? styles.cardDone : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={rootClassName}
      data-testid={item.testId ?? 'export-delivery-card'}
      role="status"
      aria-live="polite"
      aria-busy={isStaging}
    >
      <div className={styles.row}>
        <div className={styles.header}>
          {isStaging ? (
            <span className={styles.spinner} aria-hidden="true" />
          ) : (
            <IconCheck size={16} className={styles.icon} />
          )}
          <div className={styles.copy}>
            <span className={styles.headline}>
              {status === 'ready' && item.canShare ? (
                <>
                  Ready to save: <strong>{item.filename}</strong> ({sizeLabel})
                </>
              ) : status === 'ready' ? (
                <>
                  Ready to download: <strong>{item.filename}</strong> ({sizeLabel})
                </>
              ) : isStaging ? (
                <>
                  Preparing file sheet: <strong>{item.filename}</strong> ({sizeLabel})…
                </>
              ) : status === 'shared' ? (
                <>
                  Handoff returned from share sheet: <strong>{item.filename}</strong> ({sizeLabel})
                </>
              ) : item.isAppleStandalone ? (
                <>
                  Handoff requested: <strong>{item.filename}</strong> ({sizeLabel})
                </>
              ) : (
                <>
                  Download requested: <strong>{item.filename}</strong> ({sizeLabel})
                </>
              )}
            </span>
            {detailText && <span className={styles.detail}>{detailText}</span>}
            {shareError && (
              <span className={styles.errorText} role="alert">
                {shareError}
              </span>
            )}
          </div>
        </div>

        <div className={styles.actions}>
          {item.canShare && (
            <button
              type="button"
              className={status === 'ready' ? styles.btnPrimary : styles.btnSecondary}
              data-testid="export-share-file-btn"
              disabled={isSharing}
              onClick={() => void handleShare()}
            >
              <IconShare size={15} />
              <span>{isSharing ? 'Opening…' : 'Save to Files…'}</span>
            </button>
          )}

          {showNativeAnchor && activeObjectUrl && (
            <a
              href={activeObjectUrl}
              download={item.filename}
              rel="noopener"
              aria-disabled={isStaging}
              className={[
                !item.canShare && status === 'ready' ? styles.btnPrimary : styles.btnSecondary,
                isStaging ? styles.btnBusy : '',
              ]
                .filter(Boolean)
                .join(' ')}
              data-testid="export-download-file-btn"
              onClick={handleNativeAnchorClick}
            >
              {isStaging ? (
                <span className={styles.btnSpinner} aria-hidden="true" />
              ) : (
                <IconDownload size={15} />
              )}
              <span>
                {isStaging ? 'Preparing…' : status === 'downloaded' ? 'Download Again' : 'Download'}
              </span>
            </a>
          )}

          {item.autoDownloaded && (
            <button
              type="button"
              className={styles.btnSecondary}
              data-testid="export-download-file-btn"
              onClick={handleAutoDownloadedAgain}
            >
              <IconDownload size={15} />
              <span>Download Again</span>
            </button>
          )}
        </div>
      </div>

      {isStaging && (
        <div
          className={styles.stagingTrack}
          data-testid="export-staging-progress"
          aria-hidden="true"
        >
          <div className={styles.stagingBar} />
        </div>
      )}
    </div>
  );
}
