import type { BundleKind } from '../model/types';
import type { BundleInspection } from '../services/bundleService';
import styles from './BundleImportPreview.module.css';

export interface BundleKindMeta {
  badge: string;
  actionLabel: string;
  tone: 'packet' | 'sync' | 'library';
  description: string;
}

export function getBundleKindMeta(kind: BundleKind): BundleKindMeta {
  switch (kind) {
    case 'setlist-packet':
      return {
        badge: 'Compact Gig Packet',
        actionLabel: 'Import Gig Packet',
        tone: 'packet',
        description:
          'Self-contained gig packet. Its PDF will be stored under Setlist Packets (separate from your main library) and can be removed in 1 click when you delete the setlist.',
      };
    case 'setlist-sync':
      return {
        badge: 'Setlist Sync',
        actionLabel: 'Import Setlist Sync',
        tone: 'sync',
        description:
          'Lightweight setlist metadata that links directly into books and PDFs already on this device.',
      };
    case 'project':
      return {
        badge: 'Project Bundle',
        actionLabel: 'Import Project Bundle',
        tone: 'library',
        description:
          'Merges this project, its books, charts, and setlists non-destructively into your library.',
      };
    case 'books':
      return {
        badge: 'Book Bundle',
        actionLabel: 'Import Books',
        tone: 'library',
        description:
          'Merges book indexes and PDF scans non-destructively without touching your projects or settings.',
      };
    case 'full-backup':
      return {
        badge: 'Full Library Backup',
        actionLabel: 'Import Full Backup',
        tone: 'library',
        description:
          'Non-destructive merge of all books, charts, projects, setlists, and calibrations. Identical PDFs are deduplicated automatically.',
      };
  }
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface BundleImportPreviewProps {
  filename: string;
  inspection: BundleInspection;
  /** Omit when progress is shown outside this preview. */
  isImporting?: boolean;
  progressMessage?: string;
  confirmTestId?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export function BundleImportPreview({
  filename,
  inspection,
  isImporting,
  progressMessage,
  confirmTestId = 'bundle-preview-confirm-btn',
  onCancel,
  onConfirm,
}: BundleImportPreviewProps) {
  const meta = getBundleKindMeta(inspection.bundleKind);
  const exportedDate = new Date(inspection.exportedAt).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

  const statChips: string[] = [];
  if (inspection.counts.setlists > 0) {
    statChips.push(
      `${inspection.counts.setlists} ${inspection.counts.setlists === 1 ? 'setlist' : 'setlists'}`,
    );
  }
  if (inspection.counts.books > 0) {
    statChips.push(
      `${inspection.counts.books} ${inspection.counts.books === 1 ? 'book' : 'books'}`,
    );
  }
  if (inspection.counts.projects > 0) {
    statChips.push(
      `${inspection.counts.projects} ${inspection.counts.projects === 1 ? 'project' : 'projects'}`,
    );
  }
  if (inspection.counts.charts > 0) {
    statChips.push(
      `${inspection.counts.charts.toLocaleString()} ${inspection.counts.charts === 1 ? 'chart' : 'charts'}`,
    );
  }
  if (inspection.counts.chordCharts > 0) {
    statChips.push(
      `${inspection.counts.chordCharts} live ${inspection.counts.chordCharts === 1 ? 'chord chart' : 'chord charts'}`,
    );
  }
  if (inspection.embeddedBlobCount > 0) {
    const sizeText = formatBytes(inspection.embeddedBlobBytes);
    statChips.push(
      `${inspection.embeddedBlobCount} embedded ${inspection.embeddedBlobCount === 1 ? 'PDF' : 'PDFs'}${sizeText ? ` (${sizeText})` : ''}`,
    );
  }

  return (
    <div className={styles.card} data-testid="bundle-import-preview">
      <div className={styles.headerRow}>
        <div className={styles.badgeGroup}>
          <span
            className={`${styles.kindBadge} ${
              meta.tone === 'packet'
                ? styles.badgePacket
                : meta.tone === 'sync'
                  ? styles.badgeSync
                  : styles.badgeLibrary
            }`}
            data-testid="bundle-kind-badge"
          >
            {meta.badge}
          </span>
          {inspection.instrument && (
            <span className={styles.hornBadge}>{inspection.instrument}</span>
          )}
          {!inspection.includesPdfBlobs && inspection.embeddedBlobCount === 0 && (
            <span className={styles.metaOnlyBadge}>Metadata Only</span>
          )}
        </div>
        <span className={styles.dateText}>Exported {exportedDate}</span>
      </div>

      <div className={styles.titleBlock}>
        <h3 className={styles.title} data-testid="bundle-preview-label">
          {inspection.bundleLabel}
        </h3>
        <div className={styles.filename}>{filename}</div>
      </div>

      {statChips.length > 0 && (
        <div className={styles.chipsRow}>
          {statChips.map((chip) => (
            <span key={chip} className={styles.statChip}>
              {chip}
            </span>
          ))}
        </div>
      )}

      <p className={styles.description}>{meta.description}</p>

      {/* Local PDF availability pre-flight (for metadata-only / sync bundles) */}
      {inspection.missingLocalPdfFilenames.length > 0 ? (
        <div className={styles.warningBox} data-testid="bundle-preview-missing-pdfs">
          <strong>
            {inspection.missingLocalPdfFilenames.length} referenced{' '}
            {inspection.missingLocalPdfFilenames.length === 1 ? 'PDF is' : 'PDFs are'} not stored on
            this device yet:
          </strong>{' '}
          {inspection.missingLocalPdfFilenames.slice(0, 4).join(', ')}
          {inspection.missingLocalPdfFilenames.length > 4
            ? ` +${inspection.missingLocalPdfFilenames.length - 4} more`
            : ''}
          . Those tunes will show a “PDF missing” badge until linked.
        </div>
      ) : inspection.matchedLocalPdfCount > 0 ? (
        <div className={styles.okBox} data-testid="bundle-preview-matched-pdfs">
          All {inspection.matchedLocalPdfCount} referenced{' '}
          {inspection.matchedLocalPdfCount === 1 ? 'PDF already exists' : 'PDFs already exist'} on
          this device.
        </div>
      ) : null}

      <div className={styles.actionsRow}>
        {isImporting !== undefined && (
          <p role="status" className={styles.progress}>
            {isImporting ? progressMessage || 'Importing…' : ''}
          </p>
        )}
        <div className={styles.buttons}>
          <button
            type="button"
            className={styles.cancelBtn}
            data-testid="bundle-preview-cancel-btn"
            disabled={isImporting}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.confirmBtn}
            data-testid={confirmTestId}
            disabled={isImporting}
            onClick={onConfirm}
          >
            {meta.actionLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
