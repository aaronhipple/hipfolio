/** Opt-in only: neither a handed-off reader nor an ambiguous mutation is replayable. */
type RecoverySafety = 'snapshot-before-handoff' | 'positioned-write-before-open';

// Allow several serial native calls (longer than the diagnostic-only probe),
// but don't let recovery itself leave the caller waiting indefinitely.
const REACQUIRE_MS: Record<RecoverySafety, number> = {
  'snapshot-before-handoff': 1_000,
  'positioned-write-before-open': 1_000,
};
export class StorageDeadlineError extends Error {
  constructor() {
    super('Storage deadline expired');
  }
}

/** Native requests are not cancellable. Check after each await before doing more work. */
export async function withStorageDeadline<T>(
  timeoutMs: number,
  run: (check: () => void) => Promise<T>,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let expired = false;
  const check = () => {
    if (expired || performance.now() >= deadline) throw new StorageDeadlineError();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new StorageDeadlineError());
    }, timeoutMs);
  });
  try {
    return await Promise.race([timeout, run(check)]);
  } finally {
    clearTimeout(timer);
  }
}

/** One budget per logical lookup or active stream; consume before awaiting. */
export class StorageRecoveryBudget {
  private used = false;

  get available(): boolean {
    return !this.used;
  }

  async recover<T>(
    safety: RecoverySafety,
    original: unknown,
    backend: {
      eligible: (error: unknown) => boolean;
      /** Call check after each native await, before advancing or publishing. */
      reacquire: (check: () => void) => Promise<T>;
    },
  ): Promise<T> {
    if (this.used || !backend.eligible(original)) throw original;
    this.used = true;
    try {
      return await withStorageDeadline(REACQUIRE_MS[safety], backend.reacquire);
    } catch {
      // The triggering failure remains authoritative, independent of recovery evidence.
      throw original;
    }
  }
}
