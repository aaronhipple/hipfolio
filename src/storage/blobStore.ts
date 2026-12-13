import { type StandBookDb, db as defaultDb } from './db';

export interface BlobStore {
  put(hash: string, bytes: Uint8Array): Promise<void>;
  get(hash: string): Promise<Uint8Array | null>;
  has(hash: string): Promise<boolean>;
  delete(hash: string): Promise<void>;
  listHashes(): Promise<string[]>;
}

let opfsSupportedPromise: Promise<boolean> | null = null;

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
      if (typeof testFile.createWritable !== 'function') {
        await root.removeEntry('__opfs_probe__').catch(() => {});
        return false;
      }
      const writable = await testFile.createWritable();
      await writable.close();
      await root.removeEntry('__opfs_probe__').catch(() => {});
      return true;
    } catch {
      return false;
    }
  })();
  return opfsSupportedPromise;
}

export class OpfsBlobStore implements BlobStore {
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;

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

  async put(hash: string, bytes: Uint8Array): Promise<void> {
    const dir = await this.getBlobsDir();
    const fileHandle = await dir.getFileHandle(hash, { create: true });
    if (typeof fileHandle.createWritable !== 'function') {
      throw new Error('FileSystemFileHandle.createWritable is not supported');
    }
    const writable = await fileHandle.createWritable();
    await writable.write(bytes as Uint8Array<ArrayBuffer>);
    await writable.close();
  }

  async get(hash: string): Promise<Uint8Array | null> {
    try {
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash);
      const file = await fileHandle.getFile();
      const buffer = await file.arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async has(hash: string): Promise<boolean> {
    try {
      const dir = await this.getBlobsDir();
      await dir.getFileHandle(hash);
      return true;
    } catch {
      return false;
    }
  }

  async delete(hash: string): Promise<void> {
    try {
      const dir = await this.getBlobsDir();
      await dir.removeEntry(hash);
    } catch {
      // Idempotent: ignore if not found
    }
  }

  async listHashes(): Promise<string[]> {
    const dir = await this.getBlobsDir();
    const hashes: string[] = [];
    const dirWithKeys = dir as unknown as { keys(): AsyncIterable<string> };
    for await (const name of dirWithKeys.keys()) {
      hashes.push(name);
    }
    return hashes;
  }
}

export class IdbBlobStore implements BlobStore {
  private db: StandBookDb;

  constructor(dbInstance?: StandBookDb) {
    this.db = dbInstance ?? defaultDb;
  }

  async put(hash: string, bytes: Uint8Array): Promise<void> {
    await this.db.blobs.put({ hash, bytes });
  }

  async get(hash: string): Promise<Uint8Array | null> {
    const record = await this.db.blobs.get(hash);
    if (!record) {
      return null;
    }
    if (record.bytes instanceof Uint8Array) {
      return record.bytes;
    }
    return new Uint8Array(record.bytes);
  }

  async has(hash: string): Promise<boolean> {
    const record = await this.db.blobs.get(hash);
    return record !== undefined;
  }

  async delete(hash: string): Promise<void> {
    await this.db.blobs.delete(hash);
  }

  async listHashes(): Promise<string[]> {
    const keys = await this.db.blobs.toCollection().primaryKeys();
    return keys as string[];
  }
}

export class AutoBlobStore implements BlobStore {
  private delegatePromise: Promise<BlobStore> | null = null;
  private dbInstance?: StandBookDb;

  constructor(dbInstance?: StandBookDb) {
    this.dbInstance = dbInstance;
  }

  private async getDelegate(): Promise<BlobStore> {
    if (!this.delegatePromise) {
      this.delegatePromise = (async () => {
        const supported = await isOpfsSupported();
        if (supported) {
          return new OpfsBlobStore();
        }
        return new IdbBlobStore(this.dbInstance);
      })();
    }
    return this.delegatePromise;
  }

  async put(hash: string, bytes: Uint8Array): Promise<void> {
    const delegate = await this.getDelegate();
    return delegate.put(hash, bytes);
  }

  async get(hash: string): Promise<Uint8Array | null> {
    const delegate = await this.getDelegate();
    return delegate.get(hash);
  }

  async has(hash: string): Promise<boolean> {
    const delegate = await this.getDelegate();
    return delegate.has(hash);
  }

  async delete(hash: string): Promise<void> {
    const delegate = await this.getDelegate();
    return delegate.delete(hash);
  }

  async listHashes(): Promise<string[]> {
    const delegate = await this.getDelegate();
    return delegate.listHashes();
  }
}

export function createBlobStore(dbInstance?: StandBookDb): BlobStore {
  return new AutoBlobStore(dbInstance);
}

export const blobStore: BlobStore = createBlobStore();
