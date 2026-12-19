import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPFS_DIAGNOSTIC_LIMITS, type OpfsRestoreFailureDetails } from '../storage/opfsFailure';
import {
  CheckpointReportSchema,
  DIAGNOSTIC_TTL_MS,
  type DiagnosticEvent,
  type DiagnosticReport,
  DiagnosticReportSchema,
  DiagnosticRevocationSchema,
  MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
  MAX_DIAGNOSTIC_EVENTS,
  MAX_DIAGNOSTIC_REPORT_BYTES,
  MAX_DROPPED_EVENTS,
  OpfsRestoreFailureSchema,
} from './reportSchema';

type RecorderModule = typeof import('./recorder');

const STORAGE_KEY = 'hipfolio.diagnostics';
const EVENT_KEYS = new Set([
  'subsystem',
  'phase',
  'outcome',
  'stackFrames',
  'opfsRestore',
  'code',
  'irreversible',
  'irreversibleStatus',
  'at',
  'durationMs',
  'bytes',
  'count',
]);
const TOP_LEVEL_KEYS = new Set([
  'version',
  'reportId',
  'createdAt',
  'expiresAt',
  'build',
  'environment',
  'events',
  'dropped',
  'checkpoint',
]);
const OFF_STATUS = {
  enabled: false,
  persisted: false,
  recovered: false,
  hasReport: false,
  clearFailed: false,
};
const SECRETS = [
  'SECRET_INCIDENT',
  'SECRET_MESSAGE',
  'SECRET_STACK',
  'SECRET_URL',
  'SECRET_FILE',
  'SECRET_NESTED',
  'SECRET_RENDER_FAILURE',
];

class FakeStorage {
  readonly data = new Map<string, string>();
  getError: Error | null = null;
  setError: Error | null = null;
  removeError: Error | null = null;

  readonly getItem = vi.fn((key: string): string | null => {
    if (this.getError) throw this.getError;
    return this.data.get(key) ?? null;
  });

  readonly setItem = vi.fn((key: string, value: string): void => {
    if (this.setError) throw this.setError;
    this.data.set(key, value);
  });

  readonly removeItem = vi.fn((key: string): void => {
    if (this.removeError) throw this.removeError;
    this.data.delete(key);
  });

  readonly clear = vi.fn((): void => {
    this.data.clear();
  });

  readonly key = vi.fn((index: number): string | null => {
    return Array.from(this.data.keys())[index] ?? null;
  });

  get length(): number {
    return this.data.size;
  }

  resetCalls(): void {
    this.getItem.mockClear();
    this.setItem.mockClear();
    this.removeItem.mockClear();
    this.clear.mockClear();
    this.key.mockClear();
  }
}

class FakeLockManager {
  fail: Error | null = null;

  readonly request = vi.fn(
    async (
      _name: string,
      _options: { mode: 'exclusive' },
      callback: () => void,
    ): Promise<unknown> => {
      if (this.fail) throw this.fail;
      return callback();
    },
  );

  resetCalls(): void {
    this.request.mockClear();
  }
}

class FakeBroadcastChannel {
  static readonly channels = new Set<FakeBroadcastChannel>();
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(readonly name: string) {
    FakeBroadcastChannel.channels.add(this);
  }

  postMessage(data: unknown): void {
    for (const channel of Array.from(FakeBroadcastChannel.channels)) {
      if (channel !== this && channel.name === this.name) {
        channel.onmessage?.({ data });
      }
    }
  }

  close(): void {
    FakeBroadcastChannel.channels.delete(this);
  }

