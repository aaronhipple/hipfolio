import { captureStackFrames } from '../diagnostics/stackFrames';
import {
  classifyOpfsErrorKind,
  createOpfsStructuredError,
  type OpfsErrorKind,
  type OpfsFailureSite,
} from './opfsFailure';

interface SyncAccessHandle {
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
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
    };

interface ActiveStream {
  hash: string;
  accessHandle: SyncAccessHandle;
  offset: number;
}

interface WorkerFailure {
  site: OpfsFailureSite;
  errorKind: OpfsErrorKind;
  stackFrames?: string[];
  stackAtFailureSite?: true;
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
  const captureStack = msg.captureStack === true;
  let failure: WorkerFailure | undefined;

  const recordFailure = (err: unknown, site: OpfsFailureSite): void => {
    // Capture the original failure before cleanup (close/remove) can replace it.
    if (failure) return;
    const errorKind = classifyOpfsErrorKind(err);
    let stackFrames: string[] | undefined;
    let stackAtFailureSite: true | undefined;
    if (captureStack) {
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
      activeStreams.set(msg.streamId, { hash: msg.hash, accessHandle, offset: 0 });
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
        try {
          const written = stream.accessHandle.write(view, { at: stream.offset });
          stream.offset += written;
        } catch (err) {
          recordFailure(err, 'stream-write');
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
    try {
      try {
        accessHandle.truncate(0);
      } catch (err) {
        recordFailure(err, 'truncate');
        throw err;
      }
      try {
        accessHandle.write(new Uint8Array(buffer), { at: 0 });
      } catch (err) {
        recordFailure(err, 'write');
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
    self.postMessage({
      id,
      ok: false,
      ...(code ? { code } : {}),
      site: detail.site,
      errorKind: detail.errorKind,
      ...(detail.stackFrames
        ? { stackFrames: detail.stackFrames, stackAtFailureSite: detail.stackAtFailureSite }
        : {}),
    } satisfies OpfsWorkerResponse);
  }
};
