import { describe, expect, it } from 'vitest';
import type { ReelSlide } from '../../engine/stageReel';
import type { Chart, MusicalKey, PitchClass, Setlist, Song } from '../../model/types';
import { buildVerticalRows, computeHystereticSlideIndex, getNextTunePreview } from './ribbonLayout';

function makeKey(
  display: string,
  pitchClass: PitchClass = 0,
  quality: 'maj' | 'min' = 'maj',
): MusicalKey {
  return { display, pitchClass, quality };
}

let slideCounter = 0;

function pdfSlide(overrides: Partial<Extract<ReelSlide, { kind: 'pdf-pages' }>> = {}): ReelSlide {
  slideCounter += 1;
  return {
    id: `pdf-${slideCounter}`,
    kind: 'pdf-pages',
    setlistItemIndex: 0,
    chartId: `chart-${slideCounter}`,
    pdfId: `pdf-file-${slideCounter}`,
    pdfPages: [1],
    pageOffset: 0,
    totalChartPages: 1,
    ...overrides,
  };
}

function chordSlide(overrides: Partial<Extract<ReelSlide, { kind: 'chord' }>> = {}): ReelSlide {
  slideCounter += 1;
  return {
    id: `chord-${slideCounter}`,
    kind: 'chord',
    setlistItemIndex: 0,
    chartId: `chart-${slideCounter}`,
    pageOffset: 0,
    title: 'Chord Tune',
    concertKey: makeKey('C'),
    instrument: 'C',
    ...overrides,
  };
}

function sectionSlide(title = 'Set 2'): ReelSlide {
  slideCounter += 1;
  return {
    id: `section-${slideCounter}`,
    kind: 'section',
    setlistItemIndex: 0,
    title,
    pageOffset: 0,
  };
}

function placeholderSlide(title = 'By Ear'): ReelSlide {
  slideCounter += 1;
  return {
    id: `placeholder-${slideCounter}`,
    kind: 'placeholder',
    setlistItemIndex: 0,
    title,
    pageOffset: 0,
  };
}

function missingPdfSlide(): ReelSlide {
  slideCounter += 1;
  return {
    id: `missing-${slideCounter}`,
    kind: 'missing-pdf',
    setlistItemIndex: 0,
    chartId: `chart-${slideCounter}`,
    title: 'Missing Tune',
    pageOffset: 0,
  };
}

