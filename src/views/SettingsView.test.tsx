import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PwaUpdateCheckResult } from '../hooks/usePwaUpdate';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import type { Book, PdfFile } from '../model/types';
import type { IntegrityRepairReport } from '../services/integrityService';
import {
  booksSignal,
  chartsSignal,
  pdfFilesSignal,
  projectsSignal,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { SettingsView } from './SettingsView';

const appStateMocks = vi.hoisted(() => ({
  openLibrary: vi.fn(),
  hydrateAppState: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock('../state/appState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/appState')>();
  appStateMocks.updateSettings.mockImplementation(actual.updateSettings);
  return {
    ...actual,
    openLibrary: appStateMocks.openLibrary,
    hydrateAppState: appStateMocks.hydrateAppState,
    updateSettings: appStateMocks.updateSettings,
  };
});

interface MockPwaState {
  needRefresh: boolean;
  applyingUpdate: boolean;
  offlineReady: boolean;
  cachingOffline: boolean;
  checkingUpdate: boolean;
  lastCheckStatus: PwaUpdateCheckResult | null;
  applyUpdate: ReturnType<typeof vi.fn>;
  dismissUpdate: ReturnType<typeof vi.fn>;
  checkForUpdates: ReturnType<typeof vi.fn>;
}

let mockPwaState: MockPwaState;

vi.mock('../hooks/usePwaUpdate', () => ({
  usePwaUpdate: () => mockPwaState,
}));

const integrityMocks = vi.hoisted(() => ({
  repairDatabaseIntegrity: vi.fn(),
}));

vi.mock('../services/integrityService', () => ({
  repairDatabaseIntegrity: integrityMocks.repairDatabaseIntegrity,
}));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRepairReport(overrides: Partial<IntegrityRepairReport> = {}): IntegrityRepairReport {
  return {
    prunedPreferredBooks: 0,
    prunedProjectRefs: 0,
    repairedSetlistItems: 0,
    clearedDanglingRefs: 0,
    deletedOrphanAnnotations: 0,
    deletedOrphanSongs: 0,
    ...overrides,
  };
}

function resetSignals() {
  projectsSignal.value = [];
  booksSignal.value = [];
  pdfFilesSignal.value = [];
  songsSignal.value = [];
  chartsSignal.value = [];
  setlistsSignal.value = [];
  settingsSignal.value = structuredClone(DEFAULT_APP_SETTINGS);
}

function restoreDescriptor(
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor);
  } else {
    delete (target as Record<string, unknown>)[key];
  }
}

function setNavigatorStorage(value: Record<string, unknown> | undefined) {
  if (value === undefined) {
    delete (navigator as unknown as Record<string, unknown>).storage;
  } else {
    Object.defineProperty(navigator, 'storage', { value, configurable: true });
  }
}

function setServiceWorkerSupported(supported: boolean) {
  if (supported) {
    Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true });
  } else {
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  }
}

function findButton(root: ParentNode, name: string): HTMLButtonElement | null {
  const buttons = Array.from(root.querySelectorAll('button'));
  return (
    buttons.find((button) => button.getAttribute('aria-label') === name) ??
    buttons.find((button) => button.textContent?.trim() === name) ??
    null
  );
}

function getButton(root: ParentNode, name: string): HTMLButtonElement {
  const button = findButton(root, name);
  if (!button) {
    throw new Error(`Button not found: ${name}`);
  }
  return button;
}

function findByAriaLabel(root: ParentNode, label: string): HTMLElement | null {
  const matches = Array.from(root.querySelectorAll<HTMLElement>('[aria-label]'));
  return matches.find((el) => el.getAttribute('aria-label') === label) ?? null;
}

function getByAriaLabel(root: ParentNode, label: string): HTMLElement {
  const el = findByAriaLabel(root, label);
  if (!el) {
    throw new Error(`Element not found with aria-label: ${label}`);
  }
  return el;
}

const trackedSpies: Array<{ mockRestore(): void }> = [];

function trackSpy<T extends { mockRestore(): void }>(spy: T): T {
  trackedSpies.push(spy);
  return spy;
}

type ListenerCall = [
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
];

function listenerCalls(spy: { mock: { calls: readonly unknown[][] } }): ListenerCall[] {
  return spy.mock.calls as unknown as ListenerCall[];
}

