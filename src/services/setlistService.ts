import { SetlistSchema } from '../model/schemas';
import type { Setlist } from '../model/types';
import { db, type HipFolioDb } from '../storage/db';
import { withLibrary } from '../storage/libraryRepository';

export class SetlistAppendError extends Error {
  constructor(readonly code: 'setlist-missing' | 'chart-missing') {
    super(
      code === 'setlist-missing'
        ? 'That setlist no longer exists. Choose another setlist.'
        : 'This chart no longer exists in your library.',
    );
    this.name = 'SetlistAppendError';
  }
}

export async function appendChartToSetlist(
  setlistId: string,
  chartId: string,
  targetDb: HipFolioDb = db,
): Promise<Setlist> {
  return await withLibrary(targetDb, 'rw', ['setlists', 'charts'], async ({ setlists, charts }) => {
    const setlist = await setlists.get(setlistId);
    if (!setlist) throw new SetlistAppendError('setlist-missing');
    if (!(await charts.get(chartId))) throw new SetlistAppendError('chart-missing');

    const updated: Setlist = {
      ...setlist,
      items: [...setlist.items, { id: crypto.randomUUID(), kind: 'chart', chartId }],
      updatedAt: Date.now(),
    };
    // Validate the write without stripping any unrelated fields from existing rows/items.
    SetlistSchema.parse(updated);
    await setlists.put(updated);
    return updated;
  });
}
