import type { Book, Chart, Project, Song } from '../model/types';

/**
 * Normalize text for fast, forgiving sheet-music search:
 * - Strips diacritics (Été -> ete)
 * - Normalizes musical accidentals (♭ -> b, ♯ -> #)
 * - Removes apostrophes/quotes ('Round Midnight -> round midnight, I've -> ive)
 * - Collapses punctuation to single spaces while preserving '#' for sharp keys (F#m)
 */
export function normalizeSearchText(raw: string): string {
  if (!raw) return '';
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/♭/g, 'b')
    .replace(/♯/g, '#')
    .replace(/['’`"]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9#]+/g, ' ')
    .trim();
}

export interface IndexedSongEntry {
  songId: string;
  chartIds: string[];
  projectIds: Set<string>;
  titleNorm: string;
  titleWords: string[];
  aliasesNorm: string[];
  composerNorm: string;
  lyricistNorm: string;
  tagsNorm: string[];
  keysNorm: string[];
  sourcesNorm: string[];
  /** Single pre-joined normalized string for ultra-fast multi-token rejection */
  fullHaystack: string;
}

export interface LibrarySearchIndex {
  entries: IndexedSongEntry[];
  bySongId: Map<string, IndexedSongEntry>;
  /** Per-chart normalized haystack for chart-level filtering in LibraryView */
  chartHaystackById: Map<string, string>;
}

export interface SearchOptions {
  /** Boost songs belonging to any of these Project IDs (e.g., active gig/setlist projects) */
  boostProjectIds?: ReadonlySet<string>;
  /** Optional max number of returned matches */
  limit?: number;
}

export interface SearchMatch {
  songId: string;
  score: number;
}

export function buildLibrarySearchIndex(input: {
  songs: readonly Song[];
  charts: readonly Chart[];
  books: readonly Book[];
  projects: readonly Project[];
}): LibrarySearchIndex {
  const { songs, charts, books, projects } = input;
  const bookMap = new Map<string, Book>(books.map((b) => [b.id, b]));
  const projectMap = new Map<string, Project>(projects.map((p) => [p.id, p]));
  const bookProjectMap = new Map<string, readonly string[]>(books.map((b) => [b.id, b.projectIds]));

  // Group charts by songId once
  const chartsBySong = new Map<string, Chart[]>();
  for (const chart of charts) {
    const existing = chartsBySong.get(chart.songId);
    if (existing) {
      existing.push(chart);
    } else {
      chartsBySong.set(chart.songId, [chart]);
    }
  }

  const entries: IndexedSongEntry[] = [];
  const bySongId = new Map<string, IndexedSongEntry>();
  const chartHaystackById = new Map<string, string>();

  for (const song of songs) {
    const songCharts = chartsBySong.get(song.id) ?? [];
    const titleNorm = normalizeSearchText(song.title);
    const titleWords = titleNorm ? titleNorm.split(' ') : [];
    const aliasesNorm = song.aliases.map(normalizeSearchText).filter(Boolean);
    const composerNorm = normalizeSearchText(song.composer ?? '');
    const lyricistNorm = normalizeSearchText(song.lyricist ?? '');
    const tagsNorm = song.tags.map(normalizeSearchText).filter(Boolean);

    const keysSet = new Set<string>();
    const sourcesSet = new Set<string>();
    const projectIds = new Set<string>();

    const songBaseTokens: string[] = [];
    if (titleNorm) songBaseTokens.push(titleNorm);
    if (song.normalizedTitle) {
      const n = normalizeSearchText(song.normalizedTitle);
      if (n && n !== titleNorm) songBaseTokens.push(n);
    }
    for (const a of aliasesNorm) songBaseTokens.push(a);
    if (composerNorm) songBaseTokens.push(composerNorm);
    if (lyricistNorm) songBaseTokens.push(lyricistNorm);
    for (const t of tagsNorm) songBaseTokens.push(t);
    const songBaseHaystack = songBaseTokens.join(' ');

    for (const chart of songCharts) {
      const chartTokens: string[] = [songBaseHaystack];

      if (chart.label) {
        const lbl = normalizeSearchText(chart.label);
        if (lbl) {
          sourcesSet.add(lbl);
          chartTokens.push(lbl);
        }
      }
      if (chart.key?.display) {
        const k = normalizeSearchText(chart.key.display);
        if (k) {
          keysSet.add(k);
          chartTokens.push(k);
        }
      }
      if (chart.writtenFor) {
        const wf = normalizeSearchText(chart.writtenFor);
        if (wf) chartTokens.push(wf);
      }
      for (const t of chart.tags) {
        const nt = normalizeSearchText(t);
        if (nt) {
          if (!tagsNorm.includes(nt)) tagsNorm.push(nt);
          chartTokens.push(nt);
        }
      }
      if (chart.bookId) {
        const book = bookMap.get(chart.bookId);
        if (book) {
          const bt = normalizeSearchText(book.title);
          if (bt) {
            sourcesSet.add(bt);
            chartTokens.push(bt);
          }
        }
        const inheritedProjects = bookProjectMap.get(chart.bookId);
        if (inheritedProjects) {
          for (const pid of inheritedProjects) {
            projectIds.add(pid);
            const p = projectMap.get(pid);
            if (p) {
              const pn = normalizeSearchText(p.name);
              if (pn) {
                sourcesSet.add(pn);
                chartTokens.push(pn);
              }
            }
          }
        }
      }
      for (const pid of chart.projectIds) {
        projectIds.add(pid);
        const p = projectMap.get(pid);
        if (p) {
          const pn = normalizeSearchText(p.name);
          if (pn) {
            sourcesSet.add(pn);
            chartTokens.push(pn);
          }
        }
      }

      chartHaystackById.set(chart.id, chartTokens.join(' '));
    }

    const keysNorm = Array.from(keysSet);
    const sourcesNorm = Array.from(sourcesSet);
    const fullParts = [songBaseHaystack, ...keysNorm, ...sourcesNorm].filter(Boolean);

    const entry: IndexedSongEntry = {
      songId: song.id,
      chartIds: songCharts.map((c) => c.id),
      projectIds,
      titleNorm,
      titleWords,
      aliasesNorm,
      composerNorm,
      lyricistNorm,
      tagsNorm,
      keysNorm,
      sourcesNorm,
      fullHaystack: fullParts.join(' '),
    };

    entries.push(entry);
    bySongId.set(song.id, entry);
  }

  return { entries, bySongId, chartHaystackById };
}

/**
 * Check whether a pre-normalized haystack matches all tokens of a normalized query.
 */
export function matchesQueryTokens(haystack: string, queryTokens: readonly string[]): boolean {
  for (let i = 0; i < queryTokens.length; i++) {
    if (!haystack.includes(queryTokens[i])) {
      return false;
    }
  }
  return true;
}

/**
 * Search and rank indexed songs using multi-token AND matching across title,
 * aliases, composer, lyricist, tags, keys, books, and projects.
 */
export function searchIndexedSongs(
  index: LibrarySearchIndex,
  rawQuery: string,
  options?: SearchOptions,
): SearchMatch[] {
  const normQuery = normalizeSearchText(rawQuery);
  if (!normQuery) return [];

  const tokens = normQuery.split(' ').filter(Boolean);
  if (tokens.length === 0) return [];

  const boostProjectIds = options?.boostProjectIds;
  const matches: SearchMatch[] = [];

  for (let i = 0; i < index.entries.length; i++) {
    const entry = index.entries[i];
    if (!matchesQueryTokens(entry.fullHaystack, tokens)) {
      continue;
    }

    let score = 0;

    // 1. Title relevance tiers
    if (entry.titleNorm === normQuery) {
      score += 1000;
    } else if (entry.titleNorm.startsWith(normQuery)) {
      score += 650;
    } else if (tokens.every((tok) => entry.titleWords.some((w) => w.startsWith(tok)))) {
      score += 480;
    } else if (entry.titleNorm.includes(normQuery)) {
      score += 320;
    } else if (entry.aliasesNorm.some((a) => a.includes(normQuery))) {
      score += 240;
    } else if (tokens.every((tok) => entry.titleNorm.includes(tok))) {
      score += 200;
    }

    // 2. Metadata match bonuses
    if (entry.composerNorm && tokens.some((tok) => entry.composerNorm.includes(tok))) {
      score += 110;
    }
    if (entry.lyricistNorm && tokens.some((tok) => entry.lyricistNorm.includes(tok))) {
      score += 90;
    }
    if (
      entry.tagsNorm.length > 0 &&
      tokens.some((tok) => entry.tagsNorm.some((t) => t.includes(tok)))
    ) {
      score += 60;
    }
    if (entry.keysNorm.length > 0 && tokens.some((tok) => entry.keysNorm.includes(tok))) {
      score += 70;
    }
    if (
      entry.sourcesNorm.length > 0 &&
      tokens.some((tok) => entry.sourcesNorm.some((s) => s.includes(tok)))
    ) {
      score += 50;
    }

    // 3. Optional active-project boost (e.g., Stage Reader Audible drawer)
    if (boostProjectIds && boostProjectIds.size > 0) {
      for (const pid of entry.projectIds) {
        if (boostProjectIds.has(pid)) {
          score += 140;
          break;
        }
      }
    }

    matches.push({ songId: entry.songId, score });
  }

  matches.sort((a, b) => b.score - a.score);

  if (options?.limit && options.limit > 0 && matches.length > options.limit) {
    return matches.slice(0, options.limit);
  }

  return matches;
}
