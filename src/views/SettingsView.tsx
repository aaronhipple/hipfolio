import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { DiagnosticsPanel } from '../components/DiagnosticsPanel';
import { IconChevronLeft } from '../components/Icons';
import { OnboardingGuide } from '../components/OnboardingGuide';
import { isDiagnosticsRecordingAvailable } from '../diagnostics/availability';
import { type PwaUpdateCheckResult, usePwaUpdate } from '../hooks/usePwaUpdate';
import type { AppSettings, InstrumentTransposition } from '../model/types';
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
import { ExperimentalFeaturesSection } from './settings/ExperimentalFeaturesSection';
import { GigSafetySection } from './settings/GigSafetySection';
import { LibrarySettingsSection } from './settings/LibrarySettingsSection';
import { PedalSettingsSection } from './settings/PedalSettingsSection';
import { ReaderSettingsSection } from './settings/ReaderSettingsSection';
import {
  CANONICAL_TRANSPOSITIONS,
  DEFAULT_PEDAL_NEXT,
  DEFAULT_PEDAL_PREV,
} from './settings/settingsConstants';
import { formatUpdateCheckStatus } from './settings/settingsFormatters';

export interface SettingsViewProps {
  onBack?: () => void;
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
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

  const handleUpdateSettings = useCallback((patch: Partial<AppSettings>) => {
    void updateSettings(patch);
  }, []);

  const handleToggleLearning = (target: 'next' | 'prev') => {
    setLearningTarget((cur) => (cur === target ? null : target));
  };

  const handleCancelLearning = () => {
    setLearningTarget(null);
  };

  const handleCheckForUpdates = () => {
    void checkForUpdates();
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

          <ReaderSettingsSection settings={settings} onUpdateSettings={handleUpdateSettings} />

          <LibrarySettingsSection
            settings={settings}
            orderedBooks={orderedBooks}
            bookTranspositionsHintById={bookTranspositionsHintById}
            onUpdateSettings={handleUpdateSettings}
            onMoveBook={handleMoveBook}
          />

          <PedalSettingsSection
            pedalNextKeys={settings.pedalNextKeys ?? DEFAULT_PEDAL_NEXT}
            pedalPrevKeys={settings.pedalPrevKeys ?? DEFAULT_PEDAL_PREV}
            learningTarget={learningTarget}
            onToggleLearning={handleToggleLearning}
            onCancelLearning={handleCancelLearning}
            onRemoveKey={handleRemoveKey}
            onResetDefaults={handleResetPedalDefaults}
          />

          <GigSafetySection
            settings={settings}
            pwaEnv={pwaEnv}
            hasInstallPrompt={deferredPrompt !== null}
            isOfflineReady={isOfflineReady}
            hasServiceWorker={hasServiceWorker}
            isPersisted={isPersisted}
            isRequestingPersist={isRequestingPersist}
            storageEstimate={storageEstimate}
            isRepairingDb={isRepairingDb}
            repairStatus={repairStatus}
            needRefresh={needRefresh}
            applyingUpdate={applyingUpdate}
            updateFeedback={updateFeedback}
            checkingUpdate={checkingUpdate}
            buildTimestamp={buildTimestamp}
            buildGitSha={buildGitSha}
            stats={{
              projects: projects.length,
              books: books.length,
              pdfFiles: pdfFiles.length,
              songs: songs.length,
              charts: charts.length,
              setlists: setlists.length,
            }}
            onInstallApp={handleInstallApp}
            onRequestPersist={handleRequestPersist}
            onRepairDatabase={handleRepairDatabase}
            onApplyUpdate={applyUpdate}
            onCheckForUpdates={handleCheckForUpdates}
            onOpenOnboarding={() => setIsOnboardingOpen(true)}
            onUpdateSettings={handleUpdateSettings}
          />
          <ExperimentalFeaturesSection />

          {isDiagnosticsRecordingAvailable() && (
            <section className={styles.section} aria-label="Local diagnostics">
              <DiagnosticsPanel variant="inline" />
            </section>
          )}
        </div>
      </div>

      {isOnboardingOpen && (
        <OnboardingGuide variant="modal" onDismiss={() => setIsOnboardingOpen(false)} />
      )}
    </div>
  );
}
