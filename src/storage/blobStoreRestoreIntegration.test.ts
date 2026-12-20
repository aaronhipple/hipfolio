// @vitest-environment node
// Native Blob participates in fake-indexeddb's structured clone.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutoBlobStore, IdbBlobStore } from './blobStore';
import { createDb, type HipFolioDb } from './db';
import { sha256Hex } from './hash';
import { withRestoreObjects } from './restoreObjects';

interface SerialLocks {
  request<T>(name: string, options: LockOptions, callback: () => Promise<T>): Promise<T>;
}

function serialLocks(): SerialLocks {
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
  };
}

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

describe('AutoBlobStore restore locator integration', () => {
  let targetDb: HipFolioDb;
  let locks: SerialLocks;

  beforeEach(() => {
    locks = serialLocks();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { locks, storage: undefined },
    });
    targetDb = createDb(`blob-restore-integration-${crypto.randomUUID()}`);
  });

  afterEach(async () => {
    await targetDb.delete();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  async function stageSelected(bytes: Uint8Array, hash: string) {
    let objectId = '';
    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        await target.writeAt(0, bytes);
        await target.seal();
        objectId = target.objectId;
        expect(await scope.selectObjectForTesting(target.objectId)).toBe(true);
      },
      {
        db: targetDb,
        getOpfsRoot: async () => null,
        locks: locks as Pick<LockManager, 'request'>,
      },
    );
    return objectId;
  }

  it('reads the selected private copy without falling back to legacy bytes, even when selected data is missing', async () => {
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const hash = await sha256Hex(bytes);
    await new IdbBlobStore(targetDb).put(hash, Uint8Array.of(9, 9, 9));
    const objectId = await stageSelected(bytes, hash);
    const auto = new AutoBlobStore(targetDb);

    expect(await auto.has(hash)).toBe(true);
    expect(await auto.get(hash)).toEqual(bytes);
    const selectedBlob = await auto.getBlob(hash);
    if (!selectedBlob) throw new Error('Expected selected blob');
    expect(new Uint8Array(await selectedBlob.arrayBuffer())).toEqual(bytes);
    const reader = await auto.readBlob(hash);
    expect(reader?.size).toBe(bytes.length);
    expect(await reader?.read(1, 2)).toEqual(bytes.subarray(1, 3));
    expect(await auto.listHashes()).toContain(hash);

    // A selected locator that lost its staged bytes resolves as missing; it
    // must not silently fall back to the legacy IDB copy for the same hash.
    await targetDb.blobChunks.where('objectId').equals(objectId).delete();
    expect(await auto.has(hash)).toBe(false);
    expect(await auto.get(hash)).toBeNull();
    expect(await auto.getBlob(hash)).toBeNull();
    expect(await auto.readBlob(hash)).toBeNull();

    // Removing the selection restores the legacy lookup path.
    await targetDb.blobCatalog.delete(hash);
    expect(await auto.get(hash)).toEqual(Uint8Array.of(9, 9, 9));
  });

  it('intentional deletion drops the selection and legacy copies but keeps owned staged objects', async () => {
    const bytes = Uint8Array.of(5, 6, 7);
    const hash = await sha256Hex(bytes);
    const legacy = new IdbBlobStore(targetDb);
    await legacy.put(hash, bytes);
    const objectId = await stageSelected(bytes, hash);
    const auto = new AutoBlobStore(targetDb);

    await auto.delete(hash);

    expect(await targetDb.blobCatalog.get(hash)).toBeUndefined();
    expect(await legacy.has(hash)).toBe(false);
    expect(await auto.has(hash)).toBe(false);
    expect(await targetDb.restoreObjects.get(objectId)).toMatchObject({ state: 'verified' });
    expect(await targetDb.blobChunks.where('objectId').equals(objectId).count()).toBeGreaterThan(0);
  });

  it('discovers a SHA-proven legacy replacement when a selected object is conclusively missing', async () => {
    const bytes = Uint8Array.of(11, 12, 13, 14);
    const hash = await sha256Hex(bytes);
    const legacy = new IdbBlobStore(targetDb);
    await legacy.put(hash, new Uint8Array(bytes.length).fill(99));
    const objectId = await stageSelected(bytes, hash);
    const auto = new AutoBlobStore(targetDb);

    // The selected private object is gone, but corrupt legacy bytes with the
    // same size must not be returned as a fallback.
    await targetDb.blobChunks.where('objectId').equals(objectId).delete();
    expect(await auto.has(hash)).toBe(false);
    expect(await auto.get(hash)).toBeNull();
    expect(await auto.getBlob(hash)).toBeNull();
    expect(await auto.readBlob(hash)).toBeNull();

    // A legacy same-hash write must not stay masked by the stale selection.
    await auto.put(hash, bytes);
    expect(await auto.has(hash)).toBe(true);
    expect(await auto.get(hash)).toEqual(bytes);
    const blob = await auto.getBlob(hash);
    if (!blob) throw new Error('Expected verified legacy blob');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    const reader = await auto.readBlob(hash);
    expect(reader?.size).toBe(bytes.length);
    expect(await reader?.read(2, 2)).toEqual(bytes.subarray(2, 4));
  });

  it('does not garbage-collect a selected private object', async () => {
    const bytes = Uint8Array.of(8, 9);
    const hash = await sha256Hex(bytes);
    const objectId = await stageSelected(bytes, hash);
    await withRestoreObjects(
      async (scope) => {
        expect(await scope.collectGarbage()).toEqual({ removed: 0, deferred: 0 });
      },
      {
        db: targetDb,
        getOpfsRoot: async () => null,
        locks: locks as Pick<LockManager, 'request'>,
      },
    );
    expect(await targetDb.restoreObjects.get(objectId)).toBeDefined();
    expect(await new IdbBlobStore(targetDb).has(hash)).toBe(false);
  });
});
