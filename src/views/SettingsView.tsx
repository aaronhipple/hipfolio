import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronUp,
  IconX,
} from '../components/Icons';
import { OnboardingGuide } from '../components/OnboardingGuide';
import { type PwaUpdateCheckResult, usePwaUpdate } from '../hooks/usePwaUpdate';
import type { InstrumentTransposition } from '../model/types';
import { type IntegrityRepairReport, repairDatabaseIntegrity } from '../services/integrityService';
import {
  booksSignal,
  chartsSignal,
  hydrateAppState,
  openLibrary,
  pdfFilesSignal,
  projectsSignal,
  setlistsSignal,
  settingsSignal,
  songsSignal,
  updateSettings,
} from '../state/appState';
import { detectPwaEnvironment } from '../utils/pwaEnvironment';
import styles from './SettingsView.module.css';

export interface SettingsViewProps {
  onBack?: () => void;
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const INSTRUMENT_OPTIONS: { id: InstrumentTransposition; label: string }[] = [
  { id: 'C', label: 'C (Concert)' },
  { id: 'Bb', label: 'B♭' },
  { id: 'Eb', label: 'E♭' },
  { id: 'Bass', label: 'Bass' },
];

const CANONICAL_TRANSPOSITIONS: readonly InstrumentTransposition[] = ['C', 'Bb', 'Eb', 'Bass'];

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

function formatBuildTime(iso: string): string {
  if (!iso) return 'Development build';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatUpdateCheckStatus(status: PwaUpdateCheckResult | null): string | null {
  switch (status) {
    case 'up-to-date':
      return 'Up to date';
    case 'downloading':
      return 'Update found — downloading in background…';
    case 'update-found':
      return 'Update available — tap Reload Now to apply';
    case 'unsupported':
      return 'Updates unavailable in this browser';
    case 'error':
      return 'Could not check for updates (offline?)';
    default:
      return null;
  }
}

export function SettingsView({ onBack }: SettingsViewProps) {
  const settings = settingsSignal.value;
  const projects = projectsSignal.value;
  const books = booksSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const songs = songsSignal.value;
  const charts = chartsSignal.value;
  const setlists = setlistsSignal.value;

  const {
    needRefresh,
    applyingUpdate,
    offlineReady,
    checkingUpdate,
    lastCheckStatus,
    applyUpdate,
    dismissUpdate,
    checkForUpdates,
  } = usePwaUpdate();

  // Gig-Safety & Storage state
  const [isPersisted, setIsPersisted] = useState<boolean | null>(null);
  const [isRequestingPersist, setIsRequestingPersist] = useState<boolean>(false);
  const [storageEstimate, setStorageEstimate] = useState<{ usage: number; quota: number } | null>(
    null,
  );
  const [isStandalone, setIsStandalone] = useState<boolean>(
    () => detectPwaEnvironment().isStandalone,
  );
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const pwaEnv = detectPwaEnvironment({ standalone: isStandalone });
  const buildTimestamp = typeof __APP_BUILD_TIME__ !== 'undefined' ? __APP_BUILD_TIME__ : '';
  const buildGitSha = typeof __APP_GIT_SHA__ !== 'undefined' ? __APP_GIT_SHA__ : 'dev';
  const effectiveCheckStatus: PwaUpdateCheckResult | null = needRefresh
    ? 'update-found'
    : lastCheckStatus;
  const updateFeedback = formatUpdateCheckStatus(effectiveCheckStatus);

  // Pedal Learn Mode state
  const [learningTarget, setLearningTarget] = useState<'next' | 'prev' | null>(null);
  const [isOnboardingOpen, setIsOnboardingOpen] = useState(false);

  // Library Integrity Repair state
  const [isRepairingDb, setIsRepairingDb] = useState(false);
  const [repairStatus, setRepairStatus] = useState<string | null>(null);

  const handleRepairDatabase = async () => {
    setIsRepairingDb(true);
    setRepairStatus(null);
    try {
      const report: IntegrityRepairReport = await repairDatabaseIntegrity();
      await hydrateAppState();
      const totalFixed =
        report.prunedPreferredBooks +
        report.prunedProjectRefs +
        report.repairedSetlistItems +
        report.clearedDanglingRefs +
        report.deletedOrphanAnnotations +
        report.deletedOrphanSongs;
      if (totalFixed === 0) {
        setRepairStatus('No issues found');
      } else {
        setRepairStatus(`Repaired ${totalFixed} issue${totalFixed === 1 ? '' : 's'}`);
      }
    } catch (err) {
      setRepairStatus(`Repair failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsRepairingDb(false);
    }
  };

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

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const handleAppInstalled = () => {
      setDeferredPrompt(null);
      setIsStandalone(true);
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  const handleInstallApp = async () => {
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    if (choice.outcome === 'accepted') {
      setDeferredPrompt(null);
      setIsStandalone(true);
    }
  };

  const handleBack = () => {
    if (onBack) {
      onBack();
    } else {
      openLibrary();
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

  const orderedBooks = useMemo(() => {
    const byId = new Map(books.map((b) => [b.id, b]));
    const seen = new Set<string>();
    const result: typeof books = [];

    for (const id of settings.preferredBookIds) {
      const book = byId.get(id);
      if (book && !seen.has(id)) {
        seen.add(id);
        result.push(book);
      }
    }

    const remaining = books
      .filter((b) => !seen.has(b.id))
      .sort((a, b) => a.title.localeCompare(b.title));

    return [...result, ...remaining];
  }, [books, settings.preferredBookIds]);

  const bookTranspositionsHintById = useMemo(() => {
    const byBook = new Map<string, Set<InstrumentTransposition>>();
    for (const pdf of pdfFiles) {
      if (!pdf.bookId) continue;
      let set = byBook.get(pdf.bookId);
      if (!set) {
        set = new Set<InstrumentTransposition>();
        byBook.set(pdf.bookId, set);
      }
      set.add(pdf.writtenFor);
    }
    const hints = new Map<string, string>();
    for (const book of books) {
      const set = byBook.get(book.id);
      if (!set || set.size === 0) {
        hints.set(book.id, 'Unlinked');
      } else {
        hints.set(book.id, CANONICAL_TRANSPOSITIONS.filter((t) => set.has(t)).join(' · '));
      }
    }
    return hints;
  }, [books, pdfFiles]);

  const handleMoveBook = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= orderedBooks.length) return;
    const next = [...orderedBooks];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    void updateSettings({ preferredBookIds: next.map((b) => b.id) });
  };

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <div className={styles.headerLeft}>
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
              <h1 className={styles.viewTitle}>Settings</h1>
            </div>
          </div>
          <span className={styles.brandBreadcrumb} aria-hidden="true">
            HipFolio
          </span>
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
                <button
                  type="button"
                  className={styles.btnPrimary}
                  onClick={applyUpdate}
                  disabled={applyingUpdate}
                >
                  {applyingUpdate ? 'Reloading…' : 'Reload Now'}
                </button>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={dismissUpdate}
                  disabled={applyingUpdate}
                >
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
            </div>

            {/* Theme Toggle */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Display Theme</span>
              </div>
              <div className={styles.segmentedGroup} aria-label="Display Theme">
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.theme === 'system' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ theme: 'system' })}
                  aria-pressed={settings.theme === 'system'}
                >
                  System
                </button>
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.theme === 'dark' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ theme: 'dark' })}
                  aria-pressed={settings.theme === 'dark'}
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
                  Default written key for 12-key fakebooks and multi-part charts.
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

            {/* Lead Sheet Engraving Engine */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Lead Sheet Engraving Engine</span>
                <span className={styles.settingHelp}>
                  Renderer used for transposable MusicXML lead sheets.
                </span>
              </div>
              <div className={styles.segmentedGroup} aria-label="Lead Sheet Engraving Engine">
                {(
                  [
                    { id: 'osmd', label: 'OSMD (VexFlow)' },
                    { id: 'verovio', label: 'Verovio (SMuFL)' },
                  ] as const
                ).map((opt) => {
                  const isActive = (settings.musicXmlEngine ?? 'osmd') === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`${styles.segmentedBtn} ${isActive ? styles.segmentedBtnActive : ''}`}
                      data-testid={`settings-mxl-engine-${opt.id}`}
                      onClick={() => void updateSettings({ musicXmlEngine: opt.id })}
                      aria-pressed={isActive}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Cue to rotate iPad toggle */}
            <div className={`${styles.settingRow} ${styles.settingRowInline}`}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Cue to rotate iPad for 2+ page charts</span>
                <span className={styles.settingHelp}>
                  Shows a subtle rotate icon for multi-page charts in portrait.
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
            <div className={`${styles.settingRow} ${styles.settingRowInline}`}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>White-Margin Auto-Crop</span>
                <span className={styles.settingHelp}>
                  Trims blank scanner borders to maximize chart size.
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

            {/* Reading Mode */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Reading Mode</span>
                <span className={styles.settingHelp}>
                  Continuous horizontal ribbon, vertical page scroll, or classic paged turns.
                </span>
              </div>
              <div
                className={styles.segmentedGroup}
                aria-label="Reading Mode"
                data-testid="reader-mode-setting"
              >
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.readerMode === 'horizontal' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ readerMode: 'horizontal' })}
                  aria-pressed={settings.readerMode === 'horizontal'}
                  data-testid="reader-mode-horizontal"
                >
                  Horizontal Scroll
                </button>
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.readerMode === 'vertical' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ readerMode: 'vertical' })}
                  aria-pressed={settings.readerMode === 'vertical'}
                  data-testid="reader-mode-vertical"
                >
                  Vertical Scroll
                </button>
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.readerMode === 'paged' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ readerMode: 'paged' })}
                  aria-pressed={settings.readerMode === 'paged'}
                  data-testid="reader-mode-paged"
                >
                  Paged
                </button>
              </div>
            </div>

            {/* Landscape Turn Step (Continuous Ribbon) */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Landscape Turn Step (Horizontal Ribbon)</span>
                <span className={styles.settingHelp}>
                  Pages to advance per tap or foot pedal in Horizontal Scroll ribbon mode.
                </span>
              </div>
              <div
                className={styles.segmentedGroup}
                aria-label="Landscape Turn Step (Horizontal Ribbon)"
                data-testid="landscape-turn-step-setting"
              >
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    (settings.landscapeTurnStep ?? 1) === 1 ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ landscapeTurnStep: 1 })}
                  aria-pressed={(settings.landscapeTurnStep ?? 1) === 1}
                  data-testid="landscape-turn-step-1"
                >
                  1 page (Continuous)
                </button>
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.landscapeTurnStep === 2 ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ landscapeTurnStep: 2 })}
                  aria-pressed={settings.landscapeTurnStep === 2}
                  data-testid="landscape-turn-step-2"
                >
                  2 pages (Full Spread)
                </button>
              </div>
            </div>

            {/* Landscape 2-page spread step selector */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>
                  Landscape 2-page spread step (Paged mode)
                </span>
                <span className={styles.settingHelp}>
                  Pages to advance per turn when using classic Paged mode in landscape.
                </span>
              </div>
              <div
                className={styles.segmentedGroup}
                aria-label="Landscape 2-page spread step (Paged mode)"
              >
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

          {/* Section 2 — Library & Editions */}
          <section
            className={styles.section}
            aria-labelledby="section-library-editions"
            data-testid="library-editions-section"
          >
            <div className={styles.sectionHeader}>
              <h2 id="section-library-editions" className={styles.sectionTitle}>
                Library &amp; Editions
              </h2>
              <p className={styles.sectionDesc}>
                Choose how multi-edition tunes open and rank your preferred fakebooks.
              </p>
            </div>

            {/* Multi-Edition Song Tap */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Multi-Edition Song Tap</span>
                <span className={styles.settingHelp}>
                  Expand all editions inline, or open your top-ranked playable edition immediately.
                </span>
              </div>
              <div
                className={styles.segmentedGroup}
                aria-label="Multi-Edition Song Tap"
                data-testid="multi-edition-action-setting"
              >
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.multiEditionClickAction === 'expand' ? styles.segmentedBtnActive : ''
                  }`}
                  onClick={() => void updateSettings({ multiEditionClickAction: 'expand' })}
                  aria-pressed={settings.multiEditionClickAction === 'expand'}
                  data-testid="multi-edition-action-expand"
                >
                  Expand Editions
                </button>
                <button
                  type="button"
                  className={`${styles.segmentedBtn} ${
                    settings.multiEditionClickAction === 'open-preferred'
                      ? styles.segmentedBtnActive
                      : ''
                  }`}
                  onClick={() => void updateSettings({ multiEditionClickAction: 'open-preferred' })}
                  aria-pressed={settings.multiEditionClickAction === 'open-preferred'}
                  data-testid="multi-edition-action-open-preferred"
                >
                  Open Preferred
                </button>
              </div>
            </div>

            {/* Preferred Book Order */}
            {orderedBooks.length > 0 && (
              <div className={styles.bookOrderBlock}>
                <div className={styles.bookOrderHeader}>
                  <div className={styles.settingMeta}>
                    <span className={styles.settingLabel}>Preferred Book Order</span>
                    <span className={styles.settingHelp}>
                      Higher-ranked playable books appear first in Library, Setlists, and Reader.
                    </span>
                  </div>
                  {settings.preferredBookIds.length > 0 && (
                    <button
                      type="button"
                      className={styles.resetOrderBtn}
                      onClick={() => void updateSettings({ preferredBookIds: [] })}
                      data-testid="reset-preferred-books-btn"
                    >
                      Reset Order
                    </button>
                  )}
                </div>

                <div className={styles.bookOrderList} role="list" aria-label="Preferred Book Order">
                  {orderedBooks.map((book, idx) => {
                    const hint = bookTranspositionsHintById.get(book.id) ?? 'Unlinked';
                    const isUnlinked = hint === 'Unlinked';
                    return (
                      <div
                        key={book.id}
                        className={styles.bookOrderRow}
                        role="listitem"
                        data-testid="preferred-book-row"
                        data-book-id={book.id}
                      >
                        <span className={styles.bookRank}>{idx + 1}</span>
                        <div className={styles.bookOrderInfo}>
                          <span className={styles.bookOrderTitle}>{book.title}</span>
                          <span
                            className={`${styles.bookOrderHint} ${
                              isUnlinked ? styles.bookOrderHintUnlinked : ''
                            }`}
                          >
                            {hint}
                          </span>
                        </div>
                        <div className={styles.bookOrderActions}>
                          <button
                            type="button"
                            className={styles.bookMoveBtn}
                            onClick={() => handleMoveBook(idx, -1)}
                            disabled={idx === 0}
                            aria-label={`Move ${book.title} up`}
                            title="Move Up"
                            data-testid={`book-move-up-${book.id}`}
                          >
                            <IconChevronUp size={16} />
                          </button>
                          <button
                            type="button"
                            className={styles.bookMoveBtn}
                            onClick={() => handleMoveBook(idx, 1)}
                            disabled={idx === orderedBooks.length - 1}
                            aria-label={`Move ${book.title} down`}
                            title="Move Down"
                            data-testid={`book-move-down-${book.id}`}
                          >
                            <IconChevronDown size={16} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* Section: Bluetooth / USB Pedal Mapping */}
          <section
            className={styles.section}
            aria-labelledby="section-pedal-mapping"
            data-testid="pedal-mapping-section"
          >
            <div className={styles.sectionHeader}>
              <h2 id="section-pedal-mapping" className={styles.sectionTitle}>
                Bluetooth / USB Pedal Mapping
              </h2>
              <p className={styles.sectionDesc}>
                Map PageFlip, AirTurn, Coda Stomp, or keyboard keys to turn pages.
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
                      <IconX size={12} />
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
                      <IconX size={12} />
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

          {/* Section 2 — App & Offline Status */}
          <section className={styles.section} aria-labelledby="section-gig-safety">
            <div className={styles.sectionHeader}>
              <h2 id="section-gig-safety" className={styles.sectionTitle}>
                App &amp; Offline Status
              </h2>
            </div>

            {/* Install Status */}
            <div className={styles.settingRow} data-testid="settings-install-status">
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Install Status</span>
                <span className={styles.settingHelp}>{pwaEnv.installGuidance.steps}</span>
                {pwaEnv.installGuidance.warningNote && (
                  <div className={styles.warningCallout}>{pwaEnv.installGuidance.warningNote}</div>
                )}
              </div>
              <div className={styles.rowControlStack}>
                {pwaEnv.isStandalone ? (
                  <span className={`${styles.statusBadge} ${styles.statusSuccess}`}>
                    <IconCheck size={14} />
                    Installed
                  </span>
                ) : (
                  <>
                    <span
                      className={`${styles.statusBadge} ${
                        pwaEnv.installGuidance.urgency === 'warning'
                          ? styles.statusWarning
                          : styles.statusInfo
                      }`}
                    >
                      Not Installed
                    </span>
                    {deferredPrompt && (
                      <button
                        type="button"
                        className={styles.btnSecondary}
                        data-testid="settings-install-btn"
                        onClick={handleInstallApp}
                      >
                        Install App
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* Offline Cache Status */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Offline Cache</span>
              </div>
              <div className={styles.rowControl}>
                {isOfflineReady ? (
                  <span className={`${styles.statusBadge} ${styles.statusSuccess}`}>
                    <IconCheck size={14} />
                    Offline Ready
                  </span>
                ) : hasServiceWorker ? (
                  <span className={`${styles.statusBadge} ${styles.statusWarning}`}>Caching…</span>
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
                <span className={styles.settingLabel}>Persistent Storage</span>
                <span className={styles.settingHelp}>
                  Protects OPFS PDFs and IndexedDB from browser eviction.
                </span>
                <span className={styles.subtleNote}>
                  On iPad/iPhone, deleting the Home Screen icon wipes its local storage — keep a
                  backup.
                </span>
              </div>
              <div className={styles.rowControlStack}>
                {isPersisted === true ? (
                  <span className={`${styles.statusBadge} ${styles.statusSuccess}`}>
                    <IconCheck size={14} />
                    Protected
                  </span>
                ) : isPersisted === false ? (
                  <>
                    <span className={`${styles.statusBadge} ${styles.statusWarning}`}>
                      Not Persisted
                    </span>
                    <button
                      type="button"
                      className={styles.btnSecondary}
                      onClick={handleRequestPersist}
                      disabled={isRequestingPersist}
                    >
                      {isRequestingPersist ? 'Enabling...' : 'Enable'}
                    </button>
                  </>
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
              </div>
              <div className={styles.rowControl}>
                {storageEstimate ? (
                  <span className={styles.monoReadout}>
                    {formatBytes(storageEstimate.usage)} used / {formatBytes(storageEstimate.quota)}{' '}
                    available
                  </span>
                ) : (
                  <span className={styles.settingHelp}>Storage estimate unavailable</span>
                )}
              </div>
            </div>

            {/* Verify & Repair Library */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Verify &amp; Repair Library</span>
                <span className={styles.settingHelp}>
                  Cleans up orphaned songs, annotations, and stale project or setlist references.
                </span>
                {repairStatus && (
                  <span
                    className={styles.updateFeedback}
                    role="status"
                    aria-live="polite"
                    data-testid="repair-db-status"
                  >
                    {repairStatus}
                  </span>
                )}
              </div>
              <div className={styles.rowControl}>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  data-testid="repair-db-btn"
                  disabled={isRepairingDb}
                  onClick={() => void handleRepairDatabase()}
                >
                  {isRepairingDb ? 'Checking…' : 'Verify & Repair'}
                </button>
              </div>
            </div>

            {/* App Version / Build & Check for Updates */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>App Version / Build</span>
                <span className={styles.settingHelp} data-testid="app-build-time">
                  {buildGitSha} · Built {formatBuildTime(buildTimestamp)}
                </span>
                {updateFeedback && (
                  <span
                    className={styles.updateFeedback}
                    role="status"
                    aria-live="polite"
                    data-testid="check-updates-feedback"
                  >
                    {updateFeedback}
                  </span>
                )}
              </div>
              <div className={styles.rowControl}>
                {needRefresh ? (
                  <button
                    type="button"
                    className={styles.btnPrimary}
                    data-testid="check-updates-reload-btn"
                    disabled={applyingUpdate}
                    onClick={applyUpdate}
                  >
                    {applyingUpdate ? 'Reloading…' : 'Reload Now'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={styles.btnSecondary}
                    data-testid="check-updates-btn"
                    disabled={checkingUpdate}
                    onClick={() => void checkForUpdates()}
                  >
                    {checkingUpdate ? 'Checking…' : 'Check for Updates'}
                  </button>
                )}
              </div>
            </div>

            {/* Developer: Floating Build SHA Badge */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Show Build SHA Overlay</span>
                <span className={styles.settingHelp}>
                  Display a tiny non-interactive commit badge ({buildGitSha}) in the corner to
                  verify deployed updates at a glance.
                </span>
              </div>
              <button
                type="button"
                className={styles.toggleRowButton}
                onClick={() =>
                  void updateSettings({
                    showBuildShaOverlay: !settings.showBuildShaOverlay,
                  })
                }
                aria-pressed={Boolean(settings.showBuildShaOverlay)}
                aria-label="Show Build SHA Overlay"
                data-testid="toggle-build-sha-overlay"
              >
                <div
                  className={`${styles.toggleSwitch} ${
                    settings.showBuildShaOverlay ? styles.toggleSwitchChecked : ''
                  }`}
                >
                  <div
                    className={`${styles.toggleThumb} ${
                      settings.showBuildShaOverlay ? styles.toggleThumbChecked : ''
                    }`}
                  />
                </div>
              </button>
            </div>

            {/* Setup Guide */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Setup Guide</span>
                <span className={styles.settingHelp}>
                  Restore backups, set up fakebooks, and check device readiness.
                </span>
              </div>
              <div className={styles.rowControl}>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  data-testid="open-onboarding-btn"
                  onClick={() => setIsOnboardingOpen(true)}
                >
                  Open Setup Guide
                </button>
              </div>
            </div>

            {/* Library Stats Summary */}
            <div className={styles.settingRow}>
              <div className={styles.settingMeta}>
                <span className={styles.settingLabel}>Library Statistics</span>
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

      {isOnboardingOpen && (
        <OnboardingGuide variant="modal" onDismiss={() => setIsOnboardingOpen(false)} />
      )}
    </div>
  );
}
