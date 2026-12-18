import type { RefObject, TargetedDragEvent } from 'preact';
import type {
  Book,
  CuratedIndexManifest,
  InstrumentTransposition,
  PdfFile,
} from '../../model/types';
import type { UnmatchedPdfItem } from '../BookManagerModal';
import styles from '../BookManagerModal.module.css';
import { IconBookOpen, IconCheck, IconFileText, IconX } from '../Icons';

const TRANSPOSITIONS: InstrumentTransposition[] = ['C', 'Bb', 'Eb', 'Bass'];

const TRANSPOSITION_LABELS: Record<InstrumentTransposition, string> = {
  C: 'Concert (C)',
  Bb: 'B♭ (Trumpet/Tenor)',
  Eb: 'E♭ (Alto/Bari)',
  Bass: 'Bass Clef',
};

export interface MyBooksProps {
  pdfBooks: Book[];
  books: Book[];
  manifest: CuratedIndexManifest | null;
  chartCountByBookId: Map<string, number>;
  pdfsByBookId: Map<string, PdfFile[]>;
  isDraggingAutoMatch: boolean;
  onAutoMatchDragStateChange: (dragging: boolean) => void;
  onAutoMatchDrop: (files: File[]) => void;
  autoMatchInputRef: RefObject<HTMLInputElement | null>;
  onAutoMatchFiles: (files: File[]) => void;
  isAutoMatching: boolean;
  autoMatchSummaries: Array<{ status: 'success' | 'warning' | 'error'; message: string }>;
  onDismissAutoMatchSummaries: () => void;
  unmatchedPdfs: UnmatchedPdfItem[];
  processingActionId: string | null;
  onDismissUnmatched: (id: string) => void;
  onUpdateUnmatchedBookKey: (id: string, bookKey: string) => void;
  onUpdateUnmatchedWrittenFor: (id: string, writtenFor: InstrumentTransposition) => void;
  onManualLink: (item: UnmatchedPdfItem) => void;
  onIndexFromBookmarks: (item: UnmatchedPdfItem) => void;
  onImportUnindexed: (item: UnmatchedPdfItem) => void;
  onBrowseSharedIndexes: () => void;
  linkingSlotKey: string | null;
  onTriggerFileInput: (bookId: string, writtenFor: InstrumentTransposition) => void;
  onUnlinkPdf: (pdf: PdfFile, inst: InstrumentTransposition) => void;
  bookLinkErrors: Record<string, string>;
}

