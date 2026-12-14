import type { JSX } from 'preact';
import { useEffect } from 'preact/hooks';
import styles from './App.module.css';
import { initPwaUpdateListener, usePwaUpdate } from './hooks/usePwaUpdate';
import { syncInstalledCuratedIndexes } from './services/bookIndexService';
import { type AppView, activeView, openLibrary, startAppStateSync } from './state/appState';
import { LibraryView } from './views/LibraryView';
import { SetlistView } from './views/SetlistView';
import { SettingsView } from './views/SettingsView';
import { StageReaderView } from './views/StageReaderView';
import { TransferView } from './views/TransferView';

function renderActiveView(view: AppView): JSX.Element {
  switch (view) {
    case 'library':
      return <LibraryView />;
    case 'setlist':
      return <SetlistView />;
    case 'reader':
      return <StageReaderView />;
    case 'transfer':
      return (
        <TransferView
          onBack={() => {
            openLibrary();
          }}
        />
      );
    case 'settings':
      return (
        <SettingsView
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
  const { needRefresh, applyUpdate, dismissUpdate } = usePwaUpdate();

  useEffect(() => {
    initPwaUpdateListener();
    const cleanup = startAppStateSync();
    void syncInstalledCuratedIndexes();
    return cleanup;
  }, []);

  useEffect(() => {
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', currentView === 'reader' ? '#000000' : '#0b0d11');
  }, [currentView]);

  const showUpdateBanner = needRefresh && currentView !== 'reader';

  return (
    <div className={styles.appShell}>
      {showUpdateBanner && (
        <aside className={styles.updateBanner} aria-label="Update notification">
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
        </aside>
      )}
      <div className={styles.viewContainer}>{renderActiveView(currentView)}</div>
    </div>
  );
}
