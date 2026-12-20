// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutoBlobStore, clearOpfsBlobStorageForReset, IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { resetLocalAppData } from './resetService';

interface FakeDir {
  files: Map<string, Blob>;
  dirs: Map<string, FakeDir>;
}

function createFakeOpfs() {
  const rootDirs = new Map<string, FakeDir>();
  const activeLocks = new Set<string>();
  const queues = new Map<string, Promise<unknown>>();
  const locks = {
    active: activeLocks,
    request<T>(name: string, _options: LockOptions, callback: () => Promise<T>): Promise<T> {
      const result = (queues.get(name) ?? Promise.resolve()).then(async () => {
        activeLocks.add(name);
        try {
          return await callback();
        } finally {
          activeLocks.delete(name);
        }
      });
      queues.set(
        name,
        result.catch(() => undefined),
      );
      return result;
    },
  };
  const makeDir = (dir: FakeDir) => ({
    kind: 'directory',
    async getFileHandle(name: string, options?: FileSystemGetFileOptions) {
      if (!dir.files.has(name)) {
        if (!options?.create) throw new DOMException('', 'NotFoundError');
        dir.files.set(name, new Blob());
      }
      return {
        async getFile() {
          const file = dir.files.get(name);
          if (!file) throw new DOMException('', 'NotFoundError');
          return file;
        },
      };
    },
    async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions) {
      let child = dir.dirs.get(name);
      if (!child) {
        if (!options?.create) throw new DOMException('', 'NotFoundError');
        child = { files: new Map(), dirs: new Map() };
        dir.dirs.set(name, child);
      }
      return makeDir(child);
    },
    async removeEntry(name: string, options?: FileSystemRemoveOptions) {
      if (dir.files.delete(name)) return;
      const child = dir.dirs.get(name);
      if (!child) throw new DOMException('', 'NotFoundError');
      if (!options?.recursive && (child.files.size > 0 || child.dirs.size > 0)) {
        throw new DOMException('', 'InvalidModificationError');
      }
      dir.dirs.delete(name);
    },
    async *entries() {
      for (const [name, file] of dir.files) {
        yield [name, { kind: 'file', getFile: async () => file }] as unknown as [
          string,
          FileSystemHandle,
        ];
      }
    },
  });
  const rootDir: FakeDir = { files: new Map(), dirs: rootDirs };
  const root = makeDir(rootDir) as unknown as FileSystemDirectoryHandle;
  return { root, rootDir, locks };
}

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

