import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteChartsAtomically, repairDatabaseIntegrity } from '../services/integrityService';
import { resetLocalAppData } from '../services/resetService';
import { IdbBlobStore } from './blobStore';
import {
  addStageAnnotation,
  advanceResetEpoch,
  createDb,
  deleteStageAnnotation,
  deleteStageAnnotations,
  type HipFolioDb,
  libraryBank,
  putAnnotation,
  putChart,
  putSong,
  readLibraryControl,
  readResetEpoch,
  replaceStageTextAnnotation,
  restoreStageAnnotations,
} from './db';

let testDb: HipFolioDb;

const validAnnotation = (overrides: Record<string, unknown> = {}) => ({
  id: 'ann-1',
  chartId: 'chart-1',
  pageIndex: 0,
  kind: 'text' as const,
  data: { x: 0.25, y: 0.5, text: 'Coda', color: '#fff', fontSize: 0.04 },
  updatedAt: 100,
  payloadVersion: 1,
  ...overrides,
});

async function seedChartAndSong(targetDb: HipFolioDb, chartId = 'chart-1', songId = 'song-1') {
  await putSong(
    {
      id: songId,
      title: `Song ${songId}`,
      normalizedTitle: `song ${songId}`,
      updatedAt: 1,
    },
    targetDb,
  );
  await putChart(
    {
      id: chartId,
      songId,
      pageCount: 1,
      updatedAt: 1,
    },
    targetDb,
  );
}

beforeEach(async () => {
  testDb = createDb(`annotation-persistence-${crypto.randomUUID()}`);
  await testDb.open();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await testDb.delete();
});

