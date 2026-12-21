import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Chart, Setlist, SetlistItem } from '../model/types';
import {
  createDb,
  type HipFolioDb,
  libraryBank,
  putChart,
  putSetlist,
  readLibraryControl,
} from '../storage/db';
import { appendChartToSetlist, SetlistAppendError } from './setlistService';

function makeChart(id: string, overrides: Partial<Chart> = {}): Chart {
  return {
    id,
    songId: 'song-1',
    bookId: 'book-1',
    bookPage: 10,
    pdfStartPage: 12,
    pdfPages: [12, 13],
    pageCount: 2,
    key: { pitchClass: 7, display: 'Gm', quality: 'min' },
    writtenFor: 'Eb',
    label: `Chart ${id}`,
    supersededPdfHashes: [],
    projectIds: ['proj-1'],
    tags: ['tag-1'],
    updatedAt: 50,
    ...overrides,
  };
}

function makeExistingItems(): SetlistItem[] {
  return [
    { id: 'section-1', kind: 'section', title: 'Set 1' },
    {
      id: 'item-existing-chart',
      kind: 'chart',
      chartId: 'chart-existing',
      targetKey: { pitchClass: 5, display: 'F', quality: 'maj' },
      instrumentOverride: 'Bb',
      tempo: '120',
      note: 'straight',
    },
    {
      id: 'item-placeholder',
      kind: 'placeholder',
      title: 'By Ear Blues',
      songId: 'song-missing',
      key: { pitchClass: 2, display: 'D', quality: 'maj' },
      tempo: '90',
      note: 'ballad',
      sourceHint: { pdfFilename: 'RealBook.pdf', startPage: 3, pageCount: 1 },
    },
    { id: 'section-2', kind: 'section', title: 'Set 2' },
  ];
}

function makeSetlist(overrides: Partial<Setlist> = {}): Setlist {
  return {
    id: 'setlist-1',
    name: 'Friday Gig',
    projectId: 'proj-1',
    items: makeExistingItems(),
    updatedAt: 100,
    ...overrides,
  };
}

async function captureAppendError(promise: Promise<unknown>): Promise<SetlistAppendError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SetlistAppendError);
  return caught as SetlistAppendError;
}

