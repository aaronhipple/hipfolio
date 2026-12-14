export interface ContentBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DetectContentBoundsOptions {
  /**
   * Brightness threshold (0-255) below which an RGB component is considered ink.
   * Defaults to 240.
   */
  whiteThreshold?: number;
  /**
   * Safety padding added to each edge of the detected content box,
   * expressed as a ratio of full page width/height.
   * Defaults to 0.025 (2.5% of page).
   */
  paddingRatio?: number;
  /**
   * Pixel sampling step. Default 4 gives sub-2ms performance on Retina canvases.
   */
  sampleStep?: number;
  /**
   * Minimum area savings (0-1) required to crop.
   * If the cropped area >= 1 - minCropSavings (i.e. saves less than 6% area), returns null.
   * Defaults to 0.06.
   */
  minCropSavings?: number;
}

const DOWNSCALE_THRESHOLD = 360;
const MAX_DETECT_DIM = 320;

let scratchCanvas: HTMLCanvasElement | null = null;
let scratchCtx: CanvasRenderingContext2D | null = null;

function getScratchContext(): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} | null {
  if (typeof document === 'undefined') {
    return null;
  }
  if (!scratchCanvas) {
    scratchCanvas = document.createElement('canvas');
  }
  if (!scratchCtx) {
    scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!scratchCtx) {
    return null;
  }
  return { canvas: scratchCanvas, ctx: scratchCtx };
}

/**
 * Fast white-margin auto-crop detector for sheet music pages.
 *
 * For large Retina canvases (> 360px), downscales onto a small reusable
 * scratch canvas (max 320px, willReadFrequently: true) to avoid multi-megabyte
 * GPU->CPU readback stalls. Treats a pixel as ink when alpha > 20 and any of
 * R/G/B < whiteThreshold. Stray scanner specks and dust are ignored by
 * requiring at least 2 ink pixels in a sampled row/column.
 *
 * Returns normalized bounds [0..1] expanded by paddingRatio, or null if the page
 * is blank, context is unavailable, or area savings is below minCropSavings.
 */
export function detectContentBounds(
  canvas: HTMLCanvasElement,
  options?: DetectContentBoundsOptions,
): ContentBounds | null {
  const { width, height } = canvas;
  if (width <= 0 || height <= 0) {
    return null;
  }

  let scanWidth = width;
  let scanHeight = height;
  let imgData: ImageData | null = null;
  let downscaled = false;

  if (width > DOWNSCALE_THRESHOLD || height > DOWNSCALE_THRESHOLD) {
    const scratch = getScratchContext();
    if (scratch) {
      const scale = MAX_DETECT_DIM / Math.max(width, height);
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      try {
        if (scratch.canvas.width !== targetW || scratch.canvas.height !== targetH) {
          scratch.canvas.width = targetW;
          scratch.canvas.height = targetH;
        } else {
          scratch.ctx.clearRect(0, 0, targetW, targetH);
        }
        scratch.ctx.imageSmoothingEnabled = true;
        scratch.ctx.imageSmoothingQuality = 'low';
        scratch.ctx.drawImage(canvas, 0, 0, targetW, targetH);
        imgData = scratch.ctx.getImageData(0, 0, targetW, targetH);
        scanWidth = targetW;
        scanHeight = targetH;
        downscaled = true;
      } catch {
        imgData = null;
      }
    }
  }

  if (!imgData) {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return null;
    }
    try {
      imgData = ctx.getImageData(0, 0, width, height);
    } catch {
      return null;
    }
  }

  const whiteThreshold = options?.whiteThreshold ?? 240;
  const paddingRatio = options?.paddingRatio ?? 0.025;
  const sampleStep = downscaled ? 1 : Math.max(1, Math.floor(options?.sampleStep ?? 4));
  const minCropSavings = options?.minCropSavings ?? 0.06;

  const data = imgData.data;

  // Pass 1: Count ink pixels per sampled row to detect vertical bounds (minY, maxY)
  const rowCounts = new Uint32Array(scanHeight);
  for (let y = 0; y < scanHeight; y += sampleStep) {
    const rowOffset = y * scanWidth;
    let count = 0;
    for (let x = 0; x < scanWidth; x += sampleStep) {
      const idx = (rowOffset + x) * 4;
      const a = data[idx + 3] ?? 0;
      if (a > 20) {
        const r = data[idx] ?? 255;
        const g = data[idx + 1] ?? 255;
        const b = data[idx + 2] ?? 255;
        if (r < whiteThreshold || g < whiteThreshold || b < whiteThreshold) {
          count++;
        }
      }
    }
    rowCounts[y] = count;
  }

  // Find top content boundary (first sampled row with >= 2 ink pixels to reject scan dust)
  let minY = -1;
  for (let y = 0; y < scanHeight; y += sampleStep) {
    if ((rowCounts[y] ?? 0) >= 2) {
      minY = y;
      break;
    }
  }

  if (minY === -1) {
    return null; // Page is blank or noise only
  }

  // Find bottom content boundary (last sampled row with >= 2 ink pixels)
  const lastY = Math.floor((scanHeight - 1) / sampleStep) * sampleStep;
  let maxY = -1;
  for (let y = lastY; y >= minY; y -= sampleStep) {
    if ((rowCounts[y] ?? 0) >= 2) {
      maxY = y;
      break;
    }
  }

  if (maxY === -1 || minY > maxY) {
    return null;
  }

  // Pass 2: Count ink pixels per sampled column strictly within [minY, maxY]
  // This prevents stray margin dust in top/bottom borders from corrupting column counts.
  const colCounts = new Uint32Array(scanWidth);
  for (let y = minY; y <= maxY; y += sampleStep) {
    const rowOffset = y * scanWidth;
    for (let x = 0; x < scanWidth; x += sampleStep) {
      const idx = (rowOffset + x) * 4;
      const a = data[idx + 3] ?? 0;
      if (a > 20) {
        const r = data[idx] ?? 255;
        const g = data[idx + 1] ?? 255;
        const b = data[idx + 2] ?? 255;
        if (r < whiteThreshold || g < whiteThreshold || b < whiteThreshold) {
          colCounts[x] = (colCounts[x] ?? 0) + 1;
        }
      }
    }
  }

  // Find left content boundary (first sampled column with >= 2 ink pixels)
  let minX = -1;
  for (let x = 0; x < scanWidth; x += sampleStep) {
    if ((colCounts[x] ?? 0) >= 2) {
      minX = x;
      break;
    }
  }

  if (minX === -1) {
    return null;
  }

  // Find right content boundary (last sampled column with >= 2 ink pixels)
  const lastX = Math.floor((scanWidth - 1) / sampleStep) * sampleStep;
  let maxX = -1;
  for (let x = lastX; x >= minX; x -= sampleStep) {
    if ((colCounts[x] ?? 0) >= 2) {
      maxX = x;
      break;
    }
  }

  if (maxX === -1 || minX > maxX) {
    return null;
  }

  // Convert pixel bounds to normalized coordinates [0..1]
  const rawX0 = minX / scanWidth;
  const rawY0 = minY / scanHeight;
  const rawX1 = Math.min(scanWidth, maxX + sampleStep) / scanWidth;
  const rawY1 = Math.min(scanHeight, maxY + sampleStep) / scanHeight;

  // Expand by paddingRatio, clamped to [0, 1]
  const x = Math.max(0, rawX0 - paddingRatio);
  const y = Math.max(0, rawY0 - paddingRatio);
  const right = Math.min(1, rawX1 + paddingRatio);
  const bottom = Math.min(1, rawY1 + paddingRatio);

  const cropWidth = right - x;
  const cropHeight = bottom - y;

  if (cropWidth <= 0 || cropHeight <= 0) {
    return null;
  }

  // Check if cropped area saves enough space (at least minCropSavings)
  const croppedArea = cropWidth * cropHeight;
  if (croppedArea >= 1 - minCropSavings) {
    return null;
  }

  return {
    x,
    y,
    width: cropWidth,
    height: cropHeight,
  };
}

