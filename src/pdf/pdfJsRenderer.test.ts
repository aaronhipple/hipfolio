import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PdfJsDocumentHandle } from './pdfJsRenderer';
import type { PdfOutlineItem } from './types';

function countOutlineNodes(items: readonly PdfOutlineItem[]): number {
  let total = 0;
  for (const item of items) {
    total += 1 + countOutlineNodes(item.items);
  }
  return total;
}

function measureOutlineDepth(items: readonly PdfOutlineItem[]): number {
  if (items.length === 0) return 0;
  let max = 0;
  for (const item of items) {
    const d = 1 + measureOutlineDepth(item.items);
    if (d > max) max = d;
  }
  return max;
}

describe('PdfJsRenderer security hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caps outline recursion depth at MAX_OUTLINE_DEPTH (16)', async () => {
    interface RawNode {
      title: string;
      dest: number[];
      items: RawNode[];
    }

    // Build a 25-level deep chain
    let deepest: RawNode = { title: 'Level 25', dest: [24], items: [] };
    for (let i = 24; i >= 1; i--) {
      deepest = { title: `Level ${i}`, dest: [i - 1], items: [deepest] };
    }

    const mockDoc = {
      numPages: 30,
      getOutline: vi.fn().mockResolvedValue([deepest]),
    } as unknown as PDFDocumentProxy;

    const handle = new PdfJsDocumentHandle(mockDoc);
    const outline = await handle.getOutline();

    expect(measureOutlineDepth(outline)).toBe(16);
  });

  it('caps total outline nodes at MAX_OUTLINE_NODES (5,000)', async () => {
    // Build 6,000 sibling nodes across 6 parent items (1,000 children each)
    const rawOutline = Array.from({ length: 6 }, (_, pIdx) => ({
      title: `Parent ${pIdx}`,
      dest: [0],
      items: Array.from({ length: 1_000 }, (_, cIdx) => ({
        title: `Child ${pIdx}-${cIdx}`,
        dest: [0],
        items: [],
      })),
    }));

    const mockDoc = {
      numPages: 10,
      getOutline: vi.fn().mockResolvedValue(rawOutline),
    } as unknown as PDFDocumentProxy;

    const handle = new PdfJsDocumentHandle(mockDoc);
    const outline = await handle.getOutline();

    expect(countOutlineNodes(outline)).toBe(5_000);
  });
});
