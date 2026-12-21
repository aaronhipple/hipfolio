import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import * as bundleService from '../services/bundleService';
import * as appState from '../state/appState';
import {
  dismissOnboarding,
  isOnboardingDismissed,
  ONBOARDING_DISMISSED_KEY,
  OnboardingGuide,
} from './OnboardingGuide';

describe('OnboardingGuide', () => {
  let container: HTMLDivElement;
  let originalStorage: StorageManager | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    window.localStorage.removeItem(ONBOARDING_DISMISSED_KEY);
    appState.settingsSignal.value = { ...DEFAULT_APP_SETTINGS };
    originalStorage = navigator.storage;
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    window.localStorage.removeItem(ONBOARDING_DISMISSED_KEY);
    if (originalStorage !== undefined) {
      Object.defineProperty(navigator, 'storage', {
        value: originalStorage,
        configurable: true,
      });
    }
    vi.restoreAllMocks();
  });

  it('persists dismissal in localStorage when Skip/Close is clicked', () => {
    expect(isOnboardingDismissed()).toBe(false);
    const onDismiss = vi.fn();

    render(<OnboardingGuide variant="inline" onDismiss={onDismiss} />, container);

    const dismissBtn = container.querySelector(
      '[data-testid="onboarding-dismiss-btn"]',
    ) as HTMLButtonElement | null;
    expect(dismissBtn).not.toBeNull();
    dismissBtn?.click();

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(isOnboardingDismissed()).toBe(true);
    expect(window.localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe('true');
  });

  it('supports dismissOnboarding helper directly', () => {
    expect(isOnboardingDismissed()).toBe(false);
    dismissOnboarding();
    expect(isOnboardingDismissed()).toBe(true);
  });

  it('switches theme between System, Stage Dark, and Daylight', async () => {
    const updateSpy = vi.spyOn(appState, 'updateSettings').mockImplementation(async (patch) => {
      appState.settingsSignal.value = { ...appState.settingsSignal.value, ...patch };
    });

    render(<OnboardingGuide variant="inline" />, container);

    const systemBtn = container.querySelector(
      '[data-testid="onboarding-theme-system"]',
    ) as HTMLButtonElement;
    const lightBtn = container.querySelector(
      '[data-testid="onboarding-theme-light"]',
    ) as HTMLButtonElement;
    const darkBtn = container.querySelector(
      '[data-testid="onboarding-theme-dark"]',
    ) as HTMLButtonElement;

    systemBtn.click();
    expect(updateSpy).toHaveBeenCalledWith({ theme: 'system' });

    lightBtn.click();
    expect(updateSpy).toHaveBeenCalledWith({ theme: 'light' });

    darkBtn.click();
    expect(updateSpy).toHaveBeenCalledWith({ theme: 'dark' });
  });

  it('checks storage persistence and enables it when Enable is clicked', async () => {
    const persistedMock = vi.fn().mockResolvedValue(false);
    const persistMock = vi.fn().mockResolvedValue(true);
    const estimateMock = vi.fn().mockResolvedValue({
      usage: 12 * 1024 * 1024,
      quota: 48 * 1024 * 1024 * 1024,
    });

    Object.defineProperty(navigator, 'storage', {
      value: {
        persisted: persistedMock,
        persist: persistMock,
        estimate: estimateMock,
      },
      configurable: true,
    });

    render(<OnboardingGuide variant="inline" />, container);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="onboarding-persist-btn"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="onboarding-storage-usage"]')?.textContent).toBe(
        '12 MB used of 48 GB',
      );
    });

    const enableBtn = container.querySelector(
      '[data-testid="onboarding-persist-btn"]',
    ) as HTMLButtonElement;
    enableBtn.click();

    await vi.waitFor(() => {
      expect(persistMock).toHaveBeenCalledTimes(1);
      expect(
        container.querySelector('[data-testid="onboarding-storage-protected"]'),
      ).not.toBeNull();
    });
  });

  it('triggers onOpenBookManager and onOpenImport callbacks and omits accept on restore input', async () => {
    const onOpenBookManager = vi.fn();
    const onOpenImport = vi.fn();
    const importSpy = vi.spyOn(bundleService, 'importBundle').mockResolvedValue({
      importedBlobs: 2,
      skippedBlobs: 0,
      mergedEntities: 10,
      missingPdfCount: 0,
      bundleKind: 'full-backup',
      bundleLabel: 'Full Library',
    });

    render(
      <OnboardingGuide
        variant="inline"
        onOpenBookManager={onOpenBookManager}
        onOpenImport={onOpenImport}
      />,
      container,
    );

    const restoreInput = container.querySelector(
      '[data-testid="onboarding-restore-input"]',
    ) as HTMLInputElement;
    expect(restoreInput).not.toBeNull();
    expect(restoreInput.hasAttribute('accept')).toBe(false);

    const booksBtn = container.querySelector(
      '[data-testid="onboarding-books-btn"]',
    ) as HTMLButtonElement;
    booksBtn.click();
    expect(onOpenBookManager).toHaveBeenCalledTimes(1);

    const importBtn = container.querySelector(
      '[data-testid="onboarding-import-btn"]',
    ) as HTMLButtonElement;
    importBtn.click();
    expect(onOpenImport).toHaveBeenCalledTimes(1);

    // Metadata-only selections continue to use the existing JSON restore path.
    const file = new File(['{}'], 'backup.json', { type: 'application/json' });
    Object.defineProperty(restoreInput, 'files', {
      value: [file],
      configurable: true,
    });
    restoreInput.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(importSpy).toHaveBeenCalledTimes(1);
      const doneEl = container.querySelector('[data-testid="onboarding-restore-done"]');
      expect(doneEl?.textContent).toContain('Restored 10 records, 2 PDFs');
    });
  });
});
