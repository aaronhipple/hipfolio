import { describe, expect, it } from 'vitest';
import type { Chart, PdfFile, SetlistItem, Song } from '../model/types';
import { buildStageReel, findSlideIndexForPosition, isSlideInRenderWindow } from './stageReel';

const makeSong = (id: string, title: string): Song => ({
  id,
  title,
  normalizedTitle: title.toLowerCase(),
  aliases: [],
  tags: [],
  updatedAt: 1,
});

const makePdf = (overrides: Partial<PdfFile> & { id: string; filename: string }): PdfFile => ({
  aliases: [],
  byteSize: 1024,
  kind: 'standalone',
  pageCount: 10,
  writtenFor: 'C',
  projectIds: [],
  pageAnchors: [],
  createdAt: 1,
  ...overrides,
});

const makeChart = (overrides: Partial<Chart> & { id: string; songId: string }): Chart => ({
  pageCount: 1,
  projectIds: [],
  tags: [],
  supersededPdfHashes: [],
  updatedAt: 1,
  ...overrides,
});

describe('stageReel engine', () => {
  const song1 = makeSong('song-1', 'Autumn Leaves');
  const song2 = makeSong('song-2', 'Blue Bossa');
  const song3 = makeSong('song-3', 'All The Things You Are');

  const pdfStandalone = makePdf({ id: 'pdf-1', filename: 'autumn.pdf', pageCount: 10 });
  const pdfBookC = makePdf({
    id: 'pdf-rb-c',
    filename: 'RealBook-C.pdf',
    bookId: 'book-rb1',
    kind: 'fakebook',
    pageCount: 400,
    writtenFor: 'C',
  });
  const pdfBookBb = makePdf({
    id: 'pdf-rb-bb',
    filename: 'RealBook-Bb.pdf',
    bookId: 'book-rb1',
    kind: 'fakebook',
    pageCount: 400,
    writtenFor: 'Bb',
    missingBookPages: [99],
  });
  const pdfBookEb = makePdf({
    id: 'pdf-rb-eb',
    filename: 'RealBook-Eb.pdf',
    bookId: 'book-rb1',
    kind: 'fakebook',
    pageCount: 400,
    writtenFor: 'Eb',
  });

  const chart4Pages = makeChart({
    id: 'chart-4p',
    songId: 'song-1',
    pdfId: 'pdf-1',
    pdfStartPage: 2,
    pageCount: 4,
  });

  const chart3Pages = makeChart({
    id: 'chart-3p',
    songId: 'song-2',
    bookId: 'book-rb1',
    bookPage: 40,
    pageCount: 3,
  });

  const chart1Page = makeChart({
    id: 'chart-1p',
    songId: 'song-1',
    pdfId: 'pdf-1',
    pdfStartPage: 1,
    pageCount: 1,
  });

  const chartChord = makeChart({
    id: 'chart-chord',
    songId: 'song-3',
    pageCount: 1,
    chordChart: {
      sourceFormat: 'ireal',
      rawProgression: '{*AT44C^7 |D-7 G7 Z',
    },
  });

  const chartMissingPdf = makeChart({
    id: 'chart-missing',
    songId: 'song-3',
    pdfId: 'pdf-does-not-exist',
    pageCount: 2,
  });

  const chartMissingBookPage = makeChart({
    id: 'chart-missing-bp',
    songId: 'song-2',
    bookId: 'book-rb1',
    bookPage: 99,
    pageCount: 1,
  });

  const allSongs = [song1, song2, song3];
  const allPdfs = [pdfStandalone, pdfBookC, pdfBookBb, pdfBookEb];
  const allCharts = [
    chart4Pages,
    chart3Pages,
    chart1Page,
    chartChord,
    chartMissingPdf,
    chartMissingBookPage,
  ];

  describe('buildStageReel', () => {
    it('returns empty array when neither setlistItems nor standaloneChartId is provided', () => {
      const slides = buildStageReel({
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: false,
      });
      expect(slides).toEqual([]);
    });

    it('flattens a mixed setlist in Portrait mode (1 page per slide)', () => {
      const items: SetlistItem[] = [
        { id: 's1', kind: 'section', title: 'Set 1' },
        { id: 'c1', kind: 'chart', chartId: 'chart-4p' },
        { id: 'c2', kind: 'chart', chartId: 'chart-chord' },
        {
          id: 'p1',
          kind: 'placeholder',
          title: 'Happy Birthday',
          key: { pitchClass: 5, display: 'F', quality: 'maj' },
          tempo: '120 bpm',
          note: 'Rubato intro',
        },
        { id: 'c3', kind: 'chart', chartId: 'chart-missing' },
      ];

      const slides = buildStageReel({
        setlistItems: items,
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: false,
      });

      expect(slides.map((s) => s.kind)).toEqual([
        'section',
        'pdf-pages',
        'pdf-pages',
        'pdf-pages',
        'pdf-pages',
        'chord',
        'placeholder',
        'missing-pdf',
      ]);

      expect(slides[0]).toMatchObject({
        kind: 'section',
        setlistItemIndex: 0,
        title: 'Set 1',
        pageOffset: 0,
      });

      expect(slides[1]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 1,
        chartId: 'chart-4p',
        pdfId: 'pdf-1',
        pdfPages: [2],
        pageOffset: 0,
        totalChartPages: 4,
      });

      expect(slides[4]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 1,
        pdfPages: [5],
        pageOffset: 3,
        totalChartPages: 4,
      });

      expect(slides[5]).toMatchObject({
        kind: 'chord',
        setlistItemIndex: 2,
        chartId: 'chart-chord',
        pageOffset: 0,
      });

      expect(slides[6]).toMatchObject({
        kind: 'placeholder',
        setlistItemIndex: 3,
        title: 'Happy Birthday',
        overrideKey: 'F',
        tempoBpm: 120,
        tempoLabel: '120 bpm',
        notes: 'Rubato intro',
        pageOffset: 0,
      });

      expect(slides[7]).toMatchObject({
        kind: 'missing-pdf',
        setlistItemIndex: 4,
        chartId: 'chart-missing',
        title: 'All The Things You Are',
        pageOffset: 0,
      });
    });

    it('groups multi-page PDF charts into 2-page spreads in Landscape mode, keeping odd trailing pages and 1-page charts as single-page slides', () => {
      const items: SetlistItem[] = [
        { id: 'c1', kind: 'chart', chartId: 'chart-4p' },
        { id: 'c2', kind: 'chart', chartId: 'chart-3p' },
        { id: 'c3', kind: 'chart', chartId: 'chart-1p' },
      ];

      const slides = buildStageReel({
        setlistItems: items,
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: true,
      });

      expect(slides).toHaveLength(5);

      // 4-page chart -> [2, 3], [4, 5]
      expect(slides[0]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 0,
        pdfPages: [2, 3],
        pageOffset: 0,
        totalChartPages: 4,
      });
      expect(slides[1]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 0,
        pdfPages: [4, 5],
        pageOffset: 2,
        totalChartPages: 4,
      });

      // 3-page chart -> [40, 41], [42]
      expect(slides[2]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 1,
        pdfId: 'pdf-rb-c',
        pdfPages: [40, 41],
        pageOffset: 0,
        totalChartPages: 3,
      });
      expect(slides[3]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 1,
        pdfId: 'pdf-rb-c',
        pdfPages: [42],
        pageOffset: 2,
        totalChartPages: 3,
      });

      // 1-page chart -> [1]
      expect(slides[4]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 2,
        pdfPages: [1],
        pageOffset: 0,
        totalChartPages: 1,
      });
    });

    it('resolves fakebook transposition precedence: selectedBookPdfOverride > sessionInstrumentOverride > item.instrumentOverride > activeInstrument', () => {
      const items: SetlistItem[] = [
        { id: 'c1', kind: 'chart', chartId: 'chart-3p', instrumentOverride: 'Eb' },
        { id: 'c2', kind: 'chart', chartId: 'chart-3p' },
      ];

      // Default activeInstrument = 'C': item 0 uses Eb, item 1 uses C
      const baseSlides = buildStageReel({
        setlistItems: items,
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: true,
      });
      expect(baseSlides[0]).toMatchObject({ kind: 'pdf-pages', pdfId: 'pdf-rb-eb' });
      expect(baseSlides[2]).toMatchObject({ kind: 'pdf-pages', pdfId: 'pdf-rb-c' });

      // sessionInstrumentOverride on item 0 overrides item.instrumentOverride
      const sessionInstSlides = buildStageReel({
        setlistItems: items,
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: true,
        sessionInstrumentOverride: { itemIndex: 0, instrument: 'Bb' },
      });
      expect(sessionInstSlides[0]).toMatchObject({ kind: 'pdf-pages', pdfId: 'pdf-rb-bb' });

      // selectedBookPdfOverride takes highest precedence
      const explicitPdfSlides = buildStageReel({
        setlistItems: items,
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: true,
        sessionInstrumentOverride: { itemIndex: 0, instrument: 'Bb' },
        selectedBookPdfOverride: { itemIndex: 0, pdfId: 'pdf-rb-c' },
      });
      expect(explicitPdfSlides[0]).toMatchObject({ kind: 'pdf-pages', pdfId: 'pdf-rb-c' });
    });

    it('resolves standalone sibling chart when SetlistChartItem has instrumentOverride', () => {
      const pdfC = makePdf({ id: 'pdf-sib-c', filename: 'Tune-C.pdf', writtenFor: 'C' });
      const pdfBb = makePdf({ id: 'pdf-sib-bb', filename: 'Tune-Bb.pdf', writtenFor: 'Bb' });
      const chartC = makeChart({
        id: 'chart-sib-c',
        songId: 'song-1',
        pdfId: 'pdf-sib-c',
        writtenFor: 'C',
        pageCount: 1,
      });
      const chartBb = makeChart({
        id: 'chart-sib-bb',
        songId: 'song-1',
        pdfId: 'pdf-sib-bb',
        writtenFor: 'Bb',
        pageCount: 1,
      });

      const slides = buildStageReel({
        setlistItems: [
          { id: 'i1', kind: 'chart', chartId: 'chart-sib-c', instrumentOverride: 'Bb' },
        ],
        charts: [chartC, chartBb],
        songs: [song1],
        pdfFiles: [pdfC, pdfBb],
        activeInstrument: 'C',
        isLandscapeSpread: false,
      });

      expect(slides).toHaveLength(1);
      expect(slides[0]).toMatchObject({
        kind: 'pdf-pages',
        chartId: 'chart-sib-bb',
        pdfId: 'pdf-sib-bb',
      });
    });

    it('emits missing-pdf slide when bookPage is marked missing in the active book PDF scan', () => {
      const slides = buildStageReel({
        setlistItems: [{ id: 'i1', kind: 'chart', chartId: 'chart-missing-bp' }],
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'Bb',
        isLandscapeSpread: false,
      });

      expect(slides).toHaveLength(1);
      expect(slides[0]).toMatchObject({
        kind: 'missing-pdf',
        chartId: 'chart-missing-bp',
        title: 'Blue Bossa',
        filename: 'RealBook-Bb.pdf',
      });
    });

    it('supports standaloneChartId mode and applies fixPageOverride delta', () => {
      const slides = buildStageReel({
        standaloneChartId: 'chart-4p',
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: true,
        fixPageOverride: { itemIndex: 0, delta: 2 },
      });

      expect(slides).toHaveLength(2);
      expect(slides[0]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 0,
        pdfPages: [4, 5],
        pageOffset: 0,
      });
      expect(slides[1]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 0,
        pdfPages: [6, 7],
        pageOffset: 2,
      });
    });

    it('encodes spread arity (-1p vs -2p) in ReelSlidePdfPages.id so Portrait ↔ Landscape remounts cleanly', () => {
      const portrait = buildStageReel({
        standaloneChartId: 'chart-4p',
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: false,
      });
      const landscape = buildStageReel({
        standaloneChartId: 'chart-4p',
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: true,
      });

      expect(portrait[0].id).toMatch(/-0-1p$/);
      expect(landscape[0].id).toMatch(/-0-2p$/);
      expect(portrait[0].id).not.toBe(landscape[0].id);
    });

    it('supports ephemeral sessionVariant override on a specific setlist item', () => {
      const slides = buildStageReel({
        setlistItems: [{ id: 'i1', kind: 'chart', chartId: 'chart-4p' }],
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        isLandscapeSpread: false,
        sessionVariant: { itemIndex: 0, chartId: 'chart-chord' },
      });

      expect(slides).toHaveLength(1);
      expect(slides[0]).toMatchObject({
        kind: 'chord',
        setlistItemIndex: 0,
        chartId: 'chart-chord',
      });
    });
  });

  describe('findSlideIndexForPosition', () => {
    const items: SetlistItem[] = [
      { id: 's1', kind: 'section', title: 'Set 1' },
      { id: 'c1', kind: 'chart', chartId: 'chart-4p' },
      { id: 'c2', kind: 'chart', chartId: 'chart-3p' },
      { id: 'p1', kind: 'placeholder', title: 'Encore' },
    ];

    const portraitSlides = buildStageReel({
      setlistItems: items,
      charts: allCharts,
      songs: allSongs,
      pdfFiles: allPdfs,
      activeInstrument: 'C',
      isLandscapeSpread: false,
    });

    const landscapeSlides = buildStageReel({
      setlistItems: items,
      charts: allCharts,
      songs: allSongs,
      pdfFiles: allPdfs,
      activeInstrument: 'C',
      isLandscapeSpread: true,
    });

    it('maps Portrait pageOffset 1 to the Landscape [0, 1] spread slide', () => {
      // Portrait: item 1 has slides at indices 1 (off 0), 2 (off 1), 3 (off 2), 4 (off 3)
      expect(findSlideIndexForPosition(portraitSlides, 1, 1)).toBe(2);
      // Landscape: item 1 has slides at indices 1 (off 0, [2,3]) and 2 (off 2, [4,5])
      expect(findSlideIndexForPosition(landscapeSlides, 1, 1)).toBe(1);
      expect(findSlideIndexForPosition(landscapeSlides, 1, 2)).toBe(2);
      expect(findSlideIndexForPosition(landscapeSlides, 1, 3)).toBe(2);
    });

    it('maps Landscape spread pageOffset 2 back to Portrait pageOffset 2', () => {
      expect(findSlideIndexForPosition(portraitSlides, 1, 2)).toBe(3);
    });

    it('finds section and placeholder slides accurately', () => {
      expect(findSlideIndexForPosition(landscapeSlides, 0, 0)).toBe(0);
      expect(findSlideIndexForPosition(landscapeSlides, 3, 0)).toBe(5);
    });

    it('clamps out-of-range offsets and falls back safely to 0 on empty or missing item', () => {
      expect(findSlideIndexForPosition([], 0, 0)).toBe(0);
      expect(findSlideIndexForPosition(landscapeSlides, 99, 0)).toBe(0);
      expect(findSlideIndexForPosition(landscapeSlides, 1, -2)).toBe(1);
      expect(findSlideIndexForPosition(landscapeSlides, 1, 99)).toBe(2);
    });
  });

  describe('isSlideInRenderWindow', () => {
    it('enforces the default 3-slide window [active - 1, active, active + 1]', () => {
      expect(isSlideInRenderWindow(3, 5)).toBe(false);
      expect(isSlideInRenderWindow(4, 5)).toBe(true);
      expect(isSlideInRenderWindow(5, 5)).toBe(true);
      expect(isSlideInRenderWindow(6, 5)).toBe(true);
      expect(isSlideInRenderWindow(7, 5)).toBe(false);
    });

    it('supports custom radius values', () => {
      expect(isSlideInRenderWindow(4, 5, 0)).toBe(false);
      expect(isSlideInRenderWindow(5, 5, 0)).toBe(true);
      expect(isSlideInRenderWindow(3, 5, 2)).toBe(true);
      expect(isSlideInRenderWindow(2, 5, 2)).toBe(false);
    });
  });
});
