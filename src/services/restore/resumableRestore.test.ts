// @vitest-environment node
import Dexie from 'dexie';
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blobStorageTables,
  createDb,
  type HipFolioDb,
  RESTORE_JOURNAL_KEY,
  RESTORE_JOURNAL_STATE_KEY,
} from '../../storage/db';
import { sha256Hex } from '../../storage/hash';
import { withBlobMutationLock } from '../../storage/restoreObjectCatalog';
import {
  PRIVATE_OPFS_DIRECTORY,
  RESTORE_OBJECT_CHUNK_BYTES,
} from '../../storage/restoreObjectPhysical';
import { readRestoreZipIndex } from '../bundleZipPreview';
import { restoreRangeSource } from './archive/ranges';
import { RestoreJournal } from './restoreJournal';
import { createExperimentalRestore } from './resumableRestore';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function serialLocks(): Pick<LockManager, 'request'> {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, options: LockOptions, callback: () => Promise<T>): Promise<T> {
      const result = (queues.get(name) ?? Promise.resolve()).then(() => {
        options.signal?.throwIfAborted();
        return callback();
      });
      queues.set(
        name,
        result.catch(() => undefined),
      );
      return result;
    },
  } as Pick<LockManager, 'request'>;
}

const databases: HipFolioDb[] = [];
const a = Uint8Array.of(1, 5, 6);
const b = Uint8Array.of(7, 2, 3);
const lost = () => new DOMException('Connection is lost', 'UnknownError');

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) await db.delete();
});

function storage() {
  const db = createDb(`resumable-restore-${crypto.randomUUID()}`);
  databases.push(db);
  return {
    db,
    locks: serialLocks(),
    getOpfsRoot: async (): Promise<FileSystemDirectoryHandle | null> => null,
    backoffsMs: [0, 0, 0] as const,
    random: () => 0.5,
  };
}

async function backup(
  parts = [a, b],
  options: {
    exportedAt?: number;
    alternatePaths?: boolean;
    omitBlobs?: boolean;
    embeddedCount?: number;
    legacyPdfId?: string;
  } = {},
) {
  const hashes = await Promise.all(parts.map(sha256Hex));
  const manifest = {
    schemaVersion: 1,
    exportedAt: options.exportedAt ?? 1,
    scope: 'full',
    pdfFiles: [...hashes, ...(options.legacyPdfId ? [options.legacyPdfId] : [])].map((id, i) => ({
      id,
      filename: `test-${i}.pdf`,
      pageCount: 1,
      byteSize: parts[i]?.length ?? 1,
      createdAt: 1,
    })),
  };
  const zip = zipSync(
    {
      'manifest.json': strToU8(JSON.stringify(manifest)),
      ...(options.omitBlobs
        ? {}
        : Object.fromEntries(
            hashes
              .slice(0, options.embeddedCount)
              .map((id, i) => [
                options.alternatePaths ? `blobs/${id.toUpperCase()}.bin` : `blobs/${id}.bin`,
                parts[i],
              ]),
          )),
    },
    { level: 0 },
  );
  return { file: new File([zip as Uint8Array<ArrayBuffer>], 'backup.gigbundle'), hashes, zip };
}

function opfs() {
  const dirs = new Map<string, Map<string, Blob>>([['blobs', new Map()]]);
  const writes: string[] = [];
  const proofs: string[] = [];
  const faults = {
    read: undefined as ((id: string) => void | Promise<void>) | undefined,
    close: undefined as ((id: string, bytes: Blob) => Promise<void>) | undefined,
    write: undefined as ((offset: number) => Promise<void>) | undefined,
  };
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
            async getFile() {
              await faults.read?.(id);
              proofs.push(id);
              return dir.get(id);
            },
            async createWritable() {
              writes.push(id);
              const parts: Blob[] = [];
              return {
                async write({
                  data,
                  position,
                }: {
                  data: Uint8Array<ArrayBuffer>;
                  position: number;
                }) {
                  await faults.write?.(position);
                  parts.push(new Blob([data]));
                },
                async close() {
                  const bytes = new Blob(parts);
                  dir.set(id, bytes);
                  await faults.close?.(id, bytes);
                },
                async abort() {},
              };
            },
          };
        },
        async removeEntry(id: string) {
          dir.delete(id);
        },
      };
    },
  } as unknown as FileSystemDirectoryHandle;
  return { dirs, proofs, writes, faults, getOpfsRoot: async () => root };
}

