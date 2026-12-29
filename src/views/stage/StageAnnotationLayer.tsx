import type { JSX } from 'preact';
import { isSupportedPageAnnotation } from '../../model/annotationPayloads';
import type { PageAnnotation } from '../../model/types';
import styles from '../StageReaderView.module.css';
import {
  clientToPage,
  cropViewBox,
  distanceToInkBounds,
  distanceToStrokeInk,
  fullPage,
  intersectInkBounds,
  nearestInk,
  type PageGeometry,
  type Point,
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
export type TextDraft = {
  surface: NonNullable<ReturnType<typeof getDrawingSurface>>;
  point: Point;
  color: string;
};
export type AnnotationOverlay = {
  marks: ReadonlyMap<string, readonly SupportedMark[]>;
  draft: LineDraft | null;
  drawingChartId: string | null;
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

function drawMark(mark: SupportedMark, geometry: PageGeometry): JSX.Element {
  switch (mark.kind) {
    case 'text': {
      const { x, y, text, color, fontSize } = mark.data;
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
      {marks?.map((mark) => (
        <g
          key={mark.id}
          data-annotation-id={mark.id}
          data-annotation-kind={mark.kind}
          opacity={mark.kind === 'highlight' ? lineStyles.highlight.opacity : undefined}
        >
          {drawMark(mark, geometry)}
        </g>
      ))}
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

/** Compare visible ink in CSS pixels, regardless of crop, zoom or PDF backing size. */
export function hitAnnotation(svg: SVGSVGElement, client: Point, margin: number): string | null {
  const rect = svg.getBoundingClientRect();
  const box = svg.viewBox.baseVal;
  const viewport = svg.closest(`.${styles.stageAnnotationViewport}`)?.getBoundingClientRect();
  const visible = viewport ? intersectInkBounds(rect, viewport) : rect;
  if (
    !svg.isConnected ||
    !rect.width ||
    !rect.height ||
    !box.width ||
    !box.height ||
    !visible ||
    distanceToInkBounds(client, visible) > 0
  )
    return null;

  const sx = rect.width / box.width;
  const sy = rect.height / box.height;
  const toClient = ({ x, y }: Point) => ({
    x: rect.left + (x - box.x) * sx,
    y: rect.top + (y - box.y) * sy,
  });
  const groups = svg.querySelectorAll<SVGGElement>('[data-annotation-id]');
  const hit = nearestInk(groups, margin, (group) => {
    const line = group.querySelector('polyline');
    if (!line) {
      // The rendered text bounds include the actual font metrics and baseline.
      const bounds = intersectInkBounds(group.getBoundingClientRect(), visible);
      return bounds ? distanceToInkBounds(client, bounds) : Infinity;
    }
    const count = line.points.numberOfItems;
    if (count < 2) return Infinity;
    const radius = (Number(line.getAttribute('stroke-width')) / 2) * Math.min(sx, sy);
    let start = toClient(line.points.getItem(0));
    let distance = Infinity;
    for (let i = 1; i < count && distance > 0; i++) {
      const end = toClient(line.points.getItem(i));
      distance = Math.min(distance, distanceToStrokeInk(client, start, end, radius, visible));
      start = end;
    }
    return distance;
  });
  return hit?.dataset.annotationId ?? null;
}
