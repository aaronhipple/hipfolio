export const PALETTE = [
  '#38bdf8',
  '#34d399',
  '#f472b6',
  '#fbbf24',
  '#a78bfa',
  '#fb923c',
  '#4ade80',
  '#e879f9',
];

export const FINE_POINTER_QUERY = '(pointer: fine) and (hover: hover)';
export const QUICK_BULK_TAGS = [
  'swing',
  'ballad',
  'bossa',
  'latin',
  'funk',
  'blues',
  'waltz',
  'bebop',
  'trad',
  'holiday',
] as const;
export const ROW_HEIGHT_FINE = 38;
export const ROW_HEIGHT_COARSE = 58;
export const OVERSCAN = 12;
export const FALLBACK_VIEWPORT_HEIGHT = 600;
export const MAX_OTHER_PROJECT_ROWS = 100;

export const titleCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

export const SIDEBAR_COLLAPSE_STORAGE_KEY = 'hipfolio.sidebar.collapsed';

export type SidebarSectionKey = 'projects' | 'books' | 'chordBooks' | 'setlists' | 'packets';

export const CANONICAL_TAG_ORDER = [
  'swing',
  'ballad',
  'bossa',
  'latin',
  'waltz',
  'blues',
  'funk',
  'bebop',
  'trad',
  'holiday',
];

export type LibraryBookSortMode = 'page' | 'alpha';
export type LibraryChartTypeFilter = 'all' | 'pdf' | 'chords';
