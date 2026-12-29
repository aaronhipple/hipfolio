import type { TargetedEvent } from 'preact';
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
  matchFilenameToCuratedBook,
} from '../services/bookIndexService';
import { booksSignal, chartsSignal, pdfFilesSignal } from '../state/appState';
import { db, putPdfFile } from '../storage/db';
import { withLibrary } from '../storage/libraryRepository';
import styles from './BookManagerModal.module.css';
import { linkBookScan } from './bookManager/bookScanLinking';
import { MyBooks } from './bookManager/MyBooks';
import { SharedIndexes } from './bookManager/SharedIndexes';
import { IconX } from './Icons';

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
          const linkResult = await linkBookScan({
            bookId: matchedBook.id,
            pdfBytes,
            pdfFilename: file.name,
            writtenFor: match.writtenFor,
            knownScans: indexFile?.knownScans,
          });

          const totalCharts = await withLibrary(db, 'r', ['charts'], ({ charts }) =>
            charts.where('bookId').equals(matchedBook.id).count(),
          );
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

      const linkResult = await linkBookScan({
        bookId: targetBook.id,
        pdfBytes: item.bytes,
        pdfFilename: item.file.name,
        writtenFor: item.writtenFor,
        knownScans: indexFile?.knownScans,
      });

      const totalCharts = await withLibrary(db, 'r', ['charts'], ({ charts }) =>
        charts.where('bookId').equals(targetBook.id).count(),
      );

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

      const msg = res.existingBook
        ? `This scan is already linked to "${res.book.title}". No changes made.`
        : res.createdCharts > 0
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

  const handleUnmatchedBookKeyChange = (id: string, bookKey: string) => {
    setUnmatchedPdfs((prev) =>
      prev.map((p) => (p.id === id ? { ...p, selectedBookKey: bookKey } : p)),
    );
  };

  const handleUnmatchedWrittenForChange = (id: string, writtenFor: InstrumentTransposition) => {
    setUnmatchedPdfs((prev) => prev.map((p) => (p.id === id ? { ...p, writtenFor } : p)));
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

          await linkBookScan({
            bookId,
            pdfBytes,
            pdfFilename: file.name,
            writtenFor,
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
            <MyBooks
              pdfBooks={pdfBooks}
              books={books}
              manifest={manifest}
              chartCountByBookId={chartCountByBookId}
              pdfsByBookId={pdfsByBookId}
              isDraggingAutoMatch={isDraggingAutoMatch}
              onAutoMatchDragStateChange={setIsDraggingAutoMatch}
              onAutoMatchDrop={handleAutoMatchFiles}
              autoMatchInputRef={autoMatchInputRef}
              onAutoMatchFiles={handleAutoMatchFiles}
              isAutoMatching={isAutoMatching}
              autoMatchSummaries={autoMatchSummaries}
              onDismissAutoMatchSummaries={() => setAutoMatchSummaries([])}
              unmatchedPdfs={unmatchedPdfs}
              processingActionId={processingActionId}
              onDismissUnmatched={handleDismissUnmatched}
              onUpdateUnmatchedBookKey={handleUnmatchedBookKeyChange}
              onUpdateUnmatchedWrittenFor={handleUnmatchedWrittenForChange}
              onManualLink={handleManualLink}
              onIndexFromBookmarks={handleIndexFromBookmarks}
              onImportUnindexed={handleImportUnindexed}
              onBrowseSharedIndexes={() => setActiveTab('shared-indexes')}
              linkingSlotKey={linkingSlotKey}
              onTriggerFileInput={handleTriggerFileInput}
              onUnlinkPdf={(pdf, inst) => void handleUnlinkPdf(pdf, inst)}
              bookLinkErrors={bookLinkErrors}
            />
          )}

          {activeTab === 'shared-indexes' && (
            <SharedIndexes
              manifest={manifest}
              manifestLoading={manifestLoading}
              manifestError={manifestError}
              installingId={installingId}
              installErrors={installErrors}
              books={books}
              onRetry={loadManifest}
              onInstallIndex={handleInstallIndex}
            />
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
