import { beforeEach, describe, expect, it } from 'vitest';
import type { CuratedBookIndexFile } from '../model/types';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import {
  importFakebookFromCsv,
  importFakebookFromOutline,
  installOrUpdateCuratedIndex,
  linkPdfToBook,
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
});
