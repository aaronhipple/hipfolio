import { strFromU8, strToU8, Unzip, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as recorder from '../diagnostics/recorder';
import {
  CheckpointReportSchema,
  type DiagnosticReport,
  DiagnosticReportSchema,
  type IdbRecovery,
  MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
} from '../diagnostics/reportSchema';
import { startTransferTrace } from '../diagnostics/transferTrace';
import {
  type BlobStore,
  type BlobStoreOperationOptions,
  IdbBlobStore,
  OpfsBlobStore,
} from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import {
  OPFS_STREAM_BATCH_CAP_BYTES,
  sanitizeOpfsRecovery,
  tagOpfsFailure,
} from '../storage/opfsFailure';
import { installFakeOpfsLocks } from '../test/fakeOpfsLocks';
import { deliverPreparedExport } from '../utils/exportDelivery';
import { buildZipOffThread } from '../workers/exportWorkerClient';
import { buildZipFromBlobs } from '../workers/pdfPackerCore';
import {
  BundlePostCommitError,
  exportBundle,
  importBundle,
  inspectBundle,
  SMALL_PDF_BUFFER_CAP_BYTES,
} from './bundleService';

const openDbs: HipFolioDb[] = [];
const originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
const originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');

function makeDb(): HipFolioDb {
  const db = createDb(`BundleTraceDb_${Math.random().toString(36).slice(2)}`);
  openDbs.push(db);
  return db;
}

function makeManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    exportedAt: Date.now(),
    scope: 'full',
    bundleKind: 'full-backup',
    bundleLabel: 'SECRET_BUNDLE_LABEL',
    books: [],
    pdfFiles: [],
    songs: [],
    charts: [],
    projects: [],
    setlists: [],
    audioTracks: [],
    annotations: [],
    ...overrides,
  };
}

function readReport(): { raw: string; report: DiagnosticReport } {
  const raw = recorder.getDiagnosticReport();
  const parsed: unknown = JSON.parse(raw);
  expect(DiagnosticReportSchema.safeParse(parsed).success).toBe(true);
  return { raw, report: parsed as DiagnosticReport };
}

function expectNoSecrets(raw: string, secrets: readonly string[]): void {
  for (const secret of secrets) {
    expect(raw).not.toContain(secret);
  }
}

async function runImportWithFailingSongs(error: unknown) {
  const db = makeDb();
  await db.open();
  const store = new IdbBlobStore(db);
  const now = Date.now();
  const manifest = makeManifest({
    projects: [
      {
        id: 'SECRET_PROJECT_ID',
        name: 'SECRET_PROJECT_NAME',
        color: '#111111',
        updatedAt: now,
      },
    ],
    songs: [
      {
        id: 'SECRET_SONG_ID',
        title: 'SECRET_TITLE',
        normalizedTitle: 'secret title',
        aliases: [],
        tags: [],
        updatedAt: now,
      },
    ],
  });
  const reopen = vi.spyOn(db, 'reopenForMetadataRecovery');
  const failBulkPut = vi.fn(async () => {
    throw error;
  });
  db.songs.bulkPut = failBulkPut as unknown as typeof db.songs.bulkPut;
  const trace = startTransferTrace('import', 'transfer');

  let caught: unknown;
  try {
    await importBundle(JSON.stringify(manifest), {
      db,
      blobStore: store,
      trace,
    });
  } catch (err) {
    caught = err;
  }
  return { db, store, failBulkPut, caught, reopen };
}

beforeEach(async () => {
  vi.stubGlobal('Worker', undefined);
  Object.defineProperty(navigator, 'locks', {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    window.localStorage.clear();
  } catch {
    /* optional */
  }
  await recorder.clearDiagnostics();
  await recorder.enableDiagnostics();
  expect(recorder.diagnosticStatus.value.enabled).toBe(true);
});

afterEach(async () => {
  await recorder.clearDiagnostics();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalLocksDescriptor) {
    Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'locks');
  }
  if (originalStorageDescriptor) {
    Object.defineProperty(navigator, 'storage', originalStorageDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'storage');
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) {
      db.close();
      await db.delete();
    }
  }
});

describe('guarded OPFS recovery report and checkpoint', () => {
  beforeEach(async () => {
    installFakeOpfsLocks();
    await recorder.clearDiagnostics();
    await recorder.enableDiagnostics();
    expect(recorder.diagnosticStatus.value.persisted).toBe(true);
  });

  const lookup = { stage: 'file-size', outcome: 'ok', size: 2, path: '/private/pdf' } as const;

  it.each(['ok', 'error'] as const)(
    'preserves bounded %s recovery evidence without changing commit precedence',
    async (outcome) => {
      const trace = startTransferTrace('import', 'transfer');
      trace.event('blob-write', outcome, {
        backend: 'opfs-worker',
        irreversible: 'partial',
        opfsRestore: outcome === 'error' ? { message: 'Connection is lost' } : undefined,
        opfsRecovery: {
          offset: 2,
          lookup,
          retry: 'ok',
          stored: outcome === 'ok' ? 'pass' : 'hash-mismatch',
        },
      });
      if (outcome === 'error') trace.event('extract-verify', 'error', { irreversible: 'partial' });
      const { raw, report } = readReport();
      expect(raw).not.toContain('/private/pdf');
      const event = report.events[0];
      expect(event).toMatchObject({
        outcome,
        irreversible: 'partial',
        opfsRecovery: {
          offset: 2,
          retry: 'ok',
          stored: outcome === 'ok' ? 'pass' : 'hash-mismatch',
        },
      });
      await vi.waitFor(() => {
        const encoded = window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY) ?? '';
        expect(encoded).toContain('opfsRecovery');
        expect(new TextEncoder().encode(encoded).byteLength).toBeLessThanOrEqual(
          MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
        );
        const checkpoint = CheckpointReportSchema.parse(JSON.parse(encoded));
        expect(checkpoint.events).toEqual([
          expect.objectContaining({
            phase: 'blob-write',
            outcome,
            opfsRecovery: event?.opfsRecovery,
          }),
        ]);
        // The new reader still accepts the v1 shape from before recovery evidence.
        const older = {
          ...checkpoint,
          events: checkpoint.events.map(({ opfsRecovery: _, ...old }) => old),
        };
        expect(older.version).toBe(1);
        expect(CheckpointReportSchema.safeParse(older).success).toBe(true);
      });
      if (outcome === 'ok') {
        trace.event('commit', 'ok', { irreversible: 'committed' });
        await vi.waitFor(() => {
          const encoded = window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY) ?? '';
          expect(CheckpointReportSchema.parse(JSON.parse(encoded)).events[0]).toMatchObject({
            phase: 'commit',
            irreversible: 'committed',
          });
        });
        expect(readReport().report.events[0]?.opfsRecovery?.stored).toBe('pass');
      }
    },
  );

  it('checkpoints only allowlisted retry failure sites on failed retries', async () => {
    const trace = startTransferTrace('import', 'transfer');
    const evidence = {
      offset: 2,
      lookup,
      retry: 'failed',
      retryFailureSite: 'stream-flush',
    } as const;
    trace.event('blob-write', 'error', {
      backend: 'opfs-worker',
      irreversible: 'partial',
      opfsRecovery: evidence,
    });
    expect(readReport().report.events[0]?.opfsRecovery?.retryFailureSite).toBe('stream-flush');
    const checkpoint = await vi.waitFor(() => {
      const encoded = window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY) ?? '';
      const report = CheckpointReportSchema.parse(JSON.parse(encoded));
      expect(report.events[0]?.opfsRecovery?.retryFailureSite).toBe('stream-flush');
      return report;
    });
    const { opfsRecovery, ...event } = checkpoint.events[0];
    expect(opfsRecovery?.lookup).not.toHaveProperty('path');
    const validate = (recovery: unknown) => {
      const input = { ...checkpoint, events: [{ ...event, opfsRecovery: recovery }] };
      return [
        DiagnosticReportSchema.safeParse(input).success,
        CheckpointReportSchema.safeParse(input).success,
        sanitizeOpfsRecovery(recovery) !== undefined,
      ];
    };
    const { retryFailureSite: _, ...legacy } = opfsRecovery ?? evidence;
    expect(validate(legacy)).toEqual([true, true, true]);
    for (const invalid of [
      { ...opfsRecovery, retryFailureSite: '/private/error' },
      { ...opfsRecovery, retryFailureSite: 'get-file' },
      { ...opfsRecovery, retry: 'ok' },
      { ...opfsRecovery, retry: 'timeout' },
      { ...opfsRecovery, retry: undefined },
    ]) {
      expect(validate(invalid)).toEqual([false, false, false]);
    }
  });

  it('does not read or persist evidence from a revoked or recording-off trace', async () => {
    const beforeClear = startTransferTrace('import', 'transfer');
    await recorder.clearDiagnostics();
    const disabled = startTransferTrace('import', 'transfer');
    const readRecovery = vi.fn(() => ({ offset: 2, lookup, retry: 'ok', stored: 'pass' }) as const);
    const fields: Parameters<typeof disabled.event>[2] = {
      backend: 'opfs-worker',
      get opfsRecovery() {
        return readRecovery();
      },
    };
    disabled.event('blob-write', 'ok', fields);
    expect(recorder.diagnosticStatus.value.hasReport).toBe(false);
    await recorder.enableDiagnostics();
    beforeClear.event('blob-write', 'ok', fields);
    expect(readRecovery).not.toHaveBeenCalled();
    expect(readReport().report.events).toHaveLength(0);
    expect(window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY) ?? '').not.toContain(
      'opfsRecovery',
    );
  });
});

