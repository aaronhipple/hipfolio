import { signal } from '@preact/signals';
import { useCallback } from 'preact/hooks';
import { activeView } from '../state/appState';

export type PwaUpdateCheckResult = 'up-to-date' | 'update-found' | 'unsupported' | 'error';

export interface PwaUpdateState {
  needRefresh: boolean;
  offlineReady: boolean;
  checkingUpdate: boolean;
  lastCheckStatus: PwaUpdateCheckResult | null;
  applyUpdate: () => void;
  dismissUpdate: () => void;
  checkForUpdates: () => Promise<PwaUpdateCheckResult>;
}

export const FOREGROUND_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const INSTALLING_WAIT_TIMEOUT_MS = 1500;

export const pwaNeedRefreshSignal = signal<boolean>(false);
export const pwaOfflineReadySignal = signal<boolean>(false);
export const pwaCheckingUpdateSignal = signal<boolean>(false);
export const pwaLastCheckStatusSignal = signal<PwaUpdateCheckResult | null>(null);

let updateSWFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
let swRegistration: ServiceWorkerRegistration | null = null;
let isListenerInitialized = false;
let lastUpdateCheckAt = 0;
let visibilityHandler: (() => void) | null = null;
let controllerChangeHandler: (() => void) | null = null;
let loadHandler: (() => void) | null = null;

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
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  isListenerInitialized = true;

  // Repeat launches with an active controller are immediately offline-ready.
  if (navigator.serviceWorker.controller) {
    pwaOfflineReadySignal.value = true;
  }

  controllerChangeHandler = () => {
    if (navigator.serviceWorker.controller) {
      pwaOfflineReadySignal.value = true;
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
            }
          }
        },
        onNeedRefresh() {
          pwaNeedRefreshSignal.value = true;
        },
        onOfflineReady() {
          if (navigator.serviceWorker.controller) {
            pwaOfflineReadySignal.value = true;
          }
        },
        onRegisterError(error: unknown) {
          console.error('Service worker registration error:', error);
        },
      });
    } catch {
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
  if (updateSWFn) {
    void updateSWFn(true);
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
  updateSWFn = null;
  swRegistration = null;
  isListenerInitialized = false;
  lastUpdateCheckAt = 0;
  pwaNeedRefreshSignal.value = false;
  pwaOfflineReadySignal.value = false;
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
    checkingUpdate: pwaCheckingUpdateSignal.value,
    lastCheckStatus: pwaLastCheckStatusSignal.value,
    applyUpdate,
    dismissUpdate,
    checkForUpdates,
  };
}
