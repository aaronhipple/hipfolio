import { signal } from '@preact/signals';
import { useCallback } from 'preact/hooks';
import { recordDiagnostic } from '../diagnostics/recorder';
import { activeView } from '../state/appState';
import { isWriteActive } from '../state/writeActivity';

export type PwaUpdateCheckResult =
  'up-to-date' | 'downloading' | 'update-found' | 'unsupported' | 'error';

export interface PwaUpdateState {
  needRefresh: boolean;
  applyingUpdate: boolean;
  offlineReady: boolean;
  cachingOffline: boolean;
  checkingUpdate: boolean;
  lastCheckStatus: PwaUpdateCheckResult | null;
  applyUpdate: () => void;
  dismissUpdate: () => void;
  checkForUpdates: () => Promise<PwaUpdateCheckResult>;
}

export const FOREGROUND_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const APPLY_UPDATE_RELOAD_FALLBACK_MS = 1200;
const INSTALLING_WAIT_TIMEOUT_MS = 1500;

export const pwaNeedRefreshSignal = signal<boolean>(false);
export const pwaApplyingUpdateSignal = signal<boolean>(false);
export const pwaOfflineReadySignal = signal<boolean>(false);
export const pwaCachingOfflineSignal = signal<boolean>(false);
export const pwaCheckingUpdateSignal = signal<boolean>(false);
export const pwaLastCheckStatusSignal = signal<PwaUpdateCheckResult | null>(null);

let swRegistration: ServiceWorkerRegistration | null = null;
let isListenerInitialized = false;
let lastUpdateCheckAt = 0;
let visibilityHandler: (() => void) | null = null;
let controllerChangeHandler: (() => void) | null = null;
let loadHandler: (() => void) | null = null;
let preloadErrorHandler: (() => void) | null = null;
let applyUpdateFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let pendingManualUpdateReload = false;
let hasTriggeredReload = false;
let applyAttemptId = 0;
let reloadOverrideForTests: (() => void) | null = null;
let trackedUpdateWorkers = new WeakSet<ServiceWorker>();

function markNeedRefreshReady(): void {
  pwaNeedRefreshSignal.value = true;
  if (
    pwaLastCheckStatusSignal.value === 'up-to-date' ||
    pwaLastCheckStatusSignal.value === 'downloading'
  ) {
    pwaLastCheckStatusSignal.value = 'update-found';
  }
}

function trackUpdateWorker(
  registration: ServiceWorkerRegistration,
  worker: ServiceWorker | null | undefined,
): void {
  if (!worker || trackedUpdateWorkers.has(worker)) return;
  trackedUpdateWorkers.add(worker);
  const onStateChange = () => {
    if (worker.state === 'installed') {
      worker.removeEventListener?.('statechange', onStateChange);
      if (navigator.serviceWorker.controller && registration.waiting) {
        markNeedRefreshReady();
      }
    } else if (worker.state === 'redundant') {
      worker.removeEventListener?.('statechange', onStateChange);
      if (pwaLastCheckStatusSignal.value === 'downloading') {
        pwaLastCheckStatusSignal.value = 'error';
      }
    } else if (worker.state === 'activated') {
      worker.removeEventListener?.('statechange', onStateChange);
    }
  };
  worker.addEventListener?.('statechange', onStateChange);
}

function clearApplyUpdateFallbackTimer(): void {
  if (applyUpdateFallbackTimer !== null) {
    clearTimeout(applyUpdateFallbackTimer);
    applyUpdateFallbackTimer = null;
  }
}

function canReloadForUpdate(): boolean {
  return !isWriteActive() && activeView.value !== 'reader';
}

function cancelPendingUpdateApply(): void {
  applyAttemptId += 1;
  pendingManualUpdateReload = false;
  clearApplyUpdateFallbackTimer();
  pwaApplyingUpdateSignal.value = false;
}

function attemptIsCurrent(attemptId: number): boolean {
  return attemptId === applyAttemptId && !hasTriggeredReload;
}

function ensureAttemptCanProceed(attemptId: number): boolean {
  if (!attemptIsCurrent(attemptId)) return false;
  if (!canReloadForUpdate()) {
    cancelPendingUpdateApply();
    return false;
  }
  return true;
}

function triggerSingleReload(): void {
  if (hasTriggeredReload) return;
  if (!canReloadForUpdate()) {
    cancelPendingUpdateApply();
    return;
  }
  hasTriggeredReload = true;
  clearApplyUpdateFallbackTimer();
  recordDiagnostic({ subsystem: 'update', phase: 'reload', outcome: 'started' });
  if (reloadOverrideForTests) {
    reloadOverrideForTests();
    return;
  }
  if (typeof window !== 'undefined') {
    window.location.reload();
  }
}

function scheduleReloadFallback(attemptId: number): void {
  clearApplyUpdateFallbackTimer();
  applyUpdateFallbackTimer = setTimeout(() => {
    applyUpdateFallbackTimer = null;
    if (!attemptIsCurrent(attemptId)) return;
    if (!canReloadForUpdate()) {
      cancelPendingUpdateApply();
      return;
    }
    pendingManualUpdateReload = false;
    triggerSingleReload();
  }, APPLY_UPDATE_RELOAD_FALLBACK_MS);
}

