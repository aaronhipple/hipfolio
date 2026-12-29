import type { JSX } from 'preact';
import { isSupportedPageAnnotation } from '../../model/annotationPayloads';
import type { PageAnnotation } from '../../model/types';
import styles from '../StageReaderView.module.css';
import {
  clientToPage,
  cropViewBox,
  distanceToSegment,
  fullPage,
  type PageGeometry,
  type Point,
} from './annotationGeometry';

export const supportedMarks = (rows: PageAnnotation[]) => rows.filter(isSupportedPageAnnotation);
export type SupportedMark = ReturnType<typeof supportedMarks>[number];

export const annotationColor = '#c12637';
export const annotationFontSize = 0.028;
export const lineStyles = {
  stroke: { color: annotationColor, width: 0.004, opacity: 1 },
  highlight: { color: '#ffcb24', width: 0.025, opacity: 0.35 },
};
export const annotationTools = [
  { id: 'stroke', label: 'Stroke' },
  { id: 'highlight', label: 'Highlighter' },
  { id: 'text', label: 'Text' },
  { id: 'DS', label: 'D.S.' },
  { id: 'CODA', label: 'Coda' },
] as const;
export type AnnotationTool = (typeof annotationTools)[number]['id'];
// Imported color strings are paint colors, not SVG paint-server URLs.
const paintColor = (color: string) => (CSS.supports('color', color) ? color : annotationColor);
export const pageMarkKey = (chartId: string, pageIndex: number) =>
  JSON.stringify([chartId, pageIndex]);

export type LineDraft = {
  pageKey: string;
  tool: keyof typeof lineStyles;
  points: Point[];
};
export type TextDraft = {
  surface: NonNullable<ReturnType<typeof getDrawingSurface>>;
  point: Point;
};
export type AnnotationOverlay = {
  marks: ReadonlyMap<string, readonly SupportedMark[]>;
  draft: LineDraft | null;
  selected: SupportedMark | null;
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
          data-annotation-selected={isDrawing && overlay.selected?.id === mark.id ? '' : undefined}
          opacity={mark.kind === 'highlight' ? lineStyles.highlight.opacity : undefined}
        >
          {drawMark(mark, geometry)}
        </g>
      ))}
      {draft && (
        <g data-testid="stage-annotation-draft" opacity={lineStyles[draft.tool].opacity}>
          {drawLine(
            draft.points,
            lineStyles[draft.tool].color,
            lineStyles[draft.tool].width,
            geometry,
          )}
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

/** Invert the displayed crop/zoom/pan into SVG page space, with a small CSS-pixel tap margin. */
export function hitAnnotation(svg: SVGSVGElement, client: Point): string | null {
  const rect = svg.getBoundingClientRect();
  const box = svg.viewBox.baseVal;
  if (
    !svg.isConnected ||
    !rect.width ||
    !rect.height ||
    !box.width ||
    !box.height ||
    client.x < rect.left ||
    client.x > rect.right ||
    client.y < rect.top ||
    client.y > rect.bottom
  )
    return null;
  const sx = box.width / rect.width;
  const sy = box.height / rect.height;
  const point = { x: box.x + (client.x - rect.left) * sx, y: box.y + (client.y - rect.top) * sy };
  const tapMargin = 9;
  // The DOM contains only supported marks. Resolve overlaps in reverse paint order.
  const groups = svg.querySelectorAll<SVGGElement>('[data-annotation-id]');
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i];
    const line = group.querySelector('polyline');
    if (line) {
      const radius = Number(line.getAttribute('stroke-width')) / 2;
      const tolerance = radius + tapMargin * Math.max(sx, sy);
      for (let j = 1; j < line.points.numberOfItems; j++) {
        if (
          distanceToSegment(point, line.points.getItem(j - 1), line.points.getItem(j)) <= tolerance
        ) {
          return group.dataset.annotationId ?? null;
        }
      }
    } else {
      // Measure actual rendered glyph bounds (including font size and baseline).
      const bounds = group.getBBox();
      if (
        bounds.width > 0 &&
        bounds.height > 0 &&
        point.x >= bounds.x - tapMargin * sx &&
        point.x <= bounds.x + bounds.width + tapMargin * sx &&
        point.y >= bounds.y - tapMargin * sy &&
        point.y <= bounds.y + bounds.height + tapMargin * sy
      )
        return group.dataset.annotationId ?? null;
    }
  }
  return null;
}
