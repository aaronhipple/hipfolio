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

export type InkBounds = { left: number; top: number; right: number; bottom: number };

export function intersectInkBounds(a: InkBounds, b: InkBounds): InkBounds | null {
  const bounds = {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  };
  return bounds.left < bounds.right && bounds.top < bounds.bottom ? bounds : null;
}

export function distanceToInkBounds(point: Point, bounds: InkBounds): number {
  return Math.hypot(
    Math.max(bounds.left - point.x, 0, point.x - bounds.right),
    Math.max(bounds.top - point.y, 0, point.y - bounds.bottom),
  );
}

export type Segment = readonly [start: Point, end: Point];

export function clipSegmentToBounds([start, end]: Segment, bounds: InkBounds): Segment | null {
  let from = 0;
  let to = 1;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  for (const [origin, delta, min, max] of [
    [start.x, dx, bounds.left, bounds.right],
    [start.y, dy, bounds.top, bounds.bottom],
  ]) {
    if (!delta) {
      if (origin < min || origin > max) return null;
      continue;
    }
    const a = (min - origin) / delta;
    const b = (max - origin) / delta;
    from = Math.max(from, Math.min(a, b));
    to = Math.min(to, Math.max(a, b));
    if (from > to) return null;
  }
  return [
    from === 0 ? start : { x: start.x + from * dx, y: start.y + from * dy },
    to === 1 ? end : { x: start.x + to * dx, y: start.y + to * dy },
  ];
}

function distanceBetweenSegments([a, b]: Segment, [c, d]: Segment): number {
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const vx = d.x - c.x;
  const vy = d.y - c.y;
  const cross = ux * vy - uy * vx;
  if (cross) {
    const dx = c.x - a.x;
    const dy = c.y - a.y;
    const t = (dx * vy - dy * vx) / cross;
    const s = (dx * uy - dy * ux) / cross;
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0;
  }
  return Math.min(
    distanceToSegment(a, c, d),
    distanceToSegment(b, c, d),
    distanceToSegment(c, a, b),
    distanceToSegment(d, a, b),
  );
}

export function segmentDistanceToInkBounds(segment: Segment, bounds: InkBounds): number {
  if (clipSegmentToBounds(segment, bounds)) return 0;
  const [start, end] = segment;
  const { left, top, right, bottom } = bounds;
  return Math.min(
    distanceToInkBounds(start, bounds),
    distanceToInkBounds(end, bounds),
    distanceToSegment({ x: left, y: top }, start, end),
    distanceToSegment({ x: right, y: top }, start, end),
    distanceToSegment({ x: left, y: bottom }, start, end),
    distanceToSegment({ x: right, y: bottom }, start, end),
  );
}

/** Distance from a visible eraser segment to a round stroke in CSS pixels. */
export function segmentDistanceToStrokeInk(
  aim: Segment,
  stroke: Segment,
  radius: number,
  visible: InkBounds,
): number {
  // Include stroke edges/caps that straddle the clip, but not a centerline
  // whose ink is entirely outside the page (including at clipped corners).
  const line = clipSegmentToBounds(stroke, {
    left: visible.left - radius,
    top: visible.top - radius,
    right: visible.right + radius,
    bottom: visible.bottom + radius,
  });
  if (!line || segmentDistanceToInkBounds(line, visible) > radius) return Infinity;
  return Math.max(0, distanceBetweenSegments(aim, line) - radius);
}

/** Screen-space tap distance to a round stroke, ignoring clipped-out ink. */
export function distanceToStrokeInk(
  point: Point,
  start: Point,
  end: Point,
  radius: number,
  visible: InkBounds,
): number {
  return segmentDistanceToStrokeInk([point, point], [start, end], radius, visible);
}

/** Items are in paint order; only ties (including two direct hits) favor the later mark. */
export function nearestInk<T>(items: Iterable<T>, margin: number, distance: (item: T) => number) {
  let closest: T | null = null;
  let best = margin;
  for (const item of items) {
    const gap = distance(item);
    if (gap <= best) {
      closest = item;
      best = gap;
    }
  }
  return closest;
}

export function cropViewBox({ width, height, crop = null }: PageGeometry): string {
  const bounds = crop ?? fullPage;
  return [bounds.x * width, bounds.y * height, bounds.width * width, bounds.height * height]
    .map(Math.round)
    .join(' ');
}
