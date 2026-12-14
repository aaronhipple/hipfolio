import { describe, expect, it, vi } from 'vitest';
import { DocHandleCache } from './docCache';
import type { PdfDocumentHandle, PdfRenderer } from './types';

function createMockHandle(_id: string): PdfDocumentHandle & { disposed: boolean } {
  return {
    pageCount: 10,
    disposed: false,
    async getPageDimensions() {
      return { width: 600, height: 800 };
    },
    async renderPage() {},
    async getOutline() {
      return [];
    },
    async dispose() {
      this.disposed = true;
    },
  };
}

describe('DocHandleCache', () => {
  it('opens and caches document handles up to maxEntries', async () => {
    const handles: Record<string, ReturnType<typeof createMockHandle>> = {};
    const mockRenderer: PdfRenderer = {
      name: 'mock',
      openDocument: vi.fn(async (bytes: Uint8Array) => {
        const id = new TextDecoder().decode(bytes);
        const h = createMockHandle(id);
        handles[id] = h;
        return h;
      }),
    };

    const cache = new DocHandleCache(2, mockRenderer);

    const h1 = await cache.getOrOpen('doc1', async () => new TextEncoder().encode('doc1'));
    expect(cache.size).toBe(1);
    expect(cache.has('doc1')).toBe(true);

    // Second call should return cached handle without calling openDocument
    const h1Again = await cache.getOrOpen('doc1', async () => new TextEncoder().encode('doc1'));
    expect(h1Again).toBe(h1);
    expect(mockRenderer.openDocument).toHaveBeenCalledTimes(1);

    // Open second document
    await cache.getOrOpen('doc2', async () => new TextEncoder().encode('doc2'));
    expect(cache.size).toBe(2);
    expect(mockRenderer.openDocument).toHaveBeenCalledTimes(2);

    // Open 3rd document: should evict doc1 (LRU)
    await cache.getOrOpen('doc3', async () => new TextEncoder().encode('doc3'));
    expect(cache.size).toBe(2);
    expect(cache.has('doc1')).toBe(false);
    expect(cache.has('doc2')).toBe(true);
    expect(cache.has('doc3')).toBe(true);

    // Verify evicted doc1 had dispose() called
    expect(handles.doc1?.disposed).toBe(true);
    expect(handles.doc2?.disposed).toBe(false);
    expect(handles.doc3?.disposed).toBe(false);
  });

  it('deduplicates concurrent getOrOpen calls for the same pdfId', async () => {
    const mockRenderer: PdfRenderer = {
      name: 'mock',
      openDocument: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return createMockHandle('concurrent');
      }),
    };

    const cache = new DocHandleCache(2, mockRenderer);
    const p1 = cache.getOrOpen('concurrent-id', async () => new Uint8Array([1]));
    const p2 = cache.getOrOpen('concurrent-id', async () => new Uint8Array([1]));

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(mockRenderer.openDocument).toHaveBeenCalledTimes(1);
  });

  it('updates LRU order on get() so recently accessed items are not evicted', async () => {
    const handles: Record<string, ReturnType<typeof createMockHandle>> = {};
    const mockRenderer: PdfRenderer = {
      name: 'mock',
      openDocument: vi.fn(async (bytes: Uint8Array) => {
        const id = new TextDecoder().decode(bytes);
        const h = createMockHandle(id);
        handles[id] = h;
        return h;
      }),
    };

    const cache = new DocHandleCache(2, mockRenderer);
    await cache.getOrOpen('doc1', async () => new TextEncoder().encode('doc1'));
    await cache.getOrOpen('doc2', async () => new TextEncoder().encode('doc2'));

    // Access doc1 to promote to MRU
    cache.get('doc1');

    // Add doc3: should evict doc2
    await cache.getOrOpen('doc3', async () => new TextEncoder().encode('doc3'));

    expect(cache.has('doc1')).toBe(true);
    expect(cache.has('doc2')).toBe(false);
    expect(cache.has('doc3')).toBe(true);
    expect(handles.doc2?.disposed).toBe(true);
    expect(handles.doc1?.disposed).toBe(false);
  });

  it('evict(pdfId) deletes and disposes the target document', async () => {
    const handle = createMockHandle('docX');
    const mockRenderer: PdfRenderer = {
      name: 'mock',
      openDocument: vi.fn(async () => handle),
    };

    const cache = new DocHandleCache(2, mockRenderer);
    await cache.getOrOpen('docX', async () => new Uint8Array([1]));

    expect(cache.has('docX')).toBe(true);
    await cache.evict('docX');

    expect(cache.has('docX')).toBe(false);
    expect(handle.disposed).toBe(true);
  });

  it('clear() deletes and disposes all cached documents', async () => {
    const h1 = createMockHandle('d1');
    const h2 = createMockHandle('d2');
    let call = 0;
    const mockRenderer: PdfRenderer = {
      name: 'mock',
      openDocument: vi.fn(async () => (call++ === 0 ? h1 : h2)),
    };

    const cache = new DocHandleCache(2, mockRenderer);
    await cache.getOrOpen('d1', async () => new Uint8Array([1]));
    await cache.getOrOpen('d2', async () => new Uint8Array([2]));

    await cache.clear();
    expect(cache.size).toBe(0);
    expect(h1.disposed).toBe(true);
    expect(h2.disposed).toBe(true);
  });
});
