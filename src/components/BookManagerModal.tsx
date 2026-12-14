import type { TargetedDragEvent, TargetedEvent } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { CuratedIndexManifest, InstrumentTransposition } from '../model/types';
import {
  fetchCuratedBookIndexFile,
  fetchCuratedIndexManifest,
  importFakebookFromOutline,
  importUnindexedBook,
  installOrUpdateCuratedIndex,
  linkPdfToBook,
} from '../services/bookIndexService';
import { booksSignal, chartsSignal, pdfFilesSignal } from '../state/appState';
import { db } from '../storage/db';
import styles from './BookManagerModal.module.css';

export interface BookManagerModalProps {
  open: boolean;
  onClose: () => void;
}

export interface UnmatchedPdfItem {
  id: string;
  file: File;
  bytes: Uint8Array;
  selectedBookKey: string;
  writtenFor: InstrumentTransposition;
}

const TRANSPOSITIONS: InstrumentTransposition[] = ['C', 'Bb', 'Eb', 'Bass'];

const TRANSPOSITION_LABELS: Record<InstrumentTransposition, string> = {
  C: 'Concert (C)',
  Bb: 'B♭ (Trumpet/Tenor)',
  Eb: 'E♭ (Alto/Bari)',
  Bass: 'Bass Clef',
};

