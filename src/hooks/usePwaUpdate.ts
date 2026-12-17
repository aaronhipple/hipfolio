import { signal } from '@preact/signals';
import { useCallback } from 'preact/hooks';
import { activeView } from '../state/appState';

export type PwaUpdateCheckResult = 'up-to-date' | 'update-found' | 'unsupported' | 'error';

export interface PwaUpdateState {
  needRefresh: boolean;
  offlineReady: boolean;
  cachingOffline: boolean;
  checkingUpdate: boolean;
  lastCheckStatus: PwaUpdateCheckResult | null;
  applyUpdate: () => void;
  dismissUpdate: () => void;
  checkForUpdates: () => Promise<PwaUpdateCheckResult>;
}

export const FOREGROUND_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const PRELOAD_RELOAD_COOLDOWN_MS = 30 * 1000;
const PRELOAD_RELOAD_STORAGE_KEY = 'hipfolio.preload_reload_at';
const INSTALLING_WAIT_TIMEOUT_MS = 1500;

export const pwaNeedRefreshSignal = signal<boolean>(false);
export const pwaOfflineReadySignal = signal<boolean>(false);
export const pwaCachingOfflineSignal = signal<boolean>(false);
export const pwaCheckingUpdateSignal = signal<boolean>(false);
export const pwaLastCheckStatusSignal = signal<PwaUpdateCheckResult | null>(null);

let updateSWFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;
let isListenerInitialized = false;
let lastUpdateCheckAt = 0;
let visibilityHandler: (() => void) | null = null;
let controllerChangeHandler: (() => void) | null = null;
let loadHandler: (() => void) | null = null;
let preloadErrorHandler: ((event: Event) => void) | null = null;
let pendingManualUpdateReload = false;
let hasTriggeredReload = false;
let reloadOverrideForTests: (() => void) | null = null;

function triggerSingleReload(): void {
  if (hasTriggeredReload) return;
  hasTriggeredReload = true;
  if (reloadOverrideForTests) {
    reloadOverrideForTests();
    return;
  }
  if (typeof window !== 'undefined') {
    window.location.reload();
  }
}

function waitForInstallingWorker(worker: ServiceWorker): Promise<void> {
  return new Promise((resolve) => {
    if (
      worker.state === 'installed' ||
      worker.state === 'activated' ||
      worker.state === 'redundant'
    ) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeEventListener?.('statechange', onStateChange);
      resolve();
    };

    const onStateChange = () => {
      if (
        worker.state === 'installed' ||
        worker.state === 'activated' ||
        worker.state === 'redundant'
      ) {
        finish();
      }
    };

    const timer = setTimeout(finish, INSTALLING_WAIT_TIMEOUT_MS);
    worker.addEventListener?.('statechange', onStateChange);
  });
}

