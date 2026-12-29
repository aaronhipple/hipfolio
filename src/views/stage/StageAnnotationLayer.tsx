import type { JSX } from 'preact';
import {
  isSupportedPageAnnotation,
  type TextAnnotationPayload,
} from '../../model/annotationPayloads';
import type { PageAnnotation } from '../../model/types';
import styles from '../StageReaderView.module.css';
import {
  clientToPage,
  clipSegmentToBounds,
  cropViewBox,
  fullPage,
  type InkBounds,
  intersectInkBounds,
  nearestInk,
  type PageGeometry,
  type Point,
  type Segment,
  segmentDistanceToInkBounds,
  segmentDistanceToStrokeInk,
} from './annotationGeometry';

import { defaultAnnotationColor } from './stageAnnotationColors';

export const supportedMarks = (rows: PageAnnotation[]) => rows.filter(isSupportedPageAnnotation);
export type SupportedMark = ReturnType<typeof supportedMarks>[number];

export const annotationFontSize = 0.028;
export const lineStyles = {
  stroke: { width: 0.004, opacity: 1 },
  highlight: { width: 0.025, opacity: 0.35 },
};
export type AnnotationTool = keyof typeof lineStyles | 'text' | 'eraser';
// Imported color strings are paint colors, not SVG paint-server URLs.
const paintColor = (color: string) =>
  CSS.supports('color', color) ? color : defaultAnnotationColor;
export const pageMarkKey = (chartId: string, pageIndex: number) =>
  JSON.stringify([chartId, pageIndex]);

export type LineDraft = {
  pageKey: string;
  tool: keyof typeof lineStyles;
  points: Point[];
  color: string;
};
export type TextMark = Extract<SupportedMark, { kind: 'text' }>;
export type TextDraft = {
  surface: NonNullable<ReturnType<typeof getDrawingSurface>>;
  data: TextAnnotationPayload;
  original?: TextMark;
};
export type TextPreview = {
  pageKey: string;
  replaces?: string;
  data: TextAnnotationPayload;
};
export type AnnotationOverlay = {
  marks: ReadonlyMap<string, readonly SupportedMark[]>;
  draft: LineDraft | null;
  drawingChartId: string | null;
  textPreview?: TextPreview | null;
  selectedTextId?: string;
};

function drawLine(
  points: Point[],
  color: string,
  lineWidth: number,
  { width, height }: PageGeometry,
) {
  return (
    <polyline
      points={points.map(({ x, y }) => `${x * width},${y * height}`).join(' ')}
      fill="none"
      stroke={paintColor(color)}
      stroke-width={lineWidth * width}
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  );
}

function drawText({ x, y, text, color, fontSize }: TextAnnotationPayload, geometry: PageGeometry) {
  return (
    <text
      x={x * geometry.width}
      y={y * geometry.height}
      fill={paintColor(color)}
      font-size={fontSize * geometry.height}
    >
      {text}
    </text>
  );
}

function drawMark(mark: SupportedMark, geometry: PageGeometry): JSX.Element {
  switch (mark.kind) {
    case 'text':
      return drawText(mark.data, geometry);
    case 'stamp': {
      const { x, y, stamp, color } = mark.data;
      return (
        <text
          x={x * geometry.width}
          y={y * geometry.height}
          fill={paintColor(color)}
          font-size={0.034 * geometry.height}
          font-weight="bold"
        >
          {stamp === 'DS' ? 'D.S.' : '𝄌 CODA'}
        </text>
      );
    }
    default:
      return drawLine(mark.data.points, mark.data.color, mark.data.width, geometry);
  }
}