  unref(): void {}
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
  for (const target of targets) {
    defineValue(target, name, value);
  }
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

async function loadRecorder(): Promise<RecorderModule> {
  vi.resetModules();
  return import('./recorder');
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

function heavyMultibyteIncident(id: number): Error {
  const error = new Error('');
  error.stack = Array.from(
    { length: 15 },
    (_, index) => `at heavy${id}_${index} (/${'\u0800'.repeat(480)}.js:${index + 1}:2)`,
  ).join('\n');
  return error;
}

function makeCheckpointReport(now: number): Record<string, unknown> {
  return {
    version: 1,
    reportId: `report-${'a'.repeat(24)}`,
    createdAt: now,
    expiresAt: now + DIAGNOSTIC_TTL_MS,
    build: 'dev',
    events: [
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
      },
    ],
    dropped: 0,
    checkpoint: true,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
  fakeStorage = new FakeStorage();
  lockManager = new FakeLockManager();
  FakeBroadcastChannel.channels.clear();
  defineWindowGlobal('localStorage', fakeStorage);
  defineWindowGlobal('BroadcastChannel', FakeBroadcastChannel);
  defineValue(navigator, 'locks', lockManager);
});

afterEach(() => {
  vi.clearAllTimers();
  restoreDescriptors();
  FakeBroadcastChannel.channels.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('diagnostic recorder', () => {
  it('performs no storage or lock I/O when recording is disabled', async () => {
    const recorder = await loadRecorder();
    expect(recorder.DIAGNOSTIC_STORAGE_KEY).toBe(STORAGE_KEY);
    expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);

    recorder.initializeDiagnostics();
    expect(fakeStorage.getItem).toHaveBeenCalledTimes(1);
    fakeStorage.resetCalls();
    lockManager.resetCalls();

    recorder.recordDiagnostic({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'error',
      code: 'chunk-failed',
      irreversible: 'unknown',
    });
    recorder.recordDiagnostic({
      subsystem: 'not-allowed',
      phase: 'render',
      outcome: 'error',
    } as unknown as DiagnosticEvent);
    recorder.recordDiagnostic(
      {
        subsystem: 'app',
        phase: 'render',
        outcome: 'error',
      },
      true,
      new Error('SECRET_INCIDENT'),
    );

    const report = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(report.events).toEqual([]);
    expect(fakeStorage.getItem).not.toHaveBeenCalled();
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(fakeStorage.removeItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();
    expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);
  });

  it('exports allowlisted events only and keeps hostile values out of bytes', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    expect(recorder.diagnosticStatus.value).toEqual({
      enabled: true,
      persisted: true,
      recovered: false,
      hasReport: false,
      clearFailed: false,
    });

    const incident = new Error('SECRET_INCIDENT /private/library/song.pdf');
    const hostileEvent = {
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'error',
      code: 'chunk-failed',
      irreversible: 'unknown',
      irreversibleStatus: 'started',
      durationMs: 42,
      bytes: 1234,
      count: 2,
      message: 'SECRET_MESSAGE /Users/me/book.pdf',
      stack: 'SECRET_STACK',
      url: 'https://example.invalid/SECRET_URL',
      filename: 'SECRET_FILE.pdf',
      nested: { secret: 'SECRET_NESTED' },
    } as unknown as DiagnosticEvent;
    recorder.recordDiagnostic(hostileEvent, true, incident);
    recorder.recordDiagnostic(hostileEvent, true, incident);

    recorder.recordDiagnostic({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'started',
      durationMs: DIAGNOSTIC_TTL_MS + 1,
      bytes: Number.NaN,
      count: Number.POSITIVE_INFINITY,
    } as unknown as DiagnosticEvent);

    recorder.recordDiagnostic({
      subsystem: 'raw-secret',
      phase: 'render',
      outcome: 'error',
    } as unknown as DiagnosticEvent);
    recorder.recordDiagnostic({
      subsystem: 'app',
      phase: 'invalid-phase',
      outcome: 'error',
    } as unknown as DiagnosticEvent);
    recorder.recordDiagnostic({
      subsystem: 'app',
      phase: 'render',
      outcome: 'ok',
      code: 'not-a-code',
    } as unknown as DiagnosticEvent);

    const raw = recorder.getDiagnosticReport();
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_REPORT_BYTES,
    );
    for (const secret of SECRETS) {
      expect(raw).not.toContain(secret);
    }

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(DiagnosticReportSchema.safeParse(parsed).success).toBe(true);
    for (const key of Object.keys(parsed)) {
      expect(TOP_LEVEL_KEYS.has(key)).toBe(true);
    }
    expect(parsed.reportId).toMatch(/^report-[0-9a-f]{24}$/);

    const events = parsed.events as Array<Record<string, unknown>>;
    expect(events).toHaveLength(3);
    for (const event of events) {
      for (const key of Object.keys(event)) {
        expect(EVENT_KEYS.has(key)).toBe(true);
      }
      expect(typeof event.at).toBe('number');
      expect(Number.isFinite(event.at as number)).toBe(true);
      expect(event.at as number).toBeGreaterThanOrEqual(0);
      expect(event.at as number).toBeLessThanOrEqual(DIAGNOSTIC_TTL_MS);
    }
    expect(events[0]).toMatchObject({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'error',
      code: 'chunk-failed',
      irreversible: 'unknown',
      irreversibleStatus: 'started',
      durationMs: 42,
      bytes: 1234,
      count: 2,
    });
    expect(events[1]).toMatchObject({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'started',
    });
    expect(events[1]).not.toHaveProperty('durationMs');
    expect(events[1]).not.toHaveProperty('bytes');
    expect(events[1]).not.toHaveProperty('count');
    expect(events[2]).toMatchObject({
      subsystem: 'app',
      phase: 'render',
      outcome: 'ok',
    });
    expect(events[2]).not.toHaveProperty('code');
    expect(raw).not.toContain('not-a-code');

    await advance(250);
    const stored = storedRaw();
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
    );
    const checkpoint = JSON.parse(stored);
    expect(CheckpointReportSchema.safeParse(checkpoint).success).toBe(true);
    expect(checkpoint.events.length).toBeLessThanOrEqual(1);
    for (const secret of SECRETS) {
      expect(stored).not.toContain(secret);
    }
  });

  it('caps events, preserves terminal and commit outcomes, and bounds export bytes', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();

    recorder.recordDiagnostic({
      subsystem: 'transfer',
      phase: 'error',
      outcome: 'error',
      code: 'unknown',
    });
    recorder.recordDiagnostic({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'ok',
      irreversibleStatus: 'committed',
    });

    for (let batch = 0; batch < 6; batch += 1) {
      await advance(1000);
      for (let i = 0; i < 50; i += 1) {
        recorder.recordDiagnostic({
          subsystem: 'transfer',
          phase: 'load',
          outcome: 'started',
          code: 'render-failed',
          irreversible: 'in-progress',
          irreversibleStatus: 'in-progress',
          durationMs: DIAGNOSTIC_TTL_MS,
          bytes: Number.MAX_SAFE_INTEGER,
          count: Number.MAX_SAFE_INTEGER,
        });
      }
    }

    const raw = recorder.getDiagnosticReport();
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_REPORT_BYTES,
    );
    const parsed = JSON.parse(raw) as DiagnosticReport;
    expect(DiagnosticReportSchema.safeParse(parsed).success).toBe(true);
    expect(parsed.events.length).toBeLessThan(MAX_DIAGNOSTIC_EVENTS);
    expect(parsed.events.length).toBeGreaterThan(0);
    expect(parsed.dropped).toBeGreaterThanOrEqual(46);
    expect(parsed.dropped).toBeLessThanOrEqual(MAX_DROPPED_EVENTS);
    expect(
      parsed.events.some(
        (event) => event.phase === 'error' && event.outcome === 'error' && event.code === 'unknown',
      ),
    ).toBe(true);
    expect(parsed.events.some((event) => event.irreversibleStatus === 'committed')).toBe(true);

