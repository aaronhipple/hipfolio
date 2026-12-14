import { pdfJsRenderer } from './pdfJsRenderer';
import type { PdfDocumentHandle, PdfRenderer } from './types';

export { sharedPageCache } from './pageCache';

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
  ): Promise<PdfDocumentHandle> {
    const cached = this.get(pdfId);
    if (cached) {
      return cached;
    }

    const pending = this.inFlight.get(pdfId);
    if (pending) {
      return pending;
    }

    const openPromise = (async () => {
      try {
        const data = await loadBytesOrBlob();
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
        this.set(pdfId, handle);
        return handle;
      } finally {
        this.inFlight.delete(pdfId);
      }
    })();

    this.inFlight.set(pdfId, openPromise);
    return openPromise;
  }

  async getOrOpenBlob(
    pdfId: string,
    loadBlob: () => Promise<Blob | null | undefined>,
    fallbackLoadBytes?: () => Promise<Uint8Array | null | undefined>,
  ): Promise<PdfDocumentHandle> {
    return this.getOrOpen(pdfId, async () => {
      const blob = await loadBlob();
      if (blob) {
        return blob;
      }
      if (fallbackLoadBytes) {
        return fallbackLoadBytes();
      }
      return null;
    });
  }

  set(pdfId: string, handle: PdfDocumentHandle): void {
    if (this.cache.has(pdfId)) {
      const existing = this.cache.get(pdfId);
      this.cache.delete(pdfId);
      if (existing && existing !== handle) {
        void existing.dispose();
      }
    }

    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (evicted) {
        void evicted.dispose();
      }
    }

    this.cache.set(pdfId, handle);
  }

  async evict(pdfId: string): Promise<void> {
    const handle = this.cache.get(pdfId);
    if (handle) {
      this.cache.delete(pdfId);
      await handle.dispose();
    }
  }

  async clear(): Promise<void> {
    const handles = Array.from(this.cache.values());
    this.cache.clear();
    await Promise.all(handles.map((h) => h.dispose()));
  }
}

export const sharedDocCache = new DocHandleCache(2);
