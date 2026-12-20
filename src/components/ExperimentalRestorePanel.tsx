import { signal } from '@preact/signals';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import {
  type ExperimentalRestoreStatus,
  getExperimentalRestoreStatus,
  prepareExperimentalRestore,
  resumeExperimentalRestore,
  startOverExperimentalRestore,
} from '../services/restore/resumableRestore';
import styles from './ExperimentalRestorePanel.module.css';

type Ready = {
  kind: 'ready';
  status: ExperimentalRestoreStatus | null;
  afterResume?: boolean;
  error?: string;
};
type Action = { label: string; controller?: AbortController; pausing?: boolean };
type View =
  | Ready
  | { kind: 'initial' | 'loading' }
  | { kind: 'unavailable'; error?: string }
  | { kind: 'working'; previous: Ready; action: Action };

// Onboarding, Library and Transfer can overlap. Share one status and action slot
// in this page; journal ownership across browser contexts belongs to the service.
const view = signal<View>({ kind: 'initial' });

async function readStatus(previous?: Ready, error?: string) {
  view.value = { kind: 'loading' };
  try {
    const status = await getExperimentalRestoreStatus();
    const before = previous?.status;
    const sameProgress =
      status?.phase === before?.phase &&
      status?.verified === before?.verified &&
      status?.total === before?.total;
    view.value = {
      kind: 'ready',
      status,
      afterResume: sameProgress && previous?.afterResume,
      error,
    };
  } catch {
    view.value = { kind: 'unavailable', error };
  }
}

function refreshStatus() {
  const current = view.peek();
  if (current.kind !== 'working' && current.kind !== 'loading') {
    void readStatus(current.kind === 'ready' ? current : undefined);
  }
}

async function runAction(
  expected: Ready,
  action: Action,
  run: () => Promise<ExperimentalRestoreStatus | null>,
) {
  // A handler rendered by a second panel may still reference an old snapshot.
  if (view.peek() !== expected) return;
  view.value = { kind: 'working', previous: expected, action };
  try {
    const status = await run();
    view.value = { kind: 'ready', status, afterResume: !!action.controller };
  } catch (error) {
    const wrongBackup =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'wrong-backup';
    await readStatus(
      expected,
      wrongBackup
        ? 'That is not the same backup. Select the original .gigbundle.'
        : 'The restore action did not finish. Check the current status and try again.',
    );
  }
}

const PHASE_LABEL: Record<ExperimentalRestoreStatus['phase'], string> = {
  prepared: 'Prepared. No library metadata has been published.',
  'needs-source': 'More PDFs need to be checked.',
  paused: 'Restore paused.',
  'needs-reopen': 'Reopen the app to continue safely.',
  'objects-ready': 'PDF binaries are ready. No library metadata has been published.',
};

export function ExperimentalRestorePanel() {
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<{ file: File; snapshot: Ready } | null>(null);
  const current = view.value;
  const ready = current.kind === 'ready' ? current : null;
  const error = 'error' in current ? current.error : undefined;
  const action = current.kind === 'working' ? current.action : null;
  const status = ready?.status ?? (current.kind === 'working' ? current.previous.status : null);
  const file = ready && selection?.snapshot === ready ? selection.file : null;
  const needsFile = ready?.afterResume && status?.phase === 'needs-source';
  const canContinue =
    ready &&
    status &&
    status.phase !== 'needs-reopen' &&
    !(status.phase === 'objects-ready' && ready.afterResume);

  useEffect(refreshStatus, []);
  useEffect(() => {
    if (selection && selection.snapshot !== current) setSelection(null);
  }, [current, selection]);

  const resume = (snapshot: Ready, source?: File) => {
    const controller = new AbortController();
    void runAction(snapshot, { label: 'Checking PDFs…', controller }, () =>
      resumeExperimentalRestore(source, controller.signal),
    );
  };

  const reopen = () => {
    if (view.peek() === current) window.location.reload();
  };

  return (
    <section className={styles.panel} aria-labelledby={titleId}>
      <h3 id={titleId}>Experimental Restore (DEV)</h3>
      <p>This lab checks and stages PDFs. It does not restore your library.</p>
      <p role="status" className={styles.status}>
        {action
          ? action.pausing
            ? 'Pausing…'
            : action.label
          : current.kind === 'unavailable'
            ? 'Restore status is unavailable.'
            : !ready
              ? 'Checking restore status…'
              : needsFile
                ? 'Select the same .gigbundle to continue.'
                : status
                  ? PHASE_LABEL[status.phase]
                  : 'No experimental restore is prepared.'}
        {status && ` ${status.verified} of ${status.total} PDFs verified.`}
      </p>
      {error && <p role="alert">{error}</p>}
      {file && <p>Backup selected. Confirm to {needsFile ? 'continue' : 'prepare the restore'}.</p>}
      <div className={styles.actions}>
        {ready && (!status || needsFile) && (
          <>
            <input
              ref={inputRef}
              type="file"
              hidden
              aria-label="Experimental .gigbundle backup file"
              onChange={(event) => {
                const input = event.currentTarget;
                const selected = input.files?.[0];
                input.value = '';
                if (selected && view.peek() === ready) {
                  setSelection({ file: selected, snapshot: ready });
                }
              }}
            />
            <button type="button" onClick={() => inputRef.current?.click()}>
              {needsFile ? 'Select Same Backup' : 'Choose .gigbundle'}
            </button>
            {file && (
              <button
                type="button"
                onClick={() => {
                  setSelection(null);
                  if (needsFile) resume(ready, file);
                  else {
                    void runAction(ready, { label: 'Preparing restore…' }, () =>
                      prepareExperimentalRestore(file),
                    );
                  }
                }}
              >
                {needsFile ? 'Continue with Selected Backup' : 'Prepare Restore'}
              </button>
            )}
          </>
        )}
        {canContinue && !needsFile && (
          <button type="button" onClick={() => resume(ready)}>
            Continue Without File
          </button>
        )}
        {action?.controller && (
          <button
            type="button"
            disabled={action.pausing}
            onClick={() => {
              if (current.kind !== 'working' || view.peek() !== current) return;
              view.value = { ...current, action: { ...action, pausing: true } };
              action.controller?.abort();
            }}
          >
            Pause
          </button>
        )}
        {((ready && status?.phase === 'needs-reopen') || current.kind === 'unavailable') && (
          <button type="button" onClick={reopen}>
            Reopen App
          </button>
        )}
        {current.kind === 'unavailable' && (
          <button type="button" onClick={refreshStatus}>
            Check Status Again
          </button>
        )}
        {ready && status && status.phase !== 'needs-reopen' && (
          <button
            type="button"
            onClick={() => {
              if (
                view.peek() !== ready ||
                !window.confirm('Discard this experimental restore and its saved progress?')
              ) {
                return;
              }
              void runAction(ready, { label: 'Discarding restore progress…' }, async () => {
                await startOverExperimentalRestore();
                return null;
              });
            }}
          >
            Start Over
          </button>
        )}
      </div>
    </section>
  );
}
