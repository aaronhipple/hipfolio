import type { Chart, PdfFile, Song } from '../../model/types';
import type { LibraryBookSortMode, LibraryChartTypeFilter } from './libraryConstants';
import { CANONICAL_TAG_ORDER, titleCollator } from './libraryConstants';

export function makeLibraryScrollResetKey(
  projectId: string | null,
  bookId: string | null,
  search: string,
  tag: string | null,
  sortMode: LibraryBookSortMode,
  chartType: LibraryChartTypeFilter,
): string {
  return `${projectId ?? ''}|${bookId ?? ''}|${search}|${tag ?? ''}|${sortMode}|${chartType}`;
}

export interface SongGroup {
  song: Song;
  charts: Chart[];
}

export type FlatRow =
  | { kind: 'single'; key: string; group: SongGroup; chart: Chart }
  | { kind: 'group'; key: string; group: SongGroup; isExpanded: boolean }
  | { kind: 'subchart'; key: string; group: SongGroup; chart: Chart; idx: number };

export function flattenSongGroups(groups: SongGroup[], expandedIds: Set<string>): FlatRow[] {
  const rows: FlatRow[] = [];
  for (const group of groups) {
    if (group.charts.length === 1) {
      rows.push({
        kind: 'single',
        key: `single:${group.song.id}`,
        group,
        chart: group.charts[0],
      });
    } else {
      const isExpanded = expandedIds.has(group.song.id);
      rows.push({
        kind: 'group',
        key: `group:${group.song.id}`,
        group,
        isExpanded,
      });
      if (isExpanded) {
        group.charts.forEach((chart, idx) => {
          rows.push({
            kind: 'subchart',
            key: `sub:${group.song.id}:${chart.id}`,
            group,
            chart,
            idx,
          });
        });
      }
    }
  }
  return rows;
}

export function scoreSongMetadata(song: Song): number {
  let score = 0;
  if (song.composer?.trim()) score += 3;
  if (song.lyricist?.trim()) score += 2;
  if (song.year !== undefined) score += 2;
  if (song.copyrightStatus && song.copyrightStatus !== 'unknown') score += 2;
  if (song.tags.length > 0) score += 1;
  if (song.aliases.length > 0) score += 1;
  if (!/\([^)]*\)/.test(song.title)) score += 1;
  return score;
}

export function pickBestTargetSong(selectedSongs: Song[]): Song {
  const sorted = [...selectedSongs].sort((a, b) => {
    const scoreDiff = scoreSongMetadata(b) - scoreSongMetadata(a);
    if (scoreDiff !== 0) return scoreDiff;
    const lenDiff = a.title.trim().length - b.title.trim().length;
    if (lenDiff !== 0) return lenDiff;
    return titleCollator.compare(a.title, b.title);
  });
  return sorted[0];
}

export function getPdfGlobalOffset(pdfFile: PdfFile): number {
  const anchors = pdfFile.pageAnchors;
  if (!anchors || anchors.length === 0) return 0;
  const firstAnchor = [...anchors].sort((a, b) => a.bookPage - b.bookPage)[0];
  return firstAnchor.pdfPage - firstAnchor.bookPage;
}

export function formatPageOffset(offset: number): string {
  if (offset > 0) return `+${offset}`;
  return String(offset);
}

export const matchTagToken = (rawTag: string, token: string): boolean => {
  const norm = rawTag.trim().toLowerCase();
  if (!norm) return false;
  if (norm === token || norm.startsWith(token)) return true;
  const hyphenated = norm.replace(/\s+/g, '-');
  return hyphenated === token || hyphenated.startsWith(token);
};

export function sortTagsCanonical(tags: Iterable<string>): string[] {
  const rank = new Map(CANONICAL_TAG_ORDER.map((t, i) => [t, i]));
  return Array.from(tags).sort((a, b) => {
    const ra = rank.get(a.toLowerCase()) ?? 999;
    const rb = rank.get(b.toLowerCase()) ?? 999;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}
