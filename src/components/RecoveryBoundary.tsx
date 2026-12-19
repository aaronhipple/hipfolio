import { Component, type ComponentChildren, type JSX } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import { recordDiagnostic } from '../diagnostics/recorder';
import { activeView, openLibrary, openSettings } from '../state/appState';
import { isWriteActive, writeActivityCountSignal } from '../state/writeActivity';
import styles from './RecoveryBoundary.module.css';

export type RecoverySubsystem =
  | 'boot'
  | 'app'
  | 'stage'
  | 'library'
  | 'transfer'
  | 'setlist'
  | 'settings'
  | 'chunk'
  | 'hydration';

export type RecoveryDestination = 'library' | 'settings';

export interface RecoveryFallbackProps {
  subsystem: RecoverySubsystem;
  recoveryDestination?: RecoveryDestination;
  recoveryLabel?: string;
  recoveryOverlay?: boolean;
  onRecover?: () => void;
}

export interface RecoveryBoundaryProps extends RecoveryFallbackProps {
  children?: ComponentChildren;
}

interface RecoveryBoundaryState {
  failed: boolean;
}

interface DiagnosticsPanelBoundaryProps {
  children?: ComponentChildren;
}

interface DiagnosticsPanelBoundaryState {
  failed: boolean;
}

type DiagnosticsPanelComponent = typeof import('./DiagnosticsPanel')['DiagnosticsPanel'];

// Load the optional panel separately so a panel dependency failure cannot
// prevent the minimal recovery UI (or application startup) from rendering.
let diagnosticsPanel: DiagnosticsPanelComponent | null = null;
let diagnosticsPanelRequest: Promise<DiagnosticsPanelComponent> | null = null;
let diagnosticsPanelFailed = false;

function recordPanelChunkFailure(incidentError: unknown): void {
  try {
    recordDiagnostic(
      {
        subsystem: 'chunk',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
        irreversible: 'unknown',
      },
      true,
      incidentError,
    );
  } catch {
    // The recovery action remains usable without diagnostics.
  }
}

function loadDiagnosticsPanel(): Promise<DiagnosticsPanelComponent> {
  if (diagnosticsPanelRequest) return diagnosticsPanelRequest;
  diagnosticsPanelRequest = import('./DiagnosticsPanel')
    .then((module) => {
      // DiagnosticsPanel intentionally has no props.
      if (typeof module.DiagnosticsPanel !== 'function') {
        throw new TypeError('Diagnostics panel did not provide a component');
      }
      diagnosticsPanel = module.DiagnosticsPanel;
      return module.DiagnosticsPanel;
    })
    .catch((incidentError: unknown) => {
      // Keep the rejected request cached: no automatic import/retry loop.
      diagnosticsPanelFailed = true;
      recordPanelChunkFailure(incidentError);
      throw incidentError;
    });
  return diagnosticsPanelRequest;
}

function OptionalDiagnosticsPanel(): JSX.Element | null {
  const [, setRevision] = useState(0);
  const loadingAtRender = !diagnosticsPanel && !diagnosticsPanelFailed;

  useEffect(() => {
    if (!loadingAtRender) return undefined;
    let mounted = true;
    void loadDiagnosticsPanel().then(
      () => {
        if (mounted) setRevision((revision) => revision + 1);
      },
      () => {
        if (mounted) setRevision((revision) => revision + 1);
      },
    );
    return () => {
      mounted = false;
    };
  }, [loadingAtRender]);

  if (diagnosticsPanelFailed) return null;
  const Panel = diagnosticsPanel;
  return Panel ? <Panel /> : null;
}

function recordRenderFailure(subsystem: RecoverySubsystem, incidentError: unknown): void {
  try {
    recordDiagnostic(
      {
        subsystem,
        phase: 'render',
        outcome: 'error',
        code: 'render-failed',
        irreversible: 'unknown',
      },
      true,
      incidentError,
    );
  } catch {
    // Recovery must remain available when diagnostic recording is unavailable.
  }
}

