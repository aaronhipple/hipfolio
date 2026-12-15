import { strFromU8, unzipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { buildZipFromBlobs, extractGigPagesToPdf } from './pdfPackerCore';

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
});
