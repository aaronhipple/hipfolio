import { captureStackFrames } from '../diagnostics/stackFrames';
import {
  classifyOpfsErrorKind,
  createOpfsStructuredError,
  OPFS_DIAGNOSTIC_LIMITS,
  OPFS_STREAM_BATCH_CAP_BYTES,
  type OpfsConnectionProbe,
  type OpfsErrorKind,
  type OpfsFailureSite,
  type OpfsRestoreFailureDetails,
  type OpfsWriteAttempt,
  sanitizeOpfsRestoreDetails,
} from './opfsFailure';
import { acquireOpfsBlobLock, type HeldOpfsBlobLock, withOpfsBlobLock } from './opfsLocks';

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
      /** Optional ownership proof; older callers can rely on the registered stream. */
      hash?: string;
      buffer: ArrayBuffer;
      captureStack?: boolean;
    }
  | {
      id: number;
      op: 'closeStream';
      streamId: number;
      /** Optional ownership proof; older callers can rely on the registered stream. */
      hash?: string;
      captureStack?: boolean;
    }
  | {
      id: number;
      op: 'abortStream';
      streamId: number;
      /** Optional ownership proof; older callers can rely on the registered stream. */
      hash?: string;
      captureStack?: boolean;
    };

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

interface WriteProgress {
  offset: number;
  /** Opening time of the current short-lived handle, not the whole stream. */
  openedAt: number;
  writeCount: number;
  recentWrites: OpfsWriteAttempt[];
}

/** Only durable stream metadata survives between worker messages. */
interface ActiveStream extends WriteProgress {
  hash: string;
  /** Held from open through close/abort, including failed-batch cleanup. */
  lock: HeldOpfsBlobLock;
  /** Set while terminal error cleanup retires the stream; never close as committed. */
  failed: boolean;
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

function rememberWrite(progress: WriteProgress, attempt: OpfsWriteAttempt): void {
  progress.recentWrites.push(attempt);
  if (progress.recentWrites.length > OPFS_DIAGNOSTIC_LIMITS.recentWrites) {
    progress.recentWrites.shift();
  }
}

function writeFailureDetails(
  progress: WriteProgress,
  offset: number,
  requestedBytes: number,
  writeNumber: number,
): OpfsRestoreFailureDetails['write'] {
  return {
    offset,
    requestedBytes,
    writeNumber,
    handleAgeMs: Math.max(0, Date.now() - progress.openedAt),
    recentWrites: progress.recentWrites.map((attempt) => ({ ...attempt })),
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
const activeHashes = new Map<string, number>();

function getBlobsDir(): Promise<FileSystemDirectoryHandle> {
  if (!blobsDirPromise) {
    blobsDirPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle('blobs', { create: true });
    })();
  }
  return blobsDirPromise;
}

const CONNECTION_PROBE_TIMEOUT_MS = 250;

/** A single deadline across all steps. Late native settlements cannot continue the probe. */
async function probeFreshConnection(hash: string): Promise<OpfsConnectionProbe> {
  let stage: OpfsConnectionProbe['stage'] = 'root';
  const deadline = performance.now() + CONNECTION_PROBE_TIMEOUT_MS;
  let expired = false;
  const isExpired = () => expired || performance.now() >= deadline;
  const timedOut = (): OpfsConnectionProbe => ({ stage, outcome: 'timeout' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<OpfsConnectionProbe>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(timedOut());
    }, CONNECTION_PROBE_TIMEOUT_MS);
  });
  const probe = async (): Promise<OpfsConnectionProbe> => {
    try {
      // Do not populate the cache, create entries, open sync handles or read bytes.
      const root = await navigator.storage.getDirectory();
      if (isExpired()) return timedOut();
      stage = 'blobs-directory';
      const dir = await root.getDirectoryHandle('blobs');
      if (isExpired()) return timedOut();
      stage = 'file-lookup';
      const file = await dir.getFileHandle(hash);
      if (isExpired()) return timedOut();
      stage = 'file-size';
      if (typeof file.getFile !== 'function') return { stage, outcome: 'unavailable' };
      const { size } = await file.getFile();
      if (isExpired()) return timedOut();
      return Number.isSafeInteger(size) && size >= 0
        ? { stage, outcome: 'ok', size }
        : { stage, outcome: 'failed' };
    } catch (err) {
      if (isExpired()) return timedOut();
      return {
        stage,
        outcome: classifyOpfsErrorKind(err) === 'not-found' ? 'not-found' : 'failed',
      };
    }
  };
  try {
    return await Promise.race([timeout, probe()]);
  } finally {
    clearTimeout(timer);
  }
}

