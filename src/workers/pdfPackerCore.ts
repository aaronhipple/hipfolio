import type { PDFPage } from 'pdf-lib';
import { sha256Hex } from '../storage/hash';

const STREAM_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB
const ZIP32_LIMIT = 0xffffffff;
const ZIP16_LIMIT = 0xffff;
const UTF8_FLAG = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const UTF8_ENCODER = new TextEncoder();

function encodeUtf8(str: string): Uint8Array {
  return UTF8_ENCODER.encode(str);
}

async function deflateRawOrStore(
  rawBytes: Uint8Array,
): Promise<{ data: Uint8Array; method: number }> {
  if (typeof CompressionStream !== 'function') {
    return { data: rawBytes, method: METHOD_STORE };
  }

  try {
    const cs = new CompressionStream('deflate-raw');
    const input = new Uint8Array(rawBytes);
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();

    const writePromise = writer.write(input).then(() => writer.close());
    const chunks: Uint8Array[] = [];
    let totalLength = 0;

    const readPromise = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          totalLength += value.byteLength;
        }
      }
    })();

    await Promise.all([writePromise, readPromise]);

    const compressed = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      compressed.set(chunk, offset);
      offset += chunk.byteLength;
    }

    if (compressed.byteLength < rawBytes.byteLength) {
      return { data: compressed, method: METHOD_DEFLATE };
    }
    return { data: rawBytes, method: METHOD_STORE };
  } catch {
    return { data: rawBytes, method: METHOD_STORE };
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, bytes: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

function computeCrc32Bytes(bytes: Uint8Array): number {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

async function computeBlobCrc32(blob: Blob): Promise<number> {
  let crc = 0xffffffff;
  const total = blob.size;
  for (let offset = 0; offset < total; offset += STREAM_CHUNK_SIZE) {
    const slice = blob.slice(offset, Math.min(offset + STREAM_CHUNK_SIZE, total));
    const buf = await slice.arrayBuffer();
    crc = crc32Update(crc, new Uint8Array(buf));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, date.getFullYear()) - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function setUint64LE(view: DataView, offset: number, value: number): void {
  const low = value >>> 0;
  const high = Math.floor(value / 0x100000000) >>> 0;
  view.setUint32(offset, low, true);
  view.setUint32(offset + 4, high, true);
}

interface ZipCentralEntryMeta {
  filenameBytes: Uint8Array;
  compressionMethod: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function buildLocalFileHeader(meta: ZipCentralEntryMeta): Uint8Array {
  const needsZip64Sizes =
    meta.uncompressedSize >= ZIP32_LIMIT || meta.compressedSize >= ZIP32_LIMIT;
  const extraLen = needsZip64Sizes ? 20 : 0;
  const versionNeeded = needsZip64Sizes ? 45 : 20;
  const header = new Uint8Array(30 + meta.filenameBytes.length + extraLen);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, versionNeeded, true);
  view.setUint16(6, UTF8_FLAG, true);
  view.setUint16(8, meta.compressionMethod, true);
  view.setUint16(10, meta.dosTime, true);
  view.setUint16(12, meta.dosDate, true);
  view.setUint32(14, meta.crc32, true);
  view.setUint32(18, needsZip64Sizes ? ZIP32_LIMIT : meta.compressedSize, true);
  view.setUint32(22, needsZip64Sizes ? ZIP32_LIMIT : meta.uncompressedSize, true);
  view.setUint16(26, meta.filenameBytes.length, true);
  view.setUint16(28, extraLen, true);

  header.set(meta.filenameBytes, 30);

  if (needsZip64Sizes) {
    const extraOffset = 30 + meta.filenameBytes.length;
    view.setUint16(extraOffset, 0x0001, true);
    view.setUint16(extraOffset + 2, 16, true);
    setUint64LE(view, extraOffset + 4, meta.uncompressedSize);
    setUint64LE(view, extraOffset + 12, meta.compressedSize);
  }

  return header;
}

function buildCentralDirectoryHeader(meta: ZipCentralEntryMeta): Uint8Array {
  const needUncompressed64 = meta.uncompressedSize >= ZIP32_LIMIT;
  const needCompressed64 = meta.compressedSize >= ZIP32_LIMIT;
  const needOffset64 = meta.localHeaderOffset >= ZIP32_LIMIT;
  const needsZip64Entry = needUncompressed64 || needCompressed64 || needOffset64;

  const extraDataLen =
    (needUncompressed64 ? 8 : 0) + (needCompressed64 ? 8 : 0) + (needOffset64 ? 8 : 0);
  const extraLen = extraDataLen > 0 ? 4 + extraDataLen : 0;
  const versionNeeded = needsZip64Entry ? 45 : 20;
  const versionMadeBy = needsZip64Entry ? 45 : 20;

  const header = new Uint8Array(46 + meta.filenameBytes.length + extraLen);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, versionMadeBy, true);
  view.setUint16(6, versionNeeded, true);
  view.setUint16(8, UTF8_FLAG, true);
  view.setUint16(10, meta.compressionMethod, true);
  view.setUint16(12, meta.dosTime, true);
  view.setUint16(14, meta.dosDate, true);
  view.setUint32(16, meta.crc32, true);
  view.setUint32(20, needCompressed64 ? ZIP32_LIMIT : meta.compressedSize, true);
  view.setUint32(24, needUncompressed64 ? ZIP32_LIMIT : meta.uncompressedSize, true);
  view.setUint16(28, meta.filenameBytes.length, true);
  view.setUint16(30, extraLen, true);
  view.setUint16(32, 0, true); // file comment length
  view.setUint16(34, 0, true); // disk number start
  view.setUint16(36, 0, true); // internal file attributes
  view.setUint32(38, 0, true); // external file attributes
  view.setUint32(42, needOffset64 ? ZIP32_LIMIT : meta.localHeaderOffset, true);

  header.set(meta.filenameBytes, 46);

  if (extraLen > 0) {
    let cursor = 46 + meta.filenameBytes.length;
    view.setUint16(cursor, 0x0001, true);
    view.setUint16(cursor + 2, extraDataLen, true);
    cursor += 4;
    if (needUncompressed64) {
      setUint64LE(view, cursor, meta.uncompressedSize);
      cursor += 8;
    }
    if (needCompressed64) {
      setUint64LE(view, cursor, meta.compressedSize);
      cursor += 8;
    }
    if (needOffset64) {
      setUint64LE(view, cursor, meta.localHeaderOffset);
    }
  }

  return header;
}

function buildEndOfCentralDirectoryRecords(
  totalEntries: number,
  centralDirSize: number,
  centralDirOffset: number,
): Uint8Array {
  const needsZip64Eocd =
    totalEntries >= ZIP16_LIMIT || centralDirSize >= ZIP32_LIMIT || centralDirOffset >= ZIP32_LIMIT;

  if (!needsZip64Eocd) {
    const eocd = new Uint8Array(22);
    const view = new DataView(eocd.buffer, eocd.byteOffset, eocd.byteLength);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(4, 0, true);
    view.setUint16(6, 0, true);
    view.setUint16(8, totalEntries, true);
    view.setUint16(10, totalEntries, true);
    view.setUint32(12, centralDirSize, true);
    view.setUint32(16, centralDirOffset, true);
    view.setUint16(20, 0, true);
    return eocd;
  }

  // ZIP64 EOCD (56) + ZIP64 EOCD Locator (20) + Standard EOCD (22) = 98 bytes
  const buf = new Uint8Array(98);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const zip64EocdOffset = centralDirOffset + centralDirSize;

  // ZIP64 End of Central Directory Record
  view.setUint32(0, 0x06064b50, true);
  setUint64LE(view, 4, 44);
  view.setUint16(12, 45, true);
  view.setUint16(14, 45, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, 0, true);
  setUint64LE(view, 24, totalEntries);
  setUint64LE(view, 32, totalEntries);
  setUint64LE(view, 40, centralDirSize);
  setUint64LE(view, 48, centralDirOffset);

  // ZIP64 End of Central Directory Locator
  view.setUint32(56, 0x07064b50, true);
  view.setUint32(60, 0, true);
  setUint64LE(view, 64, zip64EocdOffset);
  view.setUint32(72, 1, true);

  // Standard End of Central Directory Record
  view.setUint32(76, 0x06054b50, true);
  view.setUint16(80, 0, true);
  view.setUint16(82, 0, true);
  view.setUint16(84, Math.min(totalEntries, ZIP16_LIMIT), true);
  view.setUint16(86, Math.min(totalEntries, ZIP16_LIMIT), true);
  view.setUint32(88, Math.min(centralDirSize, ZIP32_LIMIT), true);
  view.setUint32(92, Math.min(centralDirOffset, ZIP32_LIMIT), true);
  view.setUint16(96, 0, true);

  return buf;
}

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
 *
 * Loads at most one source PDFDocument at a time so multi-book setlist exports stay within
 * iPadOS WebKit memory budgets.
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
  const requestIndicesByPdfId = new Map<string, number[]>();
  for (let i = 0; i < input.requests.length; i++) {
    const req = input.requests[i];
    if (!blobByPdfId.has(req.pdfId)) {
      continue;
    }
    let indices = requestIndicesByPdfId.get(req.pdfId);
    if (!indices) {
      indices = [];
      requestIndicesByPdfId.set(req.pdfId, indices);
    }
    indices.push(i);
  }

  const copiedPagesByReq: Array<PDFPage[] | null> = new Array(input.requests.length).fill(null);

  for (const [pdfId, reqIndices] of requestIndicesByPdfId) {
    const srcBlob = blobByPdfId.get(pdfId);
    if (!srcBlob) {
      continue;
    }
    const firstReq = input.requests[reqIndices[0]];
    onProgress?.(`Extracting pages from ${firstReq.filename}…`);
    const srcBytes = new Uint8Array(await srcBlob.arrayBuffer());
    const srcDoc = await PDFDocument.load(srcBytes, { ignoreEncryption: true });
    const pageCount = srcDoc.getPageCount();

    for (const reqIdx of reqIndices) {
      const req = input.requests[reqIdx];
      const valid = req.zeroBasedPages.filter((p) => p >= 0 && p < pageCount);
      if (valid.length > 0) {
        copiedPagesByReq[reqIdx] = await outDoc.copyPages(srcDoc, valid);
      }
    }
  }

  const ranges: Array<{ startPage: number; endPage: number } | null> = new Array(
    input.requests.length,
  ).fill(null);
  let currentOutPage = 1;

  for (let reqIdx = 0; reqIdx < input.requests.length; reqIdx++) {
    const pages = copiedPagesByReq[reqIdx];
    if (!pages || pages.length === 0) {
      continue;
    }
    for (const page of pages) {
      outDoc.addPage(page);
    }
    const startPage = currentOutPage;
    const endPage = currentOutPage + pages.length - 1;
    currentOutPage = endPage + 1;
    ranges[reqIdx] = { startPage, endPage };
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

interface PreparedZipEntry {
  path: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  part: BlobPart;
}

function assembleZipBlob(preparedEntries: PreparedZipEntry[], mimeType: string): Blob {
  const { dosTime, dosDate } = toDosDateTime(new Date());
  const blobParts: BlobPart[] = [];
  const centralEntries: ZipCentralEntryMeta[] = [];
  let currentOffset = 0;

  for (const item of preparedEntries) {
    const meta: ZipCentralEntryMeta = {
      filenameBytes: encodeUtf8(item.path),
      compressionMethod: item.compressionMethod,
      dosTime,
      dosDate,
      crc32: item.crc32,
      compressedSize: item.compressedSize,
      uncompressedSize: item.uncompressedSize,
      localHeaderOffset: currentOffset,
    };
    const localHeader = buildLocalFileHeader(meta);
    blobParts.push(localHeader as BlobPart, item.part);
    centralEntries.push(meta);
    currentOffset += localHeader.byteLength + item.compressedSize;
  }

  const centralDirOffset = currentOffset;
  let centralDirSize = 0;
  for (const meta of centralEntries) {
    const cdHeader = buildCentralDirectoryHeader(meta);
    blobParts.push(cdHeader as BlobPart);
    centralDirSize += cdHeader.byteLength;
  }

  const eocd = buildEndOfCentralDirectoryRecords(
    centralEntries.length,
    centralDirSize,
    centralDirOffset,
  );
  blobParts.push(eocd as BlobPart);

  return new Blob(blobParts, { type: mimeType });
}

async function prepareStoredBlobEntries(
  entries: ZipBlobEntry[],
  onProgress?: (message: string) => void,
): Promise<PreparedZipEntry[]> {
  const prepared: PreparedZipEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (entries.length > 1) {
      onProgress?.(`Packaging file ${i + 1} of ${entries.length}…`);
    }
    const crc32 = await computeBlobCrc32(item.blob);
    prepared.push({
      path: item.path,
      compressionMethod: METHOD_STORE,
      crc32,
      compressedSize: item.blob.size,
      uncompressedSize: item.blob.size,
      part: item.blob,
    });
  }
  return prepared;
}

/**
 * Builds an uncompressed (`METHOD_STORE`) ZIP `Blob` from `ZipBlobEntry[]` using zero-copy
 * composite `BlobPart[]` framing. Pure & worker-safe.
 */
export async function buildStoredZipFromEntries(
  entries: ZipBlobEntry[],
  mimeType = 'application/zip',
  onProgress?: (message: string) => void,
): Promise<Blob> {
  const prepared = await prepareStoredBlobEntries(entries, onProgress);
  return assembleZipBlob(prepared, mimeType);
}

/**
 * Builds a `.gigbundle` ZIP `Blob` from `manifest.json` (DEFLATE via `CompressionStream` with
 * automatic `METHOD_STORE` fallback) and binary `Blob` entries (STORE) using a zero-copy composite
 * `BlobPart[]` assembly so OPFS-backed `Blob`s are never buffered in JS heap RAM. Pure & worker-safe.
 */
export async function buildZipFromBlobs(
  manifestJson: string,
  entries: ZipBlobEntry[],
  onProgress?: (message: string) => void,
): Promise<Blob> {
  const manifestRawBytes = encodeUtf8(manifestJson);
  const manifestCrc = computeCrc32Bytes(manifestRawBytes);
  const manifestDeflated = await deflateRawOrStore(manifestRawBytes);

  const prepared: PreparedZipEntry[] = [
    {
      path: 'manifest.json',
      compressionMethod: manifestDeflated.method,
      crc32: manifestCrc,
      compressedSize: manifestDeflated.data.byteLength,
      uncompressedSize: manifestRawBytes.byteLength,
      part: manifestDeflated.data as BlobPart,
    },
    ...(await prepareStoredBlobEntries(entries, onProgress)),
  ];

  return assembleZipBlob(prepared, 'application/octet-stream');
}