async function journalSnapshot(db: HipFolioDb) {
  return Promise.all(blobStorageTables.map((name) => db.table(name).toArray()));
}

describe('resumable restore journal', () => {
  it('keeps accepted identity, receipts and bounded private chunks across Dexie reopen without publishing', async () => {
    const options = storage();
    let restore = createExperimentalRestore(options);
    const large = new Uint8Array(RESTORE_OBJECT_CHUNK_BYTES + 12).fill(5);
    const { file, hashes } = await backup([large, b]);
    expect(await restore.prepareExperimentalRestore(file)).toEqual({
      phase: 'prepared',
      verified: 0,
      total: 2,
      written: 0,
      reused: 0,
    });
    const row = await options.db.restoreJournal.get(RESTORE_JOURNAL_KEY);
    if (row?.key !== RESTORE_JOURNAL_KEY) throw new Error('Missing journal payload');
    expect(row.identity).toMatchObject({ version: 1, size: file.size });
    expect(row.manifest.pdfFiles.map(({ id }) => id)).toEqual(hashes);
    expect(row).not.toHaveProperty('file');
    expect(await restore.resumeExperimentalRestore()).toMatchObject({
      phase: 'needs-source',
      verified: 0,
    });
    expect(await restore.resumeExperimentalRestore(file)).toEqual({
      phase: 'objects-ready',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
    });
    const before = await journalSnapshot(options.db);
    expect((await options.db.blobChunks.toArray()).map(({ data }) => data.size)).toHaveLength(3);
    expect(await options.db.blobCatalog.count()).toBe(0);
    expect(await options.db.pdfFiles.count()).toBe(0);
    expect(await options.db.blobs.count()).toBe(0);

    options.db.close();
    const reopened = createDb(options.db.name);
    try {
      restore = createExperimentalRestore({ ...options, db: reopened });
      expect(await restore.resumeExperimentalRestore()).toMatchObject({
        phase: 'objects-ready',
        verified: 2,
      });
      expect(await journalSnapshot(reopened)).toEqual(before);
      const object = (await reopened.restoreObjects.toArray()).find(
        ({ hash }) => hash === hashes[0],
      );
      if (!object) throw new Error('Expected a durable object locator');
      await reopened.blobChunks.delete([object.id, 0]);
      expect(await restore.resumeExperimentalRestore()).toMatchObject({
        phase: 'needs-source',
        verified: 1,
      });
      expect(await restore.resumeExperimentalRestore(file)).toMatchObject({
        phase: 'objects-ready',
        verified: 2,
      });
    } finally {
      reopened.close();
    }
  });

  it('resumes a mixed bundle without reselection using the proven size of a manifest-only duplicate', async () => {
    const options = storage();
    const { db } = options;
    const {
      file,
      hashes: [embedded, manifestOnly],
    } = await backup([a, b], { embeddedCount: 1 });
    await db.blobs.bulkAdd([
      { hash: embedded, bytes: a },
      { hash: manifestOnly, bytes: b },
    ]);
    const restore = createExperimentalRestore(options);
    await restore.prepareExperimentalRestore(file);
    const ready = {
      phase: 'objects-ready',
      verified: 2,
      total: 2,
      written: 0,
      reused: 2,
    };
    expect(await restore.resumeExperimentalRestore()).toEqual(ready);
    expect(await db.restoreReceipts.toArray()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hash: embedded, disposition: 'reused', expectedSize: a.length }),
        expect.objectContaining({
          hash: manifestOnly,
          disposition: 'reused',
          expectedSize: null,
          provenSize: b.length,
          locator: { hash: manifestOnly, kind: 'legacy-idb' },
        }),
      ]),
    );
    db.close({ disableAutoOpen: false });
    const restarted = createExperimentalRestore(options);
    expect(await restarted.getExperimentalRestoreStatus()).toEqual(ready);
    expect(await restarted.resumeExperimentalRestore()).toEqual(ready);
    expect(await db.restoreObjects.count()).toBe(0);
  });

  it.each([false, true])('records a legacy PDF ID as missing (mixed bundle: %s)', async (mixed) => {
    const options = storage();
    const restore = createExperimentalRestore(options);
    const legacyPdfId = 'Legacy-PDF-ID';
    const {
      file,
      hashes: [hash],
    } = await backup([a], { omitBlobs: !mixed, legacyPdfId });
    // Even a local record keyed by a legacy ID cannot satisfy a content-hash proof.
    await options.db.blobs.bulkAdd([
      { hash, bytes: a },
      { hash: legacyPdfId, bytes: b },
    ]);
    await restore.prepareExperimentalRestore(file);
    const ready = {
      phase: 'objects-ready',
      verified: Number(mixed),
      total: 2,
      written: 0,
      reused: Number(mixed),
    };
    expect(await restore.resumeExperimentalRestore()).toEqual(ready);
    expect(await options.db.restoreReceipts.toArray()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hash: legacyPdfId, disposition: 'missing', expectedSize: null }),
      ]),
    );
    expect(await createExperimentalRestore(options).resumeExperimentalRestore()).toEqual(ready);
  });

  it('rejects size, manifest bytes, and descriptor changes without modifying a partial journal', async () => {
    const options = storage();
    const restore = createExperimentalRestore(options);
    const original = await backup();
    await options.db.blobs.add({ hash: original.hashes[0], bytes: a });
    await restore.prepareExperimentalRestore(original.file);
    expect(await restore.resumeExperimentalRestore()).toMatchObject({
      phase: 'needs-source',
      verified: 1,
    });
    const before = await journalSnapshot(options.db);
    for (const mismatch of [
      new File([], 'backup.gigbundle'),
      (await backup([a, b], { exportedAt: 2 })).file,
      (await backup([a, b], { alternatePaths: true })).file,
    ]) {
      await expect(restore.resumeExperimentalRestore(mismatch)).rejects.toMatchObject({
        code: 'wrong-backup',
      });
      expect(await journalSnapshot(options.db)).toEqual(before);
    }
    expect((await options.db.restoreReceipts.toArray())[0]).toMatchObject({
      disposition: 'reused',
      expectedSize: a.length,
      locator: { kind: 'legacy-idb', hash: original.hashes[0] },
    });
  });

  it('recovers committed OPFS seal and committed receipt with lost acknowledgements, without replay', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const restore = createExperimentalRestore(options);
    let missed = false;
    fs.faults.close = async () => {
      if (!missed) {
        missed = true;
        throw lost();
      }
    };
    const original = RestoreJournal.prototype.checkpoint;
    let missedReceipt = false;
    vi.spyOn(RestoreJournal.prototype, 'checkpoint').mockImplementation(async function (
      this: RestoreJournal,
      owner,
      hash,
      receipt,
    ) {
      await original.call(this, owner, hash, receipt);
      if (!missedReceipt) {
        missedReceipt = true;
        throw new Dexie.AbortError();
      }
    });
    const { file } = await backup([a]);
    await restore.prepareExperimentalRestore(file);
    expect(await restore.resumeExperimentalRestore(file)).toMatchObject({
      phase: 'objects-ready',
      verified: 1,
    });
    expect(missedReceipt).toBe(true);
    expect(fs.writes).toHaveLength(1);
    expect(await options.db.blobChunks.count()).toBe(0);
    expect(await createExperimentalRestore(options).resumeExperimentalRestore()).toMatchObject({
      phase: 'objects-ready',
      verified: 1,
    });
    expect(fs.writes).toHaveLength(1);
  });

  it('processes unfinished PDFs before completed proofs after pause, then releases only its owner on start over', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const restore = createExperimentalRestore(options);
    const { file, hashes } = await backup();
    const controller = new AbortController();
    const entered = deferred();
    const release = deferred();
    fs.faults.close = async (_id, bytes) => {
      if (new Uint8Array(await bytes.arrayBuffer())[0] === b[0]) {
        entered.resolve();
        await release.promise;
      }
    };
    await restore.prepareExperimentalRestore(file);
    const run = restore.resumeExperimentalRestore(file, controller.signal);
    await entered.promise;
    controller.abort();
    const result = vi.fn();
    void run.then(result);
    await expect(restore.startOverExperimentalRestore()).rejects.toMatchObject({ code: 'busy' });
    expect(result).not.toHaveBeenCalled();
    const other = createExperimentalRestore(options);
    let acquired = false;
    const lock = withBlobMutationLock(
      async () => {
        acquired = true;
      },
      true,
      options.locks,
    );
    expect(acquired).toBe(false);
    release.resolve();
    expect(await run).toMatchObject({ phase: 'paused', verified: 1 });
    await lock;
    const before = await options.db.restoreObjects.toArray();
    expect(before.find(({ hash }) => hash === hashes[1])?.state).toBe('source-validated');
    fs.proofs.length = 0;
    expect(await other.resumeExperimentalRestore()).toMatchObject({
      phase: 'objects-ready',
      verified: 2,
    });
    expect(fs.proofs).toEqual(
      [...hashes].reverse().map((hash) => before.find((row) => row.hash === hash)?.id),
    );
    expect(fs.writes).toHaveLength(2);

    await options.db.blobs.put({ hash: hashes[0], bytes: a });
    await options.db.restoreObjects.add({
      id: 'unrelated',
      ownerId: 'other',
      hash: hashes[0],
      state: 'allocated',
      size: 3,
      backend: 'idb',
    });
    await other.startOverExperimentalRestore();
    expect(await other.getExperimentalRestoreStatus()).toBeNull();
    expect(await options.db.restoreReceipts.count()).toBe(0);
    expect(fs.dirs.get(PRIVATE_OPFS_DIRECTORY)?.size).toBe(0);
    expect(await options.db.blobs.count()).toBe(1);
    expect(await options.db.restoreObjects.toCollection().primaryKeys()).toEqual(['unrelated']);
    await other.prepareExperimentalRestore(file);
    await expect(restore.startOverExperimentalRestore()).rejects.toMatchObject({
      code: 'session-changed',
    });
    expect(await other.getExperimentalRestoreStatus()).toMatchObject({ phase: 'prepared' });
  });

  it('requests the file after the whole receipt-less pass without touching a stalled completed proof', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const restore = createExperimentalRestore(options);
    const c = Uint8Array.of(10, 11, 12);
    const { file, hashes } = await backup([a, b, c]);
    await restore.prepareExperimentalRestore(file);
    fs.faults.write = async () => {
      if (fs.writes.length === 2) throw new DOMException('Full', 'QuotaExceededError');
    };
    expect(await restore.resumeExperimentalRestore(file)).toMatchObject({
      phase: 'paused',
      verified: 1,
    });
    // The second item still needs its source, but the third can be recovered
    // without it. The first item's previously completed proof would hang.
    await options.db.blobs.add({ hash: hashes[2], bytes: c });
    const release = deferred();
    const read = vi.fn(async (id: string) => {
      if (id === fs.writes[0]) await release.promise;
    });
    fs.faults.read = read;
    const result = vi.fn();
    const run = createExperimentalRestore(options).resumeExperimentalRestore();
    void run.then(result);
    try {
      await vi.waitFor(() =>
        expect(result).toHaveBeenCalledWith({
          phase: 'needs-source',
          verified: 2,
          total: 3,
          written: 1,
          reused: 1,
        }),
      );
      expect(read).not.toHaveBeenCalledWith(fs.writes[0]);
      expect(await options.db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY)).toMatchObject({
        phase: 'needs-source',
      });
    } finally {
      release.resolve();
      await run;
    }
  });

  it.each([false, true])(
    'requires reopen for a silent write (pause requested: %s)',
    async (pause) => {
      const fs = opfs();
      const options = { ...storage(), ...fs };
      const restore = createExperimentalRestore(options);
      const { file } = await backup([a]);
      const entered = deferred();
      const release = deferred();
      fs.faults.write = async () => {
        entered.resolve();
        await release.promise;
      };
      fs.faults.close = vi.fn(async () => {});
      await restore.prepareExperimentalRestore(file);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const controller = new AbortController();
      const run = restore.resumeExperimentalRestore(file, controller.signal);
      await entered.promise;
      if (pause) {
        controller.abort();
        const result = vi.fn();
        void run.then(result);
        await expect(restore.startOverExperimentalRestore()).rejects.toMatchObject({
          code: 'busy',
        });
        expect(result).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await run).toMatchObject({ phase: 'needs-reopen', verified: 0 });
      await expect(restore.startOverExperimentalRestore()).rejects.toMatchObject({
        code: 'needs-reopen',
      });
      expect(await restore.getExperimentalRestoreStatus()).toMatchObject({ phase: 'needs-reopen' });
      let acquired = false;
      const lock = withBlobMutationLock(
        async () => {
          acquired = true;
        },
        true,
        options.locks,
      );
      await Promise.resolve();
      expect(acquired).toBe(false);
      release.resolve();
      await lock;
      vi.useRealTimers();
      expect(fs.faults.close).not.toHaveBeenCalled();
      expect(await options.db.restoreReceipts.count()).toBe(0);
      const reopened = createExperimentalRestore(options);
      expect(await reopened.resumeExperimentalRestore()).toMatchObject({
        phase: 'needs-source',
        verified: 0,
      });
    },
  );

  it('spends all three attempts on a recurring write failure despite a successful prefix', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const restore = createExperimentalRestore(options);
    const { file } = await backup([new Uint8Array(RESTORE_OBJECT_CHUNK_BYTES + 12).fill(5)]);
    await restore.prepareExperimentalRestore(file);
    const write = vi.fn(async (offset: number) => {
      if (offset > 0) throw lost();
    });
    fs.faults.write = write;

    expect(await restore.resumeExperimentalRestore(file)).toMatchObject({
      phase: 'paused',
      verified: 0,
    });
    expect(write.mock.calls.flat()).toEqual(
      Array.from({ length: 4 }, () => [0, RESTORE_OBJECT_CHUNK_BYTES]).flat(),
    );
    expect(await options.db.restoreReceipts.count()).toBe(0);
  });

  it.each([false, true])(
    'retries the exact failed payload range before replay (persistent: %s)',
    async (persistent) => {
      const fs = opfs();
      const restore = createExperimentalRestore({ ...storage(), ...fs });
      const { file, zip } = await backup([new Uint8Array(RESTORE_OBJECT_CHUNK_BYTES + 12).fill(5)]);
      const index = await readRestoreZipIndex(restoreRangeSource(zip));
      const payload = index.find((entry) => entry.name.startsWith('blobs/'));
      if (!payload) throw new Error('Expected a payload entry');
      await restore.prepareExperimentalRestore(file);
      const slice = file.slice.bind(file);
      const start = payload.dataOffset + RESTORE_OBJECT_CHUNK_BYTES;
      let reads = 0;
      vi.spyOn(file, 'slice').mockImplementation((from, end) => {
        const blob = slice(from, end);
        if (from === start && end === start + 12 && (++reads === 1 || persistent)) {
          vi.spyOn(blob, 'arrayBuffer').mockRejectedValue(new DOMException('', 'NotReadableError'));
        }
        return blob;
      });
      const write = vi.fn(async (_offset: number) => {});
      fs.faults.write = write;
      expect(await restore.resumeExperimentalRestore(file)).toMatchObject(
        persistent
          ? { phase: 'needs-source', verified: 0 }
          : { phase: 'objects-ready', verified: 1 },
      );
      expect(reads).toBe(persistent ? 4 : 2);
      expect(fs.writes).toHaveLength(1);
      expect(write.mock.calls.flat()).toEqual(persistent ? [0] : [0, RESTORE_OBJECT_CHUNK_BYTES]);
    },
  );

  it('does not mistake accepted identity for a payload proof or adopt an unvalidated attempt', async () => {
    const options = storage();
    const restore = createExperimentalRestore(options);
    const { file, zip, hashes } = await backup([a]);
    await restore.prepareExperimentalRestore(file);
    const index = await readRestoreZipIndex(restoreRangeSource(zip));
    const payload = index.find((entry) => entry.name.startsWith('blobs/'));
    if (!payload) throw new Error('Expected a payload entry');
    zip[payload.dataOffset] ^= 1;
    const unchangedIndex = new File([zip as Uint8Array<ArrayBuffer>], file.name);
    expect(await restore.resumeExperimentalRestore(unchangedIndex)).toMatchObject({
      phase: 'paused',
      verified: 0,
    });
    const attempt = (await options.db.restoreObjects.toArray())[0];
    expect(attempt.state).toBe('allocated');
    // Even correct stored bytes cannot substitute for a durable archive source proof.
    await options.db.blobChunks.put({
      objectId: attempt.id,
      index: 0,
      offset: 0,
      data: new Blob([a]),
    });
    await options.db.restoreObjects.update(attempt.id, { chunkCount: 1 });
    expect(await createExperimentalRestore(options).resumeExperimentalRestore()).toMatchObject({
      phase: 'needs-source',
      verified: 0,
    });
    expect(await options.db.restoreReceipts.count()).toBe(0);
    expect(await options.db.restoreJournal.get(RESTORE_JOURNAL_KEY)).toMatchObject({
      embedded: [{ hash: hashes[0] }],
    });
  });

  it('reopens after a recognized IDB disconnect and reconciles the receipt before proceeding', async () => {
    const options = storage();
    const restore = createExperimentalRestore(options);
    const { file } = await backup([a]);
    await restore.prepareExperimentalRestore(file);
    const readReceipt = RestoreJournal.prototype.receipt;
    const spy = vi
      .spyOn(RestoreJournal.prototype, 'receipt')
      .mockRejectedValueOnce(new Dexie.DatabaseClosedError())
      .mockImplementation(readReceipt);
    const reopen = vi.spyOn(options.db, 'reopenForMetadataRecovery');
    expect(await restore.resumeExperimentalRestore(file)).toMatchObject({
      phase: 'objects-ready',
      verified: 1,
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(await options.db.restoreObjects.count()).toBe(1);
  });

  it('does not interpret a denied proof as mismatch, and metadata-only checks presence without hashing', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const restore = createExperimentalRestore(options);
    const { file, hashes } = await backup([a]);
    const unreadable = new Blob([b as Uint8Array<ArrayBuffer>]);
    const readBytes = vi.spyOn(unreadable, 'slice').mockImplementation(() => {
      throw new Error('Do not inspect presence bytes');
    });
    fs.dirs.get('blobs')?.set(hashes[0], unreadable);
    fs.faults.read = () => {
      throw new DOMException('Private path', 'NotAllowedError');
    };
    await restore.prepareExperimentalRestore(file);
    expect(await restore.resumeExperimentalRestore(file)).toMatchObject({
      phase: 'paused',
      verified: 0,
    });
    expect(fs.writes).toHaveLength(0);
    await restore.startOverExperimentalRestore();
    fs.faults.read = undefined;
    await restore.prepareExperimentalRestore((await backup([a, b], { omitBlobs: true })).file);
    expect(await restore.resumeExperimentalRestore()).toEqual({
      phase: 'objects-ready',
      verified: 0,
      total: 2,
      written: 0,
      reused: 0,
    });
    const receipts = await options.db.restoreReceipts.toArray();
    expect(receipts.map(({ disposition }) => disposition).sort()).toEqual(['missing', 'present']);
    expect(readBytes).not.toHaveBeenCalled();
  });

  it('prevents new initiation in rollback mode while allowing an existing session to resume and be dismissed', async () => {
    const options = storage();
    const qa = createExperimentalRestore({ ...options, restoreLabMode: 'qa' });
    const rollback = createExperimentalRestore({ ...options, restoreLabMode: 'rollback' });
    const { file } = await backup();
    await expect(rollback.prepareExperimentalRestore(file)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(await rollback.getExperimentalRestoreStatus()).toBeNull();

    await qa.prepareExperimentalRestore(file);
    expect(await rollback.getExperimentalRestoreStatus()).toMatchObject({
      phase: 'prepared',
      written: 0,
      reused: 0,
    });
    expect(await rollback.resumeExperimentalRestore(file)).toEqual({
      phase: 'objects-ready',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
    });
    await rollback.startOverExperimentalRestore();
    expect(await rollback.getExperimentalRestoreStatus()).toBeNull();
    expect(await qa.getExperimentalRestoreStatus()).toBeNull();
  });

  it('disables all coordinator actions when the restore lab is not part of the build', async () => {
    const options = storage();
    const production = createExperimentalRestore({ ...options, restoreLabMode: null });
    const { file } = await backup();
    await expect(production.prepareExperimentalRestore(file)).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(production.getExperimentalRestoreStatus()).rejects.toMatchObject({
      code: 'unavailable',
    });
  });
});
