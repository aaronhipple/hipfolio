import { describe, expect, it } from 'vitest';
import { clientToPage, cropViewBox, paintedPageGeometry } from './annotationGeometry';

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
      const client = {
        x: pane.left + ((normalized.x - crop.x) / crop.width) * pane.width,
        y: pane.top + ((normalized.y - crop.y) / crop.height) * pane.height,
      };
      const point = clientToPage(client, pane, crop);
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