type RecordWorkerFailure = (error: unknown, site: OpfsFailureSite) => void;

/**
 * Acquires a handle only after all directory/file awaits are complete. Callers
 * keep it in a local variable and perform only synchronous operations until
 * close; no handle is stored in activeStreams or carried into another message.
 */
async function acquireSyncHandle(
  hash: string,
  create: boolean,
  recordFailure: RecordWorkerFailure,
  onConnectionLost: (hash: string, dir: FileSystemDirectoryHandle) => Promise<void>,
  onOpening?: () => void,
): Promise<{ dir: FileSystemDirectoryHandle; handle: SyncAccessHandle }> {
  let dir: FileSystemDirectoryHandle;
  let directoryPromise: Promise<FileSystemDirectoryHandle>;
  try {
    directoryPromise = getBlobsDir();
    dir = await directoryPromise;
  } catch (err) {
    recordFailure(err, 'directory');
    throw err;
  }
  let fileHandle: FileHandleWithSync;
  try {
    fileHandle = (await dir.getFileHandle(hash, { create })) as FileHandleWithSync;
  } catch (err) {
    recordFailure(err, 'get-file');
    if (readOriginalMessage(err) === 'Connection is lost') {
      if (blobsDirPromise === directoryPromise) blobsDirPromise = null;
      await onConnectionLost(hash, dir);
    }
    throw err;
  }
  if (typeof fileHandle.createSyncAccessHandle !== 'function') {
    const err = createOpfsStructuredError(
      'unsupported',
      'FileSystemFileHandle.createSyncAccessHandle is not supported',
    );
    recordFailure(err, 'open-sync-handle');
    throw err;
  }
  onOpening?.();
  try {
    const handle = await fileHandle.createSyncAccessHandle();
    return { dir, handle };
  } catch (err) {
    recordFailure(err, 'open-sync-handle');
    throw err;
  }
}

function closeAfterFailure(
  handle: SyncAccessHandle | null,
  closeAttempted: boolean,
  site: OpfsFailureSite,
  recordFailure: RecordWorkerFailure,
): void {
  if (!handle || closeAttempted) return;
  try {
    handle.close();
  } catch (closeError) {
    // The original operation failure and its diagnostics take precedence.
    recordFailure(closeError, site);
  }
}

function deleteActiveStream(streamId: number, stream: ActiveStream): void {
  activeStreams.delete(streamId);
  if (activeHashes.get(stream.hash) === streamId) activeHashes.delete(stream.hash);
}

function fallbackSiteForRequest(msg: OpfsWorkerRequest): OpfsFailureSite {
  if (msg.op === 'openStream') return 'open-sync-handle';
  if (msg.op === 'writeStream') return 'stream-write';
  if (msg.op === 'closeStream') return 'stream-close';
  if (msg.op === 'abortStream') return 'abort';
  return 'write';
}

