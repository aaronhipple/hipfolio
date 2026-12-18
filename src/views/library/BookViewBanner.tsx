import { useEffect, useMemo, useState } from 'preact/hooks';
import { IconX } from '../../components/Icons';
import type { Book, PageAnchor, PdfFile } from '../../model/types';
import { clearBookProjectAssignments, deleteChordBook } from '../../services/integrityService';
import { chartsSignal, selectedBookId, selectedProjectId } from '../../state/appState';
import styles from '../LibraryView.module.css';
import { computeNudgedBookAnchors } from './bookCalibrationActions';
import type { LibraryBookSortMode } from './libraryConstants';
import { formatPageOffset, getPdfGlobalOffset } from './libraryModel';

export interface BookViewBannerProps {
  selectedBook: Book | null;
  activeBookPdf: PdfFile | null;
  isSelectedBookChordBook: boolean;
  bookChartCount: number;
  bookSortMode: LibraryBookSortMode;
  onBookSortModeChange: (mode: LibraryBookSortMode) => void;
  showMissing: boolean;
  onShowMissingChange: (show: boolean) => void;
  isSavingOffset: boolean;
  onSaveBookAnchors: (nextAnchors: PageAnchor[]) => Promise<void>;
  onRestoreMissingPage: (bookPage: number) => Promise<void>;
  onOpenBookManager: () => void;
  showToast: (message: string) => void;
}

