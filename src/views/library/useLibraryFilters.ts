import type { Dispatch, StateUpdater } from 'preact/hooks';
import { useLayoutEffect, useState } from 'preact/hooks';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import type { LibraryBookSortMode, LibraryChartTypeFilter } from './libraryConstants';
import type { LibraryScopeMode } from './libraryGrouping';
import { libraryViewMemory } from './libraryViewMemory';

export interface UseLibraryFiltersResult {
  searchQuery: string;
  setSearchQuery: Dispatch<StateUpdater<string>>;
  debouncedSearchQuery: string;
  selectedTag: string | null;
  setSelectedTag: Dispatch<StateUpdater<string | null>>;
  chartTypeFilter: LibraryChartTypeFilter;
  setChartTypeFilter: Dispatch<StateUpdater<LibraryChartTypeFilter>>;
  scopeMode: LibraryScopeMode;
  setScopeMode: Dispatch<StateUpdater<LibraryScopeMode>>;
  bookSortMode: LibraryBookSortMode;
  setBookSortMode: Dispatch<StateUpdater<LibraryBookSortMode>>;
}

/** Own the Library's restorable filter values, search debounce, and filter persistence. */
export function useLibraryFilters(): UseLibraryFiltersResult {
  const [searchQuery, setSearchQuery] = useState(libraryViewMemory.searchQuery);
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 90);
  const [selectedTag, setSelectedTag] = useState<string | null>(libraryViewMemory.selectedTag);
  const [chartTypeFilter, setChartTypeFilter] = useState<LibraryChartTypeFilter>(
    libraryViewMemory.chartTypeFilter,
  );
  const [scopeMode, setScopeMode] = useState<LibraryScopeMode>('project');
  const [bookSortMode, setBookSortMode] = useState<LibraryBookSortMode>(
    libraryViewMemory.bookSortMode,
  );

  useLayoutEffect(() => {
    libraryViewMemory.searchQuery = searchQuery;
    libraryViewMemory.selectedTag = selectedTag;
    libraryViewMemory.bookSortMode = bookSortMode;
    libraryViewMemory.chartTypeFilter = chartTypeFilter;
  }, [searchQuery, selectedTag, bookSortMode, chartTypeFilter]);

  return {
    searchQuery,
    setSearchQuery,
    debouncedSearchQuery,
    selectedTag,
    setSelectedTag,
    chartTypeFilter,
    setChartTypeFilter,
    scopeMode,
    setScopeMode,
    bookSortMode,
    setBookSortMode,
  };
}
