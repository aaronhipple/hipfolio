import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import styles from './App.module.css';
import {
  RecoveryBoundary,
  type RecoveryDestination,
  RecoveryFallback,
  type RecoverySubsystem,
} from './components/RecoveryBoundary';
import { StartupShell } from './components/StartupShell';
import { initPwaUpdateListener, usePwaUpdate } from './hooks/usePwaUpdate';
import { consumeSharedInbox, extractIrealLink } from './services/shareTargetService';
import {
  type AppView,
  activeView,
  booksSignal,
  cacheThemePreference,
  enqueueSharedImport,
  hydrationFailedSignal,
  isHydratedSignal,
  libraryImportWriteCountSignal,
  openLibrary,
  pendingLibraryModalSignal,
  settingsSignal,
  songsSignal,
  startAppStateSync,
} from './state/appState';
import {
  cancelRestoreSelection,
  hasRestoreToReopen,
  productionRestoreView,
  reopenRestoreInLibrary,
  startProductionRestoreDiscovery,
  USE_PRODUCTION_RESTORE,
} from './state/productionRestore';
import { writeActivityCountSignal } from './state/writeActivity';
import { createLazyComponent, preloadAllLazyComponents } from './utils/lazyComponent';

function routeChunkFallback(destination: RecoveryDestination): JSX.Element {
  return <RecoveryFallback subsystem="chunk" recoveryDestination={destination} />;
}

const LazyLibraryView = createLazyComponent(
  async () => {
    const { LibraryView } = await import('./views/LibraryView');
    // The lazy wrapper owns chunk loading/rejection. Once the chunk is
    // resolved, keep the startup shell until IndexedDB hydration finishes so
    // empty-library onboarding cannot flash before the first snapshot.
    function HydratedLibraryView(): JSX.Element {
      if (!isHydratedSignal.value) return <StartupShell />;
      return <LibraryView />;
    }
    return HydratedLibraryView;
  },
  {
    fallback: <StartupShell />,
    errorFallback: routeChunkFallback('settings'),
  },
);
const LazySetlistView = createLazyComponent(
  () => import('./views/SetlistView').then((m) => m.SetlistView),
  {
    fallback: <StartupShell label="Loading setlist…" />,
    errorFallback: routeChunkFallback('library'),
  },
);
const LazyStageReaderV2 = createLazyComponent(
  () => import('./views/stage/StageReaderV2').then((m) => m.StageReaderV2),
  {
    fallback: <StartupShell label="Loading stage…" />,
    errorFallback: routeChunkFallback('library'),
  },
);
const LazyTransferView = createLazyComponent(
  () => import('./views/TransferView').then((m) => m.TransferView),
  {
    fallback: <StartupShell label="Loading transfer…" />,
    errorFallback: routeChunkFallback('library'),
  },
);
const LazySettingsView = createLazyComponent(
  () => import('./views/SettingsView').then((m) => m.SettingsView),
  {
    fallback: <StartupShell label="Loading settings…" />,
    errorFallback: routeChunkFallback('library'),
  },
);

function renderActiveView(view: AppView): JSX.Element {
  switch (view) {
    case 'library':
      return <LazyLibraryView />;
    case 'setlist':
      return <LazySetlistView />;
    case 'reader':
      return <LazyStageReaderV2 />;
    case 'transfer':
      return (
        <LazyTransferView
          onBack={() => {
            openLibrary();
          }}
        />
      );
    case 'settings':
      return (
        <LazySettingsView
          onBack={() => {
            openLibrary();
          }}
        />
      );
    default:
      return <LazyLibraryView />;
  }
}

function getViewSubsystem(view: AppView): RecoverySubsystem {
  switch (view) {
    case 'reader':
      return 'stage';
    case 'library':
      return 'library';
    case 'setlist':
      return 'setlist';
    case 'transfer':
      return 'transfer';
    case 'settings':
      return 'settings';
    default:
      return 'app';
  }
}

