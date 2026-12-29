import { useEffect, useRef, useState } from 'preact/hooks';
import { openSetlist, setlistsSignal } from '../state/appState';
import {
  cancelRestoreSelection,
  canDiscardRestore,
  canResumeRestore,
  checkRestoreStatus,
  confirmRestore,
  discardRestore,
  pauseRestore,
  productionRestoreProgress,
  productionRestoreView,
  type RestoreEntry,
  refreshRestoredLibrary,
  resumeRestore,
  selectRestoreBundle,
} from '../state/productionRestore';
import { BundleImportPreview } from './BundleImportPreview';
import { BundleImportReceipt } from './BundleImportReceipt';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import styles from './ProductionRestorePanel.module.css';

const TEST_IDS = {
  onboarding: {
    progress: 'onboarding-restore-progress',
    done: 'onboarding-restore-done',
    error: 'onboarding-restore-error',
  },
  transfer: { progress: 'restore-progress', done: 'import-summary', error: 'restore-error' },
  'library-import': {
    progress: 'restore-progress',
    done: 'bundle-import-summary',
    error: 'restore-error',
  },
};

function failureMessage(failure: 'invalid-backup' | 'quota' | 'storage'): string {
  switch (failure) {
    case 'quota':
      return 'This device is out of storage space. Free space on this device, then resume the restore.';
    case 'invalid-backup':
      return 'The saved backup is invalid or corrupted. Discard this saved restore and select a valid backup.';
    case 'storage':
      return 'Device storage is unavailable. Check storage access, then resume the restore.';
  }
}

