// @vitest-environment node
// Native Blob participates in fake-indexeddb's structured clone.
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blobStorageTables, createDb, type HipFolioDb, type RestoreObjectRecord } from './db';
import { sha256Hex } from './hash';
import { isOpfsConnectionLost } from './opfsFailure';
import {
  clearPrivateOpfsObjectsForReset,
  listSelectedHashes,
  readSelectedBlob,
  removeSelectedBlob,
  withBlobMutationLock,
} from './restoreObjectCatalog';
import { PRIVATE_OPFS_DIRECTORY } from './restoreObjectPhysical';
import { openPrivateOpfsSyncWriter, type PrivateOpfsWorkerPort } from './restoreObjectSync';
import { createPrivateOpfsHandler } from './restoreObjectSync.worker';
import type { PrivateOpfsAck, PrivateOpfsCommand } from './restoreObjectSyncProtocol';
import {
  RESTORE_OBJECT_CHUNK_BYTES,
  type RestoreObjectTarget,
  withRestoreObjects,
} from './restoreObjects';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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

function fakeOpfs() {
  const dirs = new Map<string, Map<string, Blob>>();
  const syncBytes = new Map<string, Uint8Array<ArrayBuffer>>();
  const faults = {
    noAsync: false,
    noSync: false,
    syncOpen: undefined as DOMException | undefined,
    syncFlush: undefined as DOMException | undefined,
    syncClose: undefined as DOMException | undefined,
    syncWriteCount: undefined as number | undefined,
    open: undefined as DOMException | undefined,
    get: undefined as DOMException | undefined,
    remove: undefined as DOMException | undefined,
    close: undefined as (() => Promise<void>) | undefined,
    corrupt: false,
    leaveNamespace: false,
  };
  const events: string[] = [];
  const root = {
    async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions) {
      if (options?.create && !dirs.has(name)) dirs.set(name, new Map());
      const dir = dirs.get(name);
      if (!dir) throw new DOMException('', 'NotFoundError');
      return {
        async getFileHandle(id: string, options?: FileSystemGetFileOptions) {
          if (options?.create && !dir.has(id)) dir.set(id, new Blob());
          if (!dir.has(id)) throw new DOMException('', 'NotFoundError');
          return {
            createWritable: faults.noAsync
              ? undefined
              : async () => {
                  if (faults.open) throw faults.open;
                  const parts: Blob[] = [];
                  return {
                    async write({ data }: { data: Uint8Array<ArrayBuffer> }) {
                      parts.push(new Blob([data]));
                    },
                    async abort() {
                      events.push('abort');
                    },
                    async close() {
                      dir.set(
                        id,
                        faults.corrupt
                          ? new Blob([new Uint8Array(parts[0].size)])
                          : new Blob(parts),
                      );
                      await faults.close?.();
                    },
                  };
                },
            createSyncAccessHandle: faults.noSync
              ? undefined
              : async () => {
                  if (faults.syncOpen) throw faults.syncOpen;
                  events.push(`sync-open:${name}`);
                  let data = syncBytes.get(id) ?? new Uint8Array(0);
                  return {
                    getSize: () => data.byteLength,
                    write(view: Uint8Array, { at }: { at: number }) {
                      const count = Math.min(
                        view.byteLength,
                        faults.syncWriteCount ?? view.byteLength,
                      );
                      const next = new Uint8Array(at + count);
                      next.set(data);
                      next.set(view.subarray(0, count), at);
                      data = next;
                      return count;
                    },
                    flush() {
                      events.push('sync-flush');
                      if (faults.syncFlush) throw faults.syncFlush;
                      syncBytes.set(id, data);
                      dir.set(id, new Blob([faults.corrupt ? new Uint8Array(data.length) : data]));
                    },
                    close() {
                      events.push('sync-close');
                      if (faults.syncClose) throw faults.syncClose;
                    },
                  };
                },
            async getFile() {
              if (faults.get) throw faults.get;
              events.push(`read:${name}`);
              return dir.get(id);
            },
          };
        },
        async removeEntry(id: string) {
          if (faults.remove) throw faults.remove;
          if (!dir.delete(id)) throw new DOMException('', 'NotFoundError');
        },
      };
    },
    async removeEntry(name: string) {
      if (faults.remove) throw faults.remove;
      if (faults.leaveNamespace) return;
      if (!dirs.delete(name)) throw new DOMException('', 'NotFoundError');
    },
  } as unknown as FileSystemDirectoryHandle;
  return { dirs, faults, events, getOpfsRoot: async () => root };
}

function fakeSyncWorker(
  getDirectory: () => Promise<FileSystemDirectoryHandle>,
  deliver?: (ack: PrivateOpfsAck, port: PrivateOpfsWorkerPort) => Promise<void> | void,
) {
  const handle = createPrivateOpfsHandler({ getDirectory });
  const commands: PrivateOpfsCommand[] = [];
  const acks: PrivateOpfsAck[] = [];
  const active = { count: 0, max: 0 };
  const port: PrivateOpfsWorkerPort = {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    terminate: vi.fn(),
    postMessage(command: PrivateOpfsCommand, transfer?: unknown) {
      const message = structuredClone(command, { transfer: transfer as Transferable[] });
      commands.push(message);
      active.max = Math.max(active.max, ++active.count);
      void handle(message).then(async (ack) => {
        acks.push(ack);
        await deliver?.(ack, port);
        active.count--;
        port.onmessage?.call(port as Worker, { data: ack } as MessageEvent<PrivateOpfsAck>);
      });
    },
  };
  return { port, commands, acks, active };
}

