import { useCallback, useEffect, useState } from 'preact/hooks';
import { usePwaUpdate } from '../hooks/usePwaUpdate';
import type { InstrumentTransposition } from '../model/types';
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

const DEFAULT_PEDAL_NEXT = ['ArrowRight', 'ArrowDown', 'PageDown', ' '];
const DEFAULT_PEDAL_PREV = ['ArrowLeft', 'ArrowUp', 'PageUp'];

function formatKeyDisplay(key: string): string {
  if (key === ' ' || key === 'Space') return 'Space ␣';
  if (key === 'ArrowRight') return '→ Right';
  if (key === 'ArrowLeft') return '← Left';
  if (key === 'ArrowUp') return '↑ Up';
  if (key === 'ArrowDown') return '↓ Down';
  if (key === 'PageDown') return 'Page Down';
  if (key === 'PageUp') return 'Page Up';
  if (key === 'Enter') return 'Enter ↵';
  return key;
}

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

  // Gig-Safety & Storage state
  const [isPersisted, setIsPersisted] = useState<boolean | null>(null);
  const [isRequestingPersist, setIsRequestingPersist] = useState<boolean>(false);
  const [storageEstimate, setStorageEstimate] = useState<{ usage: number; quota: number } | null>(
    null,
  );

  // Pedal Learn Mode state
  const [learningTarget, setLearningTarget] = useState<'next' | 'prev' | null>(null);

  useEffect(() => {
    if (!learningTarget) return;

    const handleLearnKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Tab') return;

      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        setLearningTarget(null);
        return;
      }

      const keyToStore = e.key;

      if (learningTarget === 'next') {
        const existing = settings.pedalNextKeys ?? DEFAULT_PEDAL_NEXT;
        if (!existing.includes(keyToStore)) {
          void updateSettings({ pedalNextKeys: [...existing, keyToStore] });
        }
      } else if (learningTarget === 'prev') {
        const existing = settings.pedalPrevKeys ?? DEFAULT_PEDAL_PREV;
        if (!existing.includes(keyToStore)) {
          void updateSettings({ pedalPrevKeys: [...existing, keyToStore] });
        }
      }

      setLearningTarget(null);
    };

    window.addEventListener('keydown', handleLearnKeyDown, true);
    return () => window.removeEventListener('keydown', handleLearnKeyDown, true);
  }, [learningTarget, settings.pedalNextKeys, settings.pedalPrevKeys]);

  const handleResetPedalDefaults = async () => {
    await updateSettings({
      pedalNextKeys: DEFAULT_PEDAL_NEXT,
      pedalPrevKeys: DEFAULT_PEDAL_PREV,
    });
    setLearningTarget(null);
  };

  const handleRemoveKey = (target: 'next' | 'prev', keyToRemove: string) => {
    if (target === 'next') {
      const current = settings.pedalNextKeys ?? DEFAULT_PEDAL_NEXT;
      void updateSettings({
        pedalNextKeys: current.filter((k) => k !== keyToRemove),
      });
    } else {
      const current = settings.pedalPrevKeys ?? DEFAULT_PEDAL_PREV;
      void updateSettings({
        pedalPrevKeys: current.filter((k) => k !== keyToRemove),
      });
    }
  };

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

  const hasServiceWorker = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  const isOfflineReady = offlineReady && hasServiceWorker;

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
            <h1 className={styles.viewTitle}>Settings</h1>
            <p className={styles.viewSubtitle}>
              Stage &amp; reader preferences, gig-safety status, and PWA updates
            </p>
          </div>
        </div>
      </header>

      <div className={styles.content}>
        <div className={styles.contentInner}>
          {/* PWA Update Card (when update is available) */}
          {needRefresh && (
            <section className={styles.updateCard} aria-label="Update notification">
              <div className={styles.updateContent}>
                <h2 className={styles.updateTitle}>Update available — Reload now</h2>
                <p className={styles.updateText}>
                  A new version of HipFolio is ready to be applied. Reload to complete the update.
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
                Stage &amp; Reader Preferences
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
                  Automatically transposes 12-key fakebooks and charts to your instrument's written
                  key.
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
                  Displays a non-blocking prompt when opening multi-page charts in portrait
                  orientation.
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

            {/* White-Margin Auto-Crop toggle */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>White-Margin Auto-Crop</span>
                <span className={styles.settingHelp}>
                  Automatically trims blank scanner borders and margins to maximize sheet music size
                  on stage.
                </span>
              </div>
              <button
                type="button"
                className={styles.toggleRow}
                onClick={() =>
                  void updateSettings({
                    autoCropMargins: !settings.autoCropMargins,
                  })
                }
                aria-pressed={settings.autoCropMargins}
                aria-label="White-Margin Auto-Crop"
                data-testid="toggle-auto-crop"
              >
                <span className={styles.settingHelp}>
                  {settings.autoCropMargins ? 'Enabled' : 'Disabled'}
                </span>
                <div
                  className={`${styles.toggleSwitch} ${
                    settings.autoCropMargins ? styles.toggleSwitchChecked : ''
                  }`}
                >
                  <div
                    className={`${styles.toggleThumb} ${
                      settings.autoCropMargins ? styles.toggleThumbChecked : ''
                    }`}
                  />
                </div>
              </button>
            </div>

            {/* Multi-Page Charts (>2 pages) mode */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Multi-Page Charts (&gt;2 pages)</span>
                <span className={styles.settingHelp}>
                  Choose between standard paged turns (portrait 1-page / landscape 2-page spread) or
                  a continuous vertical scroll.
                </span>
              </div>
              <div
                className={styles.segmentedGroup}
                aria-label="Multi-Page Charts mode"
                data-testid="multipage-scroll-mode"
              >
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.multiPageScrollMode === 'paged' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ multiPageScrollMode: 'paged' })}
                  aria-pressed={settings.multiPageScrollMode === 'paged'}
                  data-testid="scroll-mode-paged"
                >
                  Paged
                </button>
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.multiPageScrollMode === 'continuous' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ multiPageScrollMode: 'continuous' })}
                  aria-pressed={settings.multiPageScrollMode === 'continuous'}
                  data-testid="scroll-mode-continuous"
                >
                  Continuous Scroll
                </button>
              </div>
            </div>

            {/* Landscape 2-page spread step selector */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Landscape 2-page spread step</span>
                <span className={styles.settingHelp}>
                  Controls whether advancing pages in landscape spread advances by 1 page or 2 pages
                  at once.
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

          {/* Section: Bluetooth / USB Pedal Mapping */}
          <section
            className={styles.section}
            aria-labelledby="section-pedal-mapping"
            data-testid="pedal-mapping-section"
          >
            <div className={styles.sectionHeader}>
              <h2 id="section-pedal-mapping" className={styles.sectionTitle}>
                Bluetooth / USB Pedal Mapping ("Learn Mode")
              </h2>
              <p className={styles.sectionDesc}>
                Configure foot pedals or wireless remotes (PageFlip, AirTurn, Coda Stomp, Bluetooth
                keyboards).
              </p>
            </div>

            {learningTarget && (
              <div className={styles.learnBanner} data-testid="learn-banner">
                <div className={styles.learnBannerText}>
                  <strong>Listening for pedal or key...</strong> Press any pedal or keyboard key to
                  map to{' '}
                  <span className={styles.learnHighlight}>
                    {learningTarget === 'next' ? 'Next Page' : 'Previous Page'}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => setLearningTarget(null)}
                  data-testid="learn-cancel-btn"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Next Page Pedal Mapping */}
            <div className={styles.pedalGroup}>
              <div className={styles.pedalGroupHeader}>
                <div>
                  <div className={styles.pedalGroupTitle}>Next Page / Advance</div>
                  <div className={styles.settingHelp}>
                    Keys that advance to the next page or tune
                  </div>
                </div>
                <button
                  type="button"
                  className={`${styles.learnBtn} ${
                    learningTarget === 'next' ? styles.learnBtnActive : ''
                  }`}
                  onClick={() => setLearningTarget((cur) => (cur === 'next' ? null : 'next'))}
                  data-testid="learn-next-pedal-btn"
                  aria-pressed={learningTarget === 'next'}
                >
                  {learningTarget === 'next' ? 'Listening...' : 'Learn Next Pedal'}
                </button>
              </div>
              <div className={styles.chipList} data-testid="pedal-next-chips">
                {(settings.pedalNextKeys ?? DEFAULT_PEDAL_NEXT).map((key) => (
                  <span key={key} className={styles.pedalChip}>
                    <span className={styles.chipKeyText}>{formatKeyDisplay(key)}</span>
                    <button
                      type="button"
                      className={styles.chipDeleteBtn}
                      onClick={() => handleRemoveKey('next', key)}
                      aria-label={`Remove ${key} from Next Page`}
                      title={`Remove ${key}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
                {(settings.pedalNextKeys ?? DEFAULT_PEDAL_NEXT).length === 0 && (
                  <span className={styles.emptyChips}>No keys mapped</span>
                )}
              </div>
            </div>

            {/* Previous Page Pedal Mapping */}
            <div className={styles.pedalGroup}>
              <div className={styles.pedalGroupHeader}>
                <div>
                  <div className={styles.pedalGroupTitle}>Previous Page / Backward</div>
                  <div className={styles.settingHelp}>
                    Keys that return to the previous page or tune
                  </div>
                </div>
                <button
                  type="button"
                  className={`${styles.learnBtn} ${
                    learningTarget === 'prev' ? styles.learnBtnActive : ''
                  }`}
                  onClick={() => setLearningTarget((cur) => (cur === 'prev' ? null : 'prev'))}
                  data-testid="learn-prev-pedal-btn"
                  aria-pressed={learningTarget === 'prev'}
                >
                  {learningTarget === 'prev' ? 'Listening...' : 'Learn Prev Pedal'}
                </button>
              </div>
              <div className={styles.chipList} data-testid="pedal-prev-chips">
                {(settings.pedalPrevKeys ?? DEFAULT_PEDAL_PREV).map((key) => (
                  <span key={key} className={styles.pedalChip}>
                    <span className={styles.chipKeyText}>{formatKeyDisplay(key)}</span>
                    <button
                      type="button"
                      className={styles.chipDeleteBtn}
                      onClick={() => handleRemoveKey('prev', key)}
                      aria-label={`Remove ${key} from Previous Page`}
                      title={`Remove ${key}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
                {(settings.pedalPrevKeys ?? DEFAULT_PEDAL_PREV).length === 0 && (
                  <span className={styles.emptyChips}>No keys mapped</span>
                )}
              </div>
            </div>

            {/* Reset Defaults and Cancel footer */}
            <div className={styles.pedalFooter}>
              <button
                type="button"
                className={styles.btnSecondary}
                onClick={handleResetPedalDefaults}
                data-testid="reset-pedal-defaults-btn"
              >
                Reset Defaults
              </button>
              {learningTarget && (
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => setLearningTarget(null)}
                >
                  Cancel
                </button>
              )}
            </div>
          </section>

          {/* Section 2 — Gig-Safety & Offline Status */}
          <section className={styles.section} aria-labelledby="section-gig-safety">
            <div className={styles.sectionHeader}>
              <h2 id="section-gig-safety" className={styles.sectionTitle}>
                Gig-Safety &amp; Offline Status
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
                  Checks whether the Service Worker and Web Worker assets are primed for offline
                  use.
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
                  Current storage footprint used by HipFolio PDFs and IndexedDB.
                </span>
              </div>
              <div>
                {storageEstimate ? (
                  <span
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontWeight: 'var(--font-weight-bold)',
                    }}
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

            <div className={styles.statsGrid} data-testid="settings-stats-grid">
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
      </div>
    </div>
  );
}
