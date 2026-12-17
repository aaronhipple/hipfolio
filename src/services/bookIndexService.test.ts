import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Book,
  CuratedBookIndexFile,
  CuratedIndexManifest,
  KnownPdfScan,
} from '../model/types';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import {
  findMatchingKnownScan,
  importFakebookFromCsv,
  importFakebookFromOutline,
  installOrUpdateCuratedIndex,
  linkPdfToBook,
  matchFilenameToCuratedBook,
  syncInstalledCuratedIndexes,
} from './bookIndexService';

describe('bookIndexService', () => {
  let db: HipFolioDb;
  let blobStore: IdbBlobStore;

  beforeEach(async () => {
    db = createDb(`test-book-index-${Math.random()}`);
    await db.open();
    blobStore = new IdbBlobStore(db);
  });

  describe('importFakebookFromCsv', () => {
    it('creates book, song, and chart records from CSV and optional PDF', async () => {
      const csvText = `title,page,pages,key,composer
Autumn Leaves,1,2,G,Joseph Kosma
All of Me,3,1,C,Gerald Marks`;

      const pdfBytes = new Uint8Array([1, 2, 3, 4]);
      const result = await importFakebookFromCsv({
        bookTitle: 'Test Fakebook',
        csvText,
        igbBookCode: 'TF1',
        pdfFile: { name: 'test.pdf', bytes: pdfBytes },
        db,
        blobStore,
        getPageCount: async () => 10,
      });

      expect(result.book.title).toBe('Test Fakebook');
      expect(result.book.igbBookCode).toBe('TF1');
      expect(result.pdfFile).toBeDefined();
      expect(result.pdfFile?.pageCount).toBe(10);
      expect(result.createdSongs).toBe(2);
      expect(result.createdCharts).toBe(2);

      const songs = await db.songs.toArray();
      expect(songs).toHaveLength(2);

      const charts = await db.charts.where('bookId').equals(result.book.id).toArray();
      expect(charts).toHaveLength(2);
      expect(charts[0].pdfId).toBeUndefined();
      expect(charts[0].writtenFor).toBeUndefined();
      expect(result.pdfFile?.bookId).toBe(result.book.id);
    });

    it('reuses existing songs and fills in missing composer/lyricist/year', async () => {
      // Pre-create song without composer
      await db.songs.put({
        id: 'song-existing',
        title: 'Autumn Leaves',
        normalizedTitle: 'autumn leaves',
        aliases: [],
        tags: [],
        updatedAt: Date.now(),
      });

      const csvText = `title,page,pages,composer,year
Autumn Leaves,1,2,Joseph Kosma,1945`;

      const result = await importFakebookFromCsv({
        bookTitle: 'Test Book',
        csvText,
        db,
        blobStore,
      });

      expect(result.reusedSongs).toBe(1);
      expect(result.createdSongs).toBe(0);

      const updatedSong = await db.songs.get('song-existing');
      expect(updatedSong?.composer).toBe('Joseph Kosma');
      expect(updatedSong?.year).toBe(1945);
    });
  });

  describe('importFakebookFromOutline', () => {
    it('imports fakebook from outline items using injected outline getter', async () => {
      const pdfBytes = new Uint8Array([5, 6, 7, 8]);
      const getOutlineAndPageCount = async () => ({
        outline: [
          { title: 'Blue Train', pageNumber: 1, items: [] },
          { title: 'Giant Steps', pageNumber: 4, items: [] },
        ],
        pageCount: 10,
      });

      const result = await importFakebookFromOutline({
        bookTitle: 'Outline Book',
        pdfBytes,
        pdfFilename: 'outline.pdf',
        db,
        blobStore,
        getOutlineAndPageCount,
      });

      expect(result.book.title).toBe('Outline Book');
      expect(result.pdfFile.pageCount).toBe(10);
      expect(result.createdSongs).toBe(2);
      expect(result.createdCharts).toBe(2);

      const charts = (await db.charts.where('bookId').equals(result.book.id).toArray()).sort(
        (a, b) => (a.bookPage ?? 0) - (b.bookPage ?? 0),
      );
      expect(charts).toHaveLength(2);
      expect(charts[0].bookPage).toBe(1);
      expect(charts[0].pageCount).toBe(3); // 4 - 1 = 3
      expect(charts[0].pdfStartPage).toBeUndefined();
      expect(charts[0].pdfId).toBeUndefined();
      expect(charts[0].writtenFor).toBeUndefined();
      expect(charts[1].bookPage).toBe(4);
      expect(charts[1].pageCount).toBe(7); // 10 - 4 + 1 = 7
      expect(charts[1].pdfStartPage).toBeUndefined();
    });
  });

  describe('linkPdfToBook', () => {
    it('upgrades scan for a book while preserving chart IDs and recording superseded hashes', async () => {
      const bookCode = 'book-1';
      const expectedBookId = `book:${bookCode.toLowerCase()}`;
      await db.books.put({
        id: expectedBookId,
        title: 'My Book',
        igbBookCode: bookCode,
        projectIds: [],
        updatedAt: Date.now(),
      });

      const oldBytes = new Uint8Array([1, 1, 1]);
      const oldImport = await importFakebookFromCsv({
        bookTitle: 'My Book',
        igbBookCode: bookCode,
        csvText: 'title,page\nSong A,1',
        pdfFile: { name: 'old.pdf', bytes: oldBytes },
        db,
        blobStore,
        getPageCount: async () => 5,
      });

      const chartBefore = (await db.charts.where('bookId').equals(expectedBookId).toArray())[0];
      expect(chartBefore).toBeDefined();

      // Simulate a legacy DB chart that had pdfId & writtenFor stamped on it
      await db.charts.put({
        ...chartBefore,
        pdfId: oldImport.pdfFile?.id,
        writtenFor: 'C',
      });

      const newBytes = new Uint8Array([2, 2, 2]);
      const linkResult = await linkPdfToBook({
        bookId: expectedBookId,
        pdfBytes: newBytes,
        pdfFilename: 'new.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 5,
      });

      expect(linkResult.unlinkedPreviousPdfId).toBe(oldImport.pdfFile?.id);
      expect(linkResult.pdfFile.bookId).toBe(expectedBookId);
      expect(linkResult.updatedCharts).toBe(1);

      const chartAfter = await db.charts.get(chartBefore.id);
      expect(chartAfter?.id).toBe(chartBefore.id);
      expect(chartAfter?.pdfId).toBeUndefined();
      expect(chartAfter?.writtenFor).toBeUndefined();
    });
  });

  describe('installOrUpdateCuratedIndex', () => {
    it('installs curated index non-destructively without touching existing PDF links or pageAnchors', async () => {
      const bookId = 'curated-book-1';
      // Pre-create existing PDF scan for book
      await db.pdfFiles.put({
        id: 'existing-pdf-hash',
        filename: 'curated.pdf',
        aliases: [],
        pageCount: 50,
        byteSize: 1000,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [{ bookPage: 1, pdfPage: 1 }],
        createdAt: Date.now(),
      });

      const indexFile: CuratedBookIndexFile = {
        bookId,
        title: 'Curated Fake Book',
        igbBookCode: 'CFB',
        indexVersion: 2,
        entries: [
          {
            title: 'Confirmation',
            bookPage: 1,
            pageCount: 2,
            composer: 'Charlie Parker',
            aliases: [],
            tags: ['bebop'],
          },
        ],
      };

      const result = await installOrUpdateCuratedIndex(indexFile, { db });

      expect(result.book.indexVersion).toBe(2);
      expect(result.installedCharts).toBe(1);

      const chart = (await db.charts.where('bookId').equals(bookId).toArray())[0];
      expect(chart.pdfId).toBeUndefined();
      expect(chart.writtenFor).toBeUndefined();

      const pdf = await db.pdfFiles.get('existing-pdf-hash');
      expect(pdf?.pageAnchors).toHaveLength(1);
    });

    it('updates chart in place by (bookId, songId), preserves chart.id, and prunes removed unreferenced songs', async () => {
      const bookId = 'curated-rb1';

      // Install v1: Blue in Green @ p.1 (4p) and Old Removed Tune @ p.10 (1p)
      const v1Index: CuratedBookIndexFile = {
        bookId,
        title: 'Real Book Vol. 1',
        indexVersion: 1,
        entries: [
          {
            title: 'Blue in Green',
            bookPage: 1,
            pageCount: 4,
            aliases: [],
            tags: [],
          },
          {
            title: 'Removed Unreferenced Tune',
            bookPage: 10,
            pageCount: 1,
            aliases: [],
            tags: [],
          },
          {
            title: 'Removed But In Setlist',
            bookPage: 20,
            pageCount: 1,
            aliases: [],
            tags: [],
          },
        ],
      };

      await installOrUpdateCuratedIndex(v1Index, { db });

      const v1Charts = await db.charts.where('bookId').equals(bookId).toArray();
      expect(v1Charts).toHaveLength(3);

      const songs = await db.songs.toArray();
      const blueSong = songs.find((s) => s.title === 'Blue in Green');
      const protectedSong = songs.find((s) => s.title === 'Removed But In Setlist');
      expect(blueSong).toBeDefined();
      expect(protectedSong).toBeDefined();

      const blueChartV1 = v1Charts.find((c) => c.songId === blueSong?.id);
      const protectedChartV1 = v1Charts.find((c) => c.songId === protectedSong?.id);
      expect(blueChartV1).toBeDefined();
      expect(protectedChartV1).toBeDefined();
      if (!protectedChartV1) throw new Error('Expected protectedChartV1 to be defined');

      // Reference protectedChartV1 in a Setlist so orphan pruning must preserve it
      await db.setlists.put({
        id: 'sl-1',
        name: 'Gig Setlist',
        items: [{ id: 'item-1', kind: 'chart', chartId: protectedChartV1.id }],
        updatedAt: Date.now(),
      });

      // Update to v2: Blue in Green moves to p.51 (1p), other two songs removed from index
      const v2Index: CuratedBookIndexFile = {
        bookId,
        title: 'Real Book Vol. 1',
        indexVersion: 2,
        entries: [
          {
            title: 'Blue in Green',
            bookPage: 51,
            pageCount: 1,
            aliases: [],
            tags: [],
          },
        ],
      };

      const v2Result = await installOrUpdateCuratedIndex(v2Index, { db });
      expect(v2Result.updatedCharts).toBe(1);
      expect(v2Result.installedCharts).toBe(0);

      const v2Charts = await db.charts.where('bookId').equals(bookId).toArray();
      // 1 updated (Blue in Green) + 1 protected orphan (in Setlist); unreferenced orphan pruned!
      expect(v2Charts).toHaveLength(2);

      const blueChartsV2 = v2Charts.filter((c) => c.songId === blueSong?.id);
      expect(blueChartsV2).toHaveLength(1);
      expect(blueChartsV2[0].id).toBe(blueChartV1?.id);
      expect(blueChartsV2[0].bookPage).toBe(51);
      expect(blueChartsV2[0].pageCount).toBe(1);
      expect(blueChartsV2[0].pdfId).toBeUndefined();
      expect(blueChartsV2[0].writtenFor).toBeUndefined();

      // Protected chart still exists
      expect(v2Charts.some((c) => c.id === protectedChartV1?.id)).toBe(true);
    });
  });

  describe('matchFilenameToCuratedBook', () => {
    const manifest: CuratedIndexManifest = {
      schemaVersion: 1,
      indexes: [
        {
          bookId: 'book:crealbk1',
          title: 'The Real Book — Volume I (5th Edition)',
          filename: 'crealbk1.json',
          indexVersion: 1,
          igbBookCode: 'crealbk1',
          filenameAliases: [
            'crealbk1',
            'realbook-5th',
            'real-book-5th',
            'realbook5th',
            'realbook-5th-i',
          ],
        },
        {
          bookId: 'book:crealbk2',
          title: 'The Real Book — Volume II (5th Edition)',
          filename: 'crealbk2.json',
          indexVersion: 1,
          igbBookCode: 'crealbk2',
          filenameAliases: [
            'crealbk2',
            'realbook-5th-ii',
            'real-book-5th-ii',
            'realbook5thii',
            'realbook-5th-2',
          ],
        },
        {
          bookId: 'book:standrbk',
          title: 'The Standards Real Book',
          filename: 'standrbk.json',
          indexVersion: 3,
          igbBookCode: 'standrbk',
          filenameAliases: ['standards real book', 'standardsrb', 'stanrb'],
        },
        {
          bookId: 'book:ajrealbk',
          title: 'The All-Jazz Real Book',
          filename: 'ajrealbk.json',
          indexVersion: 3,
          igbBookCode: 'ajrealbk',
          filenameAliases: ['ajrealbk', 'alljazzrb'],
        },
      ],
    };

    it('matches all 8 Real Book 5th Edition Vol I & II filenames with exact transpositions', () => {
      const cases: Array<[string, string, 'C' | 'Bb' | 'Eb' | 'Bass']> = [
        ['realbook-5th-c.pdf', 'book:crealbk1', 'C'],
        ['realbook-5th-bb.pdf', 'book:crealbk1', 'Bb'],
        ['realbook-5th-eb.pdf', 'book:crealbk1', 'Eb'],
        ['realbook-5th-bass.pdf', 'book:crealbk1', 'Bass'],
        ['realbook-5th-ii-c.pdf', 'book:crealbk2', 'C'],
        ['realbook-5th-ii-bb.pdf', 'book:crealbk2', 'Bb'],
        ['realbook-5th-ii-eb.pdf', 'book:crealbk2', 'Eb'],
        ['realbook-5th-ii-bass.pdf', 'book:crealbk2', 'Bass'],
      ];

      for (const [filename, expectedBookId, expectedHorn] of cases) {
        const res = matchFilenameToCuratedBook(filename, manifest, []);
        expect(res.manifestMatch?.bookId, filename).toBe(expectedBookId);
        expect(res.writtenFor, filename).toBe(expectedHorn);
        expect(res.transpositionDetected, filename).toBe(true);
        expect(res.matchedBook).toBeUndefined();
      }
    });

    it('matches aliases with spaces/punctuation and cross-links already installed books', () => {
      const installedCrealbk1: Book = {
        id: 'book:crealbk1',
        title: 'The Real Book — Volume I (5th Edition)',
        igbBookCode: 'crealbk1',
        projectIds: [],
        updatedAt: Date.now(),
      };

      // Alias match resolves BOTH existing Book and manifest entry
      const resBb = matchFilenameToCuratedBook('realbook-5th-bb.pdf', manifest, [
        installedCrealbk1,
      ]);
      expect(resBb.matchedBook?.id).toBe('book:crealbk1');
      expect(resBb.manifestMatch?.filename).toBe('crealbk1.json');
      expect(resBb.writtenFor).toBe('Bb');

      // Spaced alias & alternate code alias
      const resStan = matchFilenameToCuratedBook('Standards Real Book.pdf', manifest, []);
      expect(resStan.manifestMatch?.bookId).toBe('book:standrbk');
      expect(resStan.writtenFor).toBe('C');
      expect(resStan.transpositionDetected).toBe(false);

      const resAllJazz = matchFilenameToCuratedBook('alljazzrb - Eb.pdf', manifest, []);
      expect(resAllJazz.manifestMatch?.bookId).toBe('book:ajrealbk');
      expect(resAllJazz.writtenFor).toBe('Eb');
      expect(resAllJazz.transpositionDetected).toBe(true);
    });

    it('preserves detected transposition even for unmatched PDFs', () => {
      const res = matchFilenameToCuratedBook('Unknown Jam Book - Bb.pdf', manifest, []);
      expect(res.matchedBook).toBeUndefined();
      expect(res.manifestMatch).toBeUndefined();
      expect(res.writtenFor).toBe('Bb');
      expect(res.transpositionDetected).toBe(true);
    });
  });

  describe('findMatchingKnownScan', () => {
    const crealbk1Scans: KnownPdfScan[] = [
      { writtenFor: 'C', pageCount: 510, pageOffset: 12, pageAnchors: [], missingBookPages: [] },
      { writtenFor: 'Bb', pageCount: 508, pageOffset: 9, pageAnchors: [], missingBookPages: [] },
      { writtenFor: 'Eb', pageCount: 507, pageOffset: 9, pageAnchors: [], missingBookPages: [] },
      { writtenFor: 'Bass', pageCount: 508, pageOffset: 9, pageAnchors: [], missingBookPages: [] },
    ];

    it('matches exact (writtenFor, pageCount) first', () => {
      expect(findMatchingKnownScan(crealbk1Scans, 'Bb', 508)?.writtenFor).toBe('Bb');
      expect(findMatchingKnownScan(crealbk1Scans, 'Bass', 508)?.writtenFor).toBe('Bass');
      expect(findMatchingKnownScan(crealbk1Scans, 'C', 510)?.pageOffset).toBe(12);
    });

    it('falls back to unique pageCount match when writtenFor differs, but rejects ambiguous pageCount', () => {
      // Only Eb has 507 pages -> unique fallback succeeds
      expect(findMatchingKnownScan(crealbk1Scans, 'C', 507)?.writtenFor).toBe('Eb');
      // Both Bb and Bass have 508 pages -> ambiguous, must return undefined for C
      expect(findMatchingKnownScan(crealbk1Scans, 'C', 508)).toBeUndefined();
      // Unknown page count -> undefined
      expect(findMatchingKnownScan(crealbk1Scans, 'C', 999)).toBeUndefined();
    });
  });

  describe('linkPdfToBook calibration seeding', () => {
    it('seeds positive and negative pageOffset from knownScans on new PDFs', async () => {
      await db.books.put({
        id: 'book:crealbk1',
        title: 'Real Book Vol 1 (5th Ed)',
        projectIds: [],
        updatedAt: Date.now(),
      });

      const knownScans: KnownPdfScan[] = [
        { writtenFor: 'Bb', pageCount: 508, pageOffset: 9, pageAnchors: [], missingBookPages: [] },
        { writtenFor: 'C', pageCount: 461, pageOffset: -1, pageAnchors: [], missingBookPages: [] },
      ];

      const bbRes = await linkPdfToBook({
        bookId: 'book:crealbk1',
        pdfBytes: new Uint8Array([10, 20, 30]),
        pdfFilename: 'realbook-5th-bb.pdf',
        writtenFor: 'Bb',
        knownScans,
        db,
        blobStore,
        getPageCount: async () => 508,
      });

      expect(bbRes.appliedKnownScan?.pageOffset).toBe(9);
      expect(bbRes.pdfFile.pageAnchors).toEqual([{ bookPage: 1, pdfPage: 10 }]);

      const cRes = await linkPdfToBook({
        bookId: 'book:crealbk1',
        pdfBytes: new Uint8Array([40, 50, 60]),
        pdfFilename: 'realbk1h.pdf',
        writtenFor: 'C',
        knownScans,
        db,
        blobStore,
        getPageCount: async () => 461,
      });

      expect(cRes.appliedKnownScan?.pageOffset).toBe(-1);
      expect(cRes.pdfFile.pageAnchors).toEqual([{ bookPage: 2, pdfPage: 1 }]);
    });

    it('seeds piecewise pageAnchors and missingBookPages from knownScans without clobbering user edits', async () => {
      await db.books.put({
        id: 'book:crealbk2',
        title: 'Real Book Vol 2 (5th Ed)',
        projectIds: [],
        updatedAt: Date.now(),
      });

      const bassScan: KnownPdfScan = {
        writtenFor: 'Bass',
        pageCount: 402,
        pageOffset: 8,
        pageAnchors: [
          { bookPage: 1, pdfPage: 9 },
          { bookPage: 160, pdfPage: 166 },
        ],
        missingBookPages: [158, 159],
      };

      const pdfBytes = new Uint8Array([99, 98, 97]);
      const firstLink = await linkPdfToBook({
        bookId: 'book:crealbk2',
        pdfBytes,
        pdfFilename: 'realbook-5th-ii-bass.pdf',
        writtenFor: 'Bass',
        knownScans: [bassScan],
        db,
        blobStore,
        getPageCount: async () => 402,
      });

      expect(firstLink.appliedKnownScan).toEqual(bassScan);
      expect(firstLink.pdfFile.pageAnchors).toEqual([
        { bookPage: 1, pdfPage: 9 },
        { bookPage: 160, pdfPage: 166 },
      ]);
      expect(firstLink.pdfFile.missingBookPages).toEqual([158, 159]);

      // Simulate user customizing anchors and missingBookPages
      await db.pdfFiles.put({
        ...firstLink.pdfFile,
        pageAnchors: [{ bookPage: 1, pdfPage: 11 }],
        missingBookPages: [200],
      });

      // Re-linking same PDF must NOT clobber user calibration
      const secondLink = await linkPdfToBook({
        bookId: 'book:crealbk2',
        pdfBytes,
        pdfFilename: 'realbook-5th-ii-bass.pdf',
        writtenFor: 'Bass',
        knownScans: [bassScan],
        db,
        blobStore,
        getPageCount: async () => 402,
      });

      expect(secondLink.appliedKnownScan).toBeUndefined();
      expect(secondLink.pdfFile.pageAnchors).toEqual([{ bookPage: 1, pdfPage: 11 }]);
      expect(secondLink.pdfFile.missingBookPages).toEqual([200]);
    });
  });

  describe('syncInstalledCuratedIndexes', () => {
    it('aborts a hanging fetch cleanly via timeout and resolves [] without throwing', async () => {
      await db.books.put({
        id: 'book:crealbk1',
        title: 'Real Book Vol 1',
        indexVersion: 1,
        projectIds: [],
        updatedAt: Date.now(),
      });

      vi.useFakeTimers();
      let capturedSignal: AbortSignal | undefined;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      });

      try {
        const syncPromise = syncInstalledCuratedIndexes({ db });
        await vi.advanceTimersByTimeAsync(3500);
        const result = await syncPromise;

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(capturedSignal?.aborted).toBe(true);
        expect(result).toEqual([]);
      } finally {
        vi.useRealTimers();
        fetchSpy.mockRestore();
      }
    });
  });
});
