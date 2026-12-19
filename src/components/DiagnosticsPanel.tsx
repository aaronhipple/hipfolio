import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { isDiagnosticsRecordingAvailable } from '../diagnostics/availability';
import {
  clearDiagnostics,
  diagnosticStatus,
  enableDiagnostics,
  getDiagnosticReport,
} from '../diagnostics/recorder';
import styles from './DiagnosticsPanel.module.css';

function DiagnosticsPanelContent(): JSX.Element {
  const status = diagnosticStatus.value;
  const [showReport, setShowReport] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const changeRecording = async (enable: boolean) => {
    setBusy(true);
    setShowReport(false);
    setNotice('');
    try {
      await (enable ? enableDiagnostics() : clearDiagnostics());
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    const text = getDiagnosticReport();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Report copied.');
    } catch {
      setNotice('Copy unavailable. Select and copy the report text below.');
    }
  };
  const save = () => {
    const text = getDiagnosticReport();
    if (!text) return;
    let url: string | undefined;
    try {
      url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'hipfolio-diagnostics.json';
      link.click();
      setNotice('Download requested. Check your browser or Files for the report.');
    } catch {
      setNotice('Save unavailable. Copy the report text below instead.');
    } finally {
      if (url) {
        const downloadUrl = url;
        setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
      }
    }
  };
  return (
    <details className={styles.panel}>
      <summary>Local diagnostics</summary>
      <p>
        Diagnostic recording is a single opt-in, app-wide setting shared by Settings, Transfer, and
        recovery views. It is off by default and applies to this tab only when you choose to enable
        it. It keeps app error and transfer diagnostic phases and error codes, not library content
        or raw errors. There are no automatic uploads; use Review report to copy or save a report
        manually. The full report stays in this tab; when supported, a small checkpoint stays on
        this device after closing or reloading so you can review the last recorded phase, but
        recording never restarts automatically. Recording and retained reports expire within 24
        hours of enabling. Share only after reviewing.
      </p>
      <p role="status">
        {status.enabled
          ? status.persisted
            ? 'Recording on with local checkpoints.'
            : 'Recording on in this tab only.'
          : 'Recording off.'}
      </p>
      {status.recovered && (
        <p>
          Last recorded phase from a local checkpoint. It does not establish a crash, its cause, or
          what was saved.
        </p>
      )}
      {status.clearFailed && (
        <p role="alert">
          Recording stopped here. Could not verify that diagnostics were cleared from device
          storage.
        </p>
      )}
      <div className={styles.actions}>
        {!status.enabled && (
          <button type="button" disabled={busy} onClick={() => void changeRecording(true)}>
            Enable diagnostic recording
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => void changeRecording(false)}>
          {status.enabled ? 'Stop and clear diagnostics' : 'Clear diagnostics'}
        </button>
        {status.hasReport && (
          <button
            type="button"
            aria-expanded={showReport}
            onClick={() => setShowReport(!showReport)}
          >
            {showReport ? 'Hide report' : 'Review report'}
          </button>
        )}
      </div>
      {showReport && status.hasReport && (
        <>
          <textarea
            aria-label="Diagnostic report"
            className={styles.report}
            readOnly
            rows={9}
            value={getDiagnosticReport()}
          />
          <div className={styles.actions}>
            <button type="button" onClick={() => void copy()}>
              Copy report
            </button>
            <button type="button" onClick={save}>
              Save report
            </button>
          </div>
          <p role="status">{notice}</p>
        </>
      )}
    </details>
  );
}

export function DiagnosticsPanel(): JSX.Element | null {
  if (!isDiagnosticsRecordingAvailable()) return null;
  return <DiagnosticsPanelContent />;
}
