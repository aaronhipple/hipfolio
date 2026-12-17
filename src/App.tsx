import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import styles from './App.module.css';
import { initPwaUpdateListener, usePwaUpdate } from './hooks/usePwaUpdate';
import { syncInstalledCuratedIndexes } from './services/bookIndexService';
import { consumeSharedInbox, extractIrealLink } from './services/shareTargetService';
import {
  type AppView,
  activeView,
  cacheThemePreference,
  openLibrary,
  pendingLibraryModalSignal,
  pendingShareImportSignal,
  settingsSignal,
  startAppStateSync,
} from './state/appState';
import { createLazyComponent } from './utils/lazyComponent';
import { LibraryView } from './views/LibraryView';

const LazySetlistView = createLazyComponent(() =>
  import('./views/SetlistView').then((m) => m.SetlistView),
);
const LazyStageReaderV2 = createLazyComponent(() =>
  import('./views/stage/StageReaderV2').then((m) => m.StageReaderV2),
);
const LazyTransferView = createLazyComponent(() =>
  import('./views/TransferView').then((m) => m.TransferView),
);
const LazySettingsView = createLazyComponent(() =>
  import('./views/SettingsView').then((m) => m.SettingsView),
);

function renderActiveView(view: AppView): JSX.Element {
  switch (view) {
    case 'library':
      return <LibraryView />;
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
      return <LibraryView />;
  }
}

export function App(): JSX.Element {
  const currentView = activeView.value;
  const themeSetting = settingsSignal.value.theme;
  const { needRefresh, applyUpdate, dismissUpdate } = usePwaUpdate();

  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return true;
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    initPwaUpdateListener();
    const cleanup = startAppStateSync();
    void syncInstalledCuratedIndexes();
    void consumeSharedInbox().then((shared) => {
      if (!shared) return;
      const irealLink = extractIrealLink(shared);
      if (shared.files.length > 0 || irealLink) {
        pendingShareImportSignal.value = {
          files: shared.files,
          ...(irealLink ? { irealLink } : {}),
        };
        pendingLibraryModalSignal.value = 'import';
        if (activeView.value !== 'library') {
          openLibrary();
        }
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
      launchQueue.setConsumer((launchParams) => {
        const handles = launchParams.files;
        if (!handles || handles.length === 0) return;
        void Promise.all(handles.map((h) => h.getFile()))
          .then((files) => {
            if (files.length === 0) return;
            pendingShareImportSignal.value = { files };
            pendingLibraryModalSignal.value = 'import';
            if (activeView.value !== 'library') {
              openLibrary();
            }
          })
          .catch((err) => {
            console.error('Failed to read launched file:', err);
          });
      });
    }
    return cleanup;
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
      currentView === 'reader' ? '#000000' : resolvedTheme === 'light' ? '#f5f2eb' : '#0c0d0f';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColor);
  }, [currentView, resolvedTheme]);

  const showUpdateBanner = needRefresh && currentView !== 'reader';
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
          <span className={styles.updateText}>Update available</span>
          <div className={styles.updateActions}>
            <button
              type="button"
              className={styles.updateReloadBtn}
              onClick={applyUpdate}
              aria-label="Reload to update"
            >
              Reload
            </button>
            <button
              type="button"
              className={styles.updateDismissBtn}
              onClick={dismissUpdate}
              aria-label="Dismiss update for later"
            >
              Later
            </button>
          </div>
        </div>
      )}
      <div className={styles.viewContainer}>{renderActiveView(currentView)}</div>
      {showBuildShaOverlay && (
        <div className={styles.buildShaOverlay} data-testid="build-sha-overlay" aria-hidden="true">
          {buildGitSha}
        </div>
      )}
    </div>
  );
}
