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
  | { id: number; op?: 'write'; hash: string; buffer: ArrayBuffer }
  | { id: number; op: 'openStream'; streamId: number; hash: string }
  | { id: number; op: 'writeStream'; streamId: number; buffer: ArrayBuffer }
  | { id: number; op: 'closeStream'; streamId: number }
  | { id: number; op: 'abortStream'; streamId: number };

export type OpfsWorkerWriteRequest = Extract<OpfsWorkerRequest, { op?: 'write' }>;

export type OpfsWorkerErrorCode = 'quota-exceeded';

export type OpfsWorkerResponse =
  { id: number; ok: true } | { id: number; ok: false; code?: OpfsWorkerErrorCode };

function classifyWorkerError(err: unknown): OpfsWorkerErrorCode | undefined {
  if (
    typeof DOMException === 'function' &&
    err instanceof DOMException &&
    err.constructor === DOMException &&
    err.name === 'QuotaExceededError'
  ) {
    return 'quota-exceeded';
  }
  return undefined;
}

interface ActiveStream {
  hash: string;
  accessHandle: SyncAccessHandle;
  offset: number;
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

self.onmessage = async (event: MessageEvent<OpfsWorkerRequest>) => {
  const msg = event.data;
  const { id } = msg;
  try {
    if (msg.op === 'openStream') {
      const dir = await getBlobsDir();
      const fileHandle = (await dir.getFileHandle(msg.hash, {
        create: true,
      })) as FileHandleWithSync;
      if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        await dir.removeEntry(msg.hash).catch(() => {});
        throw new Error('FileSystemFileHandle.createSyncAccessHandle is not supported');
      }
      const accessHandle = await fileHandle.createSyncAccessHandle();
      try {
        accessHandle.truncate(0);
      } catch (err) {
        accessHandle.close();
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
        throw new Error(`OPFS stream ${msg.streamId} is not open`);
      }
      const view = new Uint8Array(msg.buffer);
      if (view.byteLength > 0) {
        const written = stream.accessHandle.write(view, { at: stream.offset });
        stream.offset += written;
      }
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    if (msg.op === 'closeStream') {
      const stream = activeStreams.get(msg.streamId);
      if (stream) {
        activeStreams.delete(msg.streamId);
        try {
          stream.accessHandle.flush();
        } finally {
          stream.accessHandle.close();
        }
      }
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
        const dir = await getBlobsDir();
        await dir.removeEntry(stream.hash).catch(() => {});
      }
      self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
      return;
    }

    // Default single-shot 'write'
    const { hash, buffer } = msg;
    const dir = await getBlobsDir();
    const fileHandle = (await dir.getFileHandle(hash, {
      create: true,
    })) as FileHandleWithSync;

    if (typeof fileHandle.createSyncAccessHandle !== 'function') {
      await dir.removeEntry(hash).catch(() => {});
      throw new Error('FileSystemFileHandle.createSyncAccessHandle is not supported');
    }

    const accessHandle = await fileHandle.createSyncAccessHandle();
    try {
      accessHandle.truncate(0);
      accessHandle.write(new Uint8Array(buffer), { at: 0 });
      accessHandle.flush();
    } catch (err) {
      accessHandle.close();
      await dir.removeEntry(hash).catch(() => {});
      throw err;
    }
    accessHandle.close();

    self.postMessage({ id, ok: true } satisfies OpfsWorkerResponse);
  } catch (err) {
    const code = classifyWorkerError(err);
    self.postMessage(
      (code ? { id, ok: false, code } : { id, ok: false }) satisfies OpfsWorkerResponse,
    );
  }
};
