import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeView } from '../state/appState';
import { beginWriteActivity, resetWriteActivityForTests } from '../state/writeActivity';

vi.mock('virtual:pwa-register', () => ({
  registerSW: vi.fn(() => vi.fn().mockResolvedValue(undefined)),
}));

import { registerSW } from 'virtual:pwa-register';
import {
  APPLY_UPDATE_RELOAD_FALLBACK_MS,
  applyPwaUpdate,
  checkForPwaUpdates,
  FOREGROUND_CHECK_INTERVAL_MS,
  initPwaUpdateListener,
  pwaApplyingUpdateSignal,
  pwaCachingOfflineSignal,
  pwaCheckingUpdateSignal,
  pwaLastCheckStatusSignal,
  pwaNeedRefreshSignal,
  pwaOfflineReadySignal,
  resetPwaUpdateStateForTests,
  setReloadOverrideForTests,
  setSwRegistrationForTests,
} from './usePwaUpdate';

describe('usePwaUpdate', () => {
  let originalServiceWorker: ServiceWorkerContainer | undefined;
  let originalVisibilityState: PropertyDescriptor | undefined;
  let originalReadyState: PropertyDescriptor | undefined;

  beforeEach(() => {
    resetPwaUpdateStateForTests();
    resetWriteActivityForTests();
    vi.mocked(registerSW).mockClear();
    activeView.value = 'library';
    originalServiceWorker = navigator.serviceWorker;
    originalVisibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    originalReadyState = Object.getOwnPropertyDescriptor(document, 'readyState');
  });

  afterEach(() => {
    resetPwaUpdateStateForTests();
    resetWriteActivityForTests();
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

  it('signals an explicit update on stale vite:preloadError without preventing default or auto-reloading in any view', () => {
    window.sessionStorage.clear();
    const reloadSpy = vi.fn();
    setReloadOverrideForTests(reloadSpy);

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: null,
        getRegistration: vi.fn().mockResolvedValue(undefined),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });

    initPwaUpdateListener();

    for (const view of ['reader', 'library', 'transfer', 'settings', 'setlist'] as const) {
      activeView.value = view;
      pwaNeedRefreshSignal.value = false;
      const event = new Event('vite:preloadError', { cancelable: true });
      window.dispatchEvent(event);
      expect(pwaNeedRefreshSignal.value).toBe(true);
      expect(event.defaultPrevented).toBe(false);
      expect(reloadSpy).not.toHaveBeenCalled();
    }

    // Repeated stale errors must not accumulate a cooldown or trigger reloads.
    const repeatEvent = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(false);
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('hipfolio.preload_reload_at')).toBeNull();
    window.sessionStorage.clear();
  });

  it('refuses the initial explicit update click while a write is active or Stage Reader is open, then accepts a fresh action once safe', () => {
    const listeners = new Map<string, Set<EventListener>>();
    const postMessageSpy = vi.fn();
    const swContainer = {
      controller: {} as ServiceWorker | null,
      getRegistration: vi.fn().mockResolvedValue(undefined),
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      value: swContainer,
      configurable: true,
    });
    const reloadSpy = vi.fn();
    setReloadOverrideForTests(reloadSpy);
    initPwaUpdateListener();
    setSwRegistrationForTests({
      waiting: { postMessage: postMessageSpy } as unknown as ServiceWorker,
    } as unknown as ServiceWorkerRegistration);
    pwaNeedRefreshSignal.value = true;

    const releaseWrite = beginWriteActivity();
    applyPwaUpdate();
    expect(postMessageSpy).not.toHaveBeenCalled();
    expect(pwaApplyingUpdateSignal.value).toBe(false);

    releaseWrite();
    activeView.value = 'reader';
    applyPwaUpdate();
    expect(postMessageSpy).not.toHaveBeenCalled();
    expect(pwaApplyingUpdateSignal.value).toBe(false);

    activeView.value = 'library';
    applyPwaUpdate();
    expect(pwaApplyingUpdateSignal.value).toBe(true);
    expect(postMessageSpy).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });

    for (const listener of listeners.get('controllerchange') ?? []) {
      listener(new Event('controllerchange'));
    }
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('cancels a deferred controllerchange reload when a write starts after activating the SW and requires a fresh action', () => {
    vi.useFakeTimers();
    try {
      const listeners = new Map<string, Set<EventListener>>();
      const postMessageSpy = vi.fn();
      const swContainer = {
        controller: {} as ServiceWorker | null,
        getRegistration: vi.fn().mockResolvedValue(undefined),
        addEventListener: (type: string, listener: EventListener) => {
          const set = listeners.get(type) ?? new Set<EventListener>();
          set.add(listener);
          listeners.set(type, set);
        },
        removeEventListener: (type: string, listener: EventListener) => {
          listeners.get(type)?.delete(listener);
        },
      };

      Object.defineProperty(navigator, 'serviceWorker', {
        value: swContainer,
        configurable: true,
      });
      const reloadSpy = vi.fn();
      setReloadOverrideForTests(reloadSpy);
      initPwaUpdateListener();
      const waitingWorker = { postMessage: postMessageSpy } as unknown as ServiceWorker;
      setSwRegistrationForTests({
        waiting: waitingWorker,
      } as unknown as ServiceWorkerRegistration);
      pwaNeedRefreshSignal.value = true;

      applyPwaUpdate();
      expect(pwaApplyingUpdateSignal.value).toBe(true);
      expect(postMessageSpy).toHaveBeenCalledTimes(1);

      const releaseWrite = beginWriteActivity();
      swContainer.controller = {} as ServiceWorker;
      for (const listener of listeners.get('controllerchange') ?? []) {
        listener(new Event('controllerchange'));
      }
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(pwaApplyingUpdateSignal.value).toBe(false);
      expect(pwaNeedRefreshSignal.value).toBe(true);

      // The cancelled fallback timer must not reload later.
      vi.advanceTimersByTime(APPLY_UPDATE_RELOAD_FALLBACK_MS + 100);
      expect(reloadSpy).not.toHaveBeenCalled();

      // A fresh click while the write is still active is refused.
      applyPwaUpdate();
      expect(postMessageSpy).toHaveBeenCalledTimes(1);
      expect(pwaApplyingUpdateSignal.value).toBe(false);

      // Once safe, a fresh explicit action can complete.
      releaseWrite();
      applyPwaUpdate();
      expect(pwaApplyingUpdateSignal.value).toBe(true);
      expect(postMessageSpy).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(APPLY_UPDATE_RELOAD_FALLBACK_MS);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the fallback reload timer if a write starts after activating the SW, without auto-resuming when the write finishes', () => {
    vi.useFakeTimers();
    try {
      const postMessageSpy = vi.fn();
      Object.defineProperty(navigator, 'serviceWorker', {
        value: {
          controller: {} as ServiceWorker,
          getRegistration: vi.fn().mockResolvedValue(undefined),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        configurable: true,
      });

      const reloadSpy = vi.fn();
      setReloadOverrideForTests(reloadSpy);
      setSwRegistrationForTests({
        waiting: { postMessage: postMessageSpy } as unknown as ServiceWorker,
      } as unknown as ServiceWorkerRegistration);

      applyPwaUpdate();
      expect(postMessageSpy).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
      expect(pwaApplyingUpdateSignal.value).toBe(true);

      const releaseWrite = beginWriteActivity();
      vi.advanceTimersByTime(APPLY_UPDATE_RELOAD_FALLBACK_MS);
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(pwaApplyingUpdateSignal.value).toBe(false);

      releaseWrite();
      activeView.value = 'reader';
      applyPwaUpdate();
      expect(postMessageSpy).toHaveBeenCalledTimes(1);
      expect(pwaApplyingUpdateSignal.value).toBe(false);

      activeView.value = 'library';
      applyPwaUpdate();
      expect(postMessageSpy).toHaveBeenCalledTimes(2);
      expect(pwaApplyingUpdateSignal.value).toBe(true);
      vi.advanceTimersByTime(APPLY_UPDATE_RELOAD_FALLBACK_MS);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes onNeedReload to virtual:pwa-register and never relies on its returned update function to reload', async () => {
    const updateServiceWorkerSpy = vi.fn().mockResolvedValue(undefined);
    vi.mocked(registerSW).mockReturnValueOnce(updateServiceWorkerSpy);
    const listeners = new Map<string, Set<EventListener>>();
    const swContainer = {
      controller: null as ServiceWorker | null,
      getRegistration: vi.fn().mockResolvedValue(undefined),
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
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

    const reloadSpy = vi.fn();
    setReloadOverrideForTests(reloadSpy);
    initPwaUpdateListener();
    await vi.waitFor(() => expect(registerSW).toHaveBeenCalledTimes(1));

    const options = vi.mocked(registerSW).mock.calls[0]?.[0];
    expect(typeof options?.onNeedReload).toBe('function');
    options?.onNeedReload?.();
    expect(reloadSpy).not.toHaveBeenCalled();

    applyPwaUpdate();
    await vi.waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));
    expect(updateServiceWorkerSpy).not.toHaveBeenCalled();
  });

  it('guarantees a single reload on controllerchange after applyPwaUpdate even when initial controller was null', () => {
    const listeners = new Map<string, Set<EventListener>>();
    const postMessageSpy = vi.fn();
    const swContainer = {
      controller: null as ServiceWorker | null,
      getRegistration: vi.fn().mockResolvedValue(undefined),
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      value: swContainer,
      configurable: true,
    });
    Object.defineProperty(document, 'readyState', {
      value: 'loading',
      configurable: true,
    });

    const reloadSpy = vi.fn();
    setReloadOverrideForTests(reloadSpy);
    initPwaUpdateListener();
    setSwRegistrationForTests({
      waiting: { postMessage: postMessageSpy } as unknown as ServiceWorker,
    } as unknown as ServiceWorkerRegistration);

    applyPwaUpdate();
    expect(postMessageSpy).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });

    swContainer.controller = {} as ServiceWorker;
    for (const listener of listeners.get('controllerchange') ?? []) {
      listener(new Event('controllerchange'));
    }
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('tracks pwaCachingOfflineSignal as true while an unclaimed first-install SW is installing and clears it on controllerchange', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const workerListeners = new Map<string, Set<EventListener>>();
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

    const installingWorker = {
      state: 'installing',
      addEventListener: (type: string, listener: EventListener) => {
        const set = workerListeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        workerListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        workerListeners.get(type)?.delete(listener);
      },
    } as unknown as ServiceWorker;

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
      installing: installingWorker,
      waiting: null,
      active: null,
    } as unknown as ServiceWorkerRegistration);

    expect(pwaCachingOfflineSignal.value).toBe(true);
    expect(pwaOfflineReadySignal.value).toBe(false);

    // Simulate controllerchange claiming the page
    swContainer.controller = {} as ServiceWorker;
    for (const listener of listeners.get('controllerchange') ?? []) {
      listener(new Event('controllerchange'));
    }

    expect(pwaCachingOfflineSignal.value).toBe(false);
    expect(pwaOfflineReadySignal.value).toBe(true);
  });

  it('keeps pwaCachingOfflineSignal false on dev no-op registerSW, uncontrolled hard reload, and redundant install', async () => {
    const workerListeners = new Map<string, Set<EventListener>>();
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
      value: 'complete',
      configurable: true,
    });

    vi.mocked(registerSW).mockClear();
    initPwaUpdateListener();
    await vi.waitFor(() => expect(registerSW).toHaveBeenCalledTimes(1));

    // 1. Dev mode no-op registerSW (no callbacks fired) -> must remain false
    expect(pwaCachingOfflineSignal.value).toBe(false);

    // 2. Hard reload (Cmd+Shift+R): registration.active exists while controller is null -> must stay false
    const options = vi.mocked(registerSW).mock.calls[0]?.[0];
    options?.onRegisteredSW?.('/sw.js', {
      installing: null,
      waiting: null,
      active: {} as ServiceWorker,
    } as unknown as ServiceWorkerRegistration);
    expect(pwaCachingOfflineSignal.value).toBe(false);

    // 3. Installing worker fails into 'redundant' -> clears back to false
    const failingWorker = {
      state: 'installing',
      addEventListener: (type: string, listener: EventListener) => {
        const set = workerListeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        workerListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        workerListeners.get(type)?.delete(listener);
      },
    };
    options?.onRegisteredSW?.('/sw.js', {
      installing: failingWorker as unknown as ServiceWorker,
      waiting: null,
      active: null,
    } as unknown as ServiceWorkerRegistration);
    expect(pwaCachingOfflineSignal.value).toBe(true);

    failingWorker.state = 'redundant';
    for (const listener of workerListeners.get('statechange') ?? []) {
      listener(new Event('statechange'));
    }
    expect(pwaCachingOfflineSignal.value).toBe(false);
  });

  it('reloads immediately on applyPwaUpdate when waiting and installing are both null (e.g. activated in another tab or reader preloadError)', async () => {
    const mockReg = {
      waiting: null,
      installing: null,
      active: {} as ServiceWorker,
    } as unknown as ServiceWorkerRegistration;

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(mockReg),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });

    const reloadSpy = vi.fn();
    setReloadOverrideForTests(reloadSpy);
    setSwRegistrationForTests(mockReg);
    pwaNeedRefreshSignal.value = true;

    applyPwaUpdate();
    expect(pwaApplyingUpdateSignal.value).toBe(true);
    await vi.waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));
  });

  it('forces a single fallback reload if SKIP_WAITING never triggers controllerchange', () => {
    vi.useFakeTimers();
    try {
      const postMessageSpy = vi.fn();
      Object.defineProperty(navigator, 'serviceWorker', {
        value: {
          controller: {} as ServiceWorker,
          getRegistration: vi.fn().mockResolvedValue(undefined),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        configurable: true,
      });

      const reloadSpy = vi.fn();
      setReloadOverrideForTests(reloadSpy);
      setSwRegistrationForTests({
        waiting: { postMessage: postMessageSpy } as unknown as ServiceWorker,
      } as unknown as ServiceWorkerRegistration);

      applyPwaUpdate();
      expect(postMessageSpy).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
      expect(reloadSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(APPLY_UPDATE_RELOAD_FALLBACK_MS);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for an installing worker to reach waiting before sending SKIP_WAITING on applyPwaUpdate', async () => {
    const swListeners = new Map<string, Set<EventListener>>();
    const workerListeners = new Map<string, Set<EventListener>>();
    const postMessageSpy = vi.fn();

    const installingWorker = {
      state: 'installing',
      postMessage: postMessageSpy,
      addEventListener: (type: string, listener: EventListener) => {
        const set = workerListeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        workerListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        workerListeners.get(type)?.delete(listener);
      },
    };

    const mockReg = {
      waiting: null as ServiceWorker | null,
      installing: installingWorker as unknown as ServiceWorker,
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(mockReg),
        addEventListener: (type: string, listener: EventListener) => {
          const set = swListeners.get(type) ?? new Set<EventListener>();
          set.add(listener);
          swListeners.set(type, set);
        },
        removeEventListener: (type: string, listener: EventListener) => {
          swListeners.get(type)?.delete(listener);
        },
      },
      configurable: true,
    });
    Object.defineProperty(document, 'readyState', {
      value: 'loading',
      configurable: true,
    });

    const reloadSpy = vi.fn();
    setReloadOverrideForTests(reloadSpy);
    initPwaUpdateListener();
    setSwRegistrationForTests(mockReg as unknown as ServiceWorkerRegistration);

    applyPwaUpdate();
    expect(postMessageSpy).not.toHaveBeenCalled();

    // Transition installing -> installed (waiting)
    installingWorker.state = 'installed';
    mockReg.waiting = installingWorker as unknown as ServiceWorker;
    mockReg.installing = null as unknown as ServiceWorker;
    for (const listener of workerListeners.get('statechange') ?? []) {
      listener(new Event('statechange'));
    }

    await vi.waitFor(() => expect(postMessageSpy).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }));

    for (const listener of swListeners.get('controllerchange') ?? []) {
      listener(new Event('controllerchange'));
    }
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it('flags pwaNeedRefreshSignal directly via registration updatefound even on repeated late updates', async () => {
    const regListeners = new Map<string, Set<EventListener>>();
    const workerListeners = new Map<string, Set<EventListener>>();

    const lateWorker = {
      state: 'installing',
      addEventListener: (type: string, listener: EventListener) => {
        const set = workerListeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        workerListeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        workerListeners.get(type)?.delete(listener);
      },
    };

    const mockReg = {
      installing: null as ServiceWorker | null,
      waiting: null as ServiceWorker | null,
      active: {} as ServiceWorker,
      addEventListener: (type: string, listener: EventListener) => {
        const set = regListeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        regListeners.set(type, set);
      },
    };

    Object.defineProperty(navigator, 'serviceWorker', {
      value: {
        controller: {} as ServiceWorker,
        getRegistration: vi.fn().mockResolvedValue(mockReg),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });
    Object.defineProperty(document, 'readyState', {
      value: 'complete',
      configurable: true,
    });

    initPwaUpdateListener();
    await vi.waitFor(() => expect(registerSW).toHaveBeenCalledTimes(1));

    const options = vi.mocked(registerSW).mock.calls[0]?.[0];
    options?.onRegisteredSW?.('/sw.js', mockReg as unknown as ServiceWorkerRegistration);
    expect(pwaNeedRefreshSignal.value).toBe(false);

    // Simulate a late (>60s) updatefound without relying on workbox-window's onNeedRefresh
    mockReg.installing = lateWorker as unknown as ServiceWorker;
    for (const listener of regListeners.get('updatefound') ?? []) {
      listener(new Event('updatefound'));
    }

    lateWorker.state = 'installed';
    mockReg.waiting = lateWorker as unknown as ServiceWorker;
    mockReg.installing = null;
    for (const listener of workerListeners.get('statechange') ?? []) {
      listener(new Event('statechange'));
    }

    expect(pwaNeedRefreshSignal.value).toBe(true);
  });

  it('returns downloading when an installing worker takes longer than 1500ms and promotes status to update-found when it finishes', async () => {
    vi.useFakeTimers();
    try {
      const workerListeners = new Map<string, Set<EventListener>>();
      const installingWorker = {
        state: 'installing',
        addEventListener: (type: string, listener: EventListener) => {
          const set = workerListeners.get(type) ?? new Set<EventListener>();
          set.add(listener);
          workerListeners.set(type, set);
        },
        removeEventListener: (type: string, listener: EventListener) => {
          workerListeners.get(type)?.delete(listener);
        },
      };

      const mockReg = {
        waiting: null as ServiceWorker | null,
        installing: null as ServiceWorker | null,
        update: vi.fn().mockImplementation(async () => {
          mockReg.installing = installingWorker as unknown as ServiceWorker;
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

      const checkPromise = checkForPwaUpdates();
      await vi.advanceTimersByTimeAsync(1500);
      const result = await checkPromise;

      expect(result).toBe('downloading');
      expect(pwaLastCheckStatusSignal.value).toBe('downloading');
      expect(pwaNeedRefreshSignal.value).toBe(false);

      // 2 seconds later, precaching completes and worker enters installed/waiting
      await vi.advanceTimersByTimeAsync(2000);
      installingWorker.state = 'installed';
      mockReg.waiting = installingWorker as unknown as ServiceWorker;
      mockReg.installing = null;
      for (const listener of workerListeners.get('statechange') ?? []) {
        listener(new Event('statechange'));
      }

      expect(pwaNeedRefreshSignal.value).toBe(true);
      expect(pwaLastCheckStatusSignal.value).toBe('update-found');
    } finally {
      vi.useRealTimers();
    }
  });
});
