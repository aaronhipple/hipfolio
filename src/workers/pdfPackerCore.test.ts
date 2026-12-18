import { strFromU8, Unzip, UnzipInflate, UnzipPassThrough, unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import {
  buildStoredZipFromEntries,
  buildZipFromBlobs,
  extractGigPagesToPdf,
} from './pdfPackerCore';

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) {
    total += c.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

describe('pdfPackerCore (Worker-safe PDF extraction & ZIP packing)', () => {
  it('extracts only the requested pages into a compact PDF with SHA-256 and keywords', async () => {
    const srcDoc = await PDFDocument.create();
    for (let i = 0; i < 6; i++) {
      srcDoc.addPage([612, 792]);
    }
    const srcBytes = await srcDoc.save();
    const srcBlob = new Blob([srcBytes as BlobPart], { type: 'application/pdf' });

    const out = await extractGigPagesToPdf({
      title: 'Friday Gig',
      keywords: ['hipfolio:flattened-setlist'],
      sourceBlobs: [{ pdfId: 'pdf-1', blob: srcBlob }],
      requests: [
        { pdfId: 'pdf-1', filename: 'book.pdf', zeroBasedPages: [1, 2] },
        { pdfId: 'pdf-1', filename: 'book.pdf', zeroBasedPages: [5] },
      ],
    });

    expect(out.pageCount).toBe(3);
    expect(out.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(out.ranges).toEqual([
      { startPage: 1, endPage: 2 },
      { startPage: 3, endPage: 3 },
    ]);

    const loaded = await PDFDocument.load(out.pdfBytes);
    expect(loaded.getPageCount()).toBe(3);
    expect(loaded.getKeywords()).toContain('hipfolio:flattened-setlist');
  });

  it('loads each source PDF once while preserving interleaved request page order and ranges', async () => {
    const doc1 = await PDFDocument.create();
    doc1.addPage([400, 600]);
    doc1.addPage([410, 610]);
    doc1.addPage([420, 620]);
    const blob1 = new Blob([(await doc1.save()) as BlobPart], { type: 'application/pdf' });

    const doc2 = await PDFDocument.create();
    doc2.addPage([500, 700]);
    doc2.addPage([510, 710]);
    const blob2 = new Blob([(await doc2.save()) as BlobPart], { type: 'application/pdf' });

    const spy1 = vi.spyOn(blob1, 'arrayBuffer');
    const spy2 = vi.spyOn(blob2, 'arrayBuffer');

    const out = await extractGigPagesToPdf({
      title: 'Interleaved Set',
      sourceBlobs: [
        { pdfId: 'pdf-1', blob: blob1 },
        { pdfId: 'pdf-2', blob: blob2 },
      ],
      requests: [
        { pdfId: 'pdf-1', filename: 'book1.pdf', zeroBasedPages: [2, 0] },
        { pdfId: 'pdf-2', filename: 'book2.pdf', zeroBasedPages: [1] },
        { pdfId: 'pdf-3', filename: 'missing.pdf', zeroBasedPages: [0] },
        { pdfId: 'pdf-1', filename: 'book1.pdf', zeroBasedPages: [1, 99] },
        { pdfId: 'pdf-2', filename: 'book2.pdf', zeroBasedPages: [42] },
      ],
    });

    expect(spy1).toHaveBeenCalledTimes(1);
    expect(spy2).toHaveBeenCalledTimes(1);

    expect(out.pageCount).toBe(4);
    expect(out.ranges).toEqual([
      { startPage: 1, endPage: 2 },
      { startPage: 3, endPage: 3 },
      null,
      { startPage: 4, endPage: 4 },
      null,
    ]);

    const loaded = await PDFDocument.load(out.pdfBytes);
    expect(loaded.getPageCount()).toBe(4);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 420, height: 620 });
    expect(loaded.getPage(1).getSize()).toEqual({ width: 400, height: 600 });
    expect(loaded.getPage(2).getSize()).toEqual({ width: 510, height: 710 });
    expect(loaded.getPage(3).getSize()).toEqual({ width: 410, height: 610 });
  });

  it('builds a valid .gigbundle ZIP from manifest JSON + Blob entries', async () => {
    const manifest = JSON.stringify({ schemaVersion: 1, scope: 'setlist' });
    const payload = new Uint8Array([10, 20, 30, 40, 50]);
    const zipBlob = await buildZipFromBlobs(manifest, [
      { path: 'blobs/abc.bin', blob: new Blob([payload]) },
    ]);

    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
    const unzipped = unzipSync(zipBytes);
    expect(JSON.parse(strFromU8(unzipped['manifest.json']))).toEqual({
      schemaVersion: 1,
      scope: 'setlist',
    });
    expect(Array.from(unzipped['blobs/abc.bin'])).toEqual([10, 20, 30, 40, 50]);
  });

  it('streams multi-chunk (>2 MB) Blob entries without calling full-blob arrayBuffer() and passes both unzipSync and streaming Unzip', async () => {
    const manifest = JSON.stringify({ schemaVersion: 1, scope: 'library', count: 2 });
    const largeSize = Math.floor(4.5 * 1024 * 1024);
    const largePayload = new Uint8Array(largeSize);
    let seed = 0x12345678;
    for (let i = 0; i < largeSize; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      largePayload[i] = (seed >>> 24) & 0xff;
    }
    const smallPayload = new Uint8Array([1, 2, 3, 4, 255, 0, 127]);

    const largeBlob = new Blob([largePayload]);
    const smallBlob = new Blob([smallPayload]);
    const largeArrayBufferSpy = vi.spyOn(largeBlob, 'arrayBuffer');
    const largeSliceSpy = vi.spyOn(largeBlob, 'slice');

    const progressMessages: string[] = [];
    const zipBlob = await buildZipFromBlobs(
      manifest,
      [
        { path: 'blobs/large.pdf', blob: largeBlob },
        { path: 'blobs/small.pdf', blob: smallBlob },
      ],
      (msg) => progressMessages.push(msg),
    );

    expect(progressMessages).toEqual(['Packaging file 1 of 2…', 'Packaging file 2 of 2…']);
    expect(largeArrayBufferSpy).not.toHaveBeenCalled();
    expect(largeSliceSpy).toHaveBeenCalledTimes(3);

    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());

    // 1. Verify via fflate.unzipSync
    const unzipped = unzipSync(zipBytes);
    expect(JSON.parse(strFromU8(unzipped['manifest.json']))).toEqual({
      schemaVersion: 1,
      scope: 'library',
      count: 2,
    });
    expect(Buffer.compare(unzipped['blobs/large.pdf'], largePayload)).toBe(0);
    expect(unzipped['blobs/small.pdf']).toEqual(smallPayload);

    // 2. Verify via streaming fflate.Unzip (UnzipInflate + UnzipPassThrough)
    const streamedFiles = new Map<string, Uint8Array>();
    const unzip = new Unzip((file) => {
      const chunks: Uint8Array[] = [];
      file.ondata = (err, data, final) => {
        if (err) {
          throw err;
        }
        if (data && data.byteLength > 0) {
          chunks.push(data);
        }
        if (final) {
          streamedFiles.set(file.name, concatUint8Arrays(chunks));
        }
      };
      file.start();
    });
    unzip.register(UnzipInflate);
    unzip.register(UnzipPassThrough);

    const streamStep = 512 * 1024;
    for (let offset = 0; offset < zipBytes.byteLength; offset += streamStep) {
      const end = Math.min(offset + streamStep, zipBytes.byteLength);
      const isFinal = end === zipBytes.byteLength;
      unzip.push(zipBytes.subarray(offset, end), isFinal);
    }

    expect(JSON.parse(strFromU8(streamedFiles.get('manifest.json') ?? new Uint8Array(0)))).toEqual({
      schemaVersion: 1,
      scope: 'library',
      count: 2,
    });
    const streamedLarge = streamedFiles.get('blobs/large.pdf') ?? new Uint8Array(0);
    expect(streamedLarge.byteLength).toBe(largePayload.byteLength);
    expect(Buffer.compare(streamedLarge, largePayload)).toBe(0);
    expect(streamedFiles.get('blobs/small.pdf')).toEqual(smallPayload);
  });

  it('handles 0-byte Blob entries and non-ASCII UTF-8 entry paths accurately', async () => {
    const manifest = JSON.stringify({ schemaVersion: 1, scope: 'books' });
    const utf8Path = 'blobs/Étude-№1-B♭.bin';
    const zipBlob = await buildZipFromBlobs(manifest, [
      { path: 'blobs/empty.bin', blob: new Blob([]) },
      { path: utf8Path, blob: new Blob([new Uint8Array([7, 8, 9])]) },
    ]);

    const unzipped = unzipSync(new Uint8Array(await zipBlob.arrayBuffer()));
    expect(unzipped['blobs/empty.bin']).toEqual(new Uint8Array(0));
    expect(Array.from(unzipped[utf8Path])).toEqual([7, 8, 9]);
  });

  it('compresses large repetitive manifest.json (> 100 KB) with METHOD_DEFLATE and round-trips via unzipSync and streaming Unzip', async () => {
    const largeManifest = JSON.stringify({
      schemaVersion: 1,
      scope: 'library',
      items: Array.from({ length: 2000 }, (_, i) => ({
        id: `chart-${i}`,
        title: `Standard Tune Number ${i} — Autumn Leaves in Concert Bb`,
        pages: [1, 2],
      })),
    });
    expect(largeManifest.length).toBeGreaterThan(100_000);

    const zipBlob = await buildZipFromBlobs(largeManifest, [
      { path: 'blobs/sample.bin', blob: new Blob([new Uint8Array([42, 43, 44])]) },
    ]);
    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());

    // Local File Header offset 8 (uint16 LE) === METHOD_DEFLATE (8)
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    expect(view.getUint16(8, true)).toBe(8);

    const unzipped = unzipSync(zipBytes);
    expect(strFromU8(unzipped['manifest.json'])).toBe(largeManifest);
    expect(Array.from(unzipped['blobs/sample.bin'])).toEqual([42, 43, 44]);

    // Streaming Unzip (UnzipInflate + UnzipPassThrough)
    const streamedFiles = new Map<string, Uint8Array>();
    const unzip = new Unzip((file) => {
      const chunks: Uint8Array[] = [];
      file.ondata = (err, data, final) => {
        if (err) throw err;
        if (data && data.byteLength > 0) chunks.push(data);
        if (final) streamedFiles.set(file.name, concatUint8Arrays(chunks));
      };
      file.start();
    });
    unzip.register(UnzipInflate);
    unzip.register(UnzipPassThrough);
    unzip.push(zipBytes, true);

    expect(strFromU8(streamedFiles.get('manifest.json') ?? new Uint8Array(0))).toBe(largeManifest);
    expect(Array.from(streamedFiles.get('blobs/sample.bin') ?? new Uint8Array(0))).toEqual([
      42, 43, 44,
    ]);
  });

  it('falls back to METHOD_STORE when CompressionStream is missing or rejects deflate-raw', async () => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      scope: 'setlist',
      repeated: 'A'.repeat(2048),
    });
    const payload = new Uint8Array([9, 8, 7, 6]);
    const originalCompressionStream = globalThis.CompressionStream;

    const verifyStoredRoundTrip = async () => {
      const zipBlob = await buildZipFromBlobs(manifest, [
        { path: 'blobs/test.bin', blob: new Blob([payload]) },
      ]);
      const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());

      // Local File Header offset 8 (uint16 LE) === METHOD_STORE (0)
      const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
      expect(view.getUint16(8, true)).toBe(0);

      const unzipped = unzipSync(zipBytes);
      expect(strFromU8(unzipped['manifest.json'])).toBe(manifest);
      expect(unzipped['blobs/test.bin']).toEqual(payload);

      const streamedFiles = new Map<string, Uint8Array>();
      const unzip = new Unzip((file) => {
        const chunks: Uint8Array[] = [];
        file.ondata = (err, data, final) => {
          if (err) throw err;
          if (data && data.byteLength > 0) chunks.push(data);
          if (final) streamedFiles.set(file.name, concatUint8Arrays(chunks));
        };
        file.start();
      });
      unzip.register(UnzipPassThrough);
      unzip.push(zipBytes, true);

      expect(strFromU8(streamedFiles.get('manifest.json') ?? new Uint8Array(0))).toBe(manifest);
      expect(streamedFiles.get('blobs/test.bin')).toEqual(payload);
    };

    try {
      // 1. Missing CompressionStream (iPadOS < 16.4)
      (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream =
        undefined;
      await verifyStoredRoundTrip();

      // 2. CompressionStream throws TypeError on 'deflate-raw' (Chrome 80-102)
      (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream =
        class UnsupportedDeflateRaw {
          constructor() {
            throw new TypeError("Unsupported compression format: 'deflate-raw'");
          }
        } as unknown as typeof CompressionStream;
      await verifyStoredRoundTrip();
    } finally {
      (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream =
        originalCompressionStream;
    }
  });

  it('buildStoredZipFromEntries builds a valid multi-file application/zip archive', async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const xmlBytes = new TextEncoder().encode('<igbset><entry title="Test" /></igbset>');

    const zipBlob = await buildStoredZipFromEntries(
      [
        { path: '01 - Tune.pdf', blob: new Blob([pdfBytes], { type: 'application/pdf' }) },
        { path: 'Set_test.igbset', blob: new Blob([xmlBytes], { type: 'application/xml' }) },
      ],
      'application/zip',
    );

    expect(zipBlob.type).toBe('application/zip');
    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
    const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
    expect(view.getUint16(8, true)).toBe(0);

    const unzipped = unzipSync(zipBytes);
    expect(unzipped['01 - Tune.pdf']).toEqual(pdfBytes);
    expect(unzipped['Set_test.igbset']).toEqual(xmlBytes);
  });
});