describe('IndexedDB metadata checkpoints', () => {
  it('retains extraction counts and allowlisted read/reopen evidence in the single checkpoint', async () => {
    installFakeOpfsLocks();
    await recorder.clearDiagnostics();
    await recorder.enableDiagnostics();
    expect(recorder.diagnosticStatus.value.persisted).toBe(true);
    const trace = startTransferTrace('import', 'onboarding');
    trace.event('extract-verify', 'ok', { writtenPdfCount: 474, skippedPdfCount: 0 }, true);
    const checkpoint = () => {
      const raw = window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY) ?? '';
      expect(raw).not.toContain('PRIVATE_IDB_TEXT');
      expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(
        MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
      );
      return CheckpointReportSchema.parse(JSON.parse(raw));
    };
    await vi.waitFor(() =>
      expect(checkpoint().events[0]).toMatchObject({
        phase: 'extract-verify',
        writtenPdfCount: 474,
      }),
    );

    const idbRecovery = {
      initialRead: 'disconnect',
      initialReadElapsedMs: 1,
      reopen: 'disconnect',
      reopens: [{ attempt: 1, outcome: 'disconnect', elapsedMs: 251 }],
      attempt: 1,
      elapsedMs: 251,
      writesStarted: false,
      batchesConfirmed: 0,
      batchOutcomeUnknown: false,
    } satisfies IdbRecovery;
    const recovered = {
      ...idbRecovery,
      reopen: 'ok',
      reopens: [...idbRecovery.reopens, { attempt: 2, outcome: 'ok', elapsedMs: 1252 }],
      attempt: 2,
      elapsedMs: 1252,
    } satisfies IdbRecovery;
    const invalid = { ...idbRecovery, error: 'PRIVATE_IDB_TEXT' };
    trace.event('metadata-read', 'error', { idbRecovery: invalid });
    trace.event('idb-reconnect', 'error', { idbRecovery }, true);
    trace.event('idb-reconnect', 'ok', { idbRecovery: recovered }, true);
    trace.event('result', 'error', { irreversible: 'partial' });
    const { raw, report } = readReport();
    expectNoSecrets(raw, ['PRIVATE_IDB_TEXT']);
    expect(
      report.events.find((event) => event.phase === 'metadata-read')?.idbRecovery,
    ).toBeUndefined();
    expect(report.events.find((event) => event.phase === 'idb-reconnect')?.idbRecovery).toEqual(
      idbRecovery,
    );
    const persisted = await vi.waitFor(() => {
      const snapshot = checkpoint();
      expect(snapshot.events).toEqual([
        expect.objectContaining({
          phase: 'result',
          writtenPdfCount: 474,
          skippedPdfCount: 0,
          idbRecovery: recovered,
        }),
      ]);
      return snapshot;
    });
    const [event] = persisted.events;
    for (const replacement of [
      invalid,
      { ...idbRecovery, attempt: 4 },
      { ...idbRecovery, reopen: 'raw error' },
    ]) {
      expect(
        CheckpointReportSchema.safeParse({
          ...persisted,
          events: [{ ...event, idbRecovery: replacement }],
        }).success,
      ).toBe(false);
    }
    expect(
      CheckpointReportSchema.safeParse({
        ...persisted,
        events: [{ ...event, idbRecovery: undefined }],
      }).success,
    ).toBe(true);
  });
});

