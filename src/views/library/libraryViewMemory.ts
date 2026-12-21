import type { LibraryBookSortMode } from './libraryConstants';

interface LibraryViewMemory {
  scrollTop: number;
  scrollKey: string | null;
  searchQuery: string;
  selectedTag: string | null;
  bookSortMode: LibraryBookSortMode;
  expandedSongIds: Set<string>;
}

export const libraryViewMemory: LibraryViewMemory = {
  scrollTop: 0,
  scrollKey: null,
  searchQuery: '',
  selectedTag: null,
  bookSortMode: 'page',
  expandedSongIds: new Set<string>(),
};
