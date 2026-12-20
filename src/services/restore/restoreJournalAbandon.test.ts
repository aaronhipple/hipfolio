// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { PortableBundleV1Schema } from '../../model/schemas';
import {
  createDb,
  type HipFolioDb,
  libraryBank,
  RESTORE_JOURNAL_STATE_KEY,
  type RestoreJournalRecord,
} from '../../storage/db';
import { sha256Hex } from '../../storage/hash';
import { withRestoreObjects } from '../../storage/restoreObjects';
import { RestoreJournal } from './restoreJournal';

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

function freshDb() {
  const db = createDb(`restore-abandon-${crypto.randomUUID()}`);
  databases.push(db);
  return db;
}

afterEach(async () => {
  for (const db of databases.splice(0)) await db.delete();
});

function journalRow(ownerId: string, hash: string, size: number): RestoreJournalRecord {
  return {
    key: 'active',
    ownerId,
    identity: {
      version: 1,
      size: 128,
      manifestSha256: 'a'.repeat(64),
      descriptorsSha256: 'b'.repeat(64),
    },
    manifest: PortableBundleV1Schema.parse({
      schemaVersion: 1,
      exportedAt: 1,
      scope: 'full',
      pdfFiles: [{ id: hash, filename: 'test.pdf', pageCount: 1, byteSize: size, createdAt: 1 }],
    }),
    embedded: [{ hash, size }],
    phase: 'prepared',
  };
}

describe('restore journal abandon staging cleanup', () => {
  it('drops this session inactive staged locators after receipt invalidation deleted the stage, preserving other owners and active bank', async () => {
    const db = freshDb();
    const locks = serialLocks();
    const bytes = Uint8Array.of(4, 5, 6);
    const hash = await sha256Hex(bytes);
    const ownerId = crypto.randomUUID();
    const otherId = crypto.randomUUID();
    const otherHash = 'c'.repeat(64);
    const journal = new RestoreJournal(db, () => {});
    await journal.prepare(journalRow(ownerId, hash, bytes.length));
    const state = await db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY);
    if (!state || state.key !== RESTORE_JOURNAL_STATE_KEY) throw new Error('Missing journal state');

    // Active bank B is the published bank; publication stages into inactive A.
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    const active = libraryBank(db, 'B');
    const inactive = libraryBank(db, 'A');
    await inactive.blobCatalog.put({
      hash: otherHash,
      kind: 'private',
      objectId: otherId,
    });
    await db.restoreObjects.put({
      id: otherId,
      ownerId: 'other-session',
      hash: otherHash,
      size: 1,
      backend: 'idb',
      state: 'verified',
    });

    let objectId = '';
    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        objectId = target.objectId;
        await target.writeAt(0, bytes);
        await target.seal();
        await inactive.blobCatalog.put({ hash, kind: 'private', objectId });
        await db.restoreStage.put({
          id: 'stage',
          ownerId,
          fence: state.fence,
          baseRevision: 5,
          bank: 'A',
          version: 1,
          next: 0,
          total: 0,
        });

        // Receipt invalidation deletes the matching stage record in the same
        // transaction, while leaving the staged inactive catalog locator.
        await journal.checkpoint(ownerId, hash, {
          ownerId,
          hash,
          expectedSize: bytes.length,
          disposition: 'reused',
          provenSize: bytes.length,
          locator: { hash, kind: 'legacy-idb' },
        });
        expect(await db.restoreStage.count()).toBe(0);

        await journal.abandon(ownerId);
        expect(await db.restoreJournal.count()).toBe(0);
        expect(await db.restoreReceipts.count()).toBe(0);
        expect(await db.restoreCommits.count()).toBe(0);
        // Only this session's inactive locator is dropped; the other owner's
        // inactive entry and the published active bank remain untouched.
        expect(await inactive.blobCatalog.get(hash)).toBeUndefined();
        expect(await inactive.blobCatalog.get(otherHash)).toEqual({
          hash: otherHash,
          kind: 'private',
          objectId: otherId,
        });
        expect(await active.blobCatalog.count()).toBe(0);
        expect((await db.restoreObjects.get(objectId))?.ownerId).toBeUndefined();

        await scope.cleanReleasedObject(objectId);
        expect(await db.restoreObjects.get(objectId)).toBeUndefined();
        expect(await db.blobChunks.where('objectId').equals(objectId).count()).toBe(0);
        expect(await db.restoreObjects.get(otherId)).toBeDefined();
      },
      {
        db,
        locks,
        ownerId,
        retainAmbiguous: true,
        getOpfsRoot: async () => null,
      },
    );
  });

  it('preserves a selected active-bank private copy while dropping the inactive staged duplicate', async () => {
    const db = freshDb();
    const locks = serialLocks();
    const bytes = Uint8Array.of(7, 8, 9);
    const hash = await sha256Hex(bytes);
    const ownerId = crypto.randomUUID();
    const journal = new RestoreJournal(db, () => {});
    await journal.prepare(journalRow(ownerId, hash, bytes.length));
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    const active = libraryBank(db, 'B');
    const inactive = libraryBank(db, 'A');

    let objectId = '';
    await withRestoreObjects(
      async (scope) => {
        const target = await scope.openTarget(hash, bytes.length);
        objectId = target.objectId;
        await target.writeAt(0, bytes);
        await target.seal();
        // The published active bank selects this object; an interrupted stage
        // also copied the same locator into the inactive bank.
        await active.blobCatalog.put({ hash, kind: 'private', objectId });
        await inactive.blobCatalog.put({ hash, kind: 'private', objectId });

        await journal.abandon(ownerId);
        expect(await inactive.blobCatalog.get(hash)).toBeUndefined();
        expect(await active.blobCatalog.get(hash)).toEqual({
          hash,
          kind: 'private',
          objectId,
        });
        expect((await db.restoreObjects.get(objectId))?.ownerId).toBeUndefined();

        await scope.cleanReleasedObject(objectId);
        // The active selection still references the object, so cleanup defers.
        expect(await db.restoreObjects.get(objectId)).toBeDefined();
        expect(await db.blobChunks.where('objectId').equals(objectId).count()).toBeGreaterThan(0);
      },
      {
        db,
        locks,
        ownerId,
        retainAmbiguous: true,
        getOpfsRoot: async () => null,
      },
    );
  });
});
