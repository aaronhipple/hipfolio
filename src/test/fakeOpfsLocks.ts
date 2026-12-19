import type { OpfsLock, OpfsLockManager } from '../storage/opfsLocks';

/** Deterministic origin-wide exclusive lock queue for storage tests. */
export class FakeOpfsLockManager implements OpfsLockManager {
  private readonly tails = new Map<string, Promise<void>>();
  readonly requests: string[] = [];
  readonly active = new Set<string>();

  request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: (lock: OpfsLock) => T | Promise<T>,
  ): Promise<T> {
    this.requests.push(name);
    const previous = this.tails.get(name) ?? Promise.resolve();
    const run = (async () => {
      await previous;
      this.active.add(name);
      try {
        return await callback({ name, mode: options.mode });
      } finally {
        this.active.delete(name);
      }
    })();
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(name, tail);
    void tail.then(() => {
      if (this.tails.get(name) === tail) this.tails.delete(name);
    });
    return run;
  }
}

export function installFakeOpfsLocks(manager = new FakeOpfsLockManager()): FakeOpfsLockManager {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: manager,
  });
  return manager;
}
