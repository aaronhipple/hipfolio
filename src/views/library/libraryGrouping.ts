import { sortChartsByPreference } from '../../engine/chartPriority';
import {
  type LibrarySearchIndex,
  matchesQueryTokens,
  normalizeSearchText,
} from '../../engine/searchIndex';
import type { Book, Chart, InstrumentTransposition, PdfFile, Song } from '../../model/types';
import type { LibraryBookSortMode, LibraryChartTypeFilter } from './libraryConstants';
import { titleCollator } from './libraryConstants';
import { matchTagToken, type SongGroup, sortTagsCanonical } from './libraryModel';

export type LibraryScopeMode = 'project' | 'all';

export interface LibraryQueryTokens {
  q: string;
  tagQueryTokens: string[];
  textQueryTokens: string[];
}

/** Split raw Library search input into the normalized text and strict/tag-token queries. */
export function tokenizeLibraryQuery(searchQuery: string): LibraryQueryTokens {
  const q = searchQuery.trim().toLowerCase();
  const rawTokens = searchQuery.trim().split(/\s+/).filter(Boolean);
  const tagQueryTokens: string[] = [];
  const textParts: string[] = [];

  for (const token of rawTokens) {
    if (token.startsWith('#')) {
      const stripped = token.slice(1).toLowerCase();
      if (stripped.length > 0) {
        tagQueryTokens.push(stripped);
      }
    } else {
      textParts.push(token);
    }
  }

  const normText = normalizeSearchText(textParts.join(' '));
  return {
    q,
    tagQueryTokens,
    textQueryTokens: normText ? normText.split(' ').filter(Boolean) : [],
  };
}

export interface LibraryQueryMatchInput {
  chart: Chart;
  songMap: ReadonlyMap<string, Song>;
  searchIndex: LibrarySearchIndex;
  selectedTag: string | null;
  tagQueryTokens: readonly string[];
  textQueryTokens: readonly string[];
}

/** Match one chart using the same selected-tag, #tag, and indexed-text rules as the Library. */
export function matchesLibraryQuery({
  chart,
  songMap,
  searchIndex,
  selectedTag,
  tagQueryTokens,
  textQueryTokens,
}: LibraryQueryMatchInput): boolean {
  const song = selectedTag || tagQueryTokens.length > 0 ? songMap.get(chart.songId) : undefined;

  if (selectedTag) {
    const hasSongTag = song?.tags.some((t) => t.trim().toLowerCase() === selectedTag) ?? false;
    const hasChartTag = chart.tags.some((t) => t.trim().toLowerCase() === selectedTag);
    if (!hasSongTag && !hasChartTag) return false;
  }

  if (tagQueryTokens.length > 0) {
    for (const token of tagQueryTokens) {
      const hasSongTag = song?.tags.some((t) => matchTagToken(t, token)) ?? false;
      const hasChartTag = chart.tags.some((t) => matchTagToken(t, token));
      if (!hasSongTag && !hasChartTag) return false;
    }
  }

  if (textQueryTokens.length === 0) return true;
  const chartHaystack = searchIndex.chartHaystackById.get(chart.id);
  if (chartHaystack) {
    return matchesQueryTokens(chartHaystack, textQueryTokens);
  }
  const songEntry = searchIndex.bySongId.get(chart.songId);
  return songEntry ? matchesQueryTokens(songEntry.fullHaystack, textQueryTokens) : false;
}

function chartBelongsToProject(
  chart: Chart,
  projectId: string,
  bookProjectMap: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (chart.projectIds.includes(projectId)) return true;
  return chart.bookId ? (bookProjectMap.get(chart.bookId)?.has(projectId) ?? false) : false;
}

