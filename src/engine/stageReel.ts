import type {
  Chart,
  InstrumentTransposition,
  MusicalKey,
  PdfFile,
  SetlistChartItem,
  SetlistItem,
  Song,
} from '../model/types';
import { isBookPageMissingInPdf } from './bookPageResolver';
import { resolveChartPdfPages } from './pageResolver';

export type ReelSlidePdfPages = {
  kind: 'pdf-pages';
  id: string;
  setlistItemIndex: number;
  chartId: string;
  pdfId: string;
  pdfPages: number[];
  pageOffset: number;
  totalChartPages: number;
  /** Resolved chart/song display title for direct HUD reads without a secondary pipeline. */
  title?: string;
  /** Precomputed "PLAY IN X (chart in Y)" mismatch pill text, or null when matching/unset. */
  calledKeyMismatchLabel?: string | null;
};

export type ReelSlideChord = {
  kind: 'chord';
  id: string;
  setlistItemIndex: number;
  chartId: string;
  pageOffset: 0;
  /** Self-contained resolved display metadata so ribbon tiles never flicker on scroll. */
  title: string;
  composer?: string;
  concertKey: MusicalKey;
  instrument: InstrumentTransposition;
  note?: string;
  tempo?: string;
};

export type ReelSlideMusicXml = {
  kind: 'musicxml';
  id: string;
  setlistItemIndex: number;
  chartId: string;
  pageOffset: 0;
  title: string;
  composer?: string;
  concertKey: MusicalKey;
  instrument: InstrumentTransposition;
  note?: string;
  tempo?: string;
};

export type ReelSlideSection = {
  kind: 'section';
  id: string;
  setlistItemIndex: number;
  title: string;
  pageOffset: 0;
};

export type ReelSlidePlaceholder = {
  kind: 'placeholder';
  id: string;
  setlistItemIndex: number;
  title: string;
  overrideKey?: string;
  tempoBpm?: number;
  tempoLabel?: string;
  notes?: string;
  pageOffset: 0;
};

export type ReelSlideMissingPdf = {
  kind: 'missing-pdf';
  id: string;
  setlistItemIndex: number;
  chartId: string;
  title: string;
  filename?: string;
  pageOffset: 0;
};

export type ReelSlide =
  | ReelSlidePdfPages
  | ReelSlideChord
  | ReelSlideMusicXml
  | ReelSlideSection
  | ReelSlidePlaceholder
  | ReelSlideMissingPdf;

export interface BuildStageReelParams {
  /** Setlist items to flatten into slides. If omitted, `standaloneChartId` is used. */
  setlistItems?: readonly SetlistItem[];
  /** Single standalone chart (or active Audible chart) when not rendering a setlist. */
  standaloneChartId?: string | null;
  charts: readonly Chart[];
  songs: readonly Song[];
  pdfFiles: readonly PdfFile[];
  activeInstrument: InstrumentTransposition;
  /** Ephemeral stage edition/variant override for a specific setlist item. */
  sessionVariant?: { itemIndex: number; chartId: string } | null;
  /** Ephemeral stage book PDF scan override for a specific setlist item. */
  selectedBookPdfOverride?: { itemIndex: number; pdfId: string } | null;
  /** Ephemeral stage instrument override for a specific setlist item. */
  sessionInstrumentOverride?: {
    itemIndex: number;
    instrument: InstrumentTransposition;
  } | null;
  /** Live Fix Page preview delta for a specific setlist item. */
  fixPageOverride?: { itemIndex: number; delta: number } | null;
  /** Ephemeral stage concert key override for a specific chord chart item (prevents key flicker on scroll). */
  liveConcertKeyOverride?: { itemIndex: number; key: MusicalKey } | null;
}

