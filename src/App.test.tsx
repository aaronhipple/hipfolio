import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { activeView, dbReadySignal, selectedSetlistId } from './state/appState';

const mockApplyUpdate = vi.fn();
const mockDismissUpdate = vi.fn();
const mockCheckForUpdates = vi.fn().mockResolvedValue('up-to-date');

let mockPwaState = {
  needRefresh: false,
  applyingUpdate: false,
  offlineReady: false,
  cachingOffline: false,
  checkingUpdate: false,
  lastCheckStatus: null,
  applyUpdate: mockApplyUpdate,
  dismissUpdate: mockDismissUpdate,
  checkForUpdates: mockCheckForUpdates,
};

vi.mock('./hooks/usePwaUpdate', () => ({
  usePwaUpdate: () => mockPwaState,
  initPwaUpdateListener: vi.fn(),
  checkForPwaUpdates: (...args: unknown[]) => mockCheckForUpdates(...args),
  pwaNeedRefreshSignal: { value: false },
  pwaApplyingUpdateSignal: { value: false },
  pwaOfflineReadySignal: { value: false },
  pwaCachingOfflineSignal: { value: false },
  pwaCheckingUpdateSignal: { value: false },
  pwaLastCheckStatusSignal: { value: null },
}));

describe('App', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    activeView.value = 'library';
    selectedSetlistId.value = null;
    mockPwaState = {
      needRefresh: false,
      applyingUpdate: false,
      offlineReady: false,
      cachingOffline: false,
      checkingUpdate: false,
      lastCheckStatus: null,
      applyUpdate: mockApplyUpdate,
      dismissUpdate: mockDismissUpdate,
      checkForUpdates: mockCheckForUpdates,
    };
    mockApplyUpdate.mockClear();
    mockDismissUpdate.mockClear();
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('renders HipFolio title and Import button in LibraryView by default', () => {
    render(<App />, container);
    expect(container.textContent).toContain('HipFolio');
    const importBtn = container.querySelector('[data-testid="import-open-btn"]');
    expect(importBtn).not.toBeNull();
    expect(importBtn?.textContent).toContain('Import');
  });

  it('starts app state sync on mount and cleans up on unmount', async () => {
    expect(dbReadySignal.value).toBe(false);

    render(<App />, container);
    await vi.waitFor(() => expect(dbReadySignal.value).toBe(true));

    // Unmount
    render(null, container);
    await vi.waitFor(() => expect(dbReadySignal.value).toBe(false));
  });

  it('switches views according to activeView signal', () => {
    render(<App />, container);
    expect(container.textContent).toContain('HipFolio');

    // Switch to Setlist view
    activeView.value = 'setlist';
    render(<App />, container);
    expect(container.textContent).toContain('No Setlist Selected');

    // Switch to Settings view
    activeView.value = 'settings';
    render(<App />, container);
    expect(container.textContent).toContain('Settings');

    // Switch to Transfer & Backup view
    activeView.value = 'transfer';
    render(<App />, container);
    expect(container.textContent).toContain('Transfer & Backup');

    // Switch to Stage Reader view
    activeView.value = 'reader';
    render(<App />, container);
    const stageContainer = container.querySelector('[data-testid="stage-reader-container"]');
    expect(stageContainer).not.toBeNull();
  });

  it('renders PWA update banner when needRefresh is true in non-reader views', () => {
    mockPwaState = {
      ...mockPwaState,
      needRefresh: true,
    };
    activeView.value = 'library';

    render(<App />, container);

    const banner = container.querySelector('[aria-label="Update notification"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Update available');

    // Reload button
    const reloadBtn = banner?.querySelector('button:nth-of-type(1)') as HTMLButtonElement | null;
    expect(reloadBtn).not.toBeNull();
    expect(reloadBtn?.textContent?.trim()).toBe('Reload');
    reloadBtn?.click();
    expect(mockApplyUpdate).toHaveBeenCalledTimes(1);

    // Later button
    const laterBtn = banner?.querySelector('button:nth-of-type(2)') as HTMLButtonElement | null;
    expect(laterBtn).not.toBeNull();
    expect(laterBtn?.textContent?.trim()).toBe('Later');
    laterBtn?.click();
    expect(mockDismissUpdate).toHaveBeenCalledTimes(1);
  });

  it('disables update banner actions and shows Reloading… while applyingUpdate is true', () => {
    mockPwaState = {
      ...mockPwaState,
      needRefresh: true,
      applyingUpdate: true,
    };
    activeView.value = 'library';

    render(<App />, container);

    const banner = container.querySelector('[aria-label="Update notification"]');
    expect(banner?.textContent).toContain('Applying update…');

    const reloadBtn = banner?.querySelector('button:nth-of-type(1)') as HTMLButtonElement | null;
    const laterBtn = banner?.querySelector('button:nth-of-type(2)') as HTMLButtonElement | null;
    expect(reloadBtn?.textContent?.trim()).toBe('Reloading…');
    expect(reloadBtn?.disabled).toBe(true);
    expect(laterBtn?.disabled).toBe(true);
  });

  it('never renders PWA update banner in StageReaderView even when needRefresh is true', () => {
    mockPwaState = {
      ...mockPwaState,
      needRefresh: true,
    };
    activeView.value = 'reader';

    render(<App />, container);

    const banner = container.querySelector('[aria-label="Update notification"]');
    expect(banner).toBeNull();
  });
});