export function initPwaUpdateListener(): void {
  if (isListenerInitialized) return;
  if (typeof window === 'undefined') {
    return;
  }
  isListenerInitialized = true;

  // Recover from stale-deploy lazy chunk 404s (e.g. a second open tab after another tab updated)
  // with a 30s sessionStorage cooldown guard, and never auto-reload mid-tune in Stage Reader.
  preloadErrorHandler = (event: Event) => {
    if (activeView.value === 'reader') {
      pwaNeedRefreshSignal.value = true;
      return;
    }
    const now = Date.now();
    try {
      const lastReloadAt = Number(window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY) || '0');
      if (
        Number.isFinite(lastReloadAt) &&
        lastReloadAt > 0 &&
        now - lastReloadAt < PRELOAD_RELOAD_COOLDOWN_MS
      ) {
        return;
      }
      window.sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(now));
    } catch {
      // sessionStorage may throw in restricted/private mode; proceed with single-shot in-memory guard
    }
    event.preventDefault();
    triggerSingleReload();
  };
  window.addEventListener('vite:preloadError', preloadErrorHandler);

  if (!('serviceWorker' in navigator)) {
    return;
  }

  // Repeat launches with an active controller are immediately offline-ready.
  if (navigator.serviceWorker.controller) {
    pwaOfflineReadySignal.value = true;
    pwaCachingOfflineSignal.value = false;
  }

  controllerChangeHandler = () => {
    if (navigator.serviceWorker.controller) {
      pwaOfflineReadySignal.value = true;
      pwaCachingOfflineSignal.value = false;
    }
    if (pendingManualUpdateReload) {
      pendingManualUpdateReload = false;
      triggerSingleReload();
    }
  };
  navigator.serviceWorker.addEventListener?.('controllerchange', controllerChangeHandler);

  visibilityHandler = () => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
      return;
    }
    if (activeView.value === 'reader') {
      return;
    }
    const now = Date.now();
    if (now - lastUpdateCheckAt < FOREGROUND_CHECK_INTERVAL_MS) {
      return;
    }
    if (!swRegistration) {
      return;
    }
    lastUpdateCheckAt = now;
    void swRegistration.update().catch(() => {
      // Silent background check failure (e.g. offline)
    });
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', visibilityHandler);
  }

  function trackInstallingWorker(worker: ServiceWorker | null | undefined): void {
    if (!worker || navigator.serviceWorker.controller) {
      return;
    }
    if (worker.state === 'activated' || worker.state === 'redundant') {
      pwaCachingOfflineSignal.value = false;
      return;
    }
    pwaCachingOfflineSignal.value = true;
    const onStateChange = () => {
      if (navigator.serviceWorker.controller) {
        pwaCachingOfflineSignal.value = false;
        worker.removeEventListener?.('statechange', onStateChange);
        return;
      }
      if (worker.state === 'redundant' || worker.state === 'activated') {
        pwaCachingOfflineSignal.value = false;
        worker.removeEventListener?.('statechange', onStateChange);
      }
    };
    worker.addEventListener?.('statechange', onStateChange);
  }

  async function initSW(): Promise<void> {
    try {
      const { registerSW } = await import('virtual:pwa-register');
      updateSWFn = registerSW({
        immediate: true,
        onRegisteredSW(_swUrl: string, registration: ServiceWorkerRegistration | undefined) {
          if (registration) {
            swRegistration = registration;
            lastUpdateCheckAt = Date.now();
            if (navigator.serviceWorker.controller) {
              pwaOfflineReadySignal.value = true;
              pwaCachingOfflineSignal.value = false;
            } else if (registration.installing) {
              trackInstallingWorker(registration.installing);
            } else {
              pwaCachingOfflineSignal.value = false;
              registration.addEventListener?.('updatefound', () => {
                if (!navigator.serviceWorker.controller) {
                  trackInstallingWorker(registration.installing);
                }
              });
            }
          } else {
            pwaCachingOfflineSignal.value = false;
          }
        },
        onNeedRefresh() {
          pwaNeedRefreshSignal.value = true;
        },
        onOfflineReady() {
          pwaCachingOfflineSignal.value = false;
          if (navigator.serviceWorker.controller) {
            pwaOfflineReadySignal.value = true;
          }
        },
        onRegisterError(error: unknown) {
          pwaCachingOfflineSignal.value = false;
          console.error('Service worker registration error:', error);
        },
      });
    } catch {
      pwaCachingOfflineSignal.value = false;
      // Graceful no-op fallback in test/non-PWA environments
    }
  }

  if (typeof document === 'undefined' || document.readyState === 'complete') {
    void initSW();
  } else {
    loadHandler = () => {
      loadHandler = null;
      void initSW();
    };
    window.addEventListener('load', loadHandler, { once: true });
  }
}

