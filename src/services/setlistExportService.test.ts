import fs from 'node:fs';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseIgbset } from '../engine/igbsetParser';
import type { Book, Chart, PageAnnotation, PdfFile, Setlist, Song } from '../model/types';
import type { BlobStore } from '../storage/blobStore';
import {
  exportSetlistPacket,
  previewSetlistExportPlan,
  sanitizeExportSlug,
  sanitizeWinAnsi,
} from './setlistExportService';

async function createSyntheticPdf(pageCount: number, labelPrefix: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`${labelPrefix} - Page ${i}`, { x: 72, y: 700, size: 18, font });
  }
  return doc.save();
}

function createMemoryBlobStore(initial: Record<string, Uint8Array>): BlobStore & {
  getCalls: Map<string, number>;
} {
  const map = new Map<string, Uint8Array>(Object.entries(initial));
  const getCalls = new Map<string, number>();

  return {
    getCalls,
    async put(hash: string, bytes: Uint8Array) {
      map.set(hash, bytes);
    },
    async putBlob(hash: string, blob: Blob) {
      map.set(hash, new Uint8Array(await blob.arrayBuffer()));
    },
    async get(hash: string) {
      getCalls.set(hash, (getCalls.get(hash) ?? 0) + 1);
      return map.get(hash) ?? null;
    },
    async getBlob(hash: string) {
      const bytes = map.get(hash);
      return bytes ? new Blob([new Uint8Array(bytes)]) : null;
    },
    async has(hash: string) {
      return map.has(hash);
    },
    async delete(hash: string) {
      map.delete(hash);
    },
    async listHashes() {
      return Array.from(map.keys());
    },
    async clear() {
      map.clear();
    },
  };
}