describe('putAnnotation validated write boundary', () => {
  it('writes supported v1 records to the active bank and preserves extra top-level fields', async () => {
    await seedChartAndSong(testDb);
    const record = validAnnotation({ extraTopLevel: { key: 'Bb' } });
    await expect(putAnnotation(record, testDb)).resolves.toBe('ann-1');

    const stored = await libraryBank(testDb, 'A').annotations.get('ann-1');
    expect(stored).toEqual(record);
    expect(await libraryBank(testDb, 'B').annotations.count()).toBe(0);
  });

  it('rejects invalid payloads, missing payloadVersion, unknown kinds/versions, and missing charts', async () => {
    await seedChartAndSong(testDb);
    const invalidRecords: Array<Record<string, unknown>> = [
      validAnnotation({ id: 'missing-version', payloadVersion: undefined }),
      validAnnotation({ id: 'unknown-kind', kind: 'future-kind' }),
      validAnnotation({ id: 'unknown-version', payloadVersion: 2 }),
      validAnnotation({
        id: 'bad-range',
        kind: 'stroke',
        data: { points: [{ x: 1.5, y: 0.5 }], color: '#000', width: 0.01 },
      }),
      validAnnotation({
        id: 'bad-stamp',
        kind: 'stamp',
        data: { x: 0.5, y: 0.5, stamp: 'SEGNO', color: '#fff' },
      }),
      validAnnotation({ id: 'orphan-annotation', chartId: 'missing-chart' }),
    ];
    for (const record of invalidRecords) {
      await expect(
        putAnnotation(record as unknown as Parameters<typeof putAnnotation>[0], testDb),
      ).rejects.toThrow();
    }
    expect(await libraryBank(testDb, 'A').annotations.count()).toBe(0);
    expect(await libraryBank(testDb, 'A').charts.count()).toBe(1);
  });

  it('writes only to the active bank and requires the chart in that active bank', async () => {
    await testDb.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await libraryBank(testDb, 'A').charts.put({
      id: 'chart-1',
      songId: 'song-1',
      pageCount: 1,
      projectIds: [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1,
    });

    // The chart exists only in the retired bank, so an active-bank write must reject.
    await expect(putAnnotation(validAnnotation(), testDb)).rejects.toThrow(/Chart not found/);
    expect(await libraryBank(testDb, 'B').annotations.count()).toBe(0);

    await seedChartAndSong(testDb);
    await putAnnotation(validAnnotation(), testDb);
    expect(await libraryBank(testDb, 'B').annotations.get('ann-1')).toEqual(validAnnotation());
    expect(await libraryBank(testDb, 'A').annotations.count()).toBe(0);
  });

  it('fences stale reset epochs inside the active-bank transaction', async () => {
    await seedChartAndSong(testDb);
    const epoch = await readResetEpoch(testDb);
    await advanceResetEpoch(testDb);
    expect(await readResetEpoch(testDb)).toBe(epoch + 1);

    await expect(putAnnotation(validAnnotation(), testDb, epoch)).rejects.toThrow(
      /reset during the operation/i,
    );
    expect(await libraryBank(testDb, 'A').annotations.count()).toBe(0);

    await expect(putAnnotation(validAnnotation(), testDb, epoch + 1)).resolves.toBe('ann-1');
    expect(await libraryBank(testDb, 'A').annotations.count()).toBe(1);
  });
});

describe('Stage annotation edits', () => {
  it('deletes exactly the selected active-bank record and restores its complete snapshot', async () => {
    await testDb.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await seedChartAndSong(testDb);
    const selected = validAnnotation({ layout: { key: 'Bb' }, future: [true, 'note'] });
    const retired = validAnnotation({ updatedAt: 1 });
    const neighbor = validAnnotation({ id: 'neighbor', pageIndex: 1 });
    const bankA = libraryBank(testDb, 'A');
    const bankB = libraryBank(testDb, 'B');
    await bankA.annotations.add(retired);
    await bankB.annotations.bulkAdd([selected, neighbor]);
    const epoch = await readResetEpoch(testDb);

    const deleted = await deleteStageAnnotation(selected, epoch, testDb);
    expect(deleted).toEqual(selected);
    expect(await bankB.annotations.toArray()).toEqual([neighbor]);
    expect(await bankA.annotations.toArray()).toEqual([retired]);
    await addStageAnnotation(deleted, epoch, testDb);
    expect(await bankB.annotations.get(selected.id)).toEqual(selected);
  });

  it('does not delete an opaque or changed replacement, or overwrite it during Undo', async () => {
    await seedChartAndSong(testDb);
    const epoch = await readResetEpoch(testDb);
    const selected = validAnnotation();
    const { annotations } = libraryBank(testDb, 'A');
    for (const replacement of [
      validAnnotation({ payloadVersion: 2, future: 'opaque' }),
      validAnnotation({ data: { ...selected.data, text: 'Equal timestamp import' } }),
      validAnnotation({ pageIndex: 1 }),
    ]) {
      await annotations.put(replacement);
      await expect(deleteStageAnnotation(selected, epoch, testDb)).rejects.toThrow(/changed/);
      await expect(addStageAnnotation(selected, epoch, testDb)).rejects.toThrow();
      expect(await annotations.toArray()).toEqual([replacement]);
    }
  });

  it('fences both Delete and Undo restore against reset, even if the chart and id exist again', async () => {
    await seedChartAndSong(testDb);
    const epoch = await readResetEpoch(testDb);
    const selected = validAnnotation();
    await addStageAnnotation(selected, epoch, testDb);
    const deleted = await deleteStageAnnotation(selected, epoch, testDb);

    await resetLocalAppData({ db: testDb, blobStore: new IdbBlobStore(testDb) });
    await seedChartAndSong(testDb);
    const afterReset = await readResetEpoch(testDb);
    await expect(addStageAnnotation(deleted, epoch, testDb)).rejects.toThrow(/reset/);
    await addStageAnnotation(selected, afterReset, testDb);
    await expect(deleteStageAnnotation(selected, epoch, testDb)).rejects.toThrow(/reset/);
    expect(await libraryBank(testDb, 'A').annotations.get(selected.id)).toEqual(selected);
  });
});

describe('Stage text updates', () => {
  it('preserves metadata and advances the revision on move, edit and Undo even on a slow clock', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(99);
    await testDb.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await seedChartAndSong(testDb);
    const epoch = await readResetEpoch(testDb);
    const initial = validAnnotation({ layout: { key: 'Bb' } });
    const retired = validAnnotation({ updatedAt: 1 });
    const bankA = libraryBank(testDb, 'A').annotations;
    const bankB = libraryBank(testDb, 'B').annotations;
    const stored = { ...initial, future: { imported: true } };
    await bankA.add(retired);
    await bankB.add(stored);

    const move = await replaceStageTextAnnotation(
      {
        before: initial,
        after: { ...initial, updatedAt: 101, data: { ...initial.data, x: 0.7, y: 0.2 } },
      },
      epoch,
      testDb,
    );
    expect(move.before).toEqual(stored);
    expect(move.after).toEqual({
      ...stored,
      updatedAt: 101,
      data: { ...initial.data, x: 0.7, y: 0.2 },
    });
    const edit = await replaceStageTextAnnotation(
      {
        before: move.after,
        after: {
          ...move.after,
          updatedAt: 102,
          data: { ...move.after.data, text: 'Repeat', color: '#000', fontSize: 0.1 },
        },
      },
      epoch,
      testDb,
    );
    expect(edit.after).toEqual({
      ...move.after,
      updatedAt: 102,
      data: { ...move.after.data, text: 'Repeat', fontSize: 0.1 },
    });
    expect(await bankB.get(initial.id)).toEqual(edit.after);
    const undoEdit = await replaceStageTextAnnotation(
      { before: edit.after, after: edit.before },
      epoch,
      testDb,
    );
    expect(undoEdit.after).toEqual({ ...move.after, updatedAt: 103 });
    expect(await bankB.get(initial.id)).toEqual(undoEdit.after);
    await expect(deleteStageAnnotation(move.after, epoch, testDb)).rejects.toThrow(/changed/);
    const undoMove = await replaceStageTextAnnotation(
      { before: undoEdit.after, after: move.before },
      epoch,
      testDb,
    );
    expect(await bankB.get(initial.id)).toEqual({ ...stored, updatedAt: 104 });
    await deleteStageAnnotation(undoMove.after, epoch, testDb);
    expect(await bankB.count()).toBe(0);
    expect(await bankA.toArray()).toEqual([retired]);
  });

  it('rejects stale, opaque, invalid, relocated and reset updates without overwriting records', async () => {
    await seedChartAndSong(testDb);
    const epoch = await readResetEpoch(testDb);
    const before = validAnnotation();
    const after = { ...before, data: { ...before.data, text: 'New' }, updatedAt: 101 };
    const { annotations } = libraryBank(testDb, 'A');
    const expectRejected = async (
      record: typeof before,
      replacement: typeof before,
      message: RegExp,
    ) => {
      await annotations.put(record);
      const revision = await readLibraryControl(testDb);
      await expect(
        replaceStageTextAnnotation({ before, after: replacement }, epoch, testDb),
      ).rejects.toThrow(message);
      expect(await annotations.get(before.id)).toEqual(record);
      expect(await readLibraryControl(testDb)).toEqual(revision);
    };
    await expectRejected(
      { ...before, data: { ...before.data, text: 'Same timestamp import' } },
      after,
      /changed/,
    );
    await expectRejected({ ...before, payloadVersion: 2 }, after, /changed/);
    await expectRejected(before, { ...after, data: { ...after.data, x: 2 } }, /invalid/i);
    await expectRejected(before, { ...after, pageIndex: 1 }, /identity/);
    await advanceResetEpoch(testDb);
    await expectRejected(before, after, /reset/);
  });
});

