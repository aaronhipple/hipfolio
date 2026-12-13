import { signal } from '@preact/signals';
import { useCallback } from 'preact/hooks';

export interface PwaUpdateState {
  needRefresh: boolean;
  offlineReady: boolean;
  applyUpdate: () => void;
  dismissUpdate: () => void;
}

export const pwaNeedRefreshSignal = signal<boolean>(false);
export const pwaOfflineReadySignal = signal<boolean>(false);

let updateSWFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
let isListenerInitialized = false;

export function initPwaUpdateListener(): void {
  if (isListenerInitialized) return;
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  isListenerInitialized = true;

  async function initSW(): Promise<void> {
    try {
      const { registerSW } = await import('virtual:pwa-register');
      updateSWFn = registerSW({
        immediate: true,
        onNeedRefresh() {
          pwaNeedRefreshSignal.value = true;
        },
        onOfflineReady() {
          pwaOfflineReadySignal.value = true;
        },
        onRegisterError(error: unknown) {
          console.error('Service worker registration error:', error);
        },
      });
    } catch {
      // Graceful no-op fallback in test/non-PWA environments
    }
  }

  void initSW();
}

export function applyPwaUpdate(): void {
  if (updateSWFn) {
    void updateSWFn(true);
  }
}

export function dismissPwaUpdate(): void {
  pwaNeedRefreshSignal.value = false;
}

export function usePwaUpdate(): PwaUpdateState {
  const applyUpdate = useCallback(() => {
    applyPwaUpdate();
  }, []);

  const dismissUpdate = useCallback(() => {
    dismissPwaUpdate();
  }, []);

  return {
    needRefresh: pwaNeedRefreshSignal.value,
    offlineReady: pwaOfflineReadySignal.value,
    applyUpdate,
    dismissUpdate,
  };
}