describe('setlistExportService', () => {
  const fontsDir = path.resolve(process.cwd(), 'public/fonts');
  const oswald400 = fs.readFileSync(path.join(fontsDir, 'oswald-latin-400.ttf'));
  const oswald500 = fs.readFileSync(path.join(fontsDir, 'oswald-latin-500.ttf'));
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('oswald-latin-400.ttf')) {
        return new Response(oswald400, { status: 200 });
      }
      if (url.includes('oswald-latin-500.ttf')) {
        return new Response(oswald500, { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('sanitizeExportSlug', () => {
    it('normalizes names into clean ASCII slugs with fallback', () => {
      expect(sanitizeExportSlug('Dec 2026 Gig!')).toBe('dec-2026-gig');
      expect(sanitizeExportSlug('  Café Jazz — Set #1  ')).toBe('cafe-jazz-set-1');
      expect(sanitizeExportSlug('!!!')).toBe('setlist');
      expect(sanitizeExportSlug('')).toBe('setlist');
    });
  });

  describe('sanitizeWinAnsi', () => {
    it('normalizes Unicode music and punctuation glyphs to WinAnsi-safe ASCII', () => {
      expect(sanitizeWinAnsi('B♭ Maj7 — F♯m7 – “Swing” ‘Hard’')).toBe(
        'Bb Maj7 - F#m7 - "Swing" \'Hard\'',
      );
    });
  });

  it('merges fakebook (with pageAnchors, horn selection, and slot override) + standalone PDF and caches source docs', async () => {
    const rbCPdfBytes = await createSyntheticPdf(10, 'RealBook-C');
    const rbBbPdfBytes = await createSyntheticPdf(10, 'RealBook-Bb');
    const standaloneBytes = await createSyntheticPdf(2, 'Standalone');

    const store = createMemoryBlobStore({
      'pdf-rb-c': rbCPdfBytes,
      'pdf-rb-bb': rbBbPdfBytes,
      'pdf-standalone': standaloneBytes,
    });

    const books: Book[] = [{ id: 'book-rb', title: 'Real Book 6th', projectIds: [], updatedAt: 1 }];
    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-rb-c',
        filename: 'realbook-c.pdf',
        aliases: [],
        pageCount: 10,
        byteSize: rbCPdfBytes.byteLength,
        bookId: 'book-rb',
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [{ bookPage: 1, pdfPage: 3 }], // +2 offset
        createdAt: 1,
      },
      {
        id: 'pdf-rb-bb',
        filename: 'realbook-bb.pdf',
        aliases: [],
        pageCount: 10,
        byteSize: rbBbPdfBytes.byteLength,
        bookId: 'book-rb',
        kind: 'fakebook',
        writtenFor: 'Bb',
        projectIds: [],
        pageAnchors: [{ bookPage: 1, pdfPage: 2 }], // +1 offset
        createdAt: 1,
      },
      {
        id: 'pdf-standalone',
        filename: 'autumn-leaves.pdf',
        aliases: [],
        pageCount: 2,
        byteSize: standaloneBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];

    const songs: Song[] = [
      {
        id: 'song-1',
        title: 'Blue Bossa',
        normalizedTitle: 'blue bossa',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'song-2',
        title: 'All The Things You Are',
        normalizedTitle: 'all the things you are',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'song-3',
        title: 'Autumn Leaves',
        normalizedTitle: 'autumn leaves',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const charts: Chart[] = [
      {
        id: 'chart-1',
        songId: 'song-1',
        bookId: 'book-rb',
        bookPage: 2, // Bb -> pdfPage 3 (1 page)
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-2',
        songId: 'song-2',
        bookId: 'book-rb',
        bookPage: 5, // With override 'C' -> pdfPage 7-8 (2 pages)
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-3',
        songId: 'song-3',
        pdfId: 'pdf-standalone',
        pdfStartPage: 1,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const setlist: Setlist = {
      id: 'set-1',
      name: 'Dec 2026 Gig!',
      updatedAt: 1,
      items: [
        { id: 'item-1', kind: 'chart', chartId: 'chart-1' },
        { id: 'item-2', kind: 'chart', chartId: 'chart-2', instrumentOverride: 'C' },
        { id: 'item-3', kind: 'chart', chartId: 'chart-1' }, // second reference to Bb fakebook to test caching
        { id: 'item-4', kind: 'chart', chartId: 'chart-3' },
      ],
    };

    const progressSpy = vi.fn();

    const result = await exportSetlistPacket({
      setlist,
      format: 'pdf',
      instrument: 'Bb',
      respectSlotOverrides: true,
      charts,
      songs,
      books,
      pdfFiles,
      blobStore: store,
      onProgress: progressSpy,
    });

    expect(result.filename).toBe('dec-2026-gig-bb.pdf');
    expect(result.pdfFilename).toBe('dec-2026-gig-bb.pdf');
    expect(result.igbsetFilename).toBeUndefined();
    expect(result.totalPages).toBe(6); // 1 + 2 + 1 + 2
    expect(result.exportedItemCount).toBe(4);
    expect(result.warnings).toEqual(['"Autumn Leaves": no Bb part found — exported C fallback.']);
    expect(progressSpy).toHaveBeenCalledTimes(4);

    // Verify source PDF caching: pdf-rb-bb was used twice but fetched once
    expect(store.getCalls.get('pdf-rb-bb')).toBe(1);
    expect(store.getCalls.get('pdf-rb-c')).toBe(1);
    expect(store.getCalls.get('pdf-standalone')).toBe(1);

    // Verify output PDF loads cleanly with expected page count
    const outBytes = new Uint8Array(await result.blob.arrayBuffer());
    const outDoc = await PDFDocument.load(outBytes);
    expect(outDoc.getPageCount()).toBe(6);
  });

  it('renders placeholder stage cards with Unicode music symbols (B♭, F♯, em-dash) and section dividers without WinAnsi errors', async () => {
    const standaloneBytes = await createSyntheticPdf(1, 'Chart1');
    const store = createMemoryBlobStore({ 'pdf-1': standaloneBytes });

    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-1',
        filename: 'chart1.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: standaloneBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    const songs: Song[] = [
      {
        id: 'song-1',
        title: 'Bye-Ya',
        normalizedTitle: 'bye-ya',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'chart-1',
        songId: 'song-1',
        pdfId: 'pdf-1',
        pdfStartPage: 1,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const setlist: Setlist = {
      id: 'set-2',
      name: 'Stage Card Test',
      updatedAt: 1,
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1 — Opener' },
        {
          id: 'ph-1',
          kind: 'placeholder',
          title: 'Blues in B♭ / F♯',
          key: { pitchClass: 10, display: 'B♭', quality: 'maj' },
          tempo: '132 BPM – Swing',
          note: 'Vamp on B♭7 — cue horn hits on bridge; “shout chorus” at end.',
        },
        { id: 'ch-1', kind: 'chart', chartId: 'chart-1' },
      ],
    };

    const result = await exportSetlistPacket({
      setlist,
      format: 'igigbook-zip',
      instrument: 'C',
      includePlaceholders: true,
      includeSectionDividers: true,
      charts,
      songs,
      books: [],
      pdfFiles,
      blobStore: store,
    });

    expect(result.totalPages).toBe(3); // 1 divider + 1 placeholder + 1 chart
    expect(result.warnings).toEqual([]);

    const zipBytes = new Uint8Array(await result.blob.arrayBuffer());
    const unzipped = unzipSync(zipBytes);
    expect(result.igbsetFilename).toBe('Set_stage-card-test-c.igbset');
    const igbsetXml = strFromU8(unzipped['Set_stage-card-test-c.igbset']);
    const parsed = parseIgbset(igbsetXml);

    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      startPage: 2, // after section divider on page 1
      pageCount: 1,
      title: 'Blues in B♭ / F♯',
      subtitle: 'Key: B♭',
    });
    expect(parsed[1]).toMatchObject({
      startPage: 3,
      pageCount: 1,
      title: 'Bye-Ya',
    });
  });

  it('shifts page numbers and .igbset startPage accurately when includeCoverToc is enabled', async () => {
    const standaloneBytes = await createSyntheticPdf(3, 'MultiPage');
    const store = createMemoryBlobStore({ 'pdf-1': standaloneBytes });

    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-1',
        filename: 'multi.pdf',
        aliases: [],
        pageCount: 3,
        byteSize: standaloneBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    const songs: Song[] = [
      {
        id: 's1',
        title: 'Tune One',
        normalizedTitle: 'tune one',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's2',
        title: 'Tune Two',
        normalizedTitle: 'tune two',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'c1',
        songId: 's1',
        pdfId: 'pdf-1',
        pdfStartPage: 1,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c2',
        songId: 's2',
        pdfId: 'pdf-1',
        pdfStartPage: 3,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const setlist: Setlist = {
      id: 'set-toc',
      name: 'TOC Set',
      updatedAt: 1,
      items: [
        { id: 'i1', kind: 'chart', chartId: 'c1' },
        { id: 'i2', kind: 'chart', chartId: 'c2' },
      ],
    };

    const result = await exportSetlistPacket({
      setlist,
      format: 'igigbook-zip',
      instrument: 'Eb',
      includeCoverToc: true,
      charts,
      songs,
      books: [],
      pdfFiles,
      blobStore: store,
    });

    expect(result.filename).toBe('toc-set-eb-igigbook.zip');
    expect(result.totalPages).toBe(4); // 1 TOC page + 2 pages + 1 page

    const unzipped = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
    expect(Object.keys(unzipped).sort()).toEqual(['Set_toc-set-eb.igbset', 'toc-set-eb.pdf']);

    const embeddedPdf = await PDFDocument.load(unzipped['toc-set-eb.pdf']);
    expect(embeddedPdf.getPageCount()).toBe(4);

    const parsed = parseIgbset(strFromU8(unzipped['Set_toc-set-eb.igbset']));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      startPage: 2, // shifted by +1 for TOC
      pageCount: 2,
      pdfFilename: 'toc-set-eb.pdf',
      title: 'Tune One',
    });
    expect(parsed[1]).toMatchObject({
      startPage: 4, // shifted by +1 for TOC
      pageCount: 1,
      pdfFilename: 'toc-set-eb.pdf',
      title: 'Tune Two',
    });
  });

  it('gracefully warns and skips missing blobs and missing book pages without failing export', async () => {
    const validBytes = await createSyntheticPdf(5, 'ValidBook');
    const store = createMemoryBlobStore({ 'pdf-valid': validBytes });

    const books: Book[] = [{ id: 'b1', title: 'Book One', projectIds: [], updatedAt: 1 }];
    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-valid',
        filename: 'valid-book.pdf',
        aliases: [],
        pageCount: 5,
        byteSize: validBytes.byteLength,
        bookId: 'b1',
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        missingBookPages: [3],
        createdAt: 1,
      },
      {
        id: 'pdf-missing-blob',
        filename: 'missing.pdf',
        aliases: [],
        pageCount: 2,
        byteSize: 100,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    const songs: Song[] = [
      {
        id: 's1',
        title: 'Good Chart',
        normalizedTitle: 'good chart',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's2',
        title: 'Missing Book Page',
        normalizedTitle: 'missing book page',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's3',
        title: 'Missing Blob Chart',
        normalizedTitle: 'missing blob chart',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'c1',
        songId: 's1',
        bookId: 'b1',
        bookPage: 2,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c2',
        songId: 's2',
        bookId: 'b1',
        bookPage: 3, // marked missing in pdf-valid
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c3',
        songId: 's3',
        pdfId: 'pdf-missing-blob',
        pdfStartPage: 1,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const setlist: Setlist = {
      id: 'set-warn',
      name: 'Partial Set',
      updatedAt: 1,
      items: [
        { id: 'i1', kind: 'chart', chartId: 'c1' },
        { id: 'i2', kind: 'chart', chartId: 'c2' },
        { id: 'i3', kind: 'chart', chartId: 'c3' },
      ],
    };

    const result = await exportSetlistPacket({
      setlist,
      format: 'pdf',
      instrument: 'C',
      charts,
      songs,
      books,
      pdfFiles,
      blobStore: store,
    });

    expect(result.totalPages).toBe(1);
    expect(result.exportedItemCount).toBe(1);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain('Missing Book Page');
    expect(result.warnings[0]).toContain('marked missing');
    expect(result.warnings[1]).toContain('Missing Blob Chart');
    expect(result.warnings[1]).toContain('unavailable in storage');
  });

  it('throws a descriptive error when no exportable pages exist', async () => {
    const store = createMemoryBlobStore({});
    const setlist: Setlist = {
      id: 'set-empty',
      name: 'Empty Set',
      updatedAt: 1,
      items: [{ id: 'sec-1', kind: 'section', title: 'Set 1' }],
    };

    await expect(
      exportSetlistPacket({
        setlist,
        format: 'pdf',
        instrument: 'C',
        includeSectionDividers: false,
        charts: [],
        songs: [],
        books: [],
        pdfFiles: [],
        blobStore: store,
      }),
    ).rejects.toThrowError('No exportable pages found in this setlist.');
  });

  it('exports a mixed setlist (PDF chart + iReal Pro chord chart + placeholder) cleanly in both pdf and igigbook-zip formats', async () => {
    const standaloneBytes = await createSyntheticPdf(2, 'PdfChart');
    const store = createMemoryBlobStore({ 'pdf-standalone': standaloneBytes });

    const books: Book[] = [{ id: 'book-ireal', title: 'Jazz 1460', projectIds: [], updatedAt: 1 }];
    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-standalone',
        filename: 'lead-sheet.pdf',
        aliases: [],
        pageCount: 2,
        byteSize: standaloneBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    const songs: Song[] = [
      {
        id: 'song-pdf',
        title: 'Take The A Train',
        normalizedTitle: 'take the a train',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'song-ireal',
        title: 'Blue Bossa',
        normalizedTitle: 'blue bossa',
        composer: 'Dorham Kenny',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'chart-pdf',
        songId: 'song-pdf',
        pdfId: 'pdf-standalone',
        pdfStartPage: 1,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-ireal',
        songId: 'song-ireal',
        bookId: 'book-ireal',
        pageCount: 1,
        key: { pitchClass: 0, display: 'Cm', quality: 'min' },
        chordChart: {
          sourceFormat: 'ireal',
          style: 'Bossa Nova',
          rawProgression:
            '*A[T44C-7   |x   |F-7   |x   |Dh7   |G7alt   |C-7   |x   Y' +
            '*B[Eb-7   |Ab7   |Db^7   |x   |Dh7   |G7b9   |C-7   |Dh7 G7alt Z',
        },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const setlist: Setlist = {
      id: 'set-mixed',
      name: 'Mixed Gig',
      updatedAt: 1,
      items: [
        { id: 'item-1', kind: 'chart', chartId: 'chart-pdf' },
        {
          id: 'item-2',
          kind: 'chart',
          chartId: 'chart-ireal',
          targetKey: { pitchClass: 3, display: 'Ebm', quality: 'min' },
        },
        {
          id: 'item-3',
          kind: 'placeholder',
          title: 'Encore Blues',
          key: { pitchClass: 5, display: 'F', quality: 'maj' },
        },
      ],
    };

    // 1. Merged PDF format (without TOC)
    const pdfResult = await exportSetlistPacket({
      setlist,
      format: 'pdf',
      instrument: 'Bb',
      includePlaceholders: true,
      includeCoverToc: false,
      charts,
      songs,
      books,
      pdfFiles,
      blobStore: store,
    });

    expect(pdfResult.warnings).toEqual([
      '"Take The A Train": no Bb part found — exported C fallback.',
    ]);
    expect(pdfResult.totalPages).toBe(4); // 2 (PDF) + 1 (iReal) + 1 (placeholder)
    expect(pdfResult.exportedItemCount).toBe(3);

    const mergedPdf = await PDFDocument.load(new Uint8Array(await pdfResult.blob.arrayBuffer()));
    expect(mergedPdf.getPageCount()).toBe(4);
    expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('fonts/oswald-latin-400.ttf'));
    expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining('fonts/oswald-latin-500.ttf'));

    // 2. iGigBook ZIP format (with TOC)
    const zipResult = await exportSetlistPacket({
      setlist,
      format: 'igigbook-zip',
      instrument: 'Bb',
      includePlaceholders: true,
      includeCoverToc: true,
      charts,
      songs,
      books,
      pdfFiles,
      blobStore: store,
    });

    expect(zipResult.warnings).toEqual([
      '"Take The A Train": no Bb part found — exported C fallback.',
    ]);
    expect(zipResult.totalPages).toBe(5); // 1 (TOC) + 2 (PDF) + 1 (iReal) + 1 (placeholder)
    expect(zipResult.exportedItemCount).toBe(3);
    expect(zipResult.igbsetFilename).toBe('Set_mixed-gig-bb.igbset');

    const unzipped = unzipSync(new Uint8Array(await zipResult.blob.arrayBuffer()));
    const embeddedPdf = await PDFDocument.load(unzipped['mixed-gig-bb.pdf']);
    expect(embeddedPdf.getPageCount()).toBe(5);

    const parsedIgbset = parseIgbset(strFromU8(unzipped['Set_mixed-gig-bb.igbset']));
    expect(parsedIgbset).toHaveLength(3);
    expect(parsedIgbset[0]).toMatchObject({
      startPage: 2,
      pageCount: 2,
      title: 'Take The A Train',
    });
    expect(parsedIgbset[1]).toMatchObject({
      startPage: 4,
      pageCount: 1,
      title: 'Blue Bossa',
      subtitle: 'Key: Fm (Bb)',
    });
    expect(parsedIgbset[2]).toMatchObject({
      startPage: 5,
      pageCount: 1,
      title: 'Encore Blues',
      subtitle: 'Key: F',
    });
  });

  it('exports a bold 1-page Floor Setlist PDF (floor-pdf) without requiring any PDF blobs, and overflows gracefully on marathon sets', async () => {
    const emptyStore = createMemoryBlobStore({});
    const songs: Song[] = [
      {
        id: 's1',
        title: 'Autumn Leaves',
        normalizedTitle: 'autumn leaves',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's2',
        title: 'Blue Bossa',
        normalizedTitle: 'blue bossa',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'c1',
        songId: 's1',
        key: { pitchClass: 7, display: 'Gm', quality: 'min' },
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c2',
        songId: 's2',
        key: { pitchClass: 0, display: 'Cm', quality: 'min' },
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];

    const gigSetlist: Setlist = {
      id: 'set-floor',
      name: 'Friday Quartet',
      items: [
        { id: 'sec1', kind: 'section', title: 'Set 1' },
        { id: 'i1', kind: 'chart', chartId: 'c1', tempo: '140 bpm', note: 'Bass intro' },
        {
          id: 'i2',
          kind: 'chart',
          chartId: 'c2',
          targetKey: { pitchClass: 5, display: 'Fm', quality: 'min' },
        },
        {
          id: 'i3',
          kind: 'placeholder',
          title: 'Encore Jam',
          key: { pitchClass: 10, display: 'Bb', quality: 'maj' },
        },
      ],
      updatedAt: 1,
    };

    const res = await exportSetlistPacket({
      setlist: gigSetlist,
      format: 'floor-pdf',
      instrument: 'C',
      charts,
      songs,
      books: [],
      pdfFiles: [],
      blobStore: emptyStore,
    });

    expect(res.filename).toBe('friday-quartet-floor.pdf');
    expect(res.totalPages).toBe(1);
    expect(res.exportedItemCount).toBe(3);
    expect(res.warnings).toEqual([]);

    const loaded = await PDFDocument.load(await res.blob.arrayBuffer());
    expect(loaded.getPageCount()).toBe(1);

    // Marathon 45-tune setlist overflows cleanly to page 2 without throwing
    const marathonSetlist: Setlist = {
      id: 'set-marathon',
      name: '4-Hour Wedding',
      items: Array.from({ length: 45 }, (_, idx) => ({
        id: `m-${idx}`,
        kind: 'placeholder' as const,
        title: `Wedding Tune #${idx + 1}`,
        key: { pitchClass: 0 as const, display: 'C', quality: 'maj' as const },
      })),
      updatedAt: 1,
    };

    const marathonRes = await exportSetlistPacket({
      setlist: marathonSetlist,
      format: 'floor-pdf',
      instrument: 'C',
      charts: [],
      songs: [],
      books: [],
      pdfFiles: [],
      blobStore: emptyStore,
    });
    expect(marathonRes.totalPages).toBe(2);
    expect(marathonRes.exportedItemCount).toBe(45);
  });

  it('previewSetlistExportPlan accurately reports native, transposed-chord, fallback, and missing sources per horn', () => {
    const books: Book[] = [
      { id: 'b-rb', title: 'Real Book 1', projectIds: [], updatedAt: 1 },
      { id: 'b-ireal', title: 'Jazz 1460', projectIds: [], updatedAt: 1 },
    ];
    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-rb-c',
        filename: 'rb-c.pdf',
        aliases: [],
        pageCount: 100,
        byteSize: 100,
        bookId: 'b-rb',
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
      {
        id: 'pdf-rb-bb',
        filename: 'rb-bb.pdf',
        aliases: [],
        pageCount: 100,
        byteSize: 100,
        bookId: 'b-rb',
        kind: 'fakebook',
        writtenFor: 'Bb',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
      {
        id: 'pdf-solo-c',
        filename: 'solo-c.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: 100,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: ['proj-1'],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    const songs: Song[] = [
      {
        id: 's1',
        title: 'Tune Book',
        normalizedTitle: 'tune book',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's2',
        title: 'Tune Chords',
        normalizedTitle: 'tune chords',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's3',
        title: 'Tune Solo C',
        normalizedTitle: 'tune solo c',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's4',
        title: 'Tune Missing',
        normalizedTitle: 'tune missing',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'c1',
        songId: 's1',
        bookId: 'b-rb',
        bookPage: 10,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c2',
        songId: 's2',
        bookId: 'b-ireal',
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal', rawProgression: '[T44|C^7 ]' },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c3',
        songId: 's3',
        pdfId: 'pdf-solo-c',
        label: 'Band Arr',
        writtenFor: 'C',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['proj-1'],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c4',
        songId: 's4',
        pdfId: 'pdf-gone',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const setlist: Setlist = {
      id: 'sl-prev',
      name: 'Preview Gig',
      projectId: 'proj-1',
      items: [
        { id: 'i1', kind: 'chart', chartId: 'c1' },
        { id: 'i2', kind: 'chart', chartId: 'c2' },
        { id: 'i3', kind: 'chart', chartId: 'c3' },
        { id: 'i4', kind: 'chart', chartId: 'c4' },
      ],
      updatedAt: 1,
    };

    const bbPlan = previewSetlistExportPlan({
      setlist,
      instrument: 'Bb',
      charts,
      songs,
      books,
      pdfFiles,
    });
    expect(bbPlan.nativeCount).toBe(2);
    expect(bbPlan.chordCount).toBe(1);
    expect(bbPlan.fallbackCount).toBe(1);
    expect(bbPlan.missingCount).toBe(1);
    expect(bbPlan.rows.map((r) => [r.title, r.status, r.sourceLabel, r.resolvedHorn])).toEqual([
      ['Tune Book', 'native', 'Real Book 1', 'Bb'],
      ['Tune Chords', 'transposed-chord', 'Jazz 1460', 'Bb'],
      ['Tune Solo C', 'fallback', 'Band Arr', 'C'],
      ['Tune Missing', 'missing', 'No PDF linked', undefined],
    ]);
  });

  it('exports Individual PDFs (.zip) with numbered files per tune, chord chart PDF, placeholder card, and optional 00 - Setlist.pdf', async () => {
    const bookBytes = await createSyntheticPdf(10, 'Fakebook');
    const store = createMemoryBlobStore({ 'pdf-fb': bookBytes });

    const books: Book[] = [
      { id: 'b-fb', title: 'Fakebook', projectIds: [], updatedAt: 1 },
      { id: 'b-ir', title: 'Chord Book', projectIds: [], updatedAt: 1 },
    ];
    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-fb',
        filename: 'fakebook.pdf',
        aliases: [],
        pageCount: 10,
        byteSize: bookBytes.byteLength,
        bookId: 'b-fb',
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    const songs: Song[] = [
      {
        id: 's1',
        title: 'Take The A Train',
        normalizedTitle: 'take the a train',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 's2',
        title: 'Blue Bossa',
        normalizedTitle: 'blue bossa',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'c1',
        songId: 's1',
        bookId: 'b-fb',
        bookPage: 3,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'c2',
        songId: 's2',
        bookId: 'b-ir',
        key: { pitchClass: 0, display: 'Cm', quality: 'min' },
        pageCount: 1,
        chordChart: { sourceFormat: 'ireal', rawProgression: '[T44*A|C-7 |F-7 |D-7b5 |G7 ]' },
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const setlist: Setlist = {
      id: 'sl-ind',
      name: 'Friday Gig',
      items: [
        { id: 'sec1', kind: 'section', title: 'Set 1' },
        { id: 'i1', kind: 'chart', chartId: 'c1' },
        { id: 'i2', kind: 'chart', chartId: 'c2' },
        {
          id: 'i3',
          kind: 'placeholder',
          title: 'Encore / Blues',
          key: { pitchClass: 5, display: 'F', quality: 'maj' },
        },
      ],
      updatedAt: 1,
    };

    const res = await exportSetlistPacket({
      setlist,
      format: 'individual-zip',
      instrument: 'C',
      includeCoverToc: true,
      includePlaceholders: true,
      charts,
      songs,
      books,
      pdfFiles,
      blobStore: store,
    });

    expect(res.filename).toBe('friday-gig-c-charts.zip');
    expect(res.exportedItemCount).toBe(3);

    const unzipped = unzipSync(new Uint8Array(await res.blob.arrayBuffer()));
    expect(Object.keys(unzipped).sort()).toEqual([
      '00 - Setlist.pdf',
      '01 - Take The A Train.pdf',
      '02 - Blue Bossa.pdf',
      '03 - Encore Blues.pdf',
    ]);

    expect((await PDFDocument.load(unzipped['00 - Setlist.pdf'])).getPageCount()).toBe(1);
    expect((await PDFDocument.load(unzipped['01 - Take The A Train.pdf'])).getPageCount()).toBe(2);
    expect((await PDFDocument.load(unzipped['02 - Blue Bossa.pdf'])).getPageCount()).toBe(1);
    expect(unzipped['02 - Blue Bossa.pdf'].byteLength).toBeGreaterThan(20_000);
    expect((await PDFDocument.load(unzipped['03 - Encore Blues.pdf'])).getPageCount()).toBe(1);
  });
  it('warns on all four flattened formats for annotations on included charts, including opaque records, and stays quiet otherwise', async () => {
    const pdfBytes = await createSyntheticPdf(1, 'Annotated');
    const store = createMemoryBlobStore({ 'pdf-1': pdfBytes });
    const pdfFiles: PdfFile[] = [
      {
        id: 'pdf-1',
        filename: 'annotated.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: pdfBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    const songs: Song[] = [
      {
        id: 'song-1',
        title: 'Annotated Tune',
        normalizedTitle: 'annotated tune',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const charts: Chart[] = [
      {
        id: 'chart-1',
        songId: 'song-1',
        pdfId: 'pdf-1',
        pdfStartPage: 1,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-irrelevant',
        songId: 'song-1',
        pdfId: 'pdf-1',
        pdfStartPage: 1,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    const setlist: Setlist = {
      id: 'set-annotation-warnings',
      name: 'Annotation Warnings',
      items: [{ id: 'it-1', kind: 'chart', chartId: 'chart-1' }],
      updatedAt: 1,
    };
    const opaqueAnnotation: PageAnnotation = {
      id: 'ann-opaque',
      chartId: 'chart-1',
      pageIndex: 0,
      kind: 'legacy-ink',
      data: { points: [{ x: 0.2, y: 0.3 }], secret: 'SECRET_ANNOTATION_INK' },
      updatedAt: 1,
    };
    const irrelevantAnnotation: PageAnnotation = {
      id: 'ann-irrelevant',
      chartId: 'chart-irrelevant',
      pageIndex: 0,
      kind: 'legacy-ink',
      data: { secret: 'IRRELEVANT_ANNOTATION_INK' },
      updatedAt: 1,
    };

    for (const format of ['pdf', 'individual-zip', 'igigbook-zip', 'floor-pdf'] as const) {
      const base = {
        setlist,
        format,
        instrument: 'C' as const,
        charts,
        songs,
        books: [],
        pdfFiles,
        blobStore: store,
      };
      const withoutAnnotations = await exportSetlistPacket({ ...base, annotations: [] });
      expect(withoutAnnotations.warnings, format).toEqual([]);

      const irrelevant = await exportSetlistPacket({
        ...base,
        annotations: [irrelevantAnnotation],
      });
      expect(irrelevant.warnings, format).toEqual([]);

      const annotated = await exportSetlistPacket({ ...base, annotations: [opaqueAnnotation] });
      expect(annotated.warnings, format).toEqual([
        'Annotations are not included in exported PDFs.',
      ]);
      const raw = new TextDecoder('latin1').decode(
        new Uint8Array(await annotated.blob.arrayBuffer()),
      );
      expect(raw, format).not.toContain('SECRET_ANNOTATION_INK');
      expect(raw, format).not.toContain('IRRELEVANT_ANNOTATION_INK');
    }
  });
});
