import Dexie from 'dexie';
import type { HipFolioDb } from './db';

const REOPEN_BACKOFFS_MS = [250, 1000, 3000];
const RECOVERY_DEADLINE_MS = 10_000;

const WRAPPER_NAMES = new Set([
  'DatabaseClosedError',
  'OpenFailedError',
  'AbortError',
  'UnknownError',
  'InvalidStateError',
]);

/** Dexie maps native exceptions to DexieErrors with the original in `inner`. */
export function isIdbDisconnect(error: unknown): boolean {
  try {
    for (let depth = 0; depth < 6; depth++) {
      const current = error;
      const dexie = current instanceof Dexie.DexieError;
      if (!dexie && !(current instanceof DOMException)) return false;
      if (!WRAPPER_NAMES.has(current.name)) return false;
      const inner = dexie ? current.inner : undefined;
      // A closed wrapper around an open failure (quota, schema, etc.) is not
      // affirmative disconnect evidence. Classify the original instead.
      if (inner != null) {
        error = inner;
        continue;
      }
      if (dexie && current.name === 'DatabaseClosedError') return true;
      return (
        (current.name === 'UnknownError' || current.name === 'InvalidStateError') &&
        /^(?:connection to indexed database server lost(?:\. refresh the page to try again)?|(?:the )?database connection is (?:closing|closed))\.?$/i.test(
          current.message.trim(),
        )
      );
    }
  } catch {
    // Uninspectable causes are not retryable.
  }
  return false;
}

type StepOutcome = 'ok' | 'disconnect' | 'failed' | 'timeout' | 'blocked';
type IdbRecoveryStep = {
  step: 'initialRead' | 'reopen' | 'retryRead';
  outcome: 'started' | StepOutcome;
  attempt: number;
  elapsedMs: number;
};

class SnapshotTimeout extends Error {
  constructor() {
    super('Local database metadata read timed out.');
  }
}
class ReopenBlocked extends Error {
  constructor() {
    super('Local database reopen was blocked by another connection.');
  }
}

// The native open cannot be aborted. Hold its slot until actual settlement,
// even after a blocked event or our deadline. Never close it on timeout:
// Dexie's close() can reject its promise before the native request finishes.
const pendingReopens = new WeakSet<HipFolioDb>();
const activeMetadata = new WeakSet<HipFolioDb>();

export async function withImportMetadata<T>(db: HipFolioDb, run: () => Promise<T>): Promise<T> {
  if (activeMetadata.has(db) || pendingReopens.has(db)) {
    throw new Error('Local database metadata is busy. Try again when it is ready.');
  }
  activeMetadata.add(db);
  try {
    return await run();
  } finally {
    activeMetadata.delete(db);
  }
}

function reopen(db: HipFolioDb): Promise<void> {
  return new Promise((resolve, reject) => {
    const onBlocked = () => reject(new ReopenBlocked());
    db.on('blocked', onBlocked);
    pendingReopens.add(db);
    const settled = () => {
      db.on('blocked').unsubscribe(onBlocked);
      pendingReopens.delete(db);
    };
    try {
      void Promise.resolve(db.reopenForMetadataRecovery()).then(
        () => {
          settled();
          resolve();
        },
        (error: unknown) => {
          settled();
          reject(error);
        },
      );
    } catch (error) {
      settled();
      reject(error);
    }
  });
}

/** Only a value from a completed read can escape into the merge/write path. */
export async function runWithIdbReconnect<T>(
  db: HipFolioDb,
  read: () => Promise<T>,
  observe: (event: IdbRecoveryStep, error?: unknown) => void,
): Promise<T> {
  const start = performance.now();
  const wallStart = Date.now();
  // The monotonic clock resists wall-clock rollback; wall time also catches
  // suspension on platforms where performance.now() stops ticking in sleep.
  const elapsed = () => Math.max(performance.now() - start, Date.now() - wallStart);
  let deadline = Infinity;
  const remaining = () => deadline - elapsed();
  let attempt = 0;
  type CheckTime = () => void;
  async function withinDeadline<V>(run: (checkTime: CheckTime) => Promise<V>): Promise<V> {
    let active = true;
    const checkTime = () => {
      if (!active || remaining() <= 0) throw new SnapshotTimeout();
    };
    checkTime();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            active = false;
            reject(new SnapshotTimeout());
          }, remaining());
        }),
        run(checkTime),
      ]);
      checkTime();
      return result;
    } finally {
      active = false;
      clearTimeout(timer);
    }
  }
  async function step<V>(
    step: IdbRecoveryStep['step'],
    run: (checkTime: CheckTime) => Promise<V>,
  ): Promise<V> {
    const emit = (outcome: IdbRecoveryStep['outcome'], error?: unknown) =>
      observe({ step, outcome, attempt, elapsedMs: Math.round(elapsed()) }, error);
    emit('started');
    try {
      // Do not impose a recovery timeout on healthy, potentially large snapshots.
      const value = step === 'initialRead' ? await run(() => {}) : await withinDeadline(run);
      emit('ok');
      return value;
    } catch (error) {
      const failure = remaining() <= 0 ? new SnapshotTimeout() : error;
      emit(
        failure instanceof SnapshotTimeout
          ? 'timeout'
          : failure instanceof ReopenBlocked
            ? 'blocked'
            : isIdbDisconnect(failure)
              ? 'disconnect'
              : 'failed',
        failure,
      );
      throw failure;
    }
  }

  let lastError: unknown;
  try {
    return await step('initialRead', read);
  } catch (error) {
    if (!isIdbDisconnect(error)) throw error;
    lastError = error;
    deadline = elapsed() + RECOVERY_DEADLINE_MS;
  }
  for (const delay of REOPEN_BACKOFFS_MS) {
    attempt++;
    try {
      await step('reopen', async (checkTime) => {
        // The budget is shared; don't schedule an open that cannot start in time.
        if (remaining() <= delay) throw new SnapshotTimeout();
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        checkTime();
        await reopen(db);
      });
      return await step('retryRead', read);
    } catch (error) {
      if (!isIdbDisconnect(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}