export function ProductionRestorePanel({
  entry,
  onCancelPreview,
  onDone,
  onOpenSetlist,
}: {
  entry: RestoreEntry;
  onCancelPreview?: () => void;
  onDone?: () => void;
  onOpenSetlist?: () => void;
}) {
  const current = productionRestoreView.value;
  const [discardToken, setDiscardToken] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const discardable = canDiscardRestore(current.status);
  const currentSessionToken = current.status?.sessionToken;
  useEffect(() => {
    if (discardToken && (!discardable || currentSessionToken !== discardToken)) {
      setDiscardToken(null);
    }
  }, [discardToken, discardable, currentSessionToken]);
  const { work, error, uncertain, preview, inspection } = current;
  const ownsRestore = current.entry === entry;
  const blocked = current.blocked?.entry === entry ? current.blocked : undefined;
  if (!ownsRestore && !blocked) return null;
  const status = productionRestoreProgress.value ?? current.status;
  const phase = status?.phase;
  const pending = phase !== undefined && phase !== 'published';
  const blockedText = blocked
    ? work || pending || uncertain
      ? `Resolve the saved restore before using ${blocked.file.name}.`
      : `Ready to use ${blocked.file.name}.`
    : undefined;
  const useSelectedBackup = !work && !uncertain && !pending && blocked && (
    <button type="button" onClick={() => void selectRestoreBundle(blocked.file, blocked.entry)}>
      Use Selected Backup
    </button>
  );
  if (!ownsRestore) {
    return (
      <section aria-label="Selected backup" className={styles.panel}>
        <p role="status">{blockedText}</p>
        {useSelectedBackup && <div className={styles.actions}>{useSelectedBackup}</div>}
      </section>
    );
  }
  const failure = status?.failure;
  const invalidBackup = failure === 'invalid-backup';
  const testIds = TEST_IDS[entry];

  if (preview && !work && !pending && !uncertain) {
    const card = (
      <BundleImportPreview
        filename={preview.bundle.filename}
        inspection={preview.bundle.inspection}
        confirmTestId={entry === 'transfer' ? 'confirm-import-bundle-btn' : undefined}
        onCancel={() => {
          cancelRestoreSelection(entry);
          onCancelPreview?.();
        }}
        onConfirm={() => void confirmRestore(entry)}
      />
    );
    return entry === 'transfer' ? <div data-testid="import-confirm-box">{card}</div> : card;
  }

  const done = !work && !error && !uncertain && !failure && phase === 'published';
  const progress = status?.progress;
  const primarySetlistId = inspection?.primarySetlistId;
  const hasSetlist =
    primarySetlistId && setlistsSignal.value.some(({ id }) => id === primarySetlistId);
  const openSetlistId = hasSetlist ? primarySetlistId : undefined;
  const failureText = !work && !uncertain && failure ? failureMessage(failure) : undefined;
  const statusText = work
    ? work.pausing
      ? 'Pausing restore…'
      : phase === 'publishing' && work.controller
        ? 'Publishing library…'
        : work.label
    : uncertain
      ? 'Could not check the saved restore. Check again or reopen the app before continuing.'
      : failureText
        ? undefined
        : phase === 'needs-source'
          ? 'Select the original .gigbundle to continue from saved progress.'
          : phase === 'needs-reopen'
            ? 'Reopen the app to continue safely.'
            : phase === 'refresh-pending'
              ? 'The backup was saved. Refresh the library to finish loading it. Do not import the backup again.'
              : pending
                ? 'Restore is paused. Continue from saved progress.'
                : undefined;
  const progressText =
    status && status.total > 0 && (pending || work)
      ? ` ${status.verified.toLocaleString()} of ${status.total.toLocaleString()} files verified.`
      : null;

  if (!statusText && !failureText && !error && !done && !blocked) return null;
  return (
    <section
      aria-label="Backup restore"
      className={styles.panel}
      data-testid="production-restore-panel"
    >
      {failureText && failure ? (
        <div
          role="alert"
          className={`${styles.failure} ${
            failure === 'quota'
              ? styles.failureQuota
              : failure === 'invalid-backup'
                ? styles.failureInvalid
                : styles.failureStorage
          }`}
          data-testid="restore-failure"
          data-failure={failure}
        >
          <p role="status" data-testid="restore-status">
            {failureText}
            {progressText}
          </p>
        </div>
      ) : work ? (
        <p
          role="status"
          className={`${styles.activeStatus} ${work.controller ? styles.restoreRunStatus : ''}`}
          data-testid={testIds.progress}
        >
          {statusText}
          {progressText && <span>{progressText}</span>}
          {progress?.phase === 'staging' && (
            <span>{` ${progress.next.toLocaleString()} of ${progress.total.toLocaleString()} changes staged.`}</span>
          )}
        </p>
      ) : (
        statusText && (
          <p role="status" data-testid="restore-status">
            {statusText}
            {progressText}
          </p>
        )
      )}
      {work?.controller && phase !== 'refresh-pending' && phase !== 'published' && (
        <div className={styles.actions}>
          <button
            type="button"
            data-testid="restore-pause-btn"
            disabled={work.pausing}
            onClick={pauseRestore}
          >
            Pause
          </button>
        </div>
      )}
      {error && (
        <div className={styles.error}>
          <p role="alert" data-testid={testIds.error}>
            {error}
          </p>
          {entry === 'library-import' && <DiagnosticsPanel />}
        </div>
      )}
      {done && status && entry === 'onboarding' && (
        <div role="status" data-testid={testIds.done}>
          <strong>{inspection ? `${inspection.bundleLabel} restored.` : 'Backup restored.'}</strong>{' '}
          {status.written.toLocaleString()} PDFs written, {status.reused.toLocaleString()} PDFs
          reused.
          {!!status.missing && (
            <p data-testid="missing-pdf-warning">
              {status.missing.toLocaleString()} referenced{' '}
              {status.missing === 1 ? 'PDF is' : 'PDFs are'} not stored on this device. Link the
              missing scans locally to view them.
            </p>
          )}
        </div>
      )}
      {done && status && entry !== 'onboarding' && (
        <BundleImportReceipt
          result={{
            written: status.written,
            reused: status.reused,
            missing: status.missing,
            bundleLabel: inspection?.bundleLabel,
            primarySetlistId: openSetlistId,
          }}
          testId={testIds.done}
          onDone={onDone}
          doneLabel={entry === 'transfer' ? 'Back to Library' : 'Done'}
          doneTestId={entry === 'transfer' ? 'transfer-import-back-btn' : 'bundle-import-done-btn'}
          onOpenSetlist={(setlistId) => {
            onOpenSetlist?.();
            openSetlist(setlistId);
          }}
          openSetlistTestId={
            entry === 'transfer' ? 'transfer-open-setlist-btn' : 'bundle-open-setlist-btn'
          }
        />
      )}
      {!work && blockedText && <p>{blockedText}</p>}
      <div className={styles.actions}>
        {!work && (
          <>
            {!uncertain && canResumeRestore(status) && (
              <button
                type="button"
                data-testid="restore-resume-btn"
                onClick={() => void resumeRestore()}
              >
                Resume Restore
              </button>
            )}
            {!uncertain && !invalidBackup && phase === 'needs-source' && (
              <>
                <input
                  ref={input}
                  type="file"
                  hidden
                  aria-label="Original .gigbundle backup"
                  data-testid="restore-source-input"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) void resumeRestore(file);
                  }}
                />
                <button type="button" onClick={() => input.current?.click()}>
                  Select Original Backup
                </button>
              </>
            )}
            {!uncertain && phase === 'refresh-pending' && (
              <button
                type="button"
                data-testid="restore-refresh-btn"
                onClick={() => void refreshRestoredLibrary()}
              >
                Refresh Library
              </button>
            )}
            {(uncertain || (!invalidBackup && phase === 'needs-reopen')) && (
              <button
                type="button"
                data-testid="restore-reopen-btn"
                onClick={() => window.location.reload()}
              >
                Reopen App
              </button>
            )}
            {uncertain && (
              <button type="button" onClick={() => void checkRestoreStatus()}>
                Check Status Again
              </button>
            )}
            {!uncertain && discardable && !discardToken && (
              <button
                type="button"
                className={styles.secondary}
                onClick={() => setDiscardToken(currentSessionToken ?? null)}
              >
                Discard Saved Restore…
              </button>
            )}
            {useSelectedBackup}
            {done && entry === 'onboarding' && openSetlistId && (
              <button
                type="button"
                data-testid="bundle-open-setlist-btn"
                onClick={() => {
                  onOpenSetlist?.();
                  openSetlist(openSetlistId);
                }}
              >
                Open Setlist →
              </button>
            )}
          </>
        )}
      </div>
      {!work &&
        !uncertain &&
        discardable &&
        discardToken &&
        currentSessionToken === discardToken && (
          <div
            className={styles.discard}
            role="group"
            aria-label="Confirm discarding saved restore"
          >
            <p>This removes saved restore progress, not your current library.</p>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.secondary}
                onClick={() => setDiscardToken(null)}
              >
                Keep Progress
              </button>
              <button
                type="button"
                data-testid="restore-discard-btn"
                onClick={() => {
                  const expectedSessionToken = discardToken;
                  setDiscardToken(null);
                  void discardRestore(expectedSessionToken);
                }}
              >
                Discard Progress
              </button>
            </div>
          </div>
        )}
    </section>
  );
}
