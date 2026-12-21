import { useEffect, useRef, useState } from 'preact/hooks';
import { isDiagnosticsRecordingAvailable } from '../diagnostics/availability';
import { startTransferTrace } from '../diagnostics/transferTrace';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { AppSettings } from '../model/types';
import {
  openLibrary,
  pendingLibraryModalSignal,
  settingsSignal,
  updateSettings,
} from '../state/appState';
import {
  cancelRestoreSelection,
  productionRestoreView,
  selectRestoreBundle,
  USE_PRODUCTION_RESTORE,
} from '../state/productionRestore';
import { isBundleCandidate, isZipBackup } from '../utils/isZipBackup';
import { createLazyComponent } from '../utils/lazyComponent';
import { detectPwaEnvironment } from '../utils/pwaEnvironment';
import { isRestoreLabRequested } from '../utils/restoreLab';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import { IconBookOpen, IconCheck, IconChevronRight, IconPackage, IconUpload, IconX } from './Icons';
import styles from './OnboardingGuide.module.css';
import { ProductionRestorePanel } from './ProductionRestorePanel';

const RestoreLab =
  import.meta.env.DEV ||
  import.meta.env.MODE === 'restore-qa' ||
  import.meta.env.MODE === 'restore-rollback'
    ? createLazyComponent(
        () => import('./ExperimentalRestorePanel').then((m) => m.ExperimentalRestorePanel),
        {
          registerForTestPreload: false,
          errorFallback: <p role="status">Experimental restore panel is unavailable.</p>,
        },
      )
    : null;

export const ONBOARDING_DISMISSED_KEY = 'hipfolio.onboarding.dismissed';

export function isOnboardingDismissed(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      window.localStorage?.getItem(ONBOARDING_DISMISSED_KEY) === 'true'
    );
  } catch {
    return false;
  }
}

export function dismissOnboarding(): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem(ONBOARDING_DISMISSED_KEY, 'true');
    }
  } catch {
    // ignore storage errors
  }
}

export interface OnboardingGuideProps {
  variant: 'inline' | 'modal';
  onDismiss?: () => void;
  onOpenBookManager?: () => void;
  onOpenImport?: () => void;
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const THEME_OPTIONS: { id: AppSettings['theme']; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'dark', label: 'Stage Dark' },
  { id: 'light', label: 'Daylight' },
];

function formatStorageBytes(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) {
    return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
  }
  const gb = mb / 1024;
  return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
}

type RestoreState =
  | { status: 'idle' }
  | { status: 'importing'; message: string }
  | { status: 'done'; summary: string }
  | { status: 'error'; message: string };

