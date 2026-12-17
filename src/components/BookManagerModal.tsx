import type { TargetedDragEvent, TargetedEvent } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type {
  CuratedBookIndexFile,
  CuratedIndexManifest,
  InstrumentTransposition,
  KnownPdfScan,
  PdfFile,
} from '../model/types';
import {
  fetchCuratedBookIndexFile,
  fetchCuratedIndexManifest,
  importFakebookFromOutline,
  importUnindexedBook,
  installOrUpdateCuratedIndex,
  linkPdfToBook,
  matchFilenameToCuratedBook,
} from '../services/bookIndexService';
import { booksSignal, chartsSignal, pdfFilesSignal } from '../state/appState';
import { db, putPdfFile } from '../storage/db';
import styles from './BookManagerModal.module.css';
import { IconBookOpen, IconCheck, IconFileText, IconX } from './Icons';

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

function formatAutoMatchTag(
  writtenFor: InstrumentTransposition,
  transpositionDetected: boolean,
  appliedKnownScan?: KnownPdfScan,
): string {
  if (!transpositionDetected && !appliedKnownScan) {
    return '';
  }
  const parts: string[] = [writtenFor];
  if (appliedKnownScan) {
    if (appliedKnownScan.pageOffset !== undefined) {
      const sign = appliedKnownScan.pageOffset >= 0 ? '+' : '';
      parts.push(`offset ${sign}${appliedKnownScan.pageOffset}`);
    } else if (appliedKnownScan.pageAnchors.length > 0) {
      parts.push(`${appliedKnownScan.pageAnchors.length} anchors`);
    }
  }
  return ` [${parts.join(', ')}]`;
}

