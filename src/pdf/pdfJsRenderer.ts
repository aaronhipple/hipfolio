import type { PDFDataRangeTransport, PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { loadPdfJs } from './pdfJsLoader';
import type {
  PdfDocumentHandle,
  PdfOutlineItem,
  PdfPageDimensions,
  PdfRenderer,
  RenderPageOptions,
} from './types';

type DocumentRef = Parameters<PDFDocumentProxy['getPageIndex']>[0];

const MAX_OUTLINE_DEPTH = 16;
const MAX_OUTLINE_NODES = 5_000;

/**
 * Raw outline node returned by pdfjs-dist's doc.getOutline().
 */
interface RawOutlineItem {
  title?: string;
  dest?: string | unknown[] | null;
  items?: RawOutlineItem[];
  [key: string]: unknown;
}

export class PdfJsDocumentHandle implements PdfDocumentHandle {
  private doc: PDFDocumentProxy | null;
  private isDisposed = false;
  private readonly activeRenderTasks = new Set<{ cancel(): void }>();
  private readonly pageDimensionsCache = new Map<number, PdfPageDimensions>();

  constructor(doc: PDFDocumentProxy) {
    this.doc = doc;
  }

  get pageCount(): number {
    return this.getActiveDoc().numPages;
  }

  async getPageDimensions(pageNumber: number): Promise<PdfPageDimensions> {
    const doc = this.getActiveDoc();
    this.assertValidPageNumber(pageNumber);

    const cached = this.pageDimensionsCache.get(pageNumber);
    if (cached) {
      return cached;
    }

    const page = await doc.getPage(pageNumber);
    try {
      const viewport = page.getViewport({ scale: 1.0 });
      const dims: PdfPageDimensions = {
        width: viewport.width,
        height: viewport.height,
      };
      if (!this.isDisposed) {
        this.pageDimensionsCache.set(pageNumber, dims);
      }
      return dims;
    } finally {
      page.cleanup();
    }
  }

  async renderPage(
    pageNumber: number,
    canvas: HTMLCanvasElement,
    options: RenderPageOptions,
  ): Promise<void> {
    const doc = this.getActiveDoc();
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('Rendering cancelled', 'AbortError');
    }

    this.assertValidPageNumber(pageNumber);

    const page = await doc.getPage(pageNumber);

    if (this.isDisposed || options.signal?.aborted) {
      page.cleanup();
      throw options.signal?.reason ?? new DOMException('Rendering cancelled', 'AbortError');
    }

    // iPadOS Safari memory rule: Cap devicePixelRatio at options.maxDpr ?? 2
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const maxDpr = options.maxDpr ?? 2;
    const effectiveDpr = Math.min(dpr, maxDpr);

    const viewport = page.getViewport({ scale: options.scale * effectiveDpr });

    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
      throw new Error('Failed to acquire 2D rendering context for canvas');
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const renderTask = page.render({
      canvas,
      canvasContext: ctx,
      viewport,
    });
    this.activeRenderTasks.add(renderTask);

    let onAbort: (() => void) | undefined;
    if (options.signal) {
      onAbort = () => {
        renderTask.cancel();
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      await renderTask.promise;
    } catch (err: unknown) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new DOMException('Rendering cancelled', 'AbortError');
      }
      canvas.width = 0;
      canvas.height = 0;
      throw err;
    } finally {
      this.activeRenderTasks.delete(renderTask);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
      page.cleanup();
    }
  }

  async getOutline(): Promise<PdfOutlineItem[]> {
    const doc = this.getActiveDoc();
    const rawOutline = (await doc.getOutline()) as RawOutlineItem[] | null;
    if (!rawOutline || !Array.isArray(rawOutline) || rawOutline.length === 0) {
      return [];
    }
    return this.parseOutlineItems(doc, rawOutline);
  }

  async dispose(): Promise<void> {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    for (const task of this.activeRenderTasks) {
      try {
        task.cancel();
      } catch {
        // Ignore cancellation errors on already-completed tasks
      }
    }
    this.activeRenderTasks.clear();
    this.pageDimensionsCache.clear();
    if (this.doc) {
      const docToDestroy = this.doc;
      this.doc = null;
      await docToDestroy.loadingTask.destroy();
    }
  }

  private getActiveDoc(): PDFDocumentProxy {
    if (this.isDisposed || !this.doc) {
      throw new Error('PdfDocumentHandle has been disposed');
    }
    return this.doc;
  }

  private assertValidPageNumber(pageNumber: number): void {
    const doc = this.getActiveDoc();
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > doc.numPages) {
      throw new RangeError(
        `Page number ${pageNumber} is out of bounds (valid range: 1..${doc.numPages})`,
      );
    }
  }

  private async parseOutlineItems(
    doc: PDFDocumentProxy,
    rawItems: readonly RawOutlineItem[],
    depth = 0,
    state: { count: number } = { count: 0 },
  ): Promise<PdfOutlineItem[]> {
    if (depth >= MAX_OUTLINE_DEPTH || state.count >= MAX_OUTLINE_NODES) {
      return [];
    }

    const itemsToProcess: RawOutlineItem[] = [];
    for (const item of rawItems) {
      if (state.count >= MAX_OUTLINE_NODES) break;
      state.count += 1;
      itemsToProcess.push(item);
    }

    return Promise.all(
      itemsToProcess.map(async (rawItem) => {
        let pageNumber: number | null = null;
        try {
          let dest = rawItem.dest;
          if (typeof dest === 'string') {
            dest = await doc.getDestination(dest);
          }
          if (Array.isArray(dest) && dest.length > 0) {
            const destRef = dest[0];
            if (typeof destRef === 'object' && destRef !== null) {
              const pageIndex = await doc.getPageIndex(destRef as DocumentRef);
              if (typeof pageIndex === 'number' && !Number.isNaN(pageIndex) && pageIndex >= 0) {
                pageNumber = pageIndex + 1;
              }
            } else if (typeof destRef === 'number' && !Number.isNaN(destRef) && destRef >= 0) {
              pageNumber = destRef + 1;
            }
          }
        } catch {
          pageNumber = null;
        }

        const childItems =
          Array.isArray(rawItem.items) &&
          rawItem.items.length > 0 &&
          depth + 1 < MAX_OUTLINE_DEPTH &&
          state.count < MAX_OUTLINE_NODES
            ? await this.parseOutlineItems(doc, rawItem.items, depth + 1, state)
            : [];

        return {
          title: typeof rawItem.title === 'string' ? rawItem.title : '',
          pageNumber,
          items: childItems,
        };
      }),
    );
  }
}

