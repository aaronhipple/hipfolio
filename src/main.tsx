import { render } from 'preact';
import { App } from './App';
import { RecoveryBoundary } from './components/RecoveryBoundary';
import { installGlobalDiagnostics } from './diagnostics/globalDiagnostics';
import { initializeDiagnostics, recordDiagnostic } from './diagnostics/recorder';
import './styles/global.css';

type BootOutcome = 'started' | 'ok' | 'error';

type BootWindow = Window & {
  __hipfolioBootFailure?: (allowRetry?: boolean) => void;
  __hipfolioRuntimeStarted?: () => void;
  __hipfolioDiagnosticsBootstrap?: boolean;
};

const bootWindow = window as BootWindow;

function recordBootOutcome(outcome: BootOutcome, incidentError?: unknown): void {
  try {
    if (outcome === 'error') {
      recordDiagnostic(
        {
          subsystem: 'boot',
          phase: 'load',
          outcome,
          code: 'boot-failed',
          irreversible: 'unknown',
        },
        true,
        incidentError,
      );
      return;
    }
    recordDiagnostic(
      {
        subsystem: 'boot',
        phase: 'load',
        outcome,
      },
      false,
    );
  } catch {
    // Diagnostics are best-effort and must never prevent application startup.
  }
}

function showStaticBootFailure(allowRetry: boolean): void {
  try {
    bootWindow.__hipfolioBootFailure?.(allowRetry);
  } catch {
    // The static document is the last resort; do not start a second app render.
  }
}

// The recorder and global listeners have separate lifecycles and failure
// domains. The page-lifetime guard also prevents duplicate listeners on HMR.
if (!bootWindow.__hipfolioDiagnosticsBootstrap) {
  bootWindow.__hipfolioDiagnosticsBootstrap = true;
  try {
    initializeDiagnostics();
  } catch {
    // Continue without recording.
  }
  try {
    installGlobalDiagnostics();
  } catch {
    // Global capture is optional; the Preact boundaries still contain renders.
  }
}

recordBootOutcome('started');

const container = document.getElementById('app');
if (!container) {
  recordBootOutcome('error');
  showStaticBootFailure(true);
} else {
  // Static module dependency/evaluation failures happen before this point and
  // are handled by index.html. From here on, only the Preact root may recover.
  bootWindow.__hipfolioRuntimeStarted?.();
  try {
    container.replaceChildren();
    render(
      <RecoveryBoundary
        subsystem="app"
        recoveryLabel="Go back"
        onRecover={() => {
          // Do not remount App, replay a pending import, or reload the page.
          window.history.back();
        }}
      >
        <App />
      </RecoveryBoundary>,
      container,
    );
    // This records entry/render startup only, not IndexedDB hydration. Hydration
    // remains pending in App and is never failed by a boot timer.
    recordBootOutcome('ok');
  } catch (incidentError: unknown) {
    recordBootOutcome('error', incidentError);
    showStaticBootFailure(false);
  }
}
