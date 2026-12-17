import { useEffect, useRef, useState } from 'preact/hooks';
import {
  formatExportByteSize,
  type PreparedExport,
  sharePreparedExport,
  triggerBlobDownload,
} from '../utils/exportDelivery';
import styles from './ExportDeliveryCard.module.css';
import { IconCheck, IconDownload, IconShare } from './Icons';

export interface ExportDeliveryCardProps {
  item: PreparedExport;
  downloadFn?: (blob: Blob, filename: string) => void;
}

type DeliveryStatus = 'ready' | 'downloaded' | 'shared';

export function ExportDeliveryCard({ item, downloadFn }: ExportDeliveryCardProps) {
  const [status, setStatus] = useState<DeliveryStatus>(() =>
    item.autoDownloaded ? 'downloaded' : 'ready',
  );
  const [isSharing, setIsSharing] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const isSharingRef = useRef(false);
  const activeItemRef = useRef(item);
  activeItemRef.current = item;

  useEffect(() => {
    setStatus(item.autoDownloaded ? 'downloaded' : 'ready');
    setIsSharing(false);
    isSharingRef.current = false;
    setShareError(null);
  }, [item]);

  const handleShare = () => {
    if (isSharingRef.current) return;
    isSharingRef.current = true;
    setIsSharing(true);
    setShareError(null);
    const targetItem = item;
    void sharePreparedExport(targetItem)
      .then((res) => {
        if (activeItemRef.current !== targetItem) return;
        if (res === 'shared') {
          setStatus('shared');
        }
      })
      .catch((err) => {
        if (activeItemRef.current !== targetItem) return;
        setShareError(err instanceof Error ? err.message : 'Unable to open share sheet.');
      })
      .finally(() => {
        if (activeItemRef.current !== targetItem) return;
        isSharingRef.current = false;
        setIsSharing(false);
      });
  };

  const handleDownload = () => {
    setShareError(null);
    (downloadFn ?? triggerBlobDownload)(item.blob, item.filename);
    setStatus('downloaded');
  };

  const sizeLabel = formatExportByteSize(item.sizeBytes);
  const showShareHint = status === 'ready' && item.canShare;
  const detailText =
    item.detail && showShareHint
      ? `${item.detail} · Use Save / Share for Files or AirDrop.`
      : item.detail
        ? item.detail
        : showShareHint
          ? 'Use Save / Share for Files or AirDrop.'
          : null;

  return (
    <div
      className={`${styles.card} ${status !== 'ready' ? styles.cardDone : ''}`}
      data-testid={item.testId ?? 'export-delivery-card'}
      role="status"
    >
      <div className={styles.header}>
        <IconCheck size={16} className={styles.icon} />
        <div className={styles.copy}>
          <span className={styles.headline}>
            {status === 'ready' && (
              <>
                Ready to save: <strong>{item.filename}</strong> ({sizeLabel})
              </>
            )}
            {status === 'downloaded' && (
              <>
                Downloaded <strong>{item.filename}</strong> ({sizeLabel})
              </>
            )}
            {status === 'shared' && (
              <>
                Saved / shared <strong>{item.filename}</strong> ({sizeLabel})
              </>
            )}
          </span>
          {detailText && <span className={styles.detail}>{detailText}</span>}
        </div>
      </div>

      {shareError && (
        <div className={styles.errorText} role="alert">
          {shareError}
        </div>
      )}

      <div className={styles.actions}>
        {item.canShare && (
          <button
            type="button"
            className={status === 'ready' ? styles.btnPrimary : styles.btnSecondary}
            data-testid="export-share-file-btn"
            disabled={isSharing}
            onClick={handleShare}
          >
            <IconShare size={15} />
            <span>{isSharing ? 'Sharing…' : 'Save / Share…'}</span>
          </button>
        )}
        <button
          type="button"
          className={status === 'ready' && !item.canShare ? styles.btnPrimary : styles.btnSecondary}
          data-testid="export-download-file-btn"
          onClick={handleDownload}
        >
          <IconDownload size={15} />
          <span>{status === 'ready' ? 'Download' : 'Download Again'}</span>
        </button>
      </div>
    </div>
  );
}