export function OnboardingGuide({
  variant,
  onDismiss,
  onOpenBookManager,
  onOpenImport,
}: OnboardingGuideProps) {
  const settings = settingsSignal.value;
  const productionRestore = productionRestoreView.value;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [restoreState, setRestoreState] = useState<RestoreState>({ status: 'idle' });
  const [isPersisted, setIsPersisted] = useState<boolean | null>(null);
  const [isRequestingPersist, setIsRequestingPersist] = useState(false);
  const [storageEstimate, setStorageEstimate] = useState<{ usage: number; quota: number } | null>(
    null,
  );
  const [isStandalone, setIsStandalone] = useState<boolean>(
    () => detectPwaEnvironment().isStandalone,
  );
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const pwaEnv = detectPwaEnvironment({ standalone: isStandalone });

  useEffect(() => {
    let active = true;
    if (typeof navigator !== 'undefined' && navigator.storage) {
      if (navigator.storage.persisted) {
        navigator.storage
          .persisted()
          .then((persisted) => {
            if (active) setIsPersisted(persisted);
          })
          .catch(() => {
            if (active) setIsPersisted(null);
          });
      }
      if (navigator.storage.estimate) {
        navigator.storage
          .estimate()
          .then((estimate) => {
            if (active && estimate.usage !== undefined && estimate.quota !== undefined) {
              setStorageEstimate({ usage: estimate.usage, quota: estimate.quota });
            }
          })
          .catch(() => {
            if (active) setStorageEstimate(null);
          });
      }
    }
    return () => {
      active = false;
    };
  }, []);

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

  const handleDismiss = () => {
    dismissOnboarding();
    onDismiss?.();
  };

  useEscapeKey(handleDismiss, variant === 'modal');

  const handleRestoreFileChange = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || productionRestoreView.peek().work) return;
    if (!isBundleCandidate(file)) {
      setRestoreState({
        status: 'error',
        message: `Unsupported backup file "${file.name}". Only .gigbundle or .json backup files are supported here.`,
      });
      return;
    }
    if (USE_PRODUCTION_RESTORE) {
      let isZip: boolean;
      try {
        isZip = await isZipBackup(file);
      } catch (err) {
        setRestoreState({
          status: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Could not read the selected file to verify whether it is a ZIP backup.',
        });
        return;
      }
      if (isZip) {
        setRestoreState({ status: 'idle' });
        await selectRestoreBundle(file, 'onboarding');
        return;
      }
    }

    cancelRestoreSelection('onboarding');
    setRestoreState({ status: 'importing', message: `Reading ${file.name}...` });
    const trace = startTransferTrace('import', 'onboarding');
    let postCommitErrorClass:
      | typeof import('../services/bundleService').BundlePostCommitError
      | null = null;
    try {
      const { importBundle, BundlePostCommitError } = await import('../services/bundleService');
      postCommitErrorClass = BundlePostCommitError;
      const result = await importBundle(file, {
        onProgress: (msg) => {
          setRestoreState({ status: 'importing', message: msg });
        },
        trace,
      });
      const parts: string[] = [];
      if (result.mergedEntities > 0) {
        parts.push(`${result.mergedEntities.toLocaleString()} records`);
      }
      if (result.importedBlobs > 0) {
        parts.push(`${result.importedBlobs} PDF${result.importedBlobs === 1 ? '' : 's'}`);
      }
      const summary =
        parts.length > 0 ? `Restored ${parts.join(', ')}` : 'Backup already up to date';
      setRestoreState({ status: 'done', summary });
    } catch (err) {
      const msg =
        postCommitErrorClass && err instanceof postCommitErrorClass
          ? 'Backup restore committed, but post-commit checks failed. The restore was saved; do not retry.'
          : err instanceof Error
            ? err.message
            : 'Failed to restore backup';
      setRestoreState({ status: 'error', message: msg });
    }
  };

  const handleOpenBookManager = () => {
    if (onOpenBookManager) {
      onOpenBookManager();
      return;
    }
    pendingLibraryModalSignal.value = 'bookManager';
    onDismiss?.();
    openLibrary();
  };

  const handleOpenImport = () => {
    if (onOpenImport) {
      onOpenImport();
      return;
    }
    pendingLibraryModalSignal.value = 'import';
    onDismiss?.();
    openLibrary();
  };

  const handleRequestPersist = async () => {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return;
    setIsRequestingPersist(true);
    try {
      const granted = await navigator.storage.persist();
      setIsPersisted(granted);
    } catch {
      // ignore errors in restricted environments
    } finally {
      setIsRequestingPersist(false);
    }
  };

  const handleInstallApp = async () => {
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    if (choice.outcome === 'accepted') {
      setDeferredPrompt(null);
      setIsStandalone(true);
    }
  };

  const panelContent = (
    <div
      className={`${styles.panel} ${variant === 'modal' ? styles.modalPanel : ''}`}
      data-testid="onboarding-guide"
    >
      <header className={styles.header}>
        <h2 id="onboarding-guide-title" className={styles.title}>
          {variant === 'modal' ? 'Setup Guide' : 'First-Time Setup'}
        </h2>
        <button
          type="button"
          className={styles.dismissBtn}
          data-testid="onboarding-dismiss-btn"
          onClick={handleDismiss}
          aria-label={variant === 'modal' ? 'Close Setup Guide' : 'Skip First-Time Setup'}
        >
          {variant === 'modal' ? <IconX size={16} /> : 'Skip'}
        </button>
      </header>

      <div className={styles.body}>
        {/* Section 1 — Add Your Music */}
        <section className={styles.section} aria-label="Add Your Music">
          <div className={styles.sectionLabel}>Add Your Music</div>

          <input
            ref={fileInputRef}
            type="file"
            className={styles.hiddenInput}
            data-testid="onboarding-restore-input"
            onChange={handleRestoreFileChange}
            aria-label="Restore .gigbundle backup file"
          />

          {isDiagnosticsRecordingAvailable() && (
            <div className={styles.statusRow} data-testid="onboarding-diagnostics-row">
              <DiagnosticsPanel variant="inline" />
            </div>
          )}

          <button
            type="button"
            className={styles.actionRow}
            data-testid="onboarding-restore-btn"
            disabled={restoreState.status === 'importing' || Boolean(productionRestore.work)}
            onClick={() => fileInputRef.current?.click()}
          >
            <span className={styles.rowIcon}>
              <IconPackage size={16} />
            </span>
            <span className={styles.rowText}>
              <span className={styles.rowTitle}>Restore .gigbundle Backup</span>
              {restoreState.status === 'idle' && (
                <span className={styles.rowSub}>
                  Import a full library archive from another device
                </span>
              )}
              {restoreState.status === 'importing' && (
                <span className={styles.rowSub} data-testid="onboarding-restore-progress">
                  {restoreState.message}
                </span>
              )}
              {restoreState.status === 'done' && (
                <span
                  className={`${styles.rowSub} ${styles.rowSubSuccess}`}
                  data-testid="onboarding-restore-done"
                >
                  {restoreState.summary}
                </span>
              )}
              {restoreState.status === 'error' && (
                <span
                  className={`${styles.rowSub} ${styles.rowSubError}`}
                  data-testid="onboarding-restore-error"
                >
                  {restoreState.message}
                </span>
              )}
            </span>
            <span className={styles.rowChevron}>
              {restoreState.status === 'done' ? (
                <IconCheck size={14} />
              ) : (
                <IconChevronRight size={14} />
              )}
            </span>
          </button>

          <ProductionRestorePanel entry="onboarding" />

          <button
            type="button"
            className={styles.actionRow}
            data-testid="onboarding-books-btn"
            onClick={handleOpenBookManager}
          >
            <span className={styles.rowIcon}>
              <IconBookOpen size={16} />
            </span>
            <span className={styles.rowText}>
              <span className={styles.rowTitle}>Set Up Fakebooks</span>
              <span className={styles.rowSub}>Install book indexes and link PDF scans</span>
            </span>
            <span className={styles.rowChevron}>
              <IconChevronRight size={14} />
            </span>
          </button>

          <button
            type="button"
            className={styles.actionRow}
            data-testid="onboarding-import-btn"
            onClick={handleOpenImport}
          >
            <span className={styles.rowIcon}>
              <IconUpload size={16} />
            </span>
            <span className={styles.rowText}>
              <span className={styles.rowTitle}>Import PDFs or .igbset</span>
              <span className={styles.rowSub}>
                Add standalone lead sheets, chord charts, or .igbset setlists
              </span>
            </span>
            <span className={styles.rowChevron}>
              <IconChevronRight size={14} />
            </span>
          </button>
        </section>

        {RestoreLab && isRestoreLabRequested() && <RestoreLab />}

        {/* Section 2 — Device Readiness */}
        <section className={styles.section} aria-label="Device Readiness">
          <div className={styles.sectionLabel}>Device Readiness</div>

          <div className={styles.statusRow} data-testid="onboarding-install-row">
            <div className={styles.statusMeta}>
              <span className={styles.rowTitle}>{pwaEnv.installGuidance.title}</span>
              <span className={styles.rowSub}>{pwaEnv.installGuidance.steps}</span>
              {pwaEnv.installGuidance.warningNote && (
                <div className={styles.warningBanner} data-testid="onboarding-ios-eviction-warning">
                  {pwaEnv.installGuidance.warningNote}
                </div>
              )}
            </div>
            <div className={styles.statusActions}>
              {pwaEnv.isStandalone ? (
                <span className={styles.statusBadgeOk} data-testid="onboarding-install-status">
                  <IconCheck size={14} />
                  Installed
                </span>
              ) : deferredPrompt ? (
                <button
                  type="button"
                  className={styles.compactBtn}
                  data-testid="onboarding-install-btn"
                  onClick={handleInstallApp}
                >
                  Install
                </button>
              ) : (
                <span
                  className={
                    pwaEnv.installGuidance.urgency === 'warning'
                      ? styles.statusBadgeWarn
                      : styles.statusMuted
                  }
                  data-testid="onboarding-install-status"
                >
                  Not Installed
                </span>
              )}
            </div>
          </div>

          <div className={styles.statusRow}>
            <div className={styles.statusMeta}>
              <span className={styles.rowTitle}>Offline Storage Persistence</span>
              {storageEstimate && (
                <span className={styles.rowSub} data-testid="onboarding-storage-usage">
                  {formatStorageBytes(storageEstimate.usage)} used of{' '}
                  {formatStorageBytes(storageEstimate.quota)}
                </span>
              )}
            </div>
            {isPersisted === true ? (
              <span className={styles.statusBadgeOk} data-testid="onboarding-storage-protected">
                <IconCheck size={14} />
                Protected
              </span>
            ) : isPersisted === false ? (
              <button
                type="button"
                className={styles.compactBtn}
                data-testid="onboarding-persist-btn"
                onClick={handleRequestPersist}
                disabled={isRequestingPersist}
              >
                {isRequestingPersist ? 'Enabling...' : 'Enable'}
              </button>
            ) : (
              <span className={styles.statusMuted}>Unavailable</span>
            )}
          </div>
        </section>

        {/* Section 3 — Appearance */}
        <section className={styles.section} aria-label="Appearance">
          <div className={styles.sectionLabel}>Appearance</div>

          <div className={styles.statusRow}>
            <div className={styles.statusMeta}>
              <span className={styles.rowTitle}>Theme</span>
            </div>
            <div className={styles.segmentedGroup} role="group" aria-label="Theme">
              {THEME_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`onboarding-theme-${opt.id}`}
                  className={`${styles.segmentedBtn} ${
                    settings.theme === opt.id ? styles.segmentedBtnActive : ''
                  }`}
                  aria-pressed={settings.theme === opt.id}
                  onClick={() => void updateSettings({ theme: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );

  if (variant === 'modal') {
    return (
      <div
        className={styles.backdrop}
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-guide-title"
        data-testid="onboarding-modal-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) handleDismiss();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') handleDismiss();
        }}
      >
        {panelContent}
      </div>
    );
  }

  return <div className={styles.inlineWrap}>{panelContent}</div>;
}
