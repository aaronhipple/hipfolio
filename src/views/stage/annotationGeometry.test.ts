import { describe, expect, it } from 'vitest';
import {
  clientToPage,
  clipSegmentToBounds,
  cropViewBox,
  distanceToInkBounds,
  distanceToStrokeInk,
  intersectInkBounds,
  nearestInk,
  pageToClient,
  paintedPageGeometry,
  type Segment,
  segmentDistanceToInkBounds,
  segmentDistanceToStrokeInk,
} from './annotationGeometry';

const rect = { left: 603, top: -70, width: 800, height: 1000 };

describe('Stage annotation geometry', () => {
  it('uses the uncropped page for a zoomed, translated pane or ribbon tile', () => {
    expect(clientToPage({ x: 803, y: 680 }, rect)).toEqual({ x: 0.25, y: 0.75 });
    expect(clientToPage({ x: 803, y: 680 }, { ...rect, width: 0 })).toBeNull();
  });

  it('uses the exact integer blit extent, not idealized auto-crop bounds', () => {
    const geometry = paintedPageGeometry(
      601,
      799,
      { x: 0.107, y: 0.123, width: 0.808, height: 0.76 },
      486,
      607,
    );
    expect(geometry?.crop).toEqual({
      x: 64 / 601,
      y: 98 / 799,
      width: 486 / 601,
      height: 607 / 799,
    });
    expect(geometry && cropViewBox(geometry)).toBe('64 98 486 607');
    expect(paintedPageGeometry(601, 799, null, 0, 0)).toBeNull();
  });

  it('round-trips full-page ink through crop and a different DOM rect without stretching normalized data', () => {
    const crop = { x: 0.12, y: 0.18, width: 0.67, height: 0.69 };
    const normalized = { x: 0.52, y: 0.61 };
    const otherPane = { left: -50, top: 120, width: 404, height: 508 };
    for (const pane of [rect, otherPane]) {
      const point = clientToPage(pageToClient(normalized, pane, crop), pane, crop);
      expect(point?.x).toBeCloseTo(normalized.x, 12);
      expect(point?.y).toBeCloseTo(normalized.y, 12);
    }
  });

  it('continues beyond the crop, clamping at the full page edge rather than the pane edge', () => {
    const crop = { x: 0.2, y: 0.2, width: 0.6, height: 0.6 };
    expect(clientToPage({ x: rect.left - 80, y: rect.top - 100 }, rect, crop)?.x).toBeCloseTo(0.14);
    expect(clientToPage({ x: -1000, y: 3000 }, rect, crop)).toEqual({ x: 0, y: 1 });
  });
});

describe('Eraser aim in screen space', () => {
  const visible = { left: 0, top: 0, right: 300, bottom: 300 };
  const point = { x: 120, y: 120 };
  const stroke = (y: number, radius: number) =>
    distanceToStrokeInk(point, { x: 80, y }, { x: 180, y }, radius, visible);

  it('chooses the nearest edge, not the topmost candidate or nearest centerline', () => {
    const lower = { id: 'lower', gap: stroke(146, 6) };
    const upper = { id: 'upper', gap: stroke(143, 1) };
    expect(lower.gap).toBe(20);
    expect(upper.gap).toBe(22);
    expect(nearestInk([lower, upper], 24, ({ gap }) => gap)).toBe(lower);
    expect(nearestInk([lower, upper], 10, ({ gap }) => gap)).toBeNull();
  });

  it('favors the topmost only for equal gaps, including overlapping ink', () => {
    expect(nearestInk([117, 124], 24, (y) => stroke(y, 5))).toBe(124);
    expect(nearestInk([140, 100], 24, (y) => stroke(y, 5))).toBe(100);
    expect(nearestInk([146], 24, (y) => stroke(y, 1))).toBeNull();
  });

  it('ignores clipped-out ink and counts the visible part of a crossing stroke', () => {
    expect(distanceToStrokeInk(point, { x: -40, y: 134 }, { x: -5, y: 134 }, 2, visible)).toBe(
      Infinity,
    );
    expect(distanceToStrokeInk(point, { x: -40, y: 134 }, { x: 140, y: 134 }, 2, visible)).toBe(12);
    const glyphs = { left: -15, top: 60, right: 15, bottom: 80 };
    const clipped = intersectInkBounds(glyphs, visible);
    expect(clipped).toEqual({ ...glyphs, left: 0 });
    expect(clipped && distanceToInkBounds({ x: 12, y: 90 }, clipped)).toBe(10);
    expect(intersectInkBounds(glyphs, { ...visible, left: 40 })).toBeNull();
  });

  it('finds all ink along a fast sweep even when both sampled points miss', () => {
    const sweep: Segment = [
      { x: 20, y: 80 },
      { x: 250, y: 80 },
    ];
    const crossed: Segment = [
      { x: 90, y: 30 },
      { x: 90, y: 120 },
    ];
    const alongside: Segment = [
      { x: 160, y: 93 },
      { x: 190, y: 93 },
    ];
    const glyphs = { left: 200, top: 64, right: 225, bottom: 84 };
    expect(distanceToStrokeInk(sweep[0], ...crossed, 2, visible)).toBeGreaterThan(24);
    expect(distanceToStrokeInk(sweep[1], ...crossed, 2, visible)).toBeGreaterThan(24);
    expect(segmentDistanceToStrokeInk(sweep, crossed, 2, visible)).toBe(0);
    expect(segmentDistanceToStrokeInk(sweep, alongside, 5, visible)).toBe(8);
    expect(segmentDistanceToStrokeInk(sweep, alongside, 1, visible)).toBe(12);
    expect(segmentDistanceToInkBounds(sweep, glyphs)).toBe(0);
  });

  it('clips the path separately on each pane and does not erase from the gap', () => {
    const sweep: Segment = [
      { x: -20, y: 45 },
      { x: 210, y: 45 },
    ];
    const leftPane = { left: 0, top: 0, right: 90, bottom: 100 };
    const rightPane = { left: 100, top: 0, right: 200, bottom: 100 };
    expect(clipSegmentToBounds(sweep, leftPane)).toEqual([
      { x: 0, y: 45 },
      { x: 90, y: 45 },
    ]);
    expect(clipSegmentToBounds(sweep, rightPane)).toEqual([
      { x: 100, y: 45 },
      { x: 200, y: 45 },
    ]);
    const inGap: Segment = [
      { x: 93, y: 45 },
      { x: 97, y: 45 },
    ];
    expect(clipSegmentToBounds(inGap, leftPane)).toBeNull();
    expect(clipSegmentToBounds(inGap, rightPane)).toBeNull();
  });

  it('keeps edge-straddling stroke ink but rejects ink entirely beyond a crop corner', () => {
    const sweep: Segment = [
      { x: 0, y: 0 },
      { x: 0, y: 80 },
    ];
    const edge: Segment = [
      { x: -3, y: 20 },
      { x: -3, y: 60 },
    ];
    const hidden: Segment = [
      { x: -4, y: -4 },
      { x: -3, y: -3 },
    ];
    expect(segmentDistanceToStrokeInk(sweep, edge, 4, visible)).toBe(0);
    expect(segmentDistanceToStrokeInk(sweep, edge, 2, visible)).toBe(Infinity);
    expect(segmentDistanceToStrokeInk(sweep, hidden, 4, visible)).toBe(Infinity);
  });
});
