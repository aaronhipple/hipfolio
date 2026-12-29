import type { JSX } from 'preact';
import { isSupportedPageAnnotation } from '../../model/annotationPayloads';
import type { PageAnnotation } from '../../model/types';
import styles from '../StageReaderView.module.css';
import {
  clientToPage,
  cropViewBox,
  fullPage,
  type PageGeometry,
  type Point,
} from './annotationGeometry';

export const supportedMarks = (rows: PageAnnotation[]) => rows.filter(isSupportedPageAnnotation);
export type SupportedMark = ReturnType<typeof supportedMarks>[number];

export const strokeColor = '#c12637';
export const strokeWidth = 0.004;
// Imported color strings are paint colors, not SVG paint-server URLs.
const paintColor = (color: string) => (CSS.supports('color', color) ? color : strokeColor);
export const pageMarkKey = (chartId: string, pageIndex: number) =>
  JSON.stringify([chartId, pageIndex]);

export type AnnotationDraft = { pageKey: string; points: Point[] };
export type AnnotationOverlay = {
  marks: ReadonlyMap<string, readonly SupportedMark[]>;
  draft: AnnotationDraft | null;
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
      strokeWidth={lineWidth * width}
      strokeLinecap="round"
      strokeLinejoin="round"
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
          fontSize={fontSize * geometry.height}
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
          fontSize={0.034 * geometry.height}
          fontWeight="bold"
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
          opacity={mark.kind === 'highlight' ? 0.35 : undefined}
        >
          {drawMark(mark, geometry)}
        </g>
      ))}
      {draft && (
        <g data-testid="stage-annotation-draft">
          {drawLine(draft.points, strokeColor, strokeWidth, geometry)}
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

export function pointOnSurface(svg: SVGSVGElement, client: Point) {
  const [x, y, width, height] = (svg.dataset.crop ?? '').split(' ').map(Number);
  if (!svg.isConnected || !(width > 0 && height > 0)) return null;
  return clientToPage(client, svg.getBoundingClientRect(), { x, y, width, height });
}
