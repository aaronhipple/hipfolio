import type { LibraryBookSortMode, LibraryChartTypeFilter } from './libraryConstants';

interface LibraryViewMemory {
  scrollTop: number;
  scrollKey: string | null;
  searchQuery: string;
  selectedTag: string | null;
  bookSortMode: LibraryBookSortMode;
  chartTypeFilter: LibraryChartTypeFilter;
  expandedSongIds: Set<string>;
}

export const libraryViewMemory: LibraryViewMemory = {
  scrollTop: 0,
  scrollKey: null,
  searchQuery: '',
  selectedTag: null,
  bookSortMode: 'page',
  chartTypeFilter: 'all',
  expandedSongIds: new Set<string>(),
};
