// @vitest-environment node
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppSettingsSchema, PortableBundleV1Schema } from '../../../model/schemas';
import {
  createDb,
  type HipFolioDb,
  libraryBank,
  RESTORE_JOURNAL_KEY,
  RESTORE_JOURNAL_STATE_KEY,
  type RestoreJournalRecord,
  type RestoreReceipt,
  readLibraryControl,
} from '../../../storage/db';
import { withLibrary } from '../../../storage/libraryRepository';
import { RestoreJournal } from '../restoreJournal';
import { RestoreRecovery } from '../restoreRecovery';
import {
  publishRestore,
  type RestorePublicationProgress,
  readRestoreCommit,
} from './restorePublication';

const project = (id: string, name = id) => ({ id, name, color: '#3b82f6', updatedAt: 1 });
const projects = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => project(`${prefix}-${i.toString().padStart(4, '0')}`));
const hash = (digit: string) => digit.repeat(64);
const pdf = (id: string) => ({
  id,
  filename: 'synthetic.pdf',
  pageCount: 1,
  byteSize: 1,
  createdAt: 1,
});
const recovery = (signal?: AbortSignal) => new RestoreRecovery(signal, { backoffsMs: [0, 0, 0] });

let db: HipFolioDb;
beforeEach(() => {
  db = createDb(`restore-publication-${crypto.randomUUID()}`);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete();
});

async function prepare(
  manifest: Record<string, unknown>,
  receipts: (ownerId: string) => RestoreReceipt[] = () => [],
  embedded: RestoreJournalRecord['embedded'] = [],
) {
  const ownerId = crypto.randomUUID();
  const journal = new RestoreJournal(db, () => {});
  const row: RestoreJournalRecord = {
    key: RESTORE_JOURNAL_KEY,
    ownerId,
    phase: 'objects-ready',
    identity: { version: 1, size: 1, manifestSha256: hash('1'), descriptorsSha256: hash('2') },
    embedded,
    manifest: PortableBundleV1Schema.parse({
      schemaVersion: 1,
      scope: 'full',
      exportedAt: 1,
      ...manifest,
    }),
  };
  await journal.prepare(row);
  for (const receipt of receipts(ownerId)) await journal.checkpoint(ownerId, receipt.hash, receipt);
  return ownerId;
}

async function publish(
  execution = recovery(),
  onProgress?: (progress: RestorePublicationProgress) => void,
) {
  try {
    const journal = new RestoreJournal(db, execution.check);
    const row = await journal.read();
    if (!row) throw new Error('Test session was not prepared');
    return await publishRestore({
      db,
      row,
      journal,
      execution,
      onProgress,
      receipts: await journal.receipts(row.ownerId),
    });
  } finally {
    execution.settle();
  }
}

const activeProjects = () =>
  withLibrary(db, 'r', ['projects'], ({ projects }) => projects.toArray());
const stage = () => db.restoreStage.get('stage');

