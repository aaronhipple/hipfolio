import type { ComponentType, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { LazyDialogPending } from '../components/LazyDialogPending';
import { RecoveryFallback } from '../components/RecoveryBoundary';
import { recordDiagnostic } from '../diagnostics/recorder';

export type LazyComponent<P> = ((props: P) => JSX.Element | null) & {
  preload: () => Promise<ComponentType<P>>;
};

export interface LazyComponentOptions {
  /** UI shown while the module is pending. */
  fallback?: JSX.Element | null;
  /**
   * Use the shared fixed, delayed status for lazily loaded dialogs instead of
   * the default in-flow loader. Ignored when `fallback` is provided.
   */
  dialogPending?: boolean;
  /** Optional error-specific UI; the recovery fallback is used when omitted. */
  errorFallback?: JSX.Element | null;
  registerForTestPreload?: boolean;
}

const registeredPreloaders = new Set<() => Promise<unknown>>();

export async function preloadAllLazyComponents(): Promise<void> {
  await Promise.all(Array.from(registeredPreloaders, (preload) => preload()));
}

type ChunkOutcome = 'started' | 'ok' | 'error';

function recordChunkOutcome(outcome: ChunkOutcome, incidentError?: unknown): void {
  try {
    if (outcome === 'error') {
      recordDiagnostic(
        {
          subsystem: 'chunk',
          phase: 'load',
          outcome,
          code: 'chunk-failed',
          irreversible: 'unknown',
        },
        true,
        incidentError,
      );
      return;
    }
    recordDiagnostic(
      {
        subsystem: 'chunk',
        phase: 'load',
        outcome,
      },
      false,
    );
  } catch {
    // A recorder failure must not change module loading or recovery behavior.
  }
}

export function createLazyComponent<P extends object>(
  loader: () => Promise<ComponentType<P>>,
  options?: LazyComponentOptions,
): LazyComponent<P> {
  let Resolved: ComponentType<P> | null = null;
  // Keep the settled promise for the lifetime of this wrapper. In particular,
  // never clear a rejected promise: retrying the same browser import can create
  // a reload/render loop and is not a genuine recovery action.
  let pending: Promise<ComponentType<P>> | null = null;
  let rejected = false;

  const preload = (): Promise<ComponentType<P>> => {
    if (pending) return pending;

    recordChunkOutcome('started');
    pending = Promise.resolve()
      .then(loader)
      .then((component) => {
        if (typeof component !== 'function') {
          throw new TypeError('Lazy module did not provide a component');
        }
        Resolved = component;
        recordChunkOutcome('ok');
        return component;
      })
      .catch((incidentError: unknown) => {
        rejected = true;
        recordChunkOutcome('error', incidentError);
        throw incidentError;
      });
    return pending;
  };

  if (options?.registerForTestPreload !== false) {
    registeredPreloaders.add(preload);
  }

  const LazyWrapper = (props: P): JSX.Element | null => {
    const [, setRevision] = useState(0);
    const loadingAtRender = !Resolved && !rejected;

    useEffect(() => {
      // A preloaded promise may settle between this render and the effect.
      if (!loadingAtRender) return undefined;
      let mounted = true;
      void preload().then(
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

    if (Resolved) {
      return <Resolved {...props} />;
    }
    if (rejected) {
      return options?.errorFallback ?? <RecoveryFallback subsystem="chunk" recoveryOverlay />;
    }
    return (
      options?.fallback ??
      (options?.dialogPending ? <LazyDialogPending /> : <div role="status">Loading…</div>)
    );
  };

  LazyWrapper.preload = preload;
  return LazyWrapper;
}
