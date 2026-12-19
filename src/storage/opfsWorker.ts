import { captureStackFrames } from '../diagnostics/stackFrames';
import {
  classifyOpfsErrorKind,
  createOpfsStructuredError,
  OPFS_DIAGNOSTIC_LIMITS,
  type OpfsErrorKind,
  type OpfsFailureSite,
  type OpfsRestoreFailureDetails,
  type OpfsWriteAttempt,
  sanitizeOpfsRestoreDetails,
} from './opfsFailure';

interface SyncAccessHandle {
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  getSize?(): number;
  flush(): void;
  close(): void;
}

type FileHandleWithSync = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncAccessHandle>;
};

export type OpfsWorkerRequest =
  | { id: number; op?: 'write'; hash: string; buffer: ArrayBuffer; captureStack?: boolean }
  | {
      id: number;
      op: 'openStream';
      streamId: number;
      hash: string;
      captureStack?: boolean;
    }
  | {
      id: number;
      op: 'writeStream';
      streamId: number;
      buffer: ArrayBuffer;
      captureStack?: boolean;
    }
  | { id: number; op: 'closeStream'; streamId: number; captureStack?: boolean }
  | { id: number; op: 'abortStream'; streamId: number; captureStack?: boolean };

export type OpfsWorkerWriteRequest = Extract<OpfsWorkerRequest, { op?: 'write' }>;

export type OpfsWorkerErrorCode = 'quota-exceeded';

export type OpfsWorkerResponse =
  | { id: number; ok: true }
  | {
      id: number;
      ok: false;
      code?: OpfsWorkerErrorCode;
      site?: OpfsFailureSite;
      errorKind?: OpfsErrorKind;
      stackFrames?: string[];
      stackAtFailureSite?: true;
      opfsRestore?: OpfsRestoreFailureDetails;
    };

interface ActiveStream {
  hash: string;
  accessHandle: SyncAccessHandle;
  offset: number;
  openedAt: number;
  writeCount: number;
  recentWrites: OpfsWriteAttempt[];
}

interface WorkerFailure {
  site: OpfsFailureSite;
  errorKind: OpfsErrorKind;
  stackFrames?: string[];
  stackAtFailureSite?: true;
  opfsRestore?: OpfsRestoreFailureDetails;
}

function readOriginalMessage(error: unknown): string | undefined {
  try {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
      return undefined;
    }
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

function rememberWrite(stream: ActiveStream, attempt: OpfsWriteAttempt): void {
  stream.recentWrites.push(attempt);
  if (stream.recentWrites.length > OPFS_DIAGNOSTIC_LIMITS.recentWrites) {
    stream.recentWrites.shift();
  }
}

function writeFailureDetails(
  stream: ActiveStream,
  offset: number,
  requestedBytes: number,
  writeNumber: number,
): OpfsRestoreFailureDetails['write'] {
  return {
    offset,
    requestedBytes,
    writeNumber,
    handleAgeMs: Math.max(0, Date.now() - stream.openedAt),
    recentWrites: stream.recentWrites.map((attempt) => ({ ...attempt })),
  };
}

function probeSizeAtFailedWrite(
  accessHandle: SyncAccessHandle,
  details: OpfsRestoreFailureDetails | undefined,
): void {
  if (!details?.write) return;
  // This is deliberately outside recordFailure: probe errors can never replace
  // the original exception, classification, message, or stack.
  try {
    const getSize = accessHandle.getSize;
    if (typeof getSize !== 'function') return;
    const size = getSize.call(accessHandle);
    if (!Number.isSafeInteger(size) || size < 0) return;
    details.write.sizeProbe = { ...details.write.sizeProbe, size };
  } catch (probeError) {
    details.write.sizeProbe = {
      ...details.write.sizeProbe,
      error: readOriginalMessage(probeError),
    };
  }
}

let blobsDirPromise: Promise<FileSystemDirectoryHandle> | null = null;
const activeStreams = new Map<number, ActiveStream>();

async function getBlobsDir(): Promise<FileSystemDirectoryHandle> {
  if (!blobsDirPromise) {
    blobsDirPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle('blobs', { create: true });
    })();
  }
  return blobsDirPromise;
}

function fallbackSiteForRequest(msg: OpfsWorkerRequest): OpfsFailureSite {
  if (msg.op === 'openStream') return 'open-sync-handle';
  if (msg.op === 'writeStream') return 'stream-write';
  if (msg.op === 'closeStream') return 'stream-close';
  if (msg.op === 'abortStream') return 'abort';
  return 'write';
}

