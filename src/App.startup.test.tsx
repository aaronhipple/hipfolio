import { render } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeView, hydrationFailedSignal, isHydratedSignal } from './state/appState';
import { db } from './storage/db';

vi.mock('./hooks/usePwaUpdate', () => ({
  usePwaUpdate: () => ({
    needRefresh: false,
    applyingUpdate: false,
    applyUpdate: () => {},
    dismissUpdate: () => {},
  }),
  initPwaUpdateListener: () => {},
}));

describe('App startup shell', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('./views/LibraryView');
  });

  it('surfaces a delayed rejected Library chunk while hydration is still pending', async () => {
    activeView.value = 'library';
    isHydratedSignal.value = false;
    hydrationFailedSignal.value = false;

    const transactionSpy = vi
      .spyOn(db, 'transaction')
      .mockImplementation(() => new Promise(() => {}) as never);
    let rejectLibraryImport!: (error: Error) => void;
    let markImportStarted!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      markImportStarted = resolve;
    });
    const delayedLibraryImport = new Promise<never>((_resolve, reject) => {
      rejectLibraryImport = reject;
    });
    vi.doMock('./views/LibraryView', () => {
      markImportStarted();
      return delayedLibraryImport;
    });

    const { App } = await import('./App');
    const container = document.createElement('div');
    document.body.appendChild(container);
    try {
      render(<App />, container);

      expect(container.querySelector('[data-testid="startup-shell"]')).not.toBeNull();
      expect(container.textContent).not.toContain('This part of the app could not be loaded.');
      expect(isHydratedSignal.value).toBe(false);

      await importStarted;
      rejectLibraryImport(new Error('Library chunk failed'));

      await vi.waitFor(() => {
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
          'This part of the app could not be loaded.',
        );
      });
      expect(container.querySelector('[data-testid="startup-shell"]')).toBeNull();
      expect(isHydratedSignal.value).toBe(false);
      expect(hydrationFailedSignal.value).toBe(false);
      const settingsButton = Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Open Settings'),
      );
      expect(settingsButton).not.toBeNull();
    } finally {
      render(null, container);
      container.remove();
      transactionSpy.mockRestore();
    }
  });
});
