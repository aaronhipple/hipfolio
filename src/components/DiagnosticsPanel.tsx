import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { isDiagnosticsRecordingAvailable } from '../diagnostics/availability';
import {
  clearDiagnostics,
  diagnosticReportRevision,
  diagnosticStatus,
  enableDiagnostics,
  getDiagnosticReport,
} from '../diagnostics/recorder';
import { diagnosticReportFilename } from '../diagnostics/reportFilename';
import styles from './DiagnosticsPanel.module.css';

function DiagnosticsPanelContent(): JSX.Element {
  const status = diagnosticStatus.value;
  const [showReport, setShowReport] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const reviewReport = () => {
    // Subscribe to report content only while the preview is visible.
    void diagnosticReportRevision.value;
    return getDiagnosticReport();
  };
  const reviewedReport = showReport && status.hasReport ? reviewReport() : '';
  const reportForSharing = () => {
    if (!reviewedReport) return '';
    if (reviewedReport === getDiagnosticReport()) return reviewedReport;
    setNotice('The report changed. Review the latest report before copying or saving.');
    return '';
  };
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
    const text = reportForSharing();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Report copied.');
    } catch {
      setNotice('Copy unavailable. Select and copy the report text below.');
    }
  };
  const save = () => {
    const text = reportForSharing();
    if (!text) return;
    let url: string | undefined;
    try {
      url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = diagnosticReportFilename(text, new Date());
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
        recovery views. It is off by default and applies to this tab only when you enable it.
        Reports include app error and transfer phases, error codes, and stack frames. Stack frames
        can contain URLs, file paths, or other identifying information; stack frames are kept in
        memory only. Library content is not recorded. Reports are never uploaded—use Review report
        to copy or save one manually, and review before sharing. When supported, a small checkpoint
        stays on this device after closing or reloading so you can review the last recorded phase,
        but recording never restarts automatically. Recording and retained reports expire within 24
        hours of enabling.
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
            value={reviewedReport}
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
