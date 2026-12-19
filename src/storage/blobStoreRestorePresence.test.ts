import { afterEach, describe, expect, it } from 'vitest';
import { AutoBlobStore, IdbBlobStore, OpfsBlobStore } from './blobStore';
import { createDb, type HipFolioDb } from './db';

interface FakeOpfsNode {
  kind?: 'file' | 'directory';
  size?: number;
  failGetFile?: boolean;
  beforeGetFile?: () => Promise<void>;
}

interface FakeOpfsStats {
  getFileCalls: number;
  arrayBufferCalls: number;
  streamCalls: number;
  sliceCalls: number;
}

function createFakeOpfs(
  files: Map<string, FakeOpfsNode>,
  options: { includeEntries?: boolean } = {},
) {
  const removedEntries: string[] = [];
  const stats: FakeOpfsStats = {
    getFileCalls: 0,
    arrayBufferCalls: 0,
    streamCalls: 0,
    sliceCalls: 0,
  };

  const makeFileHandle = (name: string, node: FakeOpfsNode): FileSystemFileHandle =>
    ({
      kind: 'file',
      name,
      async getFile() {
        stats.getFileCalls++;
        if (node.beforeGetFile) {
          await node.beforeGetFile();
        }
        if (node.failGetFile) {
          throw new Error('unreadable entry');
        }
        return {
          size: node.size ?? 0,
          async arrayBuffer() {
            stats.arrayBufferCalls++;
            throw new Error('listHashes must not read file contents');
          },
          stream() {
            stats.streamCalls++;
            throw new Error('listHashes must not read file contents');
          },
          slice() {
            stats.sliceCalls++;
            throw new Error('listHashes must not read file contents');
          },
        } as unknown as File;
      },
    }) as unknown as FileSystemFileHandle;

  const makeDirectoryNodeHandle = (name: string): FileSystemHandle =>
    ({ kind: 'directory', name }) as unknown as FileSystemHandle;

  const blobsDirRecord: Record<string, unknown> = {
    kind: 'directory',
    name: 'blobs',
    async getFileHandle(name: string) {
      const node = files.get(name);
      if (!node) {
        throw new Error('NotFoundError');
      }
      if (node.kind === 'directory') {
        throw new Error('TypeMismatchError');
      }
      return makeFileHandle(name, node);
    },
    async removeEntry(name: string) {
      removedEntries.push(name);
      files.delete(name);
    },
    async *keys() {
      for (const name of files.keys()) {
        yield name;
      }
    },
  };

  if (options.includeEntries !== false) {
    blobsDirRecord.entries = async function* entries() {
      for (const [name, node] of files) {
        yield [
          name,
          node.kind === 'directory' ? makeDirectoryNodeHandle(name) : makeFileHandle(name, node),
        ];
      }
    };
  }

  const blobsDir = blobsDirRecord as unknown as FileSystemDirectoryHandle;
  const probeHandle = {
    kind: 'file',
    name: '__opfs_probe__',
    async createWritable() {
      return { async close() {} };
    },
  } as unknown as FileSystemFileHandle;

  const root = {
    kind: 'directory',
    name: '',
    async getDirectoryHandle(name: string) {
      if (name === 'blobs') {
        return blobsDir;
      }
      throw new Error('NotFoundError');
    },
    async getFileHandle(name: string, handleOptions?: { create?: boolean }) {
      if (name === '__opfs_probe__' && handleOptions?.create) {
        return probeHandle;
      }
      throw new Error('NotFoundError');
    },
    async removeEntry() {
      // The OPFS support probe removes __opfs_probe__; blob deletions are tracked on blobsDir.
    },
  } as unknown as FileSystemDirectoryHandle;

  return { root, removedEntries, stats };
}

function installMockStorage(root: FileSystemDirectoryHandle): () => void {
  const originalStorage = navigator.storage;
  Object.defineProperty(navigator, 'storage', {
    value: {
      getDirectory: async () => root,
    },
    configurable: true,
  });
  return () => {
    Object.defineProperty(navigator, 'storage', {
      value: originalStorage,
      configurable: true,
    });
  };
}

const validHash = 'a'.repeat(64);
const emptyHash = 'b'.repeat(64);
const unreadableHash = 'c'.repeat(64);

