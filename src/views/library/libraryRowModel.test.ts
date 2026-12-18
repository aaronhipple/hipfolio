import { describe, expect, it } from 'vitest';
import type { Book, Chart, PdfFile, Song } from '../../model/types';
import type { FlatRow, SongGroup } from './libraryModel';
import { buildLibraryRowView, getChartSource, type LibraryRowModelInput } from './libraryRowModel';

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

const makeBook = (id: string, title: string): Book => ({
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

const makeContext = (overrides: Partial<LibraryRowModelInput> = {}): LibraryRowModelInput => ({
  bookMap: new Map(),
  pdfMap: new Map(),
  projectNameMap: new Map(),
  selectedBook: null,
  activeBookPdf: null,
  selectedChartIds: new Set(),
  expandedSongIds: new Set(),
  publicDomainSongIds: new Set(),
  mobileSelectionMode: false,
  multiEditionClickAction: 'expand',
  isSavingOffset: false,
  ...overrides,
});

const makeGroup = (song: Song, charts: Chart[]): SongGroup => ({ song, charts });

describe('buildLibraryRowView', () => {
  it('projects a selected single chart with source, metadata, mobile text, and PD badge', () => {
    const song = makeSong({
      id: 'song-single',
      title: 'Single Tune',
      composer: 'Composer',
      year: 1950,
      tags: ['swing', 'trad', 'unused'],
    });
    const chart = makeChart('chart-single', song.id, {
      bookId: 'book-real',
      label: 'Arr.',
      bookPage: 12,
      pageCount: 2,
      key: { pitchClass: 10, display: 'Bb', quality: 'maj' },
    });
    const row: FlatRow = {
      kind: 'single',
      key: 'single:song-single',
      group: makeGroup(song, [chart]),
      chart,
    };
    const view = buildLibraryRowView(
      row,
      makeContext({
        bookMap: new Map([['book-real', makeBook('book-real', 'Real Book')]]),
        selectedChartIds: new Set([chart.id]),
        publicDomainSongIds: new Set([song.id]),
        mobileSelectionMode: true,
      }),
    );

    expect(view).toMatchObject({
      kind: 'single',
      songId: song.id,
      chartId: chart.id,
      title: song.title,
      metaText: 'Composer (1950) · swing · trad',
      mobileSubText: 'Composer (1950) · Bb · Real Book (Arr.)',
      keyText: 'Bb',
      pagesText: '2p',
      sourceText: 'Real Book (Arr.)',
      sourceHint: 'source',
      badges: { publicDomain: true, missing: false, chord: false, count: null },
      selection: {
        selected: true,
        partiallySelected: false,
        expanded: false,
        mobileMode: true,
      },
      bookPage: 12,
    });
    expect(view.actions.edit).toEqual({ visible: true, disabled: false });
    expect(view.actions.markMissing.visible).toBe(false);
    expect(view.actions.restoreMissing.visible).toBe(false);
  });

  it('projects a collapsed group with its count, partial selection, and edition hint', () => {
    const song = makeSong({ id: 'song-group', title: 'Group Tune' });
    const chartA = makeChart('chart-a', song.id, { label: 'A' });
    const chartB = makeChart('chart-b', song.id, { label: 'B' });
    const row: FlatRow = {
      kind: 'group',
      key: 'group:song-group',
      group: makeGroup(song, [chartA, chartB]),
      isExpanded: false,
    };

    const view = buildLibraryRowView(row, makeContext({ selectedChartIds: new Set([chartA.id]) }));

    expect(view).toMatchObject({
      kind: 'group',
      songId: song.id,
      chartId: null,
      preferredChartId: null,
      title: song.title,
      sourceText: '2 editions',
      sourceHint: 'multiSourceHint',
      mobileSubText: '2 editions',
      badges: { publicDomain: false, missing: false, chord: false, count: 2 },
      selection: {
        selected: false,
        partiallySelected: true,
        expanded: false,
        mobileMode: false,
      },
    });
  });

  it('projects an expanded open-preferred group with the preferred chart identity', () => {
    const song = makeSong({ id: 'song-group', title: 'Group Tune', composer: 'Composer' });
    const chartA = makeChart('chart-a', song.id, { bookId: 'book-real', label: 'C edition' });
    const chartB = makeChart('chart-b', song.id, { bookId: 'book-real', label: 'Bb edition' });
    const row: FlatRow = {
      kind: 'group',
      key: 'group:song-group',
      group: makeGroup(song, [chartA, chartB]),
      isExpanded: true,
    };

    const view = buildLibraryRowView(
      row,
      makeContext({
        bookMap: new Map([['book-real', makeBook('book-real', 'Real Book')]]),
        expandedSongIds: new Set([song.id]),
        selectedChartIds: new Set([chartA.id, chartB.id]),
        multiEditionClickAction: 'open-preferred',
        mobileSelectionMode: true,
      }),
    );

    expect(view).toMatchObject({
      kind: 'group',
      preferredChartId: chartA.id,
      sourceText: 'Real Book (C edition) · +1',
      sourceHint: 'source',
      mobileSubText: 'Composer · Real Book (C edition) · +1',
      selection: {
        selected: true,
        partiallySelected: false,
        expanded: true,
        mobileMode: true,
      },
    });
  });

  it('projects a subchart edition title, key, pages, source, and identity', () => {
    const song = makeSong({ id: 'song-sub', title: 'Parent Tune' });
    const chart = makeChart('chart-sub', song.id, {
      bookId: 'book-real',
      label: 'Arranger edition',
      bookPage: 7,
      pageCount: 3,
      key: { pitchClass: 3, display: 'Eb', quality: 'maj' },
    });
    const row: FlatRow = {
      kind: 'subchart',
      key: 'sub:song-sub:chart-sub',
      group: makeGroup(song, [chart]),
      chart,
      idx: 0,
    };

    const view = buildLibraryRowView(
      row,
      makeContext({
        bookMap: new Map([['book-real', makeBook('book-real', 'Real Book')]]),
        selectedChartIds: new Set([chart.id]),
      }),
    );

    expect(view).toMatchObject({
      kind: 'subchart',
      songId: song.id,
      chartId: chart.id,
      title: 'Arranger edition',
      metaText: '',
      mobileSubText: '',
      keyText: 'Eb',
      pagesText: '3p',
      sourceText: 'Real Book (Arranger edition)',
      sourceHint: 'source',
      badges: { publicDomain: false, missing: false, chord: false, count: null },
      selection: { selected: true, expanded: false, mobileMode: false },
      bookPage: 7,
    });
  });

  it('projects a missing-in-book row with only the restore action enabled by busy state', () => {
    const song = makeSong({ id: 'song-missing', title: 'Missing Tune' });
    const book = makeBook('book-real', 'Real Book');
    const pdf = makePdf('pdf-real', { bookId: book.id, missingBookPages: [42] });
    const chart = makeChart('chart-missing', song.id, {
      bookId: book.id,
      bookPage: 42,
    });
    const row: FlatRow = {
      kind: 'single',
      key: 'single:song-missing',
      group: makeGroup(song, [chart]),
      chart,
    };

    const view = buildLibraryRowView(
      row,
      makeContext({
        bookMap: new Map([[book.id, book]]),
        selectedBook: book,
        activeBookPdf: pdf,
        isSavingOffset: true,
      }),
    );

    expect(view).toMatchObject({
      sourceText: 'p. 42',
      sourceHint: 'bookPage',
      badges: { missing: true },
      bookPage: 42,
      actions: {
        markMissing: { visible: false, disabled: true },
        restoreMissing: { visible: true, disabled: true },
        edit: { visible: false, disabled: false },
      },
    });
  });

  it('projects a chord chart with preferred key, chord badge, and chord source fallback', () => {
    const song = makeSong({ id: 'song-chord', title: 'Chord Tune' });
    const chart = makeChart('chart-chord', song.id, {
      label: 'Lead Sheet',
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: 'C',
        preferredKey: { pitchClass: 6, display: 'F#m', quality: 'min' },
      },
      key: { pitchClass: 0, display: 'C', quality: 'maj' },
    });
    const row: FlatRow = {
      kind: 'single',
      key: 'single:song-chord',
      group: makeGroup(song, [chart]),
      chart,
    };

    const view = buildLibraryRowView(row, makeContext());

    expect(view).toMatchObject({
      keyText: 'F#m',
      pagesText: 'Chords',
      sourceText: 'Lead Sheet',
      mobileSubText: 'F#m · Chords',
      badges: { chord: true, missing: false },
      bookPage: null,
    });
  });
});

describe('getChartSource', () => {
  it('uses project names and preserves a distinct chart label', () => {
    const chart = makeChart('chart-project', 'song-project', {
      projectIds: ['project-a', 'project-b'],
      label: 'Horn edition',
    });
    const ctx = makeContext({
      projectNameMap: new Map([
        ['project-a', 'Project A'],
        ['project-b', 'Project B'],
      ]),
    });

    expect(getChartSource(chart, ctx)).toBe('Project A, Project B (Horn edition)');
  });

  it('falls back to the PDF filename and then an empty source', () => {
    const pdf = makePdf('pdf-standalone', { filename: 'standalone.pdf', kind: 'standalone' });
    const chart = makeChart('chart-pdf', 'song-pdf', { pdfId: pdf.id });
    const ctx = makeContext({ pdfMap: new Map([[pdf.id, pdf]]) });

    expect(getChartSource(chart, ctx)).toBe('standalone.pdf');
    expect(getChartSource(makeChart('chart-empty', 'song-empty'), ctx)).toBe('');
  });
});