export function BookViewBanner({
  selectedBook,
  activeBookPdf,
  isSelectedBookChordBook,
  bookChartCount,
  bookSortMode,
  onBookSortModeChange,
  showMissing,
  onShowMissingChange,
  isSavingOffset,
  onSaveBookAnchors,
  onRestoreMissingPage,
  onOpenBookManager,
  showToast,
}: BookViewBannerProps) {
  const [isAnchorsOpen, setIsAnchorsOpen] = useState(false);
  const [anchorBookPageInput, setAnchorBookPageInput] = useState('');
  const [anchorPdfPageInput, setAnchorPdfPageInput] = useState('');
  const [isClearingBookProjects, setIsClearingBookProjects] = useState(false);
  const [isConfirmingDeleteChordBook, setIsConfirmingDeleteChordBook] = useState(false);
  const [isDeletingChordBook, setIsDeletingChordBook] = useState(false);

  const charts = chartsSignal.value;
  const currentBookId = selectedBookId.value;

  const selectedBookHasProjectAssignments = useMemo(() => {
    if (!selectedBook) return false;
    if (selectedBook.projectIds.length > 0) return true;
    return charts.some((c) => c.bookId === selectedBook.id && c.projectIds.length > 0);
  }, [selectedBook, charts]);

  useEffect(() => {
    setIsConfirmingDeleteChordBook(false);
  }, [currentBookId]);

  const activeBookMissingPages = useMemo(() => {
    if (!activeBookPdf?.missingBookPages || activeBookPdf.missingBookPages.length === 0) {
      return [];
    }
    return Array.from(new Set(activeBookPdf.missingBookPages)).sort((a, b) => a - b);
  }, [activeBookPdf]);

  const activeBookPdfOffset = activeBookPdf ? getPdfGlobalOffset(activeBookPdf) : 0;

  const sortedBookAnchors = useMemo(() => {
    if (!activeBookPdf?.pageAnchors) return [];
    return [...activeBookPdf.pageAnchors].sort((a, b) => a.bookPage - b.bookPage);
  }, [activeBookPdf]);

  const handleClearBookProjectAssignments = async () => {
    if (!selectedBook || isClearingBookProjects) return;
    setIsClearingBookProjects(true);
    try {
      await clearBookProjectAssignments(selectedBook.id);
      showToast(`Removed "${selectedBook.title}" from project`);
    } finally {
      setIsClearingBookProjects(false);
    }
  };

  const handleConfirmDeleteChordBook = async () => {
    if (!selectedBook || isDeletingChordBook) return;
    const title = selectedBook.title;
    setIsDeletingChordBook(true);
    try {
      await deleteChordBook(selectedBook.id);
      setIsConfirmingDeleteChordBook(false);
      selectedBookId.value = null;
      selectedProjectId.value = null;
      showToast(`Deleted "${title}"`);
    } finally {
      setIsDeletingChordBook(false);
    }
  };

  const handleNudgeBookOffset = async (delta: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    await onSaveBookAnchors(computeNudgedBookAnchors(activeBookPdf, delta));
  };

  const handleAddBookAnchor = async (e?: Event) => {
    e?.preventDefault();
    if (!activeBookPdf || isSavingOffset) return;
    const bookPage = Number.parseInt(anchorBookPageInput.trim(), 10);
    const pdfPage = Number.parseInt(anchorPdfPageInput.trim(), 10);
    if (!Number.isFinite(bookPage) || !Number.isFinite(pdfPage) || pdfPage < 1) return;

    const remaining = (activeBookPdf.pageAnchors ?? []).filter((a) => a.bookPage !== bookPage);
    await onSaveBookAnchors([...remaining, { bookPage, pdfPage }]);
    setAnchorBookPageInput('');
    setAnchorPdfPageInput('');
  };

  const handleRemoveBookAnchor = async (bookPage: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    const remaining = (activeBookPdf.pageAnchors ?? []).filter((a) => a.bookPage !== bookPage);
    await onSaveBookAnchors(remaining);
  };

  const handleResetBookAnchors = async () => {
    if (!activeBookPdf || isSavingOffset) return;
    await onSaveBookAnchors([]);
  };

  if (!selectedBook) return null;

  return (
    <section className={styles.bookBanner} data-testid="book-view-banner">
      {isSelectedBookChordBook ? (
        <div className={styles.bookBannerTop}>
          <div className={styles.chordBookHeaderInfo}>
            <h2 className={styles.bookBannerTitle}>{selectedBook.title}</h2>
            <span className={styles.chordBookSubtitle}>
              Chord Book · {bookChartCount.toLocaleString()}{' '}
              {bookChartCount === 1 ? 'chart' : 'charts'}
            </span>
          </div>

          <div className={styles.chordBookActions}>
            {selectedBookHasProjectAssignments && (
              <button
                type="button"
                data-testid="clear-book-project-btn"
                className={styles.chordBookActionBtn}
                disabled={isClearingBookProjects}
                onClick={() => void handleClearBookProjectAssignments()}
              >
                {isClearingBookProjects ? 'Removing...' : 'Remove from Project'}
              </button>
            )}

            {isConfirmingDeleteChordBook ? (
              <div className={styles.chordBookDeleteConfirm}>
                <button
                  type="button"
                  data-testid="confirm-delete-chord-book-btn"
                  className={styles.deleteBtn}
                  disabled={isDeletingChordBook}
                  onClick={() => void handleConfirmDeleteChordBook()}
                >
                  {isDeletingChordBook ? 'Deleting...' : 'Confirm Delete'}
                </button>
                <button
                  type="button"
                  data-testid="cancel-delete-chord-book-btn"
                  className={styles.chordBookActionBtn}
                  disabled={isDeletingChordBook}
                  onClick={() => setIsConfirmingDeleteChordBook(false)}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="delete-chord-book-btn"
                className={styles.deleteBtn}
                onClick={() => setIsConfirmingDeleteChordBook(true)}
              >
                Delete
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className={styles.bookBannerTop}>
            <div className={styles.bookBannerTitleGroup}>
              <h2 className={styles.bookBannerTitle}>{selectedBook.title}</h2>
              {selectedBook.igbBookCode && (
                <span className={styles.bookCodePill}>{selectedBook.igbBookCode}</span>
              )}
              <span className={styles.bookChartCountBadge}>{bookChartCount} charts</span>
            </div>

            <div
              className={styles.bookSortToggle}
              data-testid="book-sort-toggle"
              role="group"
              aria-label="Sort book charts"
            >
              <button
                type="button"
                data-testid="book-sort-page-btn"
                className={`${styles.bookSortBtn} ${bookSortMode === 'page' ? styles.bookSortBtnActive : ''}`}
                aria-pressed={bookSortMode === 'page'}
                onClick={() => onBookSortModeChange('page')}
              >
                Sort: Page Order
              </button>
              <button
                type="button"
                data-testid="book-sort-alpha-btn"
                className={`${styles.bookSortBtn} ${bookSortMode === 'alpha' ? styles.bookSortBtnActive : ''}`}
                aria-pressed={bookSortMode === 'alpha'}
                onClick={() => onBookSortModeChange('alpha')}
              >
                A–Z
              </button>
            </div>
          </div>

          <div className={styles.bookBannerBottom}>
            {activeBookPdf ? (
              <>
                <div className={styles.bookPdfStatus}>
                  <span className={styles.bookPdfBadge}>{activeBookPdf.writtenFor}</span>
                  <span className={styles.bookPdfFilename} title={activeBookPdf.filename}>
                    {activeBookPdf.filename}
                  </span>
                  <span className={styles.bookPdfPages}>({activeBookPdf.pageCount} pgs)</span>
                </div>

                <div className={styles.bookOffsetControl}>
                  <span className={styles.bookOffsetLabel} data-testid="book-offset-value">
                    Offset: {formatPageOffset(activeBookPdfOffset)}
                  </span>
                  <div className={styles.bookOffsetBtns}>
                    <button
                      type="button"
                      data-testid="book-offset-minus"
                      className={styles.bookOffsetBtn}
                      onClick={() => handleNudgeBookOffset(-1)}
                      disabled={isSavingOffset}
                      aria-label="Decrease page offset by 1"
                    >
                      -1
                    </button>
                    <button
                      type="button"
                      data-testid="book-offset-plus"
                      className={styles.bookOffsetBtn}
                      onClick={() => handleNudgeBookOffset(1)}
                      disabled={isSavingOffset}
                      aria-label="Increase page offset by 1"
                    >
                      +1
                    </button>
                  </div>
                  <button
                    type="button"
                    data-testid="book-anchors-toggle"
                    className={`${styles.bookAnchorsToggleBtn} ${isAnchorsOpen ? styles.bookAnchorsToggleBtnActive : ''}`}
                    aria-expanded={isAnchorsOpen}
                    onClick={() => setIsAnchorsOpen((prev) => !prev)}
                  >
                    Anchors ({sortedBookAnchors.length})
                  </button>
                  {activeBookMissingPages.length > 0 && (
                    <button
                      type="button"
                      data-testid="book-show-missing-toggle"
                      className={`${styles.bookShowMissingBtn} ${showMissing ? styles.bookShowMissingBtnActive : ''}`}
                      aria-pressed={showMissing}
                      onClick={() => onShowMissingChange(!showMissing)}
                    >
                      {showMissing
                        ? `Hide ${activeBookMissingPages.length} missing`
                        : `Show ${activeBookMissingPages.length} missing`}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className={styles.bookNoPdfRow}>
                <span className={styles.bookNoPdfText}>No PDF scan linked yet</span>
                <button
                  type="button"
                  data-testid="book-link-pdf-btn"
                  className={styles.bookLinkPdfBtn}
                  onClick={onOpenBookManager}
                >
                  Link PDF
                </button>
              </div>
            )}
          </div>

          {activeBookPdf && isAnchorsOpen && (
            <div className={styles.bookAnchorsPanel} data-testid="book-anchors-panel">
              <div className={styles.bookAnchorsHeader}>
                <span className={styles.bookAnchorsTitle}>Page Anchors</span>
                <button
                  type="button"
                  data-testid="reset-anchors-btn"
                  className={styles.bookAnchorsResetBtn}
                  onClick={handleResetBookAnchors}
                  disabled={isSavingOffset || sortedBookAnchors.length === 0}
                >
                  Reset
                </button>
              </div>

              {sortedBookAnchors.length === 0 ? (
                <div className={styles.bookAnchorsEmpty}>
                  Default (offset 0 — no custom anchors)
                </div>
              ) : (
                <ul className={styles.bookAnchorsList}>
                  {sortedBookAnchors.map((anchor) => {
                    const offset = anchor.pdfPage - anchor.bookPage;
                    return (
                      <li key={anchor.bookPage} className={styles.bookAnchorRow}>
                        <span className={styles.bookAnchorText}>
                          From book p. {anchor.bookPage} → PDF p. {anchor.pdfPage} (offset{' '}
                          {formatPageOffset(offset)})
                        </span>
                        <button
                          type="button"
                          data-testid="remove-anchor-btn"
                          className={styles.bookAnchorRemoveBtn}
                          onClick={() => handleRemoveBookAnchor(anchor.bookPage)}
                          disabled={isSavingOffset}
                          aria-label={`Remove anchor at book page ${anchor.bookPage}`}
                        >
                          <IconX size={12} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              <form className={styles.bookAnchorForm} onSubmit={handleAddBookAnchor}>
                <label className={styles.bookAnchorField}>
                  <span className={styles.bookAnchorFieldLabel}>Book p.</span>
                  <input
                    type="number"
                    data-testid="anchor-book-page-input"
                    className={styles.bookAnchorInput}
                    value={anchorBookPageInput}
                    onInput={(e) => setAnchorBookPageInput(e.currentTarget.value)}
                    placeholder="e.g. 200"
                    step="1"
                  />
                </label>
                <label className={styles.bookAnchorField}>
                  <span className={styles.bookAnchorFieldLabel}>PDF p.</span>
                  <input
                    type="number"
                    data-testid="anchor-pdf-page-input"
                    className={styles.bookAnchorInput}
                    value={anchorPdfPageInput}
                    onInput={(e) => setAnchorPdfPageInput(e.currentTarget.value)}
                    placeholder="e.g. 213"
                    min="1"
                    step="1"
                  />
                </label>
                <button
                  type="submit"
                  data-testid="add-anchor-btn"
                  className={styles.bookAnchorAddBtn}
                  disabled={
                    isSavingOffset ||
                    !anchorBookPageInput.trim() ||
                    !anchorPdfPageInput.trim() ||
                    Number.parseInt(anchorPdfPageInput.trim(), 10) < 1
                  }
                >
                  + Add
                </button>
              </form>

              {activeBookMissingPages.length > 0 && (
                <div
                  className={styles.bookMissingPagesSection}
                  data-testid="book-missing-pages-row"
                >
                  <span className={styles.bookAnchorsTitle}>Missing Pages</span>
                  <div className={styles.bookMissingPills}>
                    {activeBookMissingPages.map((page) => (
                      <button
                        key={page}
                        type="button"
                        data-testid="panel-restore-missing-page-btn"
                        className={styles.bookMissingPill}
                        onClick={() => void onRestoreMissingPage(page)}
                        disabled={isSavingOffset}
                        title={`Restore book page ${page}`}
                        aria-label={`Restore missing book page ${page}`}
                      >
                        p. {page} <IconX size={12} />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
