interface SyncAccessHandle {
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}

interface FileHandleWithSync extends FileSystemFileHandle {
  createSyncAccessHandle(): Promise<SyncAccessHandle>;
}

export interface OpfsWorkerWriteRequest {
  id: number;
  hash: string;
  buffer: ArrayBuffer;
}

export type OpfsWorkerResponse =
  { id: number; ok: true } | { id: number; ok: false; error: string };

let blobsDirPromise: Promise<FileSystemDirectoryHandle> | null = null;

async function getBlobsDir(): Promise<FileSystemDirectoryHandle> {
  if (!blobsDirPromise) {
    blobsDirPromise = (async () => {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle('blobs', { create: true });
    })();
  }
  return blobsDirPromise;
}

self.onmessage = async (event: MessageEvent<OpfsWorkerWriteRequest>) => {
  const { id, hash, buffer } = event.data;
  try {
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

    const response: OpfsWorkerResponse = { id, ok: true };
    self.postMessage(response);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const response: OpfsWorkerResponse = { id, ok: false, error: message };
    self.postMessage(response);
  }
};