export function StageAnnotationLayer({
  overlay,
  chartId,
  pageIndex,
  geometry,
}: {
  overlay: AnnotationOverlay;
  chartId: string;
  pageIndex: number;
  geometry: PageGeometry;
}): JSX.Element | null {
  const pageKey = pageMarkKey(chartId, pageIndex);
  const marks = overlay.marks.get(pageKey);
  const draft = overlay.draft?.pageKey === pageKey ? overlay.draft : null;
  const isDrawing = overlay.drawingChartId === chartId;
  const textPreview =
    isDrawing && overlay.textPreview?.pageKey === pageKey ? overlay.textPreview : null;
  if (!isDrawing && !marks?.length) return null;
  const crop = geometry.crop ?? fullPage;

  return (
    // The viewBox is a clip window into a full, uncropped page-sized SVG space.
    <svg
      className={styles.annotationLayer}
      viewBox={cropViewBox(geometry)}
      preserveAspectRatio="none"
      aria-hidden="true"
      data-testid="stage-annotation-layer"
      data-annotation-surface={isDrawing ? '' : undefined}
      data-chart-id={chartId}
      data-page-index={pageIndex}
      data-crop={`${crop.x} ${crop.y} ${crop.width} ${crop.height}`}
    >
      {isDrawing && (
        <rect
          x={crop.x * geometry.width}
          y={crop.y * geometry.height}
          width={crop.width * geometry.width}
          height={crop.height * geometry.height}
          fill="transparent"
        />
      )}
      {marks?.map((mark) => {
        const preview = textPreview?.replaces === mark.id ? textPreview : null;
        return (
          <g
            key={mark.id}
            data-annotation-id={preview ? undefined : mark.id}
            data-annotation-kind={mark.kind}
            data-annotation-selected={
              !preview && isDrawing && mark.id === overlay.selectedTextId ? '' : undefined
            }
            data-annotation-replaces={preview?.replaces}
            data-annotation-text-preview={preview ? '' : undefined}
            data-testid={preview ? 'stage-annotation-text-preview' : undefined}
            opacity={mark.kind === 'highlight' ? lineStyles.highlight.opacity : undefined}
          >
            {preview ? drawText(preview.data, geometry) : drawMark(mark, geometry)}
          </g>
        );
      })}
      {textPreview && !marks?.some(({ id }) => id === textPreview.replaces) && (
        <g data-annotation-text-preview="" data-testid="stage-annotation-text-preview">
          {drawText(textPreview.data, geometry)}
        </g>
      )}
      {draft && (
        <g data-testid="stage-annotation-draft" opacity={lineStyles[draft.tool].opacity}>
          {drawLine(draft.points, draft.color, lineStyles[draft.tool].width, geometry)}
        </g>
      )}
    </svg>
  );
}

export function getDrawingSurface(target: Element | null) {
  const svg = target?.closest('[data-annotation-surface]');
  if (!(svg instanceof SVGSVGElement)) return null;
  const { chartId, pageIndex, crop } = svg.dataset;
  if (!chartId || pageIndex === undefined || !crop) return null;
  return { svg, chartId, pageIndex: Number(pageIndex) };
}