export async function checkForPwaUpdates(): Promise<PwaUpdateCheckResult> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    pwaLastCheckStatusSignal.value = 'unsupported';
    return 'unsupported';
  }

  if (!swRegistration && typeof navigator.serviceWorker.getRegistration === 'function') {
    try {
      swRegistration = (await navigator.serviceWorker.getRegistration()) ?? null;
    } catch {
      swRegistration = null;
    }
  }

  if (!swRegistration) {
    pwaLastCheckStatusSignal.value = 'unsupported';
    return 'unsupported';
  }

  pwaCheckingUpdateSignal.value = true;
  lastUpdateCheckAt = Date.now();

  try {
    await swRegistration.update();

    if (pwaNeedRefreshSignal.value || swRegistration.waiting) {
      pwaNeedRefreshSignal.value = true;
      pwaLastCheckStatusSignal.value = 'update-found';
      return 'update-found';
    }

    if (swRegistration.installing) {
      await waitForInstallingWorker(swRegistration.installing);
      if (pwaNeedRefreshSignal.value || swRegistration.waiting) {
        pwaNeedRefreshSignal.value = true;
        pwaLastCheckStatusSignal.value = 'update-found';
        return 'update-found';
      }
    }

    pwaLastCheckStatusSignal.value = 'up-to-date';
    return 'up-to-date';
  } catch {
    pwaLastCheckStatusSignal.value = 'error';
    return 'error';
  } finally {
    pwaCheckingUpdateSignal.value = false;
  }
}

export function applyPwaUpdate(): void {
  pendingManualUpdateReload = true;
  if (updateSWFn) {
    void updateSWFn(true);
    return;
  }
  if (swRegistration?.waiting) {
    swRegistration.waiting.postMessage({ type: 'SKIP_WAITING' });
  }
}

export function dismissPwaUpdate(): void {
  pwaNeedRefreshSignal.value = false;
}

export function setSwRegistrationForTests(
  registration: ServiceWorkerRegistration | null,
  lastCheckTimestamp?: number,
): void {
  swRegistration = registration;
  if (lastCheckTimestamp !== undefined) {
    lastUpdateCheckAt = lastCheckTimestamp;
  }
}

export function setReloadOverrideForTests(fn: (() => void) | null): void {
  reloadOverrideForTests = fn;
}

export function resetPwaUpdateStateForTests(): void {
  if (visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', visibilityHandler);
  }
  visibilityHandler = null;
  if (controllerChangeHandler && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.removeEventListener?.('controllerchange', controllerChangeHandler);
  }
  controllerChangeHandler = null;
  if (loadHandler && typeof window !== 'undefined') {
    window.removeEventListener('load', loadHandler);
  }
  loadHandler = null;
  if (preloadErrorHandler && typeof window !== 'undefined') {
    window.removeEventListener('vite:preloadError', preloadErrorHandler);
  }
  preloadErrorHandler = null;
  pendingManualUpdateReload = false;
  hasTriggeredReload = false;
  reloadOverrideForTests = null;
  updateSWFn = null;
  swRegistration = null;
  isListenerInitialized = false;
  lastUpdateCheckAt = 0;
  pwaNeedRefreshSignal.value = false;
  pwaOfflineReadySignal.value = false;
  pwaCachingOfflineSignal.value = false;
  pwaCheckingUpdateSignal.value = false;
  pwaLastCheckStatusSignal.value = null;
}

export function usePwaUpdate(): PwaUpdateState {
  const applyUpdate = useCallback(() => {
    applyPwaUpdate();
  }, []);

  const dismissUpdate = useCallback(() => {
    dismissPwaUpdate();
  }, []);

  const checkForUpdates = useCallback(() => {
    return checkForPwaUpdates();
  }, []);

  return {
    needRefresh: pwaNeedRefreshSignal.value,
    offlineReady: pwaOfflineReadySignal.value,
    cachingOffline: pwaCachingOfflineSignal.value,
    checkingUpdate: pwaCheckingUpdateSignal.value,
    lastCheckStatus: pwaLastCheckStatusSignal.value,
    applyUpdate,
    dismissUpdate,
    checkForUpdates,
  };
}
