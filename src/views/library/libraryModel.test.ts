import { describe, expect, it } from 'vitest';
import type { Chart, Song } from '../../model/types';
import {
  type FlatRow,
  flattenSongGroups,
  formatPageOffset,
  makeLibraryScrollResetKey,
  matchTagToken,
  pickBestTargetSong,
  type SongGroup,
  sortTagsCanonical,
} from './libraryModel';

const makeSong = (overrides: Partial<Song> & Pick<Song, 'id' | 'title'>): Song => ({
  normalizedTitle: overrides.title.toLowerCase(),
  aliases: [],
  tags: [],
  updatedAt: 1000,
  ...overrides,
});

const makeChart = (id: string, songId: string): Chart => ({
  id,
  songId,
  pageCount: 1,
  supersededPdfHashes: [],
  projectIds: [],
  tags: [],
  updatedAt: 1000,
});

describe('flattenSongGroups', () => {
  const singleSong = makeSong({ id: 'song-single', title: 'Single Tune' });
  const multiSong = makeSong({ id: 'song-multi', title: 'Multi Tune' });
  const singleChart = makeChart('chart-single', singleSong.id);
  const multiChartA = makeChart('chart-a', multiSong.id);
  const multiChartB = makeChart('chart-b', multiSong.id);
  const groups: SongGroup[] = [
    { song: singleSong, charts: [singleChart] },
    { song: multiSong, charts: [multiChartA, multiChartB] },
  ];

  it('emits a single row for one-chart songs and a collapsed group row for multi-chart songs', () => {
    const rows = flattenSongGroups(groups, new Set());

    expect(rows).toEqual([
      {
        kind: 'single',
        key: 'single:song-single',
        group: groups[0],
        chart: singleChart,
      },
      {
        kind: 'group',
        key: 'group:song-multi',
        group: groups[1],
        isExpanded: false,
      },
    ]);
  });

  it('emits subchart rows with stable keys and indices for expanded groups', () => {
    const rows: FlatRow[] = flattenSongGroups(groups, new Set(['song-multi']));

    expect(rows.map((row) => row.kind)).toEqual(['single', 'group', 'subchart', 'subchart']);
    expect(rows[1]).toEqual({
      kind: 'group',
      key: 'group:song-multi',
      group: groups[1],
      isExpanded: true,
    });
    expect(rows[2]).toEqual({
      kind: 'subchart',
      key: 'sub:song-multi:chart-a',
      group: groups[1],
      chart: multiChartA,
      idx: 0,
    });
    expect(rows[3]).toEqual({
      kind: 'subchart',
      key: 'sub:song-multi:chart-b',
      group: groups[1],
      chart: multiChartB,
      idx: 1,
    });
  });

  it('keeps a single-chart song as a single row even when its id is in expandedIds', () => {
    const rows = flattenSongGroups(groups, new Set(['song-single']));
    expect(rows.map((row) => row.kind)).toEqual(['single', 'group']);
    expect(rows[0].key).toBe('single:song-single');
  });
});

describe('makeLibraryScrollResetKey', () => {
  it('joins the scope and filter fields with pipes', () => {
    expect(
      makeLibraryScrollResetKey('project-1', 'book-2', 'jazz', 'bebop', 'alpha', 'chords'),
    ).toBe('project-1|book-2|jazz|bebop|alpha|chords');
  });

  it('uses empty strings for null project, book, and tag values', () => {
    expect(makeLibraryScrollResetKey(null, null, '', null, 'page', 'all')).toBe('||||page|all');
    expect(makeLibraryScrollResetKey(null, null, 'search', null, 'page', 'pdf')).toBe(
      '||search||page|pdf',
    );
  });
});

describe('sortTagsCanonical', () => {
  it('orders known tags by CANONICAL_TAG_ORDER regardless of input order', () => {
    expect(sortTagsCanonical(['holiday', 'trad', 'swing', 'bebop'])).toEqual([
      'swing',
      'bebop',
      'trad',
      'holiday',
    ]);
  });

  it('ranks known tags case-insensitively while preserving the original tag strings', () => {
    expect(sortTagsCanonical(['BEBOP', 'swing'])).toEqual(['swing', 'BEBOP']);
  });

  it('sorts unknown tags after known tags with localeCompare', () => {
    expect(sortTagsCanonical(['zeta', 'swing', 'alpha'])).toEqual(['swing', 'alpha', 'zeta']);
  });
});

describe('matchTagToken', () => {
  it('matches trimmed and lowercased exact or prefix tags', () => {
    expect(matchTagToken('Swing', 'swing')).toBe(true);
    expect(matchTagToken('  BALLAD  ', 'ballad')).toBe(true);
    expect(matchTagToken('swing', 'sw')).toBe(true);
  });

  it('matches hyphenated tags against space-separated input', () => {
    expect(matchTagToken('bossa nova', 'bossa-nova')).toBe(true);
    expect(matchTagToken('bossa nova', 'bossa')).toBe(true);
  });

  it('rejects blank and non-matching tags', () => {
    expect(matchTagToken('', 'swing')).toBe(false);
    expect(matchTagToken('   ', 'swing')).toBe(false);
    expect(matchTagToken('ballad', 'swing')).toBe(false);
  });
});

describe('formatPageOffset', () => {
  it('prefixes positive offsets with a plus sign', () => {
    expect(formatPageOffset(1)).toBe('+1');
    expect(formatPageOffset(12)).toBe('+12');
  });

  it('leaves zero and negative offsets unprefixed', () => {
    expect(formatPageOffset(0)).toBe('0');
    expect(formatPageOffset(-1)).toBe('-1');
    expect(formatPageOffset(-12)).toBe('-12');
  });
});

describe('pickBestTargetSong', () => {
  it('prefers the song with the higher metadata score', () => {
    const sparse = makeSong({ id: 'sparse', title: 'Short' });
    const rich = makeSong({
      id: 'rich',
      title: 'A Much Longer Title',
      composer: 'Composer',
      lyricist: 'Lyricist',
      year: 1950,
      copyrightStatus: 'public-domain',
      tags: ['swing'],
      aliases: ['alias'],
    });

    expect(pickBestTargetSong([sparse, rich]).id).toBe('rich');
    expect(pickBestTargetSong([rich, sparse]).id).toBe('rich');
  });

  it('breaks equal metadata scores by shorter trimmed title', () => {
    const shorter = makeSong({ id: 'shorter', title: '  Bb  ' });
    const longer = makeSong({ id: 'longer', title: 'Longer Title' });

    expect(pickBestTargetSong([longer, shorter]).id).toBe('shorter');
  });

  it('breaks equal score and trimmed length ties by title collation', () => {
    const aaa = makeSong({ id: 'aaa', title: 'aaa' });
    const bbb = makeSong({ id: 'bbb', title: 'bbb' });

    expect(pickBestTargetSong([bbb, aaa]).id).toBe('aaa');
  });
});
