import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CheckpointReportSchema,
  type DiagnosticReport,
  DiagnosticReportSchema,
} from './reportSchema';
import type { TransferFields } from './transferTrace';

type RecorderModule = typeof import('./recorder');
type TraceModule = typeof import('./transferTrace');
type DexieModule = typeof import('dexie').default;

const STORAGE_KEY = 'hipfolio.diagnostics';

class FakeStorage {
  readonly data = new Map<string, string>();

  readonly getItem = vi.fn((key: string): string | null => this.data.get(key) ?? null);

  readonly setItem = vi.fn((key: string, value: string): void => {
    this.data.set(key, value);
  });

  readonly removeItem = vi.fn((key: string): void => {
    this.data.delete(key);
  });
}

class FakeLockManager {
  readonly request = vi.fn(
    async (
      _name: string,
      _options: { mode: 'exclusive' },
      callback: () => void,
    ): Promise<unknown> => callback(),
  );
}

interface SavedDescriptor {
  target: object;
  key: string;
  descriptor: PropertyDescriptor | undefined;
}

const savedDescriptors: SavedDescriptor[] = [];
let fakeStorage: FakeStorage;
let lockManager: FakeLockManager;

function defineValue(target: object, key: string, value: unknown): void {
  savedDescriptors.push({
    target,
    key,
    descriptor: Object.getOwnPropertyDescriptor(target, key),
  });
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
}

function defineWindowGlobal(name: string, value: unknown): void {
  const targets = new Set<object>([globalThis]);
  if (typeof window !== 'undefined') targets.add(window);
  for (const target of targets) defineValue(target, name, value);
}

function restoreDescriptors(): void {
  while (savedDescriptors.length > 0) {
    const saved = savedDescriptors.pop();
    if (!saved) continue;
    if (saved.descriptor) {
      Object.defineProperty(saved.target, saved.key, saved.descriptor);
    } else {
      Reflect.deleteProperty(saved.target, saved.key);
    }
  }
}

async function loadModules(): Promise<{
  Dexie: DexieModule;
  recorder: RecorderModule;
  trace: TraceModule;
}> {
  vi.resetModules();
  const Dexie = (await import('dexie')).default;
  const recorder = await import('./recorder');
  const trace = await import('./transferTrace');
  return { Dexie, recorder, trace };
}

async function settlePromises(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settlePromises();
}

function storedRaw(): string {
  const raw = fakeStorage.data.get(STORAGE_KEY);
  if (raw === undefined) throw new Error('expected diagnostics storage');
  return raw;
}

function parseReport(raw: string): DiagnosticReport {
  const parsed: unknown = JSON.parse(raw);
  expect(DiagnosticReportSchema.safeParse(parsed).success).toBe(true);
  return parsed as DiagnosticReport;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
  fakeStorage = new FakeStorage();
  lockManager = new FakeLockManager();
  defineWindowGlobal('localStorage', fakeStorage);
  defineWindowGlobal('BroadcastChannel', undefined);
  defineValue(navigator, 'locks', lockManager);
});

