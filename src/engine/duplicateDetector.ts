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
  matchKind: 'exact' | 'similar';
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
const AMP_OR_PLUS_RE = /[&+]/g;
const STANDALONE_N_RE = /(^|\s)['’]?n['’](?=\s|$)/g;
const GERUND_IN_APOS_RE = /\b([a-z]{2,}in)['’](?![a-z0-9])/g;
const NOTHIN_RE = /\bnothin\b/g;
const TIL_RE = /(^|[^a-z0-9])(?:['’]til|til|till|until)(?![a-z0-9])/g;
const OL_APOS_RE = /\bol['’](?![a-z0-9])/g;
const DIGITS_RE = /\d+/g;

const titleCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

/**
 * Shared Tier 1 normalization pipeline before final punctuation/whitespace stripping.
 * When `unwrapParens` is true, parentheses are removed while keeping their inner text.
 */
function normalizeTier1Text(title: string, unwrapParens: boolean): string {
  if (!title) return '';

  let s = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  // Normalize conjunctions (&, +, standalone 'n' / n')
  s = s.replace(AMP_OR_PLUS_RE, ' and ').replace(STANDALONE_N_RE, '$1and');

  // Normalize jazz colloquialisms on word tokens BEFORE stripping punctuation
  s = s
    .replace(GERUND_IN_APOS_RE, '$1g')
    .replace(NOTHIN_RE, 'nothing')
    .replace(TIL_RE, '$1til')
    .replace(OL_APOS_RE, 'old');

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

  if (unwrapParens) {
    s = s.replace(/[()]/g, ' ').trim();
  } else {
    // Strip parentheticals only if non-empty alphanumeric text remains
    const withoutParens = s.replace(PARENTHETICAL_RE, ' ').trim();
    if (withoutParens.replace(/[^a-z0-9]/g, '').length > 0) {
      s = withoutParens;
    }
  }

  // Strip trailing comma article again in case a parenthetical followed it
  const withoutCommaAfterParens = s.replace(TRAILING_COMMA_ARTICLE_RE, '').trim();
  if (withoutCommaAfterParens.replace(/[^a-z0-9]/g, '').length > 0) {
    s = withoutCommaAfterParens;
  }

  // Strip leading articles
  return s.replace(LEADING_ARTICLE_RE, '').trim();
}

/**
 * Computes an aggressive Tier 1 normalized key for candidate duplicate song detection:
 * - NFKD + strip diacritics + lowercase + trim
 * - Normalizes `&`, `+`, and standalone `'n'` / `n'` to `and`
 * - Normalizes jazz colloquialisms (`in'` -> `ing`, `nothin` -> `nothing`, `'til`/`till`/`until` -> `til`, `ol'` -> `old`)
 * - Strips trailing `, the` / `, a` / `, an` and `(the)` / `(a)` / `(an)`
 * - Strips parentheticals `(...)` when non-empty alphanumeric text remains
 * - Strips leading `the ` / `a ` / `an `
 * - Strips apostrophes, quotes, punctuation, and whitespace (`[^a-z0-9]`)
 */
export function computeAggressiveDuplicateKey(title: string): string {
  return normalizeTier1Text(title, false).replace(/[^a-z0-9]/g, '');
}

/**
 * Runs Tier 1 normalization while unwrapping parentheses (keeping inner text) so
 * titles like `(I'm) Confessin'` match both `Confessin'` and `I'm Confessin'`.
 */
function computeParentheticalUnwrappedKey(title: string): string {
  return normalizeTier1Text(title, true).replace(/[^a-z0-9]/g, '');
}

function computeNormalizedWords(title: string): string[] {
  const cleaned = normalizeTier1Text(title, false)
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return cleaned ? cleaned.split(/\s+/) : [];
}

function extractDigitSignature(text: string): string {
  const matches = text.match(DIGITS_RE);
  return matches ? matches.join('|') : '';
}

/**
 * Computes bounded Damerau-Levenshtein (optimal string alignment) distance.
 * Returns `maxDist + 1` early if the distance exceeds `maxDist`.
 */
function boundedDamerauLevenshtein(a: string, b: string, maxDist: number): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  const prevPrev = new Int32Array(lenB + 1);
  let prev = new Int32Array(lenB + 1);
  let curr = new Int32Array(lenB + 1);

  for (let j = 0; j <= lenB; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let rowMin = i;
    const charA = a.charCodeAt(i - 1);

    for (let j = 1; j <= lenB; j++) {
      const cost = charA === b.charCodeAt(j - 1) ? 0 : 1;
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);

      if (
        i > 1 &&
        j > 1 &&
        charA === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        val = Math.min(val, prevPrev[j - 2] + 1);
      }

      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxDist) return maxDist + 1;

    prevPrev.set(prev);
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[lenB];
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

interface SongEntry {
  song: Song;
  aggressiveKey: string;
  unwrappedKey: string;
  words: string[];
  digits: string;
}

/**
 * Finds candidate duplicate song clusters using a 2-tier Union-Find pipeline:
 * - Tier 1 (exact): aggressive normalized key + parenthetical-unwrapped key
 * - Tier 2 (similar): blocked bounded Damerau-Levenshtein (spelling/typo) and
 *   3+-word prefix + 1 trailing word, both with a strict numeric guard
 *
 * Skips keys shorter than 2 characters, singletons, and dismissed clusters.
 * Sorted by `matchKind` (`'exact'` first), then `totalCharts` desc, then `suggestedTitle` asc.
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

  const entries: SongEntry[] = [];
  for (const song of songs) {
    const aggressiveKey = computeAggressiveDuplicateKey(song.title);
    if (aggressiveKey.length < 2) continue;
    const unwrappedKey = computeParentheticalUnwrappedKey(song.title);
    const words = computeNormalizedWords(song.title);
    const digits = extractDigitSignature(aggressiveKey);
    entries.push({ song, aggressiveKey, unwrappedKey, words, digits });
  }

  const n = entries.length;
  const parent = new Int32Array(n);
  const rank = new Uint8Array(n);
  const hasSimilarEdge = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    parent[i] = i;
  }

  const find = (x: number): number => {
    let root = x;
    while (parent[root] !== root) {
      root = parent[root];
    }
    let curr = x;
    while (curr !== root) {
      const next = parent[curr];
      parent[curr] = root;
      curr = next;
    }
    return root;
  };

  const union = (a: number, b: number, isSimilar: boolean): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;

    const mergedSimilar = hasSimilarEdge[ra] || hasSimilarEdge[rb] || isSimilar ? 1 : 0;
    if (rank[ra] < rank[rb]) {
      parent[ra] = rb;
      hasSimilarEdge[rb] = mergedSimilar;
    } else if (rank[ra] > rank[rb]) {
      parent[rb] = ra;
      hasSimilarEdge[ra] = mergedSimilar;
    } else {
      parent[rb] = ra;
      rank[ra]++;
      hasSimilarEdge[ra] = mergedSimilar;
    }
  };

  // Tier 1: Exact key + parenthetical-unwrapped key union
  const exactKeyToIndex = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const entry = entries[i];
    const existingAgg = exactKeyToIndex.get(entry.aggressiveKey);
    if (existingAgg !== undefined) {
      union(i, existingAgg, false);
    } else {
      exactKeyToIndex.set(entry.aggressiveKey, i);
    }

    if (entry.unwrappedKey.length >= 2 && entry.unwrappedKey !== entry.aggressiveKey) {
      const existingUnwrapped = exactKeyToIndex.get(entry.unwrappedKey);
      if (existingUnwrapped !== undefined) {
        union(i, existingUnwrapped, false);
      } else {
        exactKeyToIndex.set(entry.unwrappedKey, i);
      }
    }
  }

  // Tier 2 — Block A (Spelling / typo): unique aggressiveKey representatives (len >= 6)
  interface FuzzyRep {
    key: string;
    entryIndex: number;
    digits: string;
  }

  const fuzzyRepsByKey = new Map<string, FuzzyRep>();
  for (let i = 0; i < n; i++) {
    const entry = entries[i];
    if (entry.aggressiveKey.length < 6) continue;
    if (!fuzzyRepsByKey.has(entry.aggressiveKey)) {
      fuzzyRepsByKey.set(entry.aggressiveKey, {
        key: entry.aggressiveKey,
        entryIndex: i,
        digits: entry.digits,
      });
    }
  }

  const blockABuckets = new Map<string, FuzzyRep[]>();
  const addToBlockA = (bucketKey: string, rep: FuzzyRep) => {
    let bucket = blockABuckets.get(bucketKey);
    if (!bucket) {
      bucket = [];
      blockABuckets.set(bucketKey, bucket);
    }
    bucket.push(rep);
  };

  for (const rep of fuzzyRepsByKey.values()) {
    addToBlockA(`p:${rep.key.slice(0, 3)}`, rep);
    const consonantSkeleton = rep.key.replace(/[aeiou]/g, '').slice(0, 8);
    if (consonantSkeleton.length >= 3) {
      addToBlockA(`c:${consonantSkeleton}`, rep);
    }
  }

  for (const bucket of blockABuckets.values()) {
    const len = bucket.length;
    if (len < 2) continue;
    for (let i = 0; i < len; i++) {
      const a = bucket[i];
      for (let j = i + 1; j < len; j++) {
        const b = bucket[j];
        if (find(a.entryIndex) === find(b.entryIndex)) continue;
        // Strict numeric guard
        if (a.digits !== b.digits) continue;

        const minLen = Math.min(a.key.length, b.key.length);
        const maxLen = Math.max(a.key.length, b.key.length);
        const maxAllowedDist = minLen >= 11 ? 2 : 1;
        if (maxLen - minLen > maxAllowedDist) continue;

        const dist = boundedDamerauLevenshtein(a.key, b.key, maxAllowedDist);
        const isMatch =
          (dist === 1 && minLen >= 6) || (dist <= 2 && minLen >= 11 && 1 - dist / maxLen >= 0.86);

        if (isMatch) {
          union(a.entryIndex, b.entryIndex, true);
        }
      }
    }
  }

  // Tier 2 — Block B (Prefix + 1 trailing word): unique word-sequence representatives (>= 3 words)
  interface WordRep {
    words: string[];
    entryIndex: number;
    digits: string;
  }

  const wordRepsByJoined = new Map<string, WordRep>();
  for (let i = 0; i < n; i++) {
    const entry = entries[i];
    if (entry.words.length < 3) continue;
    const joined = entry.words.join(' ');
    if (!wordRepsByJoined.has(joined)) {
      wordRepsByJoined.set(joined, {
        words: entry.words,
        entryIndex: i,
        digits: entry.digits,
      });
    }
  }

  const blockBBuckets = new Map<string, WordRep[]>();
  for (const rep of wordRepsByJoined.values()) {
    const prefix3 = `${rep.words[0]} ${rep.words[1]} ${rep.words[2]}`;
    let bucket = blockBBuckets.get(prefix3);
    if (!bucket) {
      bucket = [];
      blockBBuckets.set(prefix3, bucket);
    }
    bucket.push(rep);
  }

  for (const bucket of blockBBuckets.values()) {
    const len = bucket.length;
    if (len < 2) continue;
    for (let i = 0; i < len; i++) {
      const a = bucket[i];
      for (let j = i + 1; j < len; j++) {
        const b = bucket[j];
        if (find(a.entryIndex) === find(b.entryIndex)) continue;
        // Strict numeric guard
        if (a.digits !== b.digits) continue;

        if (Math.abs(a.words.length - b.words.length) !== 1) continue;
        const shorter = a.words.length < b.words.length ? a.words : b.words;
        const longer = a.words.length < b.words.length ? b.words : a.words;

        let allPrefixWordsMatch = true;
        for (let k = 0; k < shorter.length; k++) {
          if (shorter[k] !== longer[k]) {
            allPrefixWordsMatch = false;
            break;
          }
        }

        if (allPrefixWordsMatch) {
          union(a.entryIndex, b.entryIndex, true);
        }
      }
    }
  }

  // Group entries by UF root
  const componentsByRoot = new Map<number, SongEntry[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let comp = componentsByRoot.get(root);
    if (!comp) {
      comp = [];
      componentsByRoot.set(root, comp);
    }
    comp.push(entries[i]);
  }

  const clusters: DuplicateCluster[] = [];

  for (const [root, compEntries] of componentsByRoot) {
    if (compEntries.length < 2) continue;

    const groupSongs = compEntries.map((e) => e.song);
    const dismissKey = makeClusterDismissKey(groupSongs.map((s) => s.id));
    if (dismissedKeys.has(dismissKey)) continue;

    const suggestedTitle = pickSuggestedCanonicalTitle(groupSongs, chartCountBySongId);
    const key = computeAggressiveDuplicateKey(suggestedTitle) || compEntries[0].aggressiveKey;
    const matchKind: 'exact' | 'similar' = hasSimilarEdge[root] ? 'similar' : 'exact';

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
      matchKind,
      suggestedTitle,
      suggestedTargetSongId,
      items,
      totalCharts,
    });
  }

  clusters.sort((a, b) => {
    if (a.matchKind !== b.matchKind) {
      return a.matchKind === 'exact' ? -1 : 1;
    }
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
