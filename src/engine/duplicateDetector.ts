import type { Book, Chart, Song } from '../model/types';

export const DISMISSED_DUPLICATES_STORAGE_KEY = 'hipfolio.duplicates.dismissed';

export interface DuplicateSongItem {
  song: Song;
  chartCount: number;
  sourceSummary: string;
}

export interface DuplicateCluster {
  key: string;
  dismissKey: string;
  suggestedTitle: string;
  suggestedTargetSongId: string;
  items: DuplicateSongItem[];
  totalCharts: number;
}

const TRAILING_COMMA_ARTICLE_RE = /,\s*(?:the|a|an)\s*$/i;
const TRAILING_PAREN_ARTICLE_RE = /\s*\(\s*(?:the|a|an)\s*\)\s*$/i;
const LEADING_ARTICLE_RE = /^(?:the|a|an)\s+/i;
const PARENTHETICAL_RE = /\([^)]*\)/g;
const APOSTROPHE_RE = /['’]/;
const PROPER_PUNCTUATION_RE = /['’\-?!&]/;

const titleCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

/**
 * Computes an aggressive normalized key for candidate duplicate song detection:
 * - Lowercases, trims, and strips diacritics
 * - Strips trailing `, the` / `, a` / `, an` and `(the)` / `(a)` / `(an)`
 * - Strips parentheticals `(...)` when non-empty alphanumeric text remains
 * - Strips leading `the ` / `a ` / `an `
 * - Strips apostrophes, quotes, punctuation, and whitespace (`[^a-z0-9]`)
 */
export function computeAggressiveDuplicateKey(title: string): string {
  if (!title) return '';

  let s = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  // Strip trailing articles like ", The" or "(The)" (repeatedly in case of combos)
  let changed = true;
  while (changed) {
    const prev = s;
    const withoutParenArticle = s.replace(TRAILING_PAREN_ARTICLE_RE, '').trim();
    if (withoutParenArticle.replace(/[^a-z0-9]/g, '').length > 0) {
      s = withoutParenArticle;
    }
    const withoutCommaArticle = s.replace(TRAILING_COMMA_ARTICLE_RE, '').trim();
    if (withoutCommaArticle.replace(/[^a-z0-9]/g, '').length > 0) {
      s = withoutCommaArticle;
    }
    changed = s !== prev;
  }

  // Strip parentheticals only if non-empty alphanumeric text remains
  const withoutParens = s.replace(PARENTHETICAL_RE, ' ').trim();
  if (withoutParens.replace(/[^a-z0-9]/g, '').length > 0) {
    s = withoutParens;
  }

  // Strip trailing comma article again in case a parenthetical followed it
  const withoutCommaAfterParens = s.replace(TRAILING_COMMA_ARTICLE_RE, '').trim();
  if (withoutCommaAfterParens.replace(/[^a-z0-9]/g, '').length > 0) {
    s = withoutCommaAfterParens;
  }

  // Strip leading articles
  s = s.replace(LEADING_ARTICLE_RE, '').trim();

  // Strip apostrophes, quotes, punctuation, and whitespace
  return s.replace(/[^a-z0-9]/g, '');
}

/**
 * Builds a stable, order-independent dismissal key for a cluster of song IDs.
 */
export function makeClusterDismissKey(songIds: string[]): string {
  return [...songIds].sort().join('|');
}

function hasTrailingArticle(title: string): boolean {
  const trimmed = title.trim();
  return TRAILING_COMMA_ARTICLE_RE.test(trimmed) || TRAILING_PAREN_ARTICLE_RE.test(trimmed);
}

function hasParenthetical(title: string): boolean {
  return /\([^)]*\)/.test(title);
}

/**
 * Selects the cleanest canonical title from a cluster of duplicate songs:
 * 1. Prefer titles without trailing `(The)` / `, The` (or `A` / `An`)
 * 2. Prefer titles without parenthetical subtitles when a cleaner sibling exists
 * 3. Tie-break by having apostrophes / proper punctuation
 * 4. Then higher chart count
 * 5. Then shorter title length
 * 6. Finally deterministic alphabetical order
 */
export function pickSuggestedCanonicalTitle(
  songs: Song[],
  chartCountBySongId: Map<string, number>,
): string {
  if (songs.length === 0) return '';

  const sorted = [...songs].sort((a, b) => {
    const titleA = a.title.trim();
    const titleB = b.title.trim();

    const trailingA = hasTrailingArticle(titleA) ? 1 : 0;
    const trailingB = hasTrailingArticle(titleB) ? 1 : 0;
    if (trailingA !== trailingB) return trailingA - trailingB;

    const parenA = hasParenthetical(titleA) ? 1 : 0;
    const parenB = hasParenthetical(titleB) ? 1 : 0;
    if (parenA !== parenB) return parenA - parenB;

    const aposA = APOSTROPHE_RE.test(titleA) ? 1 : 0;
    const aposB = APOSTROPHE_RE.test(titleB) ? 1 : 0;
    if (aposA !== aposB) return aposB - aposA;

    const punctA = PROPER_PUNCTUATION_RE.test(titleA) ? 1 : 0;
    const punctB = PROPER_PUNCTUATION_RE.test(titleB) ? 1 : 0;
    if (punctA !== punctB) return punctB - punctA;

    const chartsA = chartCountBySongId.get(a.id) ?? 0;
    const chartsB = chartCountBySongId.get(b.id) ?? 0;
    if (chartsA !== chartsB) return chartsB - chartsA;

    if (titleA.length !== titleB.length) return titleA.length - titleB.length;

    return titleCollator.compare(titleA, titleB);
  });

  return sorted[0].title.trim();
}

function scoreSongMetadata(song: Song): number {
  let score = 0;
  if (song.composer?.trim()) score += 3;
  if (song.lyricist?.trim()) score += 2;
  if (song.year !== undefined) score += 2;
  if (song.copyrightStatus && song.copyrightStatus !== 'unknown') score += 2;
  if (song.tags.length > 0) score += 1;
  if (song.aliases.length > 0) score += 1;
  return score;
}

function buildSourceSummary(charts: Chart[], bookById: Map<string, Book>): string {
  if (charts.length === 0) return 'No charts';

  const seen = new Set<string>();
  const sources: string[] = [];

  for (const chart of charts) {
    let entry: string;
    if (chart.bookId) {
      const book = bookById.get(chart.bookId);
      const bookName = book?.title.trim() || chart.label?.trim() || 'Book';
      entry = typeof chart.bookPage === 'number' ? `${bookName} p. ${chart.bookPage}` : bookName;
    } else {
      entry = chart.label?.trim() || 'Loose chart';
    }

    if (!seen.has(entry)) {
      seen.add(entry);
      sources.push(entry);
    }
  }

  const maxVisible = 3;
  if (sources.length <= maxVisible) {
    return sources.join(' · ');
  }
  const remaining = sources.length - maxVisible;
  return `${sources.slice(0, maxVisible).join(' · ')} · +${remaining} more`;
}

/**
 * Finds candidate duplicate song clusters in a single O(N) pass over songs.
 * Skips keys shorter than 2 characters, singletons, and dismissed clusters.
 * Sorted by `totalCharts` descending, then `suggestedTitle` alphabetically.
 */
export function findDuplicateSongClusters(
  songs: Song[],
  charts: Chart[],
  books: Book[],
  dismissedKeys: ReadonlySet<string>,
): DuplicateCluster[] {
  const bookById = new Map<string, Book>();
  for (const book of books) {
    bookById.set(book.id, book);
  }

  const chartsBySongId = new Map<string, Chart[]>();
  const chartCountBySongId = new Map<string, number>();
  for (const chart of charts) {
    let list = chartsBySongId.get(chart.songId);
    if (!list) {
      list = [];
      chartsBySongId.set(chart.songId, list);
    }
    list.push(chart);
    chartCountBySongId.set(chart.songId, list.length);
  }

  const groupsByKey = new Map<string, Song[]>();
  for (const song of songs) {
    const key = computeAggressiveDuplicateKey(song.title);
    if (key.length < 2) continue;
    let group = groupsByKey.get(key);
    if (!group) {
      group = [];
      groupsByKey.set(key, group);
    }
    group.push(song);
  }

  const clusters: DuplicateCluster[] = [];

  for (const [key, groupSongs] of groupsByKey) {
    if (groupSongs.length < 2) continue;

    const dismissKey = makeClusterDismissKey(groupSongs.map((s) => s.id));
    if (dismissedKeys.has(dismissKey)) continue;

    const suggestedTitle = pickSuggestedCanonicalTitle(groupSongs, chartCountBySongId);

    const items: DuplicateSongItem[] = groupSongs
      .map((song) => {
        const songCharts = chartsBySongId.get(song.id) ?? [];
        return {
          song,
          chartCount: songCharts.length,
          sourceSummary: buildSourceSummary(songCharts, bookById),
        };
      })
      .sort((a, b) => {
        if (b.chartCount !== a.chartCount) return b.chartCount - a.chartCount;
        const metaDiff = scoreSongMetadata(b.song) - scoreSongMetadata(a.song);
        if (metaDiff !== 0) return metaDiff;
        return titleCollator.compare(a.song.title, b.song.title);
      });

    const suggestedTargetSongId = items[0].song.id;
    let totalCharts = 0;
    for (const item of items) {
      totalCharts += item.chartCount;
    }

    clusters.push({
      key,
      dismissKey,
      suggestedTitle,
      suggestedTargetSongId,
      items,
      totalCharts,
    });
  }

  clusters.sort((a, b) => {
    if (b.totalCharts !== a.totalCharts) return b.totalCharts - a.totalCharts;
    return titleCollator.compare(a.suggestedTitle, b.suggestedTitle);
  });

  return clusters;
}

/**
 * Loads dismissed duplicate cluster keys from `localStorage`.
 */
export function loadDismissedDuplicateKeys(): Set<string> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return new Set();
    }
    const raw = window.localStorage.getItem(DISMISSED_DUPLICATES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return new Set();
  }
}

/**
 * Persists dismissed duplicate cluster keys to `localStorage`.
 */
export function saveDismissedDuplicateKeys(keys: Set<string>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(DISMISSED_DUPLICATES_STORAGE_KEY, JSON.stringify([...keys]));
  } catch {
    // ignore storage errors
  }
}