    const stored = storedRaw();
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
    );
    const checkpoint = JSON.parse(stored);
    expect(CheckpointReportSchema.safeParse(checkpoint).success).toBe(true);
    expect(checkpoint.events).toHaveLength(1);
    expect(checkpoint.events[0]).toMatchObject({ irreversibleStatus: 'committed' });
  });

  it('drops optional multibyte stacks before sacrificing protected event evidence', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();

    // Each category's last event is protected by removableIndex. The four
    // error-bearing events have enough UTF-8-heavy frames to overflow 64 KiB.
    recorder.recordDiagnostic({ subsystem: 'transfer', phase: 'commit', outcome: 'ok' });
    recorder.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'error',
        outcome: 'ok',
        irreversible: 'committed',
      },
      undefined,
      heavyMultibyteIncident(1),
    );
    recorder.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        irreversible: 'pending',
      },
      undefined,
      heavyMultibyteIncident(2),
    );
    recorder.recordDiagnostic(
      { subsystem: 'transfer', phase: 'post-commit', outcome: 'error' },
      undefined,
      heavyMultibyteIncident(3),
    );
    recorder.recordDiagnostic(
      { subsystem: 'transfer', phase: 'load', outcome: 'error' },
      undefined,
      heavyMultibyteIncident(4),
    );

    const raw = recorder.getDiagnosticReport();
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_REPORT_BYTES,
    );
    const parsed = JSON.parse(raw) as DiagnosticReport;
    expect(DiagnosticReportSchema.safeParse(parsed).success).toBe(true);
    expect(parsed.events).toHaveLength(5);
    expect(parsed.dropped).toBe(0);
    expect(parsed.events.every((event) => event.stackFrames === undefined)).toBe(true);
    expect(parsed.events.map((event) => event.phase)).toEqual([
      'commit',
      'error',
      'load',
      'post-commit',
      'load',
    ]);
    expect(raw).not.toContain('\u0800');
  });

  it('rate-limits storms, counts dropped events, and keeps the recorded terminal outcome', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();

    recorder.recordDiagnostic({
      subsystem: 'stage',
      phase: 'rejection',
      outcome: 'error',
      code: 'unknown',
    });
    for (let i = 0; i < 100; i += 1) {
      recorder.recordDiagnostic({
        subsystem: 'stage',
        phase: 'load',
        outcome: 'ok',
      });
    }

    const parsed = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(parsed.events).toHaveLength(64);
    expect(parsed.dropped).toBe(37);
    expect(parsed.events[0]).toMatchObject({
      subsystem: 'stage',
      phase: 'rejection',
      outcome: 'error',
      code: 'unknown',
    });
    expect(
      parsed.events.slice(1).every((event) => event.phase === 'load' && event.outcome === 'ok'),
    ).toBe(true);
  });

  it('captures only frame lines from error stacks and never raw messages or forged event frames', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    const incident = new Error('SECRET_MESSAGE /Users/alice/private/song.pdf');
    incident.stack = [
      'Error: SECRET_MESSAGE /Users/alice/private/song.pdf',
      '    at renderChart (/Users/alice/Library/Application Support/HipFolio/app.js:42:7)',
      '    at https://cdn.example.test/assets/pdf.worker.mjs:88:13',
      'chart@/Users/alice/charts/private-chart.pdf:3:9',
    ].join('\n');

    recorder.recordDiagnostic(
      {
        subsystem: 'app',
        phase: 'error',
        outcome: 'error',
        stackFrames: ['at forged (/Users/alice/FORGED.js:1:2)'],
      } as unknown as DiagnosticEvent,
      true,
      incident,
    );

    const raw = recorder.getDiagnosticReport();
    expect(raw).toContain('/Users/alice/Library/Application Support/HipFolio/app.js:42:7');
    expect(raw).toContain('https://cdn.example.test/assets/pdf.worker.mjs:88:13');
    expect(raw).toContain('/Users/alice/charts/private-chart.pdf:3:9');
    for (const secret of [
      'SECRET_MESSAGE',
      'SECRET_PROSE',
      'some arbitrary prose line',
      'user@example.com',
      'Error: SECRET_MESSAGE',
      'FORGED',
    ]) {
      expect(raw).not.toContain(secret);
    }
    const parsed = JSON.parse(raw) as DiagnosticReport;
    expect(DiagnosticReportSchema.safeParse(parsed).success).toBe(true);
    expect(parsed.events[0].stackFrames).toEqual([
      'at renderChart (/Users/alice/Library/Application Support/HipFolio/app.js:42:7)',
      'at https://cdn.example.test/assets/pdf.worker.mjs:88:13',
      'chart@/Users/alice/charts/private-chart.pdf:3:9',
    ]);

    recorder.recordDiagnostic({
      subsystem: 'app',
      phase: 'render',
      outcome: 'error',
      stackFrames: ['at forged (/Users/alice/FORGED.js:1:2)'],
    } as unknown as DiagnosticEvent);
    const forged = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(forged.events[1]).not.toHaveProperty('stackFrames');
  });

  it('reads .stack only for error events while explicit recording is enabled', async () => {
    const recorder = await loadRecorder();
    let reads = 0;
    const makeIncident = () => {
      const error = new Error('SECRET_MESSAGE');
      Object.defineProperty(error, 'stack', {
        get(): string {
          reads += 1;
          return 'Error: SECRET_MESSAGE\n at guarded (/Users/alice/app.js:1:2)';
        },
      });
      return error;
    };

    recorder.recordDiagnostic(
      { subsystem: 'app', phase: 'error', outcome: 'error' },
      true,
      makeIncident(),
    );
    expect(reads).toBe(0);

    await recorder.enableDiagnostics();
    recorder.recordDiagnostic(
      { subsystem: 'app', phase: 'load', outcome: 'ok' },
      true,
      makeIncident(),
    );
    expect(reads).toBe(0);
    recorder.recordDiagnostic(
      { subsystem: 'app', phase: 'error', outcome: 'error' },
      true,
      makeIncident(),
    );
    expect(reads).toBe(1);
    const captured = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(captured.events.at(-1)?.stackFrames).toEqual(['at guarded (/Users/alice/app.js:1:2)']);

    await recorder.clearDiagnostics();
    recorder.recordDiagnostic(
      { subsystem: 'app', phase: 'error', outcome: 'error' },
      true,
      makeIncident(),
    );
    expect(reads).toBe(1);

    const now = Date.now();
    fakeStorage.data.set(STORAGE_KEY, JSON.stringify(makeCheckpointReport(now)));
    const recovered = await loadRecorder();
    recovered.initializeDiagnostics();
    expect(recovered.diagnosticStatus.value.recovered).toBe(true);
    recovered.recordDiagnostic(
      { subsystem: 'app', phase: 'error', outcome: 'error' },
      true,
      makeIncident(),
    );
    expect(reads).toBe(1);
    expect((JSON.parse(recovered.getDiagnosticReport()) as DiagnosticReport).events).toHaveLength(
      1,
    );
  });

  it('survives a throwing stack getter without dropping the error event', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    const incident = new Error('SECRET_STACK_GETTER');
    Object.defineProperty(incident, 'stack', {
      get(): string {
        throw new Error('SECRET_STACK_GETTER');
      },
    });

    expect(() =>
      recorder.recordDiagnostic(
        { subsystem: 'app', phase: 'error', outcome: 'error' },
        true,
        incident,
      ),
    ).not.toThrow();
    const raw = recorder.getDiagnosticReport();
    expect(raw).not.toContain('SECRET_STACK_GETTER');
    const report = JSON.parse(raw) as DiagnosticReport;
    expect(report.events).toHaveLength(1);
    expect(report.events[0]).not.toHaveProperty('stackFrames');
  });

  it('keeps stack frames in memory but strips them from written checkpoints and rejects framed checkpoints', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    const incident = new Error('SECRET_CHECKPOINT_MESSAGE');
    incident.stack = [
      'Error: SECRET_CHECKPOINT_MESSAGE',
      '    at writeChunk (/Users/alice/Library/opfsWorker.js:7:9)',
      'writeChunk@https://app.example.test/assets/worker.js:2:3',
    ].join('\n');
    recorder.recordDiagnostic(
      { subsystem: 'transfer', phase: 'error', outcome: 'error', code: 'worker-failed' },
      true,
      incident,
    );
    const report = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(report.events[0].stackFrames).toEqual([
      'at writeChunk (/Users/alice/Library/opfsWorker.js:7:9)',
      'writeChunk@https://app.example.test/assets/worker.js:2:3',
    ]);

    await advance(250);
    const stored = storedRaw();
    for (const forbidden of [
      'stackFrames',
      'SECRET_CHECKPOINT_MESSAGE',
      '/Users/alice/Library/opfsWorker.js:7:9',
      'https://app.example.test/assets/worker.js:2:3',
    ]) {
      expect(stored).not.toContain(forbidden);
    }
    const checkpoint = JSON.parse(stored) as Record<string, unknown>;
    expect(CheckpointReportSchema.safeParse(checkpoint).success).toBe(true);
    expect((checkpoint.events as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'stackFrames',
    );

    const framed = {
      ...checkpoint,
      events: [
        {
          ...(checkpoint.events as Array<Record<string, unknown>>)[0],
          stackFrames: ['at writeChunk (/Users/alice/Library/opfsWorker.js:7:9)'],
        },
      ],
    };
    expect(CheckpointReportSchema.safeParse(framed).success).toBe(false);
  });

  it('accepts validated worker stack frames only through an active transfer facade', async () => {
    const recorder = await loadRecorder();
    const traceModule = await import('./transferTrace');
    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'service');
    expect(trace.canCaptureStack?.()).toBe(true);

    const workerFrames = [
      'at writeChunk (https://app.example.test/assets/worker.js:12:3)',
      'writeChunk@/Users/alice/Library/Application Support/HipFolio/worker.js:4:5',
    ];
    trace.event(
      'blob-write',
      'error',
      { code: 'worker-failed', stackFrames: workerFrames, checkpoint: true },
      true,
    );
    const report = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(report.events).toHaveLength(1);
    expect(report.events[0].stackFrames).toEqual(workerFrames);
    expect(report.events[0].operation).toBe(1);

    await advance(250);
    const stored = storedRaw();
    expect(stored).not.toContain('stackFrames');
    expect(stored).not.toContain('/Users/alice');
    expect(stored).not.toContain('https://app.example.test');
    expect(CheckpointReportSchema.safeParse(JSON.parse(stored)).success).toBe(true);

    trace.event('prepare', 'error', {
      code: 'package-failed',
      stackFrames: ['Error: SECRET_WORKER_MESSAGE', 'at malformed frame'],
    });
    trace.event('result', 'cancelled', {
      stackFrames: ['at ignored (/Users/alice/ignored.js:1:1)'],
    });

    const updatedRaw = recorder.getDiagnosticReport();
    expect(updatedRaw).not.toContain('SECRET_WORKER_MESSAGE');
    expect(updatedRaw).not.toContain('ignored.js');
    const updated = JSON.parse(updatedRaw) as DiagnosticReport;
    expect(updated.events).toHaveLength(3);
    expect(updated.events[1]).not.toHaveProperty('stackFrames');
    expect(updated.events[2]).not.toHaveProperty('stackFrames');
  });

  it('does not accept stack frames from a revoked transfer capture', async () => {
    const tabA = await loadRecorder();
    const traceModule = await import('./transferTrace');
    await tabA.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'service');
    expect(trace.canCaptureStack?.()).toBe(true);
    await advance(1);

    const tabB = await loadRecorder();
    await tabB.clearDiagnostics();

    expect(tabA.diagnosticStatus.value).toEqual(OFF_STATUS);
    expect(trace.canCaptureStack?.()).toBe(false);
    trace.event('blob-write', 'error', {
      code: 'worker-failed',
      stackFrames: ['at revoked (/Users/alice/SECRET_REVOKED.js:1:2)'],
    });
    expect((JSON.parse(tabA.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    expect(storedRaw()).not.toContain('SECRET_REVOKED');
  });

  it('does not accept stack frames from stale transfer captures across ownership or reset', async () => {
    const tabA = await loadRecorder();
    const traceModule = await import('./transferTrace');
    await tabA.enableDiagnostics();
    const crossTabTrace = traceModule.startTransferTrace('export', 'service');

    const tabB = await loadRecorder();
    await tabB.enableDiagnostics();
    expect(crossTabTrace.canCaptureStack?.()).toBe(false);
    crossTabTrace.event('result', 'error', {
      code: 'worker-failed',
      stackFrames: ['at stale (/Users/alice/SECRET_STALE_CROSS.js:1:2)'],
    });
    expect((JSON.parse(tabA.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    expect((JSON.parse(tabB.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    expect(storedRaw()).not.toContain('SECRET_STALE_CROSS');

    await tabA.enableDiagnostics();
    const sameTabOldTrace = traceModule.startTransferTrace('import', 'service');
    expect(sameTabOldTrace.canCaptureStack?.()).toBe(true);
    await tabA.clearDiagnostics();
    await tabA.enableDiagnostics();
    expect(sameTabOldTrace.canCaptureStack?.()).toBe(false);
    sameTabOldTrace.event('blob-write', 'error', {
      code: 'blob-write-failed',
      stackFrames: ['at stale (/Users/alice/SECRET_STALE_RESET.js:1:2)'],
    });
    expect((JSON.parse(tabA.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    expect(storedRaw()).not.toContain('SECRET_STALE_RESET');
  });

  it('reconciles a durable generation mismatch on manual report reads, not hot events', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    const oldReportId = (JSON.parse(storedRaw()) as DiagnosticReport).reportId;
    fakeStorage.resetCalls();
    lockManager.resetCalls();

    recorder.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
      },
      true,
    );
    expect(fakeStorage.getItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();

    const replacement = makeCheckpointReport(Date.now());
    replacement.reportId = `report-${'b'.repeat(24)}`;
    fakeStorage.data.set(STORAGE_KEY, JSON.stringify(replacement));
    const parsed = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(parsed.events).toEqual([]);
    expect(parsed.reportId).not.toBe(oldReportId);
    expect(fakeStorage.getItem).toHaveBeenCalledTimes(1);
    await settlePromises();
    expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);
  });

  it('does not export a memory-only report after a same-time durable revocation', async () => {
    lockManager.fail = new Error('locks unavailable');
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    recorder.recordDiagnostic({
      subsystem: 'app',
      phase: 'error',
      outcome: 'error',
      code: 'render-failed',
    });
    fakeStorage.data.set(
      STORAGE_KEY,
      JSON.stringify({
        version: 1,
        generation: `revoke-${'c'.repeat(24)}`,
        expiresAt: Date.now() + DIAGNOSTIC_TTL_MS,
      }),
    );

    expect((JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    await settlePromises();
    expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);
  });

  it('expires at TTL, resets state, and purges the persisted checkpoint', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    recorder.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
      },
      true,
    );
    await advance(250);
    expect(storedRaw()).toBeTruthy();

    await advance(DIAGNOSTIC_TTL_MS - 250 + 10);

    expect(fakeStorage.data.has(STORAGE_KEY)).toBe(false);
    expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);
    const parsed = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(parsed.events).toEqual([]);

    fakeStorage.resetCalls();
    lockManager.resetCalls();
    recorder.recordDiagnostic({
      subsystem: 'app',
      phase: 'render',
      outcome: 'error',
      code: 'render-failed',
    });
    expect((JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();
  });

  it('clears buffered and persisted reports and leaves a bounded revocation tombstone', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    recorder.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
      },
      true,
    );
    await advance(250);
    const oldReportId = (JSON.parse(storedRaw()) as DiagnosticReport).reportId;

    await recorder.clearDiagnostics();

    expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);
    expect((JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    const stored = storedRaw();
    expect(stored).not.toContain(oldReportId);
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
    );
    const revocation = JSON.parse(stored) as Record<string, unknown>;
    expect(DiagnosticRevocationSchema.safeParse(revocation).success).toBe(true);
    expect(revocation.generation).toMatch(/^revoke-[0-9a-f]{24}$/);
    expect(revocation.expiresAt).toBe(Date.now() + DIAGNOSTIC_TTL_MS);

    fakeStorage.resetCalls();
    lockManager.resetCalls();
    recorder.recordDiagnostic({
      subsystem: 'app',
      phase: 'render',
      outcome: 'error',
      code: 'render-failed',
    });
    expect((JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport).events).toEqual([]);
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();

    await advance(DIAGNOSTIC_TTL_MS);
    expect(fakeStorage.data.has(STORAGE_KEY)).toBe(false);
  });

  it('reports clearFailed and keeps the old checkpoint when revocation storage fails', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    recorder.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
      },
      true,
    );
    await advance(250);
    const storedBeforeClear = storedRaw();
    fakeStorage.setError = new Error('QuotaExceededError');

    await recorder.clearDiagnostics();

    expect(recorder.diagnosticStatus.value).toEqual({
      enabled: false,
      persisted: false,
      recovered: false,
      hasReport: false,
      clearFailed: true,
    });
    expect(fakeStorage.data.get(STORAGE_KEY)).toBe(storedBeforeClear);
  });

  it('rejects corrupt checkpoints without surfacing raw contents and overwrites them on enable', async () => {
    const now = Date.now();
    const valid = makeCheckpointReport(now);
    const firstEvent = (valid.events as Array<Record<string, unknown>>)[0];
    const corruptValues = [
      '{"broken": "CORRUPT_SECRET"',
      JSON.stringify({ ...valid, rawSecret: 'CORRUPT_SECRET' }),
      JSON.stringify({ ...valid, version: 2, rawSecret: 'CORRUPT_SECRET' }),
      JSON.stringify({ ...valid, reportId: 'report-CORRUPT_SECRET' }),
      JSON.stringify({ ...valid, expiresAt: now + DIAGNOSTIC_TTL_MS + 1 }),
      JSON.stringify({ ...valid, checkpoint: false }),
      JSON.stringify({ ...valid, events: [firstEvent, firstEvent] }),
      JSON.stringify({
        ...valid,
        events: [
          {
            ...firstEvent,
            stackFrames: ['at corrupt (/Users/me/CORRUPT_SECRET.js:1:2)'],
          },
        ],
      }),
      ' '.repeat(MAX_DIAGNOSTIC_CHECKPOINT_BYTES + 1),
      JSON.stringify({
        version: 1,
        generation: 'revoke-CORRUPT_SECRET',
        expiresAt: now + DIAGNOSTIC_TTL_MS,
      }),
    ];

    for (const corrupt of corruptValues) {
      fakeStorage.data.set(STORAGE_KEY, corrupt);
      const recorder = await loadRecorder();
      recorder.initializeDiagnostics();
      expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);
      const reportRaw = recorder.getDiagnosticReport();
      expect(reportRaw).not.toContain('CORRUPT_SECRET');
      expect((JSON.parse(reportRaw) as DiagnosticReport).events).toEqual([]);

      await recorder.enableDiagnostics();
      expect(recorder.diagnosticStatus.value).toMatchObject({
        enabled: true,
        persisted: true,
      });
      const stored = storedRaw();
      expect(stored).not.toBe(corrupt);
      expect(stored).not.toContain('CORRUPT_SECRET');
      expect(CheckpointReportSchema.safeParse(JSON.parse(stored)).success).toBe(true);

      vi.clearAllTimers();
      FakeBroadcastChannel.channels.clear();
    }
  });

  it('purges an expired checkpoint on load instead of recovering it', async () => {
    const now = Date.now();
    const createdAt = now - DIAGNOSTIC_TTL_MS - 1;
    const checkpoint = makeCheckpointReport(now);
    checkpoint.createdAt = createdAt;
    checkpoint.expiresAt = createdAt + DIAGNOSTIC_TTL_MS;
    fakeStorage.data.set(STORAGE_KEY, JSON.stringify(checkpoint));

    const recorder = await loadRecorder();
    recorder.initializeDiagnostics();
    await settlePromises();

    expect(fakeStorage.data.has(STORAGE_KEY)).toBe(false);
    expect(recorder.diagnosticStatus.value).toEqual(OFF_STATUS);
  });

  it('reloads a checkpoint as read-only recovery without writing or accepting new events', async () => {
    const writer = await loadRecorder();
    await writer.enableDiagnostics();
    writer.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
        irreversibleStatus: 'partial',
      },
      true,
    );
    await advance(250);
    const persistedRaw = storedRaw();
    const persisted = JSON.parse(persistedRaw) as DiagnosticReport;

    const reloadTime = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(reloadTime);
    FakeBroadcastChannel.channels.clear();
    fakeStorage.resetCalls();
    lockManager.resetCalls();

    const reloaded = await loadRecorder();
    reloaded.initializeDiagnostics();
    expect(fakeStorage.getItem).toHaveBeenCalledTimes(1);
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(fakeStorage.removeItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();
    expect(reloaded.diagnosticStatus.value).toEqual({
      enabled: false,
      persisted: true,
      recovered: true,
      hasReport: true,
      clearFailed: false,
    });

    fakeStorage.resetCalls();
    lockManager.resetCalls();
    reloaded.recordDiagnostic({
      subsystem: 'app',
      phase: 'render',
      outcome: 'error',
      code: 'render-failed',
    });
    const statusBeforeRead = reloaded.diagnosticStatus.value;
    const reportRaw = reloaded.getDiagnosticReport();
    await settlePromises();
    expect(reloaded.diagnosticStatus.value).toBe(statusBeforeRead);
    const report = JSON.parse(reportRaw) as DiagnosticReport;
    expect(DiagnosticReportSchema.safeParse(report).success).toBe(true);
    expect(report.reportId).toBe(persisted.reportId);
    expect(report.events).toHaveLength(1);
    expect(report.events[0]).toMatchObject({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'error',
      code: 'chunk-failed',
      irreversibleStatus: 'partial',
    });
    expect(report.checkpoint).toBe(true);
    // Manual report reads reconcile the durable generation; hot events do not.
    expect(fakeStorage.getItem).toHaveBeenCalledTimes(1);
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(fakeStorage.removeItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();
    expect(fakeStorage.data.get(STORAGE_KEY)).toBe(persistedRaw);

    await advance(DIAGNOSTIC_TTL_MS);
    expect(fakeStorage.data.has(STORAGE_KEY)).toBe(false);
    expect(reloaded.diagnosticStatus.value.enabled).toBe(false);
  });

  it('invalidates a stale owner across tabs and lets the stale tab re-enable as owner', async () => {
    const tabA = await loadRecorder();
    await tabA.enableDiagnostics();
    const tabAId = (JSON.parse(storedRaw()) as DiagnosticReport).reportId;
    tabA.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'ok',
        irreversibleStatus: 'started',
      },
      true,
    );

    const tabB = await loadRecorder();
    await tabB.enableDiagnostics();
    expect(tabB.diagnosticStatus.value).toMatchObject({
      enabled: true,
      persisted: true,
      recovered: false,
    });
    expect(tabA.diagnosticStatus.value).toEqual(OFF_STATUS);
    const tabBReport = JSON.parse(storedRaw()) as DiagnosticReport;
    expect(tabBReport.reportId).not.toBe(tabAId);
    const tabBEnabledRaw = storedRaw();

    fakeStorage.resetCalls();
    lockManager.resetCalls();
    tabA.recordDiagnostic(
      {
        subsystem: 'app',
        phase: 'render',
        outcome: 'error',
        code: 'render-failed',
      },
      true,
    );
    await advance(500);
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(fakeStorage.data.get(STORAGE_KEY)).toBe(tabBEnabledRaw);

    tabB.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'ok',
      },
      true,
    );
    await advance(250);
    const tabBUpdated = JSON.parse(storedRaw()) as DiagnosticReport;
    expect(tabBUpdated.reportId).toBe(tabBReport.reportId);
    expect(tabBUpdated.events).toHaveLength(1);

    await tabA.enableDiagnostics();
    expect(tabA.diagnosticStatus.value).toMatchObject({
      enabled: true,
      persisted: true,
      recovered: false,
    });
    expect(tabB.diagnosticStatus.value).toEqual(OFF_STATUS);
    const tabAAgain = JSON.parse(storedRaw()) as DiagnosticReport;
    expect(tabAAgain.reportId).not.toBe(tabBReport.reportId);
    expect(tabAAgain.events).toEqual([]);
    const tabAAgainRaw = storedRaw();

    tabB.recordDiagnostic({
      subsystem: 'app',
      phase: 'render',
      outcome: 'error',
      code: 'render-failed',
    });
    await advance(500);
    expect(fakeStorage.data.get(STORAGE_KEY)).toBe(tabAAgainRaw);
  });

  it('revokes an active recorder in another tab when one tab clears diagnostics', async () => {
    const tabA = await loadRecorder();
    await tabA.enableDiagnostics();
    tabA.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
      },
      true,
    );
    await advance(250);

    const tabB = await loadRecorder();
    await tabB.clearDiagnostics();

    expect(tabA.diagnosticStatus.value).toEqual(OFF_STATUS);
    const stored = JSON.parse(storedRaw());
    expect(DiagnosticRevocationSchema.safeParse(stored).success).toBe(true);
  });

  it('preserves a memory-only report when a manual read finds storage blocked', async () => {
    fakeStorage.getError = new Error('SecurityError: storage disabled');
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();

    expect(recorder.diagnosticStatus.value).toEqual({
      enabled: true,
      persisted: false,
      recovered: false,
      hasReport: false,
      clearFailed: false,
    });
    expect(lockManager.request).not.toHaveBeenCalled();
    expect(fakeStorage.setItem).not.toHaveBeenCalled();

    recorder.recordDiagnostic(
      {
        subsystem: 'transfer',
        phase: 'load',
        outcome: 'error',
        code: 'chunk-failed',
      },
      true,
    );
    fakeStorage.resetCalls();
    lockManager.resetCalls();
    await advance(5000);

    expect(fakeStorage.getItem).not.toHaveBeenCalled();
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(fakeStorage.removeItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();
    const parsed = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(parsed.events).toHaveLength(1);
    expect(fakeStorage.getItem).toHaveBeenCalledTimes(1);
    expect(recorder.diagnosticStatus.value).toMatchObject({
      enabled: true,
      persisted: false,
    });
  });

  it('falls back to memory when lock acquisition throws during enable', async () => {
    lockManager.fail = new Error('locks unavailable');
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();

    expect(recorder.diagnosticStatus.value).toEqual({
      enabled: true,
      persisted: false,
      recovered: false,
      hasReport: false,
      clearFailed: false,
    });
    expect(lockManager.request).toHaveBeenCalledTimes(1);
    expect(fakeStorage.setItem).not.toHaveBeenCalled();

    recorder.recordDiagnostic({
      subsystem: 'app',
      phase: 'render',
      outcome: 'error',
      code: 'render-failed',
    });
    expect((JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport).events).toHaveLength(1);
  });

  it('falls back to memory on quota write rejection and stops persistence retries', async () => {
    const recorder = await loadRecorder();
    await recorder.enableDiagnostics();
    expect(recorder.diagnosticStatus.value.persisted).toBe(true);

    fakeStorage.setError = new Error('QuotaExceededError');
    recorder.recordDiagnostic({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'ok',
      irreversibleStatus: 'committed',
    });
    await advance(250);

    expect(recorder.diagnosticStatus.value).toEqual({
      enabled: true,
      persisted: false,
      recovered: false,
      hasReport: true,
      clearFailed: false,
    });
    const parsed = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toMatchObject({ irreversibleStatus: 'committed' });

    fakeStorage.resetCalls();
    lockManager.resetCalls();
    recorder.recordDiagnostic({
      subsystem: 'transfer',
      phase: 'load',
      outcome: 'ok',
    });
    await advance(5000);
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
    expect(lockManager.request).not.toHaveBeenCalled();

    const storedBeforeClear = storedRaw();
    await recorder.clearDiagnostics();
    expect(recorder.diagnosticStatus.value.clearFailed).toBe(true);
    expect(fakeStorage.data.get(STORAGE_KEY)).toBe(storedBeforeClear);
  });
});

