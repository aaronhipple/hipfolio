export interface OpfsLock {
  readonly name: string;
  readonly mode: string;
}

export interface OpfsLockManager {
  request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: (lock: OpfsLock) => T | Promise<T>,
  ): Promise<T>;
}

export interface HeldOpfsBlobLock {
  /** Idempotent. Releases the origin-wide lock after the owning operation ends. */
  release(): Promise<void>;
}

export class OpfsLockUnavailableError extends Error {
  constructor() {
    super(
      'OPFS worker writes require origin-wide Web Locks; use the native writable route or a browser with Web Locks support',
    );
    this.name = 'OpfsLockUnavailableError';
  }
}

export function opfsBlobLockName(hash: string): string {
  return `hipfolio:opfs-blob:${hash}`;
}

/**
 * Reads the lock manager through a narrow interface so workers and deterministic
 * tests can provide the same origin-wide semantics as navigator.locks.
 */
export function getOpfsLockManager(): OpfsLockManager | null {
  try {
    if (typeof navigator === 'undefined') return null;
    const candidate = (navigator as Navigator & { locks?: OpfsLockManager }).locks;
    return candidate && typeof candidate.request === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

export function assertOpfsWorkerLocksAvailable(): void {
  if (!getOpfsLockManager()) throw new OpfsLockUnavailableError();
}

/**
 * Runs one operation under the per-hash origin lock. Native main-thread writers
 * use required=false for their legacy no-Web-Locks fallback. Worker writers use
 * required=true because they close sync handles between batches and therefore
 * cannot rely on native handle exclusion for the whole stream lifetime.
 */
export async function withOpfsBlobLock<T>(
  hash: string,
  operation: () => Promise<T>,
  required: boolean,
): Promise<T> {
  const manager = getOpfsLockManager();
  if (!manager) {
    if (required) throw new OpfsLockUnavailableError();
    return operation();
  }
  return manager.request(opfsBlobLockName(hash), { mode: 'exclusive' }, operation);
}

/**
 * Acquires a lock whose callback remains pending until release(). This is used
 * for chunked streams, where locking each individual message would allow another
 * tab to truncate the hash between batches.
 */
export async function acquireOpfsBlobLock(
  hash: string,
  required: boolean,
): Promise<HeldOpfsBlobLock> {
  const manager = getOpfsLockManager();
  if (!manager) {
    if (required) throw new OpfsLockUnavailableError();
    return { release: async () => {} };
  }

  let markAcquired: () => void = () => {};
  let markAcquireFailed: (error: unknown) => void = () => {};
  const acquired = new Promise<void>((resolve, reject) => {
    markAcquired = resolve;
    markAcquireFailed = reject;
  });
  let markReleased: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    markReleased = resolve;
  });

  let request: Promise<unknown>;
  try {
    request = manager.request(opfsBlobLockName(hash), { mode: 'exclusive' }, async (lock) => {
      // Keep the callback alive after the grant; request() releases only when
      // this promise settles, which is the stream's close/abort/error boundary.
      void lock;
      markAcquired();
      await released;
    });
  } catch (error) {
    markAcquireFailed(error);
    throw error;
  }
  // A rejected lock request must not become an unhandled rejection while the
  // caller is waiting for the grant or performing storage cleanup.
  void request.catch(markAcquireFailed);

  try {
    await Promise.race([
      acquired,
      request.then(
        () => {
          throw new Error('OPFS lock request ended before it was acquired');
        },
        (error: unknown) => {
          throw error;
        },
      ),
    ]);
  } catch (error) {
    markReleased();
    throw error;
  }

  let releasedOnce = false;
  return {
    release: async () => {
      if (releasedOnce) return;
      releasedOnce = true;
      markReleased();
      try {
        await request;
      } catch {
        // Lock release is cleanup; never replace the storage operation's error.
      }
    },
  };
}
