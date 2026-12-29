import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Setlist, SetlistItem } from '../../model/types';
import { appendChartToSetlist } from '../../services/setlistService';
import { createDb, type HipFolioDb, putChart, putSetlist } from '../../storage/db';
import { saveSetlistEdit } from './saveSetlistEdit';

const tune = { kind: 'chart', id: 'tune', chartId: 'original-chart', tempo: '120' } as const;
const placeholder = { kind: 'placeholder', id: 'vamp', title: 'Vamp', note: 'Bass intro' } as const;
const section = (id: string, title: string): SetlistItem => ({ kind: 'section', id, title });
const setlist: Setlist = {
  id: 'gig',
  name: 'Gig',
  projectId: 'old',
  items: [section('one', 'Set 1'), tune, section('two', 'Set 2'), placeholder],
  updatedAt: 1,
};

let db: HipFolioDb;
let other: HipFolioDb;

beforeEach(async () => {
  db = createDb(`test-setlist-edit-${crypto.randomUUID()}`);
  other = createDb(db.name);
  await putSetlist(setlist, db);
  await other.open();
  await putChart(
    {
      id: 'new-chart',
      songId: 'song',
      pageCount: 1,
      tags: [],
      projectIds: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    db,
  );
});

afterEach(async () => {
  other.close();
  await db.delete();
});

describe('saveSetlistEdit', () => {
  it('layers a delayed note patch onto the latest chart, tempo and key by slot ID', async () => {
    const targetKey = { pitchClass: 7, display: 'G', quality: 'maj' } as const;
    await putSetlist(
      {
        ...setlist,
        items: [placeholder, { ...tune, chartId: 'new-chart', tempo: '90', targetKey }],
      },
      other,
    );

    await saveSetlistEdit(
      'gig',
      { type: 'patch', itemId: tune.id, patch: { kind: 'chart', fields: { note: 'Drum intro' } } },
      db,
    );

    expect((await db.setlists.get('gig'))?.items).toEqual([
      placeholder,
      { ...tune, chartId: 'new-chart', tempo: '90', targetKey, note: 'Drum intro' },
    ]);
  });

  it('rejects a stale patch after unlink and missing slots without recreating references', async () => {
    await saveSetlistEdit(
      'gig',
      { type: 'unlink', itemId: tune.id, expectedChartId: tune.chartId, title: 'Tune' },
      other,
    );
    const unlinked = await db.setlists.get('gig');
    const patch = {
      type: 'patch',
      itemId: tune.id,
      patch: { kind: 'chart', fields: { note: 'Late note' } },
    } as const;
    await expect(saveSetlistEdit('gig', patch, db)).rejects.toThrow('item changed');
    expect(await db.setlists.get('gig')).toEqual(unlinked);

    await saveSetlistEdit('gig', { type: 'remove', itemId: tune.id }, other);
    await expect(saveSetlistEdit('gig', patch, db)).rejects.toThrow('item no longer exists');
    await expect(
      saveSetlistEdit(
        'gig',
        { type: 'move', itemId: placeholder.id, anchorId: tune.id, position: 'after' },
        db,
      ),
    ).rejects.toThrow('item no longer exists');
    expect((await db.setlists.get('gig'))?.items).toEqual([
      section('one', 'Set 1'),
      section('two', 'Set 2'),
      placeholder,
    ]);
  });

  it('rejects making a slot chartless after its chart was replaced', async () => {
    await saveSetlistEdit(
      'gig',
      { type: 'link', links: [{ kind: 'chart', itemId: tune.id, chartId: 'new-chart' }] },
      other,
    );
    const replaced = await db.setlists.get('gig');

    await expect(
      saveSetlistEdit(
        'gig',
        { type: 'unlink', itemId: tune.id, expectedChartId: tune.chartId, title: 'Old Tune' },
        db,
      ),
    ).rejects.toThrow('item changed');
    expect(await db.setlists.get('gig')).toEqual(replaced);
    expect(replaced?.items[1]).toEqual({ ...tune, chartId: 'new-chart' });
  });

  it('moves only the requested slot, retaining an unseen reorder and append and renumbering sections', async () => {
    await saveSetlistEdit(
      'gig',
      { type: 'move', itemId: 'two', anchorId: 'one', position: 'before' },
      other,
    );
    const appended = await appendChartToSetlist('gig', 'new-chart', other);
    await saveSetlistEdit(
      'gig',
      { type: 'move', itemId: placeholder.id, anchorId: tune.id, position: 'before' },
      db,
    );

    expect((await db.setlists.get('gig'))?.items).toEqual([
      section('two', 'Set 1'),
      section('one', 'Set 2'),
      placeholder,
      tune,
      appended.items.at(-1),
    ]);
  });

  it('preserves an explicitly typed Set N title on patch while structural moves still renumber', async () => {
    await saveSetlistEdit(
      'gig',
      { type: 'patch', itemId: 'one', patch: { kind: 'section', fields: { title: 'Set 5' } } },
      db,
    );
    expect((await db.setlists.get('gig'))?.items[0]).toEqual(section('one', 'Set 5'));

    await saveSetlistEdit(
      'gig',
      { type: 'move', itemId: 'two', anchorId: 'one', position: 'before' },
      db,
    );
    expect((await db.setlists.get('gig'))?.items.slice(0, 2)).toEqual([
      section('two', 'Set 1'),
      section('one', 'Set 2'),
    ]);
  });

  it('renumbers default sections for a section preset but not for typed patches', async () => {
    await saveSetlistEdit(
      'gig',
      { type: 'patch', itemId: 'one', patch: { kind: 'section', fields: { title: 'Set 5' } } },
      db,
    );
    expect((await db.setlists.get('gig'))?.items[0]).toEqual(section('one', 'Set 5'));

    await saveSetlistEdit('gig', { type: 'sectionPreset', itemId: 'two', title: 'Set 1' }, db);
    expect((await db.setlists.get('gig'))?.items.slice(0, 3)).toEqual([
      section('one', 'Set 1'),
      tune,
      section('two', 'Set 2'),
    ]);

    await saveSetlistEdit(
      'gig',
      { type: 'patch', itemId: 'two', patch: { kind: 'section', fields: { title: 'Set 9' } } },
      db,
    );
    expect((await db.setlists.get('gig'))?.items.slice(0, 3)).toEqual([
      section('one', 'Set 1'),
      tune,
      section('two', 'Set 9'),
    ]);
  });

  it('skips writing a no-op section patch inside the transaction', async () => {
    const before = await db.setlists.get('gig');
    await new Promise((resolve) => setTimeout(resolve, 2));
    await saveSetlistEdit(
      'gig',
      { type: 'patch', itemId: 'one', patch: { kind: 'section', fields: { title: 'Set 1' } } },
      db,
    );
    expect(await db.setlists.get('gig')).toEqual(before);
  });

  it('keeps the last explicit project choice, including a return to the stale snapshot value', async () => {
    await Promise.all([
      saveSetlistEdit('gig', { type: 'project', projectId: 'new' }, db),
      saveSetlistEdit('gig', { type: 'project', projectId: setlist.projectId }, db),
    ]);
    expect((await db.setlists.get('gig'))?.projectId).toBe('old');
  });

  it('links with the latest placeholder details and rejects new references to a deleted chart', async () => {
    await saveSetlistEdit(
      'gig',
      {
        type: 'patch',
        itemId: placeholder.id,
        patch: { kind: 'placeholder', fields: { note: 'New intro', tempo: '85' } },
      },
      other,
    );
    await saveSetlistEdit(
      'gig',
      {
        type: 'link',
        links: [{ kind: 'placeholder', itemId: placeholder.id, chartId: 'new-chart' }],
      },
      db,
    );
    const linked = await db.setlists.get('gig');
    expect(linked?.items.at(-1)).toMatchObject({
      id: placeholder.id,
      kind: 'chart',
      chartId: 'new-chart',
      note: 'New intro',
      tempo: '85',
    });

    await expect(
      saveSetlistEdit('gig', { type: 'append', items: [section('three', 'Set 1'), tune] }, db),
    ).rejects.toThrow('chart no longer exists');
    expect(await db.setlists.get('gig')).toEqual(linked);
  });
});
