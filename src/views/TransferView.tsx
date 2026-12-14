import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { BundleScope } from '../model/types';
import { exportBundle, type ImportBundleResult, importBundle } from '../services/bundleService';
import { resetLocalAppData } from '../services/resetService';
import {
  booksSignal,
  chartsSignal,
  openLibrary,
  pdfFilesSignal,
  projectsSignal,
  setlistsSignal,
  songsSignal,
} from '../state/appState';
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
  const [includeBlobs, setIncludeBlobs] = useState<boolean>(true);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccess, setExportSuccess] = useState<string | null>(null);

  // Import form state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [isImporting, setIsImporting] = useState<boolean>(false);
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

      if (exportScope === 'project' && !targetId) {
        throw new Error('Please select a project to export.');
      }
      if (exportScope === 'setlist' && !targetId) {
        throw new Error('Please select a setlist to export.');
      }

      const result = await exportBundle({
        scope: exportScope,
        targetId,
        includeBlobs: exportScope === 'books' ? false : includeBlobs,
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

      setExportSuccess(`Downloaded "${result.filename}" successfully.`);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExporting(false);
    }
  };

  const processImportFile = async (file: File) => {
    setIsImporting(true);
    setImportError(null);
    setImportSummary(null);

    try {
      const summary = await importBundle(file);
      setImportSummary(summary);
      await refreshStorageInfo();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsImporting(false);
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

  const handleFileChange = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) {
      await processImportFile(file);
    }
  };

  const handleDrop = async (event: DragEvent) => {
    event.preventDefault();
    setIsDragOver(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      await processImportFile(file);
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
            ← Back to Library
          </button>
          <div className={styles.headerTitleWrapper}>
            <h1 className={styles.viewTitle}>Transfer &amp; Backup</h1>
            <p className={styles.viewSubtitle}>
              Cross-platform export, restore, and storage utilization
            </p>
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
                Export your library, project, or setlist to a standalone .gigbundle ZIP (with PDF
                scans and audio) or lightweight .json metadata file.
              </p>
            </div>

            {/* Export Scope Selector */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Export Scope</span>
                <span className={styles.settingHelp}>
                  Choose whether to export the entire library, a single project, a setlist, or book
                  index definitions.
                </span>
              </div>
              <div className={styles.segmentedGroup} aria-label="Export Scope">
                {SCOPE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`${styles.segmentedBtn} ${
                      exportScope === opt.id ? styles.segmentedBtnActive : ''
                    }`}
                    onClick={() => setExportScope(opt.id)}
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
                  <span className={styles.settingHelp}>
                    Select which project to include in this backup bundle.
                  </span>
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
                  <span className={styles.settingHelp}>
                    Select which setlist and referenced tunes to export.
                  </span>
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

            {/* Include Blobs Toggle */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>
                  Include PDF &amp; Audio files (.gigbundle ZIP)
                </span>
                <span className={styles.settingHelp}>
                  {exportScope === 'books'
                    ? 'Book index exports contain tune page mapping coordinates only, never copyrighted scan bytes.'
                    : 'When enabled, packs physical PDF scans and audio into a standalone .gigbundle ZIP. When disabled, exports lightweight JSON metadata.'}
                </span>
              </div>
              <button
                type="button"
                className={styles.toggleRow}
                disabled={exportScope === 'books'}
                onClick={() => setIncludeBlobs((prev) => !prev)}
                aria-pressed={exportScope !== 'books' && includeBlobs}
                aria-label="Include PDF & Audio files (.gigbundle ZIP)"
              >
                <span className={styles.settingHelp}>
                  {exportScope === 'books'
                    ? 'Off (Indexes only)'
                    : includeBlobs
                      ? 'Included'
                      : 'Excluded'}
                </span>
                <div
                  className={`${styles.toggleSwitch} ${
                    exportScope !== 'books' && includeBlobs ? styles.toggleSwitchChecked : ''
                  }`}
                >
                  <div
                    className={`${styles.toggleThumb} ${
                      exportScope !== 'books' && includeBlobs ? styles.toggleThumbChecked : ''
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
              <div className={`${styles.callout} ${styles.calloutSuccess}`}>{exportSuccess}</div>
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
                Restore a backup or transfer data from another iPad, Mac, or PC. Content-addressed
                scans are automatically deduplicated against your local OPFS cache.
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
                accept=".gigbundle,.json,application/json"
                className={styles.hiddenFileInput}
                onChange={handleFileChange}
                data-testid="transfer-import-input"
                aria-label="Import .gigbundle or .json file"
              />
              <div className={styles.dropzoneIcon} aria-hidden="true">
                📦
              </div>
              <p className={styles.dropzoneTitle}>
                {isImporting
                  ? 'Importing bundle...'
                  : 'Drop .gigbundle or .json here, or click to browse'}
              </p>
              <p className={styles.dropzoneHelp}>
                Accepts standalone .gigbundle ZIP archives or JSON metadata exports
              </p>
            </div>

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
                <strong>Import completed successfully:</strong>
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
              </div>
            )}
          </section>

          {/* Section 3 — Storage & Library Summary */}
          <section className={styles.section} aria-labelledby="section-storage-library">
            <div className={styles.sectionHeader}>
              <h2 id="section-storage-library" className={styles.sectionTitle}>
                Storage &amp; Library Summary
              </h2>
              <p className={styles.sectionDesc}>
                Overview of local device disk storage allocation and total library counts.
              </p>
            </div>

            {/* Storage Usage Bar */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Device Storage Quota</span>
                <span className={styles.settingHelp}>
                  Capacity utilized by OPFS sheet music scans, audio, and IndexedDB metadata.
                </span>
              </div>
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

            {/* Entity Counts Grid */}
            <div className={styles.statsGrid} data-testid="transfer-stats-grid">
              <div className={styles.statCard}>
                <div className={styles.statNumber}>{projects.length}</div>
                <div className={styles.statTitle}>Projects</div>
              </div>
              <div className={styles.statCard}>
                <div className={styles.statNumber}>{books.length}</div>
                <div className={styles.statTitle}>Books</div>
              </div>
              <div className={styles.statCard}>
                <div className={styles.statNumber}>{pdfFiles.length}</div>
                <div className={styles.statTitle}>PDFs</div>
              </div>
              <div className={styles.statCard}>
                <div className={styles.statNumber}>{songs.length}</div>
                <div className={styles.statTitle}>Songs</div>
              </div>
              <div className={styles.statCard}>
                <div className={styles.statNumber}>{charts.length}</div>
                <div className={styles.statTitle}>Charts</div>
              </div>
              <div className={styles.statCard}>
                <div className={styles.statNumber}>{setlists.length}</div>
                <div className={styles.statTitle}>Setlists</div>
              </div>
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
                Permanently erase all local books, PDF scans, songs, charts, setlists, annotations,
                audio tracks, and preferences from this device to start from a clean slate.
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