async function dispatchWorkerMessageUnlocked(
  msg: OpfsWorkerRequest,
  initialFailure?: { error: unknown },
): Promise<void> {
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

  let failedLookupDir: FileSystemDirectoryHandle | undefined;
  const onConnectionLost = async (hash: string, dir: FileSystemDirectoryHandle): Promise<void> => {
    failedLookupDir = dir;
    const details = failure?.opfsRestore;
    if (!details) return;
    try {
      details.connectionProbe = await probeFreshConnection(hash);
    } catch {
      // Even an unexpected diagnostic failure must preserve the lookup error.
    }
  };
  const removeFailedTarget = async (hash: string): Promise<void> => {
    // Keep existing best-effort cleanup on the directory this job already used.
    // Invalidation affects later jobs. Cleanup cannot wait on the fresh probe's
    // native request or remove via a different directory as a side effect of opt-in.
    const probe = failure?.opfsRestore?.connectionProbe;
    try {
      const dir = failedLookupDir ?? (await getBlobsDir());
      await dir.removeEntry(hash);
      if (probe) probe.cleanup = 'removed';
    } catch (err) {
      if (probe)
        probe.cleanup = classifyOpfsErrorKind(err) === 'not-found' ? 'not-found' : 'failed';
    }
  };

  const getOwnedStream = (site: OpfsFailureSite): ActiveStream => {
    if (!('streamId' in msg)) {
      const err = createOpfsStructuredError('missing-stream', 'OPFS stream id is missing');
      recordFailure(err, site);
      throw err;
    }
    const stream = activeStreams.get(msg.streamId);
    if (!stream || (msg.hash !== undefined && stream.hash !== msg.hash)) {
      const err = createOpfsStructuredError(
        'missing-stream',
        `OPFS stream ${msg.streamId} is not open for this hash`,
      );
      recordFailure(err, site);
      throw err;
    }
    if (stream.failed) {
      const err = createOpfsStructuredError(
        'invalid-state',
        'OPFS stream has a failed batch and must be aborted',
      );
      recordFailure(err, site);
      throw err;
    }
    return stream;
  };

  try {
    if (initialFailure) throw initialFailure.error;
    if (msg.op === 'openStream') {
      // A second writer for the same content hash must explicitly abort the
      // old stream first. This prevents a late old close/abort from deleting a
      // newer generation's bytes.
      if (activeStreams.has(msg.streamId) || activeHashes.has(msg.hash)) {
        const err = createOpfsStructuredError(
          'invalid-state',
          'OPFS stream hash is already owned by another writer',
        );
        recordFailure(err, 'open-sync-handle');
        throw err;
      }

      let handle: SyncAccessHandle | null = null;
      let closeAttempted = false;
      let streamLock: HeldOpfsBlobLock | null = null;
      let lockAcquired = false;
      try {
        const ownedLock = await acquireOpfsBlobLock(msg.hash, true);
        streamLock = ownedLock;
        lockAcquired = true;
        handle = (await acquireSyncHandle(msg.hash, true, recordFailure, onConnectionLost)).handle;
        try {
          // Truncation happens exactly once, during stream initialization.
          handle.truncate(0);
        } catch (err) {
          recordFailure(err, 'truncate');
          throw err;
        }
        try {
          handle.flush();
        } catch (err) {
          recordFailure(err, 'stream-flush');
          throw err;
        }
        closeAttempted = true;
        try {
          handle.close();
        } catch (err) {
          recordFailure(err, 'stream-close');
          throw err;
        }
        const stream: ActiveStream = {
          hash: msg.hash,
          offset: 0,
          openedAt: Date.now(),
          writeCount: 0,
          recentWrites: [],
          lock: ownedLock,
          failed: false,
        };
        activeStreams.set(msg.streamId, stream);
        activeHashes.set(msg.hash, msg.streamId);
        self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
        return;
      } catch (err) {
        closeAfterFailure(handle, closeAttempted, 'stream-close', recordFailure);
        handle = null;
        // A lock acquisition failure must not remove a pre-existing valid blob.
        if (lockAcquired) await removeFailedTarget(msg.hash);
        await streamLock?.release();
        throw err;
      }
    }

    if (msg.op === 'writeStream') {
      const stream = getOwnedStream('stream-write');
      const view = new Uint8Array(msg.buffer);
      if (view.byteLength === 0) {
        self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
        return;
      }
      if (!captureStack && stream.recentWrites.length > 0) stream.recentWrites.length = 0;

      // The main thread normally sends cap-sized requests. Splitting here as
      // well makes the worker safe for older/direct callers and proves that no
      // single handle ever covers an oversize input buffer.
      for (
        let batchStart = 0;
        batchStart < view.byteLength;
        batchStart += OPFS_STREAM_BATCH_CAP_BYTES
      ) {
        const batch = view.subarray(
          batchStart,
          Math.min(batchStart + OPFS_STREAM_BATCH_CAP_BYTES, view.byteLength),
        );
        let handle: SyncAccessHandle | null = null;
        let closeAttempted = false;
        try {
          handle = (
            await acquireSyncHandle(stream.hash, false, recordFailure, onConnectionLost, () => {
              stream.openedAt = Date.now();
            })
          ).handle;
          let batchOffset = 0;
          let nextOffset = stream.offset;
          while (batchOffset < batch.byteLength) {
            const remaining = batch.subarray(batchOffset);
            const requestedBytes = remaining.byteLength;
            const offset = nextOffset;
            stream.writeCount++;
            const writeNumber = stream.writeCount;
            let written: number;
            try {
              written = handle.write(remaining, { at: offset });
            } catch (err) {
              if (captureStack) rememberWrite(stream, { attemptedBytes: requestedBytes });
              recordFailure(
                err,
                'stream-write',
                captureStack
                  ? writeFailureDetails(stream, offset, requestedBytes, writeNumber)
                  : undefined,
              );
              if (captureStack) probeSizeAtFailedWrite(handle, failure?.opfsRestore);
              throw err;
            }
            if (!Number.isSafeInteger(written) || written < 0 || written > requestedBytes) {
              if (captureStack) rememberWrite(stream, { attemptedBytes: requestedBytes });
              const invalid = new Error('OPFS write returned an invalid byte count');
              recordFailure(
                invalid,
                'stream-write',
                captureStack
                  ? writeFailureDetails(stream, offset, requestedBytes, writeNumber)
                  : undefined,
              );
              if (captureStack) probeSizeAtFailedWrite(handle, failure?.opfsRestore);
              throw invalid;
            }
            if (captureStack) {
              rememberWrite(stream, { attemptedBytes: requestedBytes, returnedBytes: written });
            }
            if (written === 0) {
              const stalled = new Error('OPFS write made no progress');
              recordFailure(
                stalled,
                'stream-write',
                captureStack
                  ? writeFailureDetails(stream, offset, requestedBytes, writeNumber)
                  : undefined,
              );
              if (captureStack) probeSizeAtFailedWrite(handle, failure?.opfsRestore);
              throw stalled;
            }
            batchOffset += written;
            nextOffset += written;
          }
          try {
            handle.flush();
          } catch (err) {
            recordFailure(err, 'stream-flush');
            throw err;
          }
          closeAttempted = true;
          try {
            handle.close();
          } catch (err) {
            recordFailure(err, 'stream-close');
            throw err;
          }
          // Publish the offset only after the complete batch flushed and closed.
          stream.offset = nextOffset;
        } catch (err) {
          stream.failed = true;
          closeAfterFailure(handle, closeAttempted, 'stream-close', recordFailure);
          throw err;
        }
      }
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    if (msg.op === 'closeStream') {
      const stream = getOwnedStream('stream-close');
      let handle: SyncAccessHandle | null = null;
      let closeAttempted = false;
      try {
        handle = (await acquireSyncHandle(stream.hash, false, recordFailure, onConnectionLost))
          .handle;
        try {
          handle.flush();
        } catch (err) {
          recordFailure(err, 'stream-flush');
          throw err;
        }
        closeAttempted = true;
        try {
          handle.close();
        } catch (err) {
          recordFailure(err, 'stream-close');
          throw err;
        }
        // Keep the metadata on every failure so the caller's abort can still
        // remove the partial target. No native handle is retained for abort.
        deleteActiveStream(msg.streamId, stream);
        await stream.lock.release();
        self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
        return;
      } catch (err) {
        stream.failed = true;
        closeAfterFailure(handle, closeAttempted, 'stream-close', recordFailure);
        throw err;
      }
    }

    if (msg.op === 'abortStream') {
      const stream = activeStreams.get(msg.streamId);
      if (stream && msg.hash !== undefined && stream.hash !== msg.hash) {
        const err = createOpfsStructuredError(
          'missing-stream',
          `OPFS stream ${msg.streamId} does not own this hash`,
        );
        recordFailure(err, 'abort');
        throw err;
      }
      if (stream) {
        // Delete ownership before awaiting removal so a denied cleanup cannot
        // block a later clean retry. A stale abort for an unknown id is a no-op
        // and can never remove a newer stream's hash. The lock remains held
        // throughout removal, then is released exactly once by this owner.
        deleteActiveStream(msg.streamId, stream);
        try {
          let dir: FileSystemDirectoryHandle;
          try {
            dir = await getBlobsDir();
          } catch (err) {
            recordFailure(err, 'abort');
            throw err;
          }
          await dir.removeEntry(stream.hash).catch(() => {});
        } finally {
          await stream.lock.release();
        }
      }
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    // Default single-shot 'write'. This remains the bounded small-PDF path;
    // large restore entries use openStream/writeStream above.
    const { hash, buffer } = msg;
    let handle: SyncAccessHandle | null = null;
    let closeAttempted = false;
    let mayCleanup = false;
    const progress: WriteProgress = {
      offset: 0,
      openedAt: Date.now(),
      writeCount: 0,
      recentWrites: [],
    };
    try {
      if (activeHashes.has(hash)) {
        const err = createOpfsStructuredError(
          'invalid-state',
          'OPFS one-shot write conflicts with an active stream for this hash',
        );
        recordFailure(err, 'write');
        throw err;
      }
      mayCleanup = true;
      const view = new Uint8Array(buffer);
      handle = (
        await acquireSyncHandle(hash, true, recordFailure, onConnectionLost, () => {
          progress.openedAt = Date.now();
        })
      ).handle;
      const failWrite = (err: unknown, requestedBytes: number): never => {
        if (captureStack) rememberWrite(progress, { attemptedBytes: requestedBytes });
        recordFailure(
          err,
          'write',
          captureStack
            ? writeFailureDetails(progress, progress.offset, requestedBytes, progress.writeCount)
            : undefined,
        );
        if (captureStack && handle) probeSizeAtFailedWrite(handle, failure?.opfsRestore);
        throw err;
      };
      try {
        handle.truncate(0);
      } catch (err) {
        recordFailure(err, 'truncate');
        throw err;
      }
      while (progress.offset < view.byteLength) {
        const remaining = view.subarray(progress.offset);
        const requestedBytes = remaining.byteLength;
        const offset = progress.offset;
        progress.writeCount++;
        const writeNumber = progress.writeCount;
        let written: number;
        try {
          written = handle.write(remaining, { at: offset });
        } catch (err) {
          return failWrite(err, requestedBytes);
        }
        if (!Number.isSafeInteger(written) || written < 0 || written > requestedBytes) {
          const invalid = new Error('OPFS write returned an invalid byte count');
          return failWrite(invalid, requestedBytes);
        }
        if (captureStack) {
          rememberWrite(progress, { attemptedBytes: requestedBytes, returnedBytes: written });
        }
        if (written === 0) {
          const stalled = new Error('OPFS write made no progress');
          recordFailure(
            stalled,
            'write',
            captureStack
              ? writeFailureDetails(progress, offset, requestedBytes, writeNumber)
              : undefined,
          );
          if (captureStack) probeSizeAtFailedWrite(handle, failure?.opfsRestore);
          throw stalled;
        }
        progress.offset += written;
      }
      try {
        handle.flush();
      } catch (err) {
        recordFailure(err, 'flush');
        throw err;
      }
      closeAttempted = true;
      try {
        handle.close();
      } catch (err) {
        recordFailure(err, 'close');
        throw err;
      }
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    } catch (err) {
      // Attempt close/removal even if close fails, but never replace the
      // original operation failure or its diagnostics with cleanup errors.
      closeAfterFailure(handle, closeAttempted, 'close', recordFailure);
      handle = null;
      if (mayCleanup) await removeFailedTarget(hash);
      throw err;
    }
  } catch (err) {
    // A failed chunked stream is terminal. Retire it while its origin lock is
    // still owned, so a later abort is a no-op and cannot delete a newer
    // generation. Cleanup remains best-effort; denied removal can leave the
    // same partial namesake that retry hash proof already handles.
    if (msg.op === 'writeStream' || msg.op === 'closeStream') {
      const stream = activeStreams.get(msg.streamId);
      if (stream && (msg.hash === undefined || stream.hash === msg.hash)) {
        stream.failed = true;
        deleteActiveStream(msg.streamId, stream);
        await removeFailedTarget(stream.hash);
        await stream.lock.release();
      }
    }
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
}

/**
 * One-shot operations hold the origin lock for their complete truncate/write/
 * cleanup lifetime. Stream messages are different: openStream acquires a held
 * lock and write/close/abort use that existing ownership rather than reacquiring
 * it (which would deadlock an internal abort after a failed close).
 */
async function dispatchWorkerMessage(msg: OpfsWorkerRequest): Promise<void> {
  if (
    msg.op === 'openStream' ||
    msg.op === 'writeStream' ||
    msg.op === 'closeStream' ||
    msg.op === 'abortStream'
  ) {
    return dispatchWorkerMessageUnlocked(msg);
  }
  // This worker already owns the stream lock. Let the normal ownership check
  // reject the conflict instead of waiting forever on our own held lock.
  if (activeHashes.has(msg.hash)) return dispatchWorkerMessageUnlocked(msg);
  try {
    await withOpfsBlobLock(msg.hash, () => dispatchWorkerMessageUnlocked(msg), true);
  } catch (error) {
    // Lock acquisition failures still need a correlated worker response. The
    // unlocked dispatcher's initialFailure path formats them without touching
    // the target file or running cleanup for an unowned hash.
    await dispatchWorkerMessageUnlocked(msg, { error });
  }
}

// Serialize only operations targeting the same hash. Different PDFs can make
// progress concurrently, while start/write/close/abort and one-shot retries
// cannot interleave their offsets or cleanup for one content-addressed file.
const hashTails = new Map<string, Promise<void>>();
// Bridges the await between an old-style openStream dispatch and registration
// of its metadata. New callers also send hash on every subsequent request.
const pendingStreamHashes = new Map<number, string>();

function requestHash(msg: OpfsWorkerRequest): string | undefined {
  if ('hash' in msg && typeof msg.hash === 'string') return msg.hash;
  if ('streamId' in msg) {
    return activeStreams.get(msg.streamId)?.hash ?? pendingStreamHashes.get(msg.streamId);
  }
  return undefined;
}

self.onmessage = (event: MessageEvent<OpfsWorkerRequest>): Promise<void> => {
  const msg = event.data;
  if (msg.op === 'openStream') pendingStreamHashes.set(msg.streamId, msg.hash);
  const hash = requestHash(msg);
  if (!hash) return dispatchWorkerMessage(msg);
  const previous = hashTails.get(hash) ?? Promise.resolve();
  const run = previous.then(() => dispatchWorkerMessage(msg));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  hashTails.set(hash, tail);
  void tail.then(() => {
    if (hashTails.get(hash) === tail) hashTails.delete(hash);
  });
  if (msg.op === 'openStream') {
    const clearPending = () => {
      if (pendingStreamHashes.get(msg.streamId) === msg.hash) {
        pendingStreamHashes.delete(msg.streamId);
      }
    };
    void run.then(clearPending, clearPending);
  }
  return run;
};