export function BookManagerModal({ open, onClose }: BookManagerModalProps) {
  useEscapeKey(onClose, open);
  const [activeTab, setActiveTab] = useState<'my-books' | 'shared-indexes'>('my-books');

  // Shared Indexes state
  const [manifest, setManifest] = useState<CuratedIndexManifest | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installErrors, setInstallErrors] = useState<Record<string, string>>({});

  // My Books state
  const [targetSlotForFile, setTargetSlotForFile] = useState<{
    bookId: string;
    writtenFor: InstrumentTransposition;
  } | null>(null);
  const [linkingSlotKey, setLinkingSlotKey] = useState<string | null>(null);
  const [bookLinkErrors, setBookLinkErrors] = useState<Record<string, string>>({});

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
      setLinkingSlotKey(null);
      setTargetSlotForFile(null);
      setAutoMatchSummaries([]);
      setIsDraggingAutoMatch(false);
      setUnmatchedPdfs([]);
      setProcessingActionId(null);
      setBookLinkErrors({});
      setInstallErrors({});
    }
  }, [open]);

  const handleAutoMatchFiles = async (fileList: File[]) => {
    const pdfs = fileList.filter((f) => f.name.toLowerCase().endsWith('.pdf'));
    if (pdfs.length === 0) return;

    setIsAutoMatching(true);
    const newSummaries: Array<{ status: 'success' | 'warning' | 'error'; message: string }> = [];
    const newUnmatched: UnmatchedPdfItem[] = [];

    let currentManifest = manifest;
    if (!currentManifest) {
      try {
        currentManifest = await fetchCuratedIndexManifest();
        setManifest(currentManifest);
      } catch (err) {
        console.error('Failed to fetch manifest for automatch:', err);
      }
    }

    const knownBooks = [...booksSignal.value];
    const indexFileCache = new Map<string, CuratedBookIndexFile>();

    const getCachedIndexFile = async (filename: string): Promise<CuratedBookIndexFile | null> => {
      const cached = indexFileCache.get(filename);
      if (cached) return cached;
      try {
        const loaded = await fetchCuratedBookIndexFile(filename);
        indexFileCache.set(filename, loaded);
        return loaded;
      } catch (err) {
        console.error(`Failed to fetch curated index file ${filename}:`, err);
        return null;
      }
    };

    for (const file of pdfs) {
      try {
        const buffer = await file.arrayBuffer();
        const pdfBytes = new Uint8Array(buffer);

        const match = matchFilenameToCuratedBook(file.name, currentManifest, knownBooks);
        let matchedBook = match.matchedBook;
        let indexFile: CuratedBookIndexFile | null = null;

        if (match.manifestMatch) {
          indexFile = await getCachedIndexFile(match.manifestMatch.filename);
          if (!matchedBook && indexFile) {
            const installResult = await installOrUpdateCuratedIndex(indexFile);
            matchedBook = installResult.book;
            if (!knownBooks.some((b) => b.id === matchedBook?.id)) {
              knownBooks.push(matchedBook);
            }
          }
        }

        if (matchedBook) {
          const linkResult = await linkPdfToBook({
            bookId: matchedBook.id,
            pdfBytes,
            pdfFilename: file.name,
            writtenFor: match.writtenFor,
            replaceExistingForInstrument: true,
            knownScans: indexFile?.knownScans,
          });

          const totalCharts = await db.charts.where('bookId').equals(matchedBook.id).count();
          const tag = formatAutoMatchTag(
            match.writtenFor,
            match.transpositionDetected,
            linkResult.appliedKnownScan,
          );

          newSummaries.push({
            status: 'success',
            message: `Matched & linked "${file.name}"${tag} → ${matchedBook.title} (${totalCharts} charts)`,
          });
        } else {
          const defaultKey = pdfBooks[0]?.id ?? currentManifest?.indexes[0]?.bookId ?? '';
          newUnmatched.push({
            id: crypto.randomUUID(),
            file,
            bytes: pdfBytes,
            selectedBookKey: defaultKey,
            writtenFor: match.writtenFor,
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
    const targetKey = item.selectedBookKey || pdfBooks[0]?.id || manifest?.indexes[0]?.bookId;
    if (!targetKey) return;

    setProcessingActionId(item.id);
    try {
      let currentManifest = manifest;
      if (!currentManifest) {
        try {
          currentManifest = await fetchCuratedIndexManifest();
          setManifest(currentManifest);
        } catch {
          // Non-fatal: manual link can proceed without curated manifest
        }
      }

      let targetBook = booksSignal.value.find((b) => b.id === targetKey);
      let indexFile: CuratedBookIndexFile | null = null;
      const manifestItem = currentManifest?.indexes.find((idx) => idx.bookId === targetKey);

      if (!targetBook) {
        if (manifestItem) {
          indexFile = await fetchCuratedBookIndexFile(manifestItem.filename);
          const installResult = await installOrUpdateCuratedIndex(indexFile);
          targetBook = installResult.book;
        }
      } else if (manifestItem) {
        try {
          indexFile = await fetchCuratedBookIndexFile(manifestItem.filename);
        } catch {
          // Non-fatal: proceed without knownScans if offline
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
        knownScans: indexFile?.knownScans,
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
    setInstallErrors((prev) => {
      const next = { ...prev };
      delete next[item.bookId];
      return next;
    });
    try {
      const indexFile = await fetchCuratedBookIndexFile(item.filename);
      await installOrUpdateCuratedIndex(indexFile);
    } catch (err) {
      console.error('Install index error:', err);
      setInstallErrors((prev) => ({
        ...prev,
        [item.bookId]: err instanceof Error ? err.message : 'Failed to install index',
      }));
    } finally {
      setInstallingId(null);
    }
  };

  const handleUnlinkPdf = async (pdf: PdfFile, inst: InstrumentTransposition) => {
    if (!window.confirm(`Unlink ${inst} scan "${pdf.filename}" from this book?`)) {
      return;
    }
    try {
      const updated: PdfFile = { ...pdf, bookId: undefined };
      await putPdfFile(updated);
      pdfFilesSignal.value = pdfFilesSignal.value.map((p) => (p.id === updated.id ? updated : p));
    } catch (err) {
      if (pdf.bookId) {
        const bookId = pdf.bookId;
        setBookLinkErrors((prev) => ({
          ...prev,
          [bookId]: err instanceof Error ? err.message : 'Failed to unlink scan',
        }));
      }
    }
  };

  const handleTriggerFileInput = (bookId: string, writtenFor: InstrumentTransposition) => {
    // Open native file picker directly inside the user gesture (iPadOS Safari blocks picker after window.confirm)
    setTargetSlotForFile({ bookId, writtenFor });
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: TargetedEvent<HTMLInputElement>) => {
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0];
    const target = targetSlotForFile;
    try {
      if (file && target && file.name.toLowerCase().endsWith('.pdf')) {
        const { bookId, writtenFor } = target;
        const existingLinked = pdfFilesSignal.value.find(
          (p) => p.bookId === bookId && p.writtenFor === writtenFor,
        );
        if (
          existingLinked &&
          !window.confirm(
            `Replace linked ${writtenFor} scan "${existingLinked.filename}" with "${file.name}"?`,
          )
        ) {
          return;
        }
        const slotKey = `${bookId}:${writtenFor}`;
        setLinkingSlotKey(slotKey);
        setBookLinkErrors((prev) => {
          const next = { ...prev };
          delete next[bookId];
          return next;
        });
        try {
          const buffer = await file.arrayBuffer();
          const pdfBytes = new Uint8Array(buffer);

          let knownScans: KnownPdfScan[] | undefined;
          try {
            let currentManifest = manifest;
            if (!currentManifest) {
              currentManifest = await fetchCuratedIndexManifest();
              setManifest(currentManifest);
            }
            const manifestItem = currentManifest.indexes.find((idx) => idx.bookId === bookId);
            if (manifestItem) {
              const indexFile = await fetchCuratedBookIndexFile(manifestItem.filename);
              knownScans = indexFile.knownScans;
            }
          } catch {
            // Non-fatal: proceed without knownScans if offline or non-curated
          }

          await linkPdfToBook({
            bookId,
            pdfBytes,
            pdfFilename: file.name,
            writtenFor,
            replaceExistingForInstrument: true,
            knownScans,
          });
        } catch (err) {
          console.error('Link PDF error:', err);
          setBookLinkErrors((prev) => ({
            ...prev,
            [bookId]: err instanceof Error ? err.message : 'Failed to link PDF scan',
          }));
        } finally {
          setLinkingSlotKey(null);
        }
      }
    } finally {
      inputEl.value = '';
    }
  };

  const books = booksSignal.value;
  const charts = chartsSignal.value;
  const pdfFiles = pdfFilesSignal.value;

  const { chartCountByBookId, chordChartCountByBookId } = useMemo(() => {
    const counts = new Map<string, number>();
    const chordCounts = new Map<string, number>();
    for (const c of charts) {
      if (c.bookId) {
        counts.set(c.bookId, (counts.get(c.bookId) ?? 0) + 1);
        if (c.chordChart) {
          chordCounts.set(c.bookId, (chordCounts.get(c.bookId) ?? 0) + 1);
        }
      }
    }
    return { chartCountByBookId: counts, chordChartCountByBookId: chordCounts };
  }, [charts]);

  const pdfsByBookId = useMemo(() => {
    const map = new Map<string, PdfFile[]>();
    for (const p of pdfFiles) {
      if (p.bookId) {
        const list = map.get(p.bookId);
        if (list) {
          list.push(p);
        } else {
          map.set(p.bookId, [p]);
        }
      }
    }
    return map;
  }, [pdfFiles]);

  const pdfBooks = useMemo(() => {
    return books.filter((b) => {
      if (b.id.startsWith('book:ireal-')) return false;
      const totalCharts = chartCountByBookId.get(b.id) ?? 0;
      const chordCharts = chordChartCountByBookId.get(b.id) ?? 0;
      const linkedPdfs = pdfsByBookId.get(b.id)?.length ?? 0;
      if (totalCharts > 0 && chordCharts === totalCharts && linkedPdfs === 0) {
        return false;
      }
      return true;
    });
  }, [books, chartCountByBookId, chordChartCountByBookId, pdfsByBookId]);

  if (!open) return null;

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
          </div>
          <button type="button" className={styles.closeButton} onClick={onClose} aria-label="Close">
            <IconX size={18} />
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
            My Books ({pdfBooks.length})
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
                    const inputEl = e.currentTarget;
                    const files = inputEl.files ? Array.from<File>(inputEl.files) : [];
                    if (files.length > 0) {
                      handleAutoMatchFiles(files);
                    }
                    inputEl.value = '';
                  }}
                />
                <div className={styles.autoMatchDropzoneContent}>
                  <div className={styles.autoMatchTextGroup}>
                    <div className={styles.autoMatchTitle}>Auto-Match Fakebook PDFs</div>
                    <div className={styles.autoMatchHint}>
                      Drop PDFs here or pick files — click any key slot below to link or replace a
                      scan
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
                          onClick={() => setAutoMatchSummaries([])}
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
                              onClick={() => handleDismissUnmatched(item.id)}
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
                                    const val = e.currentTarget.value;
                                    setUnmatchedPdfs((prev) =>
                                      prev.map((p) =>
                                        p.id === item.id ? { ...p, selectedBookKey: val } : p,
                                      ),
                                    );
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
                                style={{ marginTop: 'auto' }}
                                data-testid="unmatched-link-button"
                                onClick={() => handleManualLink(item)}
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
                                Import full-book scan without an index
                              </p>
                              <button
                                type="button"
                                className={styles.secondaryButton}
                                style={{ marginTop: 'auto' }}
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

              {pdfBooks.length === 0 ? (
                <div className={styles.emptyState}>
                  <div className={styles.emptyIcon} aria-hidden="true">
                    <IconBookOpen size={32} />
                  </div>
                  <h3 className={styles.emptyTitle}>No Fakebooks in Library</h3>
                  <p className={styles.emptyHint}>
                    Install a curated index from the <strong>Shared Indexes</strong> tab or drop a
                    PDF scan above to auto-match.
                  </p>
                  <button
                    type="button"
                    className={styles.secondaryButton}
                    style={{ minHeight: '44px' }}
                    onClick={() => setActiveTab('shared-indexes')}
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
                              {[
                                book.igbBookCode,
                                book.indexVersion ? `v${book.indexVersion}` : null,
                              ]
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
                                  onClick={() => handleTriggerFileInput(book.id, inst)}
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
                                    onClick={() => void handleUnlinkPdf(linked, inst)}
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

                    const hasUpgrade =
                      isInstalled &&
                      existingBook &&
                      item.indexVersion > (existingBook.indexVersion ?? 1);
                    const buttonLabel = !isInstalled
                      ? 'Install'
                      : hasUpgrade
                        ? `Update v${item.indexVersion}`
                        : 'Installed';

                    return (
                      <div key={item.bookId} className={styles.manifestRow}>
                        <div className={styles.manifestInfo}>
                          <div className={styles.bookTitleGroup}>
                            <h3 className={styles.bookTitle}>{item.title}</h3>
                            <span className={styles.bookMeta}>
                              {[
                                item.igbBookCode,
                                `v${item.indexVersion}`,
                                item.entryCount !== undefined ? `${item.entryCount} songs` : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </div>
                          {item.description && (
                            <p className={styles.manifestDescription}>{item.description}</p>
                          )}
                          {installErrors[item.bookId] && (
                            <div className={styles.inlineErrorText}>
                              {installErrors[item.bookId]}
                            </div>
                          )}
                        </div>

                        <button
                          type="button"
                          className={
                            isInstalled && !hasUpgrade ? styles.installedBtn : styles.primaryButton
                          }
                          onClick={() => handleInstallIndex(item)}
                          disabled={isInstalling}
                          title={isInstalled && !hasUpgrade ? 'Click to re-sync index' : undefined}
                        >
                          {isInstalling ? (
                            <span className={styles.spinnerSmall} />
                          ) : isInstalled && !hasUpgrade ? (
                            <IconCheck size={14} />
                          ) : null}
                          {buttonLabel}
                        </button>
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