describe('reset service restore namespace integration', () => {
  let targetDb: HipFolioDb;
  let fake: ReturnType<typeof createFakeOpfs>;

  beforeEach(() => {
    fake = createFakeOpfs();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        locks: fake.locks,
        storage: { getDirectory: async () => fake.root },
      },
    });
    targetDb = createDb(`reset-restore-integration-${crypto.randomUUID()}`);
  });

  afterEach(async () => {
    await targetDb.delete();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  it('clears legacy blobs, private OPFS objects, restore tables and metadata under one mutation lock', async () => {
    const legacyDir = fake.rootDir.dirs.get('blobs') ?? {
      files: new Map(),
      dirs: new Map(),
    };
    legacyDir.files.set('legacy-hash', new Blob(['legacy']));
    fake.rootDir.dirs.set('blobs', legacyDir);
    const privateDir = { files: new Map([['object-1', new Blob(['private'])]]), dirs: new Map() };
    fake.rootDir.dirs.set('restore-objects', privateDir);

    await targetDb.open();
    await targetDb.projects.put({ id: 'p1', name: 'Project', color: '#3b82f6', updatedAt: 1 });
    await targetDb.blobs.put({ hash: 'legacy-hash', bytes: Uint8Array.of(1) });
    await targetDb.restoreObjects.put({
      id: 'object-1',
      ownerId: 'owner',
      hash: 'a'.repeat(64),
      size: 1,
      backend: 'opfs',
      state: 'verified',
    });
    await targetDb.blobCatalog.put({
      hash: 'a'.repeat(64),
      kind: 'private',
      objectId: 'object-1',
    });
    await targetDb.blobChunks.add({
      objectId: 'object-1',
      index: 0,
      offset: 0,
      data: new Blob(['x']),
    });

    let lockObservedDuringMetadata = false;
    const clearProjects = targetDb.projects.clear.bind(targetDb.projects);
    targetDb.projects.clear = (async () => {
      lockObservedDuringMetadata = fake.locks.active.has('hipfolio:blob-mutation');
      await clearProjects();
    }) as typeof targetDb.projects.clear;

    await resetLocalAppData({ db: targetDb, blobStore: new IdbBlobStore(targetDb) });

    expect(lockObservedDuringMetadata).toBe(true);
    expect(fake.locks.active.size).toBe(0);
    expect(fake.rootDir.dirs.has('restore-objects')).toBe(false);
    expect(fake.rootDir.dirs.get('blobs')?.files.size ?? 0).toBe(0);
    expect(await targetDb.projects.count()).toBe(0);
    expect(await targetDb.blobs.count()).toBe(0);
    expect(await targetDb.blobCatalog.count()).toBe(0);
    expect(await targetDb.restoreObjects.count()).toBe(0);
    expect(await targetDb.blobChunks.count()).toBe(0);
  });

  it('legacy OPFS reset clears only the legacy blobs namespace and preserves private restore objects', async () => {
    const blobs = { files: new Map([['legacy', new Blob(['x'])]]), dirs: new Map() };
    const privateObjects = {
      files: new Map([['private', new Blob(['y'])]]),
      dirs: new Map(),
    };
    fake.rootDir.dirs.set('blobs', blobs);
    fake.rootDir.dirs.set('restore-objects', privateObjects);

    await clearOpfsBlobStorageForReset();

    expect(blobs.files.size).toBe(0);
    expect(fake.rootDir.dirs.has('restore-objects')).toBe(true);
    expect(privateObjects.files.has('private')).toBe(true);
  });

  it('preserves private restore evidence when OPFS cleanup is denied across retries', async () => {
    await targetDb.open();
    fake.rootDir.dirs.set('restore-objects', {
      files: new Map([['object-1', new Blob(['private'])]]),
      dirs: new Map(),
    });
    await targetDb.projects.put({ id: 'p1', name: 'Project', color: '#3b82f6', updatedAt: 1 });
    await targetDb.restoreObjects.put({
      id: 'object-1',
      ownerId: 'owner',
      hash: 'a'.repeat(64),
      size: 1,
      backend: 'opfs',
      state: 'verified',
    });
    await targetDb.blobCatalog.put({
      hash: 'a'.repeat(64),
      kind: 'private',
      objectId: 'object-1',
    });
    await targetDb.blobChunks.add({
      objectId: 'object-1',
      index: 0,
      offset: 0,
      data: new Blob(['x']),
    });
    const root = fake.root as unknown as {
      removeEntry: (name: string, options?: FileSystemRemoveOptions) => Promise<void>;
    };
    root.removeEntry = async () => {
      throw new DOMException('', 'NotAllowedError');
    };

    await expect(
      resetLocalAppData({ db: targetDb, blobStore: new IdbBlobStore(targetDb) }),
    ).rejects.toThrow(/private OPFS|NotAllowedError/);
    expect(await targetDb.projects.count()).toBe(0);
    expect(await targetDb.restoreObjects.count()).toBe(1);
    expect(await targetDb.blobCatalog.count()).toBe(1);
    expect(await targetDb.blobChunks.count()).toBe(1);
    expect(fake.rootDir.dirs.has('restore-objects')).toBe(true);

    // A retry without OPFS access must not treat the preserved private object
    // as absent and certify reset.
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks: fake.locks, storage: undefined },
    });
    await expect(
      resetLocalAppData({ db: targetDb, blobStore: new IdbBlobStore(targetDb) }),
    ).rejects.toThrow(/Cannot verify reset of private OPFS objects/);
    expect(await targetDb.restoreObjects.count()).toBe(1);
    expect(await targetDb.blobCatalog.count()).toBe(1);
    expect(await targetDb.blobChunks.count()).toBe(1);
  });

  it('AutoBlobStore.clear preserves private restore evidence when OPFS cleanup is denied', async () => {
    await targetDb.open();
    fake.rootDir.dirs.set('restore-objects', {
      files: new Map([['object-1', new Blob(['private'])]]),
      dirs: new Map(),
    });
    await targetDb.restoreObjects.put({
      id: 'object-1',
      ownerId: 'owner',
      hash: 'a'.repeat(64),
      size: 1,
      backend: 'opfs',
      state: 'verified',
    });
    await targetDb.blobCatalog.put({
      hash: 'a'.repeat(64),
      kind: 'private',
      objectId: 'object-1',
    });
    await targetDb.blobChunks.add({
      objectId: 'object-1',
      index: 0,
      offset: 0,
      data: new Blob(['x']),
    });
    const root = fake.root as unknown as {
      removeEntry: (name: string, options?: FileSystemRemoveOptions) => Promise<void>;
    };
    root.removeEntry = async () => {
      throw new DOMException('', 'NotAllowedError');
    };
    const autoStore = new AutoBlobStore(targetDb);

    await expect(autoStore.clear()).rejects.toThrow(/private OPFS|NotAllowedError/);
    expect(await targetDb.restoreObjects.count()).toBe(1);
    expect(await targetDb.blobCatalog.count()).toBe(1);
    expect(await targetDb.blobChunks.count()).toBe(1);

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks: fake.locks, storage: undefined },
    });
    await expect(autoStore.clear()).rejects.toThrow(/Cannot verify reset of private OPFS objects/);
    expect(await targetDb.restoreObjects.count()).toBe(1);
    expect(await targetDb.blobCatalog.count()).toBe(1);
    expect(await targetDb.blobChunks.count()).toBe(1);
  });
});
