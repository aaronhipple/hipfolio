import { describe, expect, it } from 'vitest';
import type { ReelSlide } from '../../engine/stageReel';
import type { SetlistItem } from '../../model/types';
import {
  resolveAdjacentBookChartIndex,
  resolveAdjacentItemTarget,
  resolvePagedStep,
  resolveRibbonStepTarget,
} from './stageStepModel';

let nextSlideId = 0;

const pdfSlide = (
  setlistItemIndex: number,
  pageOffset: number,
  identity: { chartId?: string; pdfId?: string } = {},
): ReelSlide => ({
  id: `pdf-${nextSlideId++}`,
  kind: 'pdf-pages',
  setlistItemIndex,
  chartId: identity.chartId ?? `chart-${setlistItemIndex}`,
  pdfId: identity.pdfId ?? `pdf-${setlistItemIndex}`,
  pdfPages: [pageOffset + 1],
  pageOffset,
  totalChartPages: 4,
  title: `Item ${setlistItemIndex}`,
});

const cardSlide = (
  kind: 'section' | 'placeholder' | 'chord' | 'missing-pdf',
  setlistItemIndex: number,
): ReelSlide => {
  const id = `${kind}-${nextSlideId++}`;
  if (kind === 'section') {
    return { id, kind, setlistItemIndex, title: kind, pageOffset: 0 };
  }
  if (kind === 'placeholder') {
    return { id, kind, setlistItemIndex, title: kind, pageOffset: 0 };
  }
  if (kind === 'chord') {
    return {
      id,
      kind,
      setlistItemIndex,
      chartId: `chart-${setlistItemIndex}`,
      pageOffset: 0,
      title: kind,
      concertKey: { pitchClass: 0, display: 'C', quality: 'maj' },
      instrument: 'C',
    };
  }
  return {
    id,
    kind,
    setlistItemIndex,
    chartId: `chart-${setlistItemIndex}`,
    pageOffset: 0,
    title: kind,
  };
};

describe('resolveAdjacentItemTarget', () => {
  const items: SetlistItem[] = [
    { id: 'item-0', kind: 'chart', chartId: 'chart-0' },
    { id: 'item-1', kind: 'placeholder', title: 'By Ear' },
    { id: 'item-2', kind: 'section', title: 'Set 2' },
    { id: 'item-3', kind: 'chart', chartId: 'chart-3' },
  ];
  const base = {
    items,
    totalItemsCount: items.length,
    isQueueMode: false,
    queueChartIds: undefined,
  };

  it('returns null when there are no items', () => {
    expect(
      resolveAdjacentItemTarget({
        ...base,
        totalItemsCount: 0,
        effectiveItemIndex: 0,
        direction: 'next',
      }),
    ).toBeNull();
    expect(
      resolveAdjacentItemTarget({
        ...base,
        totalItemsCount: 0,
        effectiveItemIndex: 0,
        direction: 'prev',
      }),
    ).toBeNull();
  });

  it('advances to an adjacent chart item with its chartId', () => {
    expect(
      resolveAdjacentItemTarget({ ...base, effectiveItemIndex: 0, direction: 'next' }),
    ).toEqual({ itemIndex: 1, chartId: null });
    expect(
      resolveAdjacentItemTarget({ ...base, effectiveItemIndex: 2, direction: 'next' }),
    ).toEqual({ itemIndex: 3, chartId: 'chart-3' });
  });

  it('goes back to the previous item', () => {
    expect(
      resolveAdjacentItemTarget({ ...base, effectiveItemIndex: 3, direction: 'prev' }),
    ).toEqual({ itemIndex: 2, chartId: null });
    expect(
      resolveAdjacentItemTarget({ ...base, effectiveItemIndex: 1, direction: 'prev' }),
    ).toEqual({ itemIndex: 0, chartId: 'chart-0' });
  });

  it('returns null at the next and previous edges', () => {
    expect(
      resolveAdjacentItemTarget({ ...base, effectiveItemIndex: 3, direction: 'next' }),
    ).toBeNull();
    expect(
      resolveAdjacentItemTarget({ ...base, effectiveItemIndex: 0, direction: 'prev' }),
    ).toBeNull();
  });

  it('falls back to queueChartIds for non-chart items in queue mode', () => {
    const queueIds = ['queue-a', 'queue-b', 'queue-c', 'queue-d'];
    expect(
      resolveAdjacentItemTarget({
        ...base,
        isQueueMode: true,
        queueChartIds: queueIds,
        effectiveItemIndex: 0,
        direction: 'next',
      }),
    ).toEqual({ itemIndex: 1, chartId: 'queue-b' });
    expect(
      resolveAdjacentItemTarget({
        ...base,
        isQueueMode: true,
        queueChartIds: queueIds,
        effectiveItemIndex: 2,
        direction: 'prev',
      }),
    ).toEqual({ itemIndex: 1, chartId: 'queue-b' });
  });

  it('returns a null chartId when queue mode has no queue entry or is disabled', () => {
    expect(
      resolveAdjacentItemTarget({
        ...base,
        isQueueMode: true,
        queueChartIds: ['only-one'],
        effectiveItemIndex: 0,
        direction: 'next',
      }),
    ).toEqual({ itemIndex: 1, chartId: null });
    expect(
      resolveAdjacentItemTarget({
        ...base,
        isQueueMode: false,
        queueChartIds: ['queue-a', 'queue-b'],
        effectiveItemIndex: 0,
        direction: 'next',
      }),
    ).toEqual({ itemIndex: 1, chartId: null });
    expect(
      resolveAdjacentItemTarget({
        ...base,
        items: undefined,
        isQueueMode: true,
        queueChartIds: undefined,
        effectiveItemIndex: 0,
        direction: 'next',
      }),
    ).toEqual({ itemIndex: 1, chartId: null });
  });
});