describe('buildVerticalRows', () => {
  it('returns empty geometry for an empty slide list', () => {
    expect(buildVerticalRows([], false)).toEqual({ rows: [], rowIndexBySlide: [] });
    expect(buildVerticalRows([], true)).toEqual({ rows: [], rowIndexBySlide: [] });
  });

  it('portrait (1-up) places every slide in its own full-width row', () => {
    const slides = [
      pdfSlide(),
      chordSlide(),
      sectionSlide('Set 2'),
      placeholderSlide('By Ear'),
      pdfSlide({ pdfPages: [1], totalChartPages: 2 }),
      missingPdfSlide(),
    ];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, false);

    expect(rows).toEqual([
      { rowIndex: 0, slideIndices: [0], fullWidth: true },
      { rowIndex: 1, slideIndices: [1], fullWidth: true },
      { rowIndex: 2, slideIndices: [2], fullWidth: true },
      { rowIndex: 3, slideIndices: [3], fullWidth: true },
      { rowIndex: 4, slideIndices: [4], fullWidth: true },
      { rowIndex: 5, slideIndices: [5], fullWidth: true },
    ]);
    expect(rowIndexBySlide).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('a single slide stays full-width even when two-up is requested', () => {
    const slides = [pdfSlide()];

    expect(buildVerticalRows(slides, true)).toEqual({
      rows: [{ rowIndex: 0, slideIndices: [0], fullWidth: true }],
      rowIndexBySlide: [0],
    });
  });

  it('landscape (2-up) pairs consecutive 1-page charts into two half-width columns', () => {
    const slides = [pdfSlide(), pdfSlide(), pdfSlide(), pdfSlide()];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, true);

    expect(rows).toEqual([
      { rowIndex: 0, slideIndices: [0, 1], fullWidth: false },
      { rowIndex: 1, slideIndices: [2, 3], fullWidth: false },
    ]);
    expect(rowIndexBySlide).toEqual([0, 0, 1, 1]);
  });

  it('landscape leaves an odd trailing chart alone in a single non-full-width row', () => {
    const slides = [pdfSlide(), pdfSlide(), pdfSlide()];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, true);

    expect(rows).toEqual([
      { rowIndex: 0, slideIndices: [0, 1], fullWidth: false },
      { rowIndex: 1, slideIndices: [2], fullWidth: false },
    ]);
    expect(rowIndexBySlide).toEqual([0, 0, 1]);
  });

  it('landscape pairs chord slides like charts and pairs a chord with a following chart', () => {
    const slides = [chordSlide(), chordSlide(), chordSlide(), pdfSlide()];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, true);

    expect(rows).toEqual([
      { rowIndex: 0, slideIndices: [0, 1], fullWidth: false },
      { rowIndex: 1, slideIndices: [2, 3], fullWidth: false },
    ]);
    expect(rowIndexBySlide).toEqual([0, 0, 1, 1]);
  });

  it('landscape starts multi-page PDF charts on the left column of a fresh spread', () => {
    const multiPage1 = pdfSlide({
      setlistItemIndex: 3,
      chartId: 'chart-multi',
      pdfId: 'pdf-multi',
      pdfPages: [1],
      pageOffset: 0,
      totalChartPages: 2,
    });
    const multiPage2 = pdfSlide({
      setlistItemIndex: 3,
      chartId: 'chart-multi',
      pdfId: 'pdf-multi',
      pdfPages: [2],
      pageOffset: 1,
      totalChartPages: 2,
    });
    // Preceding single chart cannot share a row with the start of the multi-page chart.
    const slides = [pdfSlide(), multiPage1, multiPage2, pdfSlide()];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, true);

    expect(rows).toEqual([
      { rowIndex: 0, slideIndices: [0], fullWidth: false },
      { rowIndex: 1, slideIndices: [1, 2], fullWidth: false },
      { rowIndex: 2, slideIndices: [3], fullWidth: false },
    ]);
    expect(rowIndexBySlide).toEqual([0, 1, 1, 2]);
  });

  it('landscape keeps section and placeholder slides in full-width singleton rows', () => {
    const slides = [
      pdfSlide(),
      sectionSlide('Set 2'),
      pdfSlide(),
      placeholderSlide('By Ear'),
      pdfSlide(),
      pdfSlide(),
    ];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, true);

    expect(rows).toEqual([
      { rowIndex: 0, slideIndices: [0], fullWidth: false },
      { rowIndex: 1, slideIndices: [1], fullWidth: true },
      { rowIndex: 2, slideIndices: [2], fullWidth: false },
      { rowIndex: 3, slideIndices: [3], fullWidth: true },
      { rowIndex: 4, slideIndices: [4, 5], fullWidth: false },
    ]);
    expect(rowIndexBySlide).toEqual([0, 1, 2, 3, 4, 4]);
  });

  it('landscape keeps consecutive section/placeholder rows independent and full-width', () => {
    const slides = [sectionSlide('Set 2'), placeholderSlide('By Ear'), sectionSlide('Set 3')];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, true);

    expect(rows).toEqual([
      { rowIndex: 0, slideIndices: [0], fullWidth: true },
      { rowIndex: 1, slideIndices: [1], fullWidth: true },
      { rowIndex: 2, slideIndices: [2], fullWidth: true },
    ]);
    expect(rowIndexBySlide).toEqual([0, 1, 2]);
  });

  it('landscape does not treat a missing-pdf slide as section/placeholder', () => {
    const slides = [missingPdfSlide(), missingPdfSlide()];

    const { rows, rowIndexBySlide } = buildVerticalRows(slides, true);

    expect(rows).toEqual([{ rowIndex: 0, slideIndices: [0, 1], fullWidth: false }]);
    expect(rowIndexBySlide).toEqual([0, 0]);
  });

  it('characterizes the fresh-spread exception: same item/chart page 0 pairs with a following slide', () => {
    // Two consecutive pdf-pages slides from the same setlist item and chart, both pageOffset 0:
    // the fresh-spread guard excludes them, so they pair into one 2-up row.
    const first = pdfSlide({
      setlistItemIndex: 2,
      chartId: 'chart-same',
      pdfId: 'pdf-same',
      pdfPages: [1],
      pageOffset: 0,
      totalChartPages: 2,
    });
    const second = pdfSlide({
      setlistItemIndex: 2,
      chartId: 'chart-same',
      pdfId: 'pdf-same',
      pdfPages: [2],
      pageOffset: 0,
      totalChartPages: 2,
    });

    const { rows, rowIndexBySlide } = buildVerticalRows([first, second], true);

    expect(rows).toEqual([{ rowIndex: 0, slideIndices: [0, 1], fullWidth: false }]);
    expect(rowIndexBySlide).toEqual([0, 0]);
  });

  it('characterizes the fresh-spread rule: only a following slide that is page 0 of a multi-page chart triggers it', () => {
    // Continuation page (pageOffset > 0) does not trigger the fresh-spread rule, so it pairs normally.
    const single = pdfSlide();
    const continuation = pdfSlide({
      pdfPages: [2],
      pageOffset: 1,
      totalChartPages: 2,
      setlistItemIndex: 9,
      chartId: 'chart-cont',
    });

    const { rows } = buildVerticalRows([single, continuation], true);

    expect(rows).toEqual([{ rowIndex: 0, slideIndices: [0, 1], fullWidth: false }]);
  });
});

