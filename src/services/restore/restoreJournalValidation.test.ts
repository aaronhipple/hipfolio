// @vitest-environment node
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortableBundleV1Schema } from '../../model/schemas';
import {
  blobStorageTables,
  createDb,
  type HipFolioDb,
  RESTORE_JOURNAL_KEY,
  RESTORE_JOURNAL_SCHEMA_VERSION,
  RESTORE_JOURNAL_STATE_KEY,
  RESTORE_RECEIPT_SCHEMA_VERSION,
  type RestoreJournalRecord,
  type RestoreReceipt,
} from '../../storage/db';
import { sha256Hex } from '../../storage/hash';
import { RestoreJournal } from './restoreJournal';
import { createExperimentalRestore } from './resumableRestore';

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
  const db = createDb(`restore-journal-${crypto.randomUUID()}`);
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

function backupFile(hash: string, data: Uint8Array) {
  const manifest = PortableBundleV1Schema.parse({
    schemaVersion: 1,
    exportedAt: 1,
    scope: 'full',
    pdfFiles: [
      { id: hash, filename: 'test.pdf', pageCount: 1, byteSize: data.length, createdAt: 1 },
    ],
  });
  const zip = zipSync(
    {
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${hash}.bin`]: data,
    },
    { level: 0 },
  );
  return new File([zip as Uint8Array<ArrayBuffer>], 'backup.gigbundle');
}

async function progress(db: HipFolioDb) {
  const options = {
    db,
    locks: serialLocks(),
    getOpfsRoot: async (): Promise<FileSystemDirectoryHandle | null> => null,
    backoffsMs: [0, 0, 0] as const,
    random: () => 0.5,
  };
  const restore = createExperimentalRestore(options);
  const data = Uint8Array.of(1, 2, 3);
  const hash = await sha256Hex(data);
  await db.blobs.add({ hash, bytes: data });
  const file = backupFile(hash, data);
  await restore.prepareExperimentalRestore(file);
  expect(await restore.resumeExperimentalRestore()).toEqual({
    phase: 'objects-ready',
    verified: 1,
    total: 1,
    written: 0,
    reused: 1,
  });
  return { restore, hash, data };
}

async function snapshot(db: HipFolioDb) {
  return {
    blobStorage: await Promise.all(blobStorageTables.map((name) => db.table(name).toArray())),
    blobs: await db.blobs.toArray(),
  };
}

describe('restore journal schema validation', () => {
  it('versions writes and rejects owner, hash, size, or locator mismatches without mutating state', async () => {
    const db = freshDb();
    const check = () => {};
    const journal = new RestoreJournal(db, check);
    const data = Uint8Array.of(1, 2, 3);
    const hash = await sha256Hex(data);
    await journal.prepare(journalRow('owner-a', hash, data.length));
    expect((await db.restoreJournal.get('active'))?.schemaVersion).toBe(
      RESTORE_JOURNAL_SCHEMA_VERSION,
    );
    await journal.prepare(journalRow('owner-a', hash, data.length));

    const validReceipt: RestoreReceipt = {
      ownerId: 'owner-a',
      hash,
      expectedSize: data.length,
      disposition: 'reused',
      provenSize: data.length,
      locator: { hash, kind: 'legacy-idb' },
    };
    await journal.checkpoint('owner-a', hash, validReceipt);
    expect((await db.restoreReceipts.get(['owner-a', hash]))?.schemaVersion).toBe(
      RESTORE_RECEIPT_SCHEMA_VERSION,
    );
    expect(await journal.receipt('owner-a', hash)).toMatchObject({
      schemaVersion: RESTORE_RECEIPT_SCHEMA_VERSION,
      disposition: 'reused',
      locator: { hash, kind: 'legacy-idb' },
    });

    const before = await snapshot(db);
    const badReceipts: unknown[] = [
      { ...validReceipt, ownerId: 'owner-b' },
      { ...validReceipt, hash: 'c'.repeat(64) },
      { ...validReceipt, expectedSize: data.length + 1 },
      { ...validReceipt, provenSize: data.length + 1 },
      { ...validReceipt, expectedSize: data.length + 1, provenSize: data.length + 1 },
      { ...validReceipt, expectedSize: null },
      {
        ...validReceipt,
        disposition: 'written',
        locator: { hash, kind: 'legacy-idb' },
      },
      {
        ...validReceipt,
        locator: { hash: 'd'.repeat(64), kind: 'legacy-idb' },
      },
      {
        ...validReceipt,
        locator: { hash, kind: 'private', objectId: 'not-an-object-id' },
      },
      { ...validReceipt, schemaVersion: 2 },
      { ...validReceipt, extra: true },
    ];
    for (const bad of badReceipts) {
      await expect(journal.checkpoint('owner-a', hash, bad as RestoreReceipt)).rejects.toThrow();
      expect(await snapshot(db)).toEqual(before);
    }

    await expect(journal.receipt('owner-b', hash)).rejects.toThrow('owner');
    await expect(journal.receipt('owner-a', 'd'.repeat(64))).rejects.toThrow('journal work');

    const emptyDb = freshDb();
    const emptyJournal = new RestoreJournal(emptyDb, check);
    const badJournal = {
      ...journalRow('owner-a', hash, data.length),
      identity: {
        ...journalRow('owner-a', hash, data.length).identity,
        version: 2,
      },
    } as unknown as RestoreJournalRecord;
    await expect(emptyJournal.prepare(badJournal)).rejects.toThrow();
    expect(await emptyDb.restoreJournal.count()).toBe(0);
  });

  it('accepts only missing for an exact legacy ID and only reuse proofs for manifest-only work', async () => {
    const db = freshDb();
    const journal = new RestoreJournal(db, () => {});
    const [embedded, unembedded, legacyId] = ['a'.repeat(64), 'b'.repeat(64), 'Legacy-ID'];
    const row = journalRow('owner-a', embedded, 3);
    for (const id of [unembedded, legacyId])
      row.manifest.pdfFiles.push({ ...row.manifest.pdfFiles[0], id });
    await journal.prepare(row);

    const missing = {
      ownerId: row.ownerId,
      hash: legacyId,
      disposition: 'missing',
      expectedSize: null,
    } as const;
    await journal.checkpoint(row.ownerId, legacyId, missing);
    expect(await journal.receipt(row.ownerId, legacyId)).toMatchObject(missing);
    await expect(
      journal.checkpoint(row.ownerId, legacyId, { ...missing, disposition: 'present' }),
    ).rejects.toThrow();
    await expect(
      journal.checkpoint(row.ownerId, legacyId.toLowerCase(), {
        ...missing,
        hash: legacyId.toLowerCase(),
      }),
    ).rejects.toThrow('journal work');

    const reuse = {
      ownerId: row.ownerId,
      hash: unembedded,
      disposition: 'reused',
      expectedSize: null,
      provenSize: 8,
      locator: { kind: 'legacy-idb', hash: unembedded },
    } as const;
    await journal.checkpoint(row.ownerId, unembedded, reuse);
    await expect(
      journal.checkpoint(row.ownerId, unembedded, { ...reuse, expectedSize: 8 }),
    ).rejects.toThrow('size mismatch');
    await expect(
      journal.checkpoint(row.ownerId, unembedded, {
        ...reuse,
        disposition: 'written',
        expectedSize: 8,
        locator: { kind: 'private', hash: unembedded, objectId: crypto.randomUUID() },
      }),
    ).rejects.toThrow('size mismatch');
    await expect(
      journal.checkpoint(row.ownerId, legacyId, {
        ...reuse,
        hash: legacyId,
        locator: { kind: 'legacy-idb', hash: legacyId },
      }),
    ).rejects.toThrow();
    expect(await journal.receipt(row.ownerId, unembedded)).toMatchObject(reuse);
  });

  it('loads the payload once per execution and fences cached work across connections', async () => {
    const db = freshDb();
    const secondDb = createDb(db.name);
    const writer = new RestoreJournal(secondDb, () => {});
    const journal = new RestoreJournal(db, () => {});
    const hash = 'a'.repeat(64);
    const row = journalRow('owner-a', hash, 3);
    row.embedded = [];
    for (let i = 0; i < 32; i++)
      row.manifest.pdfFiles.push({ ...row.manifest.pdfFiles[0], id: `legacy-${i}` });
    try {
      await writer.prepare(row);
      const get = vi.spyOn(db.restoreJournal, 'get');
      const put = vi.spyOn(db.restoreJournal, 'put');
      await journal.read();
      expect(await journal.receipts(row.ownerId)).toEqual([]);
      await journal.phase(row.ownerId, 'paused');
      for (const { hash } of journal.workItems(row.ownerId)) {
        await journal.receipt(row.ownerId, hash);
        await journal.checkpoint(row.ownerId, hash, {
          ownerId: row.ownerId,
          hash,
          disposition: 'missing',
          expectedSize: null,
        });
      }
      await journal.phase(row.ownerId, 'objects-ready');
      expect(get.mock.calls.filter(([key]) => Object.is(key, RESTORE_JOURNAL_KEY))).toHaveLength(1);
      expect(put.mock.calls.map(([value]) => value.key)).toEqual(['state', 'state']);
      get.mockRestore();
      put.mockRestore();

      await writer.abandon(row.ownerId);
      await expect(journal.phase(row.ownerId, 'paused')).rejects.toThrow('owner changed');
      // A replacement must fence stale snapshots even if the same owner ID is reused.
      await writer.prepare(row);
      await expect(journal.receipt(row.ownerId, hash)).rejects.toThrow('owner changed');
      await expect(journal.checkpoint(row.ownerId, hash)).rejects.toThrow('owner changed');
      await expect(journal.abandon(row.ownerId)).rejects.toThrow('owner changed');
      expect(await writer.receipts(row.ownerId)).toEqual([]);
      await secondDb.restoreJournal.clear(); // Same clearing semantics as reset.
      await expect(writer.checkpoint(row.ownerId, hash)).rejects.toThrow('owner changed');
    } finally {
      secondDb.close();
    }
  });

  it('validates a targeted durable receipt even with an already cached work map', async () => {
    const db = freshDb();
    const journal = new RestoreJournal(db, () => {});
    const hash = 'a'.repeat(64);
    const row = journalRow('owner-a', hash, 3);
    await journal.prepare(row);
    await db.restoreReceipts.put({
      schemaVersion: RESTORE_RECEIPT_SCHEMA_VERSION,
      ownerId: row.ownerId,
      hash,
      expectedSize: 4,
      provenSize: 4,
      disposition: 'reused',
      locator: { hash, kind: 'legacy-idb' },
    });
    const before = await snapshot(db);
    await expect(journal.receipt(row.ownerId, hash)).rejects.toThrow('size mismatch');
    await expect(journal.checkpoint(row.ownerId, hash)).rejects.toThrow('size mismatch');
    expect(await snapshot(db)).toEqual(before);
  });

  it.each([
    ['missing journal payload', (db: HipFolioDb) => db.restoreJournal.delete(RESTORE_JOURNAL_KEY)],
    [
      'missing journal state',
      (db: HipFolioDb) => db.restoreJournal.delete(RESTORE_JOURNAL_STATE_KEY),
    ],
    [
      'mismatched journal state owner',
      async (db: HipFolioDb) => {
        await db.restoreJournal.update(RESTORE_JOURNAL_STATE_KEY, { ownerId: 'not-the-owner' });
      },
    ],
    [
      'unsupported journal version',
      async (db: HipFolioDb) => {
        const row = await db.restoreJournal.get('active');
        if (!row) throw new Error('Missing journal');
        await db.restoreJournal.put({
          ...row,
          schemaVersion: 2,
        } as unknown as RestoreJournalRecord);
      },
    ],
    [
      'malformed journal identity',
      async (db: HipFolioDb) => {
        const row = await db.restoreJournal.get(RESTORE_JOURNAL_KEY);
        if (row?.key !== RESTORE_JOURNAL_KEY) throw new Error('Missing journal payload');
        await db.restoreJournal.put({
          ...row,
          identity: { ...row.identity, manifestSha256: 'not-a-hash' },
        });
      },
    ],
    [
      'unsupported receipt version',
      async (db: HipFolioDb) => {
        const [receipt] = await db.restoreReceipts.toArray();
        await db.restoreReceipts.put({
          ...receipt,
          schemaVersion: 2,
        } as unknown as RestoreReceipt);
      },
    ],
    [
      'receipt locator hash mismatch',
      async (db: HipFolioDb) => {
        const [receipt] = await db.restoreReceipts.toArray();
        if (!receipt || !('locator' in receipt)) throw new Error('Missing verified receipt');
        await db.restoreReceipts.put({
          ...receipt,
          locator: { ...receipt.locator, hash: 'd'.repeat(64) },
        });
      },
    ],
    [
      'receipt size mismatch with journal work',
      async (db: HipFolioDb) => {
        const [receipt] = await db.restoreReceipts.toArray();
        if (!receipt || !('provenSize' in receipt)) throw new Error('Missing verified receipt');
        await db.restoreReceipts.put({ ...receipt, expectedSize: 99, provenSize: 99 });
      },
    ],
    [
      'malformed receipt private locator',
      async (db: HipFolioDb) => {
        const [receipt] = await db.restoreReceipts.toArray();
        if (!receipt || !('locator' in receipt)) throw new Error('Missing verified receipt');
        await db.restoreReceipts.put({
          ...receipt,
          locator: { hash: receipt.hash, kind: 'private', objectId: 'bad-id' },
        });
      },
    ],
  ])('fails closed and leaves progress untouched for %s', async (_label, mutate) => {
    const db = freshDb();
    const { restore } = await progress(db);
    await mutate(db);
    const before = await snapshot(db);

    for (const operation of [
      () => restore.getExperimentalRestoreStatus(),
      () => restore.resumeExperimentalRestore(),
      () => restore.startOverExperimentalRestore(),
    ]) {
      await expect(operation()).rejects.toMatchObject({ code: 'unavailable' });
      expect(await snapshot(db)).toEqual(before);
    }
  });
});
