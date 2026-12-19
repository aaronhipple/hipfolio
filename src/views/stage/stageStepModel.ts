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
  /** Full ordered reel used to enforce item/chart/PDF/offset continuation. */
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
  if (slideCount === 0) return null;

  const requestedIdx = Number.isFinite(liveIdx) ? Math.trunc(liveIdx) : 0;
  const currentIdx = Math.max(0, Math.min(slideCount - 1, requestedIdx));
  const maxStep = Number.isFinite(step) ? Math.max(1, Math.floor(step)) : 1;
  const offset = direction === 'next' ? 1 : -1;
  let targetIdx = currentIdx;

  for (let moved = 0; moved < maxStep; moved++) {
    const previousIdx = targetIdx;
    const nextIdx = previousIdx + offset;
    if (nextIdx < 0 || nextIdx >= slideCount) return targetIdx;

    const previous = slides[previousIdx];
    const next = slides[nextIdx];
    targetIdx = nextIdx;

    const continuesCurrentItem =
      previous.kind === 'pdf-pages' &&
      next.kind === 'pdf-pages' &&
      previous.setlistItemIndex === next.setlistItemIndex &&
      previous.chartId === next.chartId &&
      previous.pdfId === next.pdfId &&
      next.pageOffset === previous.pageOffset + offset;

    // One-step moves always land here. Multi-step moves continue only across
    // identical, consecutive in-item PDF pages; every other slide is a boundary
    // and must be activated rather than skipped.
    if (!continuesCurrentItem) return targetIdx;
  }

  return targetIdx;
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
