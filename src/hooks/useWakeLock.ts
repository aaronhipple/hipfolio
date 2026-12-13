import { useEffect, useRef, useState } from 'preact/hooks';

export function useWakeLock(enabled: boolean): { active: boolean; supported: boolean } {
  const supported =
    typeof navigator !== 'undefined' && 'wakeLock' in navigator && navigator.wakeLock !== undefined;

  const [active, setActive] = useState(false);
  const sentinelRef = useRef<WakeLockSentinel | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!supported || !enabled) {
      if (sentinelRef.current) {
        sentinelRef.current.release().catch(() => {});
        sentinelRef.current = null;
      }
      setActive(false);
      return;
    }

    let isCancelled = false;

    async function requestLock(): Promise<void> {
      if (!supported || !enabledRef.current || document.visibilityState !== 'visible') {
        return;
      }
      try {
        if (sentinelRef.current && !sentinelRef.current.released) {
          return;
        }
        const sentinel = await navigator.wakeLock.request('screen');
        if (isCancelled || !enabledRef.current) {
          await sentinel.release().catch(() => {});
          return;
        }
        sentinelRef.current = sentinel;
        setActive(true);

        sentinel.addEventListener('release', () => {
          if (sentinelRef.current === sentinel) {
            sentinelRef.current = null;
            setActive(false);
          }
        });
      } catch {
        // May fail if low battery or system denied permission
        setActive(false);
      }
    }

    function handleVisibilityChange(): void {
      if (document.visibilityState === 'visible' && enabledRef.current) {
        void requestLock();
      }
    }

    void requestLock();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      isCancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (sentinelRef.current) {
        sentinelRef.current.release().catch(() => {});
        sentinelRef.current = null;
      }
      setActive(false);
    };
  }, [enabled, supported]);

  return { active, supported };
}
