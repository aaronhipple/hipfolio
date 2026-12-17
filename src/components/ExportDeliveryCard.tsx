import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  BLOB_URL_REVOKE_DELAY_MS,
  formatExportByteSize,
  type PreparedExport,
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

export function ExportDeliveryCard({ item, className, downloadFn }: ExportDeliveryCardProps) {
  const [status, setStatus] = useState<DeliveryStatus>(() =>
    item.autoDownloaded ? 'downloaded' : 'ready',
  );
  const [isSharing, setIsSharing] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [urlEntry, setUrlEntry] = useState<{ item: PreparedExport; url: string } | null>(null);

  const isSharingRef = useRef(false);
  const activeItemRef = useRef(item);
  const clickedUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    activeItemRef.current = item;
    isSharingRef.current = false;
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

  const handleNativeAnchorClick = () => {
    if (activeObjectUrl) {
      clickedUrlsRef.current.add(activeObjectUrl);
    }
    setStatus(item.isAppleStandalone ? 'staging' : 'downloaded');
  };

  const handleAutoDownloadedAgain = () => {
    (downloadFn ?? triggerBlobDownload)(item.blob, item.filename);
    setStatus('downloaded');
  };

  const sizeLabel = formatExportByteSize(item.sizeBytes);

  let detailText: string | null = null;
  if (status === 'staging') {
    detailText = 'Wait a few seconds for iPadOS’s "Open in…" sheet, then tap Save to Files.';
  } else if (item.exceedsShareSizeLimit && item.isAppleStandalone) {
    detailText =
      'Large archive (> 50 MB) — tap Download and wait a few seconds for iPadOS’s "Open in…" sheet, or export fewer books at once for the instant Save to Files popover.';
  } else if (item.exceedsShareSizeLimit) {
    detailText = 'Large archive (> 50 MB) — tap Download to stream directly to Files → Downloads.';
  } else {
    detailText =
      item.detail ??
      (status === 'ready' && item.canShare ? 'Opens iPadOS Save to Files & AirDrop.' : null);
  }

  const isDone = status === 'downloaded' || status === 'shared';
  const rootClassName = [styles.card, isDone ? styles.cardDone : '', className]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={rootClassName}
      data-testid={item.testId ?? 'export-delivery-card'}
      role="status"
    >
      <div className={styles.header}>
        <IconCheck size={16} className={styles.icon} />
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
            ) : status === 'staging' ? (
              <>
                Preparing file sheet: <strong>{item.filename}</strong> ({sizeLabel})…
              </>
            ) : status === 'shared' ? (
              <>
                Saved <strong>{item.filename}</strong> ({sizeLabel})
              </>
            ) : (
              <>
                Downloaded <strong>{item.filename}</strong> ({sizeLabel})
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
            className={
              !item.canShare && status === 'ready' ? styles.btnPrimary : styles.btnSecondary
            }
            data-testid="export-download-file-btn"
            onClick={handleNativeAnchorClick}
          >
            <IconDownload size={15} />
            <span>{status === 'downloaded' ? 'Download Again' : 'Download'}</span>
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
  );
}
