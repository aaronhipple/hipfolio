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
      });
      expect(slides).toEqual([]);
    });

    it('flattens a mixed setlist into individual single-page ribbon tiles', () => {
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

    it('emits 1 PDF page per ribbon tile across consecutive multi-page and 1-page charts', () => {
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
      });

      // 4 + 3 + 1 = 8 individual single-page ribbon tiles
      expect(slides).toHaveLength(8);
      for (const slide of slides) {
        expect(slide.kind).toBe('pdf-pages');
        if (slide.kind === 'pdf-pages') {
          expect(slide.pdfPages).toHaveLength(1);
        }
      }

      // 4-page chart -> [2], [3], [4], [5]
      expect(slides[0]).toMatchObject({
        setlistItemIndex: 0,
        pdfPages: [2],
        pageOffset: 0,
        totalChartPages: 4,
      });
      expect(slides[3]).toMatchObject({
        setlistItemIndex: 0,
        pdfPages: [5],
        pageOffset: 3,
        totalChartPages: 4,
      });

      // 3-page chart -> [40], [41], [42]
      expect(slides[4]).toMatchObject({
        setlistItemIndex: 1,
        pdfId: 'pdf-rb-c',
        pdfPages: [40],
        pageOffset: 0,
        totalChartPages: 3,
      });
      expect(slides[6]).toMatchObject({
        setlistItemIndex: 1,
        pdfId: 'pdf-rb-c',
        pdfPages: [42],
        pageOffset: 2,
        totalChartPages: 3,
      });

      // 1-page chart -> [1]
      expect(slides[7]).toMatchObject({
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

      // Default activeInstrument = 'C': item 0 (3 tiles: 0..2) uses Eb, item 1 (3 tiles: 3..5) uses C
      const baseSlides = buildStageReel({
        setlistItems: items,
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
      });
      expect(baseSlides[0]).toMatchObject({ kind: 'pdf-pages', pdfId: 'pdf-rb-eb' });
      expect(baseSlides[3]).toMatchObject({ kind: 'pdf-pages', pdfId: 'pdf-rb-c' });

      // sessionInstrumentOverride on item 0 overrides item.instrumentOverride
      const sessionInstSlides = buildStageReel({
        setlistItems: items,
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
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
        fixPageOverride: { itemIndex: 0, delta: 2 },
      });

      expect(slides).toHaveLength(4);
      expect(slides[0]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 0,
        pdfPages: [4],
        pageOffset: 0,
      });
      expect(slides[3]).toMatchObject({
        kind: 'pdf-pages',
        setlistItemIndex: 0,
        pdfPages: [7],
        pageOffset: 3,
      });
    });

    it('supports ephemeral sessionVariant override on a specific setlist item', () => {
      const slides = buildStageReel({
        setlistItems: [{ id: 'i1', kind: 'chart', chartId: 'chart-4p' }],
        charts: allCharts,
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        sessionVariant: { itemIndex: 0, chartId: 'chart-chord' },
      });

      expect(slides).toHaveLength(1);
      expect(slides[0]).toMatchObject({
        kind: 'chord',
        setlistItemIndex: 0,
        chartId: 'chart-chord',
        title: 'All The Things You Are',
        concertKey: { pitchClass: 0, display: 'C', quality: 'maj' },
        instrument: 'C',
      });
    });

    it('populates self-contained chord slide metadata and scopes liveConcertKeyOverride to the targeted item', () => {
      const songWithComposer: Song = {
        ...song3,
        composer: 'Jerome Kern',
      };
      const chordWithKey = makeChart({
        id: 'chart-chord-ab',
        songId: 'song-3',
        key: { pitchClass: 8, display: 'Ab', quality: 'maj' },
        pageCount: 1,
        chordChart: {
          sourceFormat: 'ireal',
          rawProgression: '{*AT44F-7 |Bb-7 Eb7 Z',
        },
      });
      const items: SetlistItem[] = [
        {
          id: 'c1',
          kind: 'chart',
          chartId: 'chart-chord-ab',
          note: 'Vocal intro',
          tempo: '132 bpm',
          instrumentOverride: 'Bb',
        },
        {
          id: 'c2',
          kind: 'chart',
          chartId: 'chart-chord',
          targetKey: { pitchClass: 5, display: 'F', quality: 'maj' },
        },
      ];

      const slides = buildStageReel({
        setlistItems: items,
        charts: [...allCharts, chordWithKey],
        songs: [song1, song2, songWithComposer],
        pdfFiles: allPdfs,
        activeInstrument: 'Eb',
        liveConcertKeyOverride: {
          itemIndex: 0,
          key: { pitchClass: 10, display: 'Bb', quality: 'maj' },
        },
      });

      expect(slides).toHaveLength(2);
      expect(slides[0]).toMatchObject({
        kind: 'chord',
        setlistItemIndex: 0,
        chartId: 'chart-chord-ab',
        title: 'All The Things You Are',
        composer: 'Jerome Kern',
        concertKey: { pitchClass: 10, display: 'Bb', quality: 'maj' },
        instrument: 'Bb',
        note: 'Vocal intro',
        tempo: '132 bpm',
      });
      // Second chord slide must NOT receive item 0's liveConcertKeyOverride
      expect(slides[1]).toMatchObject({
        kind: 'chord',
        setlistItemIndex: 1,
        chartId: 'chart-chord',
        title: 'All The Things You Are',
        concertKey: { pitchClass: 5, display: 'F', quality: 'maj' },
        instrument: 'Eb',
      });
    });

    it('populates title and calledKeyMismatchLabel on pdf-pages slides', () => {
      const chartInG = makeChart({
        id: 'chart-g',
        songId: 'song-1',
        pdfId: 'pdf-1',
        pdfStartPage: 1,
        pageCount: 1,
        key: { pitchClass: 7, display: 'G', quality: 'min' },
      });
      const items: SetlistItem[] = [
        // Mismatched called key vs printed key
        {
          id: 'i1',
          kind: 'chart',
          chartId: 'chart-g',
          targetKey: { pitchClass: 5, display: 'F', quality: 'min' },
        },
        // Matching called key vs printed key
        {
          id: 'i2',
          kind: 'chart',
          chartId: 'chart-g',
          targetKey: { pitchClass: 7, display: 'G', quality: 'min' },
        },
        // Called key on chart with unknown printed key
        {
          id: 'i3',
          kind: 'chart',
          chartId: 'chart-1p',
          targetKey: { pitchClass: 10, display: 'Bb', quality: 'maj' },
        },
      ];

      const slides = buildStageReel({
        setlistItems: items,
        charts: [...allCharts, chartInG],
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
      });

      expect(slides).toHaveLength(3);
      expect(slides[0]).toMatchObject({
        kind: 'pdf-pages',
        title: 'Autumn Leaves',
        calledKeyMismatchLabel: 'PLAY IN F (chart in G)',
      });
      expect(slides[1]).toMatchObject({
        kind: 'pdf-pages',
        title: 'Autumn Leaves',
        calledKeyMismatchLabel: null,
      });
      expect(slides[2]).toMatchObject({
        kind: 'pdf-pages',
        title: 'Autumn Leaves',
        calledKeyMismatchLabel: 'PLAY IN Bb',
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

    const slides = buildStageReel({
      setlistItems: items,
      charts: allCharts,
      songs: allSongs,
      pdfFiles: allPdfs,
      activeInstrument: 'C',
    });

    it('maps (setlistItemIndex, pageOffset) directly to the exact single-page ribbon tile', () => {
      // Index 0: section
      // Indices 1..4: chart-4p (offsets 0..3)
      // Indices 5..7: chart-3p (offsets 0..2)
      // Index 8: placeholder
      expect(findSlideIndexForPosition(slides, 0, 0)).toBe(0);
      expect(findSlideIndexForPosition(slides, 1, 0)).toBe(1);
      expect(findSlideIndexForPosition(slides, 1, 1)).toBe(2);
      expect(findSlideIndexForPosition(slides, 1, 2)).toBe(3);
      expect(findSlideIndexForPosition(slides, 1, 3)).toBe(4);
      expect(findSlideIndexForPosition(slides, 2, 0)).toBe(5);
      expect(findSlideIndexForPosition(slides, 2, 2)).toBe(7);
      expect(findSlideIndexForPosition(slides, 3, 0)).toBe(8);
    });

    it('clamps out-of-range offsets and falls back safely to 0 on empty or missing item', () => {
      expect(findSlideIndexForPosition([], 0, 0)).toBe(0);
      expect(findSlideIndexForPosition(slides, 99, 0)).toBe(0);
      expect(findSlideIndexForPosition(slides, 1, -2)).toBe(1);
      expect(findSlideIndexForPosition(slides, 1, 99)).toBe(4);
    });
  });

  describe('isSlideInRenderWindow', () => {
    it('enforces the 3-tile window [active - 1, active, active + 1] in Portrait mode', () => {
      expect(isSlideInRenderWindow(3, 5, false)).toBe(false);
      expect(isSlideInRenderWindow(4, 5, false)).toBe(true);
      expect(isSlideInRenderWindow(5, 5, false)).toBe(true);
      expect(isSlideInRenderWindow(6, 5, false)).toBe(true);
      expect(isSlideInRenderWindow(7, 5, false)).toBe(false);
      // Default parameter is Portrait (false)
      expect(isSlideInRenderWindow(7, 5)).toBe(false);
    });

    it('enforces the 4-tile window [active - 1, active, active + 1, active + 2] in Landscape mode', () => {
      expect(isSlideInRenderWindow(3, 5, true)).toBe(false);
      expect(isSlideInRenderWindow(4, 5, true)).toBe(true);
      expect(isSlideInRenderWindow(5, 5, true)).toBe(true);
      expect(isSlideInRenderWindow(6, 5, true)).toBe(true);
      expect(isSlideInRenderWindow(7, 5, true)).toBe(true);
      expect(isSlideInRenderWindow(8, 5, true)).toBe(false);
    });
  });

  describe('chordChart.preferredKey precedence', () => {
    const chordWithPreferred = makeChart({
      id: 'chart-chord-pref',
      songId: 'song-3',
      key: { pitchClass: 0, display: 'C', quality: 'maj' },
      pageCount: 1,
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: '{*AT44C^7 |D-7 G7 Z',
        preferredKey: { pitchClass: 3, display: 'Eb', quality: 'maj' },
      },
    });

    it('uses chordChart.preferredKey over chart.key for standalone and setlist items without targetKey', () => {
      const standaloneSlides = buildStageReel({
        standaloneChartId: chordWithPreferred.id,
        charts: [chordWithPreferred],
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
      });
      expect(standaloneSlides).toHaveLength(1);
      expect(standaloneSlides[0].kind).toBe('chord');
      if (standaloneSlides[0].kind === 'chord') {
        expect(standaloneSlides[0].concertKey.display).toBe('Eb');
      }

      const setlistSlides = buildStageReel({
        setlistItems: [{ id: 'item-1', kind: 'chart', chartId: chordWithPreferred.id }],
        charts: [chordWithPreferred],
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
      });
      expect(setlistSlides).toHaveLength(1);
      if (setlistSlides[0].kind === 'chord') {
        expect(setlistSlides[0].concertKey.display).toBe('Eb');
      }
    });

    it('lets setlist item.targetKey override chordChart.preferredKey, and liveConcertKeyOverride override both', () => {
      const targetKey = { pitchClass: 5 as const, display: 'F', quality: 'maj' as const };
      const liveKey = { pitchClass: 10 as const, display: 'Bb', quality: 'maj' as const };

      const withTarget = buildStageReel({
        setlistItems: [{ id: 'item-1', kind: 'chart', chartId: chordWithPreferred.id, targetKey }],
        charts: [chordWithPreferred],
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
      });
      expect(withTarget[0].kind).toBe('chord');
      if (withTarget[0].kind === 'chord') {
        expect(withTarget[0].concertKey.display).toBe('F');
      }

      const withLive = buildStageReel({
        setlistItems: [{ id: 'item-1', kind: 'chart', chartId: chordWithPreferred.id, targetKey }],
        charts: [chordWithPreferred],
        songs: allSongs,
        pdfFiles: allPdfs,
        activeInstrument: 'C',
        liveConcertKeyOverride: { itemIndex: 0, key: liveKey },
      });
      expect(withLive[0].kind).toBe('chord');
      if (withLive[0].kind === 'chord') {
        expect(withLive[0].concertKey.display).toBe('Bb');
      }
    });
  });
});
