import { describe, expect, it } from 'vitest';
import type { Book, Chart, PdfFile, Song } from '../../model/types';
import {
  buildLibraryBookModel,
  buildLibraryPacketModel,
  type FlatRow,
  flattenSongGroups,
  formatPageOffset,
  getAllProjectsBadgeCount,
  getProjectChartCounts,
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

const makeChart = (id: string, songId: string, overrides: Partial<Chart> = {}): Chart => ({
  id,
  songId,
  pageCount: 1,
  supersededPdfHashes: [],
  projectIds: [],
  tags: [],
  updatedAt: 1000,
  ...overrides,
});

const makeBook = (id: string, overrides: Partial<Book> = {}): Book => ({
  id,
  title: id,
  projectIds: [],
  updatedAt: 1000,
  ...overrides,
});

const makePdf = (id: string, overrides: Partial<PdfFile> = {}): PdfFile => ({
  id,
  filename: `${id}.pdf`,
  aliases: [],
  pageCount: 100,
  byteSize: 1000,
  kind: 'fakebook',
  writtenFor: 'C',
  projectIds: [],
  pageAnchors: [],
  createdAt: 1000,
  ...overrides,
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

describe('buildLibraryPacketModel', () => {
  it('filters and sorts packets, counts only their exclusive charts, and detects permanent charts', () => {
    const olderPacket = makePdf('packet-old', { kind: 'flattened-setlist', createdAt: 100 });
    const newerPacket = makePdf('packet-new', { kind: 'flattened-setlist', createdAt: 200 });
    const linkedPacket = makePdf('packet-linked', {
      kind: 'flattened-setlist',
      bookId: 'book-1',
      createdAt: 300,
    });
    const standalonePdf = makePdf('standalone');
    const pdfFiles = [olderPacket, standalonePdf, newerPacket, linkedPacket];
    const charts = [
      makeChart('old-packet-chart', 'song-1', { pdfId: olderPacket.id }),
      makeChart('new-packet-chart', 'song-2', { pdfId: newerPacket.id }),
      makeChart('book-chart', 'song-3', { pdfId: olderPacket.id, bookId: 'book-1' }),
    ];

    const model = buildLibraryPacketModel(pdfFiles, charts);

    expect(model.flattenedPackets.map((pdf) => pdf.id)).toEqual(['packet-new', 'packet-old']);
    expect(pdfFiles.map((pdf) => pdf.id)).toEqual([
      'packet-old',
      'standalone',
      'packet-new',
      'packet-linked',
    ]);
    expect(Array.from(model.flattenedPacketIdSet)).toEqual(['packet-new', 'packet-old']);
    expect(Object.fromEntries(model.packetChartCounts)).toEqual({
      'packet-old': 1,
      'packet-new': 1,
    });
    expect(model.hasPermanentCharts).toBe(true);
  });

  it('treats only unassigned, non-chord packet charts as non-permanent', () => {
    const packet = makePdf('packet', { kind: 'flattened-setlist' });
    const packetChart = makeChart('packet-chart', 'song-1', { pdfId: packet.id });

    expect(buildLibraryPacketModel([packet], [packetChart]).hasPermanentCharts).toBe(false);
    expect(
      buildLibraryPacketModel(
        [packet],
        [makeChart('assigned-chart', 'song-2', { pdfId: packet.id, projectIds: ['project-1'] })],
      ).hasPermanentCharts,
    ).toBe(true);
    expect(
      buildLibraryPacketModel(
        [packet],
        [
          makeChart('chord-chart', 'song-3', {
            pdfId: packet.id,
            chordChart: { sourceFormat: 'ireal', rawProgression: 'C' },
          }),
        ],
      ).hasPermanentCharts,
    ).toBe(true);
  });
});

describe('buildLibraryBookModel', () => {
  it('partitions books, resolves the active scan, and counts only visible charts', () => {
    const pdfBook = makeBook('book-pdf');
    const chordBook = makeBook('book-chord');
    const mixedBook = makeBook('book-mixed');
    const emptyIrealBook = makeBook('book:ireal-empty');
    const pdfC = makePdf('pdf-c', { bookId: pdfBook.id, missingBookPages: [10] });
    const pdfBb = makePdf('pdf-bb', {
      bookId: pdfBook.id,
      writtenFor: 'Bb',
      missingBookPages: [20],
    });
    const pdfOnlyBook = makePdf('pdf-only-book', { bookId: 'book-not-in-books' });
    const charts = [
      makeChart('visible-pdf-chart', 'song-1', { bookId: pdfBook.id, bookPage: 10 }),
      makeChart('missing-pdf-chart', 'song-2', { bookId: pdfBook.id, bookPage: 20 }),
      makeChart('chord-chart', 'song-3', {
        bookId: chordBook.id,
        bookPage: 20,
        chordChart: { sourceFormat: 'ireal', rawProgression: 'C' },
      }),
      makeChart('mixed-pdf-chart', 'song-4', { bookId: mixedBook.id }),
      makeChart('mixed-chord-chart', 'song-5', {
        bookId: mixedBook.id,
        chordChart: { sourceFormat: 'ireal', rawProgression: 'C' },
      }),
    ];

    const model = buildLibraryBookModel(
      [pdfBook, chordBook, mixedBook, emptyIrealBook],
      charts,
      [pdfC, pdfBb, pdfOnlyBook],
      'Bb',
    );

    expect(model.pdfBooks).toEqual([pdfBook, mixedBook]);
    expect(model.chordBooks).toEqual([chordBook, emptyIrealBook]);
    expect(model.bookChartStatsMap.get(pdfBook.id)).toEqual({ total: 2, chordCount: 0 });
    expect(model.bookChartStatsMap.get(mixedBook.id)).toEqual({ total: 2, chordCount: 1 });
    expect(model.activeBookPdfByBookId.get(pdfBook.id)).toBe(pdfBb);
    expect(model.activeBookPdfByBookId.get('book-not-in-books')).toBe(pdfOnlyBook);
    expect(model.visibleLibraryCharts.map((chart) => chart.id)).toEqual([
      'visible-pdf-chart',
      'chord-chart',
      'mixed-pdf-chart',
      'mixed-chord-chart',
    ]);
    expect(Object.fromEntries(model.bookChartCounts)).toEqual({
      'book-pdf': 1,
      'book-chord': 1,
      'book-mixed': 2,
    });
  });
});

describe('getAllProjectsBadgeCount', () => {
  const packetChart = makeChart('packet-chart', 'song-1', { pdfId: 'packet' });
  const assignedPacketChart = makeChart('assigned-packet-chart', 'song-2', {
    pdfId: 'packet',
    projectIds: ['project-1'],
  });
  const bookChart = makeChart('book-chart', 'song-3', {
    pdfId: 'packet',
    bookId: 'book-1',
  });
  const standaloneChart = makeChart('standalone-chart', 'song-4', { pdfId: 'standalone' });
  const visibleCharts = [packetChart, assignedPacketChart, bookChart, standaloneChart];

  it('includes every visible chart when no permanent charts exist', () => {
    expect(getAllProjectsBadgeCount(visibleCharts, false, new Set(['packet']))).toBe(4);
  });

  it('omits only unassigned packet charts when permanent charts exist', () => {
    expect(getAllProjectsBadgeCount(visibleCharts, true, new Set(['packet']))).toBe(3);
  });
});

describe('getProjectChartCounts', () => {
  it('unions chart and Book project assignments without double-counting shared projects', () => {
    const counts = getProjectChartCounts(
      [
        makeChart('standalone', 'song-1', { projectIds: ['standalone-project'] }),
        makeChart('book-default', 'song-2', { bookId: 'book-1' }),
        makeChart('book-override', 'song-3', {
          bookId: 'book-1',
          projectIds: ['chart-project', 'shared-project'],
        }),
        makeChart('unmapped-book', 'song-4', {
          bookId: 'book-unmapped',
          projectIds: ['unmapped-project'],
        }),
      ],
      new Map([['book-1', new Set(['book-project', 'shared-project'])]]),
    );

    expect(Object.fromEntries(counts)).toEqual({
      'standalone-project': 1,
      'book-project': 2,
      'shared-project': 2,
      'chart-project': 1,
      'unmapped-project': 1,
    });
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
