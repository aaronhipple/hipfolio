import type { JSX } from 'preact';
import { useId, useRef, useState } from 'preact/hooks';
import { isDiagnosticsRecordingAvailable } from '../diagnostics/availability';
import {
  clearDiagnostics,
  diagnosticReportRevision,
  diagnosticStatus,
  enableDiagnostics,
  getDiagnosticReport,
} from '../diagnostics/recorder';
import { diagnosticReportFilename } from '../diagnostics/reportFilename';
import { DiagnosticsConsentDialog } from './DiagnosticsConsentDialog';
import styles from './DiagnosticsPanel.module.css';

export interface DiagnosticsPanelProps {
  /** The original collapsible panel remains the default for recovery and Transfer. */
  variant?: 'panel' | 'inline';
}

interface DiagnosticsPanelContentProps {
  variant: 'panel' | 'inline';
}

function DiagnosticsPanelContent({ variant }: DiagnosticsPanelContentProps): JSX.Element {
  const status = diagnosticStatus.value;
  const reportId = useId();
  const statusId = useId();
  const consentOpenerRef = useRef<HTMLElement | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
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
  const openConsent = (opener: HTMLElement) => {
    if (busy) return;
    consentOpenerRef.current = opener;
    setNotice('');
    setConsentOpen(true);
  };
  const confirmEnable = async () => {
    if (busy) return;
    setBusy(true);
    setShowReport(false);
    setNotice('');
    try {
      await enableDiagnostics();
    } catch {
      setNotice('Recording could not be enabled. Try again.');
    } finally {
      setBusy(false);
      setConsentOpen(false);
    }
  };
  const clearRecording = async () => {
    if (busy) return;
    setBusy(true);
    setShowReport(false);
    setNotice('');
    try {
      await clearDiagnostics();
    } catch {
      setNotice('Diagnostics could not be cleared. Try again.');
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

  const statusText = status.enabled
    ? status.persisted
      ? 'Recording on with local checkpoints.'
      : 'Recording on in this tab only.'
    : 'Recording off.';
  const recoveredNotice = status.recovered ? (
    <p className={styles.notice}>
      Last recorded phase from a local checkpoint. It does not establish a crash, its cause, or what
      was saved.
    </p>
  ) : null;
  const clearFailureNotice = status.clearFailed ? (
    <p role="alert" className={styles.notice}>
      Recording stopped here. Could not verify that diagnostics were cleared from device storage.
    </p>
  ) : null;
  const canClearWhileOff =
    !status.enabled && (variant === 'panel' || status.hasReport || status.clearFailed);
  const actions = (variant === 'panel' || canClearWhileOff || status.hasReport) && (
    <div className={variant === 'inline' ? styles.inlineActions : styles.actions}>
      {variant === 'panel' && (
        <button
          type="button"
          disabled={busy}
          onClick={(event) => {
            if (status.enabled) void clearRecording();
            else openConsent(event.currentTarget);
          }}
        >
          {status.enabled ? 'Stop and clear diagnostics' : 'Enable diagnostic recording'}
        </button>
      )}
      {canClearWhileOff && (
        <button type="button" disabled={busy} onClick={() => void clearRecording()}>
          Clear diagnostics
        </button>
      )}
      {status.hasReport && (
        <button
          type="button"
          aria-expanded={showReport}
          aria-controls={showReport ? reportId : undefined}
          onClick={() => setShowReport(!showReport)}
        >
          {showReport ? 'Hide report' : 'Review report'}
        </button>
      )}
    </div>
  );
  const reportPreview = showReport && status.hasReport && (
    <>
      <textarea
        id={reportId}
        aria-label="Diagnostic report"
        className={styles.report}
        readOnly
        rows={9}
        value={reviewedReport}
      />
      <div className={variant === 'inline' ? styles.inlineActions : styles.actions}>
        <button type="button" onClick={() => void copy()}>
          Copy report
        </button>
        <button type="button" onClick={save}>
          Save report
        </button>
      </div>
    </>
  );
  const consentDialog = consentOpen ? (
    <DiagnosticsConsentDialog
      opener={consentOpenerRef.current}
      busy={busy}
      onConfirm={() => void confirmEnable()}
      onCancel={() => setConsentOpen(false)}
    />
  ) : null;
  const inlineRow = (
    <div className={styles.inlineRow}>
      <div className={styles.inlineMeta}>
        <span className={styles.inlineLabel}>Local diagnostics</span>
        <span id={statusId} role="status" className={styles.inlineStatus}>
          <span>{statusText}</span>
          {status.enabled && ' Turning off clears the report.'}
        </span>
      </div>
      <button
        type="button"
        role="switch"
        aria-label="Local diagnostics"
        aria-describedby={statusId}
        aria-checked={status.enabled}
        className={styles.toggle}
        disabled={busy}
        onClick={(event) => {
          if (status.enabled) void clearRecording();
          else openConsent(event.currentTarget);
        }}
      >
        <span
          aria-hidden="true"
          className={`${styles.toggleTrack} ${status.enabled ? styles.toggleTrackChecked : ''}`}
        >
          <span
            className={`${styles.toggleThumb} ${status.enabled ? styles.toggleThumbChecked : ''}`}
          />
        </span>
      </button>
    </div>
  );

  if (variant === 'inline') {
    return (
      <div className={styles.inlinePanel}>
        {inlineRow}
        {recoveredNotice}
        {clearFailureNotice}
        {actions}
        {reportPreview}
        {notice && <p role="status">{notice}</p>}
        {consentDialog}
      </div>
    );
  }

  return (
    <details className={styles.panel}>
      <summary>Local diagnostics</summary>
      <p>
        Diagnostic recording is a single opt-in, app-wide setting shared by Settings, Transfer, and
        onboarding, and recovery views. It is off by default and applies to this tab only when you
        enable it. Reports include app error and transfer phases, error codes, and stack frames.
        Reports may contain personally identifiable information (URLs, file paths). For an OPFS
        restore write failure, the same opt-in also includes a bounded original OPFS error message,
        input backup and manifest PDF filenames, write state, and associated stacks; these can
        contain PII. There is no secondary opt-in. Ordinary stacks are memory-only, but these
        specific OPFS details and associated stacks as space allows can remain in the bounded
        last-failure checkpoint on this device when persistence is available. Song titles and PDF
        bytes are not recorded. Nothing is uploaded—use Review report to copy or save one manually,
        and review before sharing. When supported, the checkpoint stays on this device after closing
        or reloading, but recording never restarts automatically. Recording and retained reports
        expire within 24 hours of enabling.
      </p>
      <p role="status">{statusText}</p>
      {recoveredNotice}
      {clearFailureNotice}
      {actions}
      {reportPreview}
      {notice && <p role="status">{notice}</p>}
      {consentDialog}
    </details>
  );
}

export function DiagnosticsPanel({
  variant = 'panel',
}: DiagnosticsPanelProps = {}): JSX.Element | null {
  if (!isDiagnosticsRecordingAvailable()) return null;
  return <DiagnosticsPanelContent variant={variant} />;
}
