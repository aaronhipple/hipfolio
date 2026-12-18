import { describe, expect, it } from 'vitest';
import type { ReelSlide } from '../../engine/stageReel';
import type { SetlistItem } from '../../model/types';
import {
  resolveAdjacentBookChartIndex,
  resolveAdjacentItemTarget,
  resolvePagedStep,
  resolveRibbonStepTarget,
} from './stageStepModel';

/** Index arithmetic only; slide contents are irrelevant to the current policy. */
const slidesOf = (n: number): ReelSlide[] => Array.from({ length: n }, () => ({}) as ReelSlide);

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
  // Index arithmetic only. The known Spec 02 defect (landscape horizontal 2-step
  // turns can skip a boundary setlist item) is tracked in the Spec 10 defect
  // register and intentionally preserved here, not asserted as intended behavior.
  it('returns null at both ribbon edges', () => {
    expect(
      resolveRibbonStepTarget({ liveIdx: 4, slides: slidesOf(5), step: 1, direction: 'next' }),
    ).toBeNull();
    expect(
      resolveRibbonStepTarget({ liveIdx: 0, slides: slidesOf(5), step: 1, direction: 'prev' }),
    ).toBeNull();
  });

  it('advances and clamps to the last slide', () => {
    expect(
      resolveRibbonStepTarget({ liveIdx: 0, slides: slidesOf(5), step: 1, direction: 'next' }),
    ).toBe(1);
    expect(
      resolveRibbonStepTarget({ liveIdx: 3, slides: slidesOf(5), step: 2, direction: 'next' }),
    ).toBe(4);
    expect(
      resolveRibbonStepTarget({ liveIdx: 4, slides: slidesOf(5), step: 2, direction: 'next' }),
    ).toBeNull();
  });

  it('goes back and clamps to the first slide', () => {
    expect(
      resolveRibbonStepTarget({ liveIdx: 4, slides: slidesOf(5), step: 1, direction: 'prev' }),
    ).toBe(3);
    expect(
      resolveRibbonStepTarget({ liveIdx: 1, slides: slidesOf(5), step: 2, direction: 'prev' }),
    ).toBe(0);
    expect(
      resolveRibbonStepTarget({ liveIdx: 0, slides: slidesOf(5), step: 2, direction: 'prev' }),
    ).toBeNull();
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
