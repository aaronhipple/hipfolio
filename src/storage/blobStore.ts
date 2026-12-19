import { tagTransferError } from '../diagnostics/transferTrace';
import { beginWriteActivity } from '../state/writeActivity';
import { db as defaultDb, type HipFolioDb } from './db';
import type { OpfsWorkerErrorCode, OpfsWorkerRequest, OpfsWorkerResponse } from './opfsWorker';

export type BlobStoreBackend = 'opfs' | 'opfs-worker' | 'idb';

export interface BlobStoreOperationOptions {
  /** Reports the actual backend selected for this operation without adding probes. */
  onBackend?: (backend: BlobStoreBackend) => void;
}

export interface BlobStorePutOptions extends BlobStoreOperationOptions {
  transfer?: boolean;
}

export interface BlobStreamWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface BlobStore {
  put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void>;
  putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void>;
  openWriteStream?(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter | null>;
  get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null>;
  getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null>;
  has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean>;
  delete(hash: string, options?: BlobStoreOperationOptions): Promise<void>;
  listHashes(options?: BlobStoreOperationOptions): Promise<string[]>;
  clear(options?: BlobStoreOperationOptions): Promise<void>;
}

function reportBackend(
  options: BlobStoreOperationOptions | undefined,
  backend: BlobStoreBackend,
): void {
  try {
    options?.onBackend?.(backend);
  } catch {
    // Backend observers are diagnostic-only and must never disrupt storage operations.
  }
}

const OPFS_WORKER_ERROR_CODES: ReadonlySet<string> = new Set<OpfsWorkerErrorCode>([
  'quota-exceeded',
]);

function parseOpfsWorkerErrorCode(value: unknown): OpfsWorkerErrorCode | undefined {
  return typeof value === 'string' && OPFS_WORKER_ERROR_CODES.has(value)
    ? (value as OpfsWorkerErrorCode)
    : undefined;
}

function createOpfsWorkerError(rawCode: unknown): Error {
  if (parseOpfsWorkerErrorCode(rawCode) === 'quota-exceeded') {
    const error = new Error('OPFS worker quota exceeded') as Error & { code?: string };
    error.name = 'QuotaExceededError';
    error.code = 'quota-exceeded';
    return tagTransferError(error, 'quota-exceeded');
  }
  return new Error('OPFS worker operation failed');
}

let opfsSupportedPromise: Promise<boolean> | null = null;

const OPFS_LIST_SIZE_CHECK_CONCURRENCY = 8;

interface OpfsDirectoryIterators {
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  keys?: () => AsyncIterable<string>;
}

async function listNonEmptyOpfsFiles(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const iterableDir = dir as unknown as OpfsDirectoryIterators;
  const entries: Array<{ name: string; handle: FileSystemHandle | null }> = [];

  // Prefer entries() so each handle comes from the directory walk instead of
  // issuing an extra getFileHandle() round trip per blob (notably on WebKit).
  if (typeof iterableDir.entries === 'function') {
    for await (const [name, handle] of iterableDir.entries()) {
      entries.push({ name, handle });
    }
  } else if (typeof iterableDir.keys === 'function') {
    for await (const name of iterableDir.keys()) {
      entries.push({ name, handle: null });
    }
  } else {
    return [];
  }

  const keep = new Array<boolean>(entries.length).fill(false);
  let nextIndex = 0;
  const workerCount = Math.min(OPFS_LIST_SIZE_CHECK_CONCURRENCY, entries.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < entries.length) {
      const index = nextIndex++;
      const entry = entries[index];
      try {
        const handle = entry.handle ?? (await dir.getFileHandle(entry.name));
        if (handle.kind === 'directory') {
          continue;
        }
        // getFile() exposes metadata including size; never read the file body here.
        const file = await (handle as FileSystemFileHandle).getFile();
        if (file.size > 0) {
          keep[index] = true;
        }
      } catch {
        // Missing/unreadable entries are not reusable. Leave unknown entries untouched.
      }
    }
  });
  await Promise.all(workers);
  return entries.filter((_, index) => keep[index]).map((entry) => entry.name);
}