describe('OPFS restore failure recorder', () => {
  const workerFrame = 'at writeChunk (https://app.example.test/assets/opfsWorker.js:7:9)';

  function details(): OpfsRestoreFailureDetails {
    return {
      message: 'synthetic native OPFS message /private/backup.pdf',
      correlation: { requestId: 7, streamId: 3 },
      write: {
        offset: 4096,
        requestedBytes: 2048,
        writeNumber: 3,
        handleAgeMs: 50,
        recentWrites: [
          { attemptedBytes: 4096, returnedBytes: 1024 },
          { attemptedBytes: 2048, returnedBytes: 2048 },
          { attemptedBytes: 2048 },
        ],
        sizeProbe: { size: 5120 },
      },
      importContext: {
        expectedInflatedBytes: 8192,
        pdfFilename: 'manifest-private.pdf',
        backupFilename: 'input-private.gigbundle',
      },
    };
  }

  it('retains specific evidence in report and recovered checkpoint after generic extraction fails', async () => {
    const recorder = await loadRecorder();
    const traceModule = await import('./transferTrace');
    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'transfer');
    window.dispatchEvent(new Event('pagehide'));

    trace.event('blob-write', 'error', {
      code: 'blob-write-failed',
      irreversible: 'uncertain',
      stackFrames: [workerFrame],
      opfsRestore: details(),
    });
    trace.event('extract-verify', 'error', {
      code: 'extract-verify-failed',
      irreversible: 'uncertain',
    });

    const report = JSON.parse(recorder.getDiagnosticReport()) as DiagnosticReport;
    expect(report.events).toHaveLength(2);
    expect(report.events[0]).toMatchObject({
      phase: 'blob-write',
      outcome: 'error',
      direction: 'import',
      stackFrames: [workerFrame],
      opfsRestore: {
        ...details(),
        lifecycle: { lastTransition: 'pagehide' },
      },
    });
    expect(report.events[1]).toMatchObject({
      phase: 'extract-verify',
      code: 'extract-verify-failed',
    });
    expect(report.events[1].opfsRestore).toBeUndefined();

    await advance(250);
    const stored = storedRaw();
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
    );
    const checkpoint = JSON.parse(stored) as DiagnosticReport;
    expect(CheckpointReportSchema.safeParse(checkpoint).success).toBe(true);
    expect(checkpoint.events).toHaveLength(1);
    expect(checkpoint.events[0]).toMatchObject({
      phase: 'blob-write',
      stackFrames: [workerFrame],
      opfsRestore: details(),
    });
    expect(stored).toContain('synthetic native OPFS message');
    expect(stored).toContain('manifest-private.pdf');
    expect(stored).toContain('input-private.gigbundle');
    expect(stored).not.toContain('"phase":"extract-verify"');

    const recovered = await loadRecorder();
    recovered.initializeDiagnostics();
    expect(recovered.diagnosticStatus.value).toMatchObject({
      enabled: false,
      recovered: true,
      hasReport: true,
    });
    const recoveredReport = JSON.parse(recovered.getDiagnosticReport()) as DiagnosticReport;
    expect(recoveredReport.events).toHaveLength(1);
    expect(recoveredReport.events[0]).toMatchObject({
      phase: 'blob-write',
      opfsRestore: details(),
    });
    await recovered.clearDiagnostics();
    expect(storedRaw()).not.toContain('manifest-private.pdf');
    expect(storedRaw()).not.toContain('synthetic native OPFS message');
  });

  it('does not read sensitive getters while off or revoked and keeps ordinary events sanitized', async () => {
    const recorder = await loadRecorder();
    const traceModule = await import('./transferTrace');
    const readOffDetails = vi.fn(() => details());
    const offTrace = traceModule.startTransferTrace('import', 'transfer');
    offTrace.event('blob-write', 'error', {
      code: 'blob-write-failed',
      get opfsRestore() {
        return readOffDetails();
      },
    });
    expect(readOffDetails).not.toHaveBeenCalled();

    await recorder.enableDiagnostics();
    const staleTrace = traceModule.startTransferTrace('import', 'transfer');
    await recorder.clearDiagnostics();
    const readRevokedDetails = vi.fn(() => details());
    staleTrace.event('blob-write', 'error', {
      code: 'blob-write-failed',
      get opfsRestore() {
        return readRevokedDetails();
      },
    });
    expect(readRevokedDetails).not.toHaveBeenCalled();

    await recorder.enableDiagnostics();
    const ordinaryTrace = traceModule.startTransferTrace('import', 'transfer');
    ordinaryTrace.event('preview', 'error', {
      code: 'preview-failed',
      opfsRestore: details(),
    });
    const readOrdinaryDetails = vi.fn(() => details());
    recorder.recordDiagnostic({
      subsystem: 'transfer',
      phase: 'blob-write',
      outcome: 'error',
      direction: 'import',
      get opfsRestore() {
        return readOrdinaryDetails();
      },
    } as unknown as DiagnosticEvent);

    const raw = recorder.getDiagnosticReport();
    expect(raw).not.toContain('synthetic native OPFS message');
    expect(raw).not.toContain('manifest-private.pdf');
    expect(readOrdinaryDetails).not.toHaveBeenCalled();
    const report = JSON.parse(raw) as DiagnosticReport;
    expect(report.events.every((event) => event.opfsRestore === undefined)).toBe(true);
    expect(storedRaw()).not.toContain('manifest-private.pdf');
  });

  it('bounds multibyte details and optional stacks in exported and checkpoint bytes', async () => {
    const recorder = await loadRecorder();
    const traceModule = await import('./transferTrace');
    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'service');
    const large = details();
    large.message = '\u0800'.repeat(2_000);
    large.importContext = {
      expectedInflatedBytes: 8192,
      pdfFilename: `private-${'\u0800'.repeat(500)}.pdf`,
      backupFilename: `backup-${'\u0800'.repeat(500)}.gigbundle`,
    };
    const frames = Array.from(
      { length: 15 },
      (_, index) => `at heavy${index} (/${'\u0800'.repeat(480)}.js:${index + 1}:2)`,
    );
    trace.event('blob-write', 'error', {
      code: 'blob-write-failed',
      stackFrames: frames,
      opfsRestore: large,
    });
    trace.event('extract-verify', 'error', { code: 'extract-verify-failed' });

    const raw = recorder.getDiagnosticReport();
    expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_REPORT_BYTES,
    );
    expect(DiagnosticReportSchema.safeParse(JSON.parse(raw)).success).toBe(true);
    await advance(250);
    const stored = storedRaw();
    expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(
      MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
    );
    const checkpoint = JSON.parse(stored) as DiagnosticReport;
    expect(CheckpointReportSchema.safeParse(checkpoint).success).toBe(true);
    expect(checkpoint.events[0]).toMatchObject({
      phase: 'blob-write',
      opfsRestore: {
        correlation: { requestId: 7, streamId: 3 },
        write: { offset: 4096, requestedBytes: 2048, writeNumber: 3 },
      },
    });
    expect(checkpoint.events[0].opfsRestore?.truncated).toContain('message');
    expect(checkpoint.events[0].opfsRestore?.write?.recentWrites.length).toBeLessThanOrEqual(
      OPFS_DIAGNOSTIC_LIMITS.recentWrites,
    );

    const recovered = await loadRecorder();
    recovered.initializeDiagnostics();
    expect(recovered.diagnosticStatus.value.recovered).toBe(true);
    expect(
      (JSON.parse(recovered.getDiagnosticReport()) as DiagnosticReport).events[0].opfsRestore?.write
        ?.offset,
    ).toBe(4096);
  });

  it('rejects empty and fractional nested payloads at the validated report boundary', () => {
    expect(OpfsRestoreFailureSchema.safeParse({}).success).toBe(false);
    expect(
      OpfsRestoreFailureSchema.safeParse({
        write: {
          offset: 0.5,
          requestedBytes: 20,
          writeNumber: 1,
          handleAgeMs: 0,
          recentWrites: [],
        },
      }).success,
    ).toBe(false);
    expect(OpfsRestoreFailureSchema.safeParse(details()).success).toBe(true);
  });

  it('keeps confirmed commit precedence over an earlier OPFS failure in the same operation', async () => {
    const recorder = await loadRecorder();
    const traceModule = await import('./transferTrace');
    await recorder.enableDiagnostics();
    const trace = traceModule.startTransferTrace('import', 'service');
    trace.event('blob-write', 'error', {
      code: 'blob-write-failed',
      opfsRestore: details(),
    });
    trace.event('commit', 'ok', { irreversible: 'committed', count: 1 });
    await advance(250);

    const checkpoint = JSON.parse(storedRaw()) as DiagnosticReport;
    expect(checkpoint.events[0]).toMatchObject({
      phase: 'commit',
      outcome: 'ok',
      irreversible: 'committed',
    });
    expect(checkpoint.events[0].opfsRestore).toBeUndefined();
  });
});
