/**
 * Single item in a PDF's table of contents / document outline.
 */
export interface PdfOutlineItem {
  title: string;
  pageNumber: number | null;
  items: PdfOutlineItem[];
}

/**
 * Dimensions (in PDF points, 72 pt/inch) of an unscaled PDF page.
 */
export interface PdfPageDimensions {
  width: number;
  height: number;
}

/**
 * Options for rendering a PDF page onto an HTMLCanvasElement.
 */
export interface RenderPageOptions {
  /**
   * Target CSS display scale (1.0 = original PDF points).
   */
  scale: number;
  /**
   * Maximum devicePixelRatio to cap rendering at (defaults to 2 to protect iPadOS Safari GPU memory).
   */
  maxDpr?: number;
  /**
   * Optional AbortSignal to cancel in-flight rendering.
   */
  signal?: AbortSignal;
}

/**
 * Handle to an open PDF document, providing metadata and page-rendering operations.
 */
export interface PdfDocumentHandle {
  /**
   * Total number of pages in the document.
   */
  readonly pageCount: number;

  /**
   * Retrieves the unscaled dimensions of a 1-indexed page.
   */
  getPageDimensions(pageNumber: number): Promise<PdfPageDimensions>;

  /**
   * Renders a 1-indexed page onto the provided canvas, observing DPR caps and cancellation.
   */
  renderPage(
    pageNumber: number,
    canvas: HTMLCanvasElement,
    options: RenderPageOptions,
  ): Promise<void>;

  /**
   * Extracts the hierarchical document outline (bookmarks / table of contents), if present.
   */
  getOutline(): Promise<PdfOutlineItem[]>;

  /**
   * Releases worker and document resources.
   */
  dispose(): Promise<void>;
}

/**
 * Pluggable PDF renderer interface allowing alternate backends (e.g. PDF.js, PDFium WASM, native).
 */
export interface PdfRenderer {
  readonly name: string;
  openDocument(bytes: Uint8Array): Promise<PdfDocumentHandle>;
  openBlob?(blob: Blob): Promise<PdfDocumentHandle>;
}
