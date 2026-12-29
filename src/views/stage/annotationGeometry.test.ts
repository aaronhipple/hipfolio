import { describe, expect, it } from 'vitest';
import {
  clientToPage,
  cropViewBox,
  distanceToInkBounds,
  distanceToStrokeInk,
  intersectInkBounds,
  nearestInk,
  pageToClient,
  paintedPageGeometry,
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
});
