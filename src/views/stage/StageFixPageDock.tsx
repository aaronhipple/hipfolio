import type { JSX } from 'preact';
import styles from '../StageReaderView.module.css';

export interface StageFixPageDockProps {
  songTitle: string;
  bookPage: number;
  hasBookPage: boolean;
  previewStartPage: number;
  maxPdfPage: number;
  onNudge: (step: number) => void;
  onFixEntireBook: () => void;
  onFixFromHere: () => void;
  onFixSongOnly: () => void;
  onMarkMissing: () => void;
  onCancel: () => void;
}

export function StageFixPageDock({
  songTitle,
  bookPage,
  hasBookPage,
  previewStartPage,
  maxPdfPage,
  onNudge,
  onFixEntireBook,
  onFixFromHere,
  onFixSongOnly,
  onMarkMissing,
  onCancel,
}: StageFixPageDockProps): JSX.Element {
  const offset = previewStartPage - bookPage;
  const formattedOffset = `${offset >= 0 ? '+' : ''}${offset}`;
  const atMin = previewStartPage <= 1;
  const atMax = previewStartPage >= maxPdfPage;

  return (
    <div
      className={styles.fixPageDock}
      data-testid="fix-page-dock"
      data-interactive="true"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onCancel();
        }
      }}
      role="dialog"
      aria-label="Fix Page Offset"
    >
      <div className={styles.fixPageTopRow}>
        <div className={styles.fixPageHeaderText}>
          <div className={styles.fixPageSongTitle} data-testid="fix-page-song-title">
            {songTitle}
          </div>
          <div className={styles.fixPageStatus} data-testid="fix-page-status">
            Book p. {bookPage} → PDF p. {previewStartPage} (offset {formattedOffset})
          </div>
        </div>

        <div className={styles.fixPageNudgeGroup}>
          <button
            type="button"
            className={styles.fixPageNudgeBtn}
            onClick={() => onNudge(-10)}
            disabled={atMin}
            data-testid="fix-page-minus-10"
            aria-label="Back 10 PDF pages"
          >
            -10
          </button>
          <button
            type="button"
            className={styles.fixPageNudgeBtn}
            onClick={() => onNudge(-1)}
            disabled={atMin}
            data-testid="fix-page-minus-1"
            aria-label="Back 1 PDF page"
          >
            -1
          </button>
          <button
            type="button"
            className={styles.fixPageNudgeBtn}
            onClick={() => onNudge(1)}
            disabled={atMax}
            data-testid="fix-page-plus-1"
            aria-label="Forward 1 PDF page"
          >
            +1
          </button>
          <button
            type="button"
            className={styles.fixPageNudgeBtn}
            onClick={() => onNudge(10)}
            disabled={atMax}
            data-testid="fix-page-plus-10"
            aria-label="Forward 10 PDF pages"
          >
            +10
          </button>
        </div>
      </div>

      <div className={styles.fixPageScopeRow}>
        <button
          type="button"
          className={styles.fixPagePrimaryBtn}
          onClick={onFixEntireBook}
          data-testid="fix-page-entire-book"
        >
          Entire Book ({formattedOffset})
        </button>
        <button
          type="button"
          className={styles.fixPageScopeBtn}
          onClick={onFixFromHere}
          data-testid="fix-page-from-here"
        >
          This Song &amp; After
        </button>
        <button
          type="button"
          className={styles.fixPageScopeBtn}
          onClick={onFixSongOnly}
          data-testid="fix-page-song-only"
        >
          This Song Only
        </button>
        {hasBookPage && (
          <button
            type="button"
            className={styles.fixPageMissingBtn}
            onClick={onMarkMissing}
            data-testid="fix-page-mark-missing"
          >
            Missing in PDF
          </button>
        )}
        <button
          type="button"
          className={styles.fixPageCancelBtn}
          onClick={onCancel}
          data-testid="fix-page-cancel"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