describe('actual archive extraction and local PDF proof', () => {
  beforeEach(async () => {
    // happy-dom's DOMException has no brand-checking accessors. Model the
    // browser's intrinsic semantics without weakening production matching.
    class BrandCheckedDOMException {
      #message: string;
      #name: string;
      constructor(message: string, name: string) {
        this.#message = message;
        this.#name = name;
      }
      get name() {
        return this.#name;
      }
      get message() {
        return this.#message;
      }
    }
    vi.stubGlobal('DOMException', BrandCheckedDOMException);
    installFakeOpfsLocks();
    await recorder.clearDiagnostics();
    await recorder.enableDiagnostics();
    expect(recorder.diagnosticStatus.value.persisted).toBe(true);
  });

  const cap = OPFS_STREAM_BATCH_CAP_BYTES;
  const privateFilename = 'private-existing-candidate.pdf';
  const privateError = '/Users/secret/external/archive.pdf';

  async function archive() {
    const first = strToU8('%PDF-1.7\nfirst known candidate');
    const pdf = new Uint8Array(cap + 17).fill(42);
    pdf.set(strToU8('%PDF-1.7\n'));
    const firstHash = await sha256Hex(first);
    const hash = await sha256Hex(pdf);
    const pdfRecord = (id: string, byteSize: number) => ({
      id,
      byteSize,
      filename: privateFilename,
      aliases: [],
      pageCount: 1,
      kind: 'standalone',
      writtenFor: 'C',
      pageAnchors: [],
      projectIds: [],
      createdAt: Date.now(),
    });
    const zip = zipSync({
      'manifest.json': strToU8(
        JSON.stringify(
          makeManifest({
            includesPdfBlobs: true,
            pdfFiles: [pdfRecord(firstHash, first.byteLength), pdfRecord(hash, pdf.byteLength)],
          }),
        ),
      ),
      [`blobs/${firstHash}.bin`]: first,
      [`blobs/${hash}.bin`]: pdf,
    });
    return { first, firstHash, pdf, hash, zip };
  }

  it.each([
    'success',
    'recording-off',
    'persistent',
    'not-readable',
    'permission',
    'quota',
    'generic',
    'lookup',
    'missing',
    'changed-metadata',
    'changed-bytes',
    'late-open',
    'late-read',
  ] as const)('handles existing OPFS proof in the real restore (%s)', async (scenario) => {
    const db = makeDb();
    await db.open();
    const { first, firstHash, pdf, hash, zip } = await archive();
    if (scenario === 'recording-off') await recorder.clearDiagnostics();
    const beforeImportCheckpoint = localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY);
    const source = new Blob([zip as BlobPart]);
    const stream = vi.spyOn(source, 'stream');
    const original =
      scenario === 'not-readable'
        ? new DOMException(privateError, 'NotReadableError')
        : scenario === 'permission' || scenario === 'lookup'
          ? new DOMException(privateError, 'NotAllowedError')
          : scenario === 'quota'
            ? new DOMException('Connection is lost', 'QuotaExceededError')
            : scenario === 'generic'
              ? Object.assign(new Error('Connection is lost'), { name: 'UnknownError' })
              : new DOMException('Connection is lost', 'UnknownError');
    const boundedReads: Array<[number, number]> = [];
    const firstRead = vi.fn();
    let candidateSnapshots = 0;
    let releaseLate: (() => void) | undefined;
    let enteredLate!: () => void;
    const pending = new Promise<void>((resolve) => {
      enteredLate = resolve;
    });
    const delayNative = () =>
      new Promise<void>((resolve) => {
        releaseLate = resolve;
        enteredLate();
      });
    const getFileHandle = vi.fn(async (requested: string) => ({
      getFile: async () => {
        if (requested === firstHash)
          return {
            size: first.length,
            lastModified: 1,
            slice(_offset: number, _end: number) {
              firstRead();
              return { arrayBuffer: async () => first.slice().buffer };
            },
          };
        expect(requested).toBe(hash);
        const snapshot = ++candidateSnapshots;
        if (scenario === 'lookup') throw original;
        if (snapshot === 2 && scenario === 'missing')
          throw new DOMException(privateError, 'NotFoundError');
        if (snapshot === 2 && scenario === 'late-open') await delayNative();
        return {
          size: pdf.length,
          lastModified: snapshot === 2 && scenario === 'changed-metadata' ? 2 : 1,
          slice(offset: number, end: number) {
            boundedReads.push([snapshot, offset]);
            return {
              arrayBuffer: async () => {
                if ((snapshot === 1 || scenario === 'persistent') && offset === cap) throw original;
                if (snapshot === 2 && scenario === 'late-read') await delayNative();
                const bytes = pdf.slice(offset, end);
                if (snapshot === 2 && scenario === 'changed-bytes') bytes.fill(1);
                return bytes.buffer;
              },
            };
          },
        };
      },
    }));
    const getDirectoryHandle = vi.fn(async () => ({ getFileHandle }));
    const getDirectory = vi.fn(async () => ({ getDirectoryHandle }));
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory } });
    const store = new OpfsBlobStore();
    const put = vi.spyOn(store, 'put');
    const openWrite = vi.spyOn(store, 'openWriteStream');
    const bulkPut = vi.spyOn(db.pdfFiles, 'bulkPut');
    const metadataRead = vi.spyOn(db.pdfFiles, 'toArray');
    const late = scenario === 'late-open' || scenario === 'late-read';
    if (late) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = importBundle(source, { db, blobStore: store });
    const succeeds = ['success', 'recording-off', 'not-readable'].includes(scenario);
    if (succeeds) {
      await expect(result).resolves.toMatchObject({
        writtenPdfCount: 0,
        skippedPdfCount: 2,
        missingPdfCount: 0,
      });
      expect(boundedReads).toEqual([
        [1, 0],
        [1, cap],
        [2, 0],
        [2, cap],
      ]);
      expect(bulkPut).toHaveBeenCalledTimes(1);
      expect(metadataRead).toHaveBeenCalledTimes(1);
    } else {
      const rejects = expect(result).rejects.toBe(original);
      if (late) {
        await Promise.race([pending, result]);
        await vi.advanceTimersByTimeAsync(15_001);
      }
      await rejects;
      expect(bulkPut).not.toHaveBeenCalled();
      expect(metadataRead).not.toHaveBeenCalled();
    }
    expect(firstRead).toHaveBeenCalledTimes(1);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
    expect(openWrite).not.toHaveBeenCalled();
    expect(getDirectoryHandle.mock.calls).toEqual(getDirectory.mock.calls.map(() => ['blobs']));
    expect(getFileHandle.mock.calls.every((call) => call.length === 1)).toBe(true);
    const nonRetry = ['permission', 'quota', 'generic', 'lookup'].includes(scenario);
    expect(candidateSnapshots).toBe(nonRetry ? 1 : 2);
    expect(getDirectory).toHaveBeenCalledTimes(nonRetry ? 1 : 2);
    if (scenario === 'recording-off') {
      expect(readReport().report.events).toEqual([]);
      expect(localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY)).toBe(beforeImportCheckpoint);
      return;
    }
    const { report, raw } = readReport();
    expectNoSecrets(raw, [
      hash,
      firstHash,
      privateFilename,
      privateError,
      original.message,
      'SECRET_BUNDLE_LABEL',
    ]);
    const steps = report.events.filter((event) => event.extractStep && event.outcome === 'error');
    const failedRead = {
      stage: 'candidate-read',
      entryOrdinal: 3,
      offset: cap,
      attempt: 1,
      result: nonRetry ? 'failed' : 'retrying',
    };
    if (scenario === 'lookup') {
      expect(steps[0]?.extractStep).toMatchObject({
        stage: 'candidate-lookup',
        result: 'failed',
        entryOrdinal: 3,
      });
    } else {
      expect(steps[0]).toMatchObject({
        extractStep: failedRead,
        backend: 'opfs',
        bytes: cap,
        count: 1,
        durationMs: expect.any(Number),
      });
    }
    if (scenario === 'not-readable')
      expect(steps[0]?.extractStep?.readSignature).toBe('not-readable');
    if (scenario === 'permission' || scenario === 'lookup')
      expect(steps[0]?.errorKind).toBe('not-allowed');
    if (scenario === 'quota') expect(steps[0]?.code).toBe('quota-exceeded');
    if (!nonRetry && scenario !== 'not-readable')
      expect(steps[0]?.extractStep?.readSignature).toBe('connection-lost');
    if (succeeds) {
      expect(report.events).toContainEqual(
        expect.objectContaining({
          extractStep: {
            stage: 'candidate-read',
            result: 'match',
            entryOrdinal: 3,
            offset: pdf.byteLength,
            attempt: 2,
          },
        }),
      );
    } else {
      expect(steps).toHaveLength(nonRetry ? 1 : 2);
      const latest = steps.at(-1);
      if (late) expect(latest?.extractStep?.result).toBe('timeout');
      if (['missing', 'changed-metadata', 'changed-bytes'].includes(scenario))
        expect(latest?.extractStep?.result).toBe('changed');
      if (scenario === 'late-open') {
        await expect(store.readBlob(hash)).rejects.toThrow('snapshot open is pending');
        expect(candidateSnapshots).toBe(2);
      }
      if (late) {
        const readsBeforeRelease = boundedReads.slice();
        releaseLate?.();
        await vi.advanceTimersByTimeAsync(1_000);
        vi.useRealTimers();
        expect(boundedReads).toEqual(readsBeforeRelease);
        expect(bulkPut).not.toHaveBeenCalled();
        expect(readReport().report.events).toEqual(report.events);
      }
      await vi.waitFor(() => {
        const encoded = localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY) ?? '';
        const saved = CheckpointReportSchema.parse(JSON.parse(encoded));
        expect(saved.version).toBe(1);
        expect(saved.events).toEqual([latest]);
        expect(new TextEncoder().encode(encoded).byteLength).toBeLessThanOrEqual(
          MAX_DIAGNOSTIC_CHECKPOINT_BYTES,
        );
        expectNoSecrets(encoded, [
          hash,
          firstHash,
          privateFilename,
          privateError,
          original.message,
        ]);
      });
    }
  });

  it.each(['archive-read', 'zip-parser', 'zip-decoder', 'local-progress'] as const)(
    'attributes %s at its own boundary',
    async (stage) => {
      const db = makeDb();
      await db.open();
      const { zip } = await archive();
      const source = new Blob([zip as BlobPart]);
      const original = new Error(privateError);
      const firstReadSize = 7;
      if (stage === 'archive-read') {
        let sent = false;
        vi.spyOn(source, 'stream').mockImplementation(
          () =>
            new ReadableStream({
              pull(controller) {
                if (sent) controller.error(original);
                else controller.enqueue(zip.subarray(0, firstReadSize));
                sent = true;
              },
            }),
        );
      }
      if (stage === 'zip-parser')
        vi.spyOn(Unzip.prototype, 'push').mockImplementation(() => {
          throw original;
        });
      if (stage === 'zip-decoder') {
        // Invalid raw DEFLATE BTYPE in the first (manifest) entry.
        const local = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
        expect(local.getUint16(8, true)).toBe(8);
        zip[30 + local.getUint16(26, true) + local.getUint16(28, true)] = 0xff;
      }
      const run = importBundle(stage === 'zip-decoder' ? zip : source, {
        db,
        blobStore: new IdbBlobStore(db),
        onProgress() {
          if (stage === 'local-progress') throw original;
        },
      });
      if (stage === 'zip-decoder') await expect(run).rejects.toThrow();
      else await expect(run).rejects.toBe(original);
      const { report, raw } = readReport();
      const failures = report.events.filter(
        (event) => event.extractStep && event.outcome === 'error',
      );
      if (stage === 'local-progress') expect(failures).toEqual([]);
      else
        expect(failures).toEqual([
          expect.objectContaining({
            extractStep: expect.objectContaining({
              stage,
              result: 'failed',
              offset: stage === 'archive-read' ? firstReadSize : 0,
              ...(stage === 'zip-decoder' ? { entryOrdinal: 1 } : {}),
            }),
            durationMs: expect.any(Number),
          }),
        ]);
      expectNoSecrets(raw, [privateError, privateFilename]);
      expect(await db.pdfFiles.count()).toBe(0);
    },
  );
});