export async function isOpfsSupported(): Promise<boolean> {
  if (opfsSupportedPromise !== null) {
    return opfsSupportedPromise;
  }
  opfsSupportedPromise = (async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
        return false;
      }
      const root = await navigator.storage.getDirectory();
      const testFile = await root.getFileHandle('__opfs_probe__', { create: true });
      if (typeof testFile.createWritable === 'function') {
        try {
          const writable = await testFile.createWritable();
          await writable.close();
          await root.removeEntry('__opfs_probe__').catch(() => {});
          return true;
        } catch {
          // Safari / iPadOS WebKit may expose createWritable() on FileSystemFileHandle
          // but throw when invoked; fall through to Dedicated Worker createSyncAccessHandle().
        }
      }
      await root.removeEntry('__opfs_probe__').catch(() => {});
      return typeof Worker === 'function';
    } catch {
      return false;
    }
  })();
  return opfsSupportedPromise;
}

export class OpfsBlobStore implements BlobStore {
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;
  private useWorkerWriter = false;
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private nextStreamId = 1;
  private pendingRequests = new Map<
    number,
    { resolve: () => void; reject: (err: Error) => void }
  >();

  private async getBlobsDir(): Promise<FileSystemDirectoryHandle> {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
      throw new Error('OPFS is not supported in this environment');
    }
    if (!this.dirPromise) {
      this.dirPromise = (async () => {
        const root = await navigator.storage.getDirectory();
        return await root.getDirectoryHandle('blobs', { create: true });
      })();
    }
    return this.dirPromise;
  }

  private getWorker(): Worker {
    if (typeof Worker !== 'function') {
      throw new Error('FileSystemFileHandle.createWritable and Web Workers are not supported');
    }
    if (!this.worker) {
      const worker = new Worker(new URL('./opfsWorker.ts', import.meta.url), {
        type: 'module',
      });
      const failWorker = (error: Error) => {
        for (const pending of this.pendingRequests.values()) pending.reject(error);
        this.pendingRequests.clear();
        worker.terminate();
        if (this.worker === worker) this.worker = null;
      };
      const protocolError = () =>
        tagTransferError(new Error('Malformed OPFS worker reply'), 'worker-message-failed');
      worker.onmessage = (event: MessageEvent<OpfsWorkerResponse>) => {
        const data = event.data as OpfsWorkerResponse | null | undefined;
        if (
          !data ||
          typeof data !== 'object' ||
          !Number.isSafeInteger(data.id) ||
          typeof data.ok !== 'boolean'
        ) {
          failWorker(protocolError());
          return;
        }
        const pending = this.pendingRequests.get(data.id);
        if (!pending) return;
        this.pendingRequests.delete(data.id);
        if (data.ok) {
          pending.resolve();
        } else {
          const rawCode: unknown = data.code;
          pending.reject(
            rawCode !== undefined && !parseOpfsWorkerErrorCode(rawCode)
              ? protocolError()
              : createOpfsWorkerError(rawCode),
          );
        }
      };
      worker.onerror = () =>
        failWorker(tagTransferError(new Error('OPFS worker error'), 'worker-failed'));
      worker.onmessageerror = () => failWorker(protocolError());
      this.worker = worker;
    }
    return this.worker;
  }

  private postWorkerRequest(request: OpfsWorkerRequest, transfer?: Transferable[]): Promise<void> {
    const worker = this.getWorker();
    return new Promise<void>((resolve, reject) => {
      this.pendingRequests.set(request.id, { resolve, reject });
      try {
        if (transfer && transfer.length > 0) {
          worker.postMessage(request, transfer);
        } else {
          worker.postMessage(request);
        }
      } catch (err) {
        this.pendingRequests.delete(request.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private writeViaWorker(hash: string, buffer: ArrayBuffer): Promise<void> {
    const id = this.nextRequestId++;
    return this.postWorkerRequest({ id, op: 'write', hash, buffer }, [buffer]);
  }

  private async openWorkerStream(hash: string): Promise<BlobStreamWriter> {
    const streamId = this.nextStreamId++;
    await this.postWorkerRequest({
      id: this.nextRequestId++,
      op: 'openStream',
      streamId,
      hash,
    });
    let closed = false;
    return {
      write: async (chunk: Uint8Array) => {
        if (closed || chunk.byteLength === 0) return;
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        await this.postWorkerRequest(
          {
            id: this.nextRequestId++,
            op: 'writeStream',
            streamId,
            buffer: copy.buffer,
          },
          [copy.buffer],
        );
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await this.postWorkerRequest({
          id: this.nextRequestId++,
          op: 'closeStream',
          streamId,
        });
      },
      abort: async () => {
        if (closed) return;
        closed = true;
        await this.postWorkerRequest({
          id: this.nextRequestId++,
          op: 'abortStream',
          streamId,
        }).catch(() => {});
      },
    };
  }

  // The restore operation owns the write-activity scope for streaming writes.
  async openWriteStream(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter> {
    if (this.useWorkerWriter) {
      reportBackend(options, 'opfs-worker');
      return this.openWorkerStream(hash);
    }
    const dir = await this.getBlobsDir();
    const fileHandle = await dir.getFileHandle(hash, { create: true });
    if (typeof fileHandle.createWritable !== 'function') {
      this.useWorkerWriter = true;
      reportBackend(options, 'opfs-worker');
      return this.openWorkerStream(hash);
    }
    let writable: FileSystemWritableFileStream;
    try {
      writable = await fileHandle.createWritable();
    } catch (err) {
      if (typeof Worker === 'function') {
        this.useWorkerWriter = true;
        reportBackend(options, 'opfs-worker');
        return this.openWorkerStream(hash);
      }
      await dir.removeEntry(hash).catch(() => {});
      throw err;
    }
    reportBackend(options, 'opfs');
    let closed = false;
    return {
      write: async (chunk: Uint8Array) => {
        if (closed || chunk.byteLength === 0) return;
        await writable.write(chunk as Uint8Array<ArrayBuffer>);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await writable.close();
      },
      abort: async () => {
        if (closed) return;
        closed = true;
        await writable.abort().catch(() => {});
        await dir.removeEntry(hash).catch(() => {});
      },
    };
  }

  async put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    const release = beginWriteActivity();
    try {
      const toTransferableBuffer = (): ArrayBuffer => {
        if (
          options?.transfer &&
          bytes.buffer instanceof ArrayBuffer &&
          bytes.byteOffset === 0 &&
          bytes.byteLength === bytes.buffer.byteLength
        ) {
          return bytes.buffer;
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      };

      if (this.useWorkerWriter) {
        reportBackend(options, 'opfs-worker');
        await this.writeViaWorker(hash, toTransferableBuffer());
        return;
      }
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash, { create: true });
      if (typeof fileHandle.createWritable !== 'function') {
        this.useWorkerWriter = true;
        reportBackend(options, 'opfs-worker');
        try {
          await this.writeViaWorker(hash, toTransferableBuffer());
          return;
        } catch (err) {
          await dir.removeEntry(hash).catch(() => {});
          throw err;
        }
      }
      let writable: FileSystemWritableFileStream;
      try {
        writable = await fileHandle.createWritable();
      } catch (err) {
        if (typeof Worker === 'function') {
          this.useWorkerWriter = true;
          reportBackend(options, 'opfs-worker');
          try {
            await this.writeViaWorker(hash, toTransferableBuffer());
            return;
          } catch (workerErr) {
            await dir.removeEntry(hash).catch(() => {});
            throw workerErr;
          }
        }
        await dir.removeEntry(hash).catch(() => {});
        throw err;
      }
      reportBackend(options, 'opfs');
      try {
        await writable.write(bytes as Uint8Array<ArrayBuffer>);
        await writable.close();
      } catch (err) {
        await writable.abort().catch(() => {});
        await dir.removeEntry(hash).catch(() => {});
        throw err;
      }
    } finally {
      release();
    }
  }

  async putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void> {
    const release = beginWriteActivity();
    try {
      if (this.useWorkerWriter) {
        reportBackend(options, 'opfs-worker');
        const buffer = await blob.arrayBuffer();
        await this.writeViaWorker(hash, buffer);
        return;
      }
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash, { create: true });
      if (typeof fileHandle.createWritable !== 'function') {
        this.useWorkerWriter = true;
        reportBackend(options, 'opfs-worker');
        try {
          const buffer = await blob.arrayBuffer();
          await this.writeViaWorker(hash, buffer);
          return;
        } catch (err) {
          await dir.removeEntry(hash).catch(() => {});
          throw err;
        }
      }
      let writable: FileSystemWritableFileStream;
      try {
        writable = await fileHandle.createWritable();
      } catch (err) {
        if (typeof Worker === 'function') {
          this.useWorkerWriter = true;
          reportBackend(options, 'opfs-worker');
          try {
            const buffer = await blob.arrayBuffer();
            await this.writeViaWorker(hash, buffer);
            return;
          } catch (workerErr) {
            await dir.removeEntry(hash).catch(() => {});
            throw workerErr;
          }
        }
        await dir.removeEntry(hash).catch(() => {});
        throw err;
      }
      reportBackend(options, 'opfs');
      try {
        await blob.stream().pipeTo(writable);
      } catch (err) {
        await writable.abort().catch(() => {});
        await dir.removeEntry(hash).catch(() => {});
        throw err;
      }
    } finally {
      release();
    }
  }

  async get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null> {
    reportBackend(options, 'opfs');
    try {
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash);
      const file = await fileHandle.getFile();
      if (file.size === 0) {
        return null;
      }
      const buffer = await file.arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null> {
    reportBackend(options, 'opfs');
    try {
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash);
      const file = await fileHandle.getFile();
      if (file.size === 0) {
        return null;
      }
      return file;
    } catch {
      return null;
    }
  }

  async has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean> {
    reportBackend(options, 'opfs');
    try {
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash);
      const file = await fileHandle.getFile();
      return file.size > 0;
    } catch {
      return false;
    }
  }

  async delete(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    const release = beginWriteActivity();
    try {
      reportBackend(options, 'opfs');
      try {
        const dir = await this.getBlobsDir();
        await dir.removeEntry(hash);
      } catch {
        // Idempotent: ignore if not found
      }
    } finally {
      release();
    }
  }

  async listHashes(options?: BlobStoreOperationOptions): Promise<string[]> {
    reportBackend(options, 'opfs');
    const dir = await this.getBlobsDir();
    return await listNonEmptyOpfsFiles(dir);
  }

  async clear(options?: BlobStoreOperationOptions): Promise<void> {
    const release = beginWriteActivity();
    try {
      reportBackend(options, 'opfs');
      const dir = await this.getBlobsDir();
      const dirWithEntries = dir as unknown as {
        entries(): AsyncIterable<[string, FileSystemHandle]>;
      };
      const names: string[] = [];
      for await (const [name] of dirWithEntries.entries()) {
        names.push(name);
      }
      for (const name of names) {
        await dir.removeEntry(name).catch(() => {});
      }
    } finally {
      release();
    }
  }
}

export class IdbBlobStore implements BlobStore {
  private db: HipFolioDb;

  constructor(dbInstance?: HipFolioDb) {
    this.db = dbInstance ?? defaultDb;
  }

  async put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    reportBackend(options, 'idb');
    await this.db.blobs.put({ hash, bytes });
  }

  async putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void> {
    reportBackend(options, 'idb');
    const buffer = await blob.arrayBuffer();
    await this.put(hash, new Uint8Array(buffer));
  }

  async get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null> {
    reportBackend(options, 'idb');
    const record = await this.db.blobs.get(hash);
    if (!record) {
      return null;
    }
    if (record.bytes instanceof Uint8Array) {
      return record.bytes;
    }
    return new Uint8Array(record.bytes);
  }

  async getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null> {
    const bytes = await this.get(hash, options);
    if (!bytes) {
      return null;
    }
    return new Blob([bytes as BlobPart]);
  }

  async has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean> {
    reportBackend(options, 'idb');
    return (await this.db.blobs.where('hash').equals(hash).count()) > 0;
  }

  async delete(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    reportBackend(options, 'idb');
    await this.db.blobs.delete(hash);
  }

  async listHashes(options?: BlobStoreOperationOptions): Promise<string[]> {
    reportBackend(options, 'idb');
    const keys = await this.db.blobs.toCollection().primaryKeys();
    return keys as string[];
  }

  async clear(options?: BlobStoreOperationOptions): Promise<void> {
    reportBackend(options, 'idb');
    await this.db.blobs.clear();
  }
}

export interface AutoBlobStorePreparation {
  opfsAvailable: boolean;
  opfsHas: boolean;
}

export class AutoBlobStore implements BlobStore {
  private opfsStore: OpfsBlobStore | null = null;
  private idbStore: IdbBlobStore;
  private isOpfsPromise: Promise<boolean> | null = null;

  constructor(dbInstance?: HipFolioDb) {
    this.idbStore = new IdbBlobStore(dbInstance);
  }

  private async isOpfs(): Promise<boolean> {
    if (!this.isOpfsPromise) {
      this.isOpfsPromise = isOpfsSupported();
    }
    return this.isOpfsPromise;
  }

  private getOpfs(): OpfsBlobStore {
    if (!this.opfsStore) {
      this.opfsStore = new OpfsBlobStore();
    }
    return this.opfsStore;
  }

  /**
   * Performs only external OPFS work for a book-scan relink. The caller keeps
   * the transaction alive with Dexie.waitFor, then uses the IDB methods below
   * from the resumed transaction callback rather than from this async task.
   */
  async prepareForRelink(hash: string): Promise<AutoBlobStorePreparation> {
    if (!(await this.isOpfs())) {
      return { opfsAvailable: false, opfsHas: false };
    }
    return { opfsAvailable: true, opfsHas: await this.getOpfs().has(hash) };
  }

  /** Same-DB fallback operations for the resumed relink transaction callback. */
  hasInIdb(hash: string): Promise<boolean> {
    return this.idbStore.has(hash);
  }

  putInIdb(hash: string, bytes: Uint8Array): Promise<void> {
    return this.idbStore.put(hash, bytes);
  }

  putInOpfs(hash: string, bytes: Uint8Array): Promise<void> {
    return this.getOpfs().put(hash, bytes);
  }

  async put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    if (await this.isOpfs()) {
      return this.getOpfs().put(hash, bytes, options);
    }
    return this.idbStore.put(hash, bytes, options);
  }

  async putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void> {
    if (await this.isOpfs()) {
      return this.getOpfs().putBlob(hash, blob, options);
    }
    return this.idbStore.putBlob(hash, blob, options);
  }

  async openWriteStream(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter | null> {
    if (await this.isOpfs()) {
      return this.getOpfs().openWriteStream(hash, options);
    }
    return null;
  }

  async get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null> {
    if (await this.isOpfs()) {
      const result = await this.getOpfs().get(hash, options);
      if (result !== null) {
        return result;
      }
      return this.idbStore.get(hash, options);
    }
    return this.idbStore.get(hash, options);
  }

  async getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null> {
    if (await this.isOpfs()) {
      const result = await this.getOpfs().getBlob(hash, options);
      if (result !== null) {
        return result;
      }
      return this.idbStore.getBlob(hash, options);
    }
    return this.idbStore.getBlob(hash, options);
  }

  async has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean> {
    if (await this.isOpfs()) {
      const exists = await this.getOpfs().has(hash, options);
      if (exists) {
        return true;
      }
    }
    return this.idbStore.has(hash, options);
  }

  async delete(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    if (await this.isOpfs()) {
      await this.getOpfs().delete(hash, options);
      await this.idbStore.delete(hash, options);
      return;
    }
    return this.idbStore.delete(hash, options);
  }

  async listHashes(options?: BlobStoreOperationOptions): Promise<string[]> {
    if (await this.isOpfs()) {
      const opfsHashes = await this.getOpfs().listHashes(options);
      const idbHashes = await this.idbStore.listHashes(options);
      return Array.from(new Set([...opfsHashes, ...idbHashes]));
    }
    return this.idbStore.listHashes(options);
  }

  async clear(options?: BlobStoreOperationOptions): Promise<void> {
    if (await this.isOpfs()) {
      await this.getOpfs().clear(options);
    }
    await this.idbStore.clear(options);
  }
}

export function createBlobStore(dbInstance?: HipFolioDb): BlobStore {
  return new AutoBlobStore(dbInstance);
}

export const blobStore: BlobStore = createBlobStore();

export { traceRestoreBlobs } from './restoreBlobTrace';