describe('Stage eraser groups', () => {
  const first = validAnnotation({ layout: { key: 'Bb' } });
  const second = validAnnotation({ id: 'ann-2', pageIndex: 1, future: ['keep'] });

  it('deletes a group in the active bank and restores its full stored snapshots', async () => {
    await testDb.libraryControl.put({ id: 'library', bank: 'B', revision: 5 });
    await seedChartAndSong(testDb);
    const bankA = libraryBank(testDb, 'A').annotations;
    const bankB = libraryBank(testDb, 'B').annotations;
    const neighbor = validAnnotation({ id: 'neighbor' });
    const storedFirst = { ...first, extraTopLevel: ['retain from storage'] };
    await bankA.bulkAdd([first, second]);
    await bankB.bulkAdd([storedFirst, second, neighbor]);
    const epoch = await readResetEpoch(testDb);

    const { records, revision } = await deleteStageAnnotations([second, first], epoch, testDb);
    expect(records).toEqual([second, storedFirst]);
    expect((await readLibraryControl(testDb)).revision).toBe(revision);
    expect(await bankA.toArray()).toEqual([first, second]);
    expect(await bankB.toArray()).toEqual([neighbor]);
    await restoreStageAnnotations(records, epoch, testDb);
    expect(await bankB.toArray()).toEqual([storedFirst, second, neighbor]);
  });

  it('leaves every row untouched when even one sweep target is missing, changed or opaque', async () => {
    await seedChartAndSong(testDb);
    const { annotations } = libraryBank(testDb, 'A');
    const epoch = await readResetEpoch(testDb);
    await annotations.add(first);
    const before = await readLibraryControl(testDb);

    for (const replacement of [
      undefined,
      { ...second, data: { ...second.data, text: 'Concurrent edit' } },
      { ...second, payloadVersion: 2 },
    ]) {
      if (replacement) await annotations.put(replacement);
      await expect(deleteStageAnnotations([first, second], epoch, testDb)).rejects.toThrow(
        /changed/,
      );
      expect(await annotations.toArray()).toEqual(replacement ? [first, replacement] : [first]);
      expect(await readLibraryControl(testDb)).toEqual(before);
    }
  });

  it('rolls back an Undo group on an ID collision and requires every chart', async () => {
    await seedChartAndSong(testDb);
    const { annotations } = libraryBank(testDb, 'A');
    const existing = { ...second, payloadVersion: 2 };
    await annotations.add(existing);
    const epoch = await readResetEpoch(testDb);
    const before = await readLibraryControl(testDb);

    await expect(restoreStageAnnotations([first, second], epoch, testDb)).rejects.toThrow();
    await expect(
      restoreStageAnnotations([first, { ...second, chartId: 'missing' }], epoch, testDb),
    ).rejects.toThrow(/Chart not found/);
    expect(await annotations.toArray()).toEqual([existing]);
    expect(await readLibraryControl(testDb)).toEqual(before);
  });

  it('fences batch deletion and batch restore against a stale reset epoch', async () => {
    await seedChartAndSong(testDb);
    const { annotations } = libraryBank(testDb, 'A');
    await annotations.bulkAdd([first, second]);
    const epoch = await readResetEpoch(testDb);
    await advanceResetEpoch(testDb);

    await expect(deleteStageAnnotations([first, second], epoch, testDb)).rejects.toThrow(/reset/);
    expect(await annotations.toArray()).toEqual([first, second]);
    await annotations.clear();
    await expect(restoreStageAnnotations([first, second], epoch, testDb)).rejects.toThrow(/reset/);
    expect(await annotations.count()).toBe(0);
  });
});

