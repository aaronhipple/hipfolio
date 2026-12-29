import type { ContentBounds } from '../../pdf/marginCrop';

export type Point = { x: number; y: number };
export type PageGeometry = {
  width: number;
  height: number;
  crop: ContentBounds | null;
};

type PageRect = Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>;

// Mirror the integer source origin in blitCroppedCanvas; the target backing size
// already contains the blit's rounded (and edge-clamped) source extent.
export function paintedPageGeometry(
  width: number,
  height: number,
  bounds: ContentBounds | null,
  paintedWidth: number,
  paintedHeight: number,
): PageGeometry | null {
  if (width <= 0 || height <= 0 || paintedWidth <= 0 || paintedHeight <= 0) return null;
  return {
    width,
    height,
    crop: bounds && {
      x: Math.max(0, Math.floor(bounds.x * width)) / width,
      y: Math.max(0, Math.floor(bounds.y * height)) / height,
      width: paintedWidth / width,
      height: paintedHeight / height,
    },
  };
}

export const fullPage = { x: 0, y: 0, width: 1, height: 1 };
const clampPoint = (value: number) => Math.max(0, Math.min(1, value));

export function clientToPage(point: Point, rect: PageRect, crop = fullPage): Point | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: clampPoint(crop.x + ((point.x - rect.left) / rect.width) * crop.width),
    y: clampPoint(crop.y + ((point.y - rect.top) / rect.height) * crop.height),
  };
}

export function pageToClient(point: Point, rect: PageRect, crop = fullPage): Point {
  return {
    x: rect.left + ((point.x - crop.x) / crop.width) * rect.width,
    y: rect.top + ((point.y - crop.y) / crop.height) * rect.height,
  };
}

export function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared
    ? clampPoint(((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared)
    : 0;
  return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy);
}

export function cropViewBox({ width, height, crop = null }: PageGeometry): string {
  const bounds = crop ?? fullPage;
  return [bounds.x * width, bounds.y * height, bounds.width * width, bounds.height * height]
    .map(Math.round)
    .join(' ');
}
