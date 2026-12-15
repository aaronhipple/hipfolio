import type { Chart, InstrumentTransposition, PdfFile } from '../model/types';
import { isBookPageMissingInPdf } from './bookPageResolver';

const titleCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export interface ChartPriorityOptions {
  preferredBookIds: string[];
  preferredRankMap?: Map<string, number>;
  activeInstrument?: InstrumentTransposition;
  bookTitlesById?: Map<string, string>;
  pdfFilesById?: Map<string, PdfFile>;
  bookPdfsByBookId?: Map<string, PdfFile[]>;
}

/**
 * Builds an O(1) rank map from `preferredBookIds` for reuse across multiple `sortChartsByPreference` calls.
 */
export function buildPreferredRankMap(preferredBookIds: string[]): Map<string, number> {
  const preferredRankMap = new Map<string, number>();
  for (let i = 0; i < preferredBookIds.length; i++) {
    const id = preferredBookIds[i];
    if (!preferredRankMap.has(id)) {
      preferredRankMap.set(id, i);
    }
  }
  return preferredRankMap;
}

/**
 * Groups physical PdfFiles by their linked `bookId` for O(1) lookup during chart sorting.
 */
export function buildBookPdfsByBookId(pdfFiles: PdfFile[]): Map<string, PdfFile[]> {
  const map = new Map<string, PdfFile[]>();
  for (const pdf of pdfFiles) {
    if (!pdf.bookId) continue;
    const list = map.get(pdf.bookId);
    if (list) {
      list.push(pdf);
    } else {
      map.set(pdf.bookId, [pdf]);
    }
  }
  return map;
}

function resolveBookPdfForPriority(
  bookPdfs: PdfFile[] | undefined,
  activeInstrument: InstrumentTransposition | undefined,
): PdfFile | undefined {
  if (!bookPdfs || bookPdfs.length === 0) return undefined;
  if (activeInstrument) {
    const exact = bookPdfs.find((p) => p.writtenFor === activeInstrument);
    if (exact) return exact;
  }
  return bookPdfs.find((p) => p.writtenFor === 'C') ?? bookPdfs[0];
}

interface ChartSortKey {
  chart: Chart;
  playabilityRank: number; // 0 = playable, 1 = unlinked/missing
  preferredBookRank: number; // 0..N-1 for preferred books, Infinity otherwise
  instrumentRank: number; // 0 = exact match (or no activeInstrument), 1 = mismatch
  titleKey: string;
  pageKey: number;
}

function buildSortKey(
  chart: Chart,
  options: ChartPriorityOptions,
  preferredRankMap: Map<string, number>,
  hasPdfLookup: boolean,
): ChartSortKey {
  let resolvedPdf: PdfFile | undefined;
  let isPlayable = true;

  if (chart.chordChart) {
    // Live chord charts (e.g. iReal Pro) are self-contained and always playable
    isPlayable = true;
  } else if (chart.bookId) {
    const bookPdfs = options.bookPdfsByBookId?.get(chart.bookId);
    resolvedPdf =
      resolveBookPdfForPriority(bookPdfs, options.activeInstrument) ??
      (chart.pdfId ? options.pdfFilesById?.get(chart.pdfId) : undefined);

    if (hasPdfLookup) {
      isPlayable = Boolean(resolvedPdf) && !isBookPageMissingInPdf(chart.bookPage, resolvedPdf);
    }
  } else {
    resolvedPdf = chart.pdfId ? options.pdfFilesById?.get(chart.pdfId) : undefined;
    if (hasPdfLookup) {
      isPlayable = Boolean(resolvedPdf);
    }
  }

  const preferredBookRank =
    chart.bookId !== undefined && preferredRankMap.has(chart.bookId)
      ? (preferredRankMap.get(chart.bookId) as number)
      : Number.POSITIVE_INFINITY;

  let instrumentRank = 0;
  if (options.activeInstrument) {
    if (chart.chordChart) {
      // Live chord charts transpose on the fly to any instrument (C/Bb/Eb/Bass)
      instrumentRank = 0;
    } else {
      const effectiveWrittenFor = chart.bookId
        ? (resolvedPdf?.writtenFor ?? chart.writtenFor)
        : (chart.writtenFor ?? resolvedPdf?.writtenFor);
      instrumentRank = effectiveWrittenFor === options.activeInstrument ? 0 : 1;
    }
  }

  const titleKey =
    (chart.bookId ? options.bookTitlesById?.get(chart.bookId) : undefined) ?? chart.label ?? '';
  const pageKey = chart.bookPage ?? chart.pdfStartPage ?? 0;

  return {
    chart,
    playabilityRank: isPlayable ? 0 : 1,
    preferredBookRank,
    instrumentRank,
    titleKey,
    pageKey,
  };
}

/**
 * Pure, non-mutating sort of charts according to musician preference:
 * 1. Playability (linked PDF exists and book page is not marked missing)
 * 2. Preferred book rank (index in `preferredBookIds`)
 * 3. Active instrument match (`writtenFor === activeInstrument`)
 * 4. Deterministic tiebreaker (book title / label, page number, chart id)
 */
export function sortChartsByPreference(charts: Chart[], options: ChartPriorityOptions): Chart[] {
  if (charts.length <= 1) {
    return [...charts];
  }

  const preferredRankMap =
    options.preferredRankMap ?? buildPreferredRankMap(options.preferredBookIds);

  const hasPdfLookup = options.pdfFilesById !== undefined || options.bookPdfsByBookId !== undefined;

  const keys = charts.map((chart) => buildSortKey(chart, options, preferredRankMap, hasPdfLookup));

  keys.sort((a, b) => {
    if (a.playabilityRank !== b.playabilityRank) {
      return a.playabilityRank - b.playabilityRank;
    }
    if (a.preferredBookRank !== b.preferredBookRank) {
      return a.preferredBookRank - b.preferredBookRank;
    }
    if (a.instrumentRank !== b.instrumentRank) {
      return a.instrumentRank - b.instrumentRank;
    }
    const titleDiff = titleCollator.compare(a.titleKey, b.titleKey);
    if (titleDiff !== 0) {
      return titleDiff;
    }
    if (a.pageKey !== b.pageKey) {
      return a.pageKey - b.pageKey;
    }
    return a.chart.id < b.chart.id ? -1 : a.chart.id > b.chart.id ? 1 : 0;
  });

  return keys.map((k) => k.chart);
}

/**
 * Picks the highest-priority chart for a tune according to `sortChartsByPreference`.
 */
export function pickPreferredChart(
  charts: Chart[],
  options: ChartPriorityOptions,
): Chart | undefined {
  if (charts.length === 0) return undefined;
  return sortChartsByPreference(charts, options)[0];
}
