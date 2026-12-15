/**
 * Helper to build standard cache keys: `${pdfId}:${pageNumber}:${widthBucket}`
 */
export function createPageCacheKey(
  pdfId: string,
  pageNumber: number,
  widthBucket: number | string,
): string {
  return `${pdfId}:${pageNumber}:${widthBucket}`;
}

export interface PageCacheOptions {
  /**
   * Maximum number of rendered canvas elements to keep in memory.
   * Defaults to 4 to protect iPadOS Safari GPU backing store memory caps.
   */
  maxEntries?: number;
}

/**
 * iPad-safe LRU cache for rendered HTMLCanvasElements.
 *
 * CRITICAL iPadOS Safari rule:
 * Canvas elements retain their WebKit GPU backing store memory even when unmounted.
 * On eviction or clear(), canvas.width and canvas.height MUST be explicitly set to 0
 * to immediately release GPU backing memory.
 */
export class PageCache {
  readonly maxEntries: number;
  private readonly cache = new Map<string, HTMLCanvasElement>();

  constructor(options?: PageCacheOptions | number) {
    if (typeof options === 'number') {
      this.maxEntries = Math.max(0, options);
    } else {
      this.maxEntries = Math.max(0, options?.maxEntries ?? 4);
    }
  }

  /**
   * Helper method to generate standard cache keys.
   */
  static createKey(pdfId: string, pageNumber: number, widthBucket: number | string): string {
    return createPageCacheKey(pdfId, pageNumber, widthBucket);
  }

  /**
   * Current number of cached canvas entries.
   */
  get size(): number {
    return this.cache.size;
  }

  /**
   * Checks if a key exists in cache without updating its LRU position.
   */
  has(key: string): boolean {
    return this.cache.has(key);
  }

  /**
   * Retrieves a cached canvas, promoting it to the most-recently-used position.
   */
  get(key: string): HTMLCanvasElement | undefined {
    const canvas = this.cache.get(key);
    if (canvas === undefined) {
      return undefined;
    }
    // Refresh LRU order: delete and re-insert at end
    this.cache.delete(key);
    this.cache.set(key, canvas);
    return canvas;
  }

  /**
   * Stores a canvas in the cache. Evicts the least-recently-used entry if capacity is exceeded.
   * Evicted canvases immediately have their dimensions zeroed out.
   */
  set(key: string, canvas: HTMLCanvasElement): void {
    if (this.maxEntries <= 0) {
      this.releaseCanvas(canvas);
      return;
    }

    const existing = this.cache.get(key);
    if (existing) {
      this.cache.delete(key);
      if (existing !== canvas) {
        this.releaseCanvas(existing);
      }
    }

    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const evicted = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (evicted) {
        this.releaseCanvas(evicted);
      }
    }

    this.cache.set(key, canvas);
  }

  /**
   * Evicts all entries whose keys start with the given prefix (typically `pdfId` or `${pdfId}:`).
   * Explicitly zeros out dimensions on all evicted canvases.
   */
  evictByPrefix(pdfId: string): void {
    for (const [key, canvas] of Array.from(this.cache.entries())) {
      if (key.startsWith(pdfId)) {
        this.cache.delete(key);
        this.releaseCanvas(canvas);
      }
    }
  }

  /**
   * Evicts all entries from the cache, zeroing out dimensions on all canvas elements.
   */
  clear(): void {
    for (const canvas of this.cache.values()) {
      this.releaseCanvas(canvas);
    }
    this.cache.clear();
  }

  /**
   * iPadOS Safari memory safeguard: zeroing dimensions releases the GPU backing store.
   */
  private releaseCanvas(canvas: HTMLCanvasElement): void {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Detect genuine non-touch desktop browsers (excluding iPads with Magic Keyboard / trackpad,
 * which match `(pointer: fine) and (hover: hover)` while still enforcing Safari's strict
 * iPadOS GPU canvas backing-store ceiling).
 */
export function isDesktopNonTouch(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  const hasFinePrimary = window.matchMedia('(pointer: fine) and (hover: hover)').matches;
  if (!hasFinePrimary) {
    return false;
  }
  const hasAnyCoarsePointer = window.matchMedia('(any-pointer: coarse)').matches;
  const maxTouchPoints = typeof navigator !== 'undefined' ? (navigator.maxTouchPoints ?? 0) : 0;
  return !hasAnyCoarsePointer && maxTouchPoints === 0;
}

/**
 * Choose an iPad-safe LRU capacity:
 * - Touch devices (including iPad with Magic Keyboard / trackpad): 6 pages (prev + current + next 2-page spread),
 *   staying well under iPadOS Safari's GPU canvas backing store ceiling.
 * - Non-touch desktop browsers: 12 pages to eliminate re-render thrash while scrubbing.
 */
function resolveSharedPageCacheCapacity(): number {
  return isDesktopNonTouch() ? 12 : 6;
}

/**
 * Shared iPad-safe LRU page cache.
 * Explicitly zeroes canvas.width = 0 and canvas.height = 0 on eviction.
 */
export const sharedPageCache = new PageCache(resolveSharedPageCacheCapacity());
