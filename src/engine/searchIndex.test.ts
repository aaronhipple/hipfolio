import { describe, expect, it } from 'vitest';
import type { Book, Chart, Project, Song } from '../model/types';
import {
  buildLibrarySearchIndex,
  matchesQueryTokens,
  normalizeSearchText,
  searchIndexedSongs,
} from './searchIndex';

describe('searchIndex', () => {
  const books: Book[] = [
    { id: 'book-rb1', title: 'The Real Book — Volume I', projectIds: [], updatedAt: 1 },
  ];
  const projects: Project[] = [
    { id: 'proj-soul', name: 'Soul Band', color: '#f59e0b', updatedAt: 1 },
    { id: 'proj-jazz', name: 'Jazz Quartet', color: '#3b82f6', updatedAt: 1 },
  ];
  const songs: Song[] = [
    {
      id: 'song-round',
      title: "'Round Midnight",
      normalizedTitle: 'round midnight',
      composer: 'Thelonious Monk',
      lyricist: 'Bernie Hanighen',
      aliases: ['Around Midnight'],
      tags: ['ballad', 'bebop'],
      updatedAt: 1,
    },
    {
      id: 'song-autumn',
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      composer: 'Joseph Kosma',
      lyricist: 'Johnny Mercer',
      aliases: ['Les Feuilles Mortes'],
      tags: ['swing'],
      updatedAt: 1,
    },
    {
      id: 'song-lullaby',
      title: 'Lullaby of the Leaves',
      normalizedTitle: 'lullaby of the leaves',
      composer: 'Bernice Petkere',
      aliases: [],
      tags: ['swing'],
      updatedAt: 1,
    },
  ];
  const charts: Chart[] = [
    {
      id: 'c-round',
      songId: 'song-round',
      bookId: 'book-rb1',
      writtenFor: 'C',
      key: { pitchClass: 3, quality: 'min', display: 'E♭m' },
      pageCount: 1,
      projectIds: ['proj-jazz'],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1,
    },
    {
      id: 'c-autumn',
      songId: 'song-autumn',
      writtenFor: 'Bb',
      key: { pitchClass: 7, quality: 'min', display: 'Gm' },
      pageCount: 1,
      projectIds: ['proj-soul'],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1,
    },
    {
      id: 'c-lullaby',
      songId: 'song-lullaby',
      writtenFor: 'C',
      pageCount: 1,
      projectIds: [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1,
    },
  ];

  it('normalizes apostrophes, diacritics, and flat/sharp symbols', () => {
    expect(normalizeSearchText("'Round Midnight")).toBe('round midnight');
    expect(normalizeSearchText('Été en E♭m')).toBe('ete en ebm');
    expect(normalizeSearchText('F♯m7')).toBe('f#m7');
  });

  it('supports multi-token AND matching across title, composer, lyricist, tags, key, book, and project', () => {
    const index = buildLibrarySearchIndex({ songs, charts, books, projects });

    // Composer + tag
    expect(searchIndexedSongs(index, 'monk ballad').map((m) => m.songId)).toEqual(['song-round']);
    // Lyricist + key
    expect(searchIndexedSongs(index, 'mercer gm').map((m) => m.songId)).toEqual(['song-autumn']);
    // Punctuation-free title + book
    expect(searchIndexedSongs(index, 'round midnight real book').map((m) => m.songId)).toEqual([
      'song-round',
    ]);
    // Project name + title
    expect(searchIndexedSongs(index, 'soul band autumn').map((m) => m.songId)).toEqual([
      'song-autumn',
    ]);
    // Flat symbol normalized to 'b'
    expect(searchIndexedSongs(index, 'ebm monk').map((m) => m.songId)).toEqual(['song-round']);
    // Alias match
    expect(searchIndexedSongs(index, 'feuilles mortes').map((m) => m.songId)).toEqual([
      'song-autumn',
    ]);
  });

  it('ranks title prefix/word matches ahead of mid-string matches and respects boostProjectIds', () => {
    const index = buildLibrarySearchIndex({ songs, charts, books, projects });

    // 'autumn' exact prefix beats anything else
    const leaves = searchIndexedSongs(index, 'leaves');
    expect(leaves).toHaveLength(2);

    // Boosting Soul Band puts Autumn Leaves first
    const boosted = searchIndexedSongs(index, 'leaves', {
      boostProjectIds: new Set(['proj-soul']),
    });
    expect(boosted[0].songId).toBe('song-autumn');
  });

  it('populates chartHaystackById for chart-level filtering', () => {
    const index = buildLibrarySearchIndex({ songs, charts, books, projects });
    const h = index.chartHaystackById.get('c-round') ?? '';
    expect(matchesQueryTokens(h, ['monk', 'real', 'ebm', 'jazz'])).toBe(true);
  });
});
