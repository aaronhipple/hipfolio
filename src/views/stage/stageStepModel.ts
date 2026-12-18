import type { ReelSlide } from '../../engine/stageReel';
import type { SetlistItem } from '../../model/types';

export type StepDirection = 'next' | 'prev';

export interface AdjacentItemTargetInput {
  items: readonly SetlistItem[] | undefined;
  totalItemsCount: number;
  effectiveItemIndex: number;
  direction: StepDirection;
  isQueueMode: boolean;
  queueChartIds: readonly string[] | null | undefined;
}

export interface AdjacentItemTarget {
  itemIndex: number;
  chartId: string | null;
}

export function resolveAdjacentItemTarget({
  items,
  totalItemsCount,
  effectiveItemIndex,
  direction,
  isQueueMode,
  queueChartIds,
}: AdjacentItemTargetInput): AdjacentItemTarget | null {
  if (totalItemsCount <= 0) return null;

  if (direction === 'next') {
    if (!(effectiveItemIndex < totalItemsCount - 1)) return null;
    const itemIndex = effectiveItemIndex + 1;
    const item = items?.[itemIndex];
    const chartId =
      item?.kind === 'chart'
        ? item.chartId
        : isQueueMode && queueChartIds
          ? (queueChartIds[itemIndex] ?? null)
          : null;
    return { itemIndex, chartId };
  }

  if (!(effectiveItemIndex > 0)) return null;
  const itemIndex = effectiveItemIndex - 1;
  const item = items?.[itemIndex];
  const chartId =
    item?.kind === 'chart'
      ? item.chartId
      : isQueueMode && queueChartIds
        ? (queueChartIds[itemIndex] ?? null)
        : null;
  return { itemIndex, chartId };
}

export interface AdjacentBookChartIndexInput {
  bookChartCount: number;
  currentBookChartIdx: number;
  direction: StepDirection;
}

export function resolveAdjacentBookChartIndex({
  bookChartCount,
  currentBookChartIdx,
  direction,
}: AdjacentBookChartIndexInput): number | null {
  if (direction === 'next') {
    if (
      bookChartCount > 1 &&
      currentBookChartIdx >= 0 &&
      currentBookChartIdx < bookChartCount - 1
    ) {
      return currentBookChartIdx + 1;
    }
    return null;
  }

  if (bookChartCount > 1 && currentBookChartIdx > 0) {
    return currentBookChartIdx - 1;
  }
  return null;
}

export interface RibbonStepTargetInput {
  liveIdx: number;
  /**
   * Full reel, not just its length, so item-boundary-aware stepping (Spec 02)
   * can change here without touching the shell's call site.
   */
  slides: readonly ReelSlide[];
  step: number;
  direction: StepDirection;
}

export function resolveRibbonStepTarget({
  liveIdx,
  slides,
  step,
  direction,
}: RibbonStepTargetInput): number | null {
  const slideCount = slides.length;
  if (direction === 'next') {
    if (liveIdx < slideCount - 1) {
      return Math.min(slideCount - 1, liveIdx + step);
    }
    return null;
  }

  if (liveIdx > 0) {
    return Math.max(0, liveIdx - step);
  }
  return null;
}

export interface PagedStepInput {
  direction: StepDirection;
  isLandscape: boolean;
  resolvedPageCount: number;
  chartPageIndex: number;
  landscapeSpreadStep: number | undefined;
  isCardOrChord: boolean;
}

export type PagedStepResult = { kind: 'page'; pageIndex: number } | { kind: 'tune' };

export function resolvePagedStep({
  direction,
  isLandscape,
  resolvedPageCount,
  chartPageIndex,
  landscapeSpreadStep,
  isCardOrChord,
}: PagedStepInput): PagedStepResult {
  const isSpread = isLandscape && resolvedPageCount >= 2;
  const step = isSpread ? (landscapeSpreadStep ?? 2) : 1;

  if (direction === 'next') {
    const visibleEnd = isSpread ? chartPageIndex + 1 : chartPageIndex;
    if (!isCardOrChord && visibleEnd < resolvedPageCount - 1) {
      const pageIndex = Math.min(
        isSpread ? Math.max(0, resolvedPageCount - 2) : resolvedPageCount - 1,
        chartPageIndex + step,
      );
      return { kind: 'page', pageIndex };
    }
    return { kind: 'tune' };
  }

  if (!isCardOrChord && chartPageIndex > 0) {
    return { kind: 'page', pageIndex: Math.max(0, chartPageIndex - step) };
  }
  return { kind: 'tune' };
}