describe('SettingsView characterization', () => {
  let container: HTMLDivElement;
  let originalStorageDescriptor: PropertyDescriptor | undefined;
  let originalServiceWorkerDescriptor: PropertyDescriptor | undefined;

  async function renderSettings(props: { onBack?: () => void } = {}) {
    await act(() => {
      render(<SettingsView {...props} />, container);
    });
  }

  async function unmountSettings() {
    await act(() => {
      render(null, container);
    });
  }

  async function clickElement(el: HTMLElement) {
    await act(() => {
      el.click();
    });
  }

  async function pressKey(key: string): Promise<KeyboardEvent> {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
    });
    await act(() => {
      window.dispatchEvent(event);
    });
    return event;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
    originalServiceWorkerDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    setNavigatorStorage(undefined);
    setServiceWorkerSupported(false);
    resetSignals();

    appStateMocks.openLibrary.mockClear();
    appStateMocks.updateSettings.mockClear();
    appStateMocks.hydrateAppState.mockReset();
    appStateMocks.hydrateAppState.mockResolvedValue(undefined);
    integrityMocks.repairDatabaseIntegrity.mockReset();

    mockPwaState = {
      needRefresh: false,
      applyingUpdate: false,
      offlineReady: false,
      cachingOffline: false,
      checkingUpdate: false,
      lastCheckStatus: null,
      applyUpdate: vi.fn(),
      dismissUpdate: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue('up-to-date'),
    };
  });

  afterEach(async () => {
    await act(() => {
      render(null, container);
    });
    container.remove();
    for (const spy of trackedSpies.splice(0)) {
      spy.mockRestore();
    }
    restoreDescriptor(navigator, 'storage', originalStorageDescriptor);
    restoreDescriptor(navigator, 'serviceWorker', originalServiceWorkerDescriptor);
    resetSignals();
    vi.useRealTimers();
  });

  describe('Reader & library preferences', () => {
    it('updates reading mode and reflects aria-pressed for all modes', async () => {
      settingsSignal.value = {
        ...settingsSignal.value,
        theme: 'light',
        activeInstrument: 'Bb',
        readerMode: 'horizontal',
      };

      await renderSettings();

      const group = getByAriaLabel(container, 'Reading Mode');
      const horizontal = getButton(group, 'Horizontal Scroll');
      const vertical = getButton(group, 'Vertical Scroll');
      const paged = getButton(group, 'Paged');

      expect(horizontal.getAttribute('aria-pressed')).toBe('true');
      expect(vertical.getAttribute('aria-pressed')).toBe('false');
      expect(paged.getAttribute('aria-pressed')).toBe('false');

      await clickElement(paged);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ readerMode: 'paged' });
      await vi.waitFor(() => expect(settingsSignal.value.readerMode).toBe('paged'));
      await vi.waitFor(() => expect(paged.getAttribute('aria-pressed')).toBe('true'));
      expect(horizontal.getAttribute('aria-pressed')).toBe('false');
      expect(settingsSignal.value.theme).toBe('light');
      expect(settingsSignal.value.activeInstrument).toBe('Bb');

      await clickElement(vertical);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ readerMode: 'vertical' });
      await vi.waitFor(() => expect(settingsSignal.value.readerMode).toBe('vertical'));
      await vi.waitFor(() => expect(vertical.getAttribute('aria-pressed')).toBe('true'));

      await clickElement(horizontal);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ readerMode: 'horizontal' });
      await vi.waitFor(() => expect(settingsSignal.value.readerMode).toBe('horizontal'));
      await vi.waitFor(() => expect(horizontal.getAttribute('aria-pressed')).toBe('true'));
    });

    it('toggles auto-crop and preserves unrelated settings', async () => {
      await renderSettings();

      const toggle = getButton(container, 'White-Margin Auto-Crop');
      expect(toggle.getAttribute('aria-pressed')).toBe('false');

      await clickElement(toggle);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ autoCropMargins: true });
      await vi.waitFor(() => expect(settingsSignal.value.autoCropMargins).toBe(true));
      await vi.waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));
      expect(settingsSignal.value.readerMode).toBe('horizontal');

      await clickElement(toggle);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ autoCropMargins: false });
      await vi.waitFor(() => expect(settingsSignal.value.autoCropMargins).toBe(false));
      await vi.waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'));
    });

    it('keeps ribbon landscapeTurnStep and paged landscapeSpreadStep independent', async () => {
      settingsSignal.value = {
        ...settingsSignal.value,
        landscapeTurnStep: 1,
        landscapeSpreadStep: 2,
      };

      await renderSettings();

      const ribbonGroup = getByAriaLabel(container, 'Landscape Turn Step (Horizontal Ribbon)');
      const ribbonOne = getButton(ribbonGroup, '1 page (Continuous)');
      const ribbonTwo = getButton(ribbonGroup, '2 pages (Full Spread)');
      const pagedGroup = getByAriaLabel(container, 'Landscape 2-page spread step (Paged mode)');
      const pagedOne = getButton(pagedGroup, '1 page');
      const pagedTwo = getButton(pagedGroup, '2 pages');

      expect(ribbonOne.getAttribute('aria-pressed')).toBe('true');
      expect(ribbonTwo.getAttribute('aria-pressed')).toBe('false');
      expect(pagedOne.getAttribute('aria-pressed')).toBe('false');
      expect(pagedTwo.getAttribute('aria-pressed')).toBe('true');

      await clickElement(ribbonTwo);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ landscapeTurnStep: 2 });
      await vi.waitFor(() => expect(settingsSignal.value.landscapeTurnStep).toBe(2));
      expect(settingsSignal.value.landscapeSpreadStep).toBe(2);
      await vi.waitFor(() => expect(ribbonTwo.getAttribute('aria-pressed')).toBe('true'));

      await clickElement(pagedOne);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ landscapeSpreadStep: 1 });
      await vi.waitFor(() => expect(settingsSignal.value.landscapeSpreadStep).toBe(1));
      expect(settingsSignal.value.landscapeTurnStep).toBe(2);
      await vi.waitFor(() => expect(pagedOne.getAttribute('aria-pressed')).toBe('true'));

      await clickElement(ribbonOne);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ landscapeTurnStep: 1 });
      await vi.waitFor(() => expect(settingsSignal.value.landscapeTurnStep).toBe(1));
      expect(settingsSignal.value.landscapeSpreadStep).toBe(1);
      await vi.waitFor(() => expect(ribbonOne.getAttribute('aria-pressed')).toBe('true'));
      expect(pagedOne.getAttribute('aria-pressed')).toBe('true');
    });

    it('updates multi-edition song tap action', async () => {
      await renderSettings();

      const group = getByAriaLabel(container, 'Multi-Edition Song Tap');
      const expand = getButton(group, 'Expand Editions');
      const preferred = getButton(group, 'Open Preferred');

      expect(expand.getAttribute('aria-pressed')).toBe('true');
      expect(preferred.getAttribute('aria-pressed')).toBe('false');

      await clickElement(preferred);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({
        multiEditionClickAction: 'open-preferred',
      });
      await vi.waitFor(() =>
        expect(settingsSignal.value.multiEditionClickAction).toBe('open-preferred'),
      );
      await vi.waitFor(() => expect(preferred.getAttribute('aria-pressed')).toBe('true'));
      expect(expand.getAttribute('aria-pressed')).toBe('false');

      await clickElement(expand);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({
        multiEditionClickAction: 'expand',
      });
      await vi.waitFor(() => expect(settingsSignal.value.multiEditionClickAction).toBe('expand'));
      await vi.waitFor(() => expect(expand.getAttribute('aria-pressed')).toBe('true'));
    });

    it('orders preferred books, shows canonical scan hints, moves rows, and resets order', async () => {
      const books: Book[] = [
        { id: 'book:z', title: 'Zebra Fakebook', projectIds: [], updatedAt: 1 },
        { id: 'book:a', title: 'Alpha Fakebook', projectIds: [], updatedAt: 1 },
        { id: 'book:m', title: 'Middle Fakebook', projectIds: [], updatedAt: 1 },
      ];
      const basePdf: Omit<PdfFile, 'id' | 'writtenFor'> = {
        filename: 'scan.pdf',
        aliases: [],
        pageCount: 10,
        byteSize: 1000,
        kind: 'fakebook',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      };
      const pdfFiles: PdfFile[] = [
        { ...basePdf, id: 'pdf-1', bookId: 'book:z', writtenFor: 'Bass' },
        { ...basePdf, id: 'pdf-2', bookId: 'book:z', writtenFor: 'C' },
        { ...basePdf, id: 'pdf-3', bookId: 'book:z', writtenFor: 'Bb' },
        { ...basePdf, id: 'pdf-4', bookId: 'book:z', writtenFor: 'Bb' },
        { ...basePdf, id: 'pdf-5', bookId: 'book:m', writtenFor: 'Eb' },
        { ...basePdf, id: 'pdf-6', filename: 'standalone.pdf', writtenFor: 'C' },
      ];

      booksSignal.value = books;
      pdfFilesSignal.value = pdfFiles;
      settingsSignal.value = {
        ...settingsSignal.value,
        preferredBookIds: ['book:z', 'book:missing', 'book:a', 'book:z'],
      };

      await renderSettings();

      const list = getByAriaLabel(container, 'Preferred Book Order');
      const rowIds = () =>
        Array.from(list.querySelectorAll<HTMLElement>('[role="listitem"]')).map(
          (row) => row.dataset.bookId,
        );
      const rowTexts = () =>
        Array.from(list.querySelectorAll<HTMLElement>('[role="listitem"]')).map(
          (row) => row.textContent ?? '',
        );

      expect(rowIds()).toEqual(['book:z', 'book:a', 'book:m']);
      const initialTexts = rowTexts();
      expect(initialTexts[0]).toContain('Zebra Fakebook');
      expect(initialTexts[0]).toContain('C · Bb · Bass');
      expect(initialTexts[1]).toContain('Alpha Fakebook');
      expect(initialTexts[1]).toContain('Unlinked');
      expect(initialTexts[2]).toContain('Middle Fakebook');
      expect(initialTexts[2]).toContain('Eb');

      expect(getButton(container, 'Move Zebra Fakebook up').disabled).toBe(true);
      expect(getButton(container, 'Move Zebra Fakebook down').disabled).toBe(false);
      expect(getButton(container, 'Move Middle Fakebook up').disabled).toBe(false);
      expect(getButton(container, 'Move Middle Fakebook down').disabled).toBe(true);

      await clickElement(getButton(container, 'Move Zebra Fakebook down'));
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({
        preferredBookIds: ['book:a', 'book:z', 'book:m'],
      });
      await vi.waitFor(() => expect(rowIds()).toEqual(['book:a', 'book:z', 'book:m']));

      const resetButton = getButton(container, 'Reset Order');
      await clickElement(resetButton);
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ preferredBookIds: [] });
      await vi.waitFor(() => expect(settingsSignal.value.preferredBookIds).toEqual([]));
      await vi.waitFor(() => expect(rowIds()).toEqual(['book:a', 'book:m', 'book:z']));
      expect(findButton(container, 'Reset Order')).toBeNull();
    });

    it('calls onBack when provided and falls back to openLibrary otherwise', async () => {
      const onBack = vi.fn();
      await renderSettings({ onBack });

      await clickElement(getButton(container, 'Back to Library'));
      expect(onBack).toHaveBeenCalledTimes(1);
      expect(appStateMocks.openLibrary).not.toHaveBeenCalled();

      await unmountSettings();
      appStateMocks.openLibrary.mockClear();

      await renderSettings();
      await clickElement(getButton(container, 'Back to Library'));
      expect(appStateMocks.openLibrary).toHaveBeenCalledTimes(1);
    });
  });

  describe('Pedal learning', () => {
    it('arms next/prev directions, shows listening banner, lets Tab pass through, and cancels on Escape', async () => {
      await renderSettings();

      const nextChips = container.querySelector('[data-testid="pedal-next-chips"]');
      const prevChips = container.querySelector('[data-testid="pedal-prev-chips"]');
      expect(nextChips?.textContent).toContain('→ Right');
      expect(nextChips?.textContent).toContain('↓ Down');
      expect(nextChips?.textContent).toContain('Page Down');
      expect(nextChips?.textContent).toContain('Space ␣');
      expect(prevChips?.textContent).toContain('← Left');
      expect(prevChips?.textContent).toContain('↑ Up');
      expect(prevChips?.textContent).toContain('Page Up');

      await clickElement(getButton(container, 'Learn Next Pedal'));
      const banner = container.querySelector('[data-testid="learn-banner"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('Next Page');
      expect(getButton(container, 'Listening...').getAttribute('aria-pressed')).toBe('true');
      expect(getButton(container, 'Learn Prev Pedal').getAttribute('aria-pressed')).toBe('false');

      const tabEvent = await pressKey('Tab');
      expect(tabEvent.defaultPrevented).toBe(false);
      expect(container.querySelector('[data-testid="learn-banner"]')).not.toBeNull();
      expect(appStateMocks.updateSettings).not.toHaveBeenCalled();

      const escapeEvent = await pressKey('Escape');
      expect(escapeEvent.defaultPrevented).toBe(true);
      await vi.waitFor(() =>
        expect(container.querySelector('[data-testid="learn-banner"]')).toBeNull(),
      );
      expect(getButton(container, 'Learn Next Pedal').getAttribute('aria-pressed')).toBe('false');
      expect(appStateMocks.updateSettings).not.toHaveBeenCalled();

      await clickElement(getButton(container, 'Learn Prev Pedal'));
      const prevBanner = container.querySelector('[data-testid="learn-banner"]');
      expect(prevBanner?.textContent).toContain('Previous Page');
      expect(getButton(container, 'Listening...').getAttribute('aria-pressed')).toBe('true');

      await pressKey('Escape');
      await vi.waitFor(() =>
        expect(container.querySelector('[data-testid="learn-banner"]')).toBeNull(),
      );
      expect(appStateMocks.updateSettings).not.toHaveBeenCalled();
    });

    it('ignores duplicate keys without writing and captures a new key only to the armed direction', async () => {
      await renderSettings();
      const before = settingsSignal.value;

      await clickElement(getButton(container, 'Learn Next Pedal'));
      const duplicateEvent = await pressKey('ArrowRight');
      expect(duplicateEvent.defaultPrevented).toBe(true);
      expect(appStateMocks.updateSettings).not.toHaveBeenCalled();
      expect(settingsSignal.value).toBe(before);
      await vi.waitFor(() =>
        expect(container.querySelector('[data-testid="learn-banner"]')).toBeNull(),
      );

      await clickElement(getButton(container, 'Learn Next Pedal'));
      await pressKey('x');
      expect(appStateMocks.updateSettings).toHaveBeenCalledTimes(1);
      expect(appStateMocks.updateSettings.mock.calls[0][0]).toEqual({
        pedalNextKeys: [...DEFAULT_APP_SETTINGS.pedalNextKeys, 'x'],
      });
      await vi.waitFor(() =>
        expect(settingsSignal.value.pedalNextKeys).toEqual([
          ...DEFAULT_APP_SETTINGS.pedalNextKeys,
          'x',
        ]),
      );
      expect(settingsSignal.value.pedalPrevKeys).toEqual(DEFAULT_APP_SETTINGS.pedalPrevKeys);

      await clickElement(getButton(container, 'Learn Prev Pedal'));
      await pressKey('y');
      expect(appStateMocks.updateSettings).toHaveBeenCalledTimes(2);
      expect(appStateMocks.updateSettings.mock.calls[1][0]).toEqual({
        pedalPrevKeys: [...DEFAULT_APP_SETTINGS.pedalPrevKeys, 'y'],
      });
      await vi.waitFor(() =>
        expect(settingsSignal.value.pedalPrevKeys).toEqual([
          ...DEFAULT_APP_SETTINGS.pedalPrevKeys,
          'y',
        ]),
      );
      expect(settingsSignal.value.pedalNextKeys).toEqual([
        ...DEFAULT_APP_SETTINGS.pedalNextKeys,
        'x',
      ]);
    });

    it('captures Space as a literal space for an unarmed direction and displays it as Space ␣', async () => {
      await renderSettings();

      await clickElement(getButton(container, 'Learn Prev Pedal'));
      await pressKey(' ');

      expect(appStateMocks.updateSettings).toHaveBeenCalledTimes(1);
      expect(appStateMocks.updateSettings.mock.calls[0][0]).toEqual({
        pedalPrevKeys: [...DEFAULT_APP_SETTINGS.pedalPrevKeys, ' '],
      });
      await vi.waitFor(() =>
        expect(settingsSignal.value.pedalPrevKeys).toEqual([
          ...DEFAULT_APP_SETTINGS.pedalPrevKeys,
          ' ',
        ]),
      );
      const prevChips = container.querySelector('[data-testid="pedal-prev-chips"]');
      await vi.waitFor(() => expect(prevChips?.textContent).toContain('Space ␣'));
    });

    it('removes a key, shows the empty state, and resets defaults while clearing learning', async () => {
      settingsSignal.value = {
        ...settingsSignal.value,
        pedalNextKeys: ['x'],
        pedalPrevKeys: ['y'],
      };

      await renderSettings();

      await clickElement(getButton(container, 'Remove x from Next Page'));
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({ pedalNextKeys: [] });
      await vi.waitFor(() => expect(settingsSignal.value.pedalNextKeys).toEqual([]));
      const nextChips = container.querySelector('[data-testid="pedal-next-chips"]');
      await vi.waitFor(() => expect(nextChips?.textContent).toContain('No keys mapped'));

      await clickElement(getButton(container, 'Learn Next Pedal'));
      expect(container.querySelector('[data-testid="learn-banner"]')).not.toBeNull();

      await clickElement(getButton(container, 'Reset Defaults'));
      expect(appStateMocks.updateSettings).toHaveBeenLastCalledWith({
        pedalNextKeys: DEFAULT_APP_SETTINGS.pedalNextKeys,
        pedalPrevKeys: DEFAULT_APP_SETTINGS.pedalPrevKeys,
      });
      await vi.waitFor(() =>
        expect(settingsSignal.value.pedalNextKeys).toEqual(DEFAULT_APP_SETTINGS.pedalNextKeys),
      );
      expect(settingsSignal.value.pedalPrevKeys).toEqual(DEFAULT_APP_SETTINGS.pedalPrevKeys);
      await vi.waitFor(() =>
        expect(container.querySelector('[data-testid="learn-banner"]')).toBeNull(),
      );
      expect(nextChips?.textContent).toContain('Space ␣');
    });

    it('removes the capture-phase keydown listener on unmount', async () => {
      const addSpy = trackSpy(vi.spyOn(window, 'addEventListener'));
      const removeSpy = trackSpy(vi.spyOn(window, 'removeEventListener'));

      await renderSettings();
      await clickElement(getButton(container, 'Learn Next Pedal'));

      const keydownAdd = listenerCalls(addSpy).find(
        (call) => call[0] === 'keydown' && call[2] === true,
      );
      expect(keydownAdd).toBeDefined();
      const handler = keydownAdd?.[1];

      await unmountSettings();

      const keydownRemove = listenerCalls(removeSpy).find(
        (call) => call[0] === 'keydown' && call[1] === handler && call[2] === true,
      );
      expect(keydownRemove).toBeDefined();

      await pressKey('x');
      expect(appStateMocks.updateSettings).not.toHaveBeenCalled();
    });
  });

  describe('PWA lifecycle', () => {
    it('shows needRefresh card and update-found feedback even when lastCheckStatus says up-to-date', async () => {
      mockPwaState = {
        ...mockPwaState,
        needRefresh: true,
        lastCheckStatus: 'up-to-date',
      };

      await renderSettings();

      const card = findByAriaLabel(container, 'Update notification');
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('Update available — Reload now');
      expect(card?.textContent).toContain('Reload Now');
      expect(card?.textContent).toContain('Dismiss');

      const feedback = container.querySelector('[data-testid="check-updates-feedback"]');
      expect(feedback?.textContent).toBe('Update available — tap Reload Now to apply');
      expect(feedback?.textContent).not.toBe('Up to date');
      expect(container.querySelector('[data-testid="check-updates-btn"]')).toBeNull();
      expect(container.querySelector('[data-testid="check-updates-reload-btn"]')).not.toBeNull();
    });

    it.each<[PwaUpdateCheckResult, string]>([
      ['up-to-date', 'Up to date'],
      ['downloading', 'Update found — downloading in background…'],
      ['update-found', 'Update available — tap Reload Now to apply'],
      ['unsupported', 'Updates unavailable in this browser'],
      ['error', 'Could not check for updates (offline?)'],
    ])('renders check status feedback for %s', async (status, expectedText) => {
      mockPwaState = {
        ...mockPwaState,
        lastCheckStatus: status,
      };

      await renderSettings();

      const feedback = container.querySelector('[data-testid="check-updates-feedback"]');
      expect(feedback?.textContent).toBe(expectedText);
    });

    it('omits check status feedback when no status is available', async () => {
      mockPwaState = {
        ...mockPwaState,
        lastCheckStatus: null,
      };

      await renderSettings();

      expect(container.querySelector('[data-testid="check-updates-feedback"]')).toBeNull();
    });

    it('invokes checkForUpdates from Check for Updates', async () => {
      await renderSettings();

      const button = getButton(container, 'Check for Updates');
      expect(button.disabled).toBe(false);

      await clickElement(button);
      expect(mockPwaState.checkForUpdates).toHaveBeenCalledTimes(1);
    });

    it('disables Check for Updates and shows Checking… while a check is running', async () => {
      mockPwaState = {
        ...mockPwaState,
        checkingUpdate: true,
      };

      await renderSettings();

      const button = getButton(container, 'Checking…');
      expect(button.disabled).toBe(true);
      expect(findButton(container, 'Check for Updates')).toBeNull();
    });

    it('wires reload and dismiss actions in the update card and reload in the check row', async () => {
      mockPwaState = {
        ...mockPwaState,
        needRefresh: true,
      };

      await renderSettings();

      const card = getByAriaLabel(container, 'Update notification');
      const cardReload = getButton(card, 'Reload Now');
      const cardDismiss = getButton(card, 'Dismiss');
      expect(cardReload.disabled).toBe(false);
      expect(cardDismiss.disabled).toBe(false);

      await clickElement(cardReload);
      expect(mockPwaState.applyUpdate).toHaveBeenCalledTimes(1);

      await clickElement(cardDismiss);
      expect(mockPwaState.dismissUpdate).toHaveBeenCalledTimes(1);

      const rowReload = container.querySelector(
        '[data-testid="check-updates-reload-btn"]',
      ) as HTMLButtonElement | null;
      expect(rowReload).not.toBeNull();
      if (rowReload) {
        await clickElement(rowReload);
      }
      expect(mockPwaState.applyUpdate).toHaveBeenCalledTimes(2);
    });

    it('disables reload and dismiss actions while applying an update', async () => {
      mockPwaState = {
        ...mockPwaState,
        needRefresh: true,
        applyingUpdate: true,
      };

      await renderSettings();

      const card = getByAriaLabel(container, 'Update notification');
      const cardReload = getButton(card, 'Reloading…');
      const cardDismiss = getButton(card, 'Dismiss');
      expect(cardReload.disabled).toBe(true);
      expect(cardDismiss.disabled).toBe(true);
      expect(findButton(card, 'Reload Now')).toBeNull();

      const rowReload = container.querySelector(
        '[data-testid="check-updates-reload-btn"]',
      ) as HTMLButtonElement | null;
      expect(rowReload?.disabled).toBe(true);
      expect(rowReload?.textContent?.trim()).toBe('Reloading…');
    });

    it('shows Offline Ready only when serviceWorker is supported', async () => {
      setServiceWorkerSupported(true);
      mockPwaState = {
        ...mockPwaState,
        offlineReady: true,
      };

      await renderSettings();

      expect(container.textContent).toContain('Offline Ready');
      expect(container.textContent).not.toContain('Caching…');
      expect(container.textContent).not.toContain('Service Worker Unavailable');
    });

    it('shows Caching… when serviceWorker is supported but not offline ready yet', async () => {
      setServiceWorkerSupported(true);
      mockPwaState = {
        ...mockPwaState,
        offlineReady: false,
      };

      await renderSettings();

      expect(container.textContent).toContain('Caching…');
      expect(container.textContent).not.toContain('Offline Ready');
    });

    it('does not show Offline Ready when serviceWorker is unsupported, even if offlineReady is true', async () => {
      setServiceWorkerSupported(false);
      mockPwaState = {
        ...mockPwaState,
        offlineReady: true,
      };

      await renderSettings();

      expect(container.textContent).toContain('Service Worker Unavailable');
      expect(container.textContent).not.toContain('Offline Ready');
    });

    it('shows install button after beforeinstallprompt and calls prompt() when clicked', async () => {
      const prompt = vi.fn().mockResolvedValue(undefined);
      const userChoice = Promise.resolve({ outcome: 'accepted' as const, platform: 'web' });
      const installEvent = new Event('beforeinstallprompt', { cancelable: true });
      Object.defineProperty(installEvent, 'prompt', { value: prompt });
      Object.defineProperty(installEvent, 'userChoice', { value: userChoice });

      await renderSettings();

      expect(container.textContent).toContain('Not Installed');
      expect(findButton(container, 'Install App')).toBeNull();

      await act(() => {
        window.dispatchEvent(installEvent);
      });

      expect(installEvent.defaultPrevented).toBe(true);
      const installButton = getButton(container, 'Install App');
      expect(installButton).not.toBeNull();

      await clickElement(installButton);
      expect(prompt).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(container.textContent).toContain('Installed'));
      await vi.waitFor(() => expect(findButton(container, 'Install App')).toBeNull());
    });

    it('clears the install prompt and marks installed on appinstalled', async () => {
      const prompt = vi.fn().mockResolvedValue(undefined);
      const installEvent = new Event('beforeinstallprompt', { cancelable: true });
      Object.defineProperty(installEvent, 'prompt', { value: prompt });
      Object.defineProperty(installEvent, 'userChoice', {
        value: Promise.resolve({ outcome: 'dismissed' as const, platform: 'web' }),
      });

      await renderSettings();
      await act(() => {
        window.dispatchEvent(installEvent);
      });
      expect(findButton(container, 'Install App')).not.toBeNull();

      await act(() => {
        window.dispatchEvent(new Event('appinstalled'));
      });

      await vi.waitFor(() => expect(container.textContent).toContain('Installed'));
      expect(findButton(container, 'Install App')).toBeNull();
    });

    it('removes install prompt event listeners on unmount', async () => {
      const addSpy = trackSpy(vi.spyOn(window, 'addEventListener'));
      const removeSpy = trackSpy(vi.spyOn(window, 'removeEventListener'));

      await renderSettings();

      const beforeInstallAdd = listenerCalls(addSpy).find(
        (call) => call[0] === 'beforeinstallprompt',
      );
      const appInstalledAdd = listenerCalls(addSpy).find((call) => call[0] === 'appinstalled');
      expect(beforeInstallAdd).toBeDefined();
      expect(appInstalledAdd).toBeDefined();

      await unmountSettings();

      expect(
        listenerCalls(removeSpy).some(
          (call) => call[0] === 'beforeinstallprompt' && call[1] === beforeInstallAdd?.[1],
        ),
      ).toBe(true);
      expect(
        listenerCalls(removeSpy).some(
          (call) => call[0] === 'appinstalled' && call[1] === appInstalledAdd?.[1],
        ),
      ).toBe(true);
    });
  });

  describe('Storage status', () => {
    it.each([
      [12 * 1024 * 1024, 48 * 1024 * 1024 * 1024, '12.0 MB used / 48.00 GB available'],
      [0, 2.5 * 1024 * 1024 * 1024, '0 MB used / 2.50 GB available'],
    ])(
      'renders persisted status and usage readout for %i bytes',
      async (usage, quota, expected) => {
        const persisted = vi.fn().mockResolvedValue(true);
        const estimate = vi.fn().mockResolvedValue({ usage, quota });
        setNavigatorStorage({ persisted, estimate });

        await renderSettings();

        await vi.waitFor(() => expect(container.textContent).toContain('Protected'));
        await vi.waitFor(() => expect(container.textContent).toContain(expected));
        expect(findButton(container, 'Enable')).toBeNull();
        expect(persisted).toHaveBeenCalledTimes(1);
        expect(estimate).toHaveBeenCalledTimes(1);
      },
    );

    it('shows Not Persisted and transitions through Enabling... to Protected when persist grants', async () => {
      const persisted = vi.fn().mockResolvedValue(false);
      const persistDeferred = deferred<boolean>();
      const persist = vi.fn().mockReturnValue(persistDeferred.promise);
      setNavigatorStorage({ persisted, persist });

      await renderSettings();

      await vi.waitFor(() => expect(container.textContent).toContain('Not Persisted'));
      const enableButton = getButton(container, 'Enable');

      await clickElement(enableButton);
      expect(persist).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        const busyButton = getButton(container, 'Enabling...');
        expect(busyButton.disabled).toBe(true);
      });

      persistDeferred.resolve(true);
      await vi.waitFor(() => expect(container.textContent).toContain('Protected'));
      expect(findButton(container, 'Enable')).toBeNull();
    });

    it('keeps Not Persisted and re-enables Enable when persist denies', async () => {
      const persisted = vi.fn().mockResolvedValue(false);
      const persistDeferred = deferred<boolean>();
      const persist = vi.fn().mockReturnValue(persistDeferred.promise);
      setNavigatorStorage({ persisted, persist });

      await renderSettings();

      await vi.waitFor(() => expect(container.textContent).toContain('Not Persisted'));
      await clickElement(getButton(container, 'Enable'));
      await vi.waitFor(() => expect(getButton(container, 'Enabling...').disabled).toBe(true));

      persistDeferred.resolve(false);
      await vi.waitFor(() => {
        const reenabled = getButton(container, 'Enable');
        expect(reenabled.disabled).toBe(false);
      });
      expect(container.textContent).toContain('Not Persisted');
      expect(container.textContent).not.toContain('Protected');
    });

    it('logs persist() rejection and re-enables Enable', async () => {
      const consoleError = trackSpy(vi.spyOn(console, 'error').mockImplementation(() => {}));
      const persisted = vi.fn().mockResolvedValue(false);
      const persist = vi.fn().mockRejectedValue(new Error('denied'));
      setNavigatorStorage({ persisted, persist });

      await renderSettings();

      await vi.waitFor(() => expect(container.textContent).toContain('Not Persisted'));
      await clickElement(getButton(container, 'Enable'));

      await vi.waitFor(() => expect(consoleError).toHaveBeenCalled());
      await vi.waitFor(() => expect(getButton(container, 'Enable').disabled).toBe(false));
      expect(container.textContent).toContain('Not Persisted');
    });

    it('handles absent navigator.storage without throwing', async () => {
      setNavigatorStorage(undefined);

      await renderSettings();

      expect(container.textContent).toContain('Checking Status...');
      expect(container.textContent).toContain('Storage estimate unavailable');
    });

    it('keeps persisted status and shows unavailable estimate when estimate() rejects', async () => {
      const persisted = vi.fn().mockResolvedValue(true);
      const estimate = vi.fn().mockRejectedValue(new Error('estimate failed'));
      setNavigatorStorage({ persisted, estimate });

      await renderSettings();

      await vi.waitFor(() => expect(container.textContent).toContain('Protected'));
      expect(container.textContent).toContain('Storage estimate unavailable');
    });
  });

  describe('Verify & Repair', () => {
    it('stays busy while repair is pending and reports plural fixes after hydrating', async () => {
      const repairDeferred = deferred<IntegrityRepairReport>();
      integrityMocks.repairDatabaseIntegrity.mockReturnValue(repairDeferred.promise);

      await renderSettings();

      const repairButton = getButton(container, 'Verify & Repair');
      await clickElement(repairButton);
      expect(integrityMocks.repairDatabaseIntegrity).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        const busyButton = getButton(container, 'Checking…');
        expect(busyButton.disabled).toBe(true);
      });
      expect(container.querySelector('[data-testid="repair-db-status"]')).toBeNull();

      repairDeferred.resolve(
        makeRepairReport({
          prunedPreferredBooks: 1,
          repairedSetlistItems: 1,
          clearedDanglingRefs: 1,
        }),
      );

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="repair-db-status"]')?.textContent).toBe(
          'Repaired 3 issues',
        );
      });
      expect(getButton(container, 'Verify & Repair').disabled).toBe(false);
      expect(appStateMocks.hydrateAppState).toHaveBeenCalledTimes(1);
    });

    it('reports a singular issue count', async () => {
      integrityMocks.repairDatabaseIntegrity.mockResolvedValue(
        makeRepairReport({ deletedOrphanSongs: 1 }),
      );

      await renderSettings();
      await clickElement(getButton(container, 'Verify & Repair'));

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="repair-db-status"]')?.textContent).toBe(
          'Repaired 1 issue',
        );
      });
      expect(appStateMocks.hydrateAppState).toHaveBeenCalledTimes(1);
    });

    it('waits for hydrateAppState and reports no issues found for an empty report', async () => {
      integrityMocks.repairDatabaseIntegrity.mockResolvedValue(makeRepairReport());
      const hydrateDeferred = deferred<void>();
      appStateMocks.hydrateAppState.mockReturnValue(hydrateDeferred.promise);

      await renderSettings();
      await clickElement(getButton(container, 'Verify & Repair'));

      await vi.waitFor(() => expect(appStateMocks.hydrateAppState).toHaveBeenCalledTimes(1));
      expect(getButton(container, 'Checking…').disabled).toBe(true);
      expect(container.querySelector('[data-testid="repair-db-status"]')).toBeNull();

      hydrateDeferred.resolve(undefined);
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="repair-db-status"]')?.textContent).toBe(
          'No issues found',
        );
      });
      expect(getButton(container, 'Verify & Repair').disabled).toBe(false);
    });

    it('reports Error failures without hydrating and re-enables the button', async () => {
      integrityMocks.repairDatabaseIntegrity.mockRejectedValue(new Error('disk offline'));

      await renderSettings();
      await clickElement(getButton(container, 'Verify & Repair'));

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="repair-db-status"]')?.textContent).toBe(
          'Repair failed: disk offline',
        );
      });
      expect(appStateMocks.hydrateAppState).not.toHaveBeenCalled();
      expect(getButton(container, 'Verify & Repair').disabled).toBe(false);
    });

    it('reports non-Error failures without hydrating', async () => {
      integrityMocks.repairDatabaseIntegrity.mockRejectedValue('network down');

      await renderSettings();
      await clickElement(getButton(container, 'Verify & Repair'));

      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="repair-db-status"]')?.textContent).toBe(
          'Repair failed: network down',
        );
      });
      expect(appStateMocks.hydrateAppState).not.toHaveBeenCalled();
    });
  });

  describe('Setup Guide', () => {
    it('opens the onboarding modal from Settings and dismisses it', async () => {
      await renderSettings();
      expect(container.querySelector('[role="dialog"]')).toBeNull();

      await clickElement(getButton(container, 'Open Setup Guide'));
      await vi.waitFor(() => {
        expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      });

      await clickElement(getButton(container, 'Close Setup Guide'));
      await vi.waitFor(() => {
        expect(container.querySelector('[role="dialog"]')).toBeNull();
      });
    });
  });
});
