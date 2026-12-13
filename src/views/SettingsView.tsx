import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { usePwaUpdate } from '../hooks/usePwaUpdate';
import type { BundleScope, InstrumentTransposition } from '../model/types';
import { type ImportBundleResult, exportBundle, importBundle } from '../services/bundleService';
import {
  activeView,
  booksSignal,
  chartsSignal,
  pdfFilesSignal,
  projectsSignal,
  setlistsSignal,
  settingsSignal,
  songsSignal,
  updateSettings,
} from '../state/appState';
import styles from './SettingsView.module.css';

export interface SettingsViewProps {
  onBack?: () => void;
}

const INSTRUMENT_OPTIONS: { id: InstrumentTransposition; label: string }[] = [
  { id: 'C', label: 'C (Concert)' },
  { id: 'Bb', label: 'B♭' },
  { id: 'Eb', label: 'E♭' },
  { id: 'Bass', label: 'Bass' },
];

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

export function SettingsView({ onBack }: SettingsViewProps) {
  const settings = settingsSignal.value;
  const projects = projectsSignal.value;
  const books = booksSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const songs = songsSignal.value;
  const charts = chartsSignal.value;
  const setlists = setlistsSignal.value;

  const { needRefresh, offlineReady, applyUpdate, dismissUpdate } = usePwaUpdate();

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
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<ImportBundleResult | null>(null);

  // Gig-Safety & Storage state
  const [isPersisted, setIsPersisted] = useState<boolean | null>(null);
  const [isRequestingPersist, setIsRequestingPersist] = useState<boolean>(false);
  const [storageEstimate, setStorageEstimate] = useState<{ usage: number; quota: number } | null>(
    null,
  );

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
    if (typeof navigator !== 'undefined' && navigator.storage) {
      try {
        if (navigator.storage.persisted) {
          const persisted = await navigator.storage.persisted();
          setIsPersisted(persisted);
        }
        if (navigator.storage.estimate) {
          const estimate = await navigator.storage.estimate();
          if (estimate.usage !== undefined && estimate.quota !== undefined) {
            setStorageEstimate({
              usage: estimate.usage,
              quota: estimate.quota,
            });
          }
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
      activeView.value = 'library';
    }
  };

  const handleRequestPersist = async () => {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      setIsRequestingPersist(true);
      try {
        const granted = await navigator.storage.persist();
        setIsPersisted(granted);
      } catch (err) {
        console.error('Request persistent storage error:', err);
      } finally {
        setIsRequestingPersist(false);
      }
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

      const blobPart: BlobPart =
        typeof result.data === 'string'
          ? result.data
          : (result.data.buffer.slice(
              result.data.byteOffset,
              result.data.byteOffset + result.data.byteLength,
            ) as ArrayBuffer);
      const blob = new Blob([blobPart], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = result.filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);

      setExportSuccess(`Downloaded "${result.filename}" successfully.`);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsExporting(false);
    }
  };

  const handleFileChange = async (event: Event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    setIsImporting(true);
    setImportError(null);
    setImportSummary(null);

    try {
      const arrayBuffer = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuffer);
      const summary = await importBundle(bytes);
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

  const hasServiceWorker = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  const isOfflineReady = offlineReady && hasServiceWorker;

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <button
          type="button"
          className={styles.backButton}
          onClick={handleBack}
          aria-label="Back to Library"
        >
          ← Back to Library
        </button>
        <div className={styles.headerTitleWrapper}>
          <h1 className={styles.viewTitle}>Settings & Backup</h1>
          <p className={styles.viewSubtitle}>
            Preferences, gig-safety status, and cross-platform transfer
          </p>
        </div>
      </header>

      {/* PWA Update Card (when update is available) */}
      {needRefresh && (
        <section className={styles.updateCard} aria-label="Update notification">
          <div className={styles.updateContent}>
            <h2 className={styles.updateTitle}>Update available — Reload now</h2>
            <p className={styles.updateText}>
              A new version of StandBook is ready to be applied. Reload to complete the update.
            </p>
          </div>
          <div className={styles.updateActions}>
            <button type="button" className={styles.btnPrimary} onClick={applyUpdate}>
              Reload Now
            </button>
            <button type="button" className={styles.btnSecondary} onClick={dismissUpdate}>
              Dismiss
            </button>
          </div>
        </section>
      )}

      {/* Section 1 — Stage & Reader Preferences */}
      <section className={styles.section} aria-labelledby="section-stage-reader">
        <div className={styles.sectionHeader}>
          <h2 id="section-stage-reader" className={styles.sectionTitle}>
            Stage & Reader Preferences
          </h2>
          <p className={styles.sectionDesc}>
            Tailor visual contrast, key transpositions, and page turning for stage performance.
          </p>
        </div>

        {/* Theme Toggle */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Display Theme</span>
            <span className={styles.settingHelp}>
              Stage Dark preserves night vision under stage lights; Daylight offers high ambient
              clarity.
            </span>
          </div>
          <div className={styles.segmentedGroup} aria-label="Display Theme">
            <button
              type="button"
              className={`${styles.segmentedBtn} ${
                settings.theme === 'stage' ? styles.segmentedBtnActive : ''
              }`}
              onClick={() => void updateSettings({ theme: 'stage' })}
              aria-pressed={settings.theme === 'stage'}
            >
              Stage Dark
            </button>
            <button
              type="button"
              className={`${styles.segmentedBtn} ${
                settings.theme === 'light' ? styles.segmentedBtnActive : ''
              }`}
              onClick={() => void updateSettings({ theme: 'light' })}
              aria-pressed={settings.theme === 'light'}
            >
              Daylight
            </button>
          </div>
        </div>

        {/* Active Instrument Selector */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Active Instrument Transposition</span>
            <span className={styles.settingHelp}>
              Automatically transposes 12-key fakebooks and charts to your instrument's written key.
            </span>
          </div>
          <div className={styles.segmentedGroup} aria-label="Active Instrument">
            {INSTRUMENT_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={`${styles.segmentedBtn} ${
                  settings.activeInstrument === opt.id ? styles.segmentedBtnActive : ''
                }`}
                onClick={() => void updateSettings({ activeInstrument: opt.id })}
                aria-pressed={settings.activeInstrument === opt.id}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Cue to rotate iPad toggle */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Cue to rotate iPad for 2+ page charts</span>
            <span className={styles.settingHelp}>
              Displays a non-blocking prompt when opening multi-page charts in portrait orientation.
            </span>
          </div>
          <button
            type="button"
            className={styles.toggleRow}
            onClick={() =>
              void updateSettings({
                cueRotateForMultiPage: !settings.cueRotateForMultiPage,
              })
            }
            aria-pressed={settings.cueRotateForMultiPage}
            aria-label="Cue to rotate iPad for 2+ page charts"
          >
            <span className={styles.settingHelp}>
              {settings.cueRotateForMultiPage ? 'Enabled' : 'Disabled'}
            </span>
            <div
              className={`${styles.toggleSwitch} ${
                settings.cueRotateForMultiPage ? styles.toggleSwitchChecked : ''
              }`}
            >
              <div
                className={`${styles.toggleThumb} ${
                  settings.cueRotateForMultiPage ? styles.toggleThumbChecked : ''
                }`}
              />
            </div>
          </button>
        </div>

        {/* Landscape 2-page spread step selector */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Landscape 2-page spread step</span>
            <span className={styles.settingHelp}>
              Controls whether advancing pages in landscape spread advances by 1 page or 2 pages at
              once.
            </span>
          </div>
          <div className={styles.segmentedGroup} aria-label="Landscape 2-page spread step">
            <button
              type="button"
              className={`${styles.segmentedBtn} ${
                settings.landscapeSpreadStep === 1 ? styles.segmentedBtnActive : ''
              }`}
              onClick={() => void updateSettings({ landscapeSpreadStep: 1 })}
              aria-pressed={settings.landscapeSpreadStep === 1}
            >
              1 page
            </button>
            <button
              type="button"
              className={`${styles.segmentedBtn} ${
                settings.landscapeSpreadStep === 2 ? styles.segmentedBtnActive : ''
              }`}
              onClick={() => void updateSettings({ landscapeSpreadStep: 2 })}
              aria-pressed={settings.landscapeSpreadStep === 2}
            >
              2 pages
            </button>
          </div>
        </div>
      </section>

      {/* Section 2 — Cross-Platform Export & Import */}
      <section className={styles.section} aria-labelledby="section-export-import">
        <div className={styles.sectionHeader}>
          <h2 id="section-export-import" className={styles.sectionTitle}>
            Cross-Platform Export & Import
          </h2>
          <p className={styles.sectionDesc}>
            Transfer your library or backup between PC, iPad, and Android using versioned .gigbundle
            ZIP or metadata JSON files.
          </p>
        </div>

        {/* Export Scope Selector */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Export Scope</span>
            <span className={styles.settingHelp}>
              Select whether to export everything, a specific project, a single setlist, or book
              indexes.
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

        {/* Project Selector (when scope is project) */}
        {exportScope === 'project' && (
          <div className={styles.settingRow}>
            <div className={styles.settingMeta}>
              <label htmlFor="export-project-select" className={styles.settingLabel}>
                Target Project
              </label>
              <span className={styles.settingHelp}>
                Choose which project to include in this backup.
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

        {/* Setlist Selector (when scope is setlist) */}
        {exportScope === 'setlist' && (
          <div className={styles.settingRow}>
            <div className={styles.settingMeta}>
              <label htmlFor="export-setlist-select" className={styles.settingLabel}>
                Target Setlist
              </label>
              <span className={styles.settingHelp}>
                Choose which setlist and referenced charts to export.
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
            <span className={styles.settingLabel}>Include PDF & Audio files (.gigbundle ZIP)</span>
            <span className={styles.settingHelp}>
              {exportScope === 'books'
                ? 'Book indexes export tune locations and metadata only, never copyrighted scan bytes.'
                : 'Checked exports a standalone .gigbundle ZIP with scans and audio. Unchecked exports lightweight .json metadata.'}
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

        {/* Export & Import Action Buttons */}
        <div className={styles.buttonRow}>
          <button
            type="button"
            className={styles.btnPrimary}
            onClick={handleExport}
            disabled={
              isExporting ||
              (exportScope === 'project' && !selectedProjectId) ||
              (exportScope === 'setlist' && !selectedSetlistId)
            }
          >
            {isExporting ? 'Exporting...' : 'Export Backup / Transfer'}
          </button>

          <button
            type="button"
            className={styles.btnSecondary}
            onClick={() => fileInputRef.current?.click()}
            disabled={isImporting}
          >
            {isImporting ? 'Importing...' : 'Import .gigbundle / .json'}
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept=".gigbundle,.json,application/json"
            className={styles.hiddenFileInput}
            onChange={handleFileChange}
            aria-label="Import .gigbundle or .json file"
          />
        </div>

        {/* Export Feedback */}
        {exportSuccess && (
          <div className={`${styles.callout} ${styles.calloutSuccess}`}>{exportSuccess}</div>
        )}
        {exportError && (
          <div className={`${styles.callout} ${styles.calloutError}`}>{exportError}</div>
        )}

        {/* Import Feedback & Summary */}
        {importError && (
          <div className={`${styles.callout} ${styles.calloutError}`}>{importError}</div>
        )}

        {importSummary && (
          <div className={`${styles.callout} ${styles.calloutInfo}`}>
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

      {/* Section 3 — Gig-Safety & Offline Status */}
      <section className={styles.section} aria-labelledby="section-gig-safety">
        <div className={styles.sectionHeader}>
          <h2 id="section-gig-safety" className={styles.sectionTitle}>
            Gig-Safety & Offline Status
          </h2>
          <p className={styles.sectionDesc}>
            Verify offline readiness, persistent local storage protection, and inspect library
            statistics.
          </p>
        </div>

        {/* Offline Ready Status */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Stage Offline Readiness</span>
            <span className={styles.settingHelp}>
              Checks whether the Service Worker and Web Worker assets are primed for offline use.
            </span>
          </div>
          <div>
            {isOfflineReady ? (
              <span className={`${styles.statusBadge} ${styles.statusSuccess}`}>
                Offline Ready ✓
              </span>
            ) : hasServiceWorker ? (
              <span className={`${styles.statusBadge} ${styles.statusWarning}`}>
                Caching App Shell...
              </span>
            ) : (
              <span className={`${styles.statusBadge} ${styles.statusWarning}`}>
                Service Worker Unavailable
              </span>
            )}
          </div>
        </div>

        {/* Persistent Storage */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Persistent Storage Status</span>
            <span className={styles.settingHelp}>
              Protects OPFS PDF blobs and IndexedDB metadata against eviction by iPadOS / Chrome
              under low disk pressure.
            </span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
            {isPersisted === true ? (
              <span className={`${styles.statusBadge} ${styles.statusSuccess}`}>
                Persisted (Protected against eviction) ✓
              </span>
            ) : isPersisted === false ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                <span className={`${styles.statusBadge} ${styles.statusWarning}`}>
                  Not Persisted (May be evicted)
                </span>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={handleRequestPersist}
                  disabled={isRequestingPersist}
                >
                  {isRequestingPersist ? 'Requesting...' : 'Request Persistent Storage'}
                </button>
              </div>
            ) : (
              <span className={`${styles.statusBadge} ${styles.statusInfo}`}>
                Checking Status...
              </span>
            )}
          </div>
        </div>

        {/* Storage Usage Readout */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Device Storage Quota</span>
            <span className={styles.settingHelp}>
              Current storage footprint used by StandBook PDFs and IndexedDB.
            </span>
          </div>
          <div>
            {storageEstimate ? (
              <span
                style={{ fontFamily: 'var(--font-mono)', fontWeight: 'var(--font-weight-bold)' }}
              >
                {formatBytes(storageEstimate.usage)} used / {formatBytes(storageEstimate.quota)}{' '}
                available
              </span>
            ) : (
              <span className={styles.settingHelp}>Storage estimate unavailable</span>
            )}
          </div>
        </div>

        {/* Library Stats Summary */}
        <div className={styles.settingRow}>
          <div className={styles.settingMeta}>
            <span className={styles.settingLabel}>Library Statistics</span>
            <span className={styles.settingHelp}>
              Total entity counts across local projects, fakebooks, tunes, and setlists.
            </span>
          </div>
        </div>

        <div className={styles.statsGrid}>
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
    </div>
  );
}
