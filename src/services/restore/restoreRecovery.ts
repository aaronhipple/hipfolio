import Dexie from 'dexie';
import type { HipFolioDb } from '../../storage/db';
import { isIdbDisconnect } from '../../storage/idbRecovery';
import { isOpfsConnectionLost } from '../../storage/opfsFailure';

export class RestoreSourceError extends Error {
  constructor(cause: unknown) {
    super('Could not read restore source', { cause });
  }
}

function isNamed(error: unknown, ...names: string[]): boolean {
  return (
    (error instanceof DOMException || error instanceof Dexie.DexieError) &&
    names.includes(error.name)
  );
}

export function isUnavailableRestoreSource(error: unknown): boolean {
  return error instanceof RestoreSourceError;
}

function retryable(error: unknown): boolean {
  if (error instanceof RestoreSourceError) {
    return isNamed(error.cause, 'NotReadableError', 'NotFoundError', 'AbortError');
  }
  return (
    isIdbDisconnect(error) ||
    isOpfsConnectionLost(error) ||
    isNamed(error, 'NotReadableError') ||
    (error instanceof Dexie.DexieError &&
      error.name === 'AbortError' &&
      (!error.inner || isNamed(error.inner, 'AbortError'))) ||
    (error instanceof DOMException &&
      error.name === 'InvalidStateError' &&
      /^(?:AccessHandle is closed\.?|Private OPFS sync (?:write|seal) failed)$/.test(error.message))
  );
}

export type RestoreStop = 'paused' | 'needs-reopen';
type UnitBudget = { episodes: number };

export interface RestoreRecoveryOptions {
  watchdogMs?: number;
  backoffsMs?: readonly [number, number, number];
  random?: () => number;
}

/** One execution budget. Stopping external wait does not settle or release ownership. */
export class RestoreRecovery {
  readonly controller = new AbortController();
  readonly timedOut: Promise<{ reason: 'needs-reopen' }>;
  private resolveTimeout!: (outcome: { reason: 'needs-reopen' }) => void;
  private stopReason?: RestoreStop;
  private watchdog?: ReturnType<typeof setTimeout>;
  private watchdogAt = Infinity;
  private deadline?: ReturnType<typeof setTimeout>;
  private deadlineAt = Infinity;
  private recoveryStarted?: number;
  private foregroundWaiting = 0;
  private episodes = 0;
  private unitBudget?: UnitBudget;
  private readonly watchdogMs: number;
  private readonly backoffs: readonly [number, number, number];
  private readonly random: () => number;
  private readonly pause = () => {
    this.stopReason ??= 'paused';
    // Revoke dispatch now. The caller must still wait for the action to drain
    // (or for the existing deadline/watchdog to require a reopen).
    this.controller.abort();
  };

  constructor(
    private readonly external: AbortSignal | undefined,
    options: RestoreRecoveryOptions,
  ) {
    this.watchdogMs = options.watchdogMs ?? 15_000;
    this.backoffs = options.backoffsMs ?? [500, 1_500, 4_000];
    this.random = options.random ?? Math.random;
    this.timedOut = new Promise((resolve) => {
      this.resolveTimeout = resolve;
    });
    this.heartbeat();
    if (external?.aborted) this.pause();
    else external?.addEventListener('abort', this.pause, { once: true });
  }

  private timeout = (): void => {
    this.stopReason = 'needs-reopen';
    this.controller.abort();
    this.resolveTimeout({ reason: 'needs-reopen' });
    this.clearTimers();
  };

  private clearTimers(): void {
    clearTimeout(this.watchdog);
    this.watchdogAt = Infinity;
    this.finishEpisode();
  }

  private checkDeadline(): void {
    if (performance.now() >= Math.min(this.watchdogAt, this.deadlineAt)) this.timeout();
  }

  /** Called only once the action has actually settled and released the lock. */
  settle(): RestoreStop | undefined {
    this.checkDeadline();
    this.clearTimers();
    this.external?.removeEventListener('abort', this.pause);
    return this.stopReason;
  }

  check = (): void => {
    this.checkDeadline();
    this.controller.signal.throwIfAborted();
  };

  /** I/O progress extends only the no-progress watchdog, not an open episode. */
  heartbeat = (): void => {
    this.check();
    clearTimeout(this.watchdog);
    this.watchdogAt = performance.now() + this.watchdogMs;
    this.watchdog = setTimeout(this.timeout, this.watchdogMs);
  };

  private setDeadline(at: number): void {
    clearTimeout(this.deadline);
    this.deadlineAt = at;
    if (this.stopReason !== 'needs-reopen' && Number.isFinite(at)) {
      this.deadline = setTimeout(this.timeout, Math.max(0, at - performance.now()));
    }
  }

  private finishEpisode(): void {
    this.setDeadline(Infinity);
    if (this.recoveryStarted !== undefined) {
      this.foregroundWaiting += performance.now() - this.recoveryStarted;
      this.recoveryStarted = undefined;
    }
  }

  private async wait(ms: number): Promise<void> {
    this.check();
    const signal = this.controller.signal;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
    this.check();
  }

  /** A unit must reconcile its durable outcome at entry, including on retries. */
  async retry<T>(db: HipFolioDb, unit: () => Promise<T>): Promise<T> {
    this.check();
    const budget: UnitBudget = { episodes: 0 };
    this.unitBudget = budget;
    try {
      try {
        const result = await unit();
        this.heartbeat();
        return result;
      } catch (error) {
        // Source failures already spent their exact-range allowance. Replaying
        // the archive prefix cannot make an exhausted range budget fresh.
        if (isUnavailableRestoreSource(error)) throw error;
        return await this.recover(budget, error, unit, db);
      }
    } finally {
      this.unitBudget = undefined;
    }
  }

  /** Retry the same offset/length before disturbing decoder or target state. */
  async retryRange<T>(read: () => Promise<T>): Promise<T> {
    this.check();
    try {
      const result = await read();
      this.heartbeat();
      return result;
    } catch (error) {
      // If a unit is already recovering, let its episode own the failure;
      // never stack a second timer or a fresh set of attempts underneath it.
      if (!this.unitBudget || this.recoveryStarted !== undefined) throw error;
      return await this.recover(this.unitBudget, error, read);
    }
  }

  private async recover<T>(
    budget: UnitBudget,
    failure: unknown,
    unit: () => Promise<T>,
    db?: HipFolioDb,
  ): Promise<T> {
    this.check();
    if (
      !retryable(failure) ||
      budget.episodes >= 2 ||
      this.episodes >= 8 ||
      this.foregroundWaiting >= 60_000
    )
      throw failure;

    budget.episodes++;
    this.episodes++;
    this.recoveryStarted = performance.now();
    const end = this.recoveryStarted + Math.min(20_000, 60_000 - this.foregroundWaiting);
    this.setDeadline(end);
    try {
      for (const delay of this.backoffs) {
        await this.wait(delay * (0.8 + this.random() * 0.4));
        try {
          if (db && isIdbDisconnect(failure)) {
            this.setDeadline(Math.min(end, performance.now() + 5_000));
            try {
              await db.reopenForMetadataRecovery();
              this.check();
            } finally {
              this.checkDeadline();
              this.setDeadline(end);
            }
          }
          // Reopening and successful prefix I/O prove neither the failed
          // operation nor its outcome. Keep the episode open until the safe
          // unit actually succeeds (including any required reconciliation).
          const result = await unit();
          this.heartbeat();
          return result;
        } catch (error) {
          this.check();
          if (!retryable(error)) throw error;
          failure = error;
        }
      }
      throw failure;
    } finally {
      this.finishEpisode();
    }
  }
}