describe('setlistService.appendChartToSetlist', () => {
  let db: HipFolioDb;

  beforeEach(async () => {
    db = createDb(`test-setlist-service-${crypto.randomUUID()}`);
    await db.open();
  });

  afterEach(async () => {
    db.close();
    await db.delete();
  });

  it('appends an ordinary chart item with the exact chartId and a new stable ID while preserving existing items and metadata', async () => {
    const existingSetlist = makeSetlist();
    const existingChart = makeChart('chart-1');
    await putSetlist(existingSetlist, db);
    await putChart(existingChart, db);
    await putChart(makeChart('chart-existing'), db);
    const beforeControl = await readLibraryControl(db);

    const updated = await appendChartToSetlist(existingSetlist.id, existingChart.id, db);

    expect(updated.id).toBe(existingSetlist.id);
    expect(updated.name).toBe(existingSetlist.name);
    expect(updated.projectId).toBe(existingSetlist.projectId);
    expect(updated.updatedAt).toBeGreaterThan(existingSetlist.updatedAt);
    expect(updated.items.slice(0, -1)).toEqual(existingSetlist.items);

    const added = updated.items.at(-1);
    expect(added).toBeDefined();
    expect(added).toMatchObject({ kind: 'chart', chartId: 'chart-1' });
    expect(Object.keys(added ?? {}).sort()).toEqual(['chartId', 'id', 'kind']);
    if (added?.kind !== 'chart') throw new Error('Expected appended chart item');
    expect(typeof added.id).toBe('string');
    expect(added.id.length).toBeGreaterThan(0);
    expect(added.id).not.toBe(existingChart.id);
    expect(new Set(updated.items.map((item) => item.id)).size).toBe(updated.items.length);

    expect(await libraryBank(db, 'A').setlists.get(existingSetlist.id)).toEqual(updated);
    // Appending reads the chart existence but never mutates the chart or its pins.
    expect(await libraryBank(db, 'A').charts.get(existingChart.id)).toEqual(existingChart);
    expect(await readLibraryControl(db)).toEqual({
      ...beforeControl,
      revision: beforeControl.revision + 1,
    });
  });

  it('preserves forward-compatible fields on existing rows and items without stripping them', async () => {
    const legacyItem = {
      id: 'legacy-item',
      kind: 'chart' as const,
      chartId: 'chart-existing',
      legacyStageCue: 'wait for sax',
    };
    const rawSetlist = {
      ...makeSetlist({ items: [legacyItem] }),
      legacyCuratorNote: 'keep me',
    } as unknown as Setlist;
    await libraryBank(db, 'A').setlists.put(rawSetlist);
    await libraryBank(db, 'A').charts.put(makeChart('chart-1'));

    const updated = await appendChartToSetlist(rawSetlist.id, 'chart-1', db);

    const updatedRecord = updated as unknown as Record<string, unknown>;
    const preservedItem = updated.items[0] as unknown as Record<string, unknown>;
    expect(updatedRecord.legacyCuratorNote).toBe('keep me');
    expect(preservedItem.legacyStageCue).toBe('wait for sax');
    expect(updated.items).toHaveLength(2);
    expect(updated.items[1]).toMatchObject({ kind: 'chart', chartId: 'chart-1' });

    const persisted = (await libraryBank(db, 'A').setlists.get(rawSetlist.id)) as unknown as Record<
      string,
      unknown
    >;
    expect(persisted.legacyCuratorNote).toBe('keep me');
  });

  it('appends against the latest saved setlist and preserves edits committed by another connection', async () => {
    const original = makeSetlist({
      items: [{ id: 'original-item', kind: 'chart', chartId: 'chart-existing' }],
    });
    await putSetlist(original, db);
    await putChart(makeChart('chart-1'), db);

    const lateSection: SetlistItem = { id: 'late-section', kind: 'section', title: 'Encore' };
    const latePlaceholder: SetlistItem = {
      id: 'late-placeholder',
      kind: 'placeholder',
      title: 'By Ear Encore',
      tempo: '90',
      note: 'ballad',
    };
    const editorConnection = createDb(db.name);
    try {
      await editorConnection.open();
      await putSetlist(
        {
          ...original,
          name: 'Friday Gig (updated)',
          projectId: 'proj-2',
          items: [...original.items, lateSection, latePlaceholder],
          updatedAt: 200,
        },
        editorConnection,
      );
    } finally {
      editorConnection.close();
    }

    const updated = await appendChartToSetlist(original.id, 'chart-1', db);

    expect(updated.name).toBe('Friday Gig (updated)');
    expect(updated.projectId).toBe('proj-2');
    expect(updated.items.slice(0, -1)).toEqual([...original.items, lateSection, latePlaceholder]);
    expect(updated.items.at(-1)).toMatchObject({ kind: 'chart', chartId: 'chart-1' });
    expect(await libraryBank(db, 'A').setlists.get(original.id)).toEqual(updated);
  });

  it('allows intentional repeats of the same chart with distinct stable item IDs in order', async () => {
    const emptySetlist = makeSetlist({ items: [] });
    await putSetlist(emptySetlist, db);
    await putChart(makeChart('chart-1'), db);

    const first = await appendChartToSetlist(emptySetlist.id, 'chart-1', db);
    const second = await appendChartToSetlist(emptySetlist.id, 'chart-1', db);

    expect(first.items).toHaveLength(1);
    expect(second.items).toHaveLength(2);
    const [firstItem, secondItem] = second.items;
    if (firstItem?.kind !== 'chart' || secondItem?.kind !== 'chart') {
      throw new Error('Expected two chart items');
    }
    expect(firstItem.chartId).toBe('chart-1');
    expect(secondItem.chartId).toBe('chart-1');
    expect(firstItem.id).not.toBe(secondItem.id);
    expect(first.items[0]).toEqual(firstItem);
    expect(await libraryBank(db, 'A').setlists.get(emptySetlist.id)).toEqual(second);
  });

  it('fails with setlist-missing and writes nothing when the destination setlist no longer exists', async () => {
    const existing = makeSetlist();
    const other = makeSetlist({ id: 'setlist-other', name: 'Other Gig', items: [] });
    await putSetlist(existing, db);
    await putSetlist(other, db);
    await putChart(makeChart('chart-1'), db);
    const beforeControl = await readLibraryControl(db);

    const error = await captureAppendError(appendChartToSetlist('deleted-setlist', 'chart-1', db));

    expect(error.code).toBe('setlist-missing');
    expect(error.message).toBe('That setlist no longer exists. Choose another setlist.');
    expect(await libraryBank(db, 'A').setlists.get('deleted-setlist')).toBeUndefined();
    expect(await libraryBank(db, 'A').setlists.get(existing.id)).toEqual(existing);
    expect(await libraryBank(db, 'A').setlists.get(other.id)).toEqual(other);
    expect(await readLibraryControl(db)).toEqual(beforeControl);
  });

  it('fails with chart-missing and leaves the setlist untouched when the chart no longer exists', async () => {
    const existing = makeSetlist();
    await putSetlist(existing, db);
    await putChart(makeChart('chart-existing'), db);
    const beforeControl = await readLibraryControl(db);

    const error = await captureAppendError(appendChartToSetlist(existing.id, 'deleted-chart', db));

    expect(error.code).toBe('chart-missing');
    expect(error.message).toBe('This chart no longer exists in your library.');
    expect(await libraryBank(db, 'A').setlists.get(existing.id)).toEqual(existing);
    expect(await readLibraryControl(db)).toEqual(beforeControl);
  });

  it('reads and writes only the active metadata bank and increments its revision', async () => {
    const retiredSetlist = makeSetlist({
      id: 'setlist-bank',
      name: 'Retired Bank',
      items: [{ id: 'retired-item', kind: 'chart', chartId: 'chart-retired' }],
    });
    const activeSetlist = makeSetlist({
      id: 'setlist-bank',
      name: 'Active Bank',
      items: [{ id: 'active-item', kind: 'chart', chartId: 'chart-active' }],
    });
    await libraryBank(db, 'A').setlists.put(retiredSetlist);
    await libraryBank(db, 'A').charts.put(makeChart('chart-retired'));
    await libraryBank(db, 'A').charts.put(makeChart('chart-active'));
    await libraryBank(db, 'B').setlists.put(activeSetlist);
    await libraryBank(db, 'B').charts.put(makeChart('chart-active'));
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 7 });

    const updated = await appendChartToSetlist('setlist-bank', 'chart-active', db);

    expect(updated.name).toBe('Active Bank');
    expect(updated.items.slice(0, -1)).toEqual(activeSetlist.items);
    expect(updated.items.at(-1)).toMatchObject({ kind: 'chart', chartId: 'chart-active' });
    expect(await libraryBank(db, 'B').setlists.get('setlist-bank')).toEqual(updated);
    expect(await libraryBank(db, 'A').setlists.get('setlist-bank')).toEqual(retiredSetlist);
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'B', revision: 8 });

    const missingInActive = await captureAppendError(
      appendChartToSetlist('setlist-bank', 'chart-retired', db),
    );
    expect(missingInActive.code).toBe('chart-missing');
    expect(await libraryBank(db, 'B').setlists.get('setlist-bank')).toEqual(updated);
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'B', revision: 8 });

    await libraryBank(db, 'A').setlists.put(makeSetlist({ id: 'retired-only', items: [] }));
    const missingSetlist = await captureAppendError(
      appendChartToSetlist('retired-only', 'chart-active', db),
    );
    expect(missingSetlist.code).toBe('setlist-missing');
    expect(await libraryBank(db, 'A').setlists.get('retired-only')).toBeDefined();
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'B', revision: 8 });
  });
});
