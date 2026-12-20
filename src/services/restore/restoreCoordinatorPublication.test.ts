// @vitest-environment node
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  type HipFolioDb,
  libraryBank,
  RESTORE_JOURNAL_KEY,
  RESTORE_JOURNAL_STATE_KEY,
} from '../../storage/db';
import { sha256Hex } from '../../storage/hash';
import { withLibrary } from '../../storage/libraryRepository';
import { readSelectedBlob } from '../../storage/restoreObjectCatalog';
import { readRestoreCommit } from './metadata/restorePublication';
import { RestoreJournal } from './restoreJournal';
import { createExperimentalRestore } from './resumableRestore';

const hydrateAppState = vi.hoisted(() => vi.fn());
vi.mock('../../state/appState', () => ({ hydrateAppState }));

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

const databases: HipFolioDb[] = [];
const a = Uint8Array.of(1, 5, 6);
const b = Uint8Array.of(7, 2, 3);

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) await db.delete();
});

function storage() {
  const db = createDb(`restore-coordinator-${crypto.randomUUID()}`);
  databases.push(db);
  return {
    db,
    locks: serialLocks(),
    getOpfsRoot: async (): Promise<FileSystemDirectoryHandle | null> => null,
    backoffsMs: [0, 0, 0] as const,
    random: () => 0.5,
  };
}

