import type { ReelSlide } from '../../engine/stageReel';
import type { Chart, Setlist, Song } from '../../model/types';

export const RIBBON_GAP_PX = 1;
export const RIBBON_PADDING_PX = 0;
export const VIRTUAL_SLIDE_THRESHOLD = 60;
export const VIRTUAL_WINDOW_RADIUS = 24;
export const VIRTUAL_VERTICAL_ROW_THRESHOLD = 40;
export const VIRTUAL_VERTICAL_ROW_RADIUS = 16;

export function computeHystereticSlideIndex(
  rawRatio: number,
  currentIdx: number,
  maxIdx: number,
  deadband = 0.08,
): number {
  if (maxIdx <= 0) return 0;
  const clampedRatio = Math.max(0, Math.min(maxIdx, rawRatio));
  if (
    currentIdx >= 0 &&
    currentIdx <= maxIdx &&
    Math.abs(clampedRatio - currentIdx) <= 0.5 + deadband
  ) {
    return currentIdx;
  }
  return Math.max(0, Math.min(maxIdx, Math.round(clampedRatio)));
}

export interface VerticalSpreadRow {
  rowIndex: number;
  slideIndices: [number] | [number, number];
  fullWidth: boolean;
}

export function buildVerticalRows(
  slides: ReelSlide[],
  isTwoUp: boolean,
): { rows: VerticalSpreadRow[]; rowIndexBySlide: number[] } {
  const rows: VerticalSpreadRow[] = [];
  const rowIndexBySlide: number[] = new Array(slides.length).fill(0);

  if (!isTwoUp || slides.length <= 1) {
    for (let i = 0; i < slides.length; i++) {
      rows.push({
        rowIndex: i,
        slideIndices: [i],
        fullWidth: true,
      });
      rowIndexBySlide[i] = i;
    }
    return { rows, rowIndexBySlide };
  }

  let i = 0;
  while (i < slides.length) {
    const rowIndex = rows.length;
    const s = slides[i];
    if (s.kind === 'section' || s.kind === 'placeholder') {
      rows.push({ rowIndex, slideIndices: [i], fullWidth: true });
      rowIndexBySlide[i] = rowIndex;
      i += 1;
      continue;
    }

    const next = slides[i + 1];
    if (!next || next.kind === 'section' || next.kind === 'placeholder') {
      rows.push({ rowIndex, slideIndices: [i], fullWidth: false });
      rowIndexBySlide[i] = rowIndex;
      i += 1;
      continue;
    }

    if (
      next.kind === 'pdf-pages' &&
      next.pageOffset === 0 &&
      next.totalChartPages >= 2 &&
      !(
        s.kind === 'pdf-pages' &&
        s.setlistItemIndex === next.setlistItemIndex &&
        s.chartId === next.chartId
      )
    ) {
      // Start multi-page PDF charts on the left column of a fresh 2-up spread so pages 1 & 2 appear side-by-side without a mid-tune page turn
      rows.push({ rowIndex, slideIndices: [i], fullWidth: false });
      rowIndexBySlide[i] = rowIndex;
      i += 1;
      continue;
    }

    rows.push({ rowIndex, slideIndices: [i, i + 1], fullWidth: false });
    rowIndexBySlide[i] = rowIndex;
    rowIndexBySlide[i + 1] = rowIndex;
    i += 2;
  }

  return { rows, rowIndexBySlide };
}

export function getNextTunePreview(
  setlist: Setlist | undefined,
  fromIndex: number,
  chartsById: Map<string, Chart>,
  songsById: Map<string, Song>,
): { title: string; key?: string } | null {
  if (!setlist) return null;
  for (let i = fromIndex + 1; i < setlist.items.length; i++) {
    const it = setlist.items[i];
    if (it.kind === 'chart') {
      const c = chartsById.get(it.chartId);
      const s = c ? songsById.get(c.songId) : undefined;
      return {
        title: s?.title ?? c?.label ?? 'Chart',
        key: it.targetKey?.display ?? c?.chordChart?.preferredKey?.display ?? c?.key?.display,
      };
    }
    if (it.kind === 'placeholder') {
      return { title: it.title, key: it.key?.display };
    }
    if (it.kind === 'section') {
      return { title: it.title };
    }
  }
  return null;
}
