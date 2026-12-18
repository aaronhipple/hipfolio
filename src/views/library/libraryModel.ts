import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../../engine/bookPageResolver';
import type { Book, Chart, InstrumentTransposition, PdfFile, Song } from '../../model/types';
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

export interface LibraryPacketModel {
  flattenedPackets: PdfFile[];
  flattenedPacketIdSet: Set<string>;
  packetChartCounts: Map<string, number>;
  hasPermanentCharts: boolean;
}

export function buildLibraryPacketModel(pdfFiles: PdfFile[], charts: Chart[]): LibraryPacketModel {
  const flattenedPackets = pdfFiles
    .filter((p) => p.kind === 'flattened-setlist' && !p.bookId)
    .sort((a, b) => b.createdAt - a.createdAt);
  const flattenedPacketIdSet = new Set(flattenedPackets.map((p) => p.id));

  const packetChartCounts = new Map<string, number>();
  for (const c of charts) {
    if (!c.bookId && c.pdfId && flattenedPacketIdSet.has(c.pdfId)) {
      packetChartCounts.set(c.pdfId, (packetChartCounts.get(c.pdfId) ?? 0) + 1);
    }
  }

  const hasPermanentCharts = charts.some((c) => {
    if (c.bookId || c.chordChart || c.projectIds.length > 0) return true;
    return !(c.pdfId && flattenedPacketIdSet.has(c.pdfId));
  });

  return {
    flattenedPackets,
    flattenedPacketIdSet,
    packetChartCounts,
    hasPermanentCharts,
  };
}

export interface BookChartStats {
  total: number;
  chordCount: number;
}

export interface LibraryBookModel {
  bookChartStatsMap: Map<string, BookChartStats>;
  pdfBooks: Book[];
  chordBooks: Book[];
  activeBookPdfByBookId: Map<string, PdfFile>;
  visibleLibraryCharts: Chart[];
  bookChartCounts: Map<string, number>;
}

export function buildLibraryBookModel(
  books: Book[],
  charts: Chart[],
  pdfFiles: PdfFile[],
  activeInstrument: InstrumentTransposition,
): LibraryBookModel {
  const bookChartStatsMap = new Map<string, BookChartStats>();
  for (const c of charts) {
    if (!c.bookId) continue;
    let stats = bookChartStatsMap.get(c.bookId);
    if (!stats) {
      stats = { total: 0, chordCount: 0 };
      bookChartStatsMap.set(c.bookId, stats);
    }
    stats.total++;
    if (c.chordChart) {
      stats.chordCount++;
    }
  }

  const pdfBooks: Book[] = [];
  const chordBooks: Book[] = [];
  for (const b of books) {
    const stats = bookChartStatsMap.get(b.id);
    const isChord =
      b.id.startsWith('book:ireal-') ||
      (stats !== undefined && stats.total > 0 && stats.chordCount === stats.total);
    if (isChord) {
      chordBooks.push(b);
    } else {
      pdfBooks.push(b);
    }
  }

  const activeBookPdfByBookId = new Map<string, PdfFile>();
  for (const b of books) {
    const pdf = resolveActiveBookPdf(b.id, pdfFiles, activeInstrument);
    if (pdf) activeBookPdfByBookId.set(b.id, pdf);
  }
  for (const p of pdfFiles) {
    if (p.bookId && !activeBookPdfByBookId.has(p.bookId)) {
      const pdf = resolveActiveBookPdf(p.bookId, pdfFiles, activeInstrument);
      if (pdf) activeBookPdfByBookId.set(p.bookId, pdf);
    }
  }

  const visibleLibraryCharts = charts.filter((c) => {
    if (c.chordChart || !c.bookId) return true;
    const resolvedPdf = activeBookPdfByBookId.get(c.bookId);
    return !isBookPageMissingInPdf(c.bookPage, resolvedPdf);
  });

  const bookChartCounts = new Map<string, number>();
  for (const c of visibleLibraryCharts) {
    if (c.bookId) {
      bookChartCounts.set(c.bookId, (bookChartCounts.get(c.bookId) ?? 0) + 1);
    }
  }

  return {
    bookChartStatsMap,
    pdfBooks,
    chordBooks,
    activeBookPdfByBookId,
    visibleLibraryCharts,
    bookChartCounts,
  };
}

export function getAllProjectsBadgeCount(
  visibleLibraryCharts: Chart[],
  hasPermanentCharts: boolean,
  flattenedPacketIdSet: ReadonlySet<string>,
): number {
  if (!hasPermanentCharts) return visibleLibraryCharts.length;
  return visibleLibraryCharts.filter(
    (c) =>
      !(!c.bookId && c.projectIds.length === 0 && c.pdfId && flattenedPacketIdSet.has(c.pdfId)),
  ).length;
}

export function getProjectChartCounts(
  visibleLibraryCharts: Chart[],
  bookProjectMap: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of visibleLibraryCharts) {
    const bookPids = c.bookId ? bookProjectMap.get(c.bookId) : undefined;
    if (!bookPids) {
      for (const pid of c.projectIds) {
        counts.set(pid, (counts.get(pid) ?? 0) + 1);
      }
    } else if (c.projectIds.length === 0) {
      for (const pid of bookPids) {
        counts.set(pid, (counts.get(pid) ?? 0) + 1);
      }
    } else {
      for (const pid of c.projectIds) {
        counts.set(pid, (counts.get(pid) ?? 0) + 1);
      }
      for (const pid of bookPids) {
        if (!c.projectIds.includes(pid)) {
          counts.set(pid, (counts.get(pid) ?? 0) + 1);
        }
      }
    }
  }
  return counts;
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