describe('annotation cleanup regressions', () => {
  it('deletes annotations with a deleted chart, repairs orphans, and proves preserving opaque records', async () => {
    await seedChartAndSong(testDb, 'chart-keep', 'song-keep');
    await seedChartAndSong(testDb, 'chart-delete', 'song-delete');
    const blobStore = new IdbBlobStore(testDb);

    await putAnnotation(validAnnotation({ id: 'ann-supported', chartId: 'chart-delete' }), testDb);
    const opaque = {
      id: 'ann-opaque',
      chartId: 'chart-delete',
      pageIndex: 1,
      kind: 'future-kind',
      data: { arbitrary: true },
      updatedAt: 101,
      payloadVersion: 9,
      preservedField: 'keep',
    };
    await libraryBank(testDb, 'A').annotations.put(opaque);
    await putAnnotation(validAnnotation({ id: 'ann-keep', chartId: 'chart-keep' }), testDb);
    await libraryBank(testDb, 'A').annotations.put({
      id: 'ann-orphan',
      chartId: 'missing-chart',
      pageIndex: 0,
      kind: 'text',
      data: { legacy: true },
      updatedAt: 102,
    });

    const deleted = await deleteChartsAtomically(['chart-delete'], testDb, blobStore);
    expect(deleted.deletedAnnotations).toBe(2);
    expect(await libraryBank(testDb, 'A').annotations.get('ann-supported')).toBeUndefined();
    expect(await libraryBank(testDb, 'A').annotations.get('ann-opaque')).toBeUndefined();
    expect(await libraryBank(testDb, 'A').annotations.get('ann-keep')).toEqual(
      validAnnotation({ id: 'ann-keep', chartId: 'chart-keep' }),
    );

    const repaired = await repairDatabaseIntegrity(testDb);
    expect(repaired.deletedOrphanAnnotations).toBe(1);
    expect(await libraryBank(testDb, 'A').annotations.get('ann-orphan')).toBeUndefined();
    expect(await libraryBank(testDb, 'A').annotations.get('ann-keep')).toBeDefined();
  });

  it('clears annotations from both banks on local data reset', async () => {
    await seedChartAndSong(testDb);
    await putAnnotation(validAnnotation({ id: 'ann-a' }), testDb);
    await libraryBank(testDb, 'B').annotations.put({
      id: 'ann-b',
      chartId: 'chart-1',
      pageIndex: 0,
      kind: 'legacy-kind',
      data: { anything: true },
      updatedAt: 2,
    });

    await resetLocalAppData({ db: testDb, blobStore: new IdbBlobStore(testDb) });

    expect(await libraryBank(testDb, 'A').annotations.count()).toBe(0);
    expect(await libraryBank(testDb, 'B').annotations.count()).toBe(0);
  });
});
