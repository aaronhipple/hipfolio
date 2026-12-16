import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Book, Chart, Song } from '../model/types';
import {
  computeAggressiveDuplicateKey,
  DISMISSED_DUPLICATES_STORAGE_KEY,
  findDuplicateSongClusters,
  loadDismissedDuplicateKeys,
  makeClusterDismissKey,
  pickSuggestedCanonicalTitle,
  saveDismissedDuplicateKeys,
} from './duplicateDetector';

function makeSong(overrides: Partial<Song> & { id: string; title: string }): Song {
  return {
    normalizedTitle: overrides.title.toLowerCase(),
    aliases: [],
    tags: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeChart(overrides: Partial<Chart> & { id: string; songId: string }): Chart {
  return {
    pageCount: 1,
    projectIds: [],
    tags: [],
    supersededPdfHashes: [],
    updatedAt: 1000,
    ...overrides,
  };
}

function makeBook(overrides: Partial<Book> & { id: string; title: string }): Book {
  return {
    projectIds: [],
    updatedAt: 1000,
    ...overrides,
  };
}

describe('duplicateDetector', () => {
  describe('computeAggressiveDuplicateKey', () => {
    it('matches titles differing only by apostrophes or punctuation', () => {
      expect(computeAggressiveDuplicateKey("Bernie's Tune")).toBe('berniestune');
      expect(computeAggressiveDuplicateKey('Bernies Tune')).toBe('berniestune');
      expect(computeAggressiveDuplicateKey('Bernie’s Tune')).toBe('berniestune');
      expect(computeAggressiveDuplicateKey("Don't Blame Me")).toBe(
        computeAggressiveDuplicateKey('Dont Blame Me'),
      );
    });

    it('matches titles differing by spacing', () => {
      expect(computeAggressiveDuplicateKey('Someday')).toBe('someday');
      expect(computeAggressiveDuplicateKey('Some Day')).toBe('someday');
      expect(computeAggressiveDuplicateKey('Someday My Prince Will Come')).toBe(
        computeAggressiveDuplicateKey('Some Day My Prince Will Come'),
      );
    });

    it('normalizes trailing (The) / , The and leading The / A / An', () => {
      expect(computeAggressiveDuplicateKey('Days of Wine and Roses (The)')).toBe(
        'daysofwineandroses',
      );
      expect(computeAggressiveDuplicateKey('Days of Wine and Roses, The')).toBe(
        'daysofwineandroses',
      );
      expect(computeAggressiveDuplicateKey('The Days of Wine and Roses')).toBe(
        'daysofwineandroses',
      );
      expect(computeAggressiveDuplicateKey('Foggy Day, A')).toBe(
        computeAggressiveDuplicateKey('A Foggy Day'),
      );
      expect(computeAggressiveDuplicateKey('Affair to Remember (An)')).toBe(
        computeAggressiveDuplicateKey('An Affair to Remember'),
      );
    });

    it('strips parenthetical subtitles when non-empty text remains', () => {
      expect(computeAggressiveDuplicateKey('Cherokee')).toBe('cherokee');
      expect(computeAggressiveDuplicateKey('Cherokee (Indian Love Song)')).toBe('cherokee');
      expect(computeAggressiveDuplicateKey('Body and Soul (1930)')).toBe('bodyandsoul');
    });

    it('preserves text when title is solely parenthetical', () => {
      expect(computeAggressiveDuplicateKey('(Untitled)')).toBe('untitled');
    });

    it("normalizes jazz colloquialisms (nothin, in', til/till/until, ol') and conjunctions (&, +, 'n')", () => {
      // All 4 "Do Nothin' Til You Hear From Me" variants
      const variants = [
        "Do Nothin' 'Til You Hear From Me",
        "Do Nothin' Til You Hear From Me",
        'Do Nothing Till You Hear From Me',
        'Do Nothing Until You Hear From Me',
        'Do Nothin Til You Hear From Me',
      ];
      const expected = 'donothingtilyouhearfromme';
      for (const title of variants) {
        expect(computeAggressiveDuplicateKey(title)).toBe(expected);
      }

      // Gerund apostrophe form
      expect(computeAggressiveDuplicateKey("Fascinatin' Rhythm")).toBe(
        computeAggressiveDuplicateKey('Fascinating Rhythm'),
      );
      expect(computeAggressiveDuplicateKey("Swingin' Shepherd Blues")).toBe(
        computeAggressiveDuplicateKey('Swinging Shepherd Blues'),
      );

      // Conjunctions: &, +, 'n' / n'
      expect(computeAggressiveDuplicateKey('Salt and Pepper')).toBe(
        computeAggressiveDuplicateKey('Salt & Pepper'),
      );
      expect(computeAggressiveDuplicateKey('Salt + Pepper')).toBe('saltandpepper');
      expect(computeAggressiveDuplicateKey("Rock 'n' Roll")).toBe('rockandroll');
      expect(computeAggressiveDuplicateKey("Rock n' Roll")).toBe('rockandroll');

      // Ol' -> old
      expect(computeAggressiveDuplicateKey("Ol' Man River")).toBe(
        computeAggressiveDuplicateKey('Old Man River'),
      );
    });

    it('keeps non-gerund words ending in -in intact', () => {
      expect(computeAggressiveDuplicateKey('Latin Quarter')).toBe('latinquarter');
      expect(computeAggressiveDuplicateKey('Latin Quarter')).not.toBe(
        computeAggressiveDuplicateKey('Lating Quarter'),
      );
      expect(computeAggressiveDuplicateKey('Satin Doll')).toBe('satindoll');
    });

    it('does not collide unrelated titles', () => {
      const keys = new Set([
        computeAggressiveDuplicateKey('Autumn Leaves'),
        computeAggressiveDuplicateKey('Autumn in New York'),
        computeAggressiveDuplicateKey('Blue Bossa'),
        computeAggressiveDuplicateKey('Blue Monk'),
        computeAggressiveDuplicateKey('All the Things You Are'),
        computeAggressiveDuplicateKey('All of Me'),
        computeAggressiveDuplicateKey('Stella by Starlight'),
        computeAggressiveDuplicateKey('Stardust'),
      ]);
      expect(keys.size).toBe(8);
    });
  });

  describe('makeClusterDismissKey', () => {
    it('produces the same key regardless of song ID order', () => {
      expect(makeClusterDismissKey(['s2', 's1', 's3'])).toBe('s1|s2|s3');
      expect(makeClusterDismissKey(['s3', 's1', 's2'])).toBe('s1|s2|s3');
    });
  });

  describe('pickSuggestedCanonicalTitle', () => {
    it('prefers title without trailing (The) or , The', () => {
      const songs = [
        makeSong({ id: 's1', title: 'Shadow of Your Smile (The)' }),
        makeSong({ id: 's2', title: 'Shadow of Your Smile, The' }),
        makeSong({ id: 's3', title: 'The Shadow of Your Smile' }),
      ];
      const counts = new Map([
        ['s1', 5],
        ['s2', 3],
        ['s3', 1],
      ]);
      expect(pickSuggestedCanonicalTitle(songs, counts)).toBe('The Shadow of Your Smile');
    });

    it('prefers title without parenthetical subtitle when cleaner sibling exists', () => {
      const songs = [
        makeSong({ id: 's1', title: 'Cherokee (Indian Love Song)' }),
        makeSong({ id: 's2', title: 'Cherokee' }),
      ];
      const counts = new Map([
        ['s1', 4],
        ['s2', 1],
      ]);
      expect(pickSuggestedCanonicalTitle(songs, counts)).toBe('Cherokee');
    });

    it('tie-breaks by apostrophes/punctuation, then chart count, then shorter length', () => {
      const songs = [
        makeSong({ id: 's1', title: 'Bernies Tune' }),
        makeSong({ id: 's2', title: "Bernie's Tune" }),
      ];
      const counts = new Map([
        ['s1', 5],
        ['s2', 1],
      ]);
      expect(pickSuggestedCanonicalTitle(songs, counts)).toBe("Bernie's Tune");

      const spacingSongs = [
        makeSong({ id: 'a', title: 'Some Day' }),
        makeSong({ id: 'b', title: 'Someday' }),
      ];
      expect(
        pickSuggestedCanonicalTitle(
          spacingSongs,
          new Map([
            ['a', 1],
            ['b', 1],
          ]),
        ),
      ).toBe('Someday');

      expect(
        pickSuggestedCanonicalTitle(
          spacingSongs,
          new Map([
            ['a', 3],
            ['b', 1],
          ]),
        ),
      ).toBe('Some Day');
    });
  });

  describe('findDuplicateSongClusters', () => {
    const books: Book[] = [
      makeBook({ id: 'b1', title: 'Real Book 1' }),
      makeBook({ id: 'b2', title: 'Colorado Cookbook' }),
      makeBook({ id: 'b3', title: 'New Real Book 1' }),
      makeBook({ id: 'b4', title: 'Jazz LTD' }),
    ];

    it('groups duplicates, formats compact source summaries, and sorts by totalCharts desc', () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: "Bernie's Tune", composer: 'Bernie Miller' }),
        makeSong({ id: 's2', title: 'Bernies Tune' }),
        makeSong({ id: 's3', title: 'Cherokee' }),
        makeSong({ id: 's4', title: 'Cherokee (Indian Love Song)' }),
        makeSong({ id: 's5', title: 'Autumn Leaves' }), // singleton
        makeSong({ id: 's6', title: 'A' }), // key length < 2, skipped
        makeSong({ id: 's7', title: 'A!' }), // key length < 2, skipped
      ];

      const charts: Chart[] = [
        makeChart({ id: 'c1', songId: 's1', bookId: 'b1', bookPage: 42 }),
        makeChart({ id: 'c2', songId: 's2', bookId: 'b2', bookPage: 18 }),
        makeChart({ id: 'c3', songId: 's3', bookId: 'b1', bookPage: 80 }),
        makeChart({ id: 'c4', songId: 's3', bookId: 'b2', bookPage: 55 }),
        makeChart({ id: 'c5', songId: 's3', bookId: 'b3', bookPage: 101 }),
        makeChart({ id: 'c6', songId: 's3', bookId: 'b4', bookPage: 12 }),
        makeChart({ id: 'c7', songId: 's4', label: 'Lead Sheet' }),
      ];

      const clusters = findDuplicateSongClusters(songs, charts, books, new Set());
      expect(clusters).toHaveLength(2);

      // Cherokee has 5 charts, Bernie's Tune has 2 charts -> Cherokee first
      expect(clusters[0].key).toBe('cherokee');
      expect(clusters[0].suggestedTitle).toBe('Cherokee');
      expect(clusters[0].totalCharts).toBe(5);
      expect(clusters[0].suggestedTargetSongId).toBe('s3');
      expect(clusters[0].items[0].sourceSummary).toBe(
        'Real Book 1 p. 80 · Colorado Cookbook p. 55 · New Real Book 1 p. 101 · +1 more',
      );
      expect(clusters[0].items[1].sourceSummary).toBe('Lead Sheet');

      expect(clusters[1].key).toBe('berniestune');
      expect(clusters[1].suggestedTitle).toBe("Bernie's Tune");
      expect(clusters[1].totalCharts).toBe(2);
      expect(clusters[1].items[0].sourceSummary).toBe('Real Book 1 p. 42');
      expect(clusters[1].items[1].sourceSummary).toBe('Colorado Cookbook p. 18');
    });

    it('filters out dismissed clusters', () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: "Bernie's Tune" }),
        makeSong({ id: 's2', title: 'Bernies Tune' }),
        makeSong({ id: 's3', title: 'Someday' }),
        makeSong({ id: 's4', title: 'Some Day' }),
      ];

      const dismissed = new Set([makeClusterDismissKey(['s1', 's2'])]);
      const clusters = findDuplicateSongClusters(songs, [], [], dismissed);

      expect(clusters).toHaveLength(1);
      expect(clusters[0].key).toBe('someday');
      expect(clusters[0].matchKind).toBe('exact');
    });

    it('clusters all 4 Do Nothin Til You Hear From Me variants as exact', () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: "Do Nothin' 'Til You Hear From Me" }),
        makeSong({ id: 's2', title: "Do Nothin' Til You Hear From Me" }),
        makeSong({ id: 's3', title: 'Do Nothing Till You Hear From Me' }),
        makeSong({ id: 's4', title: 'Do Nothing Until You Hear From Me' }),
      ];

      const clusters = findDuplicateSongClusters(songs, [], [], new Set());
      expect(clusters).toHaveLength(1);
      expect(clusters[0].matchKind).toBe('exact');
      expect(clusters[0].items).toHaveLength(4);
    });

    it("unwraps parentheticals so (I'm) Confessin' matches both Confessin' and I'm Confessin' as exact", () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: "(I'm) Confessin'" }),
        makeSong({ id: 's2', title: "I'm Confessin'" }),
        makeSong({ id: 's3', title: "Confessin'" }),
      ];

      const clusters = findDuplicateSongClusters(songs, [], [], new Set());
      expect(clusters).toHaveLength(1);
      expect(clusters[0].matchKind).toBe('exact');
      expect(clusters[0].items.map((item) => item.song.id).sort()).toEqual(['s1', 's2', 's3']);
    });

    it('detects spelling typos via Tier 2 Block A as similar', () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: 'Cantaloupe Island' }),
        makeSong({ id: 's2', title: 'Cantelope Island' }),
      ];

      const clusters = findDuplicateSongClusters(songs, [], [], new Set());
      expect(clusters).toHaveLength(1);
      expect(clusters[0].matchKind).toBe('similar');
      expect(clusters[0].items.map((item) => item.song.id).sort()).toEqual(['s1', 's2']);
    });

    it('detects 3+-word prefix + 1 trailing word via Tier 2 Block B as similar', () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: 'Bess, You Is My Woman' }),
        makeSong({ id: 's2', title: 'Bess, You Is My Woman, Now' }),
      ];

      const clusters = findDuplicateSongClusters(songs, [], [], new Set());
      expect(clusters).toHaveLength(1);
      expect(clusters[0].matchKind).toBe('similar');
      expect(clusters[0].items.map((item) => item.song.id).sort()).toEqual(['s1', 's2']);
    });

    it('enforces strict numeric guard so numbered pieces never fuzzy-match', () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: 'Blues No. 1' }),
        makeSong({ id: 's2', title: 'Blues No. 2' }),
        makeSong({ id: 's3', title: 'Opus 1' }),
        makeSong({ id: 's4', title: 'Opus 2' }),
        makeSong({ id: 's5', title: 'Symphony in D Minor No. 1' }),
        makeSong({ id: 's6', title: 'Symphony in D Minor No. 2' }),
      ];

      const clusters = findDuplicateSongClusters(songs, [], [], new Set());
      expect(clusters).toHaveLength(0);
    });

    it('sorts exact clusters before similar clusters even when similar has more charts', () => {
      const songs: Song[] = [
        makeSong({ id: 's1', title: 'Cantaloupe Island' }),
        makeSong({ id: 's2', title: 'Cantelope Island' }),
        makeSong({ id: 's3', title: 'Salt and Pepper' }),
        makeSong({ id: 's4', title: 'Salt & Pepper' }),
      ];
      const charts: Chart[] = [
        makeChart({ id: 'c1', songId: 's1' }),
        makeChart({ id: 'c2', songId: 's1' }),
        makeChart({ id: 'c3', songId: 's2' }),
        makeChart({ id: 'c4', songId: 's3' }),
      ];

      const clusters = findDuplicateSongClusters(songs, charts, [], new Set());
      expect(clusters).toHaveLength(2);
      expect(clusters[0].matchKind).toBe('exact');
      expect(clusters[0].key).toBe('saltandpepper');
      expect(clusters[1].matchKind).toBe('similar');
      expect(clusters[1].totalCharts).toBe(3);
    });
  });

  describe('dismissed duplicate key persistence', () => {
    beforeEach(() => {
      window.localStorage.removeItem(DISMISSED_DUPLICATES_STORAGE_KEY);
    });

    afterEach(() => {
      window.localStorage.removeItem(DISMISSED_DUPLICATES_STORAGE_KEY);
    });

    it('saves and loads dismissed keys from localStorage', () => {
      expect(loadDismissedDuplicateKeys().size).toBe(0);

      const keys = new Set(['s1|s2', 's3|s4|s5']);
      saveDismissedDuplicateKeys(keys);

      const loaded = loadDismissedDuplicateKeys();
      expect(loaded).toEqual(keys);
    });

    it('gracefully handles malformed localStorage values', () => {
      window.localStorage.setItem(DISMISSED_DUPLICATES_STORAGE_KEY, '{not-json');
      expect(loadDismissedDuplicateKeys().size).toBe(0);

      window.localStorage.setItem(DISMISSED_DUPLICATES_STORAGE_KEY, JSON.stringify({ foo: 'bar' }));
      expect(loadDismissedDuplicateKeys().size).toBe(0);
    });
  });
});