describe('computeHystereticSlideIndex', () => {
  it('returns 0 when maxIdx is 0 or negative', () => {
    expect(computeHystereticSlideIndex(0, 0, 0)).toBe(0);
    expect(computeHystereticSlideIndex(5.2, 3, 0)).toBe(0);
    expect(computeHystereticSlideIndex(2, 1, -4)).toBe(0);
  });

  it('keeps the current index within 0.5 + deadband of it', () => {
    expect(computeHystereticSlideIndex(4.0, 4, 10)).toBe(4);
    expect(computeHystereticSlideIndex(4.5, 4, 10)).toBe(4);
    expect(computeHystereticSlideIndex(4.49, 4, 10)).toBe(4);
    expect(computeHystereticSlideIndex(3.5, 4, 10)).toBe(4);
    // Previously crossed threshold stays put until it leaves the band around the new index.
    expect(computeHystereticSlideIndex(4.49, 5, 10)).toBe(5);
    expect(computeHystereticSlideIndex(4.52, 5, 10)).toBe(5);
  });

  it('snaps to the rounded index once outside the hysteresis band', () => {
    expect(computeHystereticSlideIndex(4.6, 4, 10)).toBe(5);
    expect(computeHystereticSlideIndex(3.4, 4, 10)).toBe(3);
    expect(computeHystereticSlideIndex(0.6, 0, 1)).toBe(1);
    expect(computeHystereticSlideIndex(4.6, 4, 5)).toBe(5);
  });

  it('characterizes the existing 4.48 -> 4.59 -> 4.52 -> 4.49 sequence', () => {
    let idx = 4;
    idx = computeHystereticSlideIndex(4.48, idx, 10);
    expect(idx).toBe(4);
    idx = computeHystereticSlideIndex(4.59, idx, 10);
    expect(idx).toBe(5);
    idx = computeHystereticSlideIndex(4.52, idx, 10);
    expect(idx).toBe(5);
    idx = computeHystereticSlideIndex(4.49, idx, 10);
    expect(idx).toBe(5);
  });

  it('clamps a raw ratio outside [0, maxIdx] before applying hysteresis and rounding', () => {
    expect(computeHystereticSlideIndex(-3, 0, 10)).toBe(0);
    expect(computeHystereticSlideIndex(-3, 5, 10)).toBe(0);
    expect(computeHystereticSlideIndex(99, 5, 10)).toBe(10);
    expect(computeHystereticSlideIndex(99, 10, 10)).toBe(10);
  });

  it('ignores hysteresis when currentIdx is out of range', () => {
    expect(computeHystereticSlideIndex(4.4, -1, 10)).toBe(4);
    expect(computeHystereticSlideIndex(4.4, 11, 10)).toBe(4);
    expect(computeHystereticSlideIndex(4.6, 11, 10)).toBe(5);
  });

  it('honors a custom deadband', () => {
    // 4.6 is 0.6 from 4: outside default 0.5 + 0.08, inside 0.5 + 0.3.
    expect(computeHystereticSlideIndex(4.6, 4, 10, 0.08)).toBe(5);
    expect(computeHystereticSlideIndex(4.6, 4, 10, 0.3)).toBe(4);
    expect(computeHystereticSlideIndex(4.6, 4, 10, 0)).toBe(5);
  });

  it('always returns an integer within [0, maxIdx]', () => {
    for (const rawRatio of [-2, 0, 0.49, 2.5, 7.51, 10, 14]) {
      for (const currentIdx of [-1, 0, 3, 10, 12]) {
        const result = computeHystereticSlideIndex(rawRatio, currentIdx, 10);
        expect(Number.isInteger(result)).toBe(true);
        expect(result).toBeGreaterThanOrEqual(0);
        expect(result).toBeLessThanOrEqual(10);
      }
    }
  });
});

