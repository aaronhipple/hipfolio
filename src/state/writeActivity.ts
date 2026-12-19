import { signal } from '@preact/signals';

export type WriteActivityRelease = () => void;

/**
 * Reference count of in-flight storage writes. The signal lets future UI
 * surfaces reflect active write work without coupling the guards to any view.
 */
export const writeActivityCountSignal = signal<number>(0);

let activeWriteCount = 0;

export function isWriteActive(): boolean {
  return activeWriteCount > 0;
}

/**
 * Marks the start of a storage write scope. The returned release function is
 * idempotent so it can safely be called from multiple cleanup paths.
 */
export function beginWriteActivity(): WriteActivityRelease {
  activeWriteCount += 1;
  writeActivityCountSignal.value = activeWriteCount;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeWriteCount = Math.max(0, activeWriteCount - 1);
    writeActivityCountSignal.value = activeWriteCount;
  };
}

export async function runWithWriteActivity<T>(operation: () => Promise<T> | T): Promise<T> {
  const release = beginWriteActivity();
  try {
    return await operation();
  } finally {
    release();
  }
}

export function resetWriteActivityForTests(): void {
  activeWriteCount = 0;
  writeActivityCountSignal.value = 0;
}
