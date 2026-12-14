import type { TargetedEvent } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { CuratedIndexManifest, InstrumentTransposition } from '../model/types';
import {
  fetchCuratedBookIndexFile,
  fetchCuratedIndexManifest,
  installOrUpdateCuratedIndex,
  linkPdfToBook,
} from '../services/bookIndexService';
import { booksSignal, chartsSignal, pdfFilesSignal } from '../state/appState';
import styles from './BookManagerModal.module.css';

export interface BookManagerModalProps {
  open: boolean;
  onClose: () => void;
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

  const fileInputRef = useRef<HTMLInputElement>(null);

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
    }
  }, [open]);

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
          {activeTab === 'my-books' &&
            (books.length === 0 ? (
              <div className={styles.emptyState}>
                <div className={styles.emptyIcon}>📖</div>
                <h3 className={styles.emptyTitle}>No Fakebooks in Library</h3>
                <p className={styles.emptyHint}>
                  Install a curated index from the <strong>Shared Indexes</strong> tab, or import an
                  index CSV or PDF with bookmarks from the library.
                </p>
                <button
                  type="button"
                  className={styles.primaryButton}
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
                          💡 Linking or upgrading a physical scan preserves all existing chart IDs,
                          setlists, and stage annotations intact.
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
            ))}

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