const databases: HipFolioDb[] = [];
function freshDb() {
  const db = createDb(`restore-${crypto.randomUUID()}`);
  databases.push(db);
  return db;
}

afterEach(async () => {
  for (const db of databases.splice(0)) await db.delete();
});

const bytes = new Uint8Array([21, 17, 35]);

function fixture() {
  const fs = fakeOpfs();
  return { ...fs, db: freshDb(), locks: serialLocks(), ownerId: 'session-a' };
}

async function clearV2(db: HipFolioDb) {
  for (const table of blobStorageTables) await db.table(table).clear();
}

describe('restore object storage', () => {
  it('upgrades populated v1 in place without inferring a selection', async () => {
    const db = freshDb();
    const legacy = new Dexie(db.name);
    legacy.version(1).stores({ books: 'id, title, *projectIds, updatedAt', blobs: 'hash' });
    const hash = await sha256Hex(bytes);
    await legacy.table('books').add({ id: 'old-book', title: 'Old Book' });
    await legacy.table('blobs').add({ hash, bytes });
    legacy.close();
    expect((await db.books.get('old-book'))?.title).toBe('Old Book');
    expect((await db.blobs.get(hash))?.bytes).toEqual(bytes);
    expect(db.verno).toBe(4);
    for (const name of blobStorageTables) expect(await db.table(name).count()).toBe(0);
    expect(await readSelectedBlob(hash, { db })).toBeUndefined();
  });

  it('distinguishes corrupt OPFS from read denial, proves alternate IDB, and selects explicitly', async () => {
    const options = fixture();
    const hash = await sha256Hex(bytes);
    options.dirs.set('blobs', new Map([[hash, new Blob([new Uint8Array(bytes.length)])]]));
    await options.db.blobs.add({ hash, bytes });
    await withRestoreObjects(async (scope) => {
      options.faults.get = new DOMException('', 'NotReadableError');
      await expect(scope.proveLocal(hash)).rejects.toMatchObject({ name: 'NotReadableError' });
      options.faults.get = undefined;
      expect(await scope.proveLocal(hash)).toBe(bytes.length);
      expect((await scope.proveLocalCandidate(hash))?.selection.kind).toBe('legacy-idb');
      expect(await readSelectedBlob(hash, options)).toBeUndefined();
      await options.db.blobCatalog.add({ hash, kind: 'legacy-opfs' });
      expect(await scope.proveLocal(hash)).toBe(bytes.length);
      expect(
        new Uint8Array((await (await readSelectedBlob(hash, options))?.arrayBuffer()) ?? []),
      ).toEqual(new Uint8Array(bytes.length));
      expect(await scope.selectProvenLocalForTesting(hash)).toBe(true);
    }, options);
    expect(await listSelectedHashes(options)).toEqual([hash]);
    expect(
      new Uint8Array((await (await readSelectedBlob(hash, options))?.arrayBuffer()) ?? []),
    ).toEqual(bytes);
    await options.db.blobs.delete(hash);
    expect(await readSelectedBlob(hash, options)).toBeNull();
    expect(options.dirs.get('blobs')?.has(hash)).toBe(true);
  });

  it.each(['legacy-idb', 'private'] as const)(
    'reads %s coherently when a publisher swaps the locator and deletes the old bytes',
    async (kind) => {
      const options = fixture();
      const { db } = options;
      const hash = await sha256Hex(bytes);
      const id = crypto.randomUUID();
      if (kind === 'legacy-idb') {
        await db.blobs.add({ hash, bytes });
        await db.blobCatalog.add({ hash, kind });
      } else {
        await db.restoreObjects.add({
          id,
          hash,
          backend: 'idb',
          state: 'verified',
          size: bytes.length,
          chunkCount: 2,
        });
        await db.blobChunks.bulkAdd([
          { objectId: id, offset: 0, index: 0, data: new Blob([bytes.subarray(0, 1)]) },
          { objectId: id, offset: 1, index: 1, data: new Blob([bytes.subarray(1)]) },
        ]);
        await db.blobCatalog.add({ hash, kind, objectId: id });
      }
      options.dirs.set('blobs', new Map([[hash, new Blob([bytes])]]));

      let swapped: Promise<void> | undefined;
      db.blobCatalog.hook('reading', (selection) => {
        if (!swapped) {
          // Queue the writer synchronously once the reader has seen the old
          // locator, but before it can start any separate payload transaction.
          const tx = db
            .backendDB()
            .transaction(['blobCatalog', 'blobs', 'restoreObjects', 'blobChunks'], 'readwrite');
          swapped = new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
          });
          tx.objectStore('blobCatalog').put({ hash, kind: 'legacy-opfs' });
          if (kind === 'legacy-idb') {
            tx.objectStore('blobs').delete(hash);
          } else {
            tx.objectStore('blobChunks').delete([id, 0]);
            tx.objectStore('blobChunks').delete([id, 1]);
            tx.objectStore('restoreObjects').delete(id);
          }
        }
        return selection;
      });

      const selected = await readSelectedBlob(hash, options);
      await swapped;
      expect(await selected?.arrayBuffer()).toEqual(bytes.buffer);
      expect(await db.blobCatalog.get(hash)).toEqual({ hash, kind: 'legacy-opfs' });
      expect(await db.blobs.count()).toBe(0);
      expect(await db.restoreObjects.count()).toBe(0);
      expect(await db.blobChunks.count()).toBe(0);
    },
  );

  it.each(['legacy-opfs', 'private'] as const)(
    're-resolves a missing %s selection after replacement and cleanup',
    async (kind) => {
      const options = fixture();
      const { db } = options;
      const hash = await sha256Hex(bytes);
      const oldId = crypto.randomUUID();
      const newId = crypto.randomUUID();
      const oldName = kind === 'private' ? oldId : hash;
      const oldDir = kind === 'private' ? PRIVATE_OPFS_DIRECTORY : 'blobs';
      const oldFiles = new Map([[oldName, new Blob([bytes])]]);
      options.dirs.set(oldDir, oldFiles);
      if (kind === 'private') {
        await db.restoreObjects.add({
          id: oldId,
          hash,
          backend: 'opfs',
          state: 'verified',
          size: bytes.length,
        });
        await db.blobCatalog.add({ hash, kind, objectId: oldId });
      } else {
        await db.blobCatalog.add({ hash, kind });
      }

      const probing = deferred();
      const resume = deferred();
      const getOpfsRoot = vi.fn(options.getOpfsRoot).mockImplementationOnce(async () => {
        probing.resolve();
        await resume.promise;
        expect(Dexie.currentTransaction).toBeNull();
        return options.getOpfsRoot();
      });
      const reading = readSelectedBlob(hash, { ...options, getOpfsRoot });
      await probing.promise;
      try {
        if (kind === 'private') {
          oldFiles.set(newId, new Blob([bytes]));
          await db.transaction('rw', [db.restoreObjects, db.blobCatalog], async () => {
            await db.restoreObjects.add({
              id: newId,
              hash,
              backend: 'opfs',
              state: 'verified',
              size: bytes.length,
            });
            await db.blobCatalog.put({ hash, kind: 'private', objectId: newId });
          });
          await withRestoreObjects(async (scope) => {
            expect(await scope.collectGarbage()).toEqual({ removed: 1, deferred: 0 });
          }, options);
        } else {
          await db.transaction('rw', [db.blobs, db.blobCatalog], async () => {
            await db.blobs.add({ hash, bytes });
            await db.blobCatalog.put({ hash, kind: 'legacy-idb' });
          });
          oldFiles.delete(oldName);
        }
      } finally {
        resume.resolve();
      }
      const selected = await reading;
      expect(await selected?.arrayBuffer()).toEqual(bytes.buffer);
      expect(getOpfsRoot).toHaveBeenCalledTimes(kind === 'private' ? 2 : 1);
      expect(oldFiles.has(oldName)).toBe(false);
    },
  );

  it('does not probe unverified private OPFS or retry operational read errors', async () => {
    const options = fixture();
    const hash = await sha256Hex(bytes);
    const id = crypto.randomUUID();
    const getOpfsRoot = vi.fn(options.getOpfsRoot);
    options.dirs.set(PRIVATE_OPFS_DIRECTORY, new Map([[id, new Blob([bytes])]]));
    await options.db.restoreObjects.add({
      id,
      hash,
      size: bytes.length,
      backend: 'opfs',
      state: 'sealed',
    });
    await options.db.blobCatalog.add({ hash, kind: 'private', objectId: id });
    expect(await readSelectedBlob(hash, { ...options, getOpfsRoot })).toBeNull();
    expect(getOpfsRoot).not.toHaveBeenCalled();

    await options.db.restoreObjects.update(id, { state: 'verified' });
    options.faults.get = new DOMException('', 'NotReadableError');
    await expect(readSelectedBlob(hash, { ...options, getOpfsRoot })).rejects.toBe(
      options.faults.get,
    );
    expect(getOpfsRoot).toHaveBeenCalledOnce();
    options.faults.get = undefined;
    options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.set(id, new Blob([bytes.subarray(0, 1)]));
    expect(await readSelectedBlob(hash, { ...options, getOpfsRoot })).toBeNull();
    expect(getOpfsRoot).toHaveBeenCalledTimes(2);
  });

  it('leaves a corrupt stored attempt unselected after reread, regardless of correct source', async () => {
    const options = { ...fixture(), retainAmbiguous: true };
    const hash = await sha256Hex(bytes);
    const canonical = new Blob([bytes]);
    options.dirs.set('blobs', new Map([[hash, canonical]]));
    options.faults.corrupt = true;
    await withRestoreObjects(async (scope) => {
      const target = await scope.openTarget(hash, bytes.length);
      expect((await options.db.restoreObjects.get(target.objectId))?.state).toBe('allocated');
      await target.writeAt(0, bytes);
      await expect(target.seal()).rejects.toThrow('failed SHA proof');
      await target.discard();
      expect(await scope.reproveOwnedObject(target.objectId)).toBeNull();
    }, options);
    expect((await options.db.restoreObjects.toArray())[0].state).toBe('sealed');
    expect(await readSelectedBlob(hash, options)).toBeUndefined();
    expect(options.dirs.get('blobs')?.get(hash)).toBe(canonical);
    expect(options.events).toContain(`read:${PRIVATE_OPFS_DIRECTORY}`);
  });

  it('uses bounded IDB Blob rows after explicit unsupported, re-proves, reads and detects missing chunks', async () => {
    const options = fixture();
    options.faults.open = new DOMException('', 'NotSupportedError');
    const limit = RESTORE_OBJECT_CHUNK_BYTES;
    const data = new Uint8Array(limit * 2 + 30).fill(23);
    const hash = await sha256Hex(data);
    await withRestoreObjects(async (scope) => {
      const target = await scope.openTarget(hash, data.length);
      expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.size).toBe(0);
      await expect(target.writeAt(0, data)).rejects.toThrow('Invalid restore object write');
      for (let i = 0; i < data.length; i += limit)
        await target.writeAt(i, data.subarray(i, i + limit));
      const rereadSizes: number[] = [];
      const arrayBuffer = Blob.prototype.arrayBuffer;
      const reread = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(function (
        this: Blob,
      ) {
        rereadSizes.push(this.size);
        return arrayBuffer.call(this);
      });
      try {
        await target.seal();
      } finally {
        reread.mockRestore();
      }
      expect(rereadSizes).toEqual([limit, limit, 30]);
      const chunks = await options.db.blobChunks.toArray();
      expect(chunks.map(({ data }) => data.size)).toEqual([limit, limit, 30]);
      expect(await readSelectedBlob(hash, options)).toBeUndefined();
      expect(await scope.selectObjectForTesting(target.objectId)).toBe(true);
      const selected = await readSelectedBlob(hash, options);
      expect(selected?.size).toBe(data.length);
      expect(await scope.proveLocal(hash)).toBe(data.length);
      await options.db.blobChunks.delete([target.objectId, 1]);
      expect(await readSelectedBlob(hash, options)).toBeNull();
      expect(await scope.proveLocal(hash)).toBeNull();
    }, options);
  });

  it('uses private sync OPFS without async writable, transfers only bounded copies and proves fresh bytes', async () => {
    const options = fixture();
    options.dirs.set('blobs', new Map([['canonical', new Blob([bytes])]]));
    options.faults.noAsync = true;
    const { port, commands, active } = fakeSyncWorker(options.getOpfsRoot);
    const limit = RESTORE_OBJECT_CHUNK_BYTES;
    const runnerBuffer = new Uint8Array(limit + 20).fill(67);
    const data = runnerBuffer.subarray(7, runnerBuffer.length - 4);
    const hash = await sha256Hex(data);
    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, data.length);
        await expect(target.writeAt(0, data)).rejects.toThrow('Invalid restore object write');
        await target.writeAt(0, data.subarray(0, limit));
        options.faults.syncWriteCount = 3; // The worker accounts for a short tail write.
        await target.writeAt(limit, data.subarray(limit));
        expect(runnerBuffer.byteLength).toBe(limit + 20);
        expect(runnerBuffer.every((value) => value === 67)).toBe(true);
        const proofReads = vi.spyOn(Blob.prototype, 'arrayBuffer');
        try {
          await target.seal();
          expect(proofReads.mock.contexts.map((blob) => (blob as Blob).size)).toEqual([limit, 9]);
        } finally {
          proofReads.mockRestore();
        }
        expect(await scope.listOwnedObjects()).toMatchObject([
          { id: target.objectId, backend: 'opfs', state: 'verified' },
        ]);
        expect(await options.db.blobChunks.count()).toBe(0);
        expect(commands.map(({ op }) => op)).toEqual(['open', 'write', 'write', 'seal']);
        expect(commands.every(({ id }) => id === target.objectId && id !== hash)).toBe(true);
        expect(
          commands.flatMap((msg) => (msg.op === 'write' ? [msg.buffer.byteLength] : [])),
        ).toEqual([limit, 9]);
        expect(active.max).toBe(1);
        expect(options.events).toEqual([
          ...Array.from({ length: 4 }, () => [
            `sync-open:${PRIVATE_OPFS_DIRECTORY}`,
            'sync-flush',
            'sync-close',
          ]).flat(),
          `read:${PRIVATE_OPFS_DIRECTORY}`,
        ]);
        expect(await readSelectedBlob(hash, options)).toBeUndefined();
      },
      { ...options, createPrivateOpfsWorker: () => port },
    );
    expect(port.terminate).toHaveBeenCalledOnce();
    expect(await options.db.restoreObjects.count()).toBe(0);
    expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.size).toBe(0);
    expect(options.dirs.get('blobs')?.size).toBe(1);
  });

  it('reports settled Safari connection loss with a fixed reason and reconstructs retry classification', async () => {
    const options = fixture();
    options.faults.noAsync = true;
    const { port, acks } = fakeSyncWorker(options.getOpfsRoot);
    const hash = await sha256Hex(bytes);
    let id = '';
    let failure: unknown;
    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        id = target.objectId;
        options.faults.syncFlush = new DOMException('Connection is lost', 'UnknownError');
        await target.writeAt(0, bytes).catch((error) => {
          failure = error;
        });
        expect(failure).toBeInstanceOf(DOMException);
        expect(failure).toMatchObject({ name: 'UnknownError', message: 'Connection is lost' });
        expect(isOpfsConnectionLost(failure)).toBe(true);
      },
      { ...options, createPrivateOpfsWorker: () => port },
    );
    const failed = acks.at(-1);
    expect(failed).toEqual({ id, seq: 2, result: 'failed', reason: 'connection-lost' });
    expect(failed).not.toHaveProperty('name');
    expect(failed).not.toHaveProperty('message');
    expect(JSON.stringify(acks)).not.toContain('Connection is lost');
    expect(await options.db.restoreObjects.count()).toBe(0);
    expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.size).toBe(0);
  });

  it('keeps connection loss with an uncertain close ambiguous and unsettled', async () => {
    const options = fixture();
    const id = crypto.randomUUID();
    options.dirs.set(PRIVATE_OPFS_DIRECTORY, new Map([[id, new Blob()]]));
    const { port, acks } = fakeSyncWorker(options.getOpfsRoot);
    const markUnsettled = vi.fn();
    const writer = await openPrivateOpfsSyncWriter(id, markUnsettled, () => port);
    if (!writer) throw new Error('Expected sync writer');
    options.faults.syncFlush = new DOMException('Connection is lost', 'UnknownError');
    options.faults.syncClose = new DOMException('Connection is lost', 'UnknownError');
    await expect(writer.writeAt(0, bytes)).rejects.toThrow('outcome is unknown');
    expect(markUnsettled).toHaveBeenCalledOnce();
    expect(acks.at(-1)).toEqual({ id, seq: 2, result: 'unsettled' });
    expect(acks.at(-1)).not.toHaveProperty('reason');
  });

  it('rejects non-opaque ids and oversized worker commands before touching OPFS', async () => {
    const options = fixture();
    const getDirectory = vi.fn(options.getOpfsRoot);
    const handle = createPrivateOpfsHandler({ getDirectory });
    const hash = await sha256Hex(bytes);
    await expect(handle({ seq: 1, id: hash, op: 'open' })).resolves.toMatchObject({
      result: 'failed',
    });
    expect(getDirectory).not.toHaveBeenCalled();
    const id = crypto.randomUUID();
    options.dirs.set(PRIVATE_OPFS_DIRECTORY, new Map([[id, new Blob()]]));
    await expect(handle({ seq: 1, id, op: 'open' })).resolves.toMatchObject({ result: 'ok' });
    getDirectory.mockClear();
    await expect(
      handle({
        seq: 2,
        id,
        op: 'write',
        offset: 0,
        buffer: new ArrayBuffer(RESTORE_OBJECT_CHUNK_BYTES + 1),
      }),
    ).resolves.toMatchObject({ result: 'failed' });
    expect(getDirectory).not.toHaveBeenCalled();
  });

  it.each(['missing', 'unsupported'])(
    'cleans the stub and uses IDB when sync access is %s',
    async (kind) => {
      const options = fixture();
      options.faults.open = new DOMException('', 'NotSupportedError');
      if (kind === 'missing') options.faults.noSync = true;
      else options.faults.syncOpen = new DOMException('', 'NotSupportedError');
      const { port, commands } = fakeSyncWorker(options.getOpfsRoot);
      const hash = await sha256Hex(bytes);
      await withRestoreObjects(
        async (scope) => {
          const target = await scope.openTarget(hash, bytes.length);
          expect(await options.db.restoreObjects.get(target.objectId)).toMatchObject({
            backend: 'idb',
          });
          expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.size).toBe(0);
          await target.writeAt(0, bytes);
          await target.seal();
          expect(await options.db.blobChunks.count()).toBe(1);
        },
        { ...options, createPrivateOpfsWorker: () => port },
      );
      expect(commands.map(({ op }) => op)).toEqual(['open']);
      expect(await options.db.blobChunks.count()).toBe(0);
      expect(await options.db.restoreObjects.count()).toBe(0);
    },
  );

  it.each(['open', 'write', 'seal'] as const)(
    'does not fall back or replay when a sync %s fails',
    async (op) => {
      const options = fixture();
      options.faults.noAsync = true;
      const { port, commands } = fakeSyncWorker(options.getOpfsRoot);
      const hash = await sha256Hex(bytes);
      const failure = new DOMException(
        '',
        op === 'seal' ? 'NotSupportedError' : 'QuotaExceededError',
      );
      await withRestoreObjects(
        async (scope) => {
          if (op === 'open') {
            options.faults.syncOpen = failure;
            await expect(scope.openTarget(hash, bytes.length)).rejects.toMatchObject({
              name: failure.name,
            });
            return;
          }
          const target = await scope.openTarget(hash, bytes.length);
          if (op === 'write') options.faults.syncFlush = failure;
          if (op === 'seal') {
            await target.writeAt(0, bytes);
            options.faults.syncFlush = failure;
          }
          await expect(
            op === 'write' ? target.writeAt(0, bytes) : target.seal(),
          ).rejects.toMatchObject({ name: failure.name });
          expect(options.events.at(-1)).toBe('sync-close');
          await expect(target.writeAt(0, bytes)).rejects.toThrow('Invalid restore object write');
          await target.discard();
        },
        { ...options, createPrivateOpfsWorker: () => port },
      );
      expect(commands.filter((command) => command.op === op)).toHaveLength(1);
      expect(await options.db.blobChunks.count()).toBe(0);
      expect(await options.db.restoreObjects.count()).toBe(0);
      expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.size).toBe(0);
    },
  );

  it('rejects corrupt sync-written bytes after seal and retains a durable owner only when opted in', async () => {
    const options = fixture();
    options.faults.noAsync = true;
    const { port } = fakeSyncWorker(options.getOpfsRoot);
    const hash = await sha256Hex(bytes);
    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        options.faults.corrupt = true;
        await target.writeAt(0, bytes);
        await expect(target.seal()).rejects.toThrow('failed SHA proof');
      },
      { ...options, retainAmbiguous: true, createPrivateOpfsWorker: () => port },
    );
    expect(await options.db.restoreObjects.toArray()).toMatchObject([
      { ownerId: options.ownerId, backend: 'opfs', state: 'sealed' },
    ]);
    expect(await options.db.blobCatalog.count()).toBe(0);
  });

  it('does not advance a proof after its OPFS root lookup outlives the scope', async () => {
    const options = fixture();
    const hash = await sha256Hex(bytes);
    const started = deferred();
    const resume = deferred();
    const getDirectoryHandle = vi.fn();
    let result: Promise<number | null> | undefined;
    const restore = withRestoreObjects(
      async (scope) => {
        result = scope.proveLocal(hash);
        void result.catch(() => {});
        await started.promise;
      },
      {
        ...options,
        getOpfsRoot: async () => {
          started.resolve();
          await resume.promise;
          return { getDirectoryHandle } as unknown as FileSystemDirectoryHandle;
        },
      },
    );
    await started.promise;
    // Let the callback return and revoke the scope while the lookup is pending.
    await new Promise<void>((resolve) => setImmediate(resolve));
    resume.resolve();
    await restore;
    await expect(result).rejects.toThrow('expired');
    expect(getDirectoryHandle).not.toHaveBeenCalled();
  });

  it('keeps reset blocked until an outstanding worker seal acknowledgement arrives', async () => {
    const options = fixture();
    options.faults.noAsync = true;
    const waiting = deferred();
    const delivered = deferred();
    const { port, commands } = fakeSyncWorker(options.getOpfsRoot, async (ack) => {
      if (ack.seq === 3) {
        waiting.resolve();
        await delivered.promise;
      }
    });
    const hash = await sha256Hex(bytes);
    let seal!: Promise<void>;
    const restore = withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        await target.writeAt(0, bytes);
        seal = target.seal();
        await waiting.promise;
        await expect(target.discard()).rejects.toThrow('already active');
      },
      { ...options, createPrivateOpfsWorker: () => port },
    );
    await waiting.promise;
    const work = vi.fn(async () => clearPrivateOpfsObjectsForReset(options));
    const reset = withBlobMutationLock(work, true, options.locks);
    expect(work).not.toHaveBeenCalled();
    expect(port.terminate).not.toHaveBeenCalled();
    delivered.resolve();
    await restore;
    await expect(seal).rejects.toThrow('expired');
    await reset;
    expect(work).toHaveBeenCalledOnce();
    expect(commands.map(({ op }) => op)).toEqual(['open', 'write', 'seal']);
  });

  it.each(['error', 'messageerror', 'wrong-ack', 'close-throws'] as const)(
    'fences reset and disposal after %s without a safe worker acknowledgement',
    async (fault) => {
      const options = fixture();
      options.faults.noAsync = true;
      const { port, commands } = fakeSyncWorker(options.getOpfsRoot, (ack, worker) => {
        if (ack.seq !== 2 || fault === 'close-throws') return;
        if (fault === 'error') worker.onerror?.call(worker as Worker, {} as ErrorEvent);
        if (fault === 'messageerror')
          worker.onmessageerror?.call(worker as Worker, {} as MessageEvent);
        if (fault === 'wrong-ack') ack.seq++;
      });
      const fenced = deferred();
      const hash = await sha256Hex(bytes);
      const restore = withRestoreObjects(
        async (scope) => {
          const target = await scope.openTarget(hash, bytes.length);
          if (fault === 'close-throws')
            options.faults.syncClose = new DOMException('', 'UnknownError');
          await expect(target.writeAt(0, bytes)).rejects.toThrow('outcome is unknown');
          await expect(target.discard()).rejects.toThrow('ownership is unsettled');
          await expect(scope.releaseOwnedObject(target.objectId)).rejects.toThrow(
            'ownership is unsettled',
          );
          fenced.resolve();
        },
        { ...options, createPrivateOpfsWorker: () => port },
      );
      const exited = vi.fn();
      void restore.then(exited, exited);
      await fenced.promise;
      const work = vi.fn(async () => clearPrivateOpfsObjectsForReset(options));
      void withBlobMutationLock(work, true, options.locks);
      expect(await options.db.restoreObjects.count()).toBe(1);
      expect(await options.db.blobChunks.count()).toBe(0);
      expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.size).toBe(1);
      expect(commands.map(({ op }) => op)).toEqual(['open', 'write']);
      expect(exited).not.toHaveBeenCalled();
      expect(work).not.toHaveBeenCalled();
    },
  );

  it('records IDB allocation directly without an OPFS root and cleans default session receipts', async () => {
    const db = freshDb();
    const getOpfsRoot = vi.fn(async () => {
      throw new DOMException('', 'NotSupportedError');
    });
    const options = { db, getOpfsRoot, locks: serialLocks() };
    const hash = await sha256Hex(bytes);
    await withRestoreObjects(async (scope) => {
      const target = await scope.openTarget(hash, bytes.length);
      expect(await db.restoreObjects.get(target.objectId)).toMatchObject({
        backend: 'idb',
        state: 'allocated',
      });
      await target.writeAt(0, bytes);
      await target.seal();
      expect(await scope.listOwnedObjects()).toMatchObject([{ state: 'verified' }]);
    }, options);
    expect(await db.restoreObjects.count()).toBe(0);
    expect(await db.blobChunks.count()).toBe(0);
    await clearPrivateOpfsObjectsForReset(options);
  });

  it('does not record an OPFS allocation when root lookup fails operationally', async () => {
    const options = fixture();
    const hash = await sha256Hex(bytes);
    await expect(
      withRestoreObjects((scope) => scope.openTarget(hash, bytes.length), {
        ...options,
        retainAmbiguous: true,
        getOpfsRoot: async () => {
          throw new DOMException('', 'NotAllowedError');
        },
      }),
    ).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(await options.db.restoreObjects.count()).toBe(0);
  });

  it('reaps an interrupted default owner on the next scope without touching a stable owner', async () => {
    const db = freshDb();
    const options = { db, getOpfsRoot: async () => null, locks: serialLocks() };
    const hash = await sha256Hex(bytes);
    let abandoned!: RestoreObjectRecord;
    await withRestoreObjects(async (scope) => {
      const target = await scope.openTarget(hash, bytes.length);
      await target.writeAt(0, bytes);
      await target.seal();
      [abandoned] = await scope.listOwnedObjects();
    }, options);
    await db.restoreObjects.put(abandoned);
    await db.restoreObjects.put({ ...abandoned, id: 'durable-object', ownerId: 'durable-session' });
    await db.blobChunks.add({
      objectId: abandoned.id,
      offset: 0,
      index: 0,
      data: new Blob([bytes]),
    });
    await withRestoreObjects(async () => {
      expect(await db.restoreObjects.get(abandoned.id)).toBeUndefined();
      expect(await db.blobChunks.count()).toBe(0);
    }, options);
    expect(await db.restoreObjects.toArray()).toMatchObject([{ ownerId: 'durable-session' }]);
  });

  it('does not fall back on quota, denial, or an unknown OPFS failure', async () => {
    const options = { ...fixture(), retainAmbiguous: true };
    const hash = await sha256Hex(bytes);
    for (const name of ['QuotaExceededError', 'NotAllowedError', 'UnknownError']) {
      options.faults.open = new DOMException('', name);
      await expect(
        withRestoreObjects((scope) => scope.openTarget(hash, bytes.length), options),
      ).rejects.toMatchObject({ name });
    }
    expect((await options.db.restoreObjects.toArray()).map(({ backend }) => backend)).toEqual([
      'opfs',
      'opfs',
      'opfs',
    ]);
    expect(await options.db.blobChunks.count()).toBe(0);
  });

  it('adopts a lost close acknowledgement only with a durable source validation receipt', async () => {
    const options = { ...fixture(), retainAmbiguous: true };
    const hash = await sha256Hex(bytes);
    let id = '';
    await withRestoreObjects(async (scope) => {
      const target = await scope.openTarget(hash, bytes.length);
      id = target.objectId;
      await target.writeAt(0, bytes);
      options.faults.close = async () => {
        expect((await options.db.restoreObjects.get(id))?.state).toBe('source-validated');
        throw new Error('lost acknowledgement');
      };
      await expect(target.seal()).rejects.toThrow('lost acknowledgement');
    }, options);
    await withRestoreObjects(
      async (scope) => {
        expect(await scope.listOwnedObjects()).toEqual([]);
        expect(await scope.reproveOwnedObject(id)).toBeNull();
      },
      { ...options, ownerId: 'other-session' },
    );
    await withRestoreObjects(async (scope) => {
      expect((await scope.listOwnedObjects())[0].state).toBe('source-validated');
      expect((await scope.reproveOwnedObject(id))?.state).toBe('verified');
      const unfinished = await scope.openTarget(hash, bytes.length);
      await unfinished.writeAt(0, bytes);
      // Simulate the expected bytes being present despite missing source receipt.
      options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.set(unfinished.objectId, new Blob([bytes]));
      await unfinished.discard();
      expect(await scope.reproveOwnedObject(unfinished.objectId)).toBeNull();
    }, options);
    expect(await listSelectedHashes(options)).toEqual([]);
  });

  it('does not garbage-collect an unowned private object referenced by a live receipt until receipt removal', async () => {
    const options = fixture();
    const hash = await sha256Hex(bytes);
    let id = '';
    await withRestoreObjects(async (scope) => {
      const target = await scope.openTarget(hash, bytes.length);
      id = target.objectId;
      await target.writeAt(0, bytes);
      await target.seal();
      await scope.selectObjectForTesting(id);
      await scope.releaseOwnedObject(id);
      await options.db.restoreReceipts.add({
        schemaVersion: 1,
        ownerId: 'session-b',
        hash,
        expectedSize: bytes.length,
        disposition: 'reused',
        provenSize: bytes.length,
        locator: { hash, kind: 'private', objectId: id },
      });
      await removeSelectedBlob(hash, options);
      expect(await scope.collectGarbage()).toEqual({ removed: 0, deferred: 0 });
      expect(await options.db.restoreObjects.get(id)).toBeDefined();
      expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.has(id)).toBe(true);
      await options.db.restoreReceipts.delete(['session-b', hash]);
      expect(await scope.collectGarbage()).toEqual({ removed: 1, deferred: 0 });
    }, options);
    expect(await options.db.restoreObjects.get(id)).toBeUndefined();
    expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.has(id)).toBe(false);
  });

  it('defers cleanup denied by OPFS and honors both owner and selection references', async () => {
    const options = fixture();
    const hash = await sha256Hex(bytes);
    let id = '';
    await withRestoreObjects(async (scope) => {
      const target = await scope.openTarget(hash, bytes.length);
      id = target.objectId;
      await target.writeAt(0, bytes);
      await target.seal();
      await scope.selectObjectForTesting(id);
      await removeSelectedBlob(hash, options);
      expect(await scope.collectGarbage()).toEqual({ removed: 0, deferred: 0 });
      expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.has(id)).toBe(true);
      await scope.selectObjectForTesting(id);
      await scope.releaseOwnedObject(id);
      expect(await scope.collectGarbage()).toEqual({ removed: 0, deferred: 0 });
      await removeSelectedBlob(hash, options);
      options.faults.remove = new DOMException('', 'NotAllowedError');
      expect(await scope.collectGarbage()).toEqual({ removed: 0, deferred: 1 });
      expect(await options.db.restoreObjects.get(id)).toBeDefined();
      options.faults.remove = undefined;
      expect(await scope.collectGarbage()).toEqual({ removed: 1, deferred: 0 });
    }, options);
    expect(await options.db.restoreObjects.get(id)).toBeUndefined();
    expect(options.dirs.get(PRIVATE_OPFS_DIRECTORY)?.has(id)).toBe(false);
  });

  it('drains an outstanding physical close before reset and fences concurrent and stale targets', async () => {
    const options = { ...fixture(), retainAmbiguous: true };
    const hash = await sha256Hex(bytes);
    const closeStarted = deferred();
    const closeContinue = deferred();
    options.faults.close = async () => {
      closeStarted.resolve();
      await closeContinue.promise;
    };
    let retired!: RestoreObjectTarget;
    let lateSeal!: Promise<void>;
    const restore = withRestoreObjects(async (scope) => {
      retired = await scope.openTarget(hash, bytes.length);
      await retired.writeAt(0, bytes);
      lateSeal = retired.seal();
      await closeStarted.promise;
      await expect(retired.discard()).rejects.toThrow('already active');
    }, options);
    await closeStarted.promise;
    let resetStarted = false;
    const reset = withBlobMutationLock(
      async () => {
        resetStarted = true;
        expect((await options.db.restoreObjects.get(retired.objectId))?.state).toBe(
          'source-validated',
        );
        await clearPrivateOpfsObjectsForReset(options);
        await clearV2(options.db);
      },
      true,
      options.locks,
    );
    await expect(retired.writeAt(0, bytes)).rejects.toThrow();
    expect(resetStarted).toBe(false);
    closeContinue.resolve();
    await restore;
    await expect(lateSeal).rejects.toThrow('expired');
    await reset;
    await expect(retired.discard()).rejects.toThrow('expired');
    expect(options.dirs.has(PRIVATE_OPFS_DIRECTORY)).toBe(false);
    expect(await options.db.restoreObjects.count()).toBe(0);
  });

  it('fails reset verification when the namespace remains or deletion is denied', async () => {
    const options = fixture();
    options.dirs.set(PRIVATE_OPFS_DIRECTORY, new Map([['orphan', new Blob([bytes])]]));
    options.dirs.set('blobs', new Map());
    options.faults.remove = new DOMException('', 'NotAllowedError');
    await expect(clearPrivateOpfsObjectsForReset(options)).rejects.toMatchObject({
      name: 'NotAllowedError',
    });
    options.faults.remove = undefined;
    options.faults.leaveNamespace = true;
    await expect(clearPrivateOpfsObjectsForReset(options)).rejects.toThrow('namespace remains');
    options.faults.leaveNamespace = false;
    await clearPrivateOpfsObjectsForReset(options);
    expect(options.dirs.has('blobs')).toBe(true); // Integration clears the legacy namespace separately.
  });

  it('serializes legacy operations locally but refuses restore without cross-context locks', async () => {
    const wait = deferred();
    const steps: string[] = [];
    const first = withBlobMutationLock(
      async () => {
        steps.push('first');
        await wait.promise;
        throw new Error('failed');
      },
      false,
      null,
    );
    const second = withBlobMutationLock(
      async () => {
        steps.push('second');
      },
      false,
      null,
    );
    await expect(
      withRestoreObjects(
        async () => {
          steps.push('restore');
        },
        { locks: null },
      ),
    ).rejects.toThrow('requires cross-context Web Locks');
    expect(steps).toEqual(['first']);
    wait.resolve();
    await expect(first).rejects.toThrow('failed');
    await second;
    expect(steps).toEqual(['first', 'second']);
  });
});
