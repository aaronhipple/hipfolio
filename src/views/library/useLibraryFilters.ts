import type { Dispatch, StateUpdater } from 'preact/hooks';
import { useLayoutEffect, useState } from 'preact/hooks';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import type { LibraryBookSortMode } from './libraryConstants';
import { libraryViewMemory } from './libraryViewMemory';

export interface UseLibraryFiltersResult {
  searchQuery: string;
  setSearchQuery: Dispatch<StateUpdater<string>>;
  debouncedSearchQuery: string;
  selectedTag: string | null;
  setSelectedTag: Dispatch<StateUpdater<string | null>>;
  bookSortMode: LibraryBookSortMode;
  setBookSortMode: Dispatch<StateUpdater<LibraryBookSortMode>>;
}

/** Own the Library's restorable filter values, search debounce, and filter persistence. */
export function useLibraryFilters(): UseLibraryFiltersResult {
  const [searchQuery, setSearchQuery] = useState(libraryViewMemory.searchQuery);
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 90);
  const [selectedTag, setSelectedTag] = useState<string | null>(libraryViewMemory.selectedTag);
  const [bookSortMode, setBookSortMode] = useState<LibraryBookSortMode>(
    libraryViewMemory.bookSortMode,
  );

  useLayoutEffect(() => {
    libraryViewMemory.searchQuery = searchQuery;
    libraryViewMemory.selectedTag = selectedTag;
    libraryViewMemory.bookSortMode = bookSortMode;
  }, [searchQuery, selectedTag, bookSortMode]);

  return {
    searchQuery,
    setSearchQuery,
    debouncedSearchQuery,
    selectedTag,
    setSelectedTag,
    bookSortMode,
    setBookSortMode,
  };
}