function parseTempoBpm(tempo?: string): number | undefined {
  if (!tempo) return undefined;
  const match = /^\s*(\d+)\s*(?:bpm)?\s*$/i.exec(tempo);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveEffectiveChartId(
  item: SetlistChartItem,
  itemIndex: number,
  chartsById: Map<string, Chart>,
  chartsBySongId: Map<string, Chart[]>,
  pdfFilesById: Map<string, PdfFile>,
  sessionVariant?: { itemIndex: number; chartId: string } | null,
): string {
  if (sessionVariant && sessionVariant.itemIndex === itemIndex) {
    return sessionVariant.chartId;
  }

  const baseChart = chartsById.get(item.chartId);
  if (
    baseChart &&
    !baseChart.bookId &&
    !baseChart.chordChart &&
    !baseChart.musicXmlChart &&
    item.instrumentOverride
  ) {
    const basePdf = baseChart.pdfId ? pdfFilesById.get(baseChart.pdfId) : undefined;
    const baseHorn = baseChart.writtenFor ?? basePdf?.writtenFor;
    if (baseHorn !== item.instrumentOverride) {
      const siblings = chartsBySongId.get(baseChart.songId) ?? [];
      const siblingMatch = siblings.find((c) => {
        if (c.bookId || c.chordChart || c.musicXmlChart) return false;
        const sibPdf = c.pdfId ? pdfFilesById.get(c.pdfId) : undefined;
        return (c.writtenFor ?? sibPdf?.writtenFor) === item.instrumentOverride;
      });
      if (siblingMatch) return siblingMatch.id;
    }
  }

  return item.chartId;
}

function resolvePdfForChartItem(
  chart: Chart,
  pdfFilesById: Map<string, PdfFile>,
  pdfFilesByBookId: Map<string, PdfFile[]>,
  activeInstrument: InstrumentTransposition,
  bookPdfIdOverride?: string | null,
  instrumentOverride?: InstrumentTransposition,
): PdfFile | undefined {
  if (chart.bookId) {
    const matching = pdfFilesByBookId.get(chart.bookId);
    if (matching && matching.length > 0) {
      if (bookPdfIdOverride) {
        const explicit = matching.find((p) => p.id === bookPdfIdOverride);
        if (explicit) return explicit;
      }
      if (instrumentOverride) {
        const overrideMatch = matching.find((p) => p.writtenFor === instrumentOverride);
        if (overrideMatch) return overrideMatch;
      }
      const instMatch = matching.find((p) => p.writtenFor === activeInstrument);
      if (instMatch) return instMatch;
      const cMatch = matching.find((p) => p.writtenFor === 'C');
      if (cMatch) return cMatch;
      return matching[0];
    }
  }

  if (chart.pdfId) {
    return pdfFilesById.get(chart.pdfId);
  }

  return undefined;
}

/**
 * Flatten either a setlist's items or a single standalone chart into an ordered
 * array of single-page ribbon `ReelSlide`s for the Continuous Page Ribbon.
 */
export function buildStageReel(params: BuildStageReelParams): ReelSlide[] {
  const {
    setlistItems,
    standaloneChartId,
    charts,
    songs,
    pdfFiles,
    activeInstrument,
    sessionVariant,
    selectedBookPdfOverride,
    sessionInstrumentOverride,
    fixPageOverride,
    liveConcertKeyOverride,
  } = params;

  const items: readonly SetlistItem[] = setlistItems
    ? setlistItems
    : standaloneChartId
      ? [{ id: `standalone-${standaloneChartId}`, kind: 'chart', chartId: standaloneChartId }]
      : [];

  if (items.length === 0) {
    return [];
  }

  const chartsById = new Map<string, Chart>();
  const chartsBySongId = new Map<string, Chart[]>();
  for (const chart of charts) {
    chartsById.set(chart.id, chart);
    const list = chartsBySongId.get(chart.songId);
    if (list) {
      list.push(chart);
    } else {
      chartsBySongId.set(chart.songId, [chart]);
    }
  }

  const songsById = new Map<string, Song>();
  for (const song of songs) {
    songsById.set(song.id, song);
  }

  const pdfFilesById = new Map<string, PdfFile>();
  const pdfFilesByBookId = new Map<string, PdfFile[]>();
  for (const pdf of pdfFiles) {
    pdfFilesById.set(pdf.id, pdf);
    if (pdf.bookId) {
      const list = pdfFilesByBookId.get(pdf.bookId);
      if (list) {
        list.push(pdf);
      } else {
        pdfFilesByBookId.set(pdf.bookId, [pdf]);
      }
    }
  }

  const slides: ReelSlide[] = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];

    if (item.kind === 'section') {
      slides.push({
        kind: 'section',
        id: `slide-${idx}-section-${item.id}`,
        setlistItemIndex: idx,
        title: item.title,
        pageOffset: 0,
      });
      continue;
    }

    if (item.kind === 'placeholder') {
      const tempoBpm = parseTempoBpm(item.tempo);
      const slide: ReelSlidePlaceholder = {
        kind: 'placeholder',
        id: `slide-${idx}-placeholder-${item.id}`,
        setlistItemIndex: idx,
        title: item.title,
        pageOffset: 0,
      };
      if (item.key?.display) slide.overrideKey = item.key.display;
      if (tempoBpm !== undefined) slide.tempoBpm = tempoBpm;
      if (item.tempo) slide.tempoLabel = item.tempo;
      if (item.note) slide.notes = item.note;
      slides.push(slide);
      continue;
    }

    // item.kind === 'chart'
    const effectiveChartId = resolveEffectiveChartId(
      item,
      idx,
      chartsById,
      chartsBySongId,
      pdfFilesById,
      sessionVariant,
    );
    const chart = chartsById.get(effectiveChartId);

    if (!chart) {
      slides.push({
        kind: 'missing-pdf',
        id: `slide-${idx}-missing-${effectiveChartId}`,
        setlistItemIndex: idx,
        chartId: effectiveChartId,
        title: 'Missing Chart',
        pageOffset: 0,
      });
      continue;
    }

    const song = songsById.get(chart.songId);
    const desiredInstrument: InstrumentTransposition =
      sessionInstrumentOverride && sessionInstrumentOverride.itemIndex === idx
        ? sessionInstrumentOverride.instrument
        : (item.instrumentOverride ?? activeInstrument);

    if (chart.chordChart) {
      const concertKey: MusicalKey =
        liveConcertKeyOverride && liveConcertKeyOverride.itemIndex === idx
          ? liveConcertKeyOverride.key
          : (item.targetKey ??
            chart.chordChart.preferredKey ??
            chart.key ?? { pitchClass: 0, display: 'C', quality: 'maj' });
      const chordSlide: ReelSlideChord = {
        kind: 'chord',
        id: `slide-${idx}-chord-${chart.id}`,
        setlistItemIndex: idx,
        chartId: chart.id,
        pageOffset: 0,
        title: song?.title ?? chart.label ?? 'Chord Chart',
        concertKey,
        instrument: desiredInstrument,
      };
      if (song?.composer) chordSlide.composer = song.composer;
      if (item.note) chordSlide.note = item.note;
      if (item.tempo) chordSlide.tempo = item.tempo;
      slides.push(chordSlide);
      continue;
    }

    if (chart.musicXmlChart) {
      const concertKey: MusicalKey =
        liveConcertKeyOverride && liveConcertKeyOverride.itemIndex === idx
          ? liveConcertKeyOverride.key
          : (item.targetKey ??
            chart.musicXmlChart.preferredKey ??
            chart.key ?? { pitchClass: 0, display: 'C', quality: 'maj' });
      const musicXmlSlide: ReelSlideMusicXml = {
        kind: 'musicxml',
        id: `slide-${idx}-musicxml-${chart.id}`,
        setlistItemIndex: idx,
        chartId: chart.id,
        pageOffset: 0,
        title: song?.title ?? chart.label ?? 'Lead Sheet',
        concertKey,
        instrument: desiredInstrument,
      };
      if (song?.composer) musicXmlSlide.composer = song.composer;
      if (item.note) musicXmlSlide.note = item.note;
      if (item.tempo) musicXmlSlide.tempo = item.tempo;
      slides.push(musicXmlSlide);
      continue;
    }

    const title = song?.title ?? chart.label ?? 'Chart';
    const bookPdfOverrideId =
      selectedBookPdfOverride && selectedBookPdfOverride.itemIndex === idx
        ? selectedBookPdfOverride.pdfId
        : null;

    const pdfFile = resolvePdfForChartItem(
      chart,
      pdfFilesById,
      pdfFilesByBookId,
      activeInstrument,
      bookPdfOverrideId,
      desiredInstrument,
    );

    if (!pdfFile) {
      slides.push({
        kind: 'missing-pdf',
        id: `slide-${idx}-missing-${chart.id}`,
        setlistItemIndex: idx,
        chartId: chart.id,
        title,
        pageOffset: 0,
      });
      continue;
    }

    if (chart.bookId && isBookPageMissingInPdf(chart.bookPage, pdfFile)) {
      slides.push({
        kind: 'missing-pdf',
        id: `slide-${idx}-missing-bookpage-${chart.id}-${pdfFile.id}`,
        setlistItemIndex: idx,
        chartId: chart.id,
        title,
        filename: pdfFile.filename,
        pageOffset: 0,
      });
      continue;
    }

    const activeKey = item.targetKey ?? chart.key;
    const writtenFor = pdfFile.writtenFor ?? chart.writtenFor ?? activeInstrument;
    let pages = resolveChartPdfPages(chart, pdfFile, {
      targetKey: activeKey,
      activeInstrument: writtenFor,
    });

    if (
      fixPageOverride &&
      fixPageOverride.itemIndex === idx &&
      fixPageOverride.delta !== 0 &&
      pages.length > 0
    ) {
      const resolvedStart = pages[0];
      const maxPage = Math.max(1, pdfFile.pageCount || resolvedStart);
      const previewStart = Math.max(1, Math.min(maxPage, resolvedStart + fixPageOverride.delta));
      const effectiveDelta = previewStart - resolvedStart;
      pages = pages.map((p) => Math.max(1, Math.min(maxPage, p + effectiveDelta)));
    }

    if (pages.length === 0) {
      slides.push({
        kind: 'missing-pdf',
        id: `slide-${idx}-empty-${chart.id}-${pdfFile.id}`,
        setlistItemIndex: idx,
        chartId: chart.id,
        title,
        filename: pdfFile.filename,
        pageOffset: 0,
      });
      continue;
    }

    const calledKeyMismatchLabel: string | null = (() => {
      const target = item.targetKey;
      const printed = chart.key;
      if (!target) return null;
      if (!printed) {
        return `PLAY IN ${target.display}`;
      }
      if (target.pitchClass !== printed.pitchClass || target.quality !== printed.quality) {
        return `PLAY IN ${target.display} (chart in ${printed.display})`;
      }
      return null;
    })();

    for (let pageOffset = 0; pageOffset < pages.length; pageOffset++) {
      slides.push({
        kind: 'pdf-pages',
        id: `slide-${idx}-pdf-${chart.id}-${pdfFile.id}-${pageOffset}-1p`,
        setlistItemIndex: idx,
        chartId: chart.id,
        pdfId: pdfFile.id,
        pdfPages: [pages[pageOffset]],
        pageOffset,
        totalChartPages: pages.length,
        title,
        calledKeyMismatchLabel,
      });
    }
  }

  return slides;
}

