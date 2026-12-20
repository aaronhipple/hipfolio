// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetLocalAppData } from '../services/resetService';
import { AutoBlobStore, IdbBlobStore } from './blobStore';
import { createDb, type HipFolioDb, libraryBank, readLibraryControl, readResetEpoch } from './db';
import { sha256Hex } from './hash';
import { listSelectedHashes, readSelectedBlob, removeSelectedBlob } from './restoreObjectCatalog';
import { withRestoreObjects } from './restoreObjects';

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function serialLocks() {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, _options: LockOptions, callback: () => Promise<T>): Promise<T> {
      const result = (queues.get(name) ?? Promise.resolve()).then(callback);
      queues.set(
        name,
        result.catch(() => undefined),
      );
      return result;
    },
  } as Pick<LockManager, 'request'>;
}

describe('bank-scoped locators, cleanup and reset', () => {
  let db: HipFolioDb;
  let locks: ReturnType<typeof serialLocks>;
  let navigatorStorage: unknown;

  beforeEach(async () => {
    locks = serialLocks();
    navigatorStorage = undefined;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks, storage: navigatorStorage },
    });
    db = createDb(`library-bank-${crypto.randomUUID()}`);
  });

  afterEach(async () => {
    db.close();
    await db.delete();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  it('routes selected lookup/list/remove to the active bank catalog', async () => {
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const hash = await sha256Hex(bytes);
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    const id = crypto.randomUUID();
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 7 });
    await a.blobCatalog.put({ hash, kind: 'legacy-idb' });
    await db.blobs.put({ hash, bytes: Uint8Array.of(9, 9, 9) });
    await db.restoreObjects.put({
      id,
      hash,
      backend: 'idb',
      state: 'verified',
      size: bytes.length,
      chunkCount: 1,
    });
    await db.blobChunks.put({
      objectId: id,
      index: 0,
      offset: 0,
      data: new Blob([bytes]),
    });
    await b.blobCatalog.put({ hash, kind: 'private', objectId: id });

    const selected = await readSelectedBlob(hash, { db });
    if (!selected) throw new Error('Expected selected bank blob');
    expect(new Uint8Array(await selected.arrayBuffer())).toEqual(bytes);
    expect(await listSelectedHashes({ db })).toEqual([hash]);

    await removeSelectedBlob(hash, { db });
    expect(await b.blobCatalog.get(hash)).toBeUndefined();
    expect(await a.blobCatalog.get(hash)).toEqual({ hash, kind: 'legacy-idb' });
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'B', revision: 8 });

    // With bank A active, only its locator is visible.
    await db.libraryControl.put({ id: 'library', bank: 'A', revision: 8 });
    expect(await listSelectedHashes({ db })).toEqual([hash]);
    const selectedA = await readSelectedBlob(hash, { db });
    if (!selectedA) throw new Error('Expected bank A blob');
    expect(new Uint8Array(await selectedA.arrayBuffer())).toEqual(Uint8Array.of(9, 9, 9));
  });

  it('writes testing selections to the active catalog with a coherent transaction', async () => {
    const bytes = Uint8Array.of(10, 11, 12);
    const hash = await sha256Hex(bytes);
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 3 });

    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        await target.writeAt(0, bytes);
        await target.seal();
        expect(await scope.selectObjectForTesting(target.objectId)).toBe(true);
      },
      { db, getOpfsRoot: async () => null, locks },
    );

    expect(await a.blobCatalog.count()).toBe(0);
    expect(await b.blobCatalog.get(hash)).toMatchObject({ hash, kind: 'private' });
    expect((await readLibraryControl(db)).revision).toBe(4);
  });

  it('defers physical cleanup while either bank catalog or a receipt references the object', async () => {
    const bytes = Uint8Array.of(21, 22, 23);
    const hash = await sha256Hex(bytes);
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    let id = '';
    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        id = target.objectId;
        await target.writeAt(0, bytes);
        await target.seal();
        await scope.releaseOwnedObject(id);
        await b.blobCatalog.put({ hash, kind: 'private', objectId: id });
        expect(await scope.collectGarbage()).toEqual({ removed: 0, deferred: 0 });
      },
      { db, getOpfsRoot: async () => null, locks },
    );
    expect(await db.restoreObjects.get(id)).toBeDefined();

    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 2 });
    await b.blobCatalog.delete(hash);
    await a.blobCatalog.put({ hash, kind: 'private', objectId: id });
    await withRestoreObjects(
      async (scope) => {
        expect(await scope.collectGarbage()).toEqual({ removed: 0, deferred: 0 });
      },
      { db, getOpfsRoot: async () => null, locks },
    );
    expect(await db.restoreObjects.get(id)).toBeDefined();

    await a.blobCatalog.delete(hash);
    await withRestoreObjects(
      async (scope) => {
        expect(await scope.collectGarbage()).toEqual({ removed: 1, deferred: 0 });
      },
      { db, getOpfsRoot: async () => null, locks },
    );
    expect(await db.restoreObjects.get(id)).toBeUndefined();
  });

  it('AutoBlobStore.clear clears both catalogs and session state without clearing metadata banks or control', async () => {
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    await db.control.put({ id: 'reset', epoch: 4 });
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await a.projects.put({ id: 'pA', name: 'A', color: '#111', updatedAt: 1 });
    await b.projects.put({ id: 'pB', name: 'B', color: '#222', updatedAt: 2 });
    await db.blobs.put({ hash: 'legacy', bytes: Uint8Array.of(1) });
    await a.blobCatalog.put({ hash: 'a'.repeat(64), kind: 'legacy-opfs' });
    await b.blobCatalog.put({ hash: 'b'.repeat(64), kind: 'legacy-opfs' });
    await db.restoreObjects.put({
      id: 'object-1',
      hash: 'b'.repeat(64),
      size: 1,
      backend: 'idb',
      state: 'verified',
      chunkCount: 1,
    });
    await db.blobChunks.put({ objectId: 'object-1', index: 0, offset: 0, data: new Blob(['x']) });
    await db.restoreJournal.put({
      key: 'state',
      schemaVersion: 1,
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      phase: 'prepared',
    });
    await db.restoreReceipts.put({
      schemaVersion: 1,
      ownerId: 'owner',
      hash: 'b'.repeat(64),
      expectedSize: 1,
      disposition: 'present',
    });
    await db.restoreStage.put({
      id: 'stage',
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      baseRevision: 5,
      bank: 'B',
      version: 1,
      next: 0,
      total: 0,
    });
    await db.restoreCommits.put({
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      bank: 'B',
      revision: 6,
      missing: 0,
    });

    await new AutoBlobStore(db).clear();

    expect(await a.blobCatalog.count()).toBe(0);
    expect(await b.blobCatalog.count()).toBe(0);
    expect(await db.restoreObjects.count()).toBe(0);
    expect(await db.blobChunks.count()).toBe(0);
    expect(await db.restoreJournal.count()).toBe(0);
    expect(await db.restoreReceipts.count()).toBe(0);
    expect(await db.restoreStage.count()).toBe(0);
    expect(await db.restoreCommits.count()).toBe(0);
    expect(await db.blobs.count()).toBe(0);
    expect(await a.projects.count()).toBe(1);
    expect(await b.projects.count()).toBe(1);
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'B', revision: 5 });
    expect(await readResetEpoch(db)).toBe(5);
  });

  it('reset clears both banks and all new state and verifies empty storage', async () => {
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    await db.control.put({ id: 'reset', epoch: 2 });
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await a.books.put({ id: 'a-book', title: 'A', projectIds: [], updatedAt: 1 });
    await b.books.put({ id: 'b-book', title: 'B', projectIds: [], updatedAt: 1 });
    await db.blobs.put({ hash: 'legacy', bytes: Uint8Array.of(1) });
    await a.blobCatalog.put({ hash: 'a'.repeat(64), kind: 'legacy-opfs' });
    await b.blobCatalog.put({ hash: 'b'.repeat(64), kind: 'legacy-opfs' });
    await db.restoreObjects.put({
      id: 'object-1',
      hash: 'b'.repeat(64),
      size: 1,
      backend: 'idb',
      state: 'verified',
      chunkCount: 1,
    });
    await db.blobChunks.put({ objectId: 'object-1', index: 0, offset: 0, data: new Blob(['x']) });
    await db.restoreStage.put({
      id: 'stage',
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      baseRevision: 5,
      bank: 'B',
      version: 1,
      next: 0,
      total: 0,
    });
    await db.restoreCommits.put({
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      bank: 'B',
      revision: 6,
      missing: 0,
    });

    await resetLocalAppData({ db, blobStore: new IdbBlobStore(db) });

    expect(await db.control.toArray()).toEqual([{ id: 'reset', epoch: 3 }]);
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'A', revision: 0 });
    for (const table of db.tables) {
      if (table.name === 'control') continue;
      expect(await table.count(), table.name).toBe(0);
    }
  });

  it('reset invalidates session state while preserving physical evidence when private OPFS cleanup is denied', async () => {
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    const root = {
      async getDirectoryHandle(name: string) {
        if (name === 'blobs') throw new DOMException('', 'NotFoundError');
        throw new DOMException('', 'NotFoundError');
      },
      async removeEntry() {
        throw new DOMException('', 'NotAllowedError');
      },
    } as unknown as FileSystemDirectoryHandle;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks, storage: { getDirectory: async () => root } },
    });
    await db.control.put({ id: 'reset', epoch: 1 });
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await a.projects.put({ id: 'pA', name: 'A', color: '#111', updatedAt: 1 });
    await b.projects.put({ id: 'pB', name: 'B', color: '#222', updatedAt: 2 });
    await db.blobs.put({ hash: 'legacy', bytes: Uint8Array.of(1) });
    await a.blobCatalog.put({ hash: 'a'.repeat(64), kind: 'private', objectId: 'object-1' });
    await b.blobCatalog.put({ hash: 'a'.repeat(64), kind: 'private', objectId: 'object-1' });
    await db.restoreObjects.put({
      id: 'object-1',
      hash: 'a'.repeat(64),
      size: 1,
      backend: 'opfs',
      state: 'verified',
    });
    await db.blobChunks.put({ objectId: 'object-1', index: 0, offset: 0, data: new Blob(['x']) });
    await db.restoreJournal.put({
      key: 'state',
      schemaVersion: 1,
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      phase: 'prepared',
    });
    await db.restoreReceipts.put({
      schemaVersion: 1,
      ownerId: 'owner',
      hash: 'a'.repeat(64),
      expectedSize: 1,
      disposition: 'present',
    });
    await db.restoreStage.put({
      id: 'stage',
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      baseRevision: 5,
      bank: 'B',
      version: 1,
      next: 0,
      total: 0,
    });
    await db.restoreCommits.put({
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      bank: 'B',
      revision: 6,
      missing: 0,
    });

    await expect(resetLocalAppData({ db, blobStore: new IdbBlobStore(db) })).rejects.toThrow(
      /private OPFS|NotAllowedError/,
    );

    expect(await a.projects.count()).toBe(0);
    expect(await b.projects.count()).toBe(0);
    expect(await db.libraryControl.count()).toBe(0);
    expect(await db.blobs.count()).toBe(0);
    expect(await readResetEpoch(db)).toBe(2);
    expect(await a.blobCatalog.count()).toBe(1);
    expect(await b.blobCatalog.count()).toBe(1);
    expect(await db.restoreObjects.count()).toBe(1);
    expect(await db.blobChunks.count()).toBe(1);
    // Physical cleanup evidence stays for fail-closed retries, but logical
    // session/journal state must not match after active control was reset.
    expect(await db.restoreJournal.count()).toBe(0);
    expect(await db.restoreReceipts.count()).toBe(0);
    expect(await db.restoreStage.count()).toBe(0);
    expect(await db.restoreCommits.count()).toBe(0);

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks, storage: undefined },
    });
    await expect(resetLocalAppData({ db, blobStore: new IdbBlobStore(db) })).rejects.toThrow(
      /Cannot verify reset of private OPFS objects/,
    );
    expect(await db.restoreObjects.count()).toBe(1);
    expect(await db.blobChunks.count()).toBe(1);
    expect(await a.blobCatalog.count()).toBe(1);
    expect(await b.blobCatalog.count()).toBe(1);
    expect(await db.restoreJournal.count()).toBe(0);
    expect(await db.restoreReceipts.count()).toBe(0);
    expect(await db.restoreStage.count()).toBe(0);
    expect(await db.restoreCommits.count()).toBe(0);
  });

  it('AutoBlobStore.clear preserves both catalogs and session evidence when private OPFS cleanup is denied', async () => {
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    const root = {
      async removeEntry() {
        throw new DOMException('', 'NotAllowedError');
      },
    } as unknown as FileSystemDirectoryHandle;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks, storage: { getDirectory: async () => root } },
    });
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await a.projects.put({ id: 'pA', name: 'A', color: '#111', updatedAt: 1 });
    await a.blobCatalog.put({ hash: 'a'.repeat(64), kind: 'private', objectId: 'object-1' });
    await b.blobCatalog.put({ hash: 'a'.repeat(64), kind: 'private', objectId: 'object-1' });
    await db.restoreObjects.put({
      id: 'object-1',
      hash: 'a'.repeat(64),
      size: 1,
      backend: 'opfs',
      state: 'verified',
    });
    await db.blobChunks.put({ objectId: 'object-1', index: 0, offset: 0, data: new Blob(['x']) });
    await db.restoreStage.put({
      id: 'stage',
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      baseRevision: 5,
      bank: 'B',
      version: 1,
      next: 0,
      total: 0,
    });
    await db.restoreCommits.put({
      ownerId: 'owner',
      fence: crypto.randomUUID(),
      bank: 'B',
      revision: 6,
      missing: 0,
    });

    await expect(new AutoBlobStore(db).clear()).rejects.toThrow(/private OPFS|NotAllowedError/);
    expect(await a.projects.count()).toBe(1);
    expect(await a.blobCatalog.count()).toBe(1);
    expect(await b.blobCatalog.count()).toBe(1);
    expect(await db.restoreObjects.count()).toBe(1);
    expect(await db.blobChunks.count()).toBe(1);
    expect(await db.restoreStage.count()).toBe(1);
    expect(await db.restoreCommits.count()).toBe(1);
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'B', revision: 5 });
  });
});