async function pauseAfter(next: number) {
  const stop = new AbortController();
  await expect(
    publish(recovery(stop.signal), (progress) => {
      if (progress.phase === 'staging' && progress.next === next) stop.abort();
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
}

function afterUnit(execution: RestoreRecovery, act: (result: unknown) => Promise<void> | void) {
  const retry = execution.retry.bind(execution);
  vi.spyOn(execution, 'retry').mockImplementation(<T>(db: HipFolioDb, unit: () => Promise<T>) =>
    retry(db, async () => {
      const result = await unit();
      await act(result);
      return result;
    }),
  );
}

function has<K extends string>(value: unknown, key: K): value is Record<K, unknown> {
  return !!value && typeof value === 'object' && key in value;
}

describe('restore metadata publication', () => {
  it('preserves the active library through repeated clear/write resumes and publishes a complete bank', async () => {
    const bankA = libraryBank(db, 'A');
    const bankB = libraryBank(db, 'B');
    const current = project('local');
    const incoming = projects('incoming', 501);
    await bankA.projects.put(current);
    await bankB.projects.bulkPut(projects('inactive-old', 501));
    const ownerId = await prepare({ projects: incoming });
    const clears = vi.spyOn(bankB.projects, 'bulkDelete');
    const writes = vi.spyOn(bankB.projects, 'bulkPut');

    for (const next of [250, 500, 751, 1001]) {
      await pauseAfter(next);
      expect(await stage()).toMatchObject({ ownerId, bank: 'B', next, total: 1003 });
      expect(await activeProjects()).toEqual([current]);
      expect(await readRestoreCommit(db, ownerId)).toBeUndefined();
    }

    const commit = await publish();
    expect(clears.mock.calls.map(([keys]) => keys.length)).toEqual([250, 250, 1]);
    expect(writes.mock.calls.map(([rows]) => rows.length)).toEqual([250, 250, 2]);
    expect(await activeProjects()).toEqual([...incoming, current]);
    expect(await bankA.projects.toArray()).toEqual([current]);
    expect(await stage()).toBeUndefined();
    expect(await readRestoreCommit(db, ownerId)).toEqual(commit);
    expect(commit).toMatchObject({ ownerId, bank: 'B', revision: 1, missing: 0 });
  });

  it('aborts a metadata batch with its prefix, then aborts the final swap with the commit and journal', async () => {
    const bankB = libraryBank(db, 'B');
    const ownerId = await prepare({ projects: projects('incoming', 251) });
    const put = db.restoreStage.put.bind(db.restoreStage);
    const rejectedCheckpoint = vi.spyOn(db.restoreStage, 'put').mockImplementation((value) =>
      put(value).then((key) => {
        if (value.next === 250) throw new Error('Injected batch abort');
        return key;
      }),
    );
    await expect(publish()).rejects.toThrow('Injected batch abort');
    expect(await stage()).toMatchObject({ next: 0, total: 251 });
    expect(await bankB.projects.count()).toBe(0);
    rejectedCheckpoint.mockRestore();

    const remove = db.restoreStage.delete.bind(db.restoreStage);
    const rejectedCommit = vi.spyOn(db.restoreStage, 'delete').mockImplementation((key) =>
      remove(key).then(() => {
        throw new Error('Injected publication abort');
      }),
    );
    await expect(publish()).rejects.toThrow('Injected publication abort');
    expect(await stage()).toMatchObject({ next: 251, total: 251 });
    expect(await activeProjects()).toEqual([]);
    expect(await readRestoreCommit(db, ownerId)).toBeUndefined();
    expect(await db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY)).toMatchObject({
      phase: 'objects-ready',
    });
    rejectedCommit.mockRestore();

    const writes = vi.spyOn(bankB.projects, 'bulkPut');
    await expect(publish()).resolves.toMatchObject({ bank: 'B', revision: 1 });
    expect(writes).not.toHaveBeenCalled();
    expect(await activeProjects()).toHaveLength(251);
  });

  it('reconciles lost clear, write and final acknowledgements without replaying writes', async () => {
    const bankB = libraryBank(db, 'B');
    await bankB.projects.put(project('stale'));
    const ownerId = await prepare({ projects: projects('incoming', 251) });
    const execution = recovery();
    const missed = new Set<string>();
    afterUnit(execution, (result) => {
      const point =
        has(result, 'next') && result.next === 1
          ? 'clear'
          : has(result, 'next') && result.next === 251
            ? 'write'
            : has(result, 'revision') && result.revision === 1
              ? 'commit'
              : undefined;
      if (point && !missed.has(point)) {
        missed.add(point);
        throw new Dexie.AbortError();
      }
    });
    const clears = vi.spyOn(bankB.projects, 'bulkDelete');
    const writes = vi.spyOn(bankB.projects, 'bulkPut');
    const swaps = vi.spyOn(db.libraryControl, 'put');
    const commit = await publish(execution);
    expect([...missed]).toEqual(['clear', 'write', 'commit']);
    expect(clears).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(swaps).toHaveBeenCalledTimes(1);
    expect(await readRestoreCommit(db, ownerId)).toEqual(commit);
    expect(await publish()).toEqual(commit);
    expect(swaps).toHaveBeenCalledTimes(1);
  });

  it('replans a paused stage after a recipient edit and fails closed if plans keep going stale', async () => {
    await prepare({ projects: projects('incoming', 251) });
    await pauseAfter(250);
    const local = project('recipient');
    await withLibrary(db, 'rw', ['projects'], ({ projects }) => projects.put(local));
    const execution = recovery();
    let plans = 0;
    afterUnit(execution, async (result) => {
      if (has(result, 'next') && result.next === 0) {
        plans++;
        await withLibrary(db, 'rw', ['projects'], ({ projects }) =>
          projects.put(project('racing')),
        );
      }
    });
    await expect(publish(execution)).rejects.toThrow('Library kept changing');
    expect(plans).toBe(3);
    expect(await readLibraryControl(db)).toMatchObject({ bank: 'A', revision: 4 });
    expect(await activeProjects()).toEqual([project('racing'), local]);
    await expect(publish()).resolves.toMatchObject({ bank: 'B', revision: 5 });
    expect(await activeProjects()).toEqual([
      ...projects('incoming', 251),
      project('racing'),
      local,
    ]);
  });

  it('honors both the byte and row budgets while allowing an oversized singleton', async () => {
    const values = [
      project('a', 'A'.repeat(280 * 1024)),
      project('b', 'B'.repeat(280 * 1024)),
      project('c', 'C'.repeat(600 * 1024)),
      ...projects('small', 251),
    ];
    await prepare({ projects: values });
    const writes = vi.spyOn(libraryBank(db, 'B').projects, 'bulkPut');
    await publish();
    expect(writes.mock.calls.map(([rows]) => rows.map(({ id }) => id))).toEqual([
      ['a'],
      ['b'],
      ['c'],
      values.slice(3, 253).map(({ id }) => id),
      ['small-0250'],
    ]);
  });

  it('keeps recipient settings and catalog entries; presence does not overlay a locator or count missing', async () => {
    const retained = hash('a');
    const selected = hash('b');
    const present = hash('c');
    const missing = hash('d');
    const bankA = libraryBank(db, 'A');
    const settings = AppSettingsSchema.parse({ theme: 'light' });
    const otherSettings = { ...settings, id: 'legacy-settings' };
    await bankA.settings.bulkPut([settings, otherSettings]);
    await bankA.blobCatalog.bulkPut([
      { hash: retained, kind: 'legacy-idb' },
      { hash: selected, kind: 'legacy-opfs' },
    ]);
    await prepare(
      {
        settings: { ...settings, theme: 'dark' },
        pdfFiles: [selected, present, missing, missing.toUpperCase(), 'legacy-id'].map(pdf),
      },
      (ownerId) => [
        {
          ownerId,
          hash: selected,
          expectedSize: null,
          disposition: 'reused',
          provenSize: 1,
          locator: { hash: selected, kind: 'legacy-idb' },
        },
        { ownerId, hash: present, expectedSize: null, disposition: 'present' },
        { ownerId, hash: missing, expectedSize: null, disposition: 'missing' },
        { ownerId, hash: 'legacy-id', expectedSize: null, disposition: 'missing' },
      ],
    );

    await expect(publish()).resolves.toMatchObject({ missing: 3 });
    const bankB = libraryBank(db, 'B');
    expect(await bankB.pdfFiles.count()).toBe(5);
    expect(await bankB.settings.toArray()).toEqual([settings, otherSettings]);
    expect(await bankB.blobCatalog.toArray()).toEqual([
      { hash: retained, kind: 'legacy-idb' },
      { hash: selected, kind: 'legacy-idb' },
    ]);
  });

  it('won’t publish a finished stage if ownership changed before the swap', async () => {
    const ownerId = await prepare({ projects: [project('incoming')] });
    const execution = recovery();
    afterUnit(execution, async (result) => {
      if (!has(result, 'next') || result.next !== 1) return;
      const state = await db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY);
      if (!state || state.key !== RESTORE_JOURNAL_STATE_KEY)
        throw new Error('Missing journal state');
      await db.restoreJournal.put({ ...state, fence: crypto.randomUUID() });
    });
    await expect(publish(execution)).rejects.toThrow('Restore owner changed');
    expect(await activeProjects()).toEqual([]);
    expect(await readRestoreCommit(db, ownerId)).toBeUndefined();
    expect(await stage()).toMatchObject({ next: 1, total: 1 });
  });

  it('does not accept a commit whose fence differs from the durably published session', async () => {
    const ownerId = await prepare({});
    const result = await publish();
    await db.restoreCommits.put({ ...result, fence: crypto.randomUUID() });
    await expect(readRestoreCommit(db, ownerId)).resolves.not.toEqual(result);
    await expect(publish()).rejects.toThrow('Restore commit does not match published session');
    expect(await readLibraryControl(db)).toMatchObject({ bank: 'B', revision: 1 });
  });
});