describe('getNextTunePreview', () => {
  function makeSong(id: string, title: string): Song {
    return {
      id,
      title,
      normalizedTitle: title.toLowerCase(),
      aliases: [],
      tags: [],
      updatedAt: 1,
    };
  }

  function makeChart(id: string, songId: string, overrides: Partial<Chart> = {}): Chart {
    return {
      id,
      songId,
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1,
      ...overrides,
    };
  }

  function makeSetlist(items: Setlist['items']): Setlist {
    return { id: 'setlist-1', name: 'Gig', items, updatedAt: 1 };
  }

  it('returns null without a setlist or when there is nothing after fromIndex', () => {
    expect(getNextTunePreview(undefined, 0, new Map(), new Map())).toBeNull();
    expect(
      getNextTunePreview(
        makeSetlist([{ id: 'i0', kind: 'chart', chartId: 'c0' }]),
        0,
        new Map(),
        new Map(),
      ),
    ).toBeNull();
  });

  it('previews the immediately following chart using song title and key precedence', () => {
    const songsById = new Map([['song-1', makeSong('song-1', 'Autumn Leaves')]]);
    const chartKey = makeKey('Eb');
    const preferredKey = makeKey('G');
    const targetKey = makeKey('F');
    const chartsById = new Map([
      [
        'c1',
        makeChart('c1', 'song-1', {
          key: chartKey,
          chordChart: { sourceFormat: 'ireal', rawProgression: '', preferredKey },
        }),
      ],
      ['c2', makeChart('c2', 'song-1', { key: chartKey })],
    ]);
    const chartsMixedById = new Map([
      ['c2', makeChart('c2', 'song-1', { key: chartKey })],
      [
        'c1',
        makeChart('c1', 'song-1', {
          key: chartKey,
          chordChart: { sourceFormat: 'ireal', rawProgression: '', preferredKey },
        }),
      ],
    ]);

    const setlist = makeSetlist([
      { id: 'i0', kind: 'section', title: 'Set 1' },
      { id: 'i1', kind: 'chart', chartId: 'c1' },
      { id: 'i2', kind: 'chart', chartId: 'c2' },
      { id: 'i3', kind: 'chart', chartId: 'c3', targetKey },
    ]);

    // targetKey is not on this item, so chordChart.preferredKey beats chart.key.
    expect(getNextTunePreview(setlist, 0, chartsMixedById, songsById)).toEqual({
      title: 'Autumn Leaves',
      key: 'G',
    });
    // No chordChart on c2: chart.key is used.
    expect(getNextTunePreview(setlist, 1, chartsMixedById, songsById)).toEqual({
      title: 'Autumn Leaves',
      key: 'Eb',
    });
    // targetKey wins over unknown chart data; missing chart/song falls back to 'Chart'.
    expect(getNextTunePreview(setlist, 2, chartsMixedById, songsById)).toEqual({
      title: 'Chart',
      key: 'F',
    });
    expect(
      getNextTunePreview(
        makeSetlist([{ id: 'i0', kind: 'chart', chartId: 'missing' }]),
        -1,
        chartsById,
        songsById,
      ),
    ).toEqual({ title: 'Chart', key: undefined });
  });

  it('previews the next placeholder with its key, and a section with only its title', () => {
    const setlist = makeSetlist([
      { id: 'i0', kind: 'chart', chartId: 'c0' },
      {
        id: 'i1',
        kind: 'placeholder',
        title: 'By Ear Blues',
        key: makeKey('Bb', 10),
      },
      { id: 'i2', kind: 'section', title: 'Set 2' },
      { id: 'i3', kind: 'chart', chartId: 'c1' },
    ]);

    expect(getNextTunePreview(setlist, 0, new Map(), new Map())).toEqual({
      title: 'By Ear Blues',
      key: 'Bb',
    });
    expect(getNextTunePreview(setlist, 1, new Map(), new Map())).toEqual({
      title: 'Set 2',
    });
  });
});
