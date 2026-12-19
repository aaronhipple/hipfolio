import {
  type TransferBackend,
  type TransferTrace,
  transferErrorCode,
} from '../diagnostics/transferTrace';
import type {
  BlobStore,
  BlobStoreBackend,
  BlobStoreOperationOptions,
  BlobStorePutOptions,
  BlobStreamWriter,
} from './blobStore';

type EventFields = Parameters<TransferTrace['event']>[2];
type WriteState = 'started' | 'written';

interface WriteOperation {
  started: boolean;
  done: boolean;
  backend: TransferBackend | null;
}

function normalizeBackend(value: unknown): TransferBackend | null {
  return value === 'opfs' || value === 'opfs-worker' || value === 'idb' ? value : null;
}

function reportWriteState(onWrite: (state: WriteState) => void, state: WriteState): void {
  try {
    onWrite(state);
  } catch {
    // Observers are diagnostic-only and must never disrupt restore behavior.
  }
}

function reportTraceEvent(
  trace: TransferTrace,
  outcome: 'started' | 'ok' | 'error',
  fields: EventFields,
): void {
  try {
    trace.event('blob-write', outcome, fields);
  } catch {
    // Diagnostics are best-effort and must never disrupt storage.
  }
}

/**
 * Wraps a BlobStore so restore writes report the actually selected backend
 * without adding probes or changing fallback/retry behavior. Trace events are
 * aggregated at the first actual write transition, backend changes and the
 * first terminal write error; per-chunk/per-PDF activity goes to onWrite.
 */
export function traceRestoreBlobs(
  store: BlobStore,
  trace: TransferTrace,
  onWrite: (state: WriteState) => void,
): BlobStore {
  let reportedStarted = false;
  let reportedSuccess = false;
  let reportedTerminalError = false;
  let reportedBackend: TransferBackend | null = null;
  let anyWriteSucceeded = false;

  const updateBackend = (op: WriteOperation, backend: BlobStoreBackend): void => {
    const normalized = normalizeBackend(backend);
    if (!normalized || op.done) return;
    op.backend = normalized;
    if (op.started) noteStarted(op);
  };

  const withBackendObserver = <T extends BlobStoreOperationOptions | undefined>(
    options: T,
    op: WriteOperation,
  ): T => {
    const original = options?.onBackend;
    const next = (options ? { ...options } : {}) as T & BlobStoreOperationOptions;
    next.onBackend = (backend: BlobStoreBackend) => {
      updateBackend(op, backend);
      if (typeof original === 'function') {
        try {
          original(backend);
        } catch {
          // Ignore observer failures.
        }
      }
    };
    return next;
  };

  const noteStarted = (op: WriteOperation): void => {
    if (op.done || reportedTerminalError) return;
    const backend = op.backend ?? reportedBackend ?? 'unknown';
    if (reportedStarted && reportedBackend === backend) return;
    reportTraceEvent(trace, 'started', {
      backend,
      irreversible: anyWriteSucceeded ? 'partial' : 'pending',
    });
    reportedBackend = backend;
    reportedStarted = true;
  };

  const beginWrite = (op: WriteOperation): void => {
    op.started = true;
    reportWriteState(onWrite, 'started');
  };

  const completeWrite = (op: WriteOperation): void => {
    noteStarted(op);
    const backend = op.backend ?? reportedBackend ?? 'unknown';
    anyWriteSucceeded = true;
    reportWriteState(onWrite, 'written');
    if (!reportedSuccess && !reportedTerminalError) {
      reportTraceEvent(trace, 'ok', { backend, irreversible: 'partial' });
      reportedSuccess = true;
    }
    op.done = true;
  };

  const failWrite = (op: WriteOperation, error: unknown): void => {
    if (op.started) noteStarted(op);
    if (reportedTerminalError) return;
    const backend = op.backend ?? reportedBackend ?? 'unknown';
    const errorCode = transferErrorCode(error);
    reportTraceEvent(trace, 'error', {
      code: errorCode === 'unknown' ? 'blob-write-failed' : errorCode,
      backend,
      irreversible: 'uncertain',
    });
    reportedTerminalError = true;
    reportedBackend = backend;
    op.done = true;
  };

  const wrapWriter = (writer: BlobStreamWriter, op: WriteOperation): BlobStreamWriter => {
    let finished = false;
    let aborted = false;
    let failed = false;

    return {
      write: async (chunk: Uint8Array) => {
        try {
          await writer.write(chunk);
        } catch (error) {
          failed = true;
          failWrite(op, error);
          throw error;
        }
      },
      close: async () => {
        try {
          await writer.close();
        } catch (error) {
          failed = true;
          failWrite(op, error);
          throw error;
        }
        if (!finished && !aborted && !failed && !op.done) {
          finished = true;
          completeWrite(op);
        }
      },
      abort: async () => {
        aborted = true;
        await writer.abort();
      },
    };
  };

  const put = async (
    hash: string,
    bytes: Uint8Array,
    options?: BlobStorePutOptions,
  ): Promise<void> => {
    const op: WriteOperation = { started: false, done: false, backend: null };
    beginWrite(op);
    try {
      await store.put(hash, bytes, withBackendObserver(options, op));
    } catch (error) {
      failWrite(op, error);
      throw error;
    }
    completeWrite(op);
  };

  const putBlob = async (
    hash: string,
    blob: Blob,
    options?: BlobStoreOperationOptions,
  ): Promise<void> => {
    const op: WriteOperation = { started: false, done: false, backend: null };
    beginWrite(op);
    try {
      await store.putBlob(hash, blob, withBackendObserver(options, op));
    } catch (error) {
      failWrite(op, error);
      throw error;
    }
    completeWrite(op);
  };

  const openWriteStream = async (
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter | null> => {
    if (typeof store.openWriteStream !== 'function') {
      return null;
    }
    const op: WriteOperation = { started: false, done: false, backend: null };
    let writer: BlobStreamWriter | null;
    try {
      writer = await store.openWriteStream(hash, withBackendObserver(options, op));
    } catch (error) {
      failWrite(op, error);
      throw error;
    }
    if (!writer) {
      return null;
    }
    beginWrite(op);
    noteStarted(op);
    return wrapWriter(writer, op);
  };

  const traced: BlobStore = {
    put,
    putBlob,
    get: (hash, options) => store.get(hash, options),
    getBlob: (hash, options) => store.getBlob(hash, options),
    has: (hash, options) => store.has(hash, options),
    delete: (hash, options) => store.delete(hash, options),
    listHashes: (options) => store.listHashes(options),
    clear: (options) => store.clear(options),
  };
  if (typeof store.openWriteStream === 'function') {
    traced.openWriteStream = openWriteStream;
  }
  return traced;
}
