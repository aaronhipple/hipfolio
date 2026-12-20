// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { db } from '../../storage/db';
import { RestoreRecovery, RestoreSourceError } from './restoreRecovery';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sourceFailure = () => new RestoreSourceError(new DOMException('', 'NotReadableError'));

function recovery() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  return new RestoreRecovery(undefined, { random: () => 0.5 });
}

afterEach(() => vi.useRealTimers());

it('keeps the shared 20s deadline through repeated failure and successful retry prefixes', async () => {
  const execution = recovery();
  const failure = new DOMException('Connection is lost', 'UnknownError');
  const unit = vi.fn(async () => {
    // An initial failure followed by two progressively reading attempts that
    // still have not resolved the failed operation (or its outcome).
    if (unit.mock.calls.length > 1) {
      for (let i = 0; i < 3; i++) {
        await delay(3_500);
        execution.heartbeat();
      }
    }
    throw failure;
  });
  const run = execution.retry(db, unit).catch((error: unknown) => error);
  const timedOut = vi.fn();
  void execution.timedOut.then(timedOut);
  await vi.advanceTimersByTimeAsync(19_999);
  expect(timedOut).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(timedOut).toHaveBeenCalledWith({ reason: 'needs-reopen' });
  expect(unit).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(await run).toMatchObject({ name: 'AbortError' });
  expect(execution.settle()).toBe('needs-reopen');
});

it('shares the per-unit and foreground episode caps with exact-range retries', async () => {
  const execution = recovery();
  const read = () =>
    vi.fn<() => Promise<void>>().mockRejectedValueOnce(sourceFailure()).mockResolvedValue();
  try {
    for (let i = 0; i < 4; i++) {
      const reads = [read(), read(), read()];
      const outcome = execution
        .retry(db, async () => {
          for (const range of reads) await execution.retryRange(range);
        })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await outcome).toBeInstanceOf(RestoreSourceError);
      expect(reads.map((range) => range.mock.calls.length)).toEqual([2, 2, 1]);
    }
    const next = read();
    await expect(execution.retry(db, () => execution.retryRange(next))).rejects.toBeInstanceOf(
      RestoreSourceError,
    );
    expect(next).toHaveBeenCalledTimes(1);
  } finally {
    execution.settle();
  }
});

it('bounds the last episode by the remaining foreground time, not a fresh 20s', async () => {
  const execution = recovery();
  const unit = () =>
    vi
      .fn(async () => {
        await delay(9_000);
        execution.heartbeat();
        await delay(9_000);
      })
      .mockRejectedValueOnce(new DOMException('Connection is lost', 'UnknownError'));
  for (let i = 0; i < 3; i++) {
    const run = execution.retry(db, unit());
    await vi.advanceTimersByTimeAsync(18_500);
    await run;
  }
  const run = execution.retry(db, unit()).catch((error: unknown) => error);
  const timedOut = vi.fn();
  void execution.timedOut.then(timedOut);
  await vi.advanceTimersByTimeAsync(4_499);
  expect(timedOut).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(timedOut).toHaveBeenCalledWith({ reason: 'needs-reopen' });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await run).toMatchObject({ name: 'AbortError' });
  execution.settle();
});
