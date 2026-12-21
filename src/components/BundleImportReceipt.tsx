import type { ImportBundleResult } from '../services/bundleService';
import styles from './BundleImportReceipt.module.css';
import { IconCheck, IconChevronLeft, IconChevronRight } from './Icons';

const RECEIPT_TITLES: Record<ImportBundleResult['bundleKind'], string> = {
  'full-backup': 'Full Library backup imported',
  project: 'Project bundle imported',
  books: 'Book bundle imported',
  'setlist-sync': 'Setlist Sync imported',
  'setlist-packet': 'Compact Gig Packet imported',
};

export interface ProductionRestoreReceipt {
  written: number;
  reused: number;
  missing?: number;
  bundleLabel?: string;
  primarySetlistId?: string;
}

export type BundleImportReceiptResult = ImportBundleResult | ProductionRestoreReceipt;

function isProductionRestoreReceipt(
  result: BundleImportReceiptResult,
): result is ProductionRestoreReceipt {
  return 'written' in result && 'reused' in result;
}

export interface BundleImportReceiptProps {
  result: BundleImportReceiptResult;
  testId: string;
  className?: string;
  onDone?: () => void;
  doneLabel?: string;
  doneTestId?: string;
  onOpenSetlist?: (setlistId: string) => void;
  openSetlistTestId?: string;
}

function pluralize(count: number, singular: string): string {
  return `${singular}${count === 1 ? '' : 's'}`;
}

export function BundleImportReceipt({
  result,
  testId,
  className,
  onDone,
  doneLabel = 'Done',
  doneTestId,
  onOpenSetlist,
  openSetlistTestId,
}: BundleImportReceiptProps) {
  const restore = isProductionRestoreReceipt(result);
  const writtenCount = restore ? result.written : (result.writtenPdfCount ?? result.importedBlobs);
  const skippedCount = restore ? result.reused : (result.skippedPdfCount ?? result.skippedBlobs);
  const writtenNoun = restore
    ? 'PDFs'
    : result.writtenPdfCount === undefined
      ? pluralize(writtenCount, 'blob')
      : pluralize(writtenCount, 'PDF');
  const skippedNoun = restore
    ? 'PDFs'
    : result.skippedPdfCount === undefined
      ? pluralize(skippedCount, 'blob')
      : pluralize(skippedCount, 'PDF');
  const title = restore
    ? result.bundleLabel?.trim()
      ? `${result.bundleLabel.trim()} restored.`
      : 'Backup restored.'
    : RECEIPT_TITLES[result.bundleKind];
  const bundleLabel = restore ? undefined : result.bundleLabel;
  const primarySetlistId =
    !restore && result.bundleKind === 'full-backup' ? undefined : result.primarySetlistId;
  const showOpenSetlist = Boolean(primarySetlistId && onOpenSetlist);
  const showBundleLabel =
    !restore && (result.bundleKind !== 'full-backup' || result.bundleLabel !== 'Full Library');
  const missingCount = restore ? (result.missing ?? 0) : result.missingPdfCount;

  return (
    <section
      className={`${styles.receipt}${className ? ` ${className}` : ''}`}
      data-testid={testId}
      aria-labelledby={`${testId}-title`}
    >
      <div role="status" className={styles.receipt}>
        <div className={styles.headingRow}>
          <IconCheck size={18} className={styles.successIcon} />
          <div className={styles.headingCopy}>
            <h3 id={`${testId}-title`} className={styles.title}>
              {title}
            </h3>
            {showBundleLabel && <p className={styles.bundleLabel}>{bundleLabel}</p>}
          </div>
        </div>

        <ul
          className={styles.counts}
          aria-label="Import totals"
          data-testid="bundle-receipt-counts"
        >
          {restore ? (
            <>
              <li>
                <strong>{writtenCount.toLocaleString()}</strong> {writtenNoun} written,
              </li>{' '}
              <li>
                <strong>{skippedCount.toLocaleString()}</strong> {skippedNoun} reused.
              </li>
            </>
          ) : (
            <>
              <li>
                <strong>{writtenCount.toLocaleString()}</strong> {writtenNoun} written
              </li>
              <li>
                <strong>{skippedCount.toLocaleString()}</strong> {skippedNoun} skipped
              </li>
              <li>
                <strong>{result.mergedEntities.toLocaleString()}</strong>{' '}
                {pluralize(result.mergedEntities, 'record')} merged
              </li>
            </>
          )}
        </ul>

        {missingCount > 0 && (
          <aside className={styles.missingWarning} data-testid="missing-pdf-warning" role="note">
            <strong>
              {missingCount.toLocaleString()} referenced {pluralize(missingCount, 'PDF')}{' '}
              {missingCount === 1 ? 'is' : 'are'} not stored on this device.
            </strong>{' '}
            <p>
              Import a .gigbundle with the missing PDFs, or link the scans in Library to view them.
            </p>
          </aside>
        )}
      </div>

      {(onDone || showOpenSetlist) && (
        <div className={styles.actions}>
          {onDone && (
            <button
              type="button"
              className={showOpenSetlist ? styles.secondaryButton : styles.primaryButton}
              data-testid={doneTestId}
              onClick={onDone}
            >
              {doneLabel === 'Back to Library' && <IconChevronLeft size={16} />}
              {doneLabel}
            </button>
          )}
          {showOpenSetlist && primarySetlistId && (
            <button
              type="button"
              className={styles.primaryButton}
              data-testid={openSetlistTestId}
              onClick={() => onOpenSetlist?.(primarySetlistId)}
            >
              Open Setlist
              <IconChevronRight size={16} />
            </button>
          )}
        </div>
      )}
    </section>
  );
}
