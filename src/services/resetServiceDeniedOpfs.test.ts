// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb, libraryBank, readLibraryControl } from '../storage/db';
import { resetLocalAppData } from './resetService';
import { RestoreJournal } from './restore/restoreJournal';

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

describe('reset service denied private OPFS metadata invalidation', () => {
  let db: HipFolioDb;
  let locks: ReturnType<typeof serialLocks>;

  beforeEach(() => {
    locks = serialLocks();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        locks,
        storage: {
          getDirectory: async () => ({
            async getDirectoryHandle() {
              throw new DOMException('', 'NotFoundError');
            },
            async removeEntry() {
              throw new DOMException('', 'NotAllowedError');
            },
          }),
        },
      },
    });
    db = createDb(`reset-denied-opfs-${crypto.randomUUID()}`);
  });

  afterEach(async () => {
    await db.delete();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  it('invalidates journal, stage, commits and receipts with active control reset but keeps physical cleanup evidence', async () => {
    const a = libraryBank(db, 'A');
    const b = libraryBank(db, 'B');
    const fence = crypto.randomUUID();
    await db.control.put({ id: 'reset', epoch: 3 });
    await db.libraryControl.put({ id: 'library', bank: 'A', revision: 0 });
    await a.projects.put({ id: 'pA', name: 'A', color: '#111', updatedAt: 1 });
    await b.projects.put({ id: 'pB', name: 'B', color: '#222', updatedAt: 1 });
    await a.blobCatalog.put({ hash: 'a'.repeat(64), kind: 'private', objectId: 'object-1' });
    await db.restoreObjects.put({
      id: 'object-1',
      ownerId: 'owner',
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
      fence,
      phase: 'objects-ready',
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
      fence,
      baseRevision: 0,
      bank: 'A',
      version: 1,
      next: 0,
      total: 0,
    });
    await db.restoreCommits.put({
      ownerId: 'owner',
      fence,
      bank: 'A',
      revision: 1,
      missing: 0,
    });

    await expect(resetLocalAppData({ db, blobStore: new IdbBlobStore(db) })).rejects.toThrow(
      /private OPFS|NotAllowedError/,
    );

    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'A', revision: 0 });
    expect(await a.projects.count()).toBe(0);
    expect(await b.projects.count()).toBe(0);
    expect(await db.restoreJournal.count()).toBe(0);
    expect(await db.restoreReceipts.count()).toBe(0);
    expect(await db.restoreStage.count()).toBe(0);
    expect(await db.restoreCommits.count()).toBe(0);
    // Physical cleanup evidence remains so a retry cannot certify success.
    expect(await db.restoreObjects.count()).toBe(1);
    expect(await db.blobChunks.count()).toBe(1);
    expect(await a.blobCatalog.count()).toBe(1);
    expect(await new RestoreJournal(db, () => {}).read()).toBeUndefined();

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks, storage: undefined },
    });
    await expect(resetLocalAppData({ db, blobStore: new IdbBlobStore(db) })).rejects.toThrow(
      /Cannot verify reset of private OPFS objects/,
    );
    expect(await db.restoreObjects.count()).toBe(1);
    expect(await db.restoreJournal.count()).toBe(0);
    expect(await db.restoreStage.count()).toBe(0);
  });
});