describe('resolveAdjacentBookChartIndex', () => {
  it('returns null when the book has a single chart', () => {
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 1,
        currentBookChartIdx: 0,
        direction: 'next',
      }),
    ).toBeNull();
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 1,
        currentBookChartIdx: 0,
        direction: 'prev',
      }),
    ).toBeNull();
  });

  it('advances within a multi-chart book and stops at the last chart', () => {
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: 0,
        direction: 'next',
      }),
    ).toBe(1);
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: 1,
        direction: 'next',
      }),
    ).toBe(2);
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: 2,
        direction: 'next',
      }),
    ).toBeNull();
  });

  it('rejects a negative or out-of-range current index for next', () => {
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: -1,
        direction: 'next',
      }),
    ).toBeNull();
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: 3,
        direction: 'next',
      }),
    ).toBeNull();
  });

  it('goes back within a multi-chart book and stops at index 0', () => {
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: 2,
        direction: 'prev',
      }),
    ).toBe(1);
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: 1,
        direction: 'prev',
      }),
    ).toBe(0);
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: 0,
        direction: 'prev',
      }),
    ).toBeNull();
    expect(
      resolveAdjacentBookChartIndex({
        bookChartCount: 3,
        currentBookChartIdx: -1,
        direction: 'prev',
      }),
    ).toBeNull();
  });
});

