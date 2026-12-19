import { DIAGNOSTIC_CODES, type DiagnosticCode } from '../diagnostics/reportSchema';
import {
  type TransferFields,
  type TransferTrace,
  tagTransferError,
  transferErrorCode,
} from '../diagnostics/transferTrace';
import type { ExportWorkerRequest, ExportWorkerResponse } from './exportWorker';
import type { ExtractGigPagesInput, ExtractGigPagesOutput, ZipBlobEntry } from './pdfPackerCore';
import type {
  BuildSetlistPacketCoreInput,
  SetlistExportProgress,
  SetlistExportResult,
} from './setlistPacketCore';

const IDLE_TERMINATE_MS = 30_000;
const ALLOWED_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set<string>(DIAGNOSTIC_CODES);
const MAX_SAFE_METRIC = Number.MAX_SAFE_INTEGER;

let workerInstance: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;

type WorkerOp = ExportWorkerRequest['op'];

interface PendingJob {
  op: WorkerOp;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (message: string) => void;
  onPacketProgress?: (progress: SetlistExportProgress) => void;
}

const pendingJobs = new Map<number, PendingJob>();

function createTaggedError(message: string, code: Parameters<typeof tagTransferError>[1]): Error {
  const err = new Error(message);
  tagTransferError(err, code);
  return err;
}

function safeTraceEvent(
  trace: TransferTrace | undefined,
  phase: Parameters<TransferTrace['event']>[0],
  outcome: Parameters<TransferTrace['event']>[1],
  fields?: TransferFields,
): void {
  if (!trace) return;
  try {
    trace.event(phase, outcome, fields);
  } catch {
    /* diagnostics never disrupt export work */
  }
}

function tracePackageFailure(trace: TransferTrace | undefined, err: unknown): void {
  if (!trace) return;
  if (isAbortError(err)) {
    safeTraceEvent(trace, 'package', 'cancelled');
    return;
  }
  const code = transferErrorCode(err);
  safeTraceEvent(trace, 'package', 'error', { code });
}

function safeMetric(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SAFE_METRIC
    ? value
    : undefined;
}

function readMetric(read: () => unknown): number | undefined {
  try {
    return safeMetric(read());
  } catch {
    return undefined;
  }
}

