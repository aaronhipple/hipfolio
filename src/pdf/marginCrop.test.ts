import { describe, expect, it } from 'vitest';
import { blitCroppedCanvas, detectContentBounds } from './marginCrop';

describe('marginCrop', () => {
  it('detectContentBounds returns null for 0x0 canvas or missing context', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 0;
    canvas.height = 0;
    expect(detectContentBounds(canvas)).toBeNull();
  });

  it('detectContentBounds returns null for blank white canvas', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      // White canvas
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 100, 100);
    }
    expect(detectContentBounds(canvas)).toBeNull();
  });

  it('detects content bounds with padding and respects minCropSavings when mock ImageData has ink', () => {
    // Create a mock canvas whose context returns custom ImageData with a block of dark pixels
    const width = 100;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4);
    // Fill with white (255, 255, 255, 255)
    data.fill(255);
    for (let i = 3; i < data.length; i += 4) {
      data[i] = 255;
    }

    // Draw a dark rectangle from x=20..80, y=20..80 (enough ink pixels >= 2 per row/col)
    for (let y = 20; y <= 80; y++) {
      for (let x = 20; x <= 80; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = 0; // R
        data[idx + 1] = 0; // G
        data[idx + 2] = 0; // B
        data[idx + 3] = 255; // A
      }
    }

    const mockCanvas = {
      width,
      height,
      getContext: () => ({
        getImageData: () => ({
          width,
          height,
          data,
        }),
      }),
    } as unknown as HTMLCanvasElement;

    const bounds = detectContentBounds(mockCanvas, { sampleStep: 1, minCropSavings: 0.05 });
    expect(bounds).not.toBeNull();
    if (bounds) {
      // Content is 20..80 (size 60x60 out of 100x100 -> area 0.36, saves 64% area which is >= 5%)
      expect(bounds.x).toBeLessThan(0.2);
      expect(bounds.y).toBeLessThan(0.2);
      expect(bounds.width).toBeGreaterThan(0.5);
      expect(bounds.height).toBeGreaterThan(0.5);
    }
  });

  it('ignores 1-pixel scan dust (requires >= 2 ink pixels in row/col)', () => {
    const width = 100;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4);
    data.fill(255);
    for (let i = 3; i < data.length; i += 4) {
      data[i] = 255;
    }

    // Single pixel dust at (50, 50)
    const idx = (50 * width + 50) * 4;
    data[idx] = 0;
    data[idx + 1] = 0;
    data[idx + 2] = 0;
    data[idx + 3] = 255;

    const mockCanvas = {
      width,
      height,
      getContext: () => ({
        getImageData: () => ({ width, height, data }),
      }),
    } as unknown as HTMLCanvasElement;

    expect(detectContentBounds(mockCanvas, { sampleStep: 1 })).toBeNull();
  });

  it('returns null if cropped area savings is below minCropSavings threshold', () => {
    const width = 100;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4);
    data.fill(255);
    for (let i = 3; i < data.length; i += 4) {
      data[i] = 255;
    }

    // Huge block 98x98 (saves only ~4% area, below 6% minCropSavings default)
    for (let y = 1; y <= 98; y++) {
      for (let x = 1; x <= 98; x++) {
        const idx = (y * width + x) * 4;
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
        data[idx + 3] = 255;
      }
    }

    const mockCanvas = {
      width,
      height,
      getContext: () => ({
        getImageData: () => ({ width, height, data }),
      }),
    } as unknown as HTMLCanvasElement;

    expect(detectContentBounds(mockCanvas, { sampleStep: 1, minCropSavings: 0.06 })).toBeNull();
  });

  it('blitCroppedCanvas handles full blit when bounds is null', () => {
    const src = document.createElement('canvas');
    src.width = 50;
    src.height = 60;
    const target = document.createElement('canvas');

    blitCroppedCanvas(src, target, null);
    expect(target.width).toBe(50);
    expect(target.height).toBe(60);
  });

  it('blitCroppedCanvas handles cropped blit when bounds is provided', () => {
    const src = document.createElement('canvas');
    src.width = 100;
    src.height = 100;
    const target = document.createElement('canvas');

    const bounds = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };
    blitCroppedCanvas(src, target, bounds);

    expect(target.width).toBe(50);
    expect(target.height).toBe(50);
  });

  it('blitCroppedCanvas handles self-bliting (source === target)', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const bounds = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 };

    blitCroppedCanvas(canvas, canvas, bounds);
    expect(canvas.width).toBe(80);
    expect(canvas.height).toBe(80);
  });
});