describe('bundle transfer trace', () => {
  it.each(['reject', 'null', 'empty', 'oversized', 'past EOF'] as const)(
    'does not overwrite a candidate when its bounded proof fails (%s)',
    async (fault) => {
      const db = makeDb();
      await db.open();
      const store = new IdbBlobStore(db);
      const pdf = strToU8('%PDF-1.7\nproof read failure');
      const hash = await sha256Hex(pdf);
      await store.put(hash, pdf);
      const original = new Error('Connection is lost');
      const readBlob = vi.spyOn(store, 'readBlob');
      const read = vi.fn(async (offset: number, maxBytes: number) => {
        expect(maxBytes).toBe(OPFS_STREAM_BATCH_CAP_BYTES);
        if (offset === 0) return pdf.subarray(0, 1);
        expect(offset).toBe(1);
        switch (fault) {
          case 'null':
            return null;
          case 'empty':
            return new Uint8Array(0);
          case 'oversized':
            return new Uint8Array(maxBytes + 1);
          case 'past EOF':
            return pdf;
          case 'reject':
            throw new Error('Unexpected read');
        }
      });
      if (fault === 'reject') readBlob.mockRejectedValueOnce(original);
      else readBlob.mockResolvedValueOnce({ size: pdf.byteLength, read });
      const put = vi.spyOn(store, 'put');
      const putBlob = vi.spyOn(store, 'putBlob');
      const zip = zipSync({
        'manifest.json': strToU8(
          JSON.stringify(
            makeManifest({
              includesPdfBlobs: true,
              pdfFiles: [
                {
                  id: hash,
                  filename: 'read-failed.pdf',
                  aliases: [],
                  pageCount: 1,
                  byteSize: pdf.byteLength,
                  kind: 'standalone',
                  writtenFor: 'C',
                  pageAnchors: [],
                  projectIds: [],
                  createdAt: Date.now(),
                },
              ],
            }),
          ),
        ),
        [`blobs/${hash}.bin`]: pdf,
      });
      const result = importBundle(zip, { db, blobStore: store });
      if (fault === 'reject') {
        await expect(result).rejects.toBe(original);
      } else {
        await expect(result).rejects.toThrow('Bounded read did not prove the existing blob');
        expect(read).toHaveBeenCalledTimes(2);
      }
      expect(put).not.toHaveBeenCalled();
      expect(putBlob).not.toHaveBeenCalled();
      expect(await store.get(hash)).toEqual(pdf);
      expect(await db.pdfFiles.count()).toBe(0);
      const stage = fault === 'reject' ? 'candidate-lookup' : 'candidate-read';
      const { report } = readReport();
      expect(
        report.events.filter((event) => event.extractStep && event.outcome === 'error'),
      ).toEqual([
        expect.objectContaining({
          extractStep: expect.objectContaining({ stage, result: 'failed', entryOrdinal: 2 }),
          durationMs: expect.any(Number),
        }),
      ]);
    },
  );

  it('keeps direction and operation across export prepare/package/handoff with a real ZIP artifact', async () => {
    const sourceDb = makeDb();
    await sourceDb.open();
    const sourceStore = new IdbBlobStore(sourceDb);
    const now = Date.now();
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 1, 2, 3]);
    const pdfHash = await sha256Hex(pdfBytes);

    await sourceStore.put(pdfHash, pdfBytes);
    await sourceDb.projects.put({
      id: 'SECRET_PROJECT_ID',
      name: 'SECRET_PROJECT_NAME',
      color: '#123456',
      updatedAt: now,
    });
    await sourceDb.pdfFiles.put({
      id: pdfHash,
      filename: 'SECRET_FILENAME.pdf',
      aliases: [],
      pageCount: 1,
      byteSize: pdfBytes.byteLength,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: ['SECRET_PROJECT_ID'],
      pageAnchors: [],
      createdAt: now,
    });
    await sourceDb.songs.put({
      id: 'SECRET_SONG_ID',
      title: 'SECRET_TITLE',
      normalizedTitle: 'secret title',
      aliases: [],
      tags: [],
      updatedAt: now,
    });
    await sourceDb.charts.put({
      id: 'SECRET_CHART_ID',
      songId: 'SECRET_SONG_ID',
      pdfId: pdfHash,
      pageCount: 1,
      projectIds: ['SECRET_PROJECT_ID'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: now,
    });

    const trace = startTransferTrace('export', 'transfer');
    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: sourceDb,
      blobStore: sourceStore,
      trace,
    });

    expect(exported.blob).toBeInstanceOf(Blob);
    expect(exported.data).toBeInstanceOf(Uint8Array);
    const zipBytes = exported.data as Uint8Array;
    const unzipped = unzipSync(zipBytes);
    const manifest = JSON.parse(strFromU8(unzipped['manifest.json'])) as {
      projects: Array<{ name: string }>;
    };
    expect(manifest.projects[0]?.name).toBe('SECRET_PROJECT_NAME');
    expect(unzipped[`blobs/${pdfHash}.bin`]).toEqual(pdfBytes);

    deliverPreparedExport(
      {
        blob: exported.blob as Blob,
        filename: exported.filename,
        trace,
      },
      vi.fn(),
    );

    const { raw, report } = readReport();
    const events = report.events;
    expect(events.length).toBeGreaterThan(0);
    expect(new Set(events.map((event) => event.phase))).toEqual(
      new Set(['prepare', 'blob-read', 'package', 'result', 'handoff']),
    );
    expect(events.every((event) => event.operation === 1)).toBe(true);
    expect(events.every((event) => event.direction === 'export')).toBe(true);
    expect(events.every((event) => event.entry === 'transfer')).toBe(true);
    expect(
      events.find((event) => event.phase === 'package' && event.outcome === 'ok'),
    ).toMatchObject({
      bytes: exported.blob?.size,
      count: 1,
      direction: 'export',
      operation: 1,
    });
    expect(events.some((event) => event.phase === 'handoff')).toBe(true);

    expectNoSecrets(raw, [
      'SECRET_PROJECT_NAME',
      'SECRET_PROJECT_ID',
      'SECRET_FILENAME.pdf',
      'SECRET_TITLE',
      'SECRET_SONG_ID',
      'SECRET_CHART_ID',
      pdfHash,
    ]);
  });

  it('keeps one preview/restore operation and direction through a real ZIP import', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = makeManifest({
      includesPdfBlobs: true,
      projects: [
        {
          id: 'SECRET_PROJECT_ID',
          name: 'SECRET_PROJECT_NAME',
          color: '#222222',
          updatedAt: now,
        },
      ],
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'SECRET_FILENAME.pdf',
          aliases: ['SECRET_ALIAS.pdf'],
          pageCount: 1,
          byteSize: pdfBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          projectIds: ['SECRET_PROJECT_ID'],
          pageAnchors: [],
          createdAt: now,
        },
      ],
      songs: [
        {
          id: 'SECRET_SONG_ID',
          title: 'SECRET_TITLE',
          normalizedTitle: 'secret title',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
      ],
      charts: [
        {
          id: 'SECRET_CHART_ID',
          songId: 'SECRET_SONG_ID',
          pdfId: pdfHash,
          pageCount: 1,
          projectIds: ['SECRET_PROJECT_ID'],
          tags: [],
          supersededPdfHashes: [],
          updatedAt: now,
        },
      ],
    });
    const zipBytes = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${pdfHash}.bin`]: pdfBytes,
    });

    const targetDb = makeDb();
    await targetDb.open();
    const targetStore = new IdbBlobStore(targetDb);
    const trace = startTransferTrace('import', 'transfer');

    const inspection = await inspectBundle(zipBytes, {
      blobStore: targetStore,
      trace,
    });
    expect(inspection.counts.pdfFiles).toBe(1);
    expect(inspection.embeddedBlobCount).toBe(1);

    const result = await importBundle(zipBytes, {
      db: targetDb,
      blobStore: targetStore,
      trace,
    });
    expect(result.importedBlobs).toBe(1);
    expect(result.mergedEntities).toBeGreaterThan(0);
    expect(await targetDb.pdfFiles.get(pdfHash)).toBeDefined();
    expect(await targetStore.get(pdfHash)).toEqual(pdfBytes);

    const { raw, report } = readReport();
    const events = report.events;
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.operation === 1)).toBe(true);
    expect(events.every((event) => event.direction === 'import')).toBe(true);
    expect(events.every((event) => event.entry === 'transfer')).toBe(true);
    const phases = new Set(events.map((event) => event.phase));
    for (const phase of [
      'preview',
      'file-access',
      'extract-verify',
      'blob-write',
      'metadata-batch',
      'commit',
      'post-commit',
    ] as const) {
      expect(phases.has(phase)).toBe(true);
    }
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: 'blob-write',
          outcome: 'started',
          backend: 'idb',
          irreversible: 'pending',
        }),
        expect.objectContaining({
          phase: 'blob-write',
          outcome: 'ok',
          backend: 'idb',
          irreversible: 'partial',
        }),
        expect.objectContaining({
          phase: 'commit',
          outcome: 'ok',
          irreversible: 'committed',
          direction: 'import',
          operation: 1,
        }),
        expect.objectContaining({
          phase: 'extract-verify',
          outcome: 'ok',
          writtenPdfCount: 1,
          skippedPdfCount: 0,
        }),
        expect.objectContaining({
          phase: 'post-commit',
          outcome: 'ok',
          irreversible: 'committed',
          writtenPdfCount: 1,
          skippedPdfCount: 0,
        }),
      ]),
    );

    expectNoSecrets(raw, [
      'SECRET_BUNDLE_LABEL',
      'SECRET_PROJECT_ID',
      'SECRET_PROJECT_NAME',
      'SECRET_FILENAME.pdf',
      'SECRET_ALIAS.pdf',
      pdfHash,
      'SECRET_TITLE',
      'SECRET_SONG_ID',
      'SECRET_CHART_ID',
    ]);
  });

  it('reports a trusted quota metadata failure after some batches as partial, not post-commit', async () => {
    const quota = new DOMException(
      'SECRET_QUOTA_MESSAGE /private/SECRET_FILENAME.pdf',
      'QuotaExceededError',
    );
    const { db, failBulkPut, caught } = await runImportWithFailingSongs(quota);

    expect(failBulkPut).toHaveBeenCalledTimes(1);
    expect(caught).toBe(quota);
    expect(caught).not.toBeInstanceOf(BundlePostCommitError);
    expect(await db.projects.get('SECRET_PROJECT_ID')).toBeDefined();
    expect(await db.songs.get('SECRET_SONG_ID')).toBeUndefined();

    const { raw, report } = readReport();
    const events = report.events;
    const batchOk = events.filter(
      (event) => event.phase === 'metadata-batch' && event.outcome === 'ok',
    );
    expect(batchOk).toHaveLength(1);
    expect(batchOk[0]).toMatchObject({ count: 1, irreversible: 'partial' });
    const batchError = events.find(
      (event) => event.phase === 'metadata-batch' && event.outcome === 'error',
    );
    expect(batchError).toMatchObject({
      code: 'quota-exceeded',
      count: 1,
      irreversible: 'partial',
      direction: 'import',
      operation: 1,
    });
    const commitError = events.find(
      (event) => event.phase === 'commit' && event.outcome === 'error',
    );
    expect(commitError).toMatchObject({
      code: 'quota-exceeded',
      irreversible: 'partial',
      direction: 'import',
      operation: 1,
    });
    expect(events.some((event) => event.phase === 'commit' && event.outcome === 'ok')).toBe(false);
    expect(events.some((event) => event.phase === 'post-commit')).toBe(false);

    expectNoSecrets(raw, [
      'SECRET_QUOTA_MESSAGE',
      'SECRET_FILENAME.pdf',
      'SECRET_PROJECT_ID',
      'SECRET_PROJECT_NAME',
      'SECRET_TITLE',
      'SECRET_SONG_ID',
    ]);
  });

  it('does not replay a disconnected batch; records the confirmed prior batch and unknown current one', async () => {
    installFakeOpfsLocks();
    await recorder.clearDiagnostics();
    await recorder.enableDiagnostics();
    expect(recorder.diagnosticStatus.value.persisted).toBe(true);
    const disconnect = new DOMException(
      'Connection to Indexed Database server lost',
      'UnknownError',
    );
    const { db, failBulkPut, caught, reopen } = await runImportWithFailingSongs(disconnect);
    expect(caught).toBe(disconnect);
    expect(reopen).not.toHaveBeenCalled();
    expect(failBulkPut).toHaveBeenCalledTimes(1);
    expect(await db.projects.count()).toBe(1);
    const { report } = readReport();
    const confirmed = { writesStarted: true, batchesConfirmed: 1, batchOutcomeUnknown: false };
    const unknown = { ...confirmed, batchOutcomeUnknown: true };
    expect(report.events.filter(({ phase }) => phase === 'metadata-batch')).toMatchObject([
      {
        outcome: 'started',
        idbRecovery: { writesStarted: true, batchesConfirmed: 0, batchOutcomeUnknown: true },
      },
      { outcome: 'ok', idbRecovery: confirmed },
      { outcome: 'started', idbRecovery: unknown },
      { outcome: 'error', irreversible: 'partial', idbRecovery: unknown },
    ]);
    expect(report.events.filter(({ phase }) => phase === 'commit').at(-1)).toMatchObject({
      outcome: 'error',
      irreversible: 'partial',
      idbRecovery: unknown,
    });
    expect(
      report.events.some(({ phase }) => phase === 'idb-reconnect' || phase === 'post-commit'),
    ).toBe(false);
    await vi.waitFor(() => {
      const raw = window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY) ?? '';
      expect(CheckpointReportSchema.parse(JSON.parse(raw)).events[0]).toMatchObject({
        phase: 'commit',
        outcome: 'error',
        idbRecovery: unknown,
      });
    });
  });

  it('does not trust a self-named quota error during metadata writes', async () => {
    const spoofed = new Error('QuotaExceededError SECRET_FAKE_QUOTA /private/SECRET_FILENAME.pdf');
    spoofed.name = 'QuotaExceededError';
    const { caught } = await runImportWithFailingSongs(spoofed);

    expect(caught).toBe(spoofed);
    expect(caught).not.toBeInstanceOf(BundlePostCommitError);

    const { raw, report } = readReport();
    const events = report.events;
    const batchError = events.find(
      (event) => event.phase === 'metadata-batch' && event.outcome === 'error',
    );
    expect(batchError).toMatchObject({
      code: 'metadata-failed',
      irreversible: 'partial',
    });
    const commitError = events.find(
      (event) => event.phase === 'commit' && event.outcome === 'error',
    );
    expect(commitError).toMatchObject({
      code: 'metadata-failed',
      irreversible: 'partial',
    });
    expect(events.some((event) => event.code === 'quota-exceeded')).toBe(false);

    expectNoSecrets(raw, [
      'SECRET_FAKE_QUOTA',
      'SECRET_FILENAME.pdf',
      'SECRET_PROJECT_ID',
      'SECRET_PROJECT_NAME',
      'SECRET_TITLE',
      'SECRET_SONG_ID',
    ]);
  });

  it('retains the confirmed commit and throws BundlePostCommitError when post-commit checks fail', async () => {
    const now = Date.now();
    const pdfHash = 'a'.repeat(64);
    const manifest = makeManifest({
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'SECRET_FILENAME.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: 10,
          kind: 'standalone',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: now,
        },
      ],
    });
    const targetDb = makeDb();
    await targetDb.open();
    const baseStore = new IdbBlobStore(targetDb);
    const postCommitError = new Error(
      `SECRET_POST_COMMIT_MESSAGE /private/SECRET_FILENAME.pdf ${pdfHash}`,
    );
    const failingStore: BlobStore = {
      put: async (hash, bytes, options) => baseStore.put(hash, bytes, options),
      putBlob: async (hash, blob, options) => baseStore.putBlob(hash, blob, options),
      get: async (hash, options) => baseStore.get(hash, options),
      getBlob: async (hash, options) => baseStore.getBlob(hash, options),
      has: async () => {
        throw postCommitError;
      },
      delete: async (hash, options) => baseStore.delete(hash, options),
      listHashes: async () => {
        throw postCommitError;
      },
      clear: async (options) => baseStore.clear(options),
    };
    const trace = startTransferTrace('import', 'service');

    let caught: unknown;
    try {
      await importBundle(JSON.stringify(manifest), {
        db: targetDb,
        blobStore: failingStore,
        trace,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BundlePostCommitError);
    const postCommit = caught as BundlePostCommitError;
    expect(postCommit.committed).toBe(true);
    expect(postCommit.code).toBe('post-commit-failed');
    expect(postCommit.cause).toBe(postCommitError);
    expect(await targetDb.pdfFiles.get(pdfHash)).toBeDefined();

    const { raw, report } = readReport();
    const events = report.events;
    expect(events.every((event) => event.operation === 1)).toBe(true);
    expect(events.every((event) => event.direction === 'import')).toBe(true);
    expect(events.every((event) => event.entry === 'service')).toBe(true);
    const commitOk = events.find((event) => event.phase === 'commit' && event.outcome === 'ok');
    expect(commitOk).toMatchObject({
      irreversible: 'committed',
      count: 1,
    });
    const blobError = events.find(
      (event) => event.phase === 'blob-read' && event.outcome === 'error',
    );
    expect(blobError).toMatchObject({
      code: 'blob-read-failed',
      irreversible: 'committed',
    });
    const postCommitErrorEvent = events.find(
      (event) => event.phase === 'post-commit' && event.outcome === 'error',
    );
    expect(postCommitErrorEvent).toMatchObject({
      code: 'post-commit-failed',
      irreversible: 'committed',
    });

    expectNoSecrets(raw, ['SECRET_POST_COMMIT_MESSAGE', 'SECRET_FILENAME.pdf', pdfHash]);
  });

  it('keeps worker fallback ZIP artifacts unchanged and traces package success', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
    try {
      class BrokenWorker {
        constructor() {
          throw new Error('SECRET_WORKER_MESSAGE');
        }
      }
      vi.stubGlobal('Worker', BrokenWorker);

      const manifest = JSON.stringify({
        schemaVersion: 1,
        scope: 'setlist',
        bundleLabel: 'worker-fallback',
      });
      const payload = new Uint8Array([10, 20, 30, 40, 50]);
      const entries = [{ path: 'blobs/abc.bin', blob: new Blob([payload]) }];
      const baseline = await buildZipFromBlobs(manifest, entries);
      const trace = startTransferTrace('export', 'transfer');
      const fallback = await buildZipOffThread(manifest, entries, undefined, trace);

      const fallbackBytes = new Uint8Array(await fallback.arrayBuffer());
      const baselineBytes = new Uint8Array(await baseline.arrayBuffer());
      expect(Buffer.compare(fallbackBytes, baselineBytes)).toBe(0);
      const unzipped = unzipSync(fallbackBytes);
      expect(strFromU8(unzipped['manifest.json'])).toBe(manifest);
      expect(Array.from(unzipped['blobs/abc.bin'] ?? [])).toEqual([10, 20, 30, 40, 50]);

      const { raw, report } = readReport();
      expect(
        report.events.map((event) => ({ phase: event.phase, outcome: event.outcome })),
      ).toEqual([
        { phase: 'package', outcome: 'started' },
        { phase: 'package', outcome: 'ok' },
      ]);
      expect(report.events[1]).toMatchObject({
        bytes: fallback.size,
        count: 1,
        direction: 'export',
        operation: 1,
        entry: 'transfer',
      });
      expectNoSecrets(raw, ['SECRET_WORKER_MESSAGE']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['write', 'get-file'] as const)(
    'carries a partial worker %s failure and its evidence into the durable checkpoint',
    async (site) => {
      Object.defineProperty(navigator, 'locks', {
        value: {
          request: async (_name: string, _options: { mode: 'exclusive' }, callback: () => void) =>
            callback(),
        },
        configurable: true,
        writable: true,
      });
      await recorder.clearDiagnostics();
      await recorder.enableDiagnostics();
      expect(recorder.diagnosticStatus.value.enabled).toBe(true);
      expect(recorder.diagnosticStatus.value.persisted).toBe(true);

      const now = Date.now();
      const firstBytes = strToU8('%PDF-1.7\nFIRST_PDF');
      const secondBytes = strToU8('%PDF-1.7\nSECOND_PDF_FAILS');
      const firstHash = await sha256Hex(firstBytes);
      const secondHash = await sha256Hex(secondBytes);
      const manifest = makeManifest({
        includesPdfBlobs: true,
        pdfFiles: [
          {
            id: firstHash,
            filename: 'first-private.pdf',
            aliases: [],
            pageCount: 1,
            byteSize: firstBytes.byteLength,
            kind: 'standalone',
            writtenFor: 'C',
            projectIds: [],
            pageAnchors: [],
            createdAt: now,
          },
          {
            id: secondHash,
            filename: 'second-private.pdf',
            aliases: [],
            pageCount: 1,
            byteSize: secondBytes.byteLength,
            kind: 'standalone',
            writtenFor: 'C',
            projectIds: [],
            pageAnchors: [],
            createdAt: now,
          },
        ],
      });
      const zipBytes = zipSync({
        'manifest.json': strToU8(JSON.stringify(manifest)),
        [`blobs/${firstHash}.bin`]: firstBytes,
        [`blobs/${secondHash}.bin`]: secondBytes,
      });
      const targetDb = makeDb();
      await targetDb.open();
      const baseStore = new IdbBlobStore(targetDb);
      const nativeError = new Error('same public restore error');
      const errorKind = site === 'get-file' ? 'unknown' : 'operation-error';
      const workerEvidence =
        site === 'get-file'
          ? ({
              message: 'Connection is lost',
              correlation: { requestId: 205, streamId: 3 },
              connectionProbe: { stage: 'file-size', outcome: 'ok', size: 2, cleanup: 'failed' },
            } as const)
          : {
              message: 'synthetic native OPFS message',
              correlation: { requestId: 4 },
              write: {
                offset: 0,
                requestedBytes: secondBytes.byteLength,
                writeNumber: 1,
                handleAgeMs: 10,
                recentWrites: [{ attemptedBytes: secondBytes.byteLength }],
              },
            };
      tagOpfsFailure(nativeError, { site, errorKind, opfsRestore: workerEvidence });
      let putCalls = 0;
      const store: BlobStore = {
        put: async (hash, bytes, options) => {
          putCalls += 1;
          if (putCalls === 2) {
            options?.onBackend?.('opfs-worker');
            throw nativeError;
          }
          options?.onBackend?.('idb');
          return baseStore.put(hash, bytes, options);
        },
        putBlob: (hash, blob, options) => baseStore.putBlob(hash, blob, options),
        openWriteStream: async () => null,
        get: (hash, options) => baseStore.get(hash, options),
        getBlob: (hash, options) => baseStore.getBlob(hash, options),
        has: (hash, options) => baseStore.has(hash, options),
        delete: (hash, options) => baseStore.delete(hash, options),
        listHashes: async () => [],
        clear: (options) => baseStore.clear(options),
      };
      const trace = startTransferTrace('import', 'transfer');
      let caught: unknown;
      try {
        await importBundle(zipBytes, {
          db: targetDb,
          blobStore: store,
          trace,
          inputName: 'input-private.gigbundle',
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(nativeError);
      expect(putCalls).toBe(2);
      expect(await baseStore.has(firstHash)).toBe(true);

      const { report } = readReport();
      const blobError = report.events.find(
        (event) => event.phase === 'blob-write' && event.outcome === 'error',
      );
      const expectedFailure = {
        phase: 'blob-write',
        outcome: 'error',
        direction: 'import',
        irreversible: 'partial',
        backend: 'opfs-worker',
        site,
        errorKind,
        opfsRestore: {
          ...workerEvidence,
          importContext: {
            expectedInflatedBytes: secondBytes.byteLength,
            pdfFilename: 'second-private.pdf',
            backupFilename: 'input-private.gigbundle',
          },
        },
      };
      expect(blobError).toMatchObject(expectedFailure);
      expect(
        report.events.some((event) => event.phase === 'commit' || event.phase === 'post-commit'),
      ).toBe(false);
      expect(await targetDb.pdfFiles.count()).toBe(0);

      await vi.waitFor(() => {
        const raw = window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY);
        expect(raw).toContain(workerEvidence.message);
      });

      vi.resetModules();
      const recoveredRecorder = await import('../diagnostics/recorder');
      recoveredRecorder.initializeDiagnostics();
      expect(recoveredRecorder.diagnosticStatus.value).toMatchObject({
        recovered: true,
        hasReport: true,
      });
      const recoveredRaw = recoveredRecorder.getDiagnosticReport();
      const recovered = JSON.parse(recoveredRaw) as DiagnosticReport;
      expect(DiagnosticReportSchema.safeParse(recovered).success).toBe(true);
      expect(recovered.events).toHaveLength(1);
      expect(recovered.events[0]).toMatchObject(expectedFailure);
      await recoveredRecorder.clearDiagnostics();
    },
  );

  it('keeps a prior write partial and never commits when a large stream close fails', async () => {
    Object.defineProperty(navigator, 'locks', {
      value: {
        request: async (_name: string, _options: { mode: 'exclusive' }, callback: () => void) =>
          callback(),
      },
      configurable: true,
      writable: true,
    });
    await recorder.clearDiagnostics();
    await recorder.enableDiagnostics();
    expect(recorder.diagnosticStatus.value.persisted).toBe(true);
    const now = Date.now();
    const smallBytes = strToU8('%PDF-1.7\nsmall-before-large');
    const largeBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 4096);
    largeBytes.fill(0x5a);
    const smallHash = await sha256Hex(smallBytes);
    const largeHash = await sha256Hex(largeBytes);
    const manifest = makeManifest({
      includesPdfBlobs: true,
      pdfFiles: [
        {
          id: smallHash,
          filename: 'small-before-large.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: smallBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: now,
        },
        {
          id: largeHash,
          filename: 'realbook-5th-bb.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: largeBytes.byteLength,
          kind: 'fakebook',
          writtenFor: 'Bb',
          projectIds: [],
          pageAnchors: [],
          createdAt: now,
        },
      ],
    });
    const zipBytes = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${smallHash}.bin`]: smallBytes,
      [`blobs/${largeHash}.bin`]: largeBytes,
    });
    const targetDb = makeDb();
    await targetDb.open();
    const baseStore = new IdbBlobStore(targetDb);
    const nativeError = new Error('same public streaming close error');
    tagOpfsFailure(nativeError, {
      site: 'stream-close',
      errorKind: 'invalid-state',
      opfsRestore: {
        message: 'synthetic standalone AccessHandle is closed',
        correlation: { requestId: 80, streamId: 7 },
      },
    });
    const partialSizes: number[] = [];
    const store: BlobStore = {
      put: async (hash, bytes, options) => {
        options?.onBackend?.('opfs-worker');
        await baseStore.put(hash, bytes, options);
      },
      putBlob: async (hash, blob, options) => {
        options?.onBackend?.('opfs-worker');
        await baseStore.putBlob(hash, blob, options);
      },
      openWriteStream: async (hash, options) => {
        expect(hash).toBe(largeHash);
        options?.onBackend?.('opfs-worker');
        let offset = 0;
        return {
          write: async (chunk) => {
            offset += chunk.byteLength;
            partialSizes.push(offset);
          },
          close: async () => {
            throw nativeError;
          },
          abort: async () => {
            // Simulate denied cleanup; the failed import must not commit it.
          },
        };
      },
      get: (hash, options) => baseStore.get(hash, options),
      getBlob: (hash, options) => baseStore.getBlob(hash, options),
      has: (hash, options) => baseStore.has(hash, options),
      delete: (hash, options) => baseStore.delete(hash, options),
      listHashes: (options) => baseStore.listHashes(options),
      clear: (options) => baseStore.clear(options),
    };
    const trace = startTransferTrace('import', 'transfer');
    let caught: unknown;
    try {
      await importBundle(zipBytes, {
        db: targetDb,
        blobStore: store,
        trace,
        inputName: 'standalone-private.gigbundle',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(nativeError);
    expect(partialSizes.length).toBeGreaterThan(0);
    expect(partialSizes[partialSizes.length - 1]).toBeGreaterThan(0);
    expect(await baseStore.has(smallHash)).toBe(true);
    expect(await baseStore.has(largeHash)).toBe(false);
    expect(await targetDb.pdfFiles.count()).toBe(0);
    const { raw, report } = readReport();
    const blobError = report.events.find(
      (event) => event.phase === 'blob-write' && event.outcome === 'error',
    );
    expect(blobError).toMatchObject({
      irreversible: 'partial',
      site: 'stream-close',
      errorKind: 'invalid-state',
      opfsRestore: {
        message: 'synthetic standalone AccessHandle is closed',
        importContext: {
          pdfFilename: 'realbook-5th-bb.pdf',
          backupFilename: 'standalone-private.gigbundle',
        },
      },
    });
    expect(report.events.some((event) => event.phase === 'commit')).toBe(false);
    expect(report.events.some((event) => event.phase === 'post-commit')).toBe(false);
    expect(raw).toContain('synthetic standalone AccessHandle is closed');
    expect(raw).not.toContain('"irreversible":"committed"');
    expect(raw).not.toContain(largeHash);
    await vi.waitFor(() => {
      expect(window.localStorage.getItem(recorder.DIAGNOSTIC_STORAGE_KEY)).toContain(
        'synthetic standalone AccessHandle is closed',
      );
    });
  });

  it('adds trusted import context to an OPFS failure without changing the error or committing', async () => {
    const now = Date.now();
    const pdfBytes = strToU8('%PDF-1.7\nSECRET_RAW_PDF_BYTES');
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = makeManifest({
      includesPdfBlobs: true,
      projects: [
        {
          id: 'SECRET_PROJECT_ID',
          name: 'SECRET_PROJECT_NAME',
          color: '#222222',
          updatedAt: now,
        },
      ],
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'manifest-private.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: pdfBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: now,
        },
      ],
    });
    const zipBytes = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${pdfHash}.bin`]: pdfBytes,
    });
    const targetDb = makeDb();
    await targetDb.open();
    const nativeError = new Error('same public restore error');
    tagOpfsFailure(nativeError, {
      site: 'write',
      errorKind: 'operation-error',
      opfsRestore: {
        message: 'synthetic native OPFS message',
        correlation: { requestId: 4 },
        write: {
          offset: 0,
          requestedBytes: pdfBytes.byteLength,
          writeNumber: 1,
          handleAgeMs: 10,
          recentWrites: [{ attemptedBytes: pdfBytes.byteLength }],
        },
      },
    });
    const put = vi.fn(async () => {
      throw nativeError;
    });
    let underlyingOptions: BlobStoreOperationOptions | undefined;
    const unexpected = () => Promise.reject(new Error('unexpected store call'));
    const store: BlobStore = {
      put: async (_hash, _bytes, options) => {
        underlyingOptions = options;
        options?.onBackend?.('opfs-worker');
        return put();
      },
      putBlob: unexpected,
      openWriteStream: unexpected,
      get: async () => null,
      getBlob: async () => null,
      has: async () => false,
      delete: unexpected,
      listHashes: async () => [],
      clear: unexpected,
    };
    const trace = startTransferTrace('import', 'transfer');
    let caught: unknown;
    try {
      await importBundle(zipBytes, {
        db: targetDb,
        blobStore: store,
        trace,
        inputName: 'input-private.gigbundle',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(nativeError);
    expect(put).toHaveBeenCalledTimes(1);
    expect(underlyingOptions?.captureStack).toBe(true);
    expect(underlyingOptions?.opfsRestoreContext).toBeUndefined();
    expect(await targetDb.projects.get('SECRET_PROJECT_ID')).toBeUndefined();
    expect(await targetDb.pdfFiles.get(pdfHash)).toBeUndefined();

    const { raw, report } = readReport();
    const blobError = report.events.find(
      (event) => event.phase === 'blob-write' && event.outcome === 'error',
    );
    expect(blobError).toMatchObject({
      site: 'write',
      errorKind: 'operation-error',
      opfsRestore: {
        message: 'synthetic native OPFS message',
        correlation: { requestId: 4 },
        write: { offset: 0, writeNumber: 1 },
        importContext: {
          expectedInflatedBytes: pdfBytes.byteLength,
          pdfFilename: 'manifest-private.pdf',
          backupFilename: 'input-private.gigbundle',
        },
      },
    });
    expect(
      report.events.some((event) => event.phase === 'extract-verify' && event.outcome === 'error'),
    ).toBe(true);
    expect(
      report.events.some((event) => event.phase === 'commit' || event.phase === 'post-commit'),
    ).toBe(false);
    expect(raw).toContain('synthetic native OPFS message');
    expect(raw).toContain('manifest-private.pdf');
    expect(raw).toContain('input-private.gigbundle');
    expectNoSecrets(raw, [
      'SECRET_RAW_PDF_BYTES',
      'SECRET_BUNDLE_LABEL',
      'SECRET_PROJECT_ID',
      'SECRET_PROJECT_NAME',
      pdfHash,
    ]);
  });
});