function tracePackageSuccess(
  trace: TransferTrace | undefined,
  result: unknown,
  bytesOf: (result: unknown) => unknown,
  countOf: (result: unknown) => unknown,
): void {
  if (!trace) return;
  const fields: TransferFields = {};
  const bytes = readMetric(() => bytesOf(result));
  if (bytes !== undefined) fields.bytes = bytes;
  const count = readMetric(() => countOf(result));
  if (count !== undefined) fields.count = count;
  safeTraceEvent(trace, 'package', 'ok', fields);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readField(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isAllowedDiagnosticCode(value: unknown): value is DiagnosticCode {
  return typeof value === 'string' && ALLOWED_DIAGNOSTIC_CODES.has(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSafeNonNegativeNumber(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_SAFE_METRIC
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isExtractGigPagesOutput(value: unknown): value is ExtractGigPagesOutput {
  if (!isObjectRecord(value)) return false;
  const pdfBytes = readField(value, 'pdfBytes');
  const sha256 = readField(value, 'sha256');
  const pageCount = readField(value, 'pageCount');
  const ranges = readField(value, 'ranges');
  if (
    !(pdfBytes instanceof Uint8Array) ||
    typeof sha256 !== 'string' ||
    !isSafeNonNegativeInteger(pageCount) ||
    !Array.isArray(ranges)
  ) {
    return false;
  }
  return ranges.every((range) => {
    if (range === null) return true;
    if (!isObjectRecord(range)) return false;
    return (
      isSafeNonNegativeInteger(readField(range, 'startPage')) &&
      isSafeNonNegativeInteger(readField(range, 'endPage'))
    );
  });
}

function isBlobValue(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob;
}

function isZipResult(value: unknown): value is Blob {
  return isBlobValue(value);
}

function isSetlistExportResult(value: unknown): value is SetlistExportResult {
  if (!isObjectRecord(value)) return false;
  const blob = readField(value, 'blob');
  const filename = readField(value, 'filename');
  const pdfFilename = readField(value, 'pdfFilename');
  const igbsetFilename = readField(value, 'igbsetFilename');
  const totalPages = readField(value, 'totalPages');
  const exportedItemCount = readField(value, 'exportedItemCount');
  const warnings = readField(value, 'warnings');
  return (
    isBlobValue(blob) &&
    typeof filename === 'string' &&
    typeof pdfFilename === 'string' &&
    (igbsetFilename === undefined || typeof igbsetFilename === 'string') &&
    isSafeNonNegativeInteger(totalPages) &&
    isSafeNonNegativeInteger(exportedItemCount) &&
    isStringArray(warnings)
  );
}

function isValidResultForOp(op: WorkerOp, value: unknown): boolean {
  switch (op) {
    case 'extractGigPages':
      return isExtractGigPagesOutput(value);
    case 'buildZip':
      return isZipResult(value);
    case 'buildSetlistPacket':
      return isSetlistExportResult(value);
    default:
      return false;
  }
}

function isValidPacketProgress(value: unknown): value is SetlistExportProgress {
  if (!isObjectRecord(value)) return false;
  return (
    isSafeNonNegativeNumber(readField(value, 'current')) &&
    isSafeNonNegativeNumber(readField(value, 'total')) &&
    typeof readField(value, 'label') === 'string'
  );
}

function isAbortError(err: unknown): boolean {
  try {
    return err instanceof Error
      ? err.name === 'AbortError'
      : typeof err === 'object' && err !== null && readField(err, 'name') === 'AbortError';
  } catch {
    return false;
  }
}

function scheduleIdleTerminate(): void {
  if (idleTimer) clearTimeout(idleTimer);
  if (pendingJobs.size > 0) return;
  idleTimer = setTimeout(() => {
    if (pendingJobs.size === 0 && workerInstance) {
      workerInstance.terminate();
      workerInstance = null;
    }
    idleTimer = null;
  }, IDLE_TERMINATE_MS);
}

function workerResponseError(message: string, code?: DiagnosticCode): Error {
  return createTaggedError(message, code ?? 'unknown');
}

function malformedReplyError(): Error {
  return createTaggedError('Malformed export worker reply', 'worker-message-failed');
}

function rejectJob(id: number, err: Error): void {
  const job = pendingJobs.get(id);
  if (!job) return;
  pendingJobs.delete(id);
  scheduleIdleTerminate();
  job.reject(err);
}

function rejectAllJobs(err: Error): void {
  const jobs = Array.from(pendingJobs.values());
  pendingJobs.clear();
  scheduleIdleTerminate();
  for (const job of jobs) {
    job.reject(err);
  }
}

function handleWorkerMessage(raw: unknown): void {
  let id: number | null = null;
  try {
    if (!isObjectRecord(raw)) {
      rejectAllJobs(malformedReplyError());
      return;
    }
    const rawId = readField(raw, 'id');
    if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId <= 0) {
      rejectAllJobs(malformedReplyError());
      return;
    }
    id = rawId;
    const job = pendingJobs.get(id);
    if (!job) return;

    const kind = readField(raw, 'kind');
    if (kind === 'progress') {
      const message = readField(raw, 'message');
      if (typeof message !== 'string') {
        rejectJob(id, malformedReplyError());
        return;
      }
      try {
        job.onProgress?.(message);
      } catch {
        /* progress listeners must not break worker protocol handling */
      }
      return;
    }

    if (kind === 'packetProgress') {
      const progress = readField(raw, 'progress');
      if (!isValidPacketProgress(progress)) {
        rejectJob(id, malformedReplyError());
        return;
      }
      try {
        job.onPacketProgress?.(progress);
      } catch {
        /* progress listeners must not break worker protocol handling */
      }
      return;
    }

    if (kind === 'result') {
      const data = readField(raw, 'data');
      if (!isValidResultForOp(job.op, data)) {
        rejectJob(id, malformedReplyError());
        return;
      }
      pendingJobs.delete(id);
      scheduleIdleTerminate();
      job.resolve(data);
      return;
    }

    if (kind === 'error') {
      const errorMessage = readField(raw, 'error');
      const code = readField(raw, 'code');
      if (
        typeof errorMessage !== 'string' ||
        (code !== undefined && !isAllowedDiagnosticCode(code))
      ) {
        rejectJob(id, malformedReplyError());
        return;
      }
      pendingJobs.delete(id);
      scheduleIdleTerminate();
      job.reject(workerResponseError(errorMessage, code as DiagnosticCode | undefined));
      return;
    }

    rejectJob(id, malformedReplyError());
  } catch {
    if (id !== null && pendingJobs.has(id)) {
      rejectJob(id, malformedReplyError());
    } else {
      rejectAllJobs(malformedReplyError());
    }
  }
}

function getOrCreateWorker(): Worker | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  if (workerInstance) {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    return workerInstance;
  }
  try {
    const worker = new Worker(new URL('./exportWorker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<ExportWorkerResponse>) => {
      try {
        handleWorkerMessage(event.data);
      } catch {
        rejectAllJobs(malformedReplyError());
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      const err = createTaggedError(event.message || 'Export worker error', 'worker-failed');
      rejectAllJobs(err);
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      worker.terminate();
      workerInstance = null;
    };
    worker.onmessageerror = () => {
      rejectAllJobs(
        createTaggedError('Failed to deserialize export worker message', 'worker-message-failed'),
      );
    };
    workerInstance = worker;
    return worker;
  } catch {
    return null;
  }
}

const WORKER_UNAVAILABLE_CODE = 'WORKER_UNAVAILABLE';

function isWorkerUnavailable(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message === WORKER_UNAVAILABLE_CODE || transferErrorCode(err) === 'worker-unavailable')
  );
}

function toPublicWorkerError(err: unknown): unknown {
  if (isWorkerUnavailable(err)) {
    return createTaggedError(
      'Background export worker is unavailable in this browser.',
      'worker-unavailable',
    );
  }
  return err;
}

function runWorkerOp<T>(
  op: ExportWorkerRequest['op'],
  payload: ExportWorkerRequest['payload'],
  onProgress?: (message: string) => void,
  onPacketProgress?: (progress: SetlistExportProgress) => void,
): Promise<T> {
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.reject(createTaggedError(WORKER_UNAVAILABLE_CODE, 'worker-unavailable'));
  }
  const id = nextRequestId++;
  return new Promise<T>((resolve, reject) => {
    pendingJobs.set(id, {
      op,
      resolve: (data) => resolve(data as T),
      reject,
      onProgress,
      onPacketProgress,
    });
    try {
      worker.postMessage({ id, op, payload } as ExportWorkerRequest);
    } catch (postErr) {
      pendingJobs.delete(id);
      scheduleIdleTerminate();
      const err = postErr instanceof Error ? postErr : new Error(String(postErr));
      tagTransferError(err, 'worker-message-failed');
      reject(err);
    }
  });
}

async function runTracedWorkerOp<T>(
  trace: TransferTrace | undefined,
  op: ExportWorkerRequest['op'],
  payload: ExportWorkerRequest['payload'],
  onProgress: ((message: string) => void) | undefined,
  onPacketProgress: ((progress: SetlistExportProgress) => void) | undefined,
  fallback: (() => Promise<T>) | undefined,
  bytesOf: (result: T) => number,
  countOf: (result: T) => number | undefined,
): Promise<T> {
  safeTraceEvent(trace, 'package', 'started');
  try {
    const result = await runWorkerOp<T>(op, payload, onProgress, onPacketProgress);
    tracePackageSuccess(
      trace,
      result,
      (value) => bytesOf(value as T),
      (value) => countOf(value as T),
    );
    return result;
  } catch (err) {
    if (fallback && (isWorkerUnavailable(err) || !workerInstance)) {
      try {
        const result = await fallback();
        tracePackageSuccess(
          trace,
          result,
          (value) => bytesOf(value as T),
          (value) => countOf(value as T),
        );
        return result;
      } catch (fallbackErr) {
        tracePackageFailure(trace, fallbackErr);
        throw fallbackErr;
      }
    }
    const publicErr = toPublicWorkerError(err);
    tracePackageFailure(trace, publicErr);
    throw publicErr;
  }
}

/**
 * Extracts requested pages into a compact PDF off the main thread when Dedicated Workers
 * are available, with transparent main-thread fallback for test environments.
 */
export async function extractGigPagesOffThread(
  input: ExtractGigPagesInput,
  onProgress?: (message: string) => void,
  trace?: TransferTrace,
): Promise<ExtractGigPagesOutput> {
  return runTracedWorkerOp(
    trace,
    'extractGigPages',
    input,
    onProgress,
    undefined,
    import.meta.env.MODE === 'test'
      ? async () => (await import('./pdfPackerCore')).extractGigPagesToPdf(input, onProgress)
      : undefined,
    (result) => result.pdfBytes.byteLength,
    (result) => result.pageCount,
  );
}

/**
 * Builds a `.gigbundle` ZIP off the main thread (streaming 2 MB blob slices in the Worker)
 * with transparent main-thread fallback in test environments.
 */
export async function buildZipOffThread(
  manifestJson: string,
  entries: ZipBlobEntry[],
  onProgress?: (message: string) => void,
  trace?: TransferTrace,
): Promise<Blob> {
  return runTracedWorkerOp(
    trace,
    'buildZip',
    { manifestJson, entries },
    onProgress,
    undefined,
    import.meta.env.MODE === 'test'
      ? async () =>
          (await import('./pdfPackerCore')).buildZipFromBlobs(manifestJson, entries, onProgress)
      : undefined,
    (blob) => blob.size,
    () => entries.length,
  );
}

/**
 * Builds a setlist export packet (Merged PDF, Floor PDF, Individual PDFs ZIP, or iGigBook ZIP)
 * off the main thread in `exportWorker.ts`, with in-process fallback in Vitest.
 */
export async function buildSetlistPacketOffThread(
  payload: Omit<BuildSetlistPacketCoreInput, 'getPdfBytes'>,
  onProgress?: (progress: SetlistExportProgress) => void,
  trace?: TransferTrace,
): Promise<SetlistExportResult> {
  return runTracedWorkerOp(
    trace,
    'buildSetlistPacket',
    payload,
    undefined,
    onProgress,
    import.meta.env.MODE === 'test'
      ? async () =>
          (await import('./setlistPacketCore')).buildSetlistPacketCore(payload, onProgress)
      : undefined,
    (result) => result.blob.size,
    (result) => result.exportedItemCount,
  );
}