describe('resolveRibbonStepTarget', () => {
  it('handles empty, single-slide, and sequence-edge inputs without out-of-range targets', () => {
    expect(
      resolveRibbonStepTarget({ liveIdx: 0, slides: [], step: 2, direction: 'next' }),
    ).toBeNull();
    expect(
      resolveRibbonStepTarget({ liveIdx: 0, slides: [], step: 2, direction: 'prev' }),
    ).toBeNull();

    const single = [pdfSlide(0, 0)];
    expect(
      resolveRibbonStepTarget({ liveIdx: 0, slides: single, step: 2, direction: 'next' }),
    ).toBe(0);
    expect(
      resolveRibbonStepTarget({ liveIdx: 0, slides: single, step: 2, direction: 'prev' }),
    ).toBe(0);

    const slides = [pdfSlide(0, 0), pdfSlide(0, 1), pdfSlide(0, 2)];
    expect(resolveRibbonStepTarget({ liveIdx: 2, slides, step: 2, direction: 'next' })).toBe(2);
    expect(resolveRibbonStepTarget({ liveIdx: 0, slides, step: 2, direction: 'prev' })).toBe(0);
    expect(resolveRibbonStepTarget({ liveIdx: 0, slides, step: 8, direction: 'next' })).toBe(2);
    expect(resolveRibbonStepTarget({ liveIdx: 2, slides, step: 8, direction: 'prev' })).toBe(0);
  });

  it('uses the adjacent slide for every one-step move in both directions', () => {
    const slides = [
      pdfSlide(0, 0),
      pdfSlide(0, 1),
      cardSlide('section', 1),
      cardSlide('placeholder', 2),
      cardSlide('chord', 3),
      cardSlide('missing-pdf', 4),
      pdfSlide(5, 0),
    ];
    for (let liveIdx = 0; liveIdx < slides.length; liveIdx++) {
      expect(resolveRibbonStepTarget({ liveIdx, slides, step: 1, direction: 'next' })).toBe(
        Math.min(slides.length - 1, liveIdx + 1),
      );
      expect(resolveRibbonStepTarget({ liveIdx, slides, step: 1, direction: 'prev' })).toBe(
        Math.max(0, liveIdx - 1),
      );
    }
  });

  it('traverses only consecutive PDF pages with identical item, chart, PDF, and offset identity', () => {
    const slides = [
      pdfSlide(0, 0, { chartId: 'shared-chart', pdfId: 'shared-pdf' }),
      pdfSlide(0, 1, { chartId: 'shared-chart', pdfId: 'shared-pdf' }),
      pdfSlide(0, 2, { chartId: 'shared-chart', pdfId: 'shared-pdf' }),
      pdfSlide(0, 3, { chartId: 'shared-chart', pdfId: 'shared-pdf' }),
    ];
    expect(resolveRibbonStepTarget({ liveIdx: 0, slides, step: 2, direction: 'next' })).toBe(2);
    expect(resolveRibbonStepTarget({ liveIdx: 0, slides, step: 3, direction: 'next' })).toBe(3);
    expect(resolveRibbonStepTarget({ liveIdx: 3, slides, step: 2, direction: 'prev' })).toBe(1);
    expect(resolveRibbonStepTarget({ liveIdx: 3, slides, step: 3, direction: 'prev' })).toBe(0);
  });

  it.each([
    {
      label: 'setlist item',
      boundary: pdfSlide(1, 1, { chartId: 'chart-0', pdfId: 'pdf-0' }),
    },
    {
      label: 'chart',
      boundary: pdfSlide(0, 1, { chartId: 'other-chart', pdfId: 'pdf-0' }),
    },
    {
      label: 'PDF',
      boundary: pdfSlide(0, 1, { chartId: 'chart-0', pdfId: 'other-pdf' }),
    },
    {
      label: 'consecutive offset',
      boundary: pdfSlide(0, 2, { chartId: 'chart-0', pdfId: 'pdf-0' }),
    },
  ])('stops on the first slide when $label identity changes', ({ boundary }) => {
    const slides = [pdfSlide(0, 0), boundary, pdfSlide(0, 4)];
    expect(resolveRibbonStepTarget({ liveIdx: 0, slides, step: 2, direction: 'next' })).toBe(1);
    expect(resolveRibbonStepTarget({ liveIdx: 2, slides, step: 2, direction: 'prev' })).toBe(1);
  });

  it('stops ON the first boundary after an odd three-page chart in both directions', () => {
    const slides = [pdfSlide(0, 0), pdfSlide(1, 0), pdfSlide(1, 1), pdfSlide(1, 2), pdfSlide(2, 0)];
    expect(resolveRibbonStepTarget({ liveIdx: 1, slides, step: 2, direction: 'next' })).toBe(3);
    expect(resolveRibbonStepTarget({ liveIdx: 3, slides, step: 2, direction: 'next' })).toBe(4);
    expect(resolveRibbonStepTarget({ liveIdx: 2, slides, step: 2, direction: 'next' })).toBe(4);
    expect(resolveRibbonStepTarget({ liveIdx: 4, slides, step: 2, direction: 'prev' })).toBe(3);
    expect(resolveRibbonStepTarget({ liveIdx: 3, slides, step: 2, direction: 'prev' })).toBe(1);
    expect(resolveRibbonStepTarget({ liveIdx: 2, slides, step: 2, direction: 'prev' })).toBe(0);
  });

  it.each(['section', 'placeholder', 'chord', 'missing-pdf'] as const)(
    'activates a %s boundary instead of skipping it with a multi-page step',
    (kind) => {
      const slides = [pdfSlide(0, 0), cardSlide(kind, 1), pdfSlide(2, 0), pdfSlide(2, 1)];
      expect(resolveRibbonStepTarget({ liveIdx: 0, slides, step: 2, direction: 'next' })).toBe(1);
      expect(resolveRibbonStepTarget({ liveIdx: 3, slides, step: 2, direction: 'prev' })).toBe(1);
      expect(resolveRibbonStepTarget({ liveIdx: 1, slides, step: 3, direction: 'next' })).toBe(2);
      expect(resolveRibbonStepTarget({ liveIdx: 1, slides, step: 3, direction: 'prev' })).toBe(0);
    },
  );

  it('clamps an out-of-range live index before resolving a move', () => {
    const slides = [pdfSlide(0, 0), pdfSlide(0, 1), pdfSlide(0, 2)];
    expect(resolveRibbonStepTarget({ liveIdx: -20, slides, step: 1, direction: 'next' })).toBe(1);
    expect(resolveRibbonStepTarget({ liveIdx: 20, slides, step: 1, direction: 'prev' })).toBe(1);
    expect(resolveRibbonStepTarget({ liveIdx: 20, slides, step: 1, direction: 'next' })).toBe(2);
    expect(resolveRibbonStepTarget({ liveIdx: -20, slides, step: 1, direction: 'prev' })).toBe(0);
  });
});

