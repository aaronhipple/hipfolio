import { useEffect, useState } from 'preact/hooks';

/**
 * Debounces a rapidly changing filter/search string while flushing immediately
 * when cleared to empty string so Reset/Clear feels instantaneous.
 */
export function useDebouncedValue<T>(value: T, delayMs = 90): T {
  const [debounced, setDebounced] = useState<T>(value);

  useEffect(() => {
    if (delayMs <= 0 || value === '') {
      setDebounced(value);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [value, delayMs]);

  return debounced;
}