export interface AvailableLibraryTagsInput {
  charts: readonly Chart[];
  songMap: ReadonlyMap<string, Song>;
  selectedBook: Book | null;
  currentProjectId: string | null;
  scopeMode: LibraryScopeMode;
  bookProjectMap: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Collect normalized tags from the current Book or Project scope. */
export function getAvailableLibraryTags({
  charts,
  songMap,
  selectedBook,
  currentProjectId,
  scopeMode,
  bookProjectMap,
}: AvailableLibraryTagsInput): string[] {
  const tagSet = new Set<string>();
  const isBookScoped = selectedBook !== null;
  const isProjectScoped = !isBookScoped && currentProjectId !== null && scopeMode === 'project';

  for (const chart of charts) {
    if (isBookScoped && chart.bookId !== selectedBook.id) continue;
    if (
      isProjectScoped &&
      currentProjectId !== null &&
      !chartBelongsToProject(chart, currentProjectId, bookProjectMap)
    ) {
      continue;
    }
    const song = songMap.get(chart.songId);
    if (song) {
      for (const tag of song.tags) {
        if (tag.trim()) tagSet.add(tag.trim().toLowerCase());
      }
    }
    for (const tag of chart.tags) {
      if (tag.trim()) tagSet.add(tag.trim().toLowerCase());
    }
  }
  return sortTagsCanonical(tagSet);
}

export interface LibraryGroupingInput {
  charts: readonly Chart[];
  songMap: ReadonlyMap<string, Song>;
  searchIndex: LibrarySearchIndex;
  query: LibraryQueryTokens;
  selectedTag: string | null;
  chartTypeFilter: LibraryChartTypeFilter;
  scopeMode: LibraryScopeMode;
  bookSortMode: LibraryBookSortMode;
  currentProjectId: string | null;
  selectedBook: Book | null;
  activeBookPdf: PdfFile | null;
  selectedPacketPdfId: string | null;
  flattenedPacketIdSet: ReadonlySet<string>;
  hasPermanentCharts: boolean;
  hasPdfCharts: boolean;
  hasChordCharts: boolean;
  bookProjectMap: ReadonlyMap<string, ReadonlySet<string>>;
  isChartMissingInBookPdf: (chart: Chart) => boolean;
  isBookPageMissingInPdf: (bookPage: number | undefined, pdfFile: PdfFile | undefined) => boolean;
  preferredBookIds: string[];
  preferredRankMap: Map<string, number>;
  activeInstrument: InstrumentTransposition;
  bookTitlesById: Map<string, string>;
  pdfMap: Map<string, PdfFile>;
  bookPdfsByBookId: Map<string, PdfFile[]>;
  showMissing: boolean;
}

export interface LibraryGroupingResult {
  mainGroups: SongGroup[];
  otherGroups: SongGroup[];
  totalMainChartCount: number;
}

/** Filter, partition, group, and sort Library charts without reading application state. */
export function buildLibraryGrouping({
  charts,
  songMap,
  searchIndex,
  query,
  selectedTag,
  chartTypeFilter,
  scopeMode,
  bookSortMode,
  currentProjectId,
  selectedBook,
  activeBookPdf,
  selectedPacketPdfId,
  flattenedPacketIdSet,
  hasPermanentCharts,
  hasPdfCharts,
  hasChordCharts,
  bookProjectMap,
  isChartMissingInBookPdf,
  isBookPageMissingInPdf,
  preferredBookIds,
  preferredRankMap,
  activeInstrument,
  bookTitlesById,
  pdfMap,
  bookPdfsByBookId,
  showMissing,
}: LibraryGroupingInput): LibraryGroupingResult {
  const { q, tagQueryTokens, textQueryTokens } = query;
  const isBookScoped = selectedBook !== null;
  const isPacketScoped = !isBookScoped && selectedPacketPdfId !== null;
  const isProjectScoped =
    !isBookScoped && !isPacketScoped && currentProjectId !== null && scopeMode === 'project';
  const isAllProjectsDefault = !isBookScoped && !isPacketScoped && !isProjectScoped;
  const mainList: Chart[] = [];
  const otherList: Chart[] = [];

  for (const chart of charts) {
    if (
      !matchesLibraryQuery({
        chart,
        songMap,
        searchIndex,
        selectedTag,
        tagQueryTokens,
        textQueryTokens,
      })
    ) {
      continue;
    }

    if (isBookScoped) {
      if (chart.bookId === selectedBook.id) {
        if (!showMissing && isBookPageMissingInPdf(chart.bookPage, activeBookPdf ?? undefined)) {
          continue;
        }
        mainList.push(chart);
      }
      continue;
    }

    if (isPacketScoped) {
      if (!chart.bookId && chart.pdfId === selectedPacketPdfId) {
        mainList.push(chart);
      }
      continue;
    }

    if (isChartMissingInBookPdf(chart)) continue;

    // Keep un-promoted flattened-setlist charts out of default "All Projects" browse when permanent
    // charts exist (still findable via search or under the Setlist Packets sidebar section).
    if (
      isAllProjectsDefault &&
      hasPermanentCharts &&
      q.length === 0 &&
      !chart.bookId &&
      chart.projectIds.length === 0 &&
      chart.pdfId &&
      flattenedPacketIdSet.has(chart.pdfId)
    ) {
      continue;
    }

    if (hasPdfCharts && hasChordCharts) {
      if (chartTypeFilter === 'pdf' && chart.chordChart) continue;
      if (chartTypeFilter === 'chords' && !chart.chordChart) continue;
    }

    const inCurrentProject = currentProjectId
      ? chartBelongsToProject(chart, currentProjectId, bookProjectMap)
      : true;

    if (!isProjectScoped || inCurrentProject) {
      mainList.push(chart);
    } else if (isProjectScoped && q.length > 0) {
      otherList.push(chart);
    }
  }

  const getChartOrderPage = (chart: Chart): number =>
    chart.bookPage ?? chart.pdfStartPage ?? Number.MAX_SAFE_INTEGER;

  const groupCharts = (chartList: Chart[]): SongGroup[] => {
    const map = new Map<string, { song: Song; charts: Chart[] }>();
    for (const chart of chartList) {
      let entry = map.get(chart.songId);
      if (!entry) {
        const song = songMap.get(chart.songId) ?? {
          id: chart.songId,
          title: chart.label || 'Untitled',
          normalizedTitle: (chart.label || 'untitled').toLowerCase(),
          aliases: [],
          tags: [],
          updatedAt: chart.updatedAt,
        };
        entry = { song, charts: [] };
        map.set(chart.songId, entry);
      }
      entry.charts.push(chart);
    }
    const sorted = Array.from(map.values());
    const priorityOptions = {
      preferredBookIds,
      preferredRankMap,
      activeInstrument,
      bookTitlesById,
      pdfFilesById: pdfMap,
      bookPdfsByBookId,
    };
    if (isBookScoped && bookSortMode === 'page') {
      for (const group of sorted) {
        group.charts.sort((a, b) => getChartOrderPage(a) - getChartOrderPage(b));
      }
      sorted.sort((a, b) => {
        const pageDiff =
          Math.min(...a.charts.map(getChartOrderPage)) -
          Math.min(...b.charts.map(getChartOrderPage));
        if (pageDiff !== 0) return pageDiff;
        return titleCollator.compare(a.song.title, b.song.title);
      });
    } else {
      for (const group of sorted) {
        if (group.charts.length > 1) {
          group.charts = sortChartsByPreference(group.charts, priorityOptions);
        }
      }
      sorted.sort((a, b) => titleCollator.compare(a.song.title, b.song.title));
    }
    return sorted;
  };

  return {
    mainGroups: groupCharts(mainList),
    otherGroups: groupCharts(otherList),
    totalMainChartCount: mainList.length,
  };
}