type RangeTransportConstructor = typeof PDFDataRangeTransport;

interface AbortableRangeTransport extends PDFDataRangeTransport {
  abort(): void;
}

let CachedBlobRangeTransport:
  | (new (
      blob: Blob,
      onReadError?: (err: unknown) => void,
    ) => AbortableRangeTransport)
  | null = null;

function createBlobRangeTransport(
  RangeTransportBase: RangeTransportConstructor,
  blob: Blob,
  onReadError?: (err: unknown) => void,
): AbortableRangeTransport {
  if (!CachedBlobRangeTransport) {
    CachedBlobRangeTransport = class BlobRangeTransport extends RangeTransportBase {
      private blob: Blob;
      private isAborted = false;
      private onReadError?: (err: unknown) => void;

      constructor(targetBlob: Blob, readErrorCb?: (err: unknown) => void) {
        super(targetBlob.size, null);
        this.blob = targetBlob;
        this.onReadError = readErrorCb;
      }

      override requestDataRange(begin: number, end: number): void {
        if (this.isAborted) {
          return;
        }
        this.blob
          .slice(begin, end)
          .arrayBuffer()
          .then((buf) => {
            if (!this.isAborted) {
              this.onDataRange(begin, new Uint8Array(buf));
            }
          })
          .catch((err: unknown) => {
            if (this.isAborted) {
              return;
            }
            console.error('BlobRangeTransport failed to read data range:', err);
            this.abort();
            this.onReadError?.(err);
          });
      }

      override abort(): void {
        this.isAborted = true;
        super.abort();
      }
    };
  }
  return new CachedBlobRangeTransport(blob, onReadError);
}

function getPdfJsWasmUrl(): string {
  const base = import.meta.env?.BASE_URL ?? '/';
  return `${base.endsWith('/') ? base : `${base}/`}pdfjs-wasm/`;
}

export class PdfJsRenderer implements PdfRenderer {
  readonly name = 'pdfjs';

  async openDocument(bytes: Uint8Array): Promise<PdfDocumentHandle> {
    const { getDocument } = await loadPdfJs();
    // Copy bytes slice so worker transfer does not detach caller's Uint8Array
    const data = bytes.slice();
    const loadingTask = getDocument({
      data,
      wasmUrl: getPdfJsWasmUrl(),
    });
    try {
      const doc = await loadingTask.promise;
      return new PdfJsDocumentHandle(doc);
    } catch (err) {
      await loadingTask.destroy().catch(() => {});
      throw err;
    }
  }

  async openBlob(blob: Blob): Promise<PdfDocumentHandle> {
    const { getDocument, PDFDataRangeTransport: RangeTransportBase } = await loadPdfJs();
    let loadingTask: ReturnType<typeof getDocument> | null = null;
    const transport = createBlobRangeTransport(RangeTransportBase, blob, () => {
      if (loadingTask) {
        void loadingTask.destroy().catch(() => {});
      }
    });
    loadingTask = getDocument({
      range: transport,
      length: blob.size,
      disableAutoFetch: true,
      disableStream: false,
      wasmUrl: getPdfJsWasmUrl(),
    } as Parameters<typeof getDocument>[0] & { length?: number });

    try {
      const doc = await loadingTask.promise;
      return new PdfJsDocumentHandle(doc);
    } catch (err) {
      transport.abort();
      await loadingTask.destroy().catch(() => {});
      throw err;
    }
  }
}

export function createPdfJsRenderer(): PdfRenderer {
  return new PdfJsRenderer();
}

export const pdfJsRenderer: PdfRenderer = createPdfJsRenderer();
