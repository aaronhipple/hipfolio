import { IconCheck } from '../../components/Icons';
import type { AppSettings } from '../../model/types';
import type { PwaEnvironment } from '../../utils/pwaEnvironment';
import styles from '../SettingsView.module.css';
import { formatBuildTime, formatBytes } from './settingsFormatters';

export interface SettingsStats {
  projects: number;
  books: number;
  pdfFiles: number;
  songs: number;
  charts: number;
  setlists: number;
}

export interface GigSafetySectionProps {
  settings: AppSettings;
  pwaEnv: PwaEnvironment;
  hasInstallPrompt: boolean;
  isOfflineReady: boolean;
  hasServiceWorker: boolean;
  isPersisted: boolean | null;
  isRequestingPersist: boolean;
  storageEstimate: { usage: number; quota: number } | null;
  isRepairingDb: boolean;
  repairStatus: string | null;
  needRefresh: boolean;
  applyingUpdate: boolean;
  updateFeedback: string | null;
  checkingUpdate: boolean;
  buildTimestamp: string;
  buildGitSha: string;
  stats: SettingsStats;
  onInstallApp: () => void | Promise<void>;
  onRequestPersist: () => void | Promise<void>;
  onRepairDatabase: () => void | Promise<void>;
  onApplyUpdate: () => void;
  onCheckForUpdates: () => void;
  onOpenOnboarding: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

export function GigSafetySection({
  settings,
  pwaEnv,
  hasInstallPrompt,
  isOfflineReady,
  hasServiceWorker,
  isPersisted,
  isRequestingPersist,
  storageEstimate,
  isRepairingDb,
  repairStatus,
  needRefresh,
  applyingUpdate,
  updateFeedback,
  checkingUpdate,
  buildTimestamp,
  buildGitSha,
  stats,
  onInstallApp,
  onRequestPersist,
  onRepairDatabase,
  onApplyUpdate,
  onCheckForUpdates,
  onOpenOnboarding,
  onUpdateSettings,
}: GigSafetySectionProps) {
  return (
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
              {hasInstallPrompt && (
                <button
                  type="button"
                  className={styles.btnSecondary}
                  data-testid="settings-install-btn"
                  onClick={onInstallApp}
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
            On iPad/iPhone, deleting the Home Screen icon wipes its local storage — keep a backup.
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
              <span className={`${styles.statusBadge} ${styles.statusWarning}`}>Not Persisted</span>
              <button
                type="button"
                className={styles.btnSecondary}
                onClick={onRequestPersist}
                disabled={isRequestingPersist}
              >
                {isRequestingPersist ? 'Enabling...' : 'Enable'}
              </button>
            </>
          ) : (
            <span className={`${styles.statusBadge} ${styles.statusInfo}`}>Checking Status...</span>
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
            onClick={() => void onRepairDatabase()}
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
              onClick={onApplyUpdate}
            >
              {applyingUpdate ? 'Reloading…' : 'Reload Now'}
            </button>
          ) : (
            <button
              type="button"
              className={styles.btnSecondary}
              data-testid="check-updates-btn"
              disabled={checkingUpdate}
              onClick={() => onCheckForUpdates()}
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
            Display a tiny non-interactive commit badge ({buildGitSha}) in the corner to verify
            deployed updates at a glance.
          </span>
        </div>
        <button
          type="button"
          className={styles.toggleRowButton}
          onClick={() =>
            onUpdateSettings({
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
            onClick={onOpenOnboarding}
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
          <div className={styles.statNumber}>{stats.projects}</div>
          <div className={styles.statTitle}>Projects</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statNumber}>{stats.books}</div>
          <div className={styles.statTitle}>Books</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statNumber}>{stats.pdfFiles}</div>
          <div className={styles.statTitle}>PDFs</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statNumber}>{stats.songs}</div>
          <div className={styles.statTitle}>Songs</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statNumber}>{stats.charts}</div>
          <div className={styles.statTitle}>Charts</div>
        </div>
        <div className={styles.statCard}>
          <div className={styles.statNumber}>{stats.setlists}</div>
          <div className={styles.statTitle}>Setlists</div>
        </div>
      </div>
    </section>
  );
}
