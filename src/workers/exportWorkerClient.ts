import type { ExportWorkerRequest, ExportWorkerResponse } from './exportWorker';
import type { ExtractGigPagesInput, ExtractGigPagesOutput, ZipBlobEntry } from './pdfPackerCore';

const IDLE_TERMINATE_MS = 30_000;

let workerInstance: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;

interface PendingJob {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (message: string) => void;
}

const pendingJobs = new Map<number, PendingJob>();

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
      const msg = event.data;
      const job = pendingJobs.get(msg.id);
      if (!job) return;
      if (msg.kind === 'progress') {
        job.onProgress?.(msg.message);
        return;
      }
      pendingJobs.delete(msg.id);
      scheduleIdleTerminate();
      if (msg.kind === 'result') {
        job.resolve(msg.data);
      } else {
        job.reject(new Error(msg.error));
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      const err = new Error(event.message || 'Export worker error');
      for (const job of pendingJobs.values()) {
        job.reject(err);
      }
      pendingJobs.clear();
      worker.terminate();
      workerInstance = null;
    };
    workerInstance = worker;
    return worker;
  } catch {
    return null;
  }
}

function runWorkerOp<T>(
  op: ExportWorkerRequest['op'],
  payload: ExportWorkerRequest['payload'],
  onProgress?: (message: string) => void,
): Promise<T> {
  const worker = getOrCreateWorker();
  if (!worker) {
    return Promise.reject(new Error('WORKER_UNAVAILABLE'));
  }
  const id = nextRequestId++;
  return new Promise<T>((resolve, reject) => {
    pendingJobs.set(id, {
      resolve: (data) => resolve(data as T),
      reject,
      onProgress,
    });
    worker.postMessage({ id, op, payload } as ExportWorkerRequest);
  });
}

/**
 * Extracts requested pages into a compact PDF off the main thread when Dedicated Workers
 * are available, with transparent main-thread fallback for test/restricted environments.
 */
export async function extractGigPagesOffThread(
  input: ExtractGigPagesInput,
  onProgress?: (message: string) => void,
): Promise<ExtractGigPagesOutput> {
  try {
    return await runWorkerOp<ExtractGigPagesOutput>('extractGigPages', input, onProgress);
  } catch (err) {
    if (err instanceof Error && err.message === 'WORKER_UNAVAILABLE') {
      return (await import('./pdfPackerCore')).extractGigPagesToPdf(input, onProgress);
    }
    // If worker failed to spin up in a restricted environment, fall back safely
    if (!workerInstance) {
      return (await import('./pdfPackerCore')).extractGigPagesToPdf(input, onProgress);
    }
    throw err;
  }
}

/**
 * Builds a `.gigbundle` ZIP off the main thread (streaming 2 MB blob slices in the Worker)
 * with transparent main-thread fallback.
 */
export async function buildZipOffThread(
  manifestJson: string,
  entries: ZipBlobEntry[],
  onProgress?: (message: string) => void,
): Promise<Blob> {
  try {
    return await runWorkerOp<Blob>('buildZip', { manifestJson, entries }, onProgress);
  } catch (err) {
    if (err instanceof Error && err.message === 'WORKER_UNAVAILABLE') {
      return (await import('./pdfPackerCore')).buildZipFromBlobs(manifestJson, entries, onProgress);
    }
    if (!workerInstance) {
      return (await import('./pdfPackerCore')).buildZipFromBlobs(manifestJson, entries, onProgress);
    }
    throw err;
  }
}