export function surfaceCrop(svg: SVGSVGElement) {
  const [x, y, width, height] = (svg.dataset.crop ?? '').split(' ').map(Number);
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

export function pointOnSurface(svg: SVGSVGElement, client: Point) {
  const crop = surfaceCrop(svg);
  if (!svg.isConnected || !crop) return null;
  return clientToPage(client, svg.getBoundingClientRect(), crop);
}

const clipAncestors = [
  styles.annotationPage,
  styles.stageCanvasArea,
  styles.reelPdfTile,
  styles.reelSlide,
  styles.verticalRowSlot,
  styles.verticalSpreadRow,
  styles.horizontalScrollContainer,
  styles.verticalScrollContainer,
  styles.stageAnnotationViewport,
]
  .map((name) => `.${name}`)
  .join(',');

export function visibleSurfaceBounds(
  svg: SVGSVGElement,
  bounds: InkBounds,
  skipPage = false,
): InkBounds | null {
  let visible: InkBounds | null = bounds;
  const origin = skipPage ? svg.closest(`.${styles.annotationPage}`)?.parentElement : svg;
  for (let clip = origin?.closest(clipAncestors); clip && visible; ) {
    visible = intersectInkBounds(visible, clip.getBoundingClientRect());
    if (clip.classList.contains(styles.stageAnnotationViewport)) break;
    clip = clip.parentElement?.closest(clipAncestors) ?? null;
  }
  return visible;
}

export function textFitsSurface(svg: SVGSVGElement, id: string, anchor: Point) {
  const rect = svg.getBoundingClientRect();
  const crop = surfaceCrop(svg);
  const visible = visibleSurfaceBounds(svg, rect);
  const box = svg.viewBox.baseVal;
  if (!crop || !visible || !box.width || !box.height) return false;
  const label = Array.from(svg.querySelectorAll<SVGGElement>('[data-annotation-kind="text"]'))
    .find((group) => group.dataset.annotationId === id || group.dataset.annotationReplaces === id)
    ?.querySelector('text');
  if (!label) return false;
  const ink = label.getBoundingClientRect();
  if (!ink.width || !ink.height) return false;
  // Use the currently drawn label (which may already be a move preview) and
  // translate its rendered glyph bounds by the proposed change in anchor.
  const dx =
    ((anchor.x - crop.x) / crop.width - (Number(label.getAttribute('x')) - box.x) / box.width) *
    rect.width;
  const dy =
    ((anchor.y - crop.y) / crop.height - (Number(label.getAttribute('y')) - box.y) / box.height) *
    rect.height;
  return Boolean(
    intersectInkBounds(visible, {
      left: ink.left + dx,
      top: ink.top + dy,
      right: ink.right + dx,
      bottom: ink.bottom + dy,
    }),
  );
}

function uncoveredRegions(visible: InkBounds, covers: readonly InkBounds[]) {
  let regions = [visible];
  for (const cover of covers) {
    regions = regions.flatMap((region) => {
      const overlap = intersectInkBounds(region, cover);
      if (!overlap) return [region];
      // Partition rather than discarding a sampled segment when it crosses a
      // control. Both visible pieces of a sparse sweep still count.
      return [
        { ...region, bottom: overlap.top },
        { ...region, top: overlap.bottom },
        { ...overlap, left: region.left, right: overlap.left },
        { ...overlap, left: overlap.right, right: region.right },
      ].filter(({ left, top, right, bottom }) => left < right && top < bottom);
    });
  }
  return regions;
}

/** Compare rendered ink in CSS pixels, regardless of crop, zoom or PDF backing size. */
function* inkGaps(
  svg: SVGSVGElement,
  path: readonly Segment[],
  excluded?: ReadonlySet<string>,
  kind?: SupportedMark['kind'],
  covers: readonly InkBounds[] = [],
  sweepMargin = 0,
) {
  if (!svg.isConnected) return;
  const rect = svg.getBoundingClientRect();
  const box = svg.viewBox.baseVal;
  if (!rect.width || !rect.height || !box.width || !box.height) return;
  const visible = visibleSurfaceBounds(svg, rect);
  if (!visible) return;
  const regions = uncoveredRegions(visible, covers);
  const aims = regions.flatMap((region) =>
    path.flatMap((segment) => {
      const clipped = clipSegmentToBounds(segment, region);
      return clipped ? [clipped] : [];
    }),
  );
  if (!aims.length) return;

  // When a control splits the page, don't let distant exposed portions of a
  // stroke make the obscured portion beside an aim count. Ink must be exposed
  // within the aim's reach as well as within the page's clip.
  const strokeTargets = aims.map((aim) => {
    const [a, b] = aim;
    const reach = {
      left: Math.min(a.x, b.x) - sweepMargin,
      top: Math.min(a.y, b.y) - sweepMargin,
      right: Math.max(a.x, b.x) + sweepMargin,
      bottom: Math.max(a.y, b.y) + sweepMargin,
    };
    const clips =
      regions.length === 1 && regions[0] === visible
        ? regions
        : regions.flatMap((region) => {
            const clipped = intersectInkBounds(region, reach);
            return clipped ? [clipped] : [];
          });
    return { aim, clips };
  });
  const sx = rect.width / box.width;
  const sy = rect.height / box.height;
  const toClient = ({ x, y }: Point) => ({
    x: rect.left + (x - box.x) * sx,
    y: rect.top + (y - box.y) * sy,
  });
  for (const group of svg.querySelectorAll<SVGGElement>('[data-annotation-id]')) {
    const id = group.dataset.annotationId;
    if (id === undefined || excluded?.has(id) || (kind && group.dataset.annotationKind !== kind))
      continue;
    const line = group.querySelector('polyline');
    let gap = Infinity;
    if (line) {
      const count = line.points.numberOfItems;
      if (count < 2) continue;
      const radius = (Number(line.getAttribute('stroke-width')) / 2) * Math.min(sx, sy);
      let start = toClient(line.points.getItem(0));
      for (let i = 1; i < count && gap > 0; i++) {
        const end = toClient(line.points.getItem(i));
        for (const { aim, clips } of strokeTargets) {
          for (const clip of clips) {
            gap = Math.min(gap, segmentDistanceToStrokeInk(aim, [start, end], radius, clip));
            if (gap === 0) break;
          }
          if (gap === 0) break;
        }
        start = end;
      }
    } else {
      // The rendered text/stamp bounds include the actual font metrics and baseline.
      const ink = group.getBoundingClientRect();
      for (const region of regions) {
        const bounds = intersectInkBounds(ink, region);
        if (!bounds) continue;
        for (const aim of aims) gap = Math.min(gap, segmentDistanceToInkBounds(aim, bounds));
      }
    }
    yield { id, gap };
  }
}

/** Forgiving nearest-mark tap; paint order breaks ties. */
export function hitAnnotation(
  svg: SVGSVGElement,
  client: Point,
  margin: number,
  excluded?: ReadonlySet<string>,
  kind?: SupportedMark['kind'],
): string | null {
  return (
    nearestInk(inkGaps(svg, [[client, client]], excluded, kind), margin, ({ gap }) => gap)?.id ??
    null
  );
}

/** A sweep reaches every mark within its tighter radius, not just the nearest. */
export function* sweptAnnotationIds(
  svg: SVGSVGElement,
  path: readonly Segment[],
  margin: number,
  excluded: ReadonlySet<string>,
  covers: readonly InkBounds[],
) {
  for (const { id, gap } of inkGaps(svg, path, excluded, undefined, covers, margin))
    if (gap <= margin) yield id;
}