export function App(): JSX.Element {
  const currentView = activeView.value;
  const themeSetting = settingsSignal.value.theme;
  const { needRefresh, applyingUpdate, applyUpdate, dismissUpdate } = usePwaUpdate();

  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return true;
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    initPwaUpdateListener();
    const cleanup = startAppStateSync();
    if (activeView.peek() === 'library') {
      // Warm the initial Library chunk alongside hydration so the boot shell
      // can hand off directly to populated or onboarding content.
      void LazyLibraryView.preload().catch(() => {});
    }
    let disposed = false;
    const captureSharedImportOrigin = (): AppView | null => {
      const view = activeView.peek();
      // A delivery that arrived in Library (or during a background import) belongs in
      // the queue, even if the user opens a setlist before its files finish reading.
      return view === 'library' ||
        libraryImportWriteCountSignal.peek() > 0 ||
        (USE_PRODUCTION_RESTORE && productionRestoreView.peek().work)
        ? null
        : view;
    };
    const deliverSharedImport = (
      payload: Parameters<typeof enqueueSharedImport>[0],
      origin: AppView | null,
    ) => {
      if (disposed) return;
      enqueueSharedImport(payload);
      if (origin !== null && activeView.peek() === origin) openLibrary();
    };
    // Discovery is passive: a saved restore never opens a modal over an incoming file.
    const stopRestoreDiscovery = USE_PRODUCTION_RESTORE
      ? startProductionRestoreDiscovery()
      : undefined;
    void import('./services/bookIndexService')
      .then((m) => m.syncInstalledCuratedIndexes())
      .catch(() => {});
    const inboxOrigin = captureSharedImportOrigin();
    void consumeSharedInbox().then((shared) => {
      if (!shared) return;
      const irealLink = extractIrealLink(shared);
      if (shared.files.length > 0 || irealLink) {
        deliverSharedImport(
          { files: shared.files, ...(irealLink ? { irealLink } : {}) },
          inboxOrigin,
        );
      }
    });

    // Desktop PWA File Handling API: double-clicking a .gigbundle opens straight into ImportModal preview
    const launchQueue = (
      window as Window & {
        launchQueue?: {
          setConsumer: (
            cb: (params: { files?: Array<{ getFile: () => Promise<File> }> }) => void,
          ) => void;
        };
      }
    ).launchQueue;
    if (launchQueue && typeof launchQueue.setConsumer === 'function') {
      let delivery = Promise.resolve();
      launchQueue.setConsumer((launchParams) => {
        const handles = launchParams.files;
        if (disposed || !handles?.length) return;
        const origin = captureSharedImportOrigin();
        const reads = Promise.allSettled(handles.map(async (handle) => handle.getFile()));
        // Start reads immediately, but deliver launches in event order even if a later read wins.
        delivery = delivery.then(async () => {
          const files: File[] = [];
          for (const read of await reads) {
            if (read.status === 'fulfilled') files.push(read.value);
            else console.error('Failed to read launched file:', read.reason);
          }
          if (files.length > 0) deliverSharedImport({ files }, origin);
        });
      });
    }
    let stage1Timer: ReturnType<typeof setTimeout> | undefined;
    let stage2Timer: ReturnType<typeof setTimeout> | undefined;
    let stage1IdleId: number | undefined;
    let stage2IdleId: number | undefined;
    const winWithIdle = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (import.meta.env.MODE !== 'test') {
      const scheduleIdle = (cb: () => void, timeout: number, assignId: (id: number) => void) => {
        if (typeof winWithIdle.requestIdleCallback === 'function') {
          assignId(
            winWithIdle.requestIdleCallback(
              () => {
                if (!disposed) cb();
              },
              { timeout },
            ),
          );
        } else {
          if (!disposed) cb();
        }
      };

      stage1Timer = setTimeout(() => {
        if (disposed) return;
        scheduleIdle(
          () => {
            void LazyStageReaderV2.preload().catch(() => {});
            void LazySetlistView.preload().catch(() => {});
            void import('./pdf/pdfJsLoader').then((m) => m.loadPdfJs()).catch(() => {});
          },
          1000,
          (id) => {
            stage1IdleId = id;
          },
        );
      }, 350);

      stage2Timer = setTimeout(() => {
        if (disposed) return;
        scheduleIdle(
          () => {
            void preloadAllLazyComponents().catch(() => {});
          },
          2000,
          (id) => {
            stage2IdleId = id;
          },
        );
      }, 900);
    }

    return () => {
      disposed = true;
      stopRestoreDiscovery?.();
      if (stage1Timer !== undefined) clearTimeout(stage1Timer);
      if (stage2Timer !== undefined) clearTimeout(stage2Timer);
      if (stage1IdleId !== undefined) winWithIdle.cancelIdleCallback?.(stage1IdleId);
      if (stage2IdleId !== undefined) winWithIdle.cancelIdleCallback?.(stage2IdleId);
      cleanup();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemPrefersDark(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
    return undefined;
  }, []);

  const resolvedTheme: 'dark' | 'light' =
    themeSetting === 'system' ? (systemPrefersDark ? 'dark' : 'light') : themeSetting;

  useEffect(() => {
    cacheThemePreference(themeSetting);
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.setAttribute('data-theme', resolvedTheme);
    }
  }, [themeSetting, resolvedTheme]);

  useEffect(() => {
    const themeColor =
      currentView === 'reader' ? '#000000' : resolvedTheme === 'light' ? '#f6f5f0' : '#0c0d0f';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColor);
  }, [currentView, resolvedTheme]);

  const restore = productionRestoreView.value;
  const showRestoreBanner =
    USE_PRODUCTION_RESTORE && currentView !== 'reader' && hasRestoreToReopen(restore);
  // A restored library can replace the inline First-Time Setup before it can report success.
  const onboardingCompletion =
    USE_PRODUCTION_RESTORE &&
    currentView === 'library' &&
    restore.entry === 'onboarding' &&
    !restore.work &&
    !restore.error &&
    !restore.uncertain &&
    restore.status?.phase === 'published' &&
    (songsSignal.value.length || booksSignal.value.length)
      ? restore.status
      : null;
  const showUpdateBanner = needRefresh && currentView !== 'reader';
  const writeActive = showUpdateBanner && writeActivityCountSignal.value > 0;
  const recoveryDestination: RecoveryDestination =
    currentView === 'library' ? 'settings' : 'library';
  const showBuildShaOverlay = Boolean(settingsSignal.value.showBuildShaOverlay);
  const buildGitSha = typeof __APP_GIT_SHA__ !== 'undefined' ? __APP_GIT_SHA__ : 'dev';

  return (
    <div className={styles.appShell}>
      {showUpdateBanner && (
        <div
          className={styles.updateBanner}
          role="status"
          aria-live="polite"
          aria-label="Update notification"
        >
          <span className={styles.updateText}>
            {applyingUpdate
              ? 'Applying update…'
              : writeActive
                ? 'Update available. Wait for library writes to finish.'
                : 'Update available'}
          </span>
          <div className={styles.updateActions}>
            <button
              type="button"
              className={styles.updateReloadBtn}
              onClick={applyUpdate}
              disabled={applyingUpdate || writeActive}
              aria-label="Reload to update"
            >
              {applyingUpdate ? 'Reloading…' : 'Reload'}
            </button>
            <button
              type="button"
              className={styles.updateDismissBtn}
              onClick={dismissUpdate}
              disabled={applyingUpdate}
              aria-label="Dismiss update for later"
            >
              Later
            </button>
          </div>
        </div>
      )}
      {showRestoreBanner && (
        <section className={styles.updateBanner} aria-label="Saved backup restore">
          <span className={styles.updateText}>
            {restore.work?.controller
              ? 'Backup restore in progress'
              : 'Backup restore needs attention'}
          </span>
          <button
            type="button"
            className={styles.updateDismissBtn}
            data-testid="restore-recovery-open-btn"
            disabled={libraryImportWriteCountSignal.value > 0}
            onClick={() => {
              reopenRestoreInLibrary();
              pendingLibraryModalSignal.value = 'import';
              if (activeView.value !== 'library') openLibrary();
            }}
          >
            View Restore
          </button>
        </section>
      )}
      {onboardingCompletion && (
        <div className={styles.updateBanner}>
          <span className={styles.updateText} role="status" data-testid="onboarding-restore-done">
            Backup restored. {onboardingCompletion.written.toLocaleString()} PDFs written,{' '}
            {onboardingCompletion.reused.toLocaleString()} PDFs reused.
          </span>
          <button
            type="button"
            className={styles.updateDismissBtn}
            onClick={() => cancelRestoreSelection('onboarding')}
          >
            Dismiss
          </button>
        </div>
      )}
      <div className={styles.viewContainer}>
        <RecoveryBoundary
          key={currentView}
          subsystem={getViewSubsystem(currentView)}
          recoveryDestination={recoveryDestination}
        >
          {hydrationFailedSignal.value && currentView !== 'settings' ? (
            <RecoveryFallback subsystem="hydration" recoveryDestination="settings" />
          ) : (
            renderActiveView(currentView)
          )}
        </RecoveryBoundary>
      </div>
      {showBuildShaOverlay && (
        <div className={styles.buildShaOverlay} data-testid="build-sha-overlay" aria-hidden="true">
          {buildGitSha}
        </div>
      )}
    </div>
  );
}
