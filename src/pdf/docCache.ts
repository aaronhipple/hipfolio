import { isDesktopNonTouch, sharedPageCache } from './pageCache';
import { pdfJsRenderer } from './pdfJsRenderer';
import type { PdfDocumentHandle, PdfRenderer } from './types';

export { sharedPageCache };

/**
 * Tiny LRU cache for parsed PDF document handles (max 2 by default).
 * Keyed by SHA-256 pdfId. Evicted handles immediately call handle.dispose()
 * to release WebKit / PDF.js worker document instances and underlying memory.
 */
export class DocHandleCache {
  readonly maxEntries: number;
  private readonly renderer: PdfRenderer;
  private readonly cache = new Map<string, PdfDocumentHandle>();
  private readonly inFlight = new Map<string, Promise<PdfDocumentHandle>>();
  private generation = 0;
  private readonly keyGeneration = new Map<string, number>();

  constructor(maxEntries = 2, renderer: PdfRenderer = pdfJsRenderer) {
    this.maxEntries = Math.max(1, maxEntries);
    this.renderer = renderer;
  }

  get size(): number {
    return this.cache.size;
  }

  has(pdfId: string): boolean {
    return this.cache.has(pdfId);
  }

  get(pdfId: string): PdfDocumentHandle | undefined {
    const handle = this.cache.get(pdfId);
    if (handle) {
      // Promote to MRU
      this.cache.delete(pdfId);
      this.cache.set(pdfId, handle);
    }
    return handle;
  }

  async getOrOpen(
    pdfId: string,
    loadBytesOrBlob: () => Promise<Blob | Uint8Array | null | undefined>,
    signal?: AbortSignal,
  ): Promise<PdfDocumentHandle> {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('PDF document open aborted', 'AbortError');
    }

    const cached = this.get(pdfId);
    if (cached) {
      return cached;
    }

    const pending = this.inFlight.get(pdfId);
    if (pending) {
      return pending;
    }

    const clearGen = this.generation;
    const keyGen = this.keyGeneration.get(pdfId) ?? 0;

    const openPromise = (async () => {
      const data = await loadBytesOrBlob();
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('PDF document open aborted', 'AbortError');
      }
      if (!data) {
        throw new Error(`PDF scan file not found in storage: ${pdfId}`);
      }
      let handle: PdfDocumentHandle;
      if (data instanceof Blob && typeof this.renderer.openBlob === 'function') {
        try {
          handle = await this.renderer.openBlob(data);
        } catch {
          const buffer = await data.arrayBuffer();
          handle = await this.renderer.openDocument(new Uint8Array(buffer));
        }
      } else if (data instanceof Blob) {
        const buffer = await data.arrayBuffer();
        handle = await this.renderer.openDocument(new Uint8Array(buffer));
      } else {
        handle = await this.renderer.openDocument(data);
      }

      if (
        signal?.aborted ||
        this.generation !== clearGen ||
        (this.keyGeneration.get(pdfId) ?? 0) !== keyGen
      ) {
        void handle.dispose().catch(() => {});
        throw signal?.aborted
          ? (signal.reason ?? new DOMException('PDF document open aborted', 'AbortError'))
          : new Error(`PDF document open was invalidated before completion: ${pdfId}`);
      }

      this.set(pdfId, handle);
      return handle;
    })();

    const trackedPromise = openPromise.finally(() => {
      if (this.inFlight.get(pdfId) === trackedPromise) {
        this.inFlight.delete(pdfId);
      }
    });

    this.inFlight.set(pdfId, trackedPromise);
    return trackedPromise;
  }

  async getOrOpenBlob(
    pdfId: string,
    loadBlob: () => Promise<Blob | null | undefined>,
    fallbackLoadBytes?: () => Promise<Uint8Array | null | undefined>,
    signal?: AbortSignal,
  ): Promise<PdfDocumentHandle> {
    return this.getOrOpen(
      pdfId,
      async () => {
        const blob = await loadBlob();
        if (blob) {
          return blob;
        }
        if (fallbackLoadBytes) {
          return fallbackLoadBytes();
        }
        return null;
      },
      signal,
    );
  }

  set(pdfId: string, handle: PdfDocumentHandle): void {
    if (this.cache.has(pdfId)) {
      const existing = this.cache.get(pdfId);
      this.cache.delete(pdfId);
      if (existing && existing !== handle) {
        void existing.dispose().catch(() => {});
      }
    }

    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (evicted) {
        void evicted.dispose().catch(() => {});
      }
    }

    this.cache.set(pdfId, handle);
  }

  async evict(pdfId: string): Promise<void> {
    this.keyGeneration.set(pdfId, (this.keyGeneration.get(pdfId) ?? 0) + 1);
    this.inFlight.delete(pdfId);
    const handle = this.cache.get(pdfId);
    if (handle) {
      this.cache.delete(pdfId);
      await handle.dispose().catch(() => {});
    }
  }

  async clear(): Promise<void> {
    this.generation++;
    this.keyGeneration.clear();
    this.inFlight.clear();
    const handles = Array.from(this.cache.values());
    this.cache.clear();
    await Promise.all(handles.map((h) => h.dispose().catch(() => {})));
  }
}

export const sharedDocCache = new DocHandleCache(isDesktopNonTouch() ? 6 : 4);
