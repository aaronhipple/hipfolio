import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { PortableBundleV1Schema, SongSchema } from './model/schemas';
import { activeView, dbReadySignal, selectedSetlistId, songsSignal } from './state/appState';
import { db, RESTORE_JOURNAL_KEY, RESTORE_JOURNAL_STATE_KEY } from './storage/db';

const mockApplyUpdate = vi.fn();
const mockDismissUpdate = vi.fn();
const mockCheckForUpdates = vi.fn().mockResolvedValue('up-to-date');

const restoreEngine = vi.hoisted(() => ({
  status: vi.fn(),
  refresh: vi.fn(),
  peek: vi.fn(),
  startDirect: vi.fn(),
}));
vi.mock('./services/restore/resumableRestore', () => ({ productionBundleRestore: restoreEngine }));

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

  it('discovers a committed restore on launch and opens refresh-only recovery on request', async () => {
    const ownerId = 'restore-fixture';
    await db.restoreJournal.bulkPut([
      {
        key: RESTORE_JOURNAL_KEY,
        ownerId,
        identity: {
          version: 1,
          size: 1,
          manifestSha256: '1'.repeat(64),
          descriptorsSha256: '2'.repeat(64),
        },
        manifest: PortableBundleV1Schema.parse({ schemaVersion: 1, scope: 'full', exportedAt: 0 }),
        embedded: [],
      },
      {
        schemaVersion: 1,
        key: RESTORE_JOURNAL_STATE_KEY,
        ownerId,
        fence: 'restore-fence',
        phase: 'published' as const,
      },
    ]);
    const published = { phase: 'published', verified: 1, total: 1, written: 1, reused: 0 };
    restoreEngine.status.mockResolvedValue({ ...published, phase: 'refresh-pending' });
    restoreEngine.refresh.mockResolvedValue(published);
    try {
      render(<App />, container);
      const button = (id: string) =>
        container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
      await vi.waitFor(() => expect(button('restore-recovery-open-btn')).not.toBeNull());
      expect(restoreEngine.status).toHaveBeenCalledOnce();
      expect(button('restore-refresh-btn')).toBeNull();
      button('restore-recovery-open-btn')?.click();
      await vi.waitFor(() => expect(button('restore-refresh-btn')).not.toBeNull());
      expect(button('restore-resume-btn')).toBeNull();
      expect(button('restore-source-input')).toBeNull();
      button('restore-refresh-btn')?.click();
      await vi.waitFor(() => expect(button('restore-recovery-open-btn')).toBeNull());
      expect(restoreEngine.refresh).toHaveBeenCalledOnce();
    } finally {
      await db.restoreJournal.bulkDelete([RESTORE_JOURNAL_KEY, RESTORE_JOURNAL_STATE_KEY]);
    }
  });

  it('announces completion after a direct restore replaces inline Onboarding', async () => {
    restoreEngine.status.mockResolvedValue(null);
    restoreEngine.startDirect.mockImplementation(async () => {
      songsSignal.value = [
        SongSchema.parse({ id: 'one', title: 'One', normalizedTitle: 'one', updatedAt: 0 }),
      ];
      return { phase: 'published', verified: 1, total: 1, written: 1, reused: 0 };
    });
    try {
      render(<App />, container);
      const input = () => container.querySelector('[data-testid="onboarding-restore-input"]');
      await vi.waitFor(() => expect(input()).not.toBeNull());
      Object.defineProperty(input(), 'files', {
        value: [new File([Uint8Array.of(0x50, 0x4b, 3, 4)], 'backup.gigbundle')],
      });
      input()?.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => {
        expect(input()).toBeNull();
        expect(
          container.querySelector('[data-testid="onboarding-restore-done"]')?.textContent,
        ).toContain('Backup restored.');
        expect(
          container.querySelector('[data-testid="onboarding-restore-done"]')?.textContent,
        ).toContain('1 PDFs written, 0 PDFs reused.');
      });
    } finally {
      songsSignal.value = [];
    }
  });

  it('does not reopen a healthy completed restore on reload', async () => {
    const ownerId = 'healthy-restore';
    await db.restoreJournal.bulkPut([
      {
        key: RESTORE_JOURNAL_KEY,
        ownerId,
        identity: {
          version: 1,
          size: 1,
          manifestSha256: '1'.repeat(64),
          descriptorsSha256: '2'.repeat(64),
        },
        manifest: PortableBundleV1Schema.parse({ schemaVersion: 1, scope: 'full', exportedAt: 0 }),
        embedded: [],
      },
      {
        schemaVersion: 1,
        key: RESTORE_JOURNAL_STATE_KEY,
        ownerId,
        fence: 'healthy-fence',
        phase: 'published' as const,
      },
    ]);
    restoreEngine.status.mockResolvedValue(null);
    try {
      render(<App />, container);
      await vi.waitFor(() => expect(restoreEngine.status).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(container.querySelector('[data-testid="restore-recovery-open-btn"]')).toBeNull();
    } finally {
      await db.restoreJournal.bulkDelete([RESTORE_JOURNAL_KEY, RESTORE_JOURNAL_STATE_KEY]);
    }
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
