import { SetlistSchema } from '../../model/schemas';
import type {
  Setlist,
  SetlistChartItem,
  SetlistItem,
  SetlistPlaceholderItem,
} from '../../model/types';
import { db, type HipFolioDb } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import { renumberDefaultSections } from './setlistModel';

type ItemPatch =
  | { kind: 'section'; fields: { title: string } }
  | {
      kind: 'chart';
      fields: Partial<
        Pick<SetlistChartItem, 'targetKey' | 'instrumentOverride' | 'tempo' | 'note'>
      >;
    }
  | {
      kind: 'placeholder';
      fields: Partial<Pick<SetlistPlaceholderItem, 'title' | 'key' | 'tempo' | 'note'>>;
    };

type ChartLink = {
  itemId: string;
  kind: 'chart' | 'placeholder';
  chartId: string;
  matchTitle?: string;
};

export type SetlistEdit =
  | { type: 'rename'; name: string }
  | { type: 'project'; projectId: string | undefined }
  | { type: 'append'; items: SetlistItem[] }
  | { type: 'patch'; itemId: string; patch: ItemPatch }
  | { type: 'sectionPreset'; itemId: string; title: string }
  | { type: 'link'; links: ChartLink[] }
  | { type: 'unlink'; itemId: string; expectedChartId: string; title: string }
  | { type: 'remove'; itemId: string }
  | { type: 'move'; itemId: string; anchorId: string; position: 'before' | 'after' };

export class SetlistEditError extends Error {}

function hasFieldChanges(item: object, fields: object): boolean {
  const record = item as unknown as Record<string, unknown>;
  return Object.entries(fields).some(([key, value]) => record[key] !== value);
}

/** Apply only the requested change to the latest row and return the resulting persisted setlist. */
export async function saveSetlistEdit(
  setlistId: string,
  edit: SetlistEdit,
  targetDb: HipFolioDb = db,
): Promise<Setlist> {
  return withLibrary(targetDb, 'rw', ['setlists', 'charts'], async ({ setlists, charts }) => {
    const saved = await setlists.get(setlistId);
    if (!saved) throw new SetlistEditError('This setlist no longer exists.');

    const items = [...saved.items];
    const indexOf = (id: string) => {
      const index = items.findIndex((item) => item.id === id);
      if (index === -1) throw new SetlistEditError('This setlist item no longer exists.');
      return index;
    };
    const incompatible = () =>
      new SetlistEditError('This setlist item changed. Reopen the editor and try again.');
    const requireCharts = async (ids: string[]) => {
      if ((await charts.bulkGet([...new Set(ids)])).some((chart) => !chart)) {
        throw new SetlistEditError('A selected chart no longer exists in your library.');
      }
    };

    switch (edit.type) {
      case 'rename':
        if (saved.name === edit.name) return saved;
        saved.name = edit.name;
        break;
      case 'project':
        if (saved.projectId === edit.projectId) return saved;
        saved.projectId = edit.projectId;
        break;
      case 'append':
        if (!edit.items.length) return saved;
        await requireCharts(
          edit.items.flatMap((item) => (item.kind === 'chart' ? [item.chartId] : [])),
        );
        items.push(...edit.items);
        break;
      case 'patch': {
        const index = indexOf(edit.itemId);
        const item = items[index];
        const patch = edit.patch;
        if (item.kind === 'chart' && patch.kind === 'chart') {
          if (!hasFieldChanges(item, patch.fields)) return saved;
          items[index] = { ...item, ...patch.fields };
        } else if (item.kind === 'placeholder' && patch.kind === 'placeholder') {
          if (!hasFieldChanges(item, patch.fields)) return saved;
          items[index] = { ...item, ...patch.fields };
        } else if (item.kind === 'section' && patch.kind === 'section') {
          if (item.title === patch.fields.title) return saved;
          items[index] = { ...item, title: patch.fields.title };
        } else {
          throw incompatible();
        }
        break;
      }
      case 'sectionPreset': {
        const index = indexOf(edit.itemId);
        const item = items[index];
        if (item.kind !== 'section') throw incompatible();
        if (item.title !== edit.title) {
          items[index] = { ...item, title: edit.title };
        }
        break;
      }
      case 'link':
        if (!edit.links.length) return saved;
        await requireCharts(edit.links.map(({ chartId }) => chartId));
        for (const { itemId, kind, chartId, matchTitle } of edit.links) {
          const index = indexOf(itemId);
          const item = items[index];
          if (item.kind === 'chart' && kind === 'chart') {
            items[index] = { ...item, chartId };
          } else if (
            item.kind === 'placeholder' &&
            kind === 'placeholder' &&
            (matchTitle === undefined || item.title === matchTitle)
          ) {
            items[index] = {
              id: item.id,
              kind: 'chart',
              chartId,
              targetKey: item.key,
              tempo: item.tempo,
              note: item.note,
            };
          } else {
            throw incompatible();
          }
        }
        break;
      case 'unlink': {
        const index = indexOf(edit.itemId);
        const item = items[index];
        if (item.kind !== 'chart' || item.chartId !== edit.expectedChartId) throw incompatible();
        items[index] = {
          id: item.id,
          kind: 'placeholder',
          title: edit.title,
          key: item.targetKey,
          tempo: item.tempo,
          note: item.note,
        };
        break;
      }
      case 'remove':
        items.splice(indexOf(edit.itemId), 1);
        break;
      case 'move': {
        const from = indexOf(edit.itemId);
        if (edit.itemId === edit.anchorId) return saved;
        const [item] = items.splice(from, 1);
        items.splice(indexOf(edit.anchorId) + (edit.position === 'after' ? 1 : 0), 0, item);
        break;
      }
    }

    if (edit.type !== 'rename' && edit.type !== 'project') {
      const renumber =
        edit.type === 'move' ||
        edit.type === 'remove' ||
        edit.type === 'append' ||
        edit.type === 'sectionPreset';
      const nextItems = renumber ? renumberDefaultSections(items) : items;
      if (
        nextItems.length === saved.items.length &&
        nextItems.every((item, index) => item === saved.items[index])
      ) {
        return saved;
      }
      saved.items = nextItems;
    }
    saved.updatedAt = Date.now();
    SetlistSchema.parse(saved);
    await setlists.put(saved);
    return saved;
  });
}
