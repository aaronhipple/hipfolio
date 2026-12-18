import { describe, expect, it } from 'vitest';
import { isBookPageMissingInPdf } from '../../engine/bookPageResolver';
import { buildLibrarySearchIndex } from '../../engine/searchIndex';
import type { Book, Chart, PdfFile, Song } from '../../model/types';
import {
  buildLibraryGrouping,
  getAvailableLibraryTags,
  type LibraryGroupingInput,
  matchesLibraryQuery,
  tokenizeLibraryQuery,
} from './libraryGrouping';

const makeSong = (id: string, title: string, tags: string[] = []): Song => ({
  id,
  title,
  normalizedTitle: title.toLowerCase(),
  aliases: [],
  tags,
  updatedAt: 1000,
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

const makeBook = (id: string, title = id): Book => ({
  id,
  title,
  projectIds: [],
  updatedAt: 1000,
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

const chordChart = { sourceFormat: 'ireal' as const, rawProgression: 'C' };

function makeInput(
  songs: Song[],
  charts: Chart[],
  overrides: Partial<LibraryGroupingInput> = {},
): LibraryGroupingInput {
  const selectedBook = overrides.selectedBook ?? null;
  return {
    charts,
    songMap: new Map(songs.map((song) => [song.id, song])),
    searchIndex: buildLibrarySearchIndex({
      songs,
      charts,
      books: selectedBook ? [selectedBook] : [],
      projects: [],
    }),
    query: tokenizeLibraryQuery(''),
    selectedTag: null,
    chartTypeFilter: 'all',
    scopeMode: 'all',
    bookSortMode: 'alpha',
    currentProjectId: null,
    selectedBook: null,
    activeBookPdf: null,
    selectedPacketPdfId: null,
    flattenedPacketIdSet: new Set(),
    hasPermanentCharts: false,
    hasPdfCharts: true,
    hasChordCharts: false,
    bookProjectMap: new Map(),
    isChartMissingInBookPdf: () => false,
    isBookPageMissingInPdf,
    preferredBookIds: [],
    preferredRankMap: new Map(),
    activeInstrument: 'C',
    bookTitlesById: new Map(),
    pdfMap: new Map(),
    bookPdfsByBookId: new Map(),
    showMissing: false,
    ...overrides,
  };
}

const mainChartIds = (input: LibraryGroupingInput) =>
  buildLibraryGrouping(input).mainGroups.flatMap((group) => group.charts.map((chart) => chart.id));

describe('library query tokenization and matching', () => {
  it('separates text tokens from #tag tokens and preserves the raw lowercase q', () => {
    expect(tokenizeLibraryQuery(' Autumn #Swing #ball F#m ')).toEqual({
      q: 'autumn #swing #ball f#m',
      tagQueryTokens: ['swing', 'ball'],
      textQueryTokens: ['autumn', 'f#m'],
    });
    expect(tokenizeLibraryQuery('#')).toEqual({
      q: '#',
      tagQueryTokens: [],
      textQueryTokens: [],
    });
  });

  it('matches indexed text and prefix #tag tokens across song and chart tags', () => {
    const songs = [makeSong('autumn', 'Autumn Leaves', ['swing']), makeSong('misty', 'Misty')];
    const charts = [
      makeChart('autumn-chart', 'autumn'),
      makeChart('misty-chart', 'misty', { tags: ['Ballad-Medium'] }),
    ];
    const input = makeInput(songs, charts);
    const match = (chart: Chart, rawQuery: string, selectedTag: string | null = null) => {
      const query = tokenizeLibraryQuery(rawQuery);
      return matchesLibraryQuery({
        chart,
        songMap: input.songMap,
        searchIndex: input.searchIndex,
        selectedTag,
        tagQueryTokens: query.tagQueryTokens,
        textQueryTokens: query.textQueryTokens,
      });
    };

    expect(match(charts[0], 'autumn #swi')).toBe(true);
    expect(match(charts[1], 'autumn #swi')).toBe(false);
    expect(match(charts[1], '#ball')).toBe(true);
    expect(match(charts[1], '#ball', 'ballad')).toBe(false);
    expect(match(charts[1], '', 'ballad-medium')).toBe(true);
    expect(match(charts[1], '', 'ballad')).toBe(false);
  });
});

describe('buildLibraryGrouping scopes and filters', () => {
  it('splits project matches into main and other-project groups only for a nonempty query', () => {
    const songs = [makeSong('inside', 'Inside Tune'), makeSong('outside', 'Outside Tune')];
    const charts = [
      makeChart('inside-chart', 'inside', { projectIds: ['project-1'] }),
      makeChart('outside-chart', 'outside', { projectIds: ['project-2'] }),
    ];
    const base = makeInput(songs, charts, {
      currentProjectId: 'project-1',
      scopeMode: 'project',
    });

    const searching = buildLibraryGrouping({ ...base, query: tokenizeLibraryQuery('tune') });
    expect(searching.mainGroups.map((group) => group.song.id)).toEqual(['inside']);
    expect(searching.otherGroups.map((group) => group.song.id)).toEqual(['outside']);
    expect(searching.totalMainChartCount).toBe(1);

    const browsing = buildLibraryGrouping(base);
    expect(browsing.mainGroups.map((group) => group.song.id)).toEqual(['inside']);
    expect(browsing.otherGroups).toEqual([]);

    const allProjects = buildLibraryGrouping({ ...base, scopeMode: 'all' });
    expect(allProjects.mainGroups.map((group) => group.song.id)).toEqual(['inside', 'outside']);
    expect(allProjects.otherGroups).toEqual([]);
  });

  it('applies the chart-type filter only when both chart types are present', () => {
    const songs = [makeSong('pdf', 'PDF Tune'), makeSong('chord', 'Chord Tune')];
    const charts = [
      makeChart('pdf-chart', 'pdf'),
      makeChart('chord-chart', 'chord', { chordChart }),
    ];
    const base = makeInput(songs, charts, { hasPdfCharts: true, hasChordCharts: true });

    expect(mainChartIds({ ...base, chartTypeFilter: 'pdf' })).toEqual(['pdf-chart']);
    expect(mainChartIds({ ...base, chartTypeFilter: 'chords' })).toEqual(['chord-chart']);
    expect(mainChartIds({ ...base, chartTypeFilter: 'all' })).toEqual(['chord-chart', 'pdf-chart']);
    const pdfOnly = makeInput([songs[0]], [charts[0]], {
      hasPdfCharts: true,
      hasChordCharts: false,
    });
    expect(mainChartIds({ ...pdfOnly, chartTypeFilter: 'chords' })).toEqual(['pdf-chart']);
  });

  it('sorts Book groups by page or alphabetically and sorts page-mode charts by page', () => {
    const book = makeBook('book-1', 'Test Book');
    const pdf = makePdf('pdf-1', { bookId: book.id });
    const songs = [
      makeSong('alpha', 'Alpha'),
      makeSong('zebra', 'Zebra'),
      makeSong('shared', 'Shared'),
    ];
    const charts = [
      makeChart('alpha-chart', 'alpha', { bookId: book.id, bookPage: 100 }),
      makeChart('zebra-chart', 'zebra', { bookId: book.id, bookPage: 1 }),
      makeChart('shared-late', 'shared', { bookId: book.id, bookPage: 40 }),
      makeChart('shared-early', 'shared', { bookId: book.id, bookPage: 2 }),
    ];
    const base = makeInput(songs, charts, {
      selectedBook: book,
      activeBookPdf: pdf,
      bookTitlesById: new Map([[book.id, book.title]]),
      pdfMap: new Map([[pdf.id, pdf]]),
      bookPdfsByBookId: new Map([[book.id, [pdf]]]),
    });

    const pageSorted = buildLibraryGrouping({ ...base, bookSortMode: 'page' });
    expect(pageSorted.mainGroups.map((group) => group.song.id)).toEqual([
      'zebra',
      'shared',
      'alpha',
    ]);
    expect(pageSorted.mainGroups[1].charts.map((chart) => chart.id)).toEqual([
      'shared-early',
      'shared-late',
    ]);

    const alphaSorted = buildLibraryGrouping({ ...base, bookSortMode: 'alpha' });
    expect(alphaSorted.mainGroups.map((group) => group.song.id)).toEqual([
      'alpha',
      'shared',
      'zebra',
    ]);
  });

  it('uses showMissing for Book view while the non-Book missing predicate remains authoritative', () => {
    const book = makeBook('book-1');
    const pdf = makePdf('pdf-1', { bookId: book.id, missingBookPages: [2] });
    const songs = [makeSong('visible', 'Visible'), makeSong('missing', 'Missing')];
    const charts = [
      makeChart('visible-chart', 'visible', { bookId: book.id, bookPage: 1 }),
      makeChart('missing-chart', 'missing', { bookId: book.id, bookPage: 2 }),
    ];
    const bookInput = makeInput(songs, charts, {
      selectedBook: book,
      activeBookPdf: pdf,
      bookSortMode: 'page',
    });

    expect(mainChartIds(bookInput)).toEqual(['visible-chart']);
    expect(mainChartIds({ ...bookInput, showMissing: true })).toEqual([
      'visible-chart',
      'missing-chart',
    ]);

    const nonBookInput = makeInput(songs, charts, {
      isChartMissingInBookPdf: (chart) => chart.id === 'missing-chart',
      showMissing: true,
    });
    expect(mainChartIds(nonBookInput)).toEqual(['visible-chart']);
  });

  it('suppresses un-promoted packets in default browse but isolates a selected packet', () => {
    const songs = [
      makeSong('packet', 'Packet Tune'),
      makeSong('other-packet', 'Other Packet Tune'),
      makeSong('permanent', 'Permanent Tune'),
    ];
    const charts = [
      makeChart('packet-chart', 'packet', { pdfId: 'packet-1' }),
      makeChart('other-packet-chart', 'other-packet', { pdfId: 'packet-2' }),
      makeChart('permanent-chart', 'permanent', { pdfId: 'standalone', chordChart }),
    ];
    const base = makeInput(songs, charts, {
      flattenedPacketIdSet: new Set(['packet-1', 'packet-2']),
      hasPermanentCharts: true,
      hasChordCharts: true,
    });

    expect(mainChartIds(base)).toEqual(['permanent-chart']);
    expect(mainChartIds({ ...base, query: tokenizeLibraryQuery('packet') })).toEqual([
      'other-packet-chart',
      'packet-chart',
    ]);

    const packetScope = buildLibraryGrouping({
      ...base,
      selectedPacketPdfId: 'packet-1',
      chartTypeFilter: 'chords',
    });
    expect(packetScope.mainGroups.map((group) => group.song.id)).toEqual(['packet']);
    expect(packetScope.otherGroups).toEqual([]);
    expect(packetScope.totalMainChartCount).toBe(1);
  });
});

describe('getAvailableLibraryTags', () => {
  it('normalizes and scopes tags without reading application signals', () => {
    const songs = [
      makeSong('inside', 'Inside', [' Swing ']),
      makeSong('outside', 'Outside', ['jazz']),
    ];
    const charts = [
      makeChart('inside-chart', 'inside', { projectIds: ['project-1'], tags: ['Ballad'] }),
      makeChart('outside-chart', 'outside', { projectIds: ['project-2'], tags: ['funk'] }),
    ];
    const input = makeInput(songs, charts, {
      currentProjectId: 'project-1',
      scopeMode: 'project',
    });

    expect(
      getAvailableLibraryTags({
        charts,
        songMap: input.songMap,
        selectedBook: null,
        currentProjectId: 'project-1',
        scopeMode: 'project',
        bookProjectMap: new Map(),
      }),
    ).toEqual(['swing', 'ballad']);
  });
});