afterEach(() => {
  vi.clearAllTimers();
  restoreDescriptors();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('transfer trace diagnostics', () => {
  it('retains a private, specific extraction failure under burst and wrapper errors', async () => {
    const { recorder, trace: traceModule } = await loadModules();
    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'onboarding');
    trace.event('extract-verify', 'started');
    for (let ordinal = 1; ordinal <= 80; ordinal++) {
      trace.event(
        'extract-verify',
        'ok',
        {
          extractStep: { stage: 'candidate-lookup', result: 'present', entryOrdinal: ordinal },
        },
        false,
      );
    }
    // Unknown keys cannot be serialized into the typed extract evidence.
    trace.event(
      'extract-verify',
      'ok',
      {
        extractStep: { stage: 'candidate-lookup', result: 'present', path: 'SECRET_PATH' },
      } as unknown as TransferFields,
      false,
    );
    const fields = {
      irreversible: 'not-committed',
      durationMs: 12,
      count: 3,
      bytes: 1536,
      extractStep: {
        stage: 'candidate-read',
        result: 'timeout',
        attempt: 2,
        entryOrdinal: 81,
        offset: 1536,
      },
    } as const;
    const readStack = vi.fn(() => ['SECRET_STACK']);
    trace.event(
      'extract-verify',
      'error',
      Object.defineProperty(fields, 'stackFrames', { get: readStack }),
    );
    trace.event('extract-verify', 'error', { code: 'extract-verify-failed' });
    await advance(1_000);

    expect(readStack).not.toHaveBeenCalled();
    const raw = storedRaw();
    expect(raw).not.toContain('SECRET');
    const checkpoint = CheckpointReportSchema.parse(JSON.parse(raw));
    expect(checkpoint.version).toBe(1);
    expect(checkpoint.events).toEqual([
      expect.objectContaining({ phase: 'extract-verify', outcome: 'error', ...fields }),
    ]);
    const [event] = checkpoint.events;
    expect(
      CheckpointReportSchema.safeParse({
        ...checkpoint,
        events: [{ ...event, extractStep: { ...event?.extractStep, path: 'SECRET_PATH' } }],
      }).success,
    ).toBe(false);
    expect(
      CheckpointReportSchema.safeParse({
        ...checkpoint,
        events: [{ ...event, extractStep: undefined }],
      }).success,
    ).toBe(true);
  });
  it('does not touch storage or sample storage estimates while recording is disabled', async () => {
    const estimate = vi.fn(async () => ({ usage: 1024, quota: 2048 }));
    defineValue(navigator, 'storage', { estimate });
    const { recorder, trace: traceModule } = await loadModules();

    const trace = traceModule.startTransferTrace('import', 'transfer');
    trace.event('preview', 'started');
    trace.event('preview', 'ok', { count: 1 });
    trace.event('commit', 'error', {
      code: 'unknown',
      message: 'SECRET_DISABLED_MESSAGE',
    } as unknown as TransferFields);

    expect(estimate).not.toHaveBeenCalled();
    expect(fakeStorage.getItem).not.toHaveBeenCalled();
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(fakeStorage.removeItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();
    expect(recorder.diagnosticStatus.value.enabled).toBe(false);

    const report = parseReport(recorder.getDiagnosticReport());
    expect(report.events).toEqual([]);
  });

  it('records direction and operation across preview/restore and prepare/package/handoff', async () => {
    const { recorder, trace: traceModule } = await loadModules();
    await recorder.enableDiagnostics();

    const preview = traceModule.startTransferTrace('import', 'transfer');
    preview.event('preview', 'started');
    preview.event('preview', 'ok', { count: 1 });

    const restore = traceModule.startTransferTrace('import', 'service');
    restore.event('commit', 'started', { irreversible: 'pending' });
    restore.event('commit', 'ok', { irreversible: 'committed', count: 2 });
    restore.event('post-commit', 'ok', { irreversible: 'committed', count: 0 });

    const exportTrace = traceModule.startTransferTrace('export', 'transfer');
    exportTrace.event('prepare', 'started');
    exportTrace.event('prepare', 'ok');
    exportTrace.event('package', 'started');
    exportTrace.event('package', 'ok', { bytes: 128 });
    exportTrace.event('handoff', 'started', { delivery: 'download', handoff: 'requested' });
    exportTrace.event('handoff', 'ok', { delivery: 'download', handoff: 'unconfirmed' });

    const report = parseReport(recorder.getDiagnosticReport());
    const events = report.events;
    expect(events).toHaveLength(11);

    const previewEvents = events.slice(0, 2);
    expect(previewEvents.every((event) => event.direction === 'import')).toBe(true);
    expect(previewEvents.every((event) => event.entry === 'transfer')).toBe(true);
    expect(previewEvents.every((event) => event.operation === 1)).toBe(true);

    const restoreEvents = events.slice(2, 5);
    expect(restoreEvents.every((event) => event.direction === 'import')).toBe(true);
    expect(restoreEvents.every((event) => event.entry === 'service')).toBe(true);
    expect(restoreEvents.every((event) => event.operation === 2)).toBe(true);

    const exportEvents = events.slice(5);
    expect(exportEvents.every((event) => event.direction === 'export')).toBe(true);
    expect(exportEvents.every((event) => event.entry === 'transfer')).toBe(true);
    expect(exportEvents.every((event) => event.operation === 3)).toBe(true);
    expect(new Set(exportEvents.map((event) => event.phase))).toEqual(
      new Set(['prepare', 'package', 'handoff']),
    );
  });

  it('ignores stale in-flight traces after clear and re-enable', async () => {
    const { recorder, trace: traceModule } = await loadModules();
    await recorder.enableDiagnostics();

    const oldTrace = traceModule.startTransferTrace('import', 'transfer');
    oldTrace.event('preview', 'started');

    await recorder.clearDiagnostics();
    oldTrace.event('preview', 'error', { code: 'preview-failed' });
    expect(parseReport(recorder.getDiagnosticReport()).events).toEqual([]);

    await recorder.enableDiagnostics();
    const freshTrace = traceModule.startTransferTrace('import', 'transfer');
    oldTrace.event('commit', 'ok', { irreversible: 'committed', count: 9 });
    freshTrace.event('preview', 'error', { code: 'preview-failed' });

    const report = parseReport(recorder.getDiagnosticReport());
    expect(report.events).toHaveLength(1);
    expect(report.events[0]).toMatchObject({
      phase: 'preview',
      outcome: 'error',
      code: 'preview-failed',
      operation: 1,
      direction: 'import',
      entry: 'transfer',
    });

    await advance(250);
    const checkpointRaw = storedRaw();
    const checkpoint = JSON.parse(checkpointRaw) as DiagnosticReport;
    expect(CheckpointReportSchema.safeParse(checkpoint).success).toBe(true);
    expect(checkpoint.events).toHaveLength(1);
    expect(checkpoint.events[0]).toMatchObject({
      phase: 'preview',
      outcome: 'error',
      code: 'preview-failed',
      operation: 1,
      direction: 'import',
    });
  });

  it('drops raw messages, filenames, keys, hashes, and arbitrary fields from serialized reports', async () => {
    const { recorder, trace: traceModule } = await loadModules();
    await recorder.enableDiagnostics();

    const trace = traceModule.startTransferTrace('import', 'transfer');
    const secrets = [
      'SECRET_MESSAGE',
      'SECRET_FILENAME.pdf',
      'SECRET_STACK',
      'SECRET_KEY',
      'SECRET_TITLE',
      'SECRET_PATH',
      'SECRET_NESTED',
      'f'.repeat(64),
      'e'.repeat(64),
    ];
    const hostileFields = {
      direction: 'import',
      code: 'preview-failed',
      bytes: 12,
      count: 3,
      usageBytes: 100,
      quotaBytes: 200,
      message: 'SECRET_MESSAGE /private/SECRET_PATH',
      filename: 'SECRET_FILENAME.pdf',
      stack: 'SECRET_STACK',
      key: 'SECRET_KEY',
      keys: ['SECRET_KEY'],
      title: 'SECRET_TITLE',
      hash: 'f'.repeat(64),
      blobHash: 'e'.repeat(64),
      path: '/private/SECRET_PATH',
      nested: { secret: 'SECRET_NESTED' },
    } as unknown as TransferFields;

    trace.event('preview', 'error', hostileFields);

    const raw = recorder.getDiagnosticReport();
    for (const secret of secrets) {
      expect(raw).not.toContain(secret);
    }
    const report = parseReport(raw);
    expect(report.events).toHaveLength(1);
    expect(report.events[0]).toMatchObject({
      phase: 'preview',
      outcome: 'error',
      code: 'preview-failed',
      direction: 'import',
      bytes: 12,
      count: 3,
      usageBytes: 100,
      quotaBytes: 200,
    });
    expect(Object.keys(report.events[0]).sort()).toEqual(
      [
        'at',
        'bytes',
        'code',
        'count',
        'direction',
        'entry',
        'operation',
        'outcome',
        'phase',
        'quotaBytes',
        'subsystem',
        'usageBytes',
      ].sort(),
    );

    await advance(250);
    const checkpointRaw = storedRaw();
    for (const secret of secrets) {
      expect(checkpointRaw).not.toContain(secret);
    }
    const checkpointParsed: unknown = JSON.parse(checkpointRaw);
    expect(CheckpointReportSchema.safeParse(checkpointParsed).success).toBe(true);
  });

  it('does not pin a new operation checkpoint to a previous confirmed commit', async () => {
    const { recorder, trace: traceModule } = await loadModules();
    await recorder.enableDiagnostics();

    const first = traceModule.startTransferTrace('import', 'service');
    first.event('commit', 'ok', { irreversible: 'committed', count: 1 });
    first.event('post-commit', 'error', {
      code: 'post-commit-failed',
      irreversible: 'committed',
    });
    await advance(250);

    const firstCheckpoint = JSON.parse(storedRaw()) as DiagnosticReport;
    expect(firstCheckpoint.events).toHaveLength(1);
    expect(firstCheckpoint.events[0]).toMatchObject({
      phase: 'post-commit',
      outcome: 'error',
      code: 'post-commit-failed',
      irreversible: 'committed',
      operation: 1,
    });

    const second = traceModule.startTransferTrace('export', 'transfer');
    second.event('preview', 'error', { code: 'preview-failed' });
    await advance(250);

    const secondCheckpoint = JSON.parse(storedRaw()) as DiagnosticReport;
    expect(CheckpointReportSchema.safeParse(secondCheckpoint).success).toBe(true);
    expect(secondCheckpoint.events).toHaveLength(1);
    expect(secondCheckpoint.events[0]).toMatchObject({
      phase: 'preview',
      outcome: 'error',
      code: 'preview-failed',
      operation: 2,
      direction: 'export',
    });
    expect(secondCheckpoint.events[0]).not.toHaveProperty('irreversible');
    expect(secondCheckpoint.events[0]).not.toHaveProperty('irreversibleStatus');

    const report = parseReport(recorder.getDiagnosticReport());
    const firstOperationPostCommit = report.events.find(
      (event) => event.operation === 1 && event.phase === 'post-commit',
    );
    expect(firstOperationPostCommit).toMatchObject({ irreversible: 'committed' });
    const secondOperationPreview = report.events.find(
      (event) => event.operation === 2 && event.phase === 'preview',
    );
    expect(secondOperationPreview).toMatchObject({ code: 'preview-failed' });
    expect(secondOperationPreview).not.toHaveProperty('irreversible');
  });

  it('classifies quota only from trusted DOMException and official Dexie errors', async () => {
    const { Dexie, trace: traceModule } = await loadModules();

    expect(
      traceModule.transferErrorCode(new DOMException('SECRET_QUOTA', 'QuotaExceededError')),
    ).toBe('quota-exceeded');

    const spoofed = new Error('QuotaExceededError SECRET_SPOOFED');
    spoofed.name = 'QuotaExceededError';
    expect(traceModule.transferErrorCode(spoofed)).toBe('unknown');
    expect(
      traceModule.transferErrorCode({ name: 'QuotaExceededError', message: 'SECRET_OBJECT' }),
    ).toBe('unknown');

    const dexieQuota = Object.create(Dexie.DexieError.prototype) as Error;
    Object.defineProperty(dexieQuota, 'name', { value: 'QuotaExceededError', configurable: true });
    dexieQuota.message = 'SECRET_DEXIE_QUOTA';
    expect(traceModule.transferErrorCode(dexieQuota)).toBe('quota-exceeded');
    const wrapClosed = (inner: DOMException) =>
      new Dexie.DatabaseClosedError(new Dexie.OpenFailedError(inner));
    expect(
      traceModule.transferErrorCode(
        wrapClosed(new DOMException('SECRET_QUOTA', 'QuotaExceededError')),
      ),
    ).toBe('quota-exceeded');
    expect(
      traceModule.transferErrorCode(wrapClosed(new DOMException('SECRET_UNKNOWN', 'UnknownError'))),
    ).toBe('unknown');
    expect(traceModule.transferErrorCode(new Dexie.InvalidStateError('SECRET_STATE'))).toBe(
      'unknown',
    );

    const dexieClosed = Object.create(Dexie.DexieError.prototype) as Error;
    Object.defineProperty(dexieClosed, 'name', {
      value: 'DatabaseClosedError',
      configurable: true,
    });
    dexieClosed.message = 'SECRET_DEXIE_CLOSED';
    expect(traceModule.transferErrorCode(dexieClosed)).toBe('idb-reconnect');

    const dexieOther = Object.create(Dexie.DexieError.prototype) as Error;
    Object.defineProperty(dexieOther, 'name', { value: 'DataError', configurable: true });
    expect(traceModule.transferErrorCode(dexieOther)).toBe('unknown');

    expect(traceModule.transferErrorCode(new DOMException('SECRET_ABORT', 'AbortError'))).toBe(
      'unknown',
    );
    const hostile = Object.defineProperty({}, 'name', {
      get() {
        throw new Error('SECRET_GETTER');
      },
    });
    expect(traceModule.transferErrorCode(hostile)).toBe('unknown');

    const tagged = new Error('SECRET_TAGGED');
    expect(traceModule.tagTransferError(tagged, 'blob-write-failed')).toBe(tagged);
    expect(traceModule.transferErrorCode(tagged)).toBe('blob-write-failed');
    const invalidTag = new Error('SECRET_INVALID_TAG');
    traceModule.tagTransferError(invalidTag, 'not-a-code' as never);
    expect(traceModule.transferErrorCode(invalidTag)).toBe('unknown');
  });

  it('returns undefined for disabled traces and records one bounded archive summary checkpoint', async () => {
    const { recorder, trace: traceModule } = await loadModules();
    const disabled = traceModule.startTransferTrace('import', 'service');
    expect(traceModule.createRestoreArchiveTrace(disabled, 'preview')).toBeUndefined();

    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'service');
    const archive = traceModule.createRestoreArchiveTrace(trace, 'extract-verify');
    expect(archive).toBeDefined();
    if (!archive) return;

    archive.range(512);
    archive.range(64);
    archive.range(Number.NaN);
    archive.range(-1);
    archive.decoder(0, 65536, 0);
    archive.decoder(100, 65536, 16);
    archive.decoder(50, 131072, 32);
    archive.pending(100);
    archive.pending(20);
    archive.pending(4096);
    archive.fail('decode');
    archive.fail('crc');

    // Per-chunk observations remain in memory only.
    expect(parseReport(recorder.getDiagnosticReport()).events).toEqual([]);

    archive.finish('failed');
    archive.finish('ok');
    const report = parseReport(recorder.getDiagnosticReport());
    expect(report.events).toHaveLength(1);
    const summary = {
      rangeCount: 2,
      rangeBytes: 576,
      maxRangeBytes: 512,
      decoderOutputBytes: 150,
      maxDecoderAllocationBytes: 131072,
      maxDecoderRetainedInputBytes: 32,
      peakPendingBytes: 4096,
      failure: 'decode',
    };
    expect(report.events[0]).toMatchObject({
      phase: 'extract-verify',
      outcome: 'error',
      direction: 'import',
      restoreArchive: summary,
    });

    await advance(250);
    const checkpoint = CheckpointReportSchema.parse(JSON.parse(storedRaw()));
    expect(checkpoint.events).toHaveLength(1);
    expect(checkpoint.events[0]).toMatchObject({
      phase: 'extract-verify',
      outcome: 'error',
      restoreArchive: summary,
    });
    expect(
      CheckpointReportSchema.safeParse({
        ...checkpoint,
        events: [
          {
            ...checkpoint.events[0],
            restoreArchive: { ...summary, privateKey: 'SECRET_PRIVATE' },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it.each([
    { evidence: 'archive only', code: 'extract-verify-failed', irreversible: 'partial' },
    { evidence: 'quota', code: 'quota-exceeded', irreversible: 'partial' },
    { evidence: 'commit', code: 'extract-verify-failed', irreversible: 'committed' },
  ] as const)('retains archive checkpoint details with $evidence evidence', async (testCase) => {
    const { recorder, trace: traceModule } = await loadModules();
    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'transfer');
    if (testCase.evidence === 'commit') trace.event('commit', 'ok', { irreversible: 'committed' });
    const archive = traceModule.createRestoreArchiveTrace(trace, 'extract-verify');
    if (!archive) throw new Error('Expected an active archive trace');
    archive.range(512);
    archive.fail('sink-write');
    archive.finish('failed');
    if (testCase.evidence === 'quota') {
      trace.event('result', 'error', { code: 'quota-exceeded', irreversible: 'partial' });
    }
    trace.event('result', 'error', {
      code: 'extract-verify-failed',
      irreversible: 'partial',
      writtenPdfCount: 1,
      skippedPdfCount: 2,
    });
    expect(parseReport(recorder.getDiagnosticReport()).events).toContainEqual(
      expect.objectContaining({ phase: 'result', code: 'extract-verify-failed' }),
    );
    await advance(250);
    const checkpoint = CheckpointReportSchema.parse(JSON.parse(storedRaw()));
    expect(checkpoint.events).toHaveLength(1);
    expect(checkpoint.events[0]).toMatchObject({
      phase: 'extract-verify',
      code: testCase.code,
      irreversible: testCase.irreversible,
      writtenPdfCount: 1,
      skippedPdfCount: 2,
      restoreArchive: { failure: 'sink-write', rangeBytes: 512 },
    });
  });

  it('bounds archive summary counters and checkpoints a successful preview summary', async () => {
    const { recorder, trace: traceModule } = await loadModules();
    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'service');
    const archive = traceModule.createRestoreArchiveTrace(trace, 'preview');
    expect(archive).toBeDefined();
    if (!archive) return;

    archive.range(Number.MAX_SAFE_INTEGER);
    archive.range(Number.MAX_SAFE_INTEGER);
    archive.decoder(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    archive.decoder(Number.MAX_SAFE_INTEGER, 1, 1);
    archive.pending(Number.MAX_SAFE_INTEGER);
    archive.fail('index');
    archive.finish('ok');

    const report = parseReport(recorder.getDiagnosticReport());
    expect(report.events).toHaveLength(1);
    expect(report.events[0]).toMatchObject({
      phase: 'preview',
      outcome: 'ok',
      restoreArchive: {
        rangeCount: 2,
        rangeBytes: Number.MAX_SAFE_INTEGER,
        maxRangeBytes: Number.MAX_SAFE_INTEGER,
        decoderOutputBytes: Number.MAX_SAFE_INTEGER,
        maxDecoderAllocationBytes: Number.MAX_SAFE_INTEGER,
        maxDecoderRetainedInputBytes: Number.MAX_SAFE_INTEGER,
        peakPendingBytes: Number.MAX_SAFE_INTEGER,
        failure: 'index',
      },
    });

    await advance(250);
    const checkpoint = CheckpointReportSchema.parse(JSON.parse(storedRaw()));
    expect(checkpoint.events).toHaveLength(1);
    expect(checkpoint.events[0]?.restoreArchive?.decoderOutputBytes).toBe(Number.MAX_SAFE_INTEGER);
  });
});
