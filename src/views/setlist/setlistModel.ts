import { parseTextSetlist } from '../../engine/textSetlistParser';
import type { Chart, InstrumentTransposition, SetlistItem, Song } from '../../model/types';

export const MAX_VISIBLE_PICKER_CHARTS = 100;

export const titleCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

export interface PickerSongGroup {
  song: Song;
  charts: Chart[];
}

export const CANONICAL_TRANSPOSITION_ORDER: readonly InstrumentTransposition[] = [
  'C',
  'Bb',
  'Eb',
  'Bass',
];

export const TRANSPOSITION_LABELS: Record<InstrumentTransposition, string> = {
  C: 'C',
  Bb: 'B♭',
  Eb: 'E♭',
  Bass: 'Bass',
};

export const matchTagToken = (rawTag: string, token: string): boolean => {
  const norm = rawTag.trim().toLowerCase();
  if (!norm) return false;
  if (norm === token || norm.startsWith(token)) return true;
  const hyphenated = norm.replace(/\s+/g, '-');
  return hyphenated === token || hyphenated.startsWith(token);
};

/**
 * Automatically renumbers default `Set N` sections sequentially (1-based)
 * while preserving custom section titles (e.g. "Encore", "Extras", "Dinner Set").
 */
export function renumberDefaultSections(items: SetlistItem[]): SetlistItem[] {
  let defaultSetIndex = 1;
  return items.map((item) => {
    if (item.kind !== 'section') {
      return item;
    }
    if (/^set\s+\d+$/i.test(item.title.trim())) {
      const newTitle = `Set ${defaultSetIndex++}`;
      if (item.title === newTitle) return item;
      return { ...item, title: newTitle };
    }
    return item;
  });
}

export interface PastePreviewSummary {
  tunes: number;
  sections: number;
  keyed: number;
}

/**
 * Live lightweight summary for the Paste Setlist modal.
 */
export function summarizePastePreview(pasteText: string): PastePreviewSummary | null {
  if (!pasteText.trim()) return null;
  const lines = parseTextSetlist(pasteText);
  if (lines.length === 0) return null;
  let sections = 0;
  let tunes = 0;
  let keyed = 0;
  for (const l of lines) {
    if (l.type === 'section') sections += 1;
    else {
      tunes += 1;
      if (l.key) keyed += 1;
    }
  }
  return { tunes, sections, keyed };
}

/**
 * Counts how many times each songId is currently in the setlist.
 */
export function countSetlistSongs(
  items: readonly SetlistItem[],
  chartsMap: ReadonlyMap<string, Chart>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.kind === 'chart') {
      const c = chartsMap.get(item.chartId);
      if (c) counts.set(c.songId, (counts.get(c.songId) ?? 0) + 1);
    } else if (item.kind === 'placeholder' && item.songId) {
      counts.set(item.songId, (counts.get(item.songId) ?? 0) + 1);
    }
  }
  return counts;
}