function opfs() {
  const dirs = new Map<string, Map<string, Blob>>([['blobs', new Map()]]);
  const proofs: string[] = [];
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
              proofs.push(id);
              return dir.get(id);
            },
            async createWritable() {
              const parts: Blob[] = [];
              return {
                async write({ data }: { data: Uint8Array<ArrayBuffer>; position: number }) {
                  parts.push(new Blob([data]));
                },
                async close() {
                  dir.set(id, new Blob(parts));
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
  return { dirs, proofs, getOpfsRoot: async () => root };
}

async function backup(
  parts: Uint8Array[] = [a, b],
  options: {
    omitBlobs?: boolean;
    exportedAt?: number;
    projects?: Array<{ id: string; name: string; color: string; updatedAt: number }>;
  } = {},
) {
  const hashes = await Promise.all(parts.map(sha256Hex));
  const manifest = {
    schemaVersion: 1,
    exportedAt: options.exportedAt ?? 1,
    scope: 'full',
    projects: options.projects ?? [],
    pdfFiles: hashes.map((id, i) => ({
      id,
      filename: `test-${i}.pdf`,
      pageCount: 1,
      byteSize: parts[i].length,
      createdAt: 1,
    })),
  };
  const zip = zipSync(
    {
      'manifest.json': strToU8(JSON.stringify(manifest)),
      ...(options.omitBlobs
        ? {}
        : Object.fromEntries(hashes.map((id, i) => [`blobs/${id}.bin`, parts[i]]))),
    },
    { level: 0 },
  );
  return {
    file: new File([zip as Uint8Array<ArrayBuffer>], 'backup.gigbundle'),
    hashes,
  };
}

async function ready(options: ReturnType<typeof storage>) {
  const { file, hashes } = await backup();
  const restore = createExperimentalRestore(options);
  await restore.prepareExperimentalRestore(file);
  expect(await restore.resumeExperimentalRestore(file, new AbortController().signal)).toMatchObject(
    {
      phase: 'objects-ready',
      verified: 2,
    },
  );
  return { file, hashes, restore };
}

async function ownerId(db: HipFolioDb): Promise<string> {
  const row = await db.restoreJournal.get(RESTORE_JOURNAL_KEY);
  if (row?.key !== RESTORE_JOURNAL_KEY) throw new Error('Missing restore journal');
  return row.ownerId;
}

describe('experimental restore publication coordinator', () => {
  beforeEach(() => {
    hydrateAppState.mockReset();
    hydrateAppState.mockResolvedValue(undefined);
  });

  it('finishes from local data with reproof, publishes once, and never reruns binaries afterwards', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const { restore, hashes } = await ready(options);
    const id = await ownerId(options.db);
    expect(await readRestoreCommit(options.db, id)).toBeUndefined();
    expect(
      await withLibrary(options.db, 'r', ['blobCatalog'], ({ blobCatalog }) => blobCatalog.count()),
    ).toBe(0);

    const proofsBefore = fs.proofs.length;
    const restarted = createExperimentalRestore(options);
    const finished = await restarted.finishExperimentalRestore();
    expect(finished).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(fs.proofs.length).toBeGreaterThan(proofsBefore);
    expect(hydrateAppState).toHaveBeenCalledTimes(1);
    expect(await options.db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY)).toMatchObject({
      phase: 'published',
    });
    expect(await readRestoreCommit(options.db, id)).toMatchObject({ ownerId: id, missing: 0 });
    expect(
      await withLibrary(options.db, 'r', ['pdfFiles'], ({ pdfFiles }) => pdfFiles.toArray()),
    ).toHaveLength(2);
    expect(
      await withLibrary(options.db, 'r', ['blobCatalog'], ({ blobCatalog }) =>
        blobCatalog.toArray(),
      ),
    ).toHaveLength(2);

    const proofsAfter = fs.proofs.length;
    const checkpoint = vi.spyOn(RestoreJournal.prototype, 'checkpoint');
    expect(await restarted.finishExperimentalRestore()).toEqual(finished);
    expect(await restarted.resumeExperimentalRestore()).toEqual(finished);
    expect(await restarted.refreshExperimentalRestore()).toEqual(finished);
    expect(fs.proofs).toHaveLength(proofsAfter);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(hydrateAppState).toHaveBeenCalledTimes(2);
    expect(await restarted.getExperimentalRestoreStatus()).toEqual(finished);
    // The original coordinator never observed hydration in this page context.
    expect(await restore.getExperimentalRestoreStatus()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(hashes).toHaveLength(2);
  });

  it('surfaces failed hydration as refresh-pending and retries only hydrateAppState', async () => {
    hydrateAppState
      .mockRejectedValueOnce(new Error('hydration failed'))
      .mockResolvedValue(undefined);
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const { restore } = await ready(options);
    const id = await ownerId(options.db);

    expect(await restore.finishExperimentalRestore()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(await readRestoreCommit(options.db, id)).toMatchObject({ ownerId: id });
    expect(await restore.getExperimentalRestoreStatus()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });

    const proofs = fs.proofs.length;
    const checkpoint = vi.spyOn(RestoreJournal.prototype, 'checkpoint');
    expect(await restore.finishExperimentalRestore()).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(hydrateAppState).toHaveBeenCalledTimes(2);
    expect(fs.proofs).toHaveLength(proofs);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await restore.getExperimentalRestoreStatus()).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
  });

  it('invalidates a staged prefix and replaces its locator when reproof changes a receipt', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const { file, hashes } = await backup([a]);
    const [hash] = hashes;
    await options.db.blobs.add({ hash, bytes: a });
    const restore = createExperimentalRestore(options);
    await restore.prepareExperimentalRestore(file);
    expect(await restore.resumeExperimentalRestore()).toMatchObject({
      phase: 'objects-ready',
      verified: 1,
    });
    const id = await ownerId(options.db);

    // Pause after both staging batches (pdfFiles + blobCatalog) are durable,
    // just before the publication commit transaction reads the journal.
    const originalAssert = RestoreJournal.prototype.assertPublicationOwner;
    const staged = deferred();
    const gate = deferred();
    let calls = 0;
    const assertSpy = vi
      .spyOn(RestoreJournal.prototype, 'assertPublicationOwner')
      .mockImplementation(async function (this: RestoreJournal, ownerId) {
        const result = await originalAssert.call(this, ownerId);
        calls++;
        if (calls === 6) {
          staged.resolve();
          await gate.promise;
        }
        return result;
      });
    const controller = new AbortController();
    const running = restore.finishExperimentalRestore(controller.signal);
    await staged.promise;
    controller.abort();
    gate.resolve();
    expect(await running).toMatchObject({ phase: 'paused' });
    assertSpy.mockRestore();
    const pausedStage = await options.db.restoreStage.get('stage');
    expect(pausedStage).toMatchObject({ ownerId: id });
    expect(pausedStage?.next).toBe(pausedStage?.total);
    expect(await libraryBank(options.db, 'B').blobCatalog.get(hash)).toEqual({
      hash,
      kind: 'legacy-idb',
    });

    // Replace the staged legacy-IDB locator with a different proven local source.
    await options.db.blobs.delete(hash);
    fs.dirs.get('blobs')?.set(hash, new Blob([a as Uint8Array<ArrayBuffer>]));
    const checkpoint = vi.spyOn(RestoreJournal.prototype, 'checkpoint');
    expect(await restore.finishExperimentalRestore()).toEqual({
      phase: 'published',
      verified: 1,
      total: 1,
      written: 0,
      reused: 1,
      missing: 0,
    });
    expect(checkpoint).toHaveBeenCalled();
    expect(await options.db.restoreStage.count()).toBe(0);
    expect(await options.db.restoreReceipts.get([id, hash])).toMatchObject({
      disposition: 'reused',
      locator: { hash, kind: 'legacy-opfs' },
    });
    expect(
      await withLibrary(options.db, 'r', ['blobCatalog'], ({ blobCatalog }) =>
        blobCatalog.get(hash),
      ),
    ).toEqual({ hash, kind: 'legacy-opfs' });
  });

  it('fails closed on inconsistent durable commits without replaying restore work', async () => {
    const scenarios: Array<[string, (db: HipFolioDb, id: string) => Promise<void>]> = [
      [
        'commit fence mismatch',
        async (db, id) => {
          const commit = await readRestoreCommit(db, id);
          if (!commit) throw new Error('Missing commit');
          await db.restoreCommits.put({ ...commit, fence: crypto.randomUUID() });
        },
      ],
      [
        'published phase without commit',
        async (db, id) => {
          await db.restoreCommits.delete(id);
        },
      ],
      [
        'commit with unpublished journal phase',
        async (db) => {
          const state = await db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY);
          if (!state || state.key !== RESTORE_JOURNAL_STATE_KEY)
            throw new Error('Missing journal state');
          await db.restoreJournal.put({
            ...state,
            key: RESTORE_JOURNAL_STATE_KEY,
            phase: 'objects-ready',
          });
        },
      ],
      [
        'bank/revision mismatch',
        async (db, id) => {
          const commit = await readRestoreCommit(db, id);
          if (!commit) throw new Error('Missing commit');
          await db.libraryControl.put({ id: 'library', bank: 'A', revision: commit.revision });
        },
      ],
      [
        'incomplete receipts',
        async (db) => {
          const [receipt] = await db.restoreReceipts.toArray();
          if (!receipt) throw new Error('Missing receipt');
          await db.restoreReceipts.delete([receipt.ownerId, receipt.hash]);
        },
      ],
      [
        'missing-count mismatch',
        async (db, id) => {
          const commit = await readRestoreCommit(db, id);
          if (!commit) throw new Error('Missing commit');
          await db.restoreCommits.put({ ...commit, missing: commit.missing + 1 });
        },
      ],
    ];

    for (const [_label, mutate] of scenarios) {
      const fs = opfs();
      const options = { ...storage(), ...fs };
      const { restore } = await ready(options);
      const id = await ownerId(options.db);
      expect(await restore.finishExperimentalRestore()).toMatchObject({ phase: 'published' });
      await mutate(options.db, id);
      const fresh = createExperimentalRestore(options);
      const proofs = fs.proofs.length;
      const checkpoint = vi.spyOn(RestoreJournal.prototype, 'checkpoint');
      const stage = await options.db.restoreStage.toArray();

      for (const operation of [
        () => fresh.getExperimentalRestoreStatus(),
        () => fresh.resumeExperimentalRestore(),
        () => fresh.finishExperimentalRestore(),
        () => fresh.refreshExperimentalRestore(),
      ]) {
        await expect(operation()).rejects.toMatchObject({ code: 'unavailable' });
      }
      expect(checkpoint).not.toHaveBeenCalled();
      expect(fs.proofs).toHaveLength(proofs);
      expect(await options.db.restoreStage.toArray()).toEqual(stage);
      checkpoint.mockRestore();
    }
  });

  it('requires successful hydration in a fresh coordinator after reload or lost ack', async () => {
    hydrateAppState
      .mockRejectedValueOnce(new Error('hydration failed'))
      .mockRejectedValueOnce(new Error('hydration still failed'))
      .mockResolvedValue(undefined);
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const { restore } = await ready(options);
    expect(await restore.finishExperimentalRestore()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });

    const fresh = createExperimentalRestore(options);
    expect(await fresh.getExperimentalRestoreStatus()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(hydrateAppState).toHaveBeenCalledTimes(1);
    const proofs = fs.proofs.length;
    const checkpoint = vi.spyOn(RestoreJournal.prototype, 'checkpoint');
    expect(await fresh.resumeExperimentalRestore()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(await fresh.refreshExperimentalRestore()).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(hydrateAppState).toHaveBeenCalledTimes(3);
    expect(fs.proofs).toHaveLength(proofs);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await fresh.getExperimentalRestoreStatus()).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });

    const another = createExperimentalRestore(options);
    expect(await another.getExperimentalRestoreStatus()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(await another.resumeExperimentalRestore()).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(hydrateAppState).toHaveBeenCalledTimes(4);
    expect(fs.proofs).toHaveLength(proofs);
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('keeps missing-reference counts from publication receipts', async () => {
    const options = storage();
    const { file, hashes } = await backup([a], { omitBlobs: true });
    const restore = createExperimentalRestore(options);
    await restore.prepareExperimentalRestore(file);
    expect(await restore.resumeExperimentalRestore()).toMatchObject({
      phase: 'objects-ready',
      verified: 0,
      total: 1,
    });
    expect(await restore.finishExperimentalRestore()).toEqual({
      phase: 'published',
      verified: 0,
      total: 1,
      written: 0,
      reused: 0,
      missing: 1,
    });
    const id = await ownerId(options.db);
    expect(await readRestoreCommit(options.db, id)).toMatchObject({ missing: 1 });
    expect(
      await withLibrary(options.db, 'r', ['pdfFiles'], ({ pdfFiles }) => pdfFiles.toArray()),
    ).toEqual([expect.objectContaining({ id: hashes[0] })]);
  });

  it('cleans journal, stage and commit on start over while preserving the published library and selected blob', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const { restore, hashes } = await ready(options);
    const id = await ownerId(options.db);
    await restore.finishExperimentalRestore();
    const selected = await withLibrary(options.db, 'r', ['blobCatalog'], ({ blobCatalog }) =>
      blobCatalog.get(hashes[0]),
    );
    expect(selected).toMatchObject({ kind: 'private' });

    await restore.startOverExperimentalRestore();
    expect(await options.db.restoreJournal.count()).toBe(0);
    expect(await options.db.restoreReceipts.count()).toBe(0);
    expect(await options.db.restoreStage.count()).toBe(0);
    expect(await options.db.restoreCommits.count()).toBe(0);
    expect(await readRestoreCommit(options.db, id)).toBeUndefined();
    expect(
      await withLibrary(options.db, 'r', ['pdfFiles'], ({ pdfFiles }) => pdfFiles.toArray()),
    ).toHaveLength(2);
    expect(
      await withLibrary(options.db, 'r', ['blobCatalog'], ({ blobCatalog }) =>
        blobCatalog.toArray(),
      ),
    ).toHaveLength(2);
    const blob = await readSelectedBlob(hashes[0], options);
    if (!blob) throw new Error('Missing selected blob');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(a);
    expect(await restore.getExperimentalRestoreStatus()).toBeNull();

    const next = await backup([b], { exportedAt: 2 });
    expect(await restore.prepareExperimentalRestore(next.file)).toMatchObject({
      phase: 'prepared',
      verified: 0,
      total: 1,
    });
  });

  it('reports publishing progress while staging and resumes from local data after a pause', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const projects = Array.from({ length: 300 }, (_, i) => ({
      id: `p-${i.toString().padStart(4, '0')}`,
      name: `Project ${i}`,
      color: '#3b82f6',
      updatedAt: 1,
    }));
    const { file } = await backup([a], { projects });
    const restore = createExperimentalRestore(options);
    await restore.prepareExperimentalRestore(file);
    expect(await restore.resumeExperimentalRestore(file)).toMatchObject({
      phase: 'objects-ready',
    });
    const id = await ownerId(options.db);

    const put = options.db.restoreStage.put.bind(options.db.restoreStage);
    const gate = deferred();
    let blocked = false;
    vi.spyOn(options.db.restoreStage, 'put').mockImplementation((value) => {
      if (!blocked && value.next > 0) {
        blocked = true;
        return put(value).then(async (key) => {
          await gate.promise;
          return key;
        });
      }
      return put(value);
    });
    const controller = new AbortController();
    const running = restore.finishExperimentalRestore(controller.signal);
    await vi.waitFor(async () => {
      const status = await restore.getExperimentalRestoreStatus();
      expect(status?.phase).toBe('publishing');
      expect(status?.progress).toMatchObject({ phase: 'staging' });
      expect(status?.progress?.total).toBeGreaterThan(300);
    });
    controller.abort();
    gate.resolve();
    expect(await running).toMatchObject({ phase: 'paused' });
    expect(await readRestoreCommit(options.db, id)).toBeUndefined();
    expect(await options.db.restoreStage.count()).toBe(1);

    expect(await restore.finishExperimentalRestore()).toMatchObject({
      phase: 'published',
      verified: 1,
      total: 1,
      missing: 0,
    });
    expect(await readRestoreCommit(options.db, id)).toMatchObject({ ownerId: id });
    expect(
      await withLibrary(options.db, 'r', ['projects'], ({ projects: rows }) => rows.count()),
    ).toBe(300);
  });

  it('allows rollback builds to resume, refresh and dismiss existing sessions but not initiate', async () => {
    const fs = opfs();
    const options = { ...storage(), ...fs };
    const qa = createExperimentalRestore({ ...options, restoreLabMode: 'qa' });
    const rollback = createExperimentalRestore({ ...options, restoreLabMode: 'rollback' });
    const { file } = await backup();
    await expect(rollback.prepareExperimentalRestore(file)).rejects.toMatchObject({
      code: 'unavailable',
    });

    await qa.prepareExperimentalRestore(file);
    expect(await rollback.resumeExperimentalRestore(file)).toEqual({
      phase: 'objects-ready',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
    });
    expect(await rollback.finishExperimentalRestore()).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });

    const fresh = createExperimentalRestore({ ...options, restoreLabMode: 'rollback' });
    expect(await fresh.getExperimentalRestoreStatus()).toEqual({
      phase: 'refresh-pending',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    expect(await fresh.refreshExperimentalRestore()).toEqual({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    await fresh.dismissExperimentalRestore();
    expect(await fresh.getExperimentalRestoreStatus()).toBeNull();
  });
});