/**
 * Locate the slide index corresponding to `(setlistItemIndex, pageOffset)`.
 */
export function findSlideIndexForPosition(
  slides: readonly ReelSlide[],
  setlistItemIndex: number,
  pageOffset: number,
): number {
  if (slides.length === 0) {
    return 0;
  }

  let firstMatch = -1;
  let lastMatch = -1;

  for (let i = 0; i < slides.length; i++) {
    const slide = slides[i];
    if (slide.setlistItemIndex !== setlistItemIndex) {
      continue;
    }
    if (firstMatch === -1) {
      firstMatch = i;
    }
    lastMatch = i;

    if (slide.kind === 'pdf-pages') {
      if (pageOffset >= slide.pageOffset && pageOffset < slide.pageOffset + slide.pdfPages.length) {
        return i;
      }
    } else if (pageOffset <= 0) {
      return i;
    }
  }

  if (firstMatch === -1) {
    return 0;
  }

  return pageOffset < 0 ? firstMatch : lastMatch;
}

/**
 * Enforce the strict GPU canvas window on iPadOS WebKit:
 * - Portrait (`isLandscape = false`): `[active - 1, active, active + 1]` (3 canvases max)
 * - Landscape (`isLandscape = true`): `[active - 1, active, active + 1, active + 2]` (4 canvases max:
 *   1 behind, left visible, right visible, 1 ahead)
 */
export function isSlideInRenderWindow(
  slideIndex: number,
  activeSlideIndex: number,
  isLandscape = false,
): boolean {
  const beforeRadius = 1;
  const afterRadius = isLandscape ? 2 : 1;
  return (
    slideIndex >= activeSlideIndex - beforeRadius && slideIndex <= activeSlideIndex + afterRadius
  );
}
