import { strToU8, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { sha256Hex } from '../storage/hash';

const STREAM_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB

export interface PdfPageExtractRequest {
  pdfId: string;
  filename: string;
  zeroBasedPages: number[];
}

export interface ExtractGigPagesInput {
  title: string;
  keywords?: string[];
  sourceBlobs: Array<{ pdfId: string; blob: Blob }>;
  requests: PdfPageExtractRequest[];
}

export interface ExtractGigPagesOutput {
  pdfBytes: Uint8Array;
  sha256: string;
  pageCount: number;
  /** Output 1-based [startPage, endPage] range for each input request (null if skipped). */
  ranges: Array<{ startPage: number; endPage: number } | null>;
}

/**
 * Extracts only the requested pages from one or more source PDFs into a single compact PDF,
 * computes its SHA-256 hash, and returns the 1-based output page range for each request.
 * Pure & worker-safe (no DOM or Dexie access).
 */
export async function extractGigPagesToPdf(
  input: ExtractGigPagesInput,
  onProgress?: (message: string) => void,
): Promise<ExtractGigPagesOutput> {
  const { PDFDocument } = await import('pdf-lib');
  const outDoc = await PDFDocument.create();
  outDoc.setTitle(input.title || 'Setlist');
  outDoc.setCreator('HipFolio');
  if (input.keywords && input.keywords.length > 0) {
    outDoc.setKeywords(input.keywords);
  }

  const blobByPdfId = new Map<string, Blob>(input.sourceBlobs.map((s) => [s.pdfId, s.blob]));
  const loadedDocs = new Map<string, Awaited<ReturnType<typeof PDFDocument.load>>>();
  const ranges: Array<{ startPage: number; endPage: number } | null> = [];
  let currentOutPage = 1;

  for (const req of input.requests) {
    let srcDoc = loadedDocs.get(req.pdfId);
    if (!srcDoc) {
      const srcBlob = blobByPdfId.get(req.pdfId);
      if (!srcBlob) {
        ranges.push(null);
        continue;
      }
      onProgress?.(`Extracting pages from ${req.filename}…`);
      const srcBytes = new Uint8Array(await srcBlob.arrayBuffer());
      srcDoc = await PDFDocument.load(srcBytes, { ignoreEncryption: true });
      loadedDocs.set(req.pdfId, srcDoc);
    }

    const pageCount = srcDoc.getPageCount();
    const valid = req.zeroBasedPages.filter((p) => p >= 0 && p < pageCount);
    if (valid.length === 0) {
      ranges.push(null);
      continue;
    }

    const copied = await outDoc.copyPages(srcDoc, valid);
    for (const page of copied) {
      outDoc.addPage(page);
    }

    const startPage = currentOutPage;
    const endPage = currentOutPage + copied.length - 1;
    currentOutPage = endPage + 1;
    ranges.push({ startPage, endPage });
  }

  if (outDoc.getPageCount() === 0) {
    return {
      pdfBytes: new Uint8Array(0),
      sha256: '',
      pageCount: 0,
      ranges,
    };
  }

  onProgress?.('Saving compact gig PDF…');
  const pdfBytes = await outDoc.save();
  const sha256 = await sha256Hex(pdfBytes);

  return {
    pdfBytes,
    sha256,
    pageCount: outDoc.getPageCount(),
    ranges,
  };
}

export interface ZipBlobEntry {
  /** Path inside the ZIP archive, e.g. `blobs/<sha256>.bin`. */
  path: string;
  blob: Blob;
}

/**
 * Streams `manifest.json` (DEFLATE) + binary blob entries (STORE, 2 MB chunks)
 * into a single `.gigbundle` ZIP `Blob`. Pure & worker-safe.
 */
export async function buildZipFromBlobs(
  manifestJson: string,
  entries: ZipBlobEntry[],
  onProgress?: (message: string) => void,
): Promise<Blob> {
  const zipChunks: Uint8Array[] = [];
  let resolveZip!: () => void;
  let rejectZip!: (err: Error) => void;
  const zipDone = new Promise<void>((res, rej) => {
    resolveZip = res;
    rejectZip = rej;
  });

  const zipper = new Zip((err, chunk, final) => {
    if (err) {
      rejectZip(err);
      return;
    }
    if (chunk && chunk.byteLength > 0) {
      zipChunks.push(chunk);
    }
    if (final) {
      resolveZip();
    }
  });

  const manifestEntry = new ZipDeflate('manifest.json', { level: 6 });
  zipper.add(manifestEntry);
  manifestEntry.push(strToU8(manifestJson), true);

  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (entries.length > 1) {
      onProgress?.(`Packaging file ${i + 1} of ${entries.length}…`);
    }
    const zipEntry = new ZipPassThrough(item.path);
    zipper.add(zipEntry);
    const total = item.blob.size;
    for (let offset = 0; offset < total; offset += STREAM_CHUNK_SIZE) {
      const slice = item.blob.slice(offset, Math.min(offset + STREAM_CHUNK_SIZE, total));
      const buf = await slice.arrayBuffer();
      zipEntry.push(new Uint8Array(buf), false);
    }
    zipEntry.push(new Uint8Array(0), true);
  }

  zipper.end();
  await zipDone;

  return new Blob(zipChunks as BlobPart[], { type: 'application/octet-stream' });
}