export function MyBooks({
  pdfBooks,
  books,
  manifest,
  chartCountByBookId,
  pdfsByBookId,
  isDraggingAutoMatch,
  onAutoMatchDragStateChange,
  onAutoMatchDrop,
  autoMatchInputRef,
  onAutoMatchFiles,
  isAutoMatching,
  autoMatchSummaries,
  onDismissAutoMatchSummaries,
  unmatchedPdfs,
  processingActionId,
  onDismissUnmatched,
  onUpdateUnmatchedBookKey,
  onUpdateUnmatchedWrittenFor,
  onManualLink,
  onIndexFromBookmarks,
  onImportUnindexed,
  onBrowseSharedIndexes,
  linkingSlotKey,
  onTriggerFileInput,
  onUnlinkPdf,
  bookLinkErrors,
}: MyBooksProps) {
  return (
    <>
      <div
        className={`${styles.autoMatchDropzone} ${isDraggingAutoMatch ? styles.autoMatchDropzoneActive : ''}`}
        onDragOver={(e: TargetedDragEvent<HTMLDivElement>) => {
          e.preventDefault();
          e.stopPropagation();
          onAutoMatchDragStateChange(true);
        }}
        onDragLeave={(e: TargetedDragEvent<HTMLDivElement>) => {
          e.preventDefault();
          e.stopPropagation();
          onAutoMatchDragStateChange(false);
        }}
        onDrop={(e: TargetedDragEvent<HTMLDivElement>) => {
          e.preventDefault();
          e.stopPropagation();
          onAutoMatchDragStateChange(false);
          if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
            onAutoMatchDrop(Array.from<File>(e.dataTransfer.files));
          }
        }}
      >
        <input
          ref={autoMatchInputRef}
          type="file"
          accept=".pdf"
          multiple
          data-testid="book-automatch-input"
          className={styles.fileInput}
          onChange={(e) => {
            const inputEl = e.currentTarget;
            const files = inputEl.files ? Array.from<File>(inputEl.files) : [];
            if (files.length > 0) {
              onAutoMatchFiles(files);
            }
            inputEl.value = '';
          }}
        />
        <div className={styles.autoMatchDropzoneContent}>
          <div className={styles.autoMatchTextGroup}>
            <div className={styles.autoMatchTitle}>Auto-Match Fakebook PDFs</div>
            <div className={styles.autoMatchHint}>
              Drop PDFs here or pick files — click any key slot below to link or replace a scan
            </div>
          </div>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={() => autoMatchInputRef.current?.click()}
            disabled={isAutoMatching}
          >
            {isAutoMatching ? <span className={styles.spinner} /> : null}
            Pick PDFs
          </button>
        </div>
        {autoMatchSummaries.length > 0 &&
          (() => {
            const errors = autoMatchSummaries.filter((s) => s.status !== 'success');
            const successes = autoMatchSummaries.filter((s) => s.status === 'success');
            const latestSuccess = successes[successes.length - 1];
            return (
              <div className={styles.compactStatusRow} data-testid="book-automatch-results">
                <div className={styles.compactStatusMessages}>
                  {errors.map((err, idx) => (
                    <span key={`err-${idx}`} className={styles.inlineErrorText}>
                      {err.message}
                    </span>
                  ))}
                  {latestSuccess && (
                    <span className={styles.inlineSuccessText}>
                      <IconCheck size={13} />
                      <span>
                        {latestSuccess.message}
                        {successes.length > 1 ? ` (+${successes.length - 1} more)` : ''}
                      </span>
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className={styles.statusDismissBtn}
                  onClick={onDismissAutoMatchSummaries}
                  aria-label="Dismiss status"
                >
                  <IconX size={13} />
                </button>
              </div>
            );
          })()}
      </div>

      {unmatchedPdfs.length > 0 && (
        <div className={styles.unmatchedSection} data-testid="unmatched-pdfs-list">
          <div className={styles.unmatchedSectionHeader}>
            <h4 className={styles.unmatchedSectionTitle}>
              Unmatched PDFs ({unmatchedPdfs.length})
            </h4>
            <span className={styles.unmatchedSectionHint}>
              No automatic book code match found. Choose an action to link or import:
            </span>
          </div>

          <div className={styles.unmatchedList}>
            {unmatchedPdfs.map((item) => {
              const isBusy = processingActionId === item.id;
              const availableCurated = (manifest?.indexes ?? []).filter(
                (m) => !books.some((b) => b.id === m.bookId),
              );

              return (
                <div
                  key={item.id}
                  className={styles.unmatchedCard}
                  data-testid="unmatched-pdf-item"
                >
                  <div className={styles.unmatchedCardHeader}>
                    <div className={styles.unmatchedFileName}>
                      <IconFileText size={15} />
                      <strong>{item.file.name}</strong>
                      <span className={styles.unmatchedFileSize}>
                        ({(item.file.size / (1024 * 1024)).toFixed(2)} MB)
                      </span>
                    </div>
                    <button
                      type="button"
                      className={styles.unmatchedDismissBtn}
                      onClick={() => onDismissUnmatched(item.id)}
                      aria-label={`Dismiss ${item.file.name}`}
                      data-testid="unmatched-dismiss-button"
                      title="Dismiss"
                    >
                      <IconX size={14} />
                    </button>
                  </div>

                  <div className={styles.unmatchedActionsGrid}>
                    {/* Action 1: Manual Match to Index */}
                    <div className={styles.unmatchedActionBox}>
                      <div className={styles.unmatchedActionHeader}>
                        <span className={styles.unmatchedActionStep}>1</span>
                        <strong>Manual Match to Index</strong>
                      </div>
                      <p className={styles.unmatchedActionDesc}>
                        Select an installed book or curated index catalog and link this scan
                      </p>
                      <div className={styles.unmatchedMatchRow}>
                        <select
                          className={styles.select}
                          value={item.selectedBookKey}
                          aria-label={`Select index for ${item.file.name}`}
                          data-testid="unmatched-book-select"
                          onChange={(e) => {
                            onUpdateUnmatchedBookKey(item.id, e.currentTarget.value);
                          }}
                        >
                          {pdfBooks.length > 0 && (
                            <optgroup label="Installed Books">
                              {pdfBooks.map((b) => (
                                <option key={b.id} value={b.id}>
                                  {b.title} {b.igbBookCode ? `[${b.igbBookCode}]` : ''}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {availableCurated.length > 0 && (
                            <optgroup label="Curated Catalog Indexes">
                              {availableCurated.map((idx) => (
                                <option key={idx.bookId} value={idx.bookId}>
                                  {idx.title} {idx.igbBookCode ? `[${idx.igbBookCode}]` : ''}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </select>

                        <select
                          className={styles.select}
                          value={item.writtenFor}
                          aria-label={`Transposition for ${item.file.name}`}
                          data-testid="unmatched-transposition-select"
                          onChange={(e) => {
                            onUpdateUnmatchedWrittenFor(
                              item.id,
                              e.currentTarget.value as InstrumentTransposition,
                            );
                          }}
                        >
                          {TRANSPOSITIONS.map((inst) => (
                            <option key={inst} value={inst}>
                              {TRANSPOSITION_LABELS[inst]}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button
                        type="button"
                        className={styles.primaryButton}
                        style={{ marginTop: 'auto' }}
                        data-testid="unmatched-link-button"
                        onClick={() => onManualLink(item)}
                        disabled={
                          isBusy ||
                          (!item.selectedBookKey &&
                            pdfBooks.length === 0 &&
                            availableCurated.length === 0)
                        }
                      >
                        {isBusy ? <span className={styles.spinner} /> : null}
                        Link to Index
                      </button>
                    </div>

                    {/* Action 2: Index from PDF Bookmarks */}
                    <div className={styles.unmatchedActionBox}>
                      <div className={styles.unmatchedActionHeader}>
                        <span className={styles.unmatchedActionStep}>2</span>
                        <strong>PDF Bookmarks</strong>
                      </div>
                      <p className={styles.unmatchedActionDesc}>
                        Extract embedded PDF table of contents
                      </p>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        style={{ marginTop: 'auto' }}
                        data-testid="unmatched-bookmarks-button"
                        onClick={() => onIndexFromBookmarks(item)}
                        disabled={isBusy}
                      >
                        {isBusy ? <span className={styles.spinner} /> : null}
                        Index from PDF Bookmarks
                      </button>
                    </div>

                    {/* Action 3: Import as Unindexed Book */}
                    <div className={styles.unmatchedActionBox}>
                      <div className={styles.unmatchedActionHeader}>
                        <span className={styles.unmatchedActionStep}>3</span>
                        <strong>Unindexed Book</strong>
                      </div>
                      <p className={styles.unmatchedActionDesc}>
                        Import full-book scan without an index
                      </p>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        style={{ marginTop: 'auto' }}
                        data-testid="unmatched-unindexed-button"
                        onClick={() => onImportUnindexed(item)}
                        disabled={isBusy}
                      >
                        {isBusy ? <span className={styles.spinner} /> : null}
                        Import as Unindexed Book
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {pdfBooks.length === 0 ? (
        <div className={styles.emptyState}>
          <div className={styles.emptyIcon} aria-hidden="true">
            <IconBookOpen size={32} />
          </div>
          <h3 className={styles.emptyTitle}>No Fakebooks in Library</h3>
          <p className={styles.emptyHint}>
            Install a curated index from the <strong>Shared Indexes</strong> tab or drop a PDF scan
            above to auto-match.
          </p>
          <button
            type="button"
            className={styles.secondaryButton}
            style={{ minHeight: '44px' }}
            onClick={onBrowseSharedIndexes}
          >
            Browse Shared Indexes
          </button>
        </div>
      ) : (
        <div className={styles.bookList}>
          {pdfBooks.map((book) => {
            const bookChartCount = chartCountByBookId.get(book.id) ?? 0;
            const bookPdfs = pdfsByBookId.get(book.id) ?? [];

            return (
              <div key={book.id} className={styles.bookRow}>
                <div className={styles.bookRowHeader}>
                  <div className={styles.bookTitleGroup}>
                    <h3 className={styles.bookTitle}>{book.title}</h3>
                    <span className={styles.bookMeta}>
                      {[book.igbBookCode, book.indexVersion ? `v${book.indexVersion}` : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  <span className={styles.bookStats}>{bookChartCount} charts</span>
                </div>

                <div className={styles.slotStrip}>
                  {TRANSPOSITIONS.map((inst) => {
                    const linked = bookPdfs.find((p) => p.writtenFor === inst);
                    const slotKey = `${book.id}:${inst}`;
                    const isBusy = linkingSlotKey === slotKey;
                    return (
                      <div key={inst} className={styles.slotGroup}>
                        <button
                          type="button"
                          className={`${styles.slotBtn} ${linked ? styles.slotBtnLinked : ''} ${linked ? styles.slotBtnGrouped : ''}`}
                          onClick={() => onTriggerFileInput(book.id, inst)}
                          disabled={linkingSlotKey !== null}
                          title={
                            linked
                              ? `${linked.filename} (${linked.pageCount} pgs) — click to replace`
                              : `Link ${TRANSPOSITION_LABELS[inst]} PDF scan`
                          }
                        >
                          {isBusy ? (
                            <span className={styles.spinnerSmall} />
                          ) : (
                            <span className={styles.slotIcon} aria-hidden="true">
                              {linked ? <IconCheck size={12} /> : '+'}
                            </span>
                          )}
                          <span className={styles.slotKey}>{inst}</span>
                          {linked && (
                            <span className={styles.slotFile}>
                              {linked.filename} ({linked.pageCount}p)
                            </span>
                          )}
                        </button>
                        {linked && (
                          <button
                            type="button"
                            className={styles.slotUnlinkBtn}
                            data-testid="unlink-book-pdf-btn"
                            onClick={() => onUnlinkPdf(linked, inst)}
                            disabled={linkingSlotKey !== null}
                            aria-label={`Unlink ${inst} scan ${linked.filename}`}
                            title={`Unlink ${linked.filename}`}
                          >
                            <IconX size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>

                {bookLinkErrors[book.id] && (
                  <div className={styles.inlineErrorText}>{bookLinkErrors[book.id]}</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