export function BookManagerModal({ open, onClose }: BookManagerModalProps) {
  const [activeTab, setActiveTab] = useState<'my-books' | 'shared-indexes'>('my-books');

  // Shared Indexes state
  const [manifest, setManifest] = useState<CuratedIndexManifest | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installFeedback, setInstallFeedback] = useState<Record<string, string>>({});

  // My Books state
  const [selectedTranspositions, setSelectedTranspositions] = useState<
    Record<string, InstrumentTransposition>
  >({});
  const [targetBookIdForFile, setTargetBookIdForFile] = useState<string | null>(null);
  const [linkingBookId, setLinkingBookId] = useState<string | null>(null);
  const [bookLinkFeedback, setBookLinkFeedback] = useState<Record<string, string>>({});

  // Auto-Match state
  const [isAutoMatching, setIsAutoMatching] = useState(false);
  const [isDraggingAutoMatch, setIsDraggingAutoMatch] = useState(false);
  const [autoMatchSummaries, setAutoMatchSummaries] = useState<
    Array<{ status: 'success' | 'warning' | 'error'; message: string }>
  >([]);
  const [unmatchedPdfs, setUnmatchedPdfs] = useState<UnmatchedPdfItem[]>([]);
  const [processingActionId, setProcessingActionId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const autoMatchInputRef = useRef<HTMLInputElement>(null);

  const loadManifest = useCallback(async () => {
    setManifestLoading(true);
    setManifestError(null);
    try {
      const data = await fetchCuratedIndexManifest();
      setManifest(data);
    } catch (err) {
      console.error('Fetch curated index manifest error:', err);
      setManifestError(
        err instanceof Error ? err.message : 'Failed to fetch curated fakebook manifest',
      );
    } finally {
      setManifestLoading(false);
    }
  }, []);

  // Fetch manifest when Shared Indexes tab opens
  useEffect(() => {
    if (open && activeTab === 'shared-indexes' && !manifest && !manifestLoading) {
      loadManifest();
    }
  }, [open, activeTab, manifest, manifestLoading, loadManifest]);

  // Clean feedback on modal close
  useEffect(() => {
    if (!open) {
      setInstallingId(null);
      setLinkingBookId(null);
      setTargetBookIdForFile(null);
      setAutoMatchSummaries([]);
      setIsDraggingAutoMatch(false);
      setUnmatchedPdfs([]);
      setProcessingActionId(null);
    }
  }, [open]);

  const handleAutoMatchFiles = async (fileList: File[]) => {
    const pdfs = fileList.filter((f) => f.name.toLowerCase().endsWith('.pdf'));
    if (pdfs.length === 0) return;

    setIsAutoMatching(true);
    const newSummaries: Array<{ status: 'success' | 'warning' | 'error'; message: string }> = [];
    const newUnmatched: UnmatchedPdfItem[] = [];

    let currentManifest = manifest;

    for (const file of pdfs) {
      try {
        const stem = file.name
          .replace(/\.pdf$/i, '')
          .trim()
          .toLowerCase();
        const buffer = await file.arrayBuffer();
        const pdfBytes = new Uint8Array(buffer);

        // 1. Check existing booksSignal.value by book.igbBookCode
        let matchedBook = booksSignal.value.find(
          (b) =>
            (b.igbBookCode && b.igbBookCode.trim().toLowerCase() === stem) ||
            b.id.toLowerCase() === `book:${stem}` ||
            b.id.toLowerCase() === stem,
        );

        // 2. If not found, match against available curated indexes from manifest
        if (!matchedBook) {
          if (!currentManifest) {
            try {
              currentManifest = await fetchCuratedIndexManifest();
              setManifest(currentManifest);
            } catch (err) {
              console.error('Failed to fetch manifest for automatch:', err);
            }
          }

          const manifestMatch = currentManifest?.indexes.find(
            (idx) =>
              (idx.igbBookCode && idx.igbBookCode.trim().toLowerCase() === stem) ||
              idx.bookId.toLowerCase() === `book:${stem}` ||
              idx.bookId.toLowerCase() === stem ||
              idx.filename
                .replace(/\.json$/i, '')
                .trim()
                .toLowerCase() === stem,
          );

          if (manifestMatch) {
            const indexFile = await fetchCuratedBookIndexFile(manifestMatch.filename);
            const installResult = await installOrUpdateCuratedIndex(indexFile);
            matchedBook = installResult.book;
          }
        }

        if (matchedBook) {
          await linkPdfToBook({
            bookId: matchedBook.id,
            pdfBytes,
            pdfFilename: file.name,
            writtenFor: 'C',
            replaceExistingForInstrument: true,
          });

          const totalCharts = await db.charts.where('bookId').equals(matchedBook.id).count();

          newSummaries.push({
            status: 'success',
            message: `Matched & linked \`${file.name}\` → ${matchedBook.title} (${totalCharts} charts)`,
          });
        } else {
          const defaultKey = booksSignal.value[0]?.id ?? currentManifest?.indexes[0]?.bookId ?? '';
          newUnmatched.push({
            id: crypto.randomUUID(),
            file,
            bytes: pdfBytes,
            selectedBookKey: defaultKey,
            writtenFor: 'C',
          });
        }
      } catch (err) {
        console.error(`Auto-match error for ${file.name}:`, err);
        newSummaries.push({
          status: 'error',
          message: `Error matching ${file.name}: ${err instanceof Error ? err.message : 'Unknown error'}`,
        });
      }
    }

    if (newUnmatched.length > 0) {
      setUnmatchedPdfs((prev) => [...prev, ...newUnmatched]);
    }
    setAutoMatchSummaries((prev) => [...prev, ...newSummaries]);
    setIsAutoMatching(false);
  };

  const handleManualLink = async (item: UnmatchedPdfItem) => {
    const targetKey =
      item.selectedBookKey || booksSignal.value[0]?.id || manifest?.indexes[0]?.bookId;
    if (!targetKey) return;

    setProcessingActionId(item.id);
    try {
      let targetBook = booksSignal.value.find((b) => b.id === targetKey);
      if (!targetBook) {
        const manifestItem = manifest?.indexes.find((idx) => idx.bookId === targetKey);
        if (manifestItem) {
          const indexFile = await fetchCuratedBookIndexFile(manifestItem.filename);
          const installResult = await installOrUpdateCuratedIndex(indexFile);
          targetBook = installResult.book;
        }
      }

      if (!targetBook) {
        throw new Error(`Target index or book not found for key: ${targetKey}`);
      }

      const linkResult = await linkPdfToBook({
        bookId: targetBook.id,
        pdfBytes: item.bytes,
        pdfFilename: item.file.name,
        writtenFor: item.writtenFor,
        replaceExistingForInstrument: true,
      });

      const totalCharts = await db.charts.where('bookId').equals(targetBook.id).count();

      setAutoMatchSummaries((prev) => [
        ...prev,
        {
          status: 'success',
          message: `Linked \`${item.file.name}\` (${linkResult.pdfFile.pageCount} pgs) → ${targetBook.title} for ${item.writtenFor} (${totalCharts} charts)`,
        },
      ]);

      setUnmatchedPdfs((prev) => prev.filter((p) => p.id !== item.id));
    } catch (err) {
      console.error('Manual match link error:', err);
      setAutoMatchSummaries((prev) => [
        ...prev,
        {
          status: 'error',
          message: `Failed to link ${item.file.name}: ${err instanceof Error ? err.message : 'Unknown error'}`,
        },
      ]);
    } finally {
      setProcessingActionId(null);
    }
  };

  const handleIndexFromBookmarks = async (item: UnmatchedPdfItem) => {
    setProcessingActionId(item.id);
    try {
      const cleanTitle = item.file.name
        .replace(/\.pdf$/i, '')
        .replace(/[-_]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      const res = await importFakebookFromOutline({
        bookTitle: cleanTitle || 'Untitled Fakebook',
        pdfBytes: item.bytes,
        pdfFilename: item.file.name,
        writtenFor: item.writtenFor,
      });

      const msg =
        res.createdCharts > 0
          ? `Indexed "${res.book.title}" from PDF bookmarks: ${res.createdCharts} charts created`
          : `Created book "${res.book.title}" from PDF bookmarks (no document bookmarks found)`;

      setAutoMatchSummaries((prev) => [
        ...prev,
        {
          status: res.createdCharts > 0 ? 'success' : 'warning',
          message: msg,
        },
      ]);

      setUnmatchedPdfs((prev) => prev.filter((p) => p.id !== item.id));
    } catch (err) {
      console.error('Bookmark indexing error:', err);
      setAutoMatchSummaries((prev) => [
        ...prev,
        {
          status: 'error',
          message: `Failed to index bookmarks for ${item.file.name}: ${err instanceof Error ? err.message : 'Unknown error'}`,
        },
      ]);
    } finally {
      setProcessingActionId(null);
    }
  };

  const handleImportUnindexed = async (item: UnmatchedPdfItem) => {
    setProcessingActionId(item.id);
    try {
      const res = await importUnindexedBook({
        pdfFilename: item.file.name,
        pdfBytes: item.bytes,
        writtenFor: item.writtenFor,
      });

      setAutoMatchSummaries((prev) => [
        ...prev,
        {
          status: 'success',
          message: `Imported \`${item.file.name}\` as unindexed book "${res.book.title}" (${res.pdfFile.pageCount} pgs)`,
        },
      ]);

      setUnmatchedPdfs((prev) => prev.filter((p) => p.id !== item.id));
    } catch (err) {
      console.error('Import unindexed error:', err);
      setAutoMatchSummaries((prev) => [
        ...prev,
        {
          status: 'error',
          message: `Failed to import ${item.file.name} as unindexed book: ${err instanceof Error ? err.message : 'Unknown error'}`,
        },
      ]);
    } finally {
      setProcessingActionId(null);
    }
  };

  const handleDismissUnmatched = (id: string) => {
    setUnmatchedPdfs((prev) => prev.filter((p) => p.id !== id));
  };

  const handleInstallIndex = async (item: CuratedIndexManifest['indexes'][number]) => {
    setInstallingId(item.bookId);
    try {
      const indexFile = await fetchCuratedBookIndexFile(item.filename);
      const res = await installOrUpdateCuratedIndex(indexFile);
      setInstallFeedback((prev) => ({
        ...prev,
        [item.bookId]: `✓ Installed "${res.book.title}": ${res.installedCharts} new charts, ${res.updatedCharts} updated, ${res.createdSongs} songs created.`,
      }));
    } catch (err) {
      console.error('Install index error:', err);
      setInstallFeedback((prev) => ({
        ...prev,
        [item.bookId]: `Error: ${err instanceof Error ? err.message : 'Failed to install index'}`,
      }));
    } finally {
      setInstallingId(null);
    }
  };

  const handleTriggerFileInput = (bookId: string) => {
    setTargetBookIdForFile(bookId);
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: TargetedEvent<HTMLInputElement>) => {
    const file = e.currentTarget.files?.[0];
    const bookId = targetBookIdForFile;
    if (file && bookId && file.name.toLowerCase().endsWith('.pdf')) {
      const writtenFor = selectedTranspositions[bookId] ?? 'C';
      setLinkingBookId(bookId);
      try {
        const buffer = await file.arrayBuffer();
        const pdfBytes = new Uint8Array(buffer);
        const res = await linkPdfToBook({
          bookId,
          pdfBytes,
          pdfFilename: file.name,
          writtenFor,
          replaceExistingForInstrument: true,
        });
        setBookLinkFeedback((prev) => ({
          ...prev,
          [bookId]: `✓ Linked "${res.pdfFile.filename}" (${res.pdfFile.pageCount} pgs) for ${writtenFor}. ${res.updatedCharts} charts updated.`,
        }));
      } catch (err) {
        console.error('Link PDF error:', err);
        setBookLinkFeedback((prev) => ({
          ...prev,
          [bookId]: `Error: ${err instanceof Error ? err.message : 'Failed to link PDF scan'}`,
        }));
      } finally {
        setLinkingBookId(null);
      }
    }
    e.currentTarget.value = '';
  };

  if (!open) return null;

  const books = booksSignal.value;
  const charts = chartsSignal.value;
  const pdfFiles = pdfFilesSignal.value;

  return (
    <div
      className={styles.backdrop}
      data-testid="book-manager-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      tabIndex={-1}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf"
        className={styles.fileInput}
        onChange={handleFileChange}
      />

      <dialog className={styles.dialog} open aria-labelledby="book-manager-title">
        <header className={styles.header}>
          <div className={styles.headerTitleGroup}>
            <h2 id="book-manager-title" className={styles.title}>
              Fakebook Manager
            </h2>
            <p className={styles.subtitle}>
              Manage book index catalogs, transpositions, and physical PDF scans
            </p>
          </div>
          <button type="button" className={styles.closeButton} onClick={onClose} aria-label="Close">
            &times;
          </button>
        </header>

        <nav className={styles.tabsNav} role="tablist" aria-label="Book manager sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'my-books'}
            className={`${styles.tabBtn} ${activeTab === 'my-books' ? styles.tabBtnActive : ''}`}
            onClick={() => setActiveTab('my-books')}
          >
            My Books ({books.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'shared-indexes'}
            className={`${styles.tabBtn} ${activeTab === 'shared-indexes' ? styles.tabBtnActive : ''}`}
            onClick={() => setActiveTab('shared-indexes')}
          >
            Shared Indexes
          </button>
        </nav>

        <div className={styles.body}>
          {activeTab === 'my-books' && (
            <>
              <div
                className={`${styles.autoMatchDropzone} ${isDraggingAutoMatch ? styles.autoMatchDropzoneActive : ''}`}
                onDragOver={(e: TargetedDragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setIsDraggingAutoMatch(true);
                }}
                onDragLeave={(e: TargetedDragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setIsDraggingAutoMatch(false);
                }}
                onDrop={(e: TargetedDragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setIsDraggingAutoMatch(false);
                  if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
                    handleAutoMatchFiles(Array.from<File>(e.dataTransfer.files));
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
                    const files = e.currentTarget.files
                      ? Array.from<File>(e.currentTarget.files)
                      : [];
                    if (files.length > 0) {
                      handleAutoMatchFiles(files);
                    }
                    e.currentTarget.value = '';
                  }}
                />
                <div className={styles.autoMatchDropzoneContent}>
                  <div className={styles.autoMatchIcon}>📚</div>
                  <div className={styles.autoMatchTextGroup}>
                    <div className={styles.autoMatchTitle}>Auto-Match Fakebook PDFs</div>
                    <div className={styles.autoMatchHint}>
                      Drop PDF scans here or pick files to automatically detect book codes and
                      attach indexes
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.primaryButton}
                    style={{ minHeight: '52px' }}
                    onClick={() => autoMatchInputRef.current?.click()}
                    disabled={isAutoMatching}
                  >
                    {isAutoMatching ? <span className={styles.spinner} /> : null}
                    Drop / Pick Fakebook PDFs (Auto-Match)
                  </button>
                </div>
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
                              <span>📄</span>
                              <strong>{item.file.name}</strong>
                              <span className={styles.unmatchedFileSize}>
                                ({(item.file.size / (1024 * 1024)).toFixed(2)} MB)
                              </span>
                            </div>
                            <button
                              type="button"
                              className={styles.unmatchedDismissBtn}
                              onClick={() => handleDismissUnmatched(item.id)}
                              aria-label={`Dismiss ${item.file.name}`}
                              data-testid="unmatched-dismiss-button"
                              title="Dismiss"
                            >
                              ✕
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
                                    const val = e.currentTarget.value;
                                    setUnmatchedPdfs((prev) =>
                                      prev.map((p) =>
                                        p.id === item.id ? { ...p, selectedBookKey: val } : p,
                                      ),
                                    );
                                  }}
                                >
                                  {books.length > 0 && (
                                    <optgroup label="Installed Books">
                                      {books.map((b) => (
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
                                          {idx.title}{' '}
                                          {idx.igbBookCode ? `[${idx.igbBookCode}]` : ''}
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
                                    const val = e.currentTarget.value as InstrumentTransposition;
                                    setUnmatchedPdfs((prev) =>
                                      prev.map((p) =>
                                        p.id === item.id ? { ...p, writtenFor: val } : p,
                                      ),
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
                                style={{ minHeight: '52px', marginTop: 'auto' }}
                                data-testid="unmatched-link-button"
                                onClick={() => handleManualLink(item)}
                                disabled={
                                  isBusy ||
                                  (!item.selectedBookKey &&
                                    books.length === 0 &&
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
                                Extract document table of contents / bookmarks embedded inside the
                                PDF
                              </p>
                              <button
                                type="button"
                                className={styles.secondaryButton}
                                style={{ minHeight: '52px', marginTop: 'auto' }}
                                data-testid="unmatched-bookmarks-button"
                                onClick={() => handleIndexFromBookmarks(item)}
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
                                Import as readable full-book scan; link or index charts later
                              </p>
                              <button
                                type="button"
                                className={styles.secondaryButton}
                                style={{ minHeight: '52px', marginTop: 'auto' }}
                                data-testid="unmatched-unindexed-button"
                                onClick={() => handleImportUnindexed(item)}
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

              {autoMatchSummaries.length > 0 && (
                <div className={styles.autoMatchResults} data-testid="book-automatch-results">
                  {autoMatchSummaries.map((item, idx) => (
                    <div
                      key={idx}
                      className={
                        item.status === 'success'
                          ? styles.feedbackSuccess
                          : item.status === 'warning'
                            ? styles.feedbackWarning
                            : styles.feedbackError
                      }
                    >
                      {item.message}
                    </div>
                  ))}
                </div>
              )}

              {books.length === 0 ? (
                <div className={styles.emptyState}>
                  <div className={styles.emptyIcon}>📖</div>
                  <h3 className={styles.emptyTitle}>No Fakebooks in Library</h3>
                  <p className={styles.emptyHint}>
                    Install a curated index from the <strong>Shared Indexes</strong> tab, drop a
                    known PDF scan above to auto-match, or import an index CSV or PDF with bookmarks
                    from the library.
                  </p>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    style={{ minHeight: '52px' }}
                    onClick={() => setActiveTab('shared-indexes')}
                  >
                    Browse Shared Indexes
                  </button>
                </div>
              ) : (
                <div className={styles.bookList}>
                  {books.map((book) => {
                    const bookCharts = charts.filter((c) => c.bookId === book.id);
                    const bookPdfs = pdfFiles.filter((p) => p.bookId === book.id);
                    const currentWrittenFor = selectedTranspositions[book.id] ?? 'C';
                    const isLinking = linkingBookId === book.id;

                    return (
                      <div key={book.id} className={styles.bookCard}>
                        <div className={styles.bookCardHeader}>
                          <div className={styles.bookTitleGroup}>
                            <h3 className={styles.bookTitle}>{book.title}</h3>
                            {book.igbBookCode && (
                              <span className={`${styles.badge} ${styles.badgeCode}`}>
                                [{book.igbBookCode}]
                              </span>
                            )}
                            {book.indexVersion && (
                              <span className={`${styles.badge} ${styles.badgeVersion}`}>
                                v{book.indexVersion}
                              </span>
                            )}
                          </div>
                          <div className={styles.bookStats}>
                            <strong>{bookCharts.length}</strong> indexed charts
                          </div>
                        </div>

                        <div className={styles.scansSection}>
                          <div className={styles.scansLabel}>Linked Physical PDF Scans</div>
                          <div className={styles.scansGrid}>
                            {TRANSPOSITIONS.map((inst) => {
                              const linked = bookPdfs.find((p) => p.writtenFor === inst);
                              return (
                                <div
                                  key={inst}
                                  className={`${styles.scanItem} ${linked ? styles.scanItemLinked : ''}`}
                                >
                                  <div className={styles.scanInst}>
                                    {inst} ({TRANSPOSITION_LABELS[inst].split(' ')[0]})
                                  </div>
                                  <div className={styles.scanFile}>
                                    {linked
                                      ? `${linked.filename} (${linked.pageCount} pgs)`
                                      : 'Not linked'}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>

                        <div className={styles.linkForm}>
                          <p className={styles.linkExplainer}>
                            💡 Linking or upgrading a physical scan preserves all existing chart
                            IDs, setlists, and stage annotations intact.
                          </p>

                          <div className={styles.linkControlsRow}>
                            <select
                              className={styles.select}
                              value={currentWrittenFor}
                              aria-label={`Transposition for ${book.title}`}
                              onChange={(e) =>
                                setSelectedTranspositions((prev) => ({
                                  ...prev,
                                  [book.id]: e.currentTarget.value as InstrumentTransposition,
                                }))
                              }
                            >
                              {TRANSPOSITIONS.map((inst) => (
                                <option key={inst} value={inst}>
                                  {TRANSPOSITION_LABELS[inst]}
                                </option>
                              ))}
                            </select>

                            <button
                              type="button"
                              className={styles.secondaryButton}
                              style={{ minHeight: '52px' }}
                              onClick={() => handleTriggerFileInput(book.id)}
                              disabled={isLinking}
                            >
                              {isLinking ? <span className={styles.spinner} /> : null}
                              Link / Upgrade PDF
                            </button>
                          </div>

                          {bookLinkFeedback[book.id] && (
                            <div
                              className={
                                bookLinkFeedback[book.id].startsWith('✓')
                                  ? styles.feedbackSuccess
                                  : styles.feedbackError
                              }
                            >
                              {bookLinkFeedback[book.id]}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {activeTab === 'shared-indexes' && (
            <>
              {manifestLoading && (
                <div className={styles.emptyState}>
                  <div className={styles.spinner} style={{ width: '28px', height: '28px' }} />
                  <p className={styles.emptyHint}>Loading curated fakebook indexes...</p>
                </div>
              )}

              {manifestError && (
                <div className={styles.feedbackError}>
                  {manifestError}
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    style={{ minHeight: '44px', marginTop: 'var(--space-2)' }}
                    onClick={loadManifest}
                  >
                    Retry
                  </button>
                </div>
              )}

              {!manifestLoading && !manifestError && manifest && (
                <div className={styles.manifestList}>
                  {manifest.indexes.map((item) => {
                    const existingBook = books.find(
                      (b) =>
                        b.id === item.bookId ||
                        (item.igbBookCode &&
                          b.igbBookCode?.toLowerCase() === item.igbBookCode.toLowerCase()),
                    );
                    const isInstalled = Boolean(existingBook);
                    const isInstalling = installingId === item.bookId;

                    let buttonLabel = 'Install Index';
                    if (isInstalled && existingBook) {
                      const currentVer = existingBook.indexVersion ?? 1;
                      buttonLabel =
                        item.indexVersion > currentVer
                          ? `Upgrade to v${item.indexVersion}`
                          : 'Reinstall / Update';
                    }

                    return (
                      <div key={item.bookId} className={styles.manifestCard}>
                        <div className={styles.manifestInfo}>
                          <div className={styles.manifestTitleRow}>
                            <h3 className={styles.bookTitle}>{item.title}</h3>
                            {item.igbBookCode && (
                              <span className={`${styles.badge} ${styles.badgeCode}`}>
                                [{item.igbBookCode}]
                              </span>
                            )}
                            <span className={`${styles.badge} ${styles.badgeVersion}`}>
                              v{item.indexVersion}
                            </span>
                            {isInstalled && (
                              <span className={`${styles.badge} ${styles.badgeInstalled}`}>
                                ✓ Installed
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <p className={styles.manifestDescription}>{item.description}</p>
                          )}
                          <div className={styles.manifestMetaBar}>
                            <span>
                              {item.entryCount !== undefined
                                ? `${item.entryCount} songs indexed`
                                : 'Catalog Index'}
                            </span>
                          </div>
                        </div>

                        <div className={styles.manifestActions}>
                          <button
                            type="button"
                            className={isInstalled ? styles.secondaryButton : styles.primaryButton}
                            style={{ minHeight: '52px' }}
                            onClick={() => handleInstallIndex(item)}
                            disabled={isInstalling}
                          >
                            {isInstalling ? <span className={styles.spinner} /> : null}
                            {buttonLabel}
                          </button>

                          {installFeedback[item.bookId] && (
                            <div
                              className={
                                installFeedback[item.bookId].startsWith('✓')
                                  ? styles.feedbackSuccess
                                  : styles.feedbackError
                              }
                            >
                              {installFeedback[item.bookId]}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        <footer className={styles.footer}>
          <button
            type="button"
            className={styles.secondaryButton}
            style={{ minHeight: '52px' }}
            onClick={onClose}
          >
            Done
          </button>
        </footer>
      </dialog>
    </div>
  );
}
