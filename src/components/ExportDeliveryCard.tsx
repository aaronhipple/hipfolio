import { useEffect, useState } from 'preact/hooks';
import {
  formatExportByteSize,
  type PreparedExport,
  triggerBlobDownload,
} from '../utils/exportDelivery';
import styles from './ExportDeliveryCard.module.css';
import { IconCheck, IconDownload } from './Icons';

export interface ExportDeliveryCardProps {
  item: PreparedExport;
  className?: string;
  downloadFn?: (blob: Blob, filename: string) => void;
}

type DeliveryStatus = 'ready' | 'downloaded';

export function ExportDeliveryCard({ item, className, downloadFn }: ExportDeliveryCardProps) {
  const [status, setStatus] = useState<DeliveryStatus>(() =>
    item.autoDownloaded ? 'downloaded' : 'ready',
  );

  useEffect(() => {
    setStatus(item.autoDownloaded ? 'downloaded' : 'ready');
  }, [item]);

  const handleDownload = () => {
    (downloadFn ?? triggerBlobDownload)(item.blob, item.filename);
    setStatus('downloaded');
  };

  const sizeLabel = formatExportByteSize(item.sizeBytes);
  const detailText =
    item.detail ?? (status === 'ready' ? 'Tap Download to save to Files → Downloads.' : null);

  const rootClassName = [styles.card, status === 'downloaded' ? styles.cardDone : '', className]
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
            {status === 'ready' ? (
              <>
                Ready to download: <strong>{item.filename}</strong> ({sizeLabel})
              </>
            ) : (
              <>
                Downloaded <strong>{item.filename}</strong> ({sizeLabel})
              </>
            )}
          </span>
          {detailText && <span className={styles.detail}>{detailText}</span>}
        </div>
      </div>

      <button
        type="button"
        className={status === 'ready' ? styles.btnPrimary : styles.btnSecondary}
        data-testid="export-download-file-btn"
        onClick={handleDownload}
      >
        <IconDownload size={15} />
        <span>{status === 'ready' ? 'Download' : 'Download Again'}</span>
      </button>
    </div>
  );
}