function getDefaultDestination(subsystem: RecoverySubsystem): RecoveryDestination {
  if (subsystem === 'library') return 'settings';
  // A failed modal in Library needs a different route too; navigating to the
  // current route would not unmount the failed lazy subtree.
  return activeView.peek() === 'library' ? 'settings' : 'library';
}

/**
 * A diagnostics panel is optional recovery UI. Contain its failures so they
 * cannot replace the minimal recovery action or recurse into another boundary.
 */
class DiagnosticsPanelBoundary extends Component<
  DiagnosticsPanelBoundaryProps,
  DiagnosticsPanelBoundaryState
> {
  state: DiagnosticsPanelBoundaryState = { failed: false };
  private failureRecorded = false;

  componentDidCatch(incidentError: unknown): void {
    if (this.failureRecorded) return;
    this.failureRecorded = true;
    recordRenderFailure('app', incidentError);
    this.setState({ failed: true });
  }

  render(): ComponentChildren {
    return this.state.failed ? null : this.props.children;
  }
}

export function RecoveryFallback({
  subsystem,
  recoveryDestination,
  recoveryLabel,
  recoveryOverlay = false,
  onRecover,
}: RecoveryFallbackProps): JSX.Element {
  const titleId = useId();
  const descriptionId = useId();
  const destination = recoveryDestination ?? getDefaultDestination(subsystem);
  const label = recoveryLabel ?? (destination === 'settings' ? 'Open Settings' : 'Open Library');

  const navigationBlocked =
    subsystem === 'app' && Boolean(onRecover) && writeActivityCountSignal.value > 0;
  const recover = (): void => {
    if (onRecover) {
      if (subsystem === 'app' && isWriteActive()) return;
      onRecover();
      return;
    }
    if (destination === 'settings') {
      openSettings();
    } else {
      openLibrary();
    }
  };

  return (
    <div
      className={recoveryOverlay ? `${styles.recovery} ${styles.overlay}` : styles.recovery}
      role="alert"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      <section className={styles.card}>
        <p className={styles.eyebrow}>HIPFOLIO</p>
        <h1 id={titleId} className={styles.title}>
          {subsystem === 'hydration'
            ? 'The library could not be loaded.'
            : subsystem === 'chunk'
              ? 'This part of the app could not be loaded.'
              : 'This view couldn’t be displayed.'}
        </h1>
        <p id={descriptionId} className={styles.message}>
          You can leave without retrying the failed operation. Leaving does not undo writes that
          already started.
        </p>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.action}
            onClick={recover}
            disabled={navigationBlocked}
          >
            {label}
          </button>
          {navigationBlocked && <p>Wait for library writes to finish before leaving.</p>}
          <div className={styles.diagnostics}>
            <DiagnosticsPanelBoundary>
              <OptionalDiagnosticsPanel />
            </DiagnosticsPanelBoundary>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * Contains render/lifecycle failures without providing an implicit retry.
 * Route boundaries are keyed by their route; the root boundary is intentionally
 * never reset, so recovering a view cannot remount the app or restart writes.
 */
export class RecoveryBoundary extends Component<RecoveryBoundaryProps, RecoveryBoundaryState> {
  state: RecoveryBoundaryState = { failed: false };
  private failureRecorded = false;

  componentDidCatch(incidentError: unknown): void {
    if (this.failureRecorded) return;
    this.failureRecorded = true;
    recordRenderFailure(this.props.subsystem, incidentError);
    this.setState({ failed: true });
  }

  render(): ComponentChildren {
    if (this.state.failed) {
      return (
        <RecoveryFallback
          subsystem={this.props.subsystem}
          recoveryDestination={this.props.recoveryDestination}
          recoveryLabel={this.props.recoveryLabel}
          recoveryOverlay={this.props.recoveryOverlay}
          onRecover={this.props.onRecover}
        />
      );
    }
    return this.props.children;
  }
}
