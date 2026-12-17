import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeView } from '../state/appState';

vi.mock('virtual:pwa-register', () => ({
  registerSW: vi.fn(() => vi.fn().mockResolvedValue(undefined)),
}));

import { registerSW } from 'virtual:pwa-register';
import {
  checkForPwaUpdates,
  FOREGROUND_CHECK_INTERVAL_MS,
  initPwaUpdateListener,
  pwaCheckingUpdateSignal,
  pwaLastCheckStatusSignal,
  pwaNeedRefreshSignal,
  pwaOfflineReadySignal,
  resetPwaUpdateStateForTests,
  setSwRegistrationForTests,
} from './usePwaUpdate';

describe('usePwaUpdate', () => {
  let originalServiceWorker: ServiceWorkerContainer | undefined;
  let originalVisibilityState: PropertyDescriptor | undefined;
  let originalReadyState: PropertyDescriptor | undefined;

  beforeEach(() => {
    resetPwaUpdateStateForTests();
    vi.mocked(registerSW).mockClear();
    activeView.value = 'library';
    originalServiceWorker = navigator.serviceWorker;
    originalVisibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    originalReadyState = Object.getOwnPropertyDescriptor(document, 'readyState');
  });

  afterEach(() => {
    resetPwaUpdateStateForTests();
    if (originalServiceWorker !== undefined) {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: originalServiceWorker,
        configurable: true,
      });
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker');
    }
    if (originalVisibilityState) {
      Object.defineProperty(document, 'visibilityState', originalVisibilityState);
    }
    if (originalReadyState) {
      Object.defineProperty(document, 'readyState', originalReadyState);
    }
    vi.restoreAllMocks();
  });

  it('reports offlineReady immediately on repeat launches when navigator.serviceWorker.controller is active', () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(undefined),
      },
      configurable: true,
    });

    expect(pwaOfflineReadySignal.value).toBe(false);
    initPwaUpdateListener();
    expect(pwaOfflineReadySignal.value).toBe(true);
  });

  it('returns unsupported when no serviceWorker registration is available', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: null,
        getRegistration: vi.fn().mockResolvedValue(undefined),
      },
      configurable: true,
    });

    const result = await checkForPwaUpdates();
    expect(result).toBe('unsupported');
    expect(pwaLastCheckStatusSignal.value).toBe('unsupported');
    expect(pwaCheckingUpdateSignal.value).toBe(false);
  });

  it('returns up-to-date when registration.update() completes with no waiting or installing worker', async () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const mockReg = {
      update: updateMock,
      waiting: null,
      installing: null,
    } as unknown as ServiceWorkerRegistration;

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(mockReg),
      },
      configurable: true,
    });

    setSwRegistrationForTests(mockReg);
    const result = await checkForPwaUpdates();
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(result).toBe('up-to-date');
    expect(pwaLastCheckStatusSignal.value).toBe('up-to-date');
    expect(pwaNeedRefreshSignal.value).toBe(false);
  });

  it('returns update-found and sets needRefresh when a waiting worker is present after update()', async () => {
    const mockReg = {
      waiting: null as ServiceWorker | null,
      installing: null,
      update: vi.fn().mockImplementation(async () => {
        mockReg.waiting = {} as ServiceWorker;
      }),
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(mockReg),
      },
      configurable: true,
    });

    setSwRegistrationForTests(mockReg as unknown as ServiceWorkerRegistration);
    const result = await checkForPwaUpdates();
    expect(result).toBe('update-found');
    expect(pwaNeedRefreshSignal.value).toBe(true);
    expect(pwaLastCheckStatusSignal.value).toBe('update-found');
  });

  it('returns error when registration.update() throws', async () => {
    const mockReg = {
      waiting: null,
      installing: null,
      update: vi.fn().mockRejectedValue(new Error('Network offline')),
    } as unknown as ServiceWorkerRegistration;

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(mockReg),
      },
      configurable: true,
    });

    setSwRegistrationForTests(mockReg);
    const result = await checkForPwaUpdates();
    expect(result).toBe('error');
    expect(pwaLastCheckStatusSignal.value).toBe('error');
    expect(pwaCheckingUpdateSignal.value).toBe(false);
  });

  it('checks for updates on foreground visibilitychange only outside reader and after 15 minutes', () => {
    const updateMock = vi.fn().mockResolvedValue(undefined);
    const mockReg = {
      update: updateMock,
      waiting: null,
      installing: null,
    } as unknown as ServiceWorkerRegistration;

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(mockReg),
      },
      configurable: true,
    });

    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });

    initPwaUpdateListener();
    const now = Date.now();

    // Recent check (< 15 min ago) -> should NOT trigger update
    setSwRegistrationForTests(mockReg, now - FOREGROUND_CHECK_INTERVAL_MS + 60_000);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(updateMock).not.toHaveBeenCalled();

    // Old check (>= 15 min ago), but in Stage Reader -> should NOT trigger update
    activeView.value = 'reader';
    setSwRegistrationForTests(mockReg, now - FOREGROUND_CHECK_INTERVAL_MS - 1000);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(updateMock).not.toHaveBeenCalled();

    // Old check (>= 15 min ago), outside Stage Reader -> SHOULD trigger update
    activeView.value = 'library';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it('keeps offlineReady false while controller is null and sets it true on controllerchange', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const swContainer: {
      controller: ServiceWorker | null;
      getRegistration: ReturnType<typeof vi.fn>;
      addEventListener: (type: string, listener: EventListener) => void;
      removeEventListener: (type: string, listener: EventListener) => void;
    } = {
      controller: null,
      getRegistration: vi.fn().mockResolvedValue(undefined),
      addEventListener: (type, listener) => {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type, listener) => {
        listeners.get(type)?.delete(listener);
      },
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      value: swContainer,
      configurable: true,
    });

    Object.defineProperty(document, 'readyState', {
      value: 'complete',
      configurable: true,
    });

    initPwaUpdateListener();
    await vi.waitFor(() => expect(registerSW).toHaveBeenCalledTimes(1));

    const options = vi.mocked(registerSW).mock.calls[0]?.[0];
    options?.onRegisteredSW?.('/sw.js', {
      active: {} as ServiceWorker,
    } as ServiceWorkerRegistration);

    // Even with registration.active truthy, offlineReady must stay false while controller is null
    expect(pwaOfflineReadySignal.value).toBe(false);

    // Simulate clientsClaim() taking control of the page
    swContainer.controller = {} as ServiceWorker;
    for (const listener of listeners.get('controllerchange') ?? []) {
      listener(new Event('controllerchange'));
    }

    expect(pwaOfflineReadySignal.value).toBe(true);
  });

  it('defers registerSW until window load when document.readyState is loading', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: null,
        getRegistration: vi.fn().mockResolvedValue(undefined),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });

    Object.defineProperty(document, 'readyState', {
      value: 'loading',
      configurable: true,
    });

    initPwaUpdateListener();
    await Promise.resolve();
    expect(registerSW).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('load'));
    await vi.waitFor(() => expect(registerSW).toHaveBeenCalledTimes(1));
  });
});
