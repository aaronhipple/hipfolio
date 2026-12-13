import { describe, expect, it } from 'vitest';
import { resolveBookPageToPdfPage, resolveChartPdfPages, upsertPageAnchor } from './pageResolver';
import type { PageAnchor, ResolvableChart, ResolvablePdfFile, TwelveKeyLayout } from './types';

describe('pageResolver', () => {
  const sherAnchors: PageAnchor[] = [
    { bookPage: 1, pdfPage: 13 },
    { bookPage: 85, pdfPage: 96 },
    { bookPage: 210, pdfPage: 219 },
  ];

  it('resolves book pages using piecewise PageAnchor calibration', () => {
    // bookPage 1 -> 13 + (1 - 1) = 13
    expect(resolveBookPageToPdfPage(1, sherAnchors)).toBe(13);

    // bookPage 84 -> matches anchor 1 (13 + 83) = 96
    expect(resolveBookPageToPdfPage(84, sherAnchors)).toBe(96);

    // bookPage 85 -> matches anchor 85 (96 + 0) = 96
    expect(resolveBookPageToPdfPage(85, sherAnchors)).toBe(96);

    // bookPage 120 -> matches anchor 85 (96 + (120 - 85)) = 96 + 35 = 131
    expect(resolveBookPageToPdfPage(120, sherAnchors)).toBe(131);

    // bookPage 210 -> matches anchor 210 (219 + 0) = 219
    expect(resolveBookPageToPdfPage(210, sherAnchors)).toBe(219);

    // bookPage 250 -> matches anchor 210 (219 + (250 - 210)) = 219 + 40 = 259
    expect(resolveBookPageToPdfPage(250, sherAnchors)).toBe(259);

    // No anchors -> returns bookPage as fallback
    expect(resolveBookPageToPdfPage(50, [])).toBe(50);
  });

  it('upserts and sorts page anchors correctly', () => {
    const initial: PageAnchor[] = [
      { bookPage: 10, pdfPage: 20 },
      { bookPage: 1, pdfPage: 5 },
    ];

    // Upsert new anchor
    let updated = upsertPageAnchor(initial, 5, 12, 'Middle anchor');
    expect(updated).toEqual([
      { bookPage: 1, pdfPage: 5 },
      { bookPage: 5, pdfPage: 12, note: 'Middle anchor' },
      { bookPage: 10, pdfPage: 20 },
    ]);

    // Update existing anchor (bookPage 5)
    updated = upsertPageAnchor(updated, 5, 15);
    expect(updated).toEqual([
      { bookPage: 1, pdfPage: 5 },
      { bookPage: 5, pdfPage: 15, note: 'Middle anchor' },
      { bookPage: 10, pdfPage: 20 },
    ]);
  });

  it('resolves chart PDF pages with correct priority and multi-page support', () => {
    const pdfFile: ResolvablePdfFile = {
      pageAnchors: sherAnchors,
    };

    // 1. pdfPages priority
    const chart1: ResolvableChart = {
      pdfPages: [50, 51],
      pdfStartPage: 10,
      bookPage: 1,
      pageCount: 1,
    };
    expect(resolveChartPdfPages(chart1, pdfFile)).toEqual([50, 51]);

    // 2. pdfStartPage priority over bookPage
    const chart2: ResolvableChart = {
      pdfStartPage: 30,
      bookPage: 1,
      pageCount: 3,
    };
    expect(resolveChartPdfPages(chart2, pdfFile)).toEqual([30, 31, 32]);

    // 3. bookPage resolved via pageAnchors
    const chart3: ResolvableChart = {
      bookPage: 85, // resolves to pdfPage 96
      pageCount: 2,
    };
    expect(resolveChartPdfPages(chart3, pdfFile)).toEqual([96, 97]);

    // 4. Fallback when no page info present
    const chart4: ResolvableChart = {
      pageCount: 2,
    };
    expect(resolveChartPdfPages(chart4, pdfFile)).toEqual([1, 2]);
  });

  it('resolves chart PDF pages with 12-key layout transposition and instrument mapping', () => {
    const layout: TwelveKeyLayout = {
      order: [0, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10, 5], // circle of fourths starting at C(0)
      pagesPerKey: 1,
      baseKey: 0, // C
    };

    const pdfFile: ResolvablePdfFile = {
      twelveKeyLayout: layout,
    };

    const chart: ResolvableChart = {
      pdfStartPage: 1,
      pageCount: 1,
    };

    // Target Key F (pitchClass 5). In circle of fourths order, 5 is at index 11.
    // Index 11 - Index 0 = 11 offset.
    const resolvedPages = resolveChartPdfPages(chart, pdfFile, {
      targetKey: { pitchClass: 5, display: 'F', quality: 'maj' },
    });
    expect(resolvedPages).toEqual([12]); // 1 + 11

    // With Bb instrument (semitone offset +2): Concert C (0) -> Written D (2).
    // In circle of fourths, D (2) is at index 2.
    const resolvedBb = resolveChartPdfPages(chart, pdfFile, {
      activeInstrument: 'Bb',
      targetKey: { pitchClass: 0, display: 'C', quality: 'maj' },
    });
    expect(resolvedBb).toEqual([3]); // 1 + 2 (D is at index 2)
  });
});
