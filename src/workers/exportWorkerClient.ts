import type { ExportWorkerRequest, ExportWorkerResponse } from './exportWorker';
import type { ExtractGigPagesInput, ExtractGigPagesOutput, ZipBlobEntry } from './pdfPackerCore';
import type {
  BuildSetlistPacketCoreInput,
  SetlistExportProgress,
  SetlistExportResult,
} from './setlistPacketCore';

const IDLE_TERMINATE_MS = 30_000;

let workerInstance: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;

interface PendingJob {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (message: string) => void;
  onPacketProgress?: (progress: SetlistExportProgress) => void;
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
      if (msg.kind === 'packetProgress') {
        job.onPacketProgress?.(msg.progress);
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
    worker.onmessageerror = () => {
      const err = new Error('Failed to deserialize export worker message');
      for (const job of pendingJobs.values()) {
        job.reject(err);
      }
      pendingJobs.clear();
      scheduleIdleTerminate();
    };
    workerInstance = worker;
    return worker;
  } catch {
    return null;
  }
}

const WORKER_UNAVAILABLE_CODE = 'WORKER_UNAVAILABLE';

function toPublicWorkerError(err: unknown): unknown {
  if (err instanceof Error && err.message === WORKER_UNAVAILABLE_CODE) {
    return new Error('Background export worker is unavailable in this browser.');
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
    return Promise.reject(new Error(WORKER_UNAVAILABLE_CODE));
  }
  const id = nextRequestId++;
  return new Promise<T>((resolve, reject) => {
    pendingJobs.set(id, {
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
      reject(postErr instanceof Error ? postErr : new Error(String(postErr)));
    }
  });
}

/**
 * Extracts requested pages into a compact PDF off the main thread when Dedicated Workers
 * are available, with transparent main-thread fallback for test environments.
 */
export async function extractGigPagesOffThread(
  input: ExtractGigPagesInput,
  onProgress?: (message: string) => void,
): Promise<ExtractGigPagesOutput> {
  try {
    return await runWorkerOp<ExtractGigPagesOutput>('extractGigPages', input, onProgress);
  } catch (err) {
    if (import.meta.env.MODE === 'test') {
      if (err instanceof Error && err.message === WORKER_UNAVAILABLE_CODE) {
        return (await import('./pdfPackerCore')).extractGigPagesToPdf(input, onProgress);
      }
      // If worker failed to spin up in a restricted environment, fall back safely
      if (!workerInstance) {
        return (await import('./pdfPackerCore')).extractGigPagesToPdf(input, onProgress);
      }
    }
    throw toPublicWorkerError(err);
  }
}

/**
 * Builds a `.gigbundle` ZIP off the main thread (streaming 2 MB blob slices in the Worker)
 * with transparent main-thread fallback in test environments.
 */
export async function buildZipOffThread(
  manifestJson: string,
  entries: ZipBlobEntry[],
  onProgress?: (message: string) => void,
): Promise<Blob> {
  try {
    return await runWorkerOp<Blob>('buildZip', { manifestJson, entries }, onProgress);
  } catch (err) {
    if (import.meta.env.MODE === 'test') {
      if (err instanceof Error && err.message === WORKER_UNAVAILABLE_CODE) {
        return (await import('./pdfPackerCore')).buildZipFromBlobs(
          manifestJson,
          entries,
          onProgress,
        );
      }
      if (!workerInstance) {
        return (await import('./pdfPackerCore')).buildZipFromBlobs(
          manifestJson,
          entries,
          onProgress,
        );
      }
    }
    throw toPublicWorkerError(err);
  }
}

/**
 * Builds a setlist export packet (Merged PDF, Floor PDF, Individual PDFs ZIP, or iGigBook ZIP)
 * off the main thread in `exportWorker.ts`, with in-process fallback in Vitest.
 */
export async function buildSetlistPacketOffThread(
  payload: Omit<BuildSetlistPacketCoreInput, 'getPdfBytes'>,
  onProgress?: (progress: SetlistExportProgress) => void,
): Promise<SetlistExportResult> {
  try {
    return await runWorkerOp<SetlistExportResult>(
      'buildSetlistPacket',
      payload,
      undefined,
      onProgress,
    );
  } catch (err) {
    if (import.meta.env.MODE === 'test') {
      if (err instanceof Error && err.message === WORKER_UNAVAILABLE_CODE) {
        return (await import('./setlistPacketCore')).buildSetlistPacketCore(payload, onProgress);
      }
      if (!workerInstance) {
        return (await import('./setlistPacketCore')).buildSetlistPacketCore(payload, onProgress);
      }
    }
    throw toPublicWorkerError(err);
  }
}