/**
 * Blits a cropped region from source canvas onto target canvas.
 *
 * If bounds is null, copies the full source onto target.
 * If bounds is provided, sets target dimensions to the cropped size (sw, sh)
 * and draws the sub-rectangle from source onto target.
 */
export function blitCroppedCanvas(
  source: HTMLCanvasElement,
  target: HTMLCanvasElement,
  bounds: ContentBounds | null,
): void {
  if (source.width <= 0 || source.height <= 0) {
    target.width = 0;
    target.height = 0;
    return;
  }

  let srcCanvas: HTMLCanvasElement = source;
  let tempCanvas: HTMLCanvasElement | null = null;
  if (source === target && typeof document !== 'undefined') {
    const temp = document.createElement('canvas');
    temp.width = source.width;
    temp.height = source.height;
    const tempCtx = temp.getContext('2d');
    if (tempCtx) {
      tempCtx.imageSmoothingEnabled = true;
      tempCtx.imageSmoothingQuality = 'high';
      tempCtx.drawImage(source, 0, 0);
    }
    srcCanvas = temp;
    tempCanvas = temp;
  }

  try {
    if (!bounds) {
      target.width = srcCanvas.width;
      target.height = srcCanvas.height;
      const ctx = target.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(srcCanvas, 0, 0);
      }
      return;
    }

    const sx = Math.max(0, Math.floor(bounds.x * srcCanvas.width));
    const sy = Math.max(0, Math.floor(bounds.y * srcCanvas.height));
    const maxW = Math.max(0, srcCanvas.width - sx);
    const maxH = Math.max(0, srcCanvas.height - sy);
    const sw = Math.min(maxW, Math.max(0, Math.round(bounds.width * srcCanvas.width)));
    const sh = Math.min(maxH, Math.max(0, Math.round(bounds.height * srcCanvas.height)));

    target.width = sw;
    target.height = sh;

    if (sw > 0 && sh > 0) {
      const ctx = target.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
      }
    }
  } finally {
    if (tempCanvas) {
      tempCanvas.width = 0;
      tempCanvas.height = 0;
    }
  }
}