self.onmessage = async (event: MessageEvent<OpfsWorkerRequest>) => {
  const msg = event.data;
  const { id } = msg;
  // The existing request/generation gate covers frames and the disclosed OPFS
  // restore payload; there is no second opt-in flag.
  const captureStack = msg.captureStack === true;
  let failure: WorkerFailure | undefined;

  const recordFailure = (
    err: unknown,
    site: OpfsFailureSite,
    write?: OpfsRestoreFailureDetails['write'],
  ): void => {
    // Capture the original failure before cleanup (close/remove) can replace it.
    if (failure) return;
    const errorKind = classifyOpfsErrorKind(err);
    let stackFrames: string[] | undefined;
    let stackAtFailureSite: true | undefined;
    let opfsRestore: OpfsRestoreFailureDetails | undefined;
    if (captureStack) {
      const correlation = {
        requestId: id,
        ...('streamId' in msg ? { streamId: msg.streamId } : {}),
      };
      // Read the native message only after the request-level opt-in. The
      // sanitizer keeps an exact bounded prefix and marks any truncation.
      opfsRestore = sanitizeOpfsRestoreDetails({
        message: readOriginalMessage(err),
        correlation,
        ...(write ? { write } : {}),
      });
      stackFrames = captureStackFrames(err);
      if (!stackFrames) {
        // Native DOMExceptions may have no stack, including in dedicated workers.
        // Keep the worker's catch-site stack, explicitly labeled as a fallback.
        stackFrames = captureStackFrames(new Error());
        if (stackFrames) stackAtFailureSite = true;
      }
    }
    failure = {
      site,
      errorKind,
      ...(stackFrames ? { stackFrames, stackAtFailureSite } : {}),
      ...(opfsRestore ? { opfsRestore } : {}),
    };
  };

  try {
    if (msg.op === 'openStream') {
      let dir: FileSystemDirectoryHandle;
      try {
        dir = await getBlobsDir();
      } catch (err) {
        recordFailure(err, 'directory');
        throw err;
      }
      let fileHandle: FileHandleWithSync;
      try {
        fileHandle = (await dir.getFileHandle(msg.hash, { create: true })) as FileHandleWithSync;
      } catch (err) {
        recordFailure(err, 'get-file');
        throw err;
      }
      if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        const err = createOpfsStructuredError(
          'unsupported',
          'FileSystemFileHandle.createSyncAccessHandle is not supported',
        );
        recordFailure(err, 'open-sync-handle');
        await dir.removeEntry(msg.hash).catch(() => {});
        throw err;
      }
      let accessHandle: SyncAccessHandle;
      try {
        accessHandle = await fileHandle.createSyncAccessHandle();
      } catch (err) {
        recordFailure(err, 'open-sync-handle');
        throw err;
      }
      const openedAt = Date.now();
      try {
        accessHandle.truncate(0);
      } catch (err) {
        recordFailure(err, 'truncate');
        try {
          accessHandle.close();
        } catch (closeErr) {
          recordFailure(closeErr, 'close');
          throw closeErr;
        }
        await dir.removeEntry(msg.hash).catch(() => {});
        throw err;
      }
      activeStreams.set(msg.streamId, {
        hash: msg.hash,
        accessHandle,
        offset: 0,
        openedAt,
        writeCount: 0,
        recentWrites: [],
      });
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    if (msg.op === 'writeStream') {
      const stream = activeStreams.get(msg.streamId);
      if (!stream) {
        const err = createOpfsStructuredError(
          'missing-stream',
          `OPFS stream ${msg.streamId} is not open`,
        );
        recordFailure(err, 'stream-write');
        throw err;
      }
      const view = new Uint8Array(msg.buffer);
      if (view.byteLength > 0) {
        if (!captureStack && stream.recentWrites.length > 0) stream.recentWrites.length = 0;
        const offset = stream.offset;
        const requestedBytes = view.byteLength;
        const writeNumber = stream.writeCount + 1;
        stream.writeCount = writeNumber;
        try {
          const written = stream.accessHandle.write(view, { at: offset });
          stream.offset += written;
          if (captureStack)
            rememberWrite(stream, { attemptedBytes: requestedBytes, returnedBytes: written });
        } catch (err) {
          if (captureStack) rememberWrite(stream, { attemptedBytes: requestedBytes });
          recordFailure(
            err,
            'stream-write',
            captureStack
              ? writeFailureDetails(stream, offset, requestedBytes, writeNumber)
              : undefined,
          );
          if (captureStack) probeSizeAtFailedWrite(stream.accessHandle, failure?.opfsRestore);
          throw err;
        }
      }
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    if (msg.op === 'closeStream') {
      const stream = activeStreams.get(msg.streamId);
      if (!stream) {
        const err = createOpfsStructuredError(
          'missing-stream',
          `OPFS stream ${msg.streamId} is not open`,
        );
        recordFailure(err, 'stream-close');
        throw err;
      }
      activeStreams.delete(msg.streamId);
      let flushFailed = false;
      let flushError: unknown;
      try {
        stream.accessHandle.flush();
      } catch (err) {
        flushFailed = true;
        flushError = err;
        recordFailure(err, 'stream-flush');
      }
      try {
        stream.accessHandle.close();
      } catch (err) {
        recordFailure(err, 'stream-close');
        throw err;
      }
      if (flushFailed) throw flushError;
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    if (msg.op === 'abortStream') {
      const stream = activeStreams.get(msg.streamId);
      if (stream) {
        activeStreams.delete(msg.streamId);
        try {
          stream.accessHandle.close();
        } catch {
          // ignore close error on abort
        }
        let dir: FileSystemDirectoryHandle;
        try {
          dir = await getBlobsDir();
        } catch (err) {
          recordFailure(err, 'abort');
          throw err;
        }
        await dir.removeEntry(stream.hash).catch(() => {});
      }
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    // Default single-shot 'write'
    const { hash, buffer } = msg;
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await getBlobsDir();
    } catch (err) {
      recordFailure(err, 'directory');
      throw err;
    }
    let fileHandle: FileHandleWithSync;
    try {
      fileHandle = (await dir.getFileHandle(hash, { create: true })) as FileHandleWithSync;
    } catch (err) {
      recordFailure(err, 'get-file');
      throw err;
    }

    if (typeof fileHandle.createSyncAccessHandle !== 'function') {
      const err = createOpfsStructuredError(
        'unsupported',
        'FileSystemFileHandle.createSyncAccessHandle is not supported',
      );
      recordFailure(err, 'open-sync-handle');
      await dir.removeEntry(hash).catch(() => {});
      throw err;
    }

    let accessHandle: SyncAccessHandle;
    try {
      accessHandle = await fileHandle.createSyncAccessHandle();
    } catch (err) {
      recordFailure(err, 'open-sync-handle');
      throw err;
    }
    const openedAt = Date.now();
    const recentWrites: OpfsWriteAttempt[] = [];
    try {
      try {
        accessHandle.truncate(0);
      } catch (err) {
        recordFailure(err, 'truncate');
        throw err;
      }
      try {
        const written = accessHandle.write(new Uint8Array(buffer), { at: 0 });
        if (captureStack) {
          recentWrites.push({ attemptedBytes: buffer.byteLength, returnedBytes: written });
        }
      } catch (err) {
        if (captureStack) recentWrites.push({ attemptedBytes: buffer.byteLength });
        recordFailure(
          err,
          'write',
          captureStack
            ? {
                offset: 0,
                requestedBytes: buffer.byteLength,
                writeNumber: 1,
                handleAgeMs: Math.max(0, Date.now() - openedAt),
                recentWrites,
              }
            : undefined,
        );
        if (captureStack) probeSizeAtFailedWrite(accessHandle, failure?.opfsRestore);
        throw err;
      }
      try {
        accessHandle.flush();
      } catch (err) {
        recordFailure(err, 'flush');
        throw err;
      }
    } catch (err) {
      try {
        accessHandle.close();
      } catch (closeErr) {
        recordFailure(closeErr, 'close');
        throw closeErr;
      }
      await dir.removeEntry(hash).catch(() => {});
      throw err;
    }
    try {
      accessHandle.close();
    } catch (err) {
      recordFailure(err, 'close');
      throw err;
    }

    self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
  } catch (err) {
    if (!failure) {
      const site = fallbackSiteForRequest(msg);
      recordFailure(err, site);
    }
    const detail = failure as WorkerFailure;
    const code: OpfsWorkerErrorCode | undefined =
      detail.errorKind === 'quota-exceeded' ? 'quota-exceeded' : undefined;
    const opfsRestore = captureStack ? sanitizeOpfsRestoreDetails(detail.opfsRestore) : undefined;
    self.postMessage({
      id,
      ok: false,
      ...(code ? { code } : {}),
      site: detail.site,
      errorKind: detail.errorKind,
      ...(detail.stackFrames
        ? { stackFrames: detail.stackFrames, stackAtFailureSite: detail.stackAtFailureSite }
        : {}),
      ...(opfsRestore ? { opfsRestore } : {}),
    } satisfies OpfsWorkerResponse);
  }
};
