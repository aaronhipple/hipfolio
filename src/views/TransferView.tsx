import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { BundleImportPreview, getBundleKindMeta } from '../components/BundleImportPreview';
import { IconCheck, IconChevronLeft, IconPackage } from '../components/Icons';
import type { BundleScope } from '../model/types';
import {
  type BundleInspection,
  exportBundle,
  type ImportBundleResult,
  importBundle,
  inspectBundle,
} from '../services/bundleService';
import { resetLocalAppData } from '../services/resetService';
import {
  booksSignal,
  chartsSignal,
  openLibrary,
  openSetlist,
  pdfFilesSignal,
  projectsSignal,
  setlistsSignal,
  songsSignal,
} from '../state/appState';
import { canShareFile, shareFile } from '../utils/fileShare';
import styles from './TransferView.module.css';

export interface TransferViewProps {
  onBack?: () => void;
}

const SCOPE_OPTIONS: { id: BundleScope; label: string }[] = [
  { id: 'full', label: 'Full Library' },
  { id: 'project', label: 'Project' },
  { id: 'setlist', label: 'Setlist' },
  { id: 'books', label: 'Book Indexes' },
];

function formatBytes(bytes?: number): string {
  if (bytes === undefined || Number.isNaN(bytes)) return '—';
  if (bytes === 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) {
    return `${mb.toFixed(1)} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function TransferView({ onBack }: TransferViewProps) {
  const projects = projectsSignal.value;
  const books = booksSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const songs = songsSignal.value;
  const charts = chartsSignal.value;
  const setlists = setlistsSignal.value;

  // Export form state
  const [exportScope, setExportScope] = useState<BundleScope>('full');
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [selectedSetlistId, setSelectedSetlistId] = useState<string>('');
  const [selectedBookIds, setSelectedBookIds] = useState<Set<string>>(
    () => new Set(books.map((b) => b.id)),
  );
  const [hasCustomizedBooks, setHasCustomizedBooks] = useState(false);
  const [includeBlobs, setIncludeBlobs] = useState<boolean>(true);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccess, setExportSuccess] = useState<string | null>(null);
  const [lastExportedFile, setLastExportedFile] = useState<{ blob: Blob; filename: string } | null>(
    null,
  );

  // Import form state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null);
  const [pendingInspection, setPendingInspection] = useState<BundleInspection | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [importProgress, setImportProgress] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<ImportBundleResult | null>(null);

  // Storage estimate state
  const [storageEstimate, setStorageEstimate] = useState<{ usage: number; quota: number } | null>(
    null,
  );

  // Factory reset state
  const [showResetConfirm, setShowResetConfirm] = useState<boolean>(false);
  const [isResetting, setIsResetting] = useState<boolean>(false);
  const [resetError, setResetError] = useState<string | null>(null);

  // Initialize selected Project / Setlist dropdown default values
  useEffect(() => {
    if (!selectedProjectId && projects.length > 0) {
      setSelectedProjectId(projects[0].id);
    }
  }, [projects, selectedProjectId]);

  useEffect(() => {
    if (!selectedSetlistId && setlists.length > 0) {
      setSelectedSetlistId(setlists[0].id);
    }
  }, [setlists, selectedSetlistId]);

  // Keep all books selected by default until the user manually customizes the checklist
  useEffect(() => {
    if (!hasCustomizedBooks) {
      setSelectedBookIds(new Set(books.map((b) => b.id)));
    } else {
      // Prune any deleted book IDs
      const validIds = new Set(books.map((b) => b.id));
      setSelectedBookIds((prev) => {
        const next = new Set(Array.from(prev).filter((id) => validIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
    }
  }, [books, hasCustomizedBooks]);

  const toggleBookSelection = (bookId: string) => {
    setHasCustomizedBooks(true);
    setSelectedBookIds((prev) => {
      const next = new Set(prev);
      if (next.has(bookId)) {
        next.delete(bookId);
      } else {
        next.add(bookId);
      }
      return next;
    });
  };

  const selectAllBooks = () => {
    setHasCustomizedBooks(false);
    setSelectedBookIds(new Set(books.map((b) => b.id)));
  };

  const clearBookSelection = () => {
    setHasCustomizedBooks(true);
    setSelectedBookIds(new Set());
  };

  const bookPdfCountMap = new Map<string, number>();
  for (const pdf of pdfFiles) {
    if (pdf.bookId) {
      bookPdfCountMap.set(pdf.bookId, (bookPdfCountMap.get(pdf.bookId) ?? 0) + 1);
    }
  }
  const chordBookIds = new Set<string>();
  for (const ch of charts) {
    if (ch.bookId && ch.chordChart) {
      chordBookIds.add(ch.bookId);
    }
  }

  const refreshStorageInfo = useCallback(async () => {
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      try {
        const estimate = await navigator.storage.estimate();
        if (estimate.usage !== undefined && estimate.quota !== undefined) {
          setStorageEstimate({
            usage: estimate.usage,
            quota: estimate.quota,
          });
        }
      } catch {
        // Storage API may throw in restricted environments (e.g. private mode)
      }
    }
  }, []);

  useEffect(() => {
    void refreshStorageInfo();
  }, [refreshStorageInfo]);

  const handleBack = () => {
    if (onBack) {
      onBack();
    } else {
      openLibrary();
    }
  };

  const handleExport = async () => {
    setIsExporting(true);
    setExportError(null);
    setExportSuccess(null);

    try {
      const targetId =
        exportScope === 'project'
          ? selectedProjectId
          : exportScope === 'setlist'
            ? selectedSetlistId
            : undefined;
      const targetIds = exportScope === 'books' ? Array.from(selectedBookIds) : undefined;

      if (exportScope === 'project' && !targetId) {
        throw new Error('Please select a project to export.');
      }
      if (exportScope === 'setlist' && !targetId) {
        throw new Error('Please select a setlist to export.');
      }
      if (exportScope === 'books' && (!targetIds || targetIds.length === 0)) {
        throw new Error('Please select at least one book to export.');
      }

      const result = await exportBundle({
        scope: exportScope,
        targetId,
        targetIds,
        includeBlobs,
      });

      const blob = result.blob ?? new Blob([result.data as BlobPart], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = result.filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);

      setLastExportedFile({ blob, filename: result.filename });
      setExportSuccess(`Downloaded "${result.filename}" successfully.`);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExporting(false);
    }
  };

  const stageImportFile = async (file: File) => {
    setImportError(null);
    setImportSummary(null);
    setPendingImportFile(null);
    setPendingInspection(null);
    setIsInspecting(true);
    try {
      const inspection = await inspectBundle(file);
      setPendingImportFile(file);
      setPendingInspection(inspection);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
      if (fileInputRef.current) fileInputRef.current.value = '';
    } finally {
      setIsInspecting(false);
    }
  };

  const confirmImportPendingFile = async () => {
    if (!pendingImportFile) return;
    const file = pendingImportFile;
    setIsImporting(true);
    setImportProgress('Reading backup file...');
    setImportError(null);
    setImportSummary(null);

    try {
      const summary = await importBundle(file, {
        onProgress: (message) => setImportProgress(message),
      });
      setPendingImportFile(null);
      setPendingInspection(null);
      setImportSummary(summary);
      await refreshStorageInfo();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsImporting(false);
      setImportProgress(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleConfirmReset = async () => {
    setIsResetting(true);
    setResetError(null);
    try {
      await resetLocalAppData();
      window.location.reload();
    } catch (err) {
      setResetError(err instanceof Error ? err.message : String(err));
      setIsResetting(false);
    }
  };

  const handleFileChange = (event: Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) {
      stageImportFile(file);
    }
  };

  const handleDrop = (event: DragEvent) => {
    event.preventDefault();
    setIsDragOver(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      stageImportFile(file);
    }
  };

  const usagePercent =
    storageEstimate && storageEstimate.quota > 0
      ? (storageEstimate.usage / storageEstimate.quota) * 100
      : 0;

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <button
            type="button"
            className={styles.backButton}
            onClick={handleBack}
            aria-label="Back to Library"
          >
            <IconChevronLeft size={16} />
            Back to Library
          </button>
          <div className={styles.headerTitleWrapper}>
            <h1 className={styles.viewTitle}>Transfer &amp; Backup</h1>
          </div>
        </div>
      </header>

      <div className={styles.content}>
        <div className={styles.contentInner}>
          {/* Section 1 — Export */}
          <section className={styles.section} aria-labelledby="section-export">
            <div className={styles.sectionHeader}>
              <h2 id="section-export" className={styles.sectionTitle}>
                Export Backup &amp; Transfer
              </h2>
              <p className={styles.sectionDesc}>
                Export to a standalone .gigbundle ZIP or lightweight .json metadata file.
              </p>
            </div>

            {/* Export Scope Selector */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Export Scope</span>
              </div>
              <div className={styles.segmentedGroup} aria-label="Export Scope">
                {SCOPE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`${styles.segmentedBtn} ${
                      exportScope === opt.id ? styles.segmentedBtnActive : ''
                    }`}
                    onClick={() => {
                      setExportScope(opt.id);
                      if (opt.id === 'books') {
                        setIncludeBlobs(false);
                      }
                    }}
                    aria-pressed={exportScope === opt.id}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Contextual Project Selector */}
            {exportScope === 'project' && (
              <div className={styles.settingRow}>
                <div className={styles.settingMeta}>
                  <label htmlFor="export-project-select" className={styles.settingLabel}>
                    Target Project
                  </label>
                </div>
                {projects.length > 0 ? (
                  <select
                    id="export-project-select"
                    className={styles.selectInput}
                    value={selectedProjectId}
                    onChange={(e) => setSelectedProjectId((e.target as HTMLSelectElement).value)}
                  >
                    {projects.map((proj) => (
                      <option key={proj.id} value={proj.id}>
                        {proj.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className={styles.settingHelp}>No projects found in library.</span>
                )}
              </div>
            )}

            {/* Contextual Setlist Selector */}
            {exportScope === 'setlist' && (
              <div className={styles.settingRow}>
                <div className={styles.settingMeta}>
                  <label htmlFor="export-setlist-select" className={styles.settingLabel}>
                    Target Setlist
                  </label>
                </div>
                {setlists.length > 0 ? (
                  <select
                    id="export-setlist-select"
                    className={styles.selectInput}
                    value={selectedSetlistId}
                    onChange={(e) => setSelectedSetlistId((e.target as HTMLSelectElement).value)}
                  >
                    {setlists.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className={styles.settingHelp}>No setlists found in library.</span>
                )}
              </div>
            )}

            {/* Contextual Book Multi-Select Checklist */}
            {exportScope === 'books' && (
              <div className={styles.bookChecklistSection} data-testid="export-books-checklist">
                <div className={styles.bookChecklistHeader}>
                  <div className={styles.settingMeta}>
                    <span className={styles.settingLabel}>
                      Books to Export ({selectedBookIds.size} of {books.length})
                    </span>
                    <span className={styles.settingHelp}>
                      Exports only selected books, their indexes, and referenced song metadata — no
                      standalone project charts or setlists.
                    </span>
                  </div>
                  {books.length > 0 && (
                    <div className={styles.bookChecklistActions}>
                      <button
                        type="button"
                        className={styles.bookQuickBtn}
                        onClick={selectAllBooks}
                        disabled={selectedBookIds.size === books.length}
                      >
                        All ({books.length})
                      </button>
                      <button
                        type="button"
                        className={styles.bookQuickBtn}
                        onClick={clearBookSelection}
                        disabled={selectedBookIds.size === 0}
                      >
                        None
                      </button>
                    </div>
                  )}
                </div>

                {books.length > 0 ? (
                  <div className={styles.bookChecklist}>
                    {[...books]
                      .sort((a, b) => a.title.localeCompare(b.title))
                      .map((book) => {
                        const checked = selectedBookIds.has(book.id);
                        const pdfCount = bookPdfCountMap.get(book.id) ?? 0;
                        const isChordBook = chordBookIds.has(book.id);
                        const metaLabel = isChordBook
                          ? 'Chord Book'
                          : pdfCount > 0
                            ? `${pdfCount} PDF${pdfCount === 1 ? '' : 's'}`
                            : 'Index only';
                        return (
                          <label
                            key={book.id}
                            className={`${styles.bookChecklistRow} ${
                              checked ? styles.bookChecklistRowChecked : ''
                            }`}
                          >
                            <input
                              type="checkbox"
                              className={styles.bookChecklistCheckbox}
                              checked={checked}
                              onChange={() => toggleBookSelection(book.id)}
                            />
                            <span className={styles.bookChecklistTitle}>{book.title}</span>
                            <span className={styles.bookChecklistMeta}>{metaLabel}</span>
                          </label>
                        );
                      })}
                  </div>
                ) : (
                  <span className={styles.settingHelp}>No books found in library.</span>
                )}
              </div>
            )}

            {/* Include Blobs Toggle */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>
                  Include PDF &amp; Audio files (.gigbundle ZIP)
                </span>
                <span className={styles.settingHelp}>
                  {exportScope === 'books'
                    ? 'Enable to bundle linked PDF scans (.gigbundle), or disable for lightweight index JSON only.'
                    : 'Packs PDF scans and audio into a .gigbundle ZIP; disable for JSON metadata only.'}
                </span>
              </div>
              <button
                type="button"
                className={styles.toggleRow}
                onClick={() => setIncludeBlobs((prev) => !prev)}
                aria-pressed={includeBlobs}
                aria-label="Include PDF & Audio files (.gigbundle ZIP)"
              >
                <span className={styles.settingHelp}>{includeBlobs ? 'Included' : 'Excluded'}</span>
                <div
                  className={`${styles.toggleSwitch} ${
                    includeBlobs ? styles.toggleSwitchChecked : ''
                  }`}
                >
                  <div
                    className={`${styles.toggleThumb} ${
                      includeBlobs ? styles.toggleThumbChecked : ''
                    }`}
                  />
                </div>
              </button>
            </div>

            {/* Prominent Export Button */}
            <div className={styles.buttonRow}>
              <button
                type="button"
                data-testid="export-bundle-btn"
                className={styles.btnPrimary}
                onClick={handleExport}
                disabled={
                  isExporting ||
                  (exportScope === 'project' && !selectedProjectId) ||
                  (exportScope === 'setlist' && !selectedSetlistId)
                }
              >
                {isExporting ? 'Exporting bundle...' : 'Export Backup / Transfer'}
              </button>
            </div>

            {/* Export Feedback */}
            {exportSuccess && (
              <div className={`${styles.callout} ${styles.calloutSuccess}`}>
                <IconCheck size={15} />
                <span>{exportSuccess}</span>
                {lastExportedFile &&
                  canShareFile(lastExportedFile.blob, lastExportedFile.filename) && (
                    <button
                      type="button"
                      className={styles.btnSecondary}
                      data-testid="transfer-share-btn"
                      onClick={() =>
                        void shareFile(
                          lastExportedFile.blob,
                          lastExportedFile.filename,
                          'HipFolio Backup',
                        )
                      }
                    >
                      Share…
                    </button>
                  )}
              </div>
            )}
            {exportError && (
              <div className={`${styles.callout} ${styles.calloutError}`}>{exportError}</div>
            )}
          </section>

          {/* Section 2 — Import */}
          <section className={styles.section} aria-labelledby="section-import">
            <div className={styles.sectionHeader}>
              <h2 id="section-import" className={styles.sectionTitle}>
                Import Bundle &amp; Restore
              </h2>
              <p className={styles.sectionDesc}>
                Restore a .gigbundle or .json backup; duplicate scans are skipped automatically.
              </p>
            </div>

            {/* Dropzone / File Picker */}
            <div
              className={`${styles.dropzone} ${isDragOver ? styles.dropzoneActive : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragOver(true);
              }}
              onDragLeave={() => setIsDragOver(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              data-testid="transfer-import-dropzone"
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  fileInputRef.current?.click();
                }
              }}
              aria-label="Drop .gigbundle or .json file here, or click to browse"
            >
              <input
                ref={fileInputRef}
                type="file"
                className={styles.hiddenFileInput}
                onChange={handleFileChange}
                data-testid="transfer-import-input"
                aria-label="Import .gigbundle or .json file"
              />
              <div className={styles.dropzoneIcon} aria-hidden="true">
                <IconPackage size={28} />
              </div>
              <p className={styles.dropzoneTitle} data-testid="transfer-import-status">
                {isInspecting
                  ? 'Inspecting bundle...'
                  : isImporting
                    ? (importProgress ?? 'Importing bundle...')
                    : 'Drop .gigbundle or .json here, or click to browse'}
              </p>
              <p className={styles.dropzoneHelp}>
                {isImporting
                  ? 'Please keep this tab open while importing...'
                  : 'Accepts .gigbundle ZIP archives or JSON metadata exports'}
              </p>
            </div>

            {/* Pending Import Confirmation (explicit validated BundleImportPreview) */}
            {pendingImportFile && pendingInspection && (
              <div data-testid="import-confirm-box">
                <BundleImportPreview
                  filename={pendingImportFile.name}
                  inspection={pendingInspection}
                  isImporting={isImporting}
                  progressMessage={importProgress ?? undefined}
                  confirmTestId="confirm-import-bundle-btn"
                  onCancel={() => {
                    setPendingImportFile(null);
                    setPendingInspection(null);
                    if (fileInputRef.current) fileInputRef.current.value = '';
                  }}
                  onConfirm={() => void confirmImportPendingFile()}
                />
              </div>
            )}

            {/* Import Feedback */}
            {importError && (
              <div className={`${styles.callout} ${styles.calloutError}`}>{importError}</div>
            )}

            {/* Import Summary */}
            {importSummary && (
              <div
                className={`${styles.callout} ${styles.calloutInfo}`}
                data-testid="import-summary"
              >
                <strong>
                  {getBundleKindMeta(importSummary.bundleKind).badge} imported (
                  {importSummary.bundleLabel}):
                </strong>
                <div className={styles.summaryGrid}>
                  <div className={styles.summaryItem}>
                    <div className={styles.summaryVal}>{importSummary.importedBlobs}</div>
                    <div className={styles.summaryLabel}>Blobs Stored</div>
                  </div>
                  <div className={styles.summaryItem}>
                    <div className={styles.summaryVal}>{importSummary.skippedBlobs}</div>
                    <div className={styles.summaryLabel}>Blobs Skipped (Deduplicated)</div>
                  </div>
                  <div className={styles.summaryItem}>
                    <div className={styles.summaryVal}>{importSummary.mergedEntities}</div>
                    <div className={styles.summaryLabel}>Records Merged</div>
                  </div>
                </div>
                {importSummary.primarySetlistId && (
                  <div className={styles.importConfirmActions}>
                    <button
                      type="button"
                      className={styles.btnPrimary}
                      data-testid="transfer-open-setlist-btn"
                      onClick={() => {
                        if (importSummary.primarySetlistId) {
                          openSetlist(importSummary.primarySetlistId);
                        }
                      }}
                    >
                      Open Setlist →
                    </button>
                  </div>
                )}
                {importSummary.missingPdfCount > 0 && (
                  <p className={styles.settingHelp} data-testid="missing-pdf-warning">
                    Note: {importSummary.missingPdfCount} referenced PDF
                    {importSummary.missingPdfCount === 1 ? ' is' : 's are'} not stored on this
                    device yet. Import a full .gigbundle with PDFs or link the scans locally to view
                    them.
                  </p>
                )}
              </div>
            )}
          </section>

          {/* Section 3 — Storage & Library Summary */}
          <section className={styles.section} aria-labelledby="section-storage-library">
            <div className={styles.sectionHeader}>
              <h2 id="section-storage-library" className={styles.sectionTitle}>
                Storage &amp; Library Summary
              </h2>
            </div>

            {storageEstimate ? (
              <div className={styles.storageEstimateWrapper}>
                <div className={styles.storageEstimateHeader}>
                  <span className={styles.storageEstimateText}>
                    {formatBytes(storageEstimate.usage)} used / {formatBytes(storageEstimate.quota)}{' '}
                    total
                  </span>
                  <span className={styles.storageEstimatePercent}>
                    {usagePercent < 0.1 ? '<0.1%' : `${usagePercent.toFixed(1)}%`}
                  </span>
                </div>
                <div
                  className={styles.storageProgressBar}
                  role="progressbar"
                  aria-valuenow={Math.round(usagePercent)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label="Storage capacity used"
                >
                  <div
                    className={styles.storageProgressFill}
                    style={{
                      width: `${Math.min(Math.max(usagePercent, 0.5), 100)}%`,
                    }}
                  />
                </div>
              </div>
            ) : (
              <span className={styles.settingHelp}>Storage estimate unavailable</span>
            )}

            {/* Compact Metric Ribbon */}
            <div className={styles.metricRibbon} data-testid="transfer-stats-grid">
              <span className={styles.metricItem}>
                <strong>{projects.length}</strong> Projects
              </span>
              <span className={styles.metricSep} aria-hidden="true">
                ·
              </span>
              <span className={styles.metricItem}>
                <strong>{books.length}</strong> Books
              </span>
              <span className={styles.metricSep} aria-hidden="true">
                ·
              </span>
              <span className={styles.metricItem}>
                <strong>{pdfFiles.length}</strong> PDFs
              </span>
              <span className={styles.metricSep} aria-hidden="true">
                ·
              </span>
              <span className={styles.metricItem}>
                <strong>{songs.length}</strong> Songs
              </span>
              <span className={styles.metricSep} aria-hidden="true">
                ·
              </span>
              <span className={styles.metricItem}>
                <strong>{charts.length}</strong> Charts
              </span>
              <span className={styles.metricSep} aria-hidden="true">
                ·
              </span>
              <span className={styles.metricItem}>
                <strong>{setlists.length}</strong> <span>Setlists</span>
              </span>
            </div>
          </section>

          {/* Section 4 — Danger Zone: Reset Local Library */}
          <section
            className={`${styles.section} ${styles.dangerSection}`}
            aria-labelledby="section-reset-library"
          >
            <div className={styles.sectionHeader}>
              <h2
                id="section-reset-library"
                className={`${styles.sectionTitle} ${styles.dangerTitle}`}
              >
                Reset Local Library
              </h2>
              <p className={styles.sectionDesc}>
                Permanently erase all local books, PDFs, songs, charts, setlists, and settings from
                this device.
              </p>
            </div>

            {!showResetConfirm ? (
              <div className={styles.buttonRow}>
                <button
                  type="button"
                  data-testid="reset-library-btn"
                  className={styles.btnDangerOutline}
                  onClick={() => {
                    setResetError(null);
                    setShowResetConfirm(true);
                  }}
                >
                  Reset Local Library…
                </button>
              </div>
            ) : (
              <div className={styles.dangerConfirmBox} data-testid="reset-library-confirm">
                <p className={styles.dangerConfirmText}>
                  <strong>This cannot be undone.</strong> We strongly recommend exporting a{' '}
                  <code>.gigbundle</code> backup above before erasing your local library.
                </p>
                <div className={styles.buttonRow}>
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    disabled={isResetting}
                    onClick={() => {
                      setShowResetConfirm(false);
                      setResetError(null);
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    data-testid="confirm-reset-library-btn"
                    className={styles.btnDanger}
                    disabled={isResetting}
                    onClick={handleConfirmReset}
                  >
                    {isResetting ? 'Erasing local library...' : 'Erase Everything & Reload'}
                  </button>
                </div>
              </div>
            )}

            {resetError && (
              <div className={`${styles.callout} ${styles.calloutError}`}>{resetError}</div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
