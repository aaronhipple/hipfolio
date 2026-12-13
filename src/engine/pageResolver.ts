import { concertToWrittenPitchClass, twelveKeyPageOffset } from './transposition';
import type {
  InstrumentTransposition,
  MusicalKey,
  PageAnchor,
  PitchClass,
  ResolvableChart,
  ResolvablePdfFile,
  TwelveKeyLayout,
} from './types';

/**
 * Resolves a printed book page to the actual 1-indexed PDF page
 * using piecewise page calibration anchors.
 *
 * Finds the anchor with the greatest anchor.bookPage <= bookPage,
 * and returns anchor.pdfPage + (bookPage - anchor.bookPage).
 * If no anchor exists at or before bookPage, falls back to bookPage.
 */
export function resolveBookPageToPdfPage(bookPage: number, anchors: PageAnchor[]): number {
  let matchedAnchor: PageAnchor | null = null;

  for (const anchor of anchors) {
    if (anchor.bookPage <= bookPage) {
      if (!matchedAnchor || anchor.bookPage > matchedAnchor.bookPage) {
        matchedAnchor = anchor;
      }
    }
  }

  if (!matchedAnchor) {
    return bookPage;
  }

  return matchedAnchor.pdfPage + (bookPage - matchedAnchor.bookPage);
}

export interface ResolveChartPdfPagesOptions {
  targetKey?: MusicalKey;
  activeInstrument?: InstrumentTransposition;
  twelveKeyLayout?: TwelveKeyLayout;
}

/**
 * Resolves the exact 1-indexed PDF page numbers for a chart.
 *
 * Algorithm:
 * 1. Resolves base starting page using:
 *    - chart.pdfPages (if specified)
 *    - chart.pdfStartPage (if specified)
 *    - chart.bookPage calibrated via pdfFile.pageAnchors
 * 2. Applies twelveKeyLayout transposition page jumping if active:
 *    - Computes target written PitchClass based on targetKey or chart.key + activeInstrument
 *    - Computes page offset via twelveKeyPageOffset
 * 3. Returns array of 1-indexed PDF pages.
 */
export function resolveChartPdfPages(
  chart: ResolvableChart,
  pdfFile: ResolvablePdfFile,
  options?: ResolveChartPdfPagesOptions,
): number[] {
  const layout = options?.twelveKeyLayout ?? pdfFile.twelveKeyLayout;

  if (layout) {
    let targetPc: PitchClass | undefined;

    if (options?.targetKey) {
      targetPc = options.activeInstrument
        ? concertToWrittenPitchClass(options.targetKey.pitchClass, options.activeInstrument)
        : options.targetKey.pitchClass;
    } else if (options?.activeInstrument) {
      const concertPc = chart.key ? chart.key.pitchClass : layout.baseKey;
      targetPc = concertToWrittenPitchClass(concertPc, options.activeInstrument);
    }

    const pagesPerKey = Math.max(1, layout.pagesPerKey || 1);

    if (targetPc !== undefined) {
      const keyOffset = twelveKeyPageOffset(layout, targetPc);

      let basePage: number;
      if (chart.pdfPages && chart.pdfPages.length > 0) {
        basePage = chart.pdfPages[0];
      } else if (chart.pdfStartPage !== undefined) {
        basePage = chart.pdfStartPage;
      } else if (chart.bookPage !== undefined) {
        basePage = resolveBookPageToPdfPage(chart.bookPage, pdfFile.pageAnchors ?? []);
      } else {
        basePage = 1;
      }

      return Array.from({ length: pagesPerKey }, (_, i) => basePage + keyOffset + i);
    }
  }

  // Standard non-transposed resolution
  if (chart.pdfPages && chart.pdfPages.length > 0) {
    return [...chart.pdfPages];
  }

  const pageCount = Math.max(1, chart.pageCount || 1);

  const pdfStartPage = chart.pdfStartPage;
  if (pdfStartPage !== undefined) {
    return Array.from({ length: pageCount }, (_, i) => pdfStartPage + i);
  }

  if (chart.bookPage !== undefined) {
    const start = resolveBookPageToPdfPage(chart.bookPage, pdfFile.pageAnchors ?? []);
    return Array.from({ length: pageCount }, (_, i) => start + i);
  }

  return Array.from({ length: pageCount }, (_, i) => 1 + i);
}

/**
 * Inserts or updates a PageAnchor in an existing anchor list.
 * Returns a new array sorted by bookPage ascending.
 */
export function upsertPageAnchor(
  anchors: PageAnchor[],
  bookPage: number,
  pdfPage: number,
  note?: string,
): PageAnchor[] {
  const result: PageAnchor[] = [];
  let updated = false;

  for (const anchor of anchors) {
    if (anchor.bookPage === bookPage) {
      result.push({
        bookPage,
        pdfPage,
        ...(note !== undefined ? { note } : anchor.note !== undefined ? { note: anchor.note } : {}),
      });
      updated = true;
    } else {
      result.push({ ...anchor });
    }
  }

  if (!updated) {
    result.push({
      bookPage,
      pdfPage,
      ...(note !== undefined ? { note } : {}),
    });
  }

  return result.sort((a, b) => a.bookPage - b.bookPage);
}
