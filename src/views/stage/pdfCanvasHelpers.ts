import { sharedPageCache } from '../../pdf/docCache';
import { blitCroppedCanvas, type ContentBounds, detectContentBounds } from '../../pdf/marginCrop';
import { isDesktopNonTouch } from '../../pdf/pageCache';
import type { PdfDocumentHandle } from '../../pdf/types';

import { paintedPageGeometry } from './annotationGeometry';

export type { ContentBounds };

export function blitStagePage(
  source: HTMLCanvasElement,
  target: HTMLCanvasElement,
  bounds: ContentBounds | null,
  targetW: number,
  targetH: number,
) {
  blitCroppedCanvas(source, target, bounds);
  applyCanvasSizing(target, targetW, targetH);
  return paintedPageGeometry(source.width, source.height, bounds, target.width, target.height);
}

const MAX_CONTENT_BOUNDS_CACHE = 500;

/**
 * Bounded LRU-like cache of detected auto-crop content bounds keyed by `${pdfId}:${pageNum}`.
 */
export const contentBoundsCache = new Map<string, ContentBounds | null>();

/**
 * Quantize viewport target dimensions to 32px steps so tiny 1–2px Safari toolbar
 * animations or window-resize jitters do not invalidate the entire PageCache.
 */
export function makeQuantizedBucket(width: number, height: number, dpr: number): string {
  const qW = Math.ceil(Math.max(100, width) / 32) * 32;
  const qH = Math.ceil(Math.max(100, height) / 32) * 32;
  return `${qW}x${qH}@${dpr}`;
}

/**
 * iPad-safe maximum backing-store dimension (in physical pixels) for any single rendered canvas.
 * 2400px on touch/iPad (including iPad with Magic Keyboard/trackpad) keeps a single canvas
 * under ~18MB RGBA even at 2x DPR + crop/zoom boost; 3200px on non-touch desktop monitors.
 */
export function getMaxCanvasBackingDim(): number {
  return isDesktopNonTouch() ? 3200 : 2400;
}

/**
 * Compute a safe PDF.js render scale that fits `dims` into `targetW × targetH`,
 * optionally baking in known auto-crop zoom or post-zoom crispness while staying
 * strictly below the platform's GPU backing-store ceiling.
 */
export function computeSafeRenderScale(
  dims: { width: number; height: number },
  targetW: number,
  targetH: number,
  effectiveDpr: number,
  cropBounds?: ContentBounds | null,
  zoomBoost = 1,
): number {
  const safeW = Math.max(1, dims.width);
  const safeH = Math.max(1, dims.height);
  const baseScale = Math.min(targetW / safeW, targetH / safeH);
  const cropFactor =
    cropBounds && cropBounds.width > 0 && cropBounds.height > 0
      ? Math.min(1 / Math.max(cropBounds.width, cropBounds.height), 1.35)
      : 1;
  const desiredScale = baseScale * cropFactor * Math.max(1, zoomBoost);
  const maxBackingDim = getMaxCanvasBackingDim();
  const maxPageDim = Math.max(safeW, safeH);
  const maxAllowedScale = maxBackingDim / (maxPageDim * Math.max(1, effectiveDpr));
  return Math.min(Math.max(0.01, desiredScale), maxAllowedScale);
}

/**
 * Clear canvas pixels without collapsing its backing store dimensions.
 */
export function clearCanvasPixels(canvas: HTMLCanvasElement): void {
  if (canvas.width > 0 && canvas.height > 0) {
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }
}

/**
 * Set CSS layout dimensions on a rendered canvas to fit within `targetW × targetH`
 * (or divide by effective DPR when no explicit target box is supplied).
 */
export function applyCanvasSizing(
  canvas: HTMLCanvasElement,
  targetW?: number,
  targetH?: number,
): void {
  if (canvas.width <= 0 || canvas.height <= 0) return;
  if (targetW && targetH && targetW > 0 && targetH > 0) {
    const fitScale = Math.min(targetW / canvas.width, targetH / canvas.height);
    canvas.style.width = `${Math.round(canvas.width * fitScale)}px`;
    canvas.style.height = `${Math.round(canvas.height * fitScale)}px`;
    return;
  }
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  const effectiveDpr = Math.min(dpr, 2);
  canvas.style.width = `${Math.round(canvas.width / effectiveDpr)}px`;
  canvas.style.height = `${Math.round(canvas.height / effectiveDpr)}px`;
}

/**
 * Zero a canvas's GPU backing store (`width = 0; height = 0`) and reset inline sizing.
 * Essential on iPadOS WebKit to release IOSurface memory immediately.
 */
export function clearCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
  canvas.style.width = '';
  canvas.style.height = '';
}

/**
 * Return cached content bounds for `${pdfId}:${pageNum}`, or detect and cache them
 * when `autoCrop` is enabled.
 */
export function getOrDetectContentBounds(
  pdfId: string,
  pageNum: number,
  canvas: HTMLCanvasElement,
  autoCrop: boolean,
): ContentBounds | null {
  if (!autoCrop) return null;
  const key = `${pdfId}:${pageNum}`;
  if (contentBoundsCache.has(key)) {
    return contentBoundsCache.get(key) ?? null;
  }
  const bounds = detectContentBounds(canvas);
  if (contentBoundsCache.size >= MAX_CONTENT_BOUNDS_CACHE) {
    const oldestKey = contentBoundsCache.keys().next().value;
    if (oldestKey !== undefined) {
      contentBoundsCache.delete(oldestKey);
    }
  }
  contentBoundsCache.set(key, bounds);
  return bounds;
}

/**
 * Render a PDF page into an offscreen canvas and store it in `sharedPageCache`.
 * Always zeroes the ephemeral offscreen canvas on abort or error so WebKit
 * never leaks GPU backing stores.
 */
export async function renderPageToOffscreenAndCache(
  handle: PdfDocumentHandle,
  pageNum: number,
  scale: number,
  signal: AbortSignal,
  cacheKey: string,
): Promise<HTMLCanvasElement | null> {
  const offscreen = document.createElement('canvas');
  try {
    await handle.renderPage(pageNum, offscreen, { scale, signal, maxDpr: 2 });
    if (signal.aborted) {
      offscreen.width = 0;
      offscreen.height = 0;
      return null;
    }
    sharedPageCache.set(cacheKey, offscreen);
    return offscreen;
  } catch (err) {
    offscreen.width = 0;
    offscreen.height = 0;
    throw err;
  }
}

/**
 * Abortable delay helper for debouncing cross-PDF background prefetches so rapid
 * setlist stepping does not cold-open skipped PDFs.
 */
export function delayWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Detect PDF.js cancellation/eviction errors caused externally (e.g., LRU doc cache
 * eviction mid-render while the caller's AbortController is still active).
 */
export function isExternalPdfCancelError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' ||
      err.name === 'RenderingCancelledException' ||
      /worker was destroyed|transport destroyed/i.test(err.message))
  );
}