describe('OPFS restore presence', () => {
  it('lists only non-empty files and leaves zero-byte, unreadable, and directory entries untouched', async () => {
    const files = new Map<string, FakeOpfsNode>([
      [validHash, { size: 128 }],
      [emptyHash, { size: 0 }],
      [unreadableHash, { failGetFile: true }],
      ['nested', { kind: 'directory' }],
    ]);
    const opfs = createFakeOpfs(files);
    const restore = installMockStorage(opfs.root);
    try {
      const store = new OpfsBlobStore();

      expect(await store.listHashes()).toEqual([validHash]);
      expect(opfs.removedEntries).toEqual([]);
      expect(opfs.stats.arrayBufferCalls).toBe(0);
      expect(opfs.stats.streamCalls).toBe(0);
      expect(opfs.stats.sliceCalls).toBe(0);

      expect(await store.has(emptyHash)).toBe(false);
      expect(await store.getBlob(emptyHash)).toBeNull();
      expect(await store.has(validHash)).toBe(true);
      expect((await store.getBlob(validHash))?.size).toBe(128);

      expect(files.has(emptyHash)).toBe(true);
      expect(files.has(unreadableHash)).toBe(true);
      expect(files.has('nested')).toBe(true);
      expect(opfs.removedEntries).toEqual([]);
      expect(opfs.stats.arrayBufferCalls).toBe(0);
    } finally {
      restore();
    }
  });

  it('falls back to keys() and getFileHandle() when entries() is unavailable', async () => {
    const files = new Map<string, FakeOpfsNode>([
      [validHash, { size: 64 }],
      [emptyHash, { size: 0 }],
      [unreadableHash, { failGetFile: true }],
    ]);
    const opfs = createFakeOpfs(files, { includeEntries: false });
    const restore = installMockStorage(opfs.root);
    try {
      const store = new OpfsBlobStore();

      expect(await store.listHashes()).toEqual([validHash]);
      expect(opfs.removedEntries).toEqual([]);
      expect(opfs.stats.arrayBufferCalls).toBe(0);
    } finally {
      restore();
    }
  });

  it('bounds concurrent metadata-only size checks on large directories', async () => {
    const files = new Map<string, FakeOpfsNode>();
    let active = 0;
    let maxActive = 0;
    for (let i = 0; i < 32; i++) {
      const hash = i.toString(16).padStart(64, '0');
      files.set(hash, {
        size: 12,
        beforeGetFile: async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await Promise.resolve();
          active--;
        },
      });
    }
    const opfs = createFakeOpfs(files);
    const restore = installMockStorage(opfs.root);
    try {
      const store = new OpfsBlobStore();

      expect(await store.listHashes()).toHaveLength(32);
      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(8);
      expect(opfs.removedEntries).toEqual([]);
      expect(opfs.stats.arrayBufferCalls).toBe(0);
    } finally {
      restore();
    }
  });
});

describe('AutoBlobStore restore presence', () => {
  let testDb: HipFolioDb | null = null;

  afterEach(async () => {
    if (testDb) {
      await testDb.delete();
      testDb = null;
    }
  });

  it('preserves the OPFS + IDB hash union while excluding zero-byte OPFS-only entries', async () => {
    const files = new Map<string, FakeOpfsNode>([
      ['opfs-valid', { size: 12 }],
      ['opfs-empty', { size: 0 }],
      ['shared-idb-hash', { size: 0 }],
    ]);
    const opfs = createFakeOpfs(files);
    testDb = createDb(`test-blob-presence-${Math.random()}`);
    await testDb.open();
    const idbStore = new IdbBlobStore(testDb);
    await idbStore.put('shared-idb-hash', new Uint8Array([1, 2, 3]));
    await idbStore.put('idb-only', new Uint8Array([4, 5, 6]));
    const restore = installMockStorage(opfs.root);
    try {
      const autoStore = new AutoBlobStore(testDb);

      expect(new Set(await autoStore.listHashes())).toEqual(
        new Set(['opfs-valid', 'shared-idb-hash', 'idb-only']),
      );
      expect(await autoStore.has('opfs-empty')).toBe(false);
      expect(await autoStore.getBlob('opfs-empty')).toBeNull();
      expect(await autoStore.has('shared-idb-hash')).toBe(true);
      expect(files.has('opfs-empty')).toBe(true);
      expect(opfs.removedEntries).toEqual([]);
    } finally {
      restore();
    }
  });
});