function activateWaitingWorker(waitingWorker: ServiceWorker, attemptId: number): void {
  if (!ensureAttemptCanProceed(attemptId)) return;
  pendingManualUpdateReload = true;
  scheduleReloadFallback(attemptId);
  try {
    waitingWorker.postMessage({ type: 'SKIP_WAITING' });
  } catch (incident) {
    recordDiagnostic(
      { subsystem: 'update', phase: 'reload', outcome: 'error', code: 'update-failed' },
      true,
      incident,
    );
    // The guarded fallback can reload even if postMessage throws on a redundant worker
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

  // Stale-deploy lazy chunks should make an explicit update/reload available,
  // but must never prevent default or reload on their own (including Stage).
  preloadErrorHandler = () => {
    markNeedRefreshReady();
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
      if (!canReloadForUpdate()) {
        cancelPendingUpdateApply();
        return;
      }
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
      registerSW({
        immediate: true,
        // Reloads are owned by this hook so they can respect active writes and Stage Reader.
        onNeedReload() {},
        onRegisteredSW(_swUrl: string, registration: ServiceWorkerRegistration | undefined) {
          if (registration) {
            swRegistration = registration;
            lastUpdateCheckAt = Date.now();
            if (registration.waiting && navigator.serviceWorker.controller) {
              markNeedRefreshReady();
            }
            if (navigator.serviceWorker.controller) {
              pwaOfflineReadySignal.value = true;
              pwaCachingOfflineSignal.value = false;
              if (registration.installing) {
                trackUpdateWorker(registration, registration.installing);
              }
            } else if (registration.installing) {
              trackInstallingWorker(registration.installing);
            } else {
              pwaCachingOfflineSignal.value = false;
            }
            registration.addEventListener?.('updatefound', () => {
              if (!navigator.serviceWorker.controller) {
                trackInstallingWorker(registration.installing);
              } else {
                trackUpdateWorker(registration, registration.installing);
              }
            });
          } else {
            pwaCachingOfflineSignal.value = false;
          }
        },
        onNeedRefresh() {
          markNeedRefreshReady();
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
      const installingWorker = swRegistration.installing;
      trackUpdateWorker(swRegistration, installingWorker);
      await waitForInstallingWorker(installingWorker);
      if (
        pwaNeedRefreshSignal.value ||
        swRegistration.waiting ||
        (installingWorker.state === 'installed' && Boolean(navigator.serviceWorker.controller))
      ) {
        pwaNeedRefreshSignal.value = true;
        pwaLastCheckStatusSignal.value = 'update-found';
        return 'update-found';
      }
      if (installingWorker.state === 'installing') {
        pwaLastCheckStatusSignal.value = 'downloading';
        return 'downloading';
      }
      if (installingWorker.state === 'redundant') {
        pwaLastCheckStatusSignal.value = 'error';
        return 'error';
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
  if (pwaApplyingUpdateSignal.value || hasTriggeredReload) {
    return;
  }
  if (!canReloadForUpdate()) {
    return;
  }
  pwaApplyingUpdateSignal.value = true;
  const attemptId = ++applyAttemptId;

  // Fast synchronous path inside the user gesture when a waiting worker is already known
  if (swRegistration?.waiting) {
    activateWaitingWorker(swRegistration.waiting, attemptId);
    return;
  }

  void resolveRegistrationAndApplyUpdate(attemptId);
}

async function resolveRegistrationAndApplyUpdate(attemptId: number): Promise<void> {
  if (!ensureAttemptCanProceed(attemptId)) {
    return;
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    pendingManualUpdateReload = false;
    triggerSingleReload();
    return;
  }

  let registration = swRegistration;
  if (!registration && typeof navigator.serviceWorker.getRegistration === 'function') {
    try {
      registration = (await navigator.serviceWorker.getRegistration()) ?? null;
      if (registration) {
        swRegistration = registration;
      }
    } catch {
      registration = null;
    }
  }

  if (!ensureAttemptCanProceed(attemptId)) {
    return;
  }

  if (registration?.waiting) {
    activateWaitingWorker(registration.waiting, attemptId);
    return;
  }

  if (registration?.installing) {
    pendingManualUpdateReload = true;
    await waitForInstallingWorker(registration.installing);
    if (!ensureAttemptCanProceed(attemptId)) {
      return;
    }
    if (registration.waiting) {
      activateWaitingWorker(registration.waiting, attemptId);
      return;
    }
  }

  pendingManualUpdateReload = false;
  if (!ensureAttemptCanProceed(attemptId)) {
    return;
  }
  triggerSingleReload();
}

export function dismissPwaUpdate(): void {
  if (pwaApplyingUpdateSignal.value) return;
  pwaNeedRefreshSignal.value = false;
  if (pwaLastCheckStatusSignal.value === 'update-found') {
    pwaLastCheckStatusSignal.value = null;
  }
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
  clearApplyUpdateFallbackTimer();
  pendingManualUpdateReload = false;
  hasTriggeredReload = false;
  applyAttemptId += 1;
  reloadOverrideForTests = null;
  swRegistration = null;
  isListenerInitialized = false;
  lastUpdateCheckAt = 0;
  trackedUpdateWorkers = new WeakSet<ServiceWorker>();
  pwaNeedRefreshSignal.value = false;
  pwaApplyingUpdateSignal.value = false;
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
    applyingUpdate: pwaApplyingUpdateSignal.value,
    offlineReady: pwaOfflineReadySignal.value,
    cachingOffline: pwaCachingOfflineSignal.value,
    checkingUpdate: pwaCheckingUpdateSignal.value,
    lastCheckStatus: pwaLastCheckStatusSignal.value,
    applyUpdate,
    dismissUpdate,
    checkForUpdates,
  };
}