describe('resolvePagedStep', () => {
  it('returns tune for section, placeholder, or chord cards at any page', () => {
    for (const direction of ['next', 'prev'] as const) {
      expect(
        resolvePagedStep({
          direction,
          isLandscape: false,
          resolvedPageCount: 4,
          chartPageIndex: 1,
          landscapeSpreadStep: 2,
          isCardOrChord: true,
        }),
      ).toEqual({ kind: 'tune' });
    }
  });

  it('steps one portrait page at a time and stops before the last page', () => {
    const base = {
      direction: 'next' as const,
      isLandscape: false,
      resolvedPageCount: 4,
      landscapeSpreadStep: 2,
      isCardOrChord: false,
    };
    expect(resolvePagedStep({ ...base, chartPageIndex: 0 })).toEqual({
      kind: 'page',
      pageIndex: 1,
    });
    expect(resolvePagedStep({ ...base, chartPageIndex: 2 })).toEqual({
      kind: 'page',
      pageIndex: 3,
    });
    expect(resolvePagedStep({ ...base, chartPageIndex: 3 })).toEqual({ kind: 'tune' });
  });

  it('steps backward one portrait page and falls through at page 0', () => {
    const base = {
      direction: 'prev' as const,
      isLandscape: false,
      resolvedPageCount: 4,
      landscapeSpreadStep: 2,
      isCardOrChord: false,
    };
    expect(resolvePagedStep({ ...base, chartPageIndex: 3 })).toEqual({
      kind: 'page',
      pageIndex: 2,
    });
    expect(resolvePagedStep({ ...base, chartPageIndex: 1 })).toEqual({
      kind: 'page',
      pageIndex: 0,
    });
    expect(resolvePagedStep({ ...base, chartPageIndex: 0 })).toEqual({ kind: 'tune' });
  });

  it('clamps landscape spread steps within one chart', () => {
    const base = {
      isLandscape: true,
      resolvedPageCount: 5,
      landscapeSpreadStep: 2,
      isCardOrChord: false,
    };
    // Starting at spread [0,1] advances to [2,3], then clamps to [3,4].
    expect(resolvePagedStep({ ...base, direction: 'next', chartPageIndex: 0 })).toEqual({
      kind: 'page',
      pageIndex: 2,
    });
    expect(resolvePagedStep({ ...base, direction: 'next', chartPageIndex: 2 })).toEqual({
      kind: 'page',
      pageIndex: 3,
    });
    expect(resolvePagedStep({ ...base, direction: 'next', chartPageIndex: 3 })).toEqual({
      kind: 'tune',
    });
    expect(resolvePagedStep({ ...base, direction: 'prev', chartPageIndex: 3 })).toEqual({
      kind: 'page',
      pageIndex: 1,
    });
    expect(resolvePagedStep({ ...base, direction: 'prev', chartPageIndex: 1 })).toEqual({
      kind: 'page',
      pageIndex: 0,
    });
    expect(resolvePagedStep({ ...base, direction: 'prev', chartPageIndex: 0 })).toEqual({
      kind: 'tune',
    });
  });

  it('treats a single landscape page as a non-spread page step', () => {
    expect(
      resolvePagedStep({
        direction: 'next',
        isLandscape: true,
        resolvedPageCount: 1,
        chartPageIndex: 0,
        landscapeSpreadStep: 2,
        isCardOrChord: false,
      }),
    ).toEqual({ kind: 'tune' });
  });

  it('defaults the landscape spread step to 2 and honors a 1-page spread step', () => {
    expect(
      resolvePagedStep({
        direction: 'next',
        isLandscape: true,
        resolvedPageCount: 6,
        chartPageIndex: 0,
        landscapeSpreadStep: undefined,
        isCardOrChord: false,
      }),
    ).toEqual({ kind: 'page', pageIndex: 2 });
    expect(
      resolvePagedStep({
        direction: 'next',
        isLandscape: true,
        resolvedPageCount: 6,
        chartPageIndex: 0,
        landscapeSpreadStep: 1,
        isCardOrChord: false,
      }),
    ).toEqual({ kind: 'page', pageIndex: 1 });
  });

  it('keeps odd three-page charts in range in portrait and landscape Paged mode', () => {
    const portraitBase = {
      isLandscape: false,
      resolvedPageCount: 3,
      landscapeSpreadStep: 2,
      isCardOrChord: false,
    };
    expect(resolvePagedStep({ ...portraitBase, direction: 'next', chartPageIndex: 1 })).toEqual({
      kind: 'page',
      pageIndex: 2,
    });
    expect(resolvePagedStep({ ...portraitBase, direction: 'next', chartPageIndex: 2 })).toEqual({
      kind: 'tune',
    });
    expect(resolvePagedStep({ ...portraitBase, direction: 'prev', chartPageIndex: 2 })).toEqual({
      kind: 'page',
      pageIndex: 1,
    });

    const landscapeBase = { ...portraitBase, isLandscape: true };
    expect(resolvePagedStep({ ...landscapeBase, direction: 'next', chartPageIndex: 0 })).toEqual({
      kind: 'page',
      pageIndex: 1,
    });
    expect(resolvePagedStep({ ...landscapeBase, direction: 'next', chartPageIndex: 1 })).toEqual({
      kind: 'tune',
    });
    expect(resolvePagedStep({ ...landscapeBase, direction: 'prev', chartPageIndex: 1 })).toEqual({
      kind: 'page',
      pageIndex: 0,
    });
    expect(resolvePagedStep({ ...landscapeBase, direction: 'prev', chartPageIndex: 0 })).toEqual({
      kind: 'tune',
    });
  });

  it('falls through cleanly from a missing-PDF card with zero resolved pages', () => {
    for (const direction of ['next', 'prev'] as const) {
      expect(
        resolvePagedStep({
          direction,
          isLandscape: true,
          resolvedPageCount: 0,
          chartPageIndex: 0,
          landscapeSpreadStep: 2,
          isCardOrChord: false,
        }),
      ).toEqual({ kind: 'tune' });
    }
  });

  it('stops at the final landscape spread without leaving the chart', () => {
    // With 4 pages, spread 2-step from page 0 lands on page 2 (pages 2-3).
    // The end check uses visibleEnd = chartPageIndex + 1, so page 2 then falls
    // through to the next tune. This arithmetic is preserved unchanged.
    expect(
      resolvePagedStep({
        direction: 'next',
        isLandscape: true,
        resolvedPageCount: 4,
        chartPageIndex: 0,
        landscapeSpreadStep: 2,
        isCardOrChord: false,
      }),
    ).toEqual({ kind: 'page', pageIndex: 2 });
    expect(
      resolvePagedStep({
        direction: 'next',
        isLandscape: true,
        resolvedPageCount: 4,
        chartPageIndex: 2,
        landscapeSpreadStep: 2,
        isCardOrChord: false,
      }),
    ).toEqual({ kind: 'tune' });
  });
});
