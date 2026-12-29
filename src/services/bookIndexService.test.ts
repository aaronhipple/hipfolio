import { Blob as NativeBlob } from 'node:buffer';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Book,
  Chart,
  CuratedBookIndexFile,
  CuratedIndexManifest,
  KnownPdfScan,
  PdfFile,
} from '../model/types';
import { AutoBlobStore, IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb, libraryBank, readLibraryControl } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { withLibrary } from '../storage/libraryRepository';
import { withBlobMutationLock } from '../storage/restoreObjectCatalog';
import {
  findMatchingKnownScan,
  importFakebookFromCsv,
  importFakebookFromOutline,
  installOrUpdateCuratedIndex,
  linkPdfToBook,
  matchFilenameToCuratedBook,
  syncInstalledCuratedIndexes,
} from './bookIndexService';
import { resetLocalAppData } from './resetService';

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
    const parsedOutline = {
      outline: [{ title: 'Blue Train', pageNumber: 1, items: [] }],
      pageCount: 3,
    };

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
      expect(result.existingBook).toBeUndefined();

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

    it('treats re-import of the same PDF as an idempotent existing-book no-op', async () => {
      const pdfBytes = new Uint8Array([11, 12, 13, 14]);
      const first = await importFakebookFromOutline({
        bookTitle: 'Original Outline Book',
        pdfBytes,
        pdfFilename: 'outline.pdf',
        writtenFor: 'C',
        projectId: 'proj-first',
        db,
        blobStore,
        getOutlineAndPageCount: async () => ({
          outline: [
            { title: 'Blue Train', pageNumber: 1, items: [] },
            { title: 'Giant Steps', pageNumber: 4, items: [] },
          ],
          pageCount: 10,
        }),
      });

      // Simulate user edits that a re-import must not overwrite or reassign.
      const editedBook: Book = {
        ...first.book,
        title: 'Renamed Outline Book',
        projectIds: ['proj-user'],
        updatedAt: 123456,
      };
      const editedPdf: PdfFile = {
        ...first.pdfFile,
        filename: 'renamed-scan.pdf',
        aliases: ['alternate.pdf'],
        kind: 'fakebook',
        writtenFor: 'Bb',
        projectIds: ['proj-user'],
        pageAnchors: [{ bookPage: 1, pdfPage: 2, note: 'keep me' }],
        missingBookPages: [9],
      };
      await db.books.put(editedBook);
      await db.pdfFiles.put(editedPdf);
      await db.charts.put({
        id: 'user-chart',
        songId: 'user-song',
        bookId: first.book.id,
        bookPage: 8,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: ['proj-user'],
        tags: ['user-tag'],
        updatedAt: 123456,
      });

      const bookCountBefore = await db.books.count();
      const pdfCountBefore = await db.pdfFiles.count();
      const songsBefore = await db.songs.toArray();
      const chartsBefore = (await db.charts.where('bookId').equals(first.book.id).toArray()).sort(
        (a, b) => a.id.localeCompare(b.id),
      );

      const second = await importFakebookFromOutline({
        bookTitle: 'Replacement Title',
        pdfBytes,
        pdfFilename: 'replacement-name.pdf',
        writtenFor: 'Eb',
        projectId: 'proj-second',
        db,
        blobStore,
        getOutlineAndPageCount: async () => ({
          outline: [{ title: 'Different Song', pageNumber: 1, items: [] }],
          pageCount: 99,
        }),
      });

      expect(second.existingBook).toBe(true);
      expect(second.book).toEqual(editedBook);
      expect(second.pdfFile).toEqual(editedPdf);
      expect(second.createdSongs).toBe(0);
      expect(second.reusedSongs).toBe(0);
      expect(second.createdCharts).toBe(0);

      expect(await db.books.count()).toBe(bookCountBefore);
      expect(await db.pdfFiles.count()).toBe(pdfCountBefore);
      expect(await db.books.get(first.book.id)).toEqual(editedBook);
      expect(await db.pdfFiles.get(first.pdfFile.id)).toEqual(editedPdf);
      expect(await db.songs.toArray()).toEqual(songsBefore);
      const chartsAfter = (await db.charts.where('bookId').equals(first.book.id).toArray()).sort(
        (a, b) => a.id.localeCompare(b.id),
      );
      expect(chartsAfter).toEqual(chartsBefore);
      expect(await blobStore.has(first.pdfFile.id)).toBe(true);
    });

    it('refuses to reassign an existing standalone PDF and leaves metadata and blobs untouched', async () => {
      const pdfBytes = new Uint8Array([21, 22, 23, 24]);
      const pdfHash = await sha256Hex(pdfBytes);
      const standalonePdf: PdfFile = {
        id: pdfHash,
        filename: 'solo-horn.pdf',
        aliases: ['solo-alias.pdf'],
        pageCount: 3,
        byteSize: pdfBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'Bb',
        projectIds: ['proj-solo'],
        pageAnchors: [{ bookPage: 1, pdfPage: 1 }],
        createdAt: 1000,
      };
      await db.pdfFiles.put(standalonePdf);

      await expect(
        importFakebookFromOutline({
          bookTitle: 'Should Not Be Created',
          pdfBytes,
          pdfFilename: 'solo-horn.pdf',
          db,
          blobStore,
          getOutlineAndPageCount: async () => ({
            outline: [{ title: 'Song', pageNumber: 1, items: [] }],
            pageCount: 3,
          }),
        }),
      ).rejects.toThrow(/standalone PDF.*Manage Books/);

      expect(await db.books.count()).toBe(0);
      expect(await db.pdfFiles.count()).toBe(1);
      expect(await db.pdfFiles.get(pdfHash)).toEqual(standalonePdf);
      expect(await db.charts.count()).toBe(0);
      expect(await db.songs.count()).toBe(0);
      expect(await blobStore.has(pdfHash)).toBe(false);
    });

    it('refuses to reassign an existing flattened-setlist PDF', async () => {
      const pdfBytes = new Uint8Array([31, 32, 33, 34]);
      const pdfHash = await sha256Hex(pdfBytes);
      const flattenedPdf: PdfFile = {
        id: pdfHash,
        filename: 'flattened-set.pdf',
        aliases: [],
        pageCount: 4,
        byteSize: pdfBytes.byteLength,
        kind: 'flattened-setlist',
        ownerSetlistId: 'setlist-1',
        writtenFor: 'C',
        projectIds: ['proj-set'],
        pageAnchors: [],
        createdAt: 1000,
      };
      await db.pdfFiles.put(flattenedPdf);

      await expect(
        importFakebookFromOutline({
          bookTitle: 'Should Not Be Created',
          pdfBytes,
          pdfFilename: 'flattened-set.pdf',
          db,
          blobStore,
          getOutlineAndPageCount: async () => ({
            outline: [{ title: 'Song', pageNumber: 1, items: [] }],
            pageCount: 4,
          }),
        }),
      ).rejects.toThrow(/flattened setlist PDF.*Manage Books/);

      expect(await db.books.count()).toBe(0);
      expect(await db.pdfFiles.count()).toBe(1);
      expect(await db.pdfFiles.get(pdfHash)).toEqual(flattenedPdf);
      expect(await db.charts.count()).toBe(0);
      expect(await db.songs.count()).toBe(0);
    });

    it('rejects a hash registered as standalone during parsing without touching blobs', async () => {
      const pdfBytes = new Uint8Array([41]);
      const pdfHash = await sha256Hex(pdfBytes);
      const autoStore = new AutoBlobStore(db);
      const has = vi.spyOn(autoStore, 'has');

      await expect(
        importFakebookFromOutline({
          bookTitle: 'Blocked Outline',
          pdfBytes,
          pdfFilename: 'outline.pdf',
          db,
          blobStore: autoStore,
          getOutlineAndPageCount: async () => {
            await withBlobMutationLock(async () => {
              await db.pdfFiles.put({
                id: pdfHash,
                filename: 'standalone.pdf',
                aliases: [],
                pageCount: 3,
                byteSize: pdfBytes.byteLength,
                kind: 'standalone',
                writtenFor: 'C',
                projectIds: [],
                pageAnchors: [],
                createdAt: 1000,
              });
            });
            return parsedOutline;
          },
        }),
      ).rejects.toThrow(/standalone PDF.*Manage Books/);

      expect(has).not.toHaveBeenCalled();
      expect(await db.blobs.get(pdfHash)).toBeUndefined();
      expect(await db.books.count()).toBe(0);
    });

    it('returns the competing outline import without another revision or blob probe', async () => {
      const pdfBytes = new Uint8Array([42]);
      const params = { pdfBytes, pdfFilename: 'outline.pdf', db };
      const autoStore = new AutoBlobStore(db);
      const has = vi.spyOn(autoStore, 'has');
      const parsed = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<typeof parsedOutline>();
      const pending = importFakebookFromOutline({
        ...params,
        bookTitle: 'Second Book',
        blobStore: autoStore,
        getOutlineAndPageCount: () => {
          parsed.resolve();
          return resume.promise;
        },
      });

      await parsed.promise;
      try {
        const winner = await importFakebookFromOutline({
          ...params,
          bookTitle: 'First Book',
          blobStore,
          getOutlineAndPageCount: async () => parsedOutline,
        });
        const revision = await readLibraryControl(db);
        resume.resolve(parsedOutline);

        expect(await pending).toEqual({
          book: winner.book,
          pdfFile: winner.pdfFile,
          createdSongs: 0,
          reusedSongs: 0,
          createdCharts: 0,
          existingBook: true,
        });
        expect(has).not.toHaveBeenCalled();
        expect(await readLibraryControl(db)).toEqual(revision);
        expect(await db.books.count()).toBe(1);
      } finally {
        resume.resolve(parsedOutline);
        await pending;
      }
    });

    it('does not bump revision when a metadata-only writer links the hash during an external write', async () => {
      const pdfBytes = new Uint8Array([43]);
      const book: Book = { id: 'other-book', title: 'Other Book', projectIds: [], updatedAt: 1000 };
      const autoStore = new AutoBlobStore(db);
      vi.spyOn(autoStore, 'has').mockResolvedValue(false);
      vi.spyOn(autoStore, 'prepareForRelink').mockResolvedValue({
        opfsAvailable: true,
        opfsHas: false,
      });
      vi.spyOn(autoStore, 'putInOpfs').mockImplementation(async (hash) => {
        await withLibrary(db, 'rw', ['books', 'pdfFiles'], async ({ books, pdfFiles }) => {
          await books.put(book);
          await pdfFiles.put({
            id: hash,
            filename: 'other.pdf',
            aliases: [],
            pageCount: 3,
            byteSize: pdfBytes.byteLength,
            bookId: book.id,
            kind: 'fakebook',
            writtenFor: 'C',
            projectIds: [],
            pageAnchors: [],
            createdAt: 1000,
          });
        });
      });
      const { revision } = await readLibraryControl(db);

      const result = await importFakebookFromOutline({
        bookTitle: 'Blocked Outline',
        pdfBytes,
        pdfFilename: 'outline.pdf',
        db,
        blobStore: autoStore,
        getOutlineAndPageCount: async () => parsedOutline,
      });

      expect(result).toMatchObject({ book, existingBook: true });
      expect((await readLibraryControl(db)).revision).toBe(revision + 1);
      expect(await db.books.count()).toBe(1);
      expect(await db.charts.count()).toBe(0);
    });

    it('rejects without blob writes when reset completes during parsing', async () => {
      const pdfBytes = new Uint8Array([44]);
      const has = vi.spyOn(blobStore, 'has');
      await expect(
        importFakebookFromOutline({
          bookTitle: 'Stale Outline',
          pdfBytes,
          pdfFilename: 'outline.pdf',
          db,
          blobStore,
          getOutlineAndPageCount: async () => {
            await resetLocalAppData({ db, blobStore });
            return parsedOutline;
          },
        }),
      ).rejects.toThrow(/reset during the operation/);

      expect(has).not.toHaveBeenCalled();
      expect(await db.blobs.count()).toBe(0);
      expect(await db.books.count()).toBe(0);
      expect(await db.pdfFiles.count()).toBe(0);
    });

    it('holds the mutation lock from external blob write through metadata commit', async () => {
      const pdfBytes = new Uint8Array([45]);
      const autoStore = new AutoBlobStore(db);
      vi.spyOn(autoStore, 'has').mockResolvedValue(false);
      vi.spyOn(autoStore, 'prepareForRelink').mockResolvedValue({
        opfsAvailable: true,
        opfsHas: false,
      });
      let nextMutation: Promise<PdfFile | undefined> | undefined;
      vi.spyOn(autoStore, 'putInOpfs').mockImplementation(async (hash) => {
        // Reset and blob cleanup also acquire this lock before touching storage.
        nextMutation = withBlobMutationLock(async () => await db.pdfFiles.get(hash));
      });

      const result = await importFakebookFromOutline({
        bookTitle: 'Locked Outline',
        pdfBytes,
        pdfFilename: 'outline.pdf',
        db,
        blobStore: autoStore,
        getOutlineAndPageCount: async () => parsedOutline,
      });

      expect(await nextMutation).toEqual(result.pdfFile);
    });

    it.each(['idb', 'auto fallback'])(
      'rolls back %s blob bytes on metadata failure',
      async (backend) => {
        const pdfBytes = new Uint8Array([46]);
        const autoStore = new AutoBlobStore(db);
        vi.spyOn(autoStore, 'has').mockResolvedValue(false);
        vi.spyOn(autoStore, 'prepareForRelink').mockResolvedValue({
          opfsAvailable: false,
          opfsHas: false,
        });
        const store = backend === 'idb' ? blobStore : autoStore;
        const put =
          backend === 'idb' ? vi.spyOn(blobStore, 'putUnlocked') : vi.spyOn(autoStore, 'putInIdb');
        const chartPut = vi
          .spyOn(db.charts, 'put')
          .mockRejectedValueOnce(new Error('chart write failed'));
        const control = await readLibraryControl(db);
        try {
          await expect(
            importFakebookFromOutline({
              bookTitle: 'Failed Outline',
              pdfBytes,
              pdfFilename: 'outline.pdf',
              db,
              blobStore: store,
              getOutlineAndPageCount: async () => parsedOutline,
            }),
          ).rejects.toThrow('chart write failed');

          expect(put).toHaveBeenCalledOnce();
          expect(await db.blobs.count()).toBe(0);
          expect(await db.books.count()).toBe(0);
          expect(await db.pdfFiles.count()).toBe(0);
          expect(await db.songs.count()).toBe(0);
          expect(await readLibraryControl(db)).toEqual(control);
        } finally {
          chartPut.mockRestore();
        }
      },
    );
  });

  describe('linkPdfToBook', () => {
    const makeChart = (
      bookId: string,
      overrides: Partial<Chart> & Pick<Chart, 'id' | 'songId'>,
    ): Chart => ({
      bookId,
      pageCount: 2,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
      ...overrides,
    });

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

      const oldPdfAfter = await db.pdfFiles.get(oldImport.pdfFile?.id ?? '');
      expect(oldPdfAfter?.bookId).toBeUndefined();
      expect(await blobStore.has(oldImport.pdfFile?.id ?? '')).toBe(true);

      const chartAfter = await db.charts.get(chartBefore.id);
      expect(chartAfter?.id).toBe(chartBefore.id);
      expect(chartAfter?.pdfId).toBeUndefined();
      expect(chartAfter?.writtenFor).toBeUndefined();
      expect(chartAfter?.supersededPdfHashes).toEqual([oldImport.pdfFile?.id]);
    });

    it('scopes superseded history to affected charts, clears only matching overrides, and preserves calibration', async () => {
      const bookId = 'book:scope';
      const oldBytes = new Uint8Array([31, 32, 33]);
      const newBytes = new Uint8Array([34, 35, 36]);
      const oldHash = await sha256Hex(oldBytes);
      const newHash = await sha256Hex(newBytes);
      const priorHash = 'prior-history-hash';
      const otherPdfHash = 'unrelated-explicit-pdf';
      const oldAnchors = [{ bookPage: 1, pdfPage: 3 }];

      await db.books.put({
        id: bookId,
        title: 'Scope Book',
        projectIds: ['proj-scope'],
        updatedAt: 1000,
      });
      await blobStore.put(oldHash, oldBytes);
      await db.pdfFiles.put({
        id: oldHash,
        filename: 'old.pdf',
        aliases: ['old-alias.pdf'],
        pageCount: 20,
        byteSize: oldBytes.byteLength,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: ['proj-scope'],
        pageAnchors: oldAnchors,
        missingBookPages: [9],
        createdAt: 1000,
      });

      await db.charts.bulkPut([
        makeChart(bookId, {
          id: 'chart-normal',
          songId: 'song-normal',
          bookPage: 3,
          pdfStartPage: 2,
          pdfPages: [2, 3],
          label: 'Normal',
          key: { pitchClass: 0, display: 'C', quality: 'maj' },
          supersededPdfHashes: [priorHash],
          projectIds: ['proj-scope'],
          tags: ['standard'],
        }),
        makeChart(bookId, {
          id: 'chart-written-c',
          songId: 'song-written-c',
          writtenFor: 'C',
        }),
        makeChart(bookId, {
          id: 'chart-pdf-match-other-instrument',
          songId: 'song-pdf-other',
          pdfId: oldHash,
          writtenFor: 'Bb',
        }),
        makeChart(bookId, {
          id: 'chart-pdf-match-same-instrument',
          songId: 'song-pdf-same',
          pdfId: oldHash,
          writtenFor: 'C',
        }),
        makeChart(bookId, {
          id: 'chart-override-existing-history',
          songId: 'song-existing-history',
          writtenFor: 'C',
          supersededPdfHashes: [oldHash],
        }),
        makeChart(bookId, {
          id: 'chart-unrelated-pdf',
          songId: 'song-unrelated-pdf',
          pdfId: otherPdfHash,
          writtenFor: 'C',
        }),
        makeChart(bookId, {
          id: 'chart-unrelated-instrument',
          songId: 'song-unrelated-instrument',
          writtenFor: 'Eb',
        }),
        makeChart(bookId, {
          id: 'chart-chord',
          songId: 'song-chord',
          chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44C^7 Z' },
        }),
      ]);

      const beforeNormal = await db.charts.get('chart-normal');
      const beforeWrittenC = await db.charts.get('chart-written-c');
      const beforePdfOther = await db.charts.get('chart-pdf-match-other-instrument');
      const beforePdfSame = await db.charts.get('chart-pdf-match-same-instrument');
      const beforeExistingHistory = await db.charts.get('chart-override-existing-history');
      const beforeUnrelatedPdf = await db.charts.get('chart-unrelated-pdf');
      const beforeUnrelatedInstrument = await db.charts.get('chart-unrelated-instrument');
      const beforeChord = await db.charts.get('chart-chord');

      const result = await linkPdfToBook({
        bookId,
        pdfBytes: newBytes,
        pdfFilename: 'new.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 20,
      });

      expect(result.unlinkedPreviousPdfId).toBe(oldHash);
      expect(result.pdfFile.id).toBe(newHash);
      expect(result.pdfFile.bookId).toBe(bookId);
      expect(result.updatedCharts).toBe(5);
      expect(result.pdfFile.pageAnchors).toEqual(oldAnchors);
      expect(result.pdfFile.missingBookPages).toEqual([9]);

      const oldPdfAfter = await db.pdfFiles.get(oldHash);
      expect(oldPdfAfter?.bookId).toBeUndefined();
      expect(oldPdfAfter?.pageAnchors).toEqual(oldAnchors);
      expect(oldPdfAfter?.missingBookPages).toEqual([9]);
      expect(await blobStore.has(oldHash)).toBe(true);
      expect(await blobStore.has(newHash)).toBe(true);

      const normalAfter = await db.charts.get('chart-normal');
      expect({ ...(normalAfter ?? {}), updatedAt: 1000 }).toEqual({
        ...(beforeNormal ?? {}),
        supersededPdfHashes: [priorHash, oldHash],
      });
      expect(normalAfter?.updatedAt).toBeGreaterThan(1000);

      const writtenCAfter = await db.charts.get('chart-written-c');
      expect(writtenCAfter?.writtenFor).toBeUndefined();
      expect(writtenCAfter?.supersededPdfHashes).toEqual([oldHash]);
      expect(writtenCAfter?.updatedAt).toBeGreaterThan(1000);
      expect({ ...(writtenCAfter ?? {}), writtenFor: undefined, updatedAt: 1000 }).toEqual({
        ...(beforeWrittenC ?? {}),
        writtenFor: undefined,
        supersededPdfHashes: [oldHash],
      });

      const pdfOtherAfter = await db.charts.get('chart-pdf-match-other-instrument');
      expect(pdfOtherAfter?.pdfId).toBeUndefined();
      expect(pdfOtherAfter?.writtenFor).toBe('Bb');
      expect(pdfOtherAfter?.supersededPdfHashes).toEqual([oldHash]);
      expect(pdfOtherAfter?.updatedAt).toBeGreaterThan(1000);
      expect({ ...(pdfOtherAfter ?? {}), pdfId: undefined, updatedAt: 1000 }).toEqual({
        ...(beforePdfOther ?? {}),
        pdfId: undefined,
        supersededPdfHashes: [oldHash],
      });

      const pdfSameAfter = await db.charts.get('chart-pdf-match-same-instrument');
      expect(pdfSameAfter?.pdfId).toBeUndefined();
      expect(pdfSameAfter?.writtenFor).toBeUndefined();
      expect(pdfSameAfter?.supersededPdfHashes).toEqual([oldHash]);
      expect(pdfSameAfter?.updatedAt).toBeGreaterThan(1000);
      expect({
        ...(pdfSameAfter ?? {}),
        pdfId: undefined,
        writtenFor: undefined,
        updatedAt: 1000,
      }).toEqual({
        ...(beforePdfSame ?? {}),
        pdfId: undefined,
        writtenFor: undefined,
        supersededPdfHashes: [oldHash],
      });

      const existingHistoryAfter = await db.charts.get('chart-override-existing-history');
      expect(existingHistoryAfter?.writtenFor).toBeUndefined();
      expect(existingHistoryAfter?.supersededPdfHashes).toEqual([oldHash]);
      expect(existingHistoryAfter?.updatedAt).toBeGreaterThan(1000);
      expect({ ...(existingHistoryAfter ?? {}), writtenFor: undefined, updatedAt: 1000 }).toEqual({
        ...(beforeExistingHistory ?? {}),
        writtenFor: undefined,
      });

      expect(await db.charts.get('chart-unrelated-pdf')).toEqual(beforeUnrelatedPdf);
      expect(await db.charts.get('chart-unrelated-instrument')).toEqual(beforeUnrelatedInstrument);
      expect(await db.charts.get('chart-chord')).toEqual(beforeChord);
    });

    it('keeps old scan calibration and merges an existing incoming PdfFile without clobbering it', async () => {
      const bookId = 'book:calibration-replace';
      const oldBytes = new Uint8Array([41, 42, 43]);
      const newBytes = new Uint8Array([44, 45, 46]);
      const oldHash = await sha256Hex(oldBytes);
      const newHash = await sha256Hex(newBytes);
      const oldAnchors = [{ bookPage: 1, pdfPage: 4 }];
      const incomingAnchors = [{ bookPage: 1, pdfPage: 8 }];

      await db.books.put({
        id: bookId,
        title: 'Calibration Replace',
        projectIds: ['proj-cal'],
        updatedAt: 1000,
      });
      await db.pdfFiles.bulkPut([
        {
          id: oldHash,
          filename: 'old-cal.pdf',
          aliases: [],
          pageCount: 10,
          byteSize: oldBytes.byteLength,
          bookId,
          kind: 'fakebook',
          writtenFor: 'C',
          projectIds: ['proj-cal'],
          pageAnchors: oldAnchors,
          missingBookPages: [2],
          createdAt: 1000,
        },
        {
          id: newHash,
          filename: 'incoming.pdf',
          aliases: ['existing-alias.pdf'],
          pageCount: 10,
          byteSize: newBytes.byteLength,
          kind: 'fakebook',
          writtenFor: 'C',
          projectIds: ['proj-other'],
          pageAnchors: incomingAnchors,
          missingBookPages: [7],
          createdAt: 1000,
        },
      ]);
      await db.charts.put(makeChart(bookId, { id: 'chart-cal', songId: 'song-cal' }));

      const result = await linkPdfToBook({
        bookId,
        pdfBytes: newBytes,
        pdfFilename: 'new-name.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 10,
      });

      expect(result.pdfFile.pageAnchors).toEqual(incomingAnchors);
      expect(result.pdfFile.missingBookPages).toEqual([7]);
      expect(result.pdfFile.projectIds).toEqual(['proj-other', 'proj-cal']);
      expect(result.pdfFile.aliases).toEqual(['existing-alias.pdf', 'new-name.pdf']);

      const oldAfter = await db.pdfFiles.get(oldHash);
      expect(oldAfter?.bookId).toBeUndefined();
      expect(oldAfter?.pageAnchors).toEqual(oldAnchors);
      expect(oldAfter?.missingBookPages).toEqual([2]);

      const chartAfter = await db.charts.get('chart-cal');
      expect(chartAfter?.supersededPdfHashes).toEqual([oldHash]);
    });

    it('unions and deduplicates superseded history across chained distinct replacements', async () => {
      const bookId = 'book:chain';
      const bytesA = new Uint8Array([51]);
      const bytesB = new Uint8Array([52]);
      const bytesC = new Uint8Array([53]);
      const hashA = await sha256Hex(bytesA);
      const hashB = await sha256Hex(bytesB);
      const hashC = await sha256Hex(bytesC);

      await db.books.put({ id: bookId, title: 'Chain Book', projectIds: [], updatedAt: 1000 });
      await db.charts.put(
        makeChart(bookId, {
          id: 'chart-chain',
          songId: 'song-chain',
          supersededPdfHashes: ['seed', 'seed'],
        }),
      );

      const first = await linkPdfToBook({
        bookId,
        pdfBytes: bytesA,
        pdfFilename: 'a.pdf',
        writtenFor: 'C',
        db,
        blobStore,
        getPageCount: async () => 5,
      });
      expect(first.unlinkedPreviousPdfId).toBeUndefined();
      expect(first.updatedCharts).toBe(0);
      expect((await db.charts.get('chart-chain'))?.supersededPdfHashes).toEqual(['seed', 'seed']);

      const second = await linkPdfToBook({
        bookId,
        pdfBytes: bytesB,
        pdfFilename: 'b.pdf',
        writtenFor: 'C',
        db,
        blobStore,
        getPageCount: async () => 5,
      });
      expect(second.unlinkedPreviousPdfId).toBe(hashA);
      expect(second.updatedCharts).toBe(1);
      expect((await db.charts.get('chart-chain'))?.supersededPdfHashes).toEqual(['seed', hashA]);
      expect((await db.pdfFiles.get(hashA))?.bookId).toBeUndefined();
      expect(await blobStore.has(hashA)).toBe(true);

      const third = await linkPdfToBook({
        bookId,
        pdfBytes: bytesC,
        pdfFilename: 'c.pdf',
        writtenFor: 'C',
        db,
        blobStore,
        getPageCount: async () => 5,
      });
      expect(third.unlinkedPreviousPdfId).toBe(hashB);
      expect(third.updatedCharts).toBe(1);

      const chartAfter = await db.charts.get('chart-chain');
      const history = chartAfter?.supersededPdfHashes ?? [];
      expect(history).toEqual(['seed', hashA, hashB]);
      expect(new Set(history).size).toBe(3);
      expect((await db.pdfFiles.get(hashB))?.bookId).toBeUndefined();
      expect((await db.pdfFiles.get(hashA))?.bookId).toBeUndefined();
      expect((await db.pdfFiles.get(hashC))?.bookId).toBe(bookId);
      expect(await blobStore.has(hashA)).toBe(true);
      expect(await blobStore.has(hashB)).toBe(true);
      expect(await blobStore.has(hashC)).toBe(true);
    });

    it('does not mutate overrides or history on first link, same hash, or disabled replacement', async () => {
      const bytesA = new Uint8Array([61]);
      const hashA = await sha256Hex(bytesA);

      const firstBookId = 'book:noop-first';
      await db.books.put({ id: firstBookId, title: 'First Link', projectIds: [], updatedAt: 1000 });
      await db.charts.put(
        makeChart(firstBookId, {
          id: 'chart-first',
          songId: 'song-first',
          pdfId: 'explicit-before-first-link',
          writtenFor: 'C',
          supersededPdfHashes: ['seed-history'],
        }),
      );
      const firstBefore = await db.charts.get('chart-first');
      const firstResult = await linkPdfToBook({
        bookId: firstBookId,
        pdfBytes: bytesA,
        pdfFilename: 'a.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 3,
      });
      expect(firstResult.unlinkedPreviousPdfId).toBeUndefined();
      expect(firstResult.updatedCharts).toBe(0);
      expect(await db.charts.get('chart-first')).toEqual(firstBefore);

      const sameBookId = 'book:noop-same';
      await db.books.put({ id: sameBookId, title: 'Same Hash', projectIds: [], updatedAt: 1000 });
      await db.pdfFiles.put({
        id: hashA,
        filename: 'a.pdf',
        aliases: [],
        pageCount: 3,
        byteSize: bytesA.byteLength,
        bookId: sameBookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.put(
        makeChart(sameBookId, {
          id: 'chart-same',
          songId: 'song-same',
          pdfId: hashA,
          writtenFor: 'C',
          supersededPdfHashes: ['seed-history'],
        }),
      );
      const sameBefore = await db.charts.get('chart-same');
      const sameResult = await linkPdfToBook({
        bookId: sameBookId,
        pdfBytes: bytesA,
        pdfFilename: 'a.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 3,
      });
      expect(sameResult.unlinkedPreviousPdfId).toBeUndefined();
      expect(sameResult.updatedCharts).toBe(0);
      expect((await db.pdfFiles.get(hashA))?.bookId).toBe(sameBookId);
      expect(await db.charts.get('chart-same')).toEqual(sameBefore);

      const bytesC = new Uint8Array([63]);
      const bytesD = new Uint8Array([64]);
      const hashC = await sha256Hex(bytesC);
      const hashD = await sha256Hex(bytesD);
      const disabledBookId = 'book:noop-disabled';
      await db.books.put({
        id: disabledBookId,
        title: 'Disabled',
        projectIds: [],
        updatedAt: 1000,
      });
      await db.pdfFiles.put({
        id: hashC,
        filename: 'c.pdf',
        aliases: [],
        pageCount: 3,
        byteSize: bytesC.byteLength,
        bookId: disabledBookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.put(
        makeChart(disabledBookId, {
          id: 'chart-disabled',
          songId: 'song-disabled',
          pdfId: hashC,
          writtenFor: 'C',
          supersededPdfHashes: ['seed-history'],
        }),
      );
      const disabledBefore = await db.charts.get('chart-disabled');
      const disabledResult = await linkPdfToBook({
        bookId: disabledBookId,
        pdfBytes: bytesD,
        pdfFilename: 'd.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: false,
        db,
        blobStore,
        getPageCount: async () => 3,
      });
      expect(disabledResult.unlinkedPreviousPdfId).toBeUndefined();
      expect(disabledResult.pdfFile.id).toBe(hashD);
      expect(disabledResult.updatedCharts).toBe(0);
      expect((await db.pdfFiles.get(hashC))?.bookId).toBe(disabledBookId);
      expect(await db.charts.get('chart-disabled')).toEqual(disabledBefore);
    });

    it('does not rewrite an affected chart that already records the replaced hash without overrides', async () => {
      const bookId = 'book:already-recorded';
      const oldBytes = new Uint8Array([71]);
      const newBytes = new Uint8Array([72]);
      const oldHash = await sha256Hex(oldBytes);
      const newHash = await sha256Hex(newBytes);

      await db.books.put({
        id: bookId,
        title: 'Already Recorded',
        projectIds: [],
        updatedAt: 1000,
      });
      await db.pdfFiles.put({
        id: oldHash,
        filename: 'old.pdf',
        aliases: [],
        pageCount: 3,
        byteSize: oldBytes.byteLength,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.put(
        makeChart(bookId, {
          id: 'chart-already',
          songId: 'song-already',
          supersededPdfHashes: ['older', oldHash],
        }),
      );
      const before = await db.charts.get('chart-already');

      const result = await linkPdfToBook({
        bookId,
        pdfBytes: newBytes,
        pdfFilename: 'new.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 3,
      });

      expect(result.unlinkedPreviousPdfId).toBe(oldHash);
      expect(result.pdfFile.id).toBe(newHash);
      expect(result.updatedCharts).toBe(0);
      expect(await db.charts.get('chart-already')).toEqual(before);
    });

    it('rejects A→B→A before any writes when an affected no-write chart already records incoming A', async () => {
      const bookId = 'book:reactivate';
      const bytesA = new Uint8Array([81]);
      const bytesB = new Uint8Array([82]);
      const hashA = await sha256Hex(bytesA);
      const hashB = await sha256Hex(bytesB);

      await db.books.put({ id: bookId, title: 'Reactivate', projectIds: [], updatedAt: 1000 });
      await blobStore.put(hashB, bytesB);
      await db.pdfFiles.bulkPut([
        {
          id: hashB,
          filename: 'b.pdf',
          aliases: [],
          pageCount: 2,
          byteSize: bytesB.byteLength,
          bookId,
          kind: 'fakebook',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: 1000,
        },
        {
          id: hashA,
          filename: 'a.pdf',
          aliases: [],
          pageCount: 2,
          byteSize: bytesA.byteLength,
          kind: 'fakebook',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: 1000,
        },
      ]);
      await db.charts.put(
        makeChart(bookId, {
          id: 'chart-no-write',
          songId: 'song-no-write',
          supersededPdfHashes: [hashA, hashB],
        }),
      );

      const booksBefore = await db.books.toArray();
      const pdfsBefore = await db.pdfFiles.toArray();
      const chartsBefore = await db.charts.toArray();
      const blobsBefore = await db.blobs.toArray();

      const blobPutSpy = vi.spyOn(blobStore, 'put');
      const pdfPutSpy = vi.spyOn(db.pdfFiles, 'put');
      const chartPutSpy = vi.spyOn(db.charts, 'put');
      const bookPutSpy = vi.spyOn(db.books, 'put');

      let caught: unknown;
      try {
        await linkPdfToBook({
          bookId,
          pdfBytes: bytesA,
          pdfFilename: 'a.pdf',
          writtenFor: 'C',
          replaceExistingForInstrument: true,
          db,
          blobStore,
          getPageCount: async () => 2,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toMatch(/previously superseded/i);
      expect(message).toMatch(/cannot be reactivated/i);
      expect(message).toContain(bookId);
      expect(message).toContain('C');

      expect(blobPutSpy).not.toHaveBeenCalled();
      expect(pdfPutSpy).not.toHaveBeenCalled();
      expect(chartPutSpy).not.toHaveBeenCalled();
      expect(bookPutSpy).not.toHaveBeenCalled();

      expect(await db.books.toArray()).toEqual(booksBefore);
      expect(await db.pdfFiles.toArray()).toEqual(pdfsBefore);
      expect(await db.charts.toArray()).toEqual(chartsBefore);
      expect(await db.blobs.toArray()).toEqual(blobsBefore);
      expect(await db.blobs.get(hashA)).toBeUndefined();

      expect((await db.pdfFiles.get(hashB))?.bookId).toBe(bookId);
      expect((await db.pdfFiles.get(hashA))?.bookId).toBeUndefined();
      const chartAfter = await db.charts.get('chart-no-write');
      expect(chartAfter?.supersededPdfHashes).toEqual([hashA, hashB]);
      expect(chartAfter?.pdfId).toBeUndefined();
      expect(chartAfter?.writtenFor).toBeUndefined();
      expect(chartAfter?.updatedAt).toBe(1000);

      blobPutSpy.mockRestore();
      pdfPutSpy.mockRestore();
      chartPutSpy.mockRestore();
      bookPutSpy.mockRestore();
    });

    it('allows zero-eligible-chart A→B→A relinks without history or rejection', async () => {
      const bookId = 'book:zero-eligible';
      const bytesA = new Uint8Array([91]);
      const bytesB = new Uint8Array([92]);
      const hashA = await sha256Hex(bytesA);
      const hashB = await sha256Hex(bytesB);

      await db.books.put({
        id: bookId,
        title: 'Zero Eligible',
        projectIds: ['proj-zero'],
        updatedAt: 1000,
      });
      const bookBefore = await db.books.get(bookId);
      await blobStore.put(hashA, bytesA);
      await db.pdfFiles.put({
        id: hashA,
        filename: 'a.pdf',
        aliases: [],
        pageCount: 4,
        byteSize: bytesA.byteLength,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: ['proj-zero'],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.bulkPut([
        makeChart(bookId, {
          id: 'chart-zero-chord',
          songId: 'song-zero-chord',
          chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44C^7 Z' },
        }),
        makeChart(bookId, {
          id: 'chart-zero-unrelated-pdf',
          songId: 'song-zero-pdf',
          pdfId: 'other-pdf',
          writtenFor: 'C',
        }),
        makeChart(bookId, {
          id: 'chart-zero-unrelated-instrument',
          songId: 'song-zero-inst',
          writtenFor: 'Eb',
        }),
      ]);
      const chartsBefore = await db.charts.toArray();

      const first = await linkPdfToBook({
        bookId,
        pdfBytes: bytesB,
        pdfFilename: 'b.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 4,
      });
      expect(first.unlinkedPreviousPdfId).toBe(hashA);
      expect(first.pdfFile.id).toBe(hashB);
      expect(first.updatedCharts).toBe(0);
      expect(await db.charts.toArray()).toEqual(chartsBefore);
      expect((await db.pdfFiles.get(hashA))?.bookId).toBeUndefined();
      expect((await db.pdfFiles.get(hashB))?.bookId).toBe(bookId);
      expect(await db.books.get(bookId)).toEqual(bookBefore);

      const second = await linkPdfToBook({
        bookId,
        pdfBytes: bytesA,
        pdfFilename: 'a.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore,
        getPageCount: async () => 4,
      });
      expect(second.unlinkedPreviousPdfId).toBe(hashB);
      expect(second.pdfFile.id).toBe(hashA);
      expect(second.pdfFile.bookId).toBe(bookId);
      expect(second.updatedCharts).toBe(0);
      expect(await db.charts.toArray()).toEqual(chartsBefore);
      expect((await db.pdfFiles.get(hashB))?.bookId).toBeUndefined();
      expect((await db.pdfFiles.get(hashA))?.bookId).toBe(bookId);
      expect(await db.books.get(bookId)).toEqual(bookBefore);
      expect(await blobStore.has(hashA)).toBe(true);
      expect(await blobStore.has(hashB)).toBe(true);
    });

    it('serializes concurrent chart edits with replacement writes without lost updates', async () => {
      const bookId = 'book:concurrent-chart-edit';
      const oldBytes = new Uint8Array([101]);
      const newBytes = new Uint8Array([102]);
      const oldHash = await sha256Hex(oldBytes);
      const newHash = await sha256Hex(newBytes);

      await db.books.put({
        id: bookId,
        title: 'Concurrent Chart Edit',
        projectIds: [],
        updatedAt: 1000,
      });
      await blobStore.put(oldHash, oldBytes);
      await db.pdfFiles.put({
        id: oldHash,
        filename: 'old.pdf',
        aliases: [],
        pageCount: 2,
        byteSize: oldBytes.byteLength,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.put(
        makeChart(bookId, {
          id: 'chart-concurrent-edit',
          songId: 'song-concurrent-edit',
          label: 'original',
        }),
      );

      let releaseBlobCheck!: () => void;
      let blobCheckStarted = false;
      const blobCheckGate = new Promise<void>((resolve) => {
        releaseBlobCheck = resolve;
      });

      const delayedBlobStore = new IdbBlobStore(db);
      const originalHas = delayedBlobStore.has.bind(delayedBlobStore);
      vi.spyOn(delayedBlobStore, 'has').mockImplementation((hash) => {
        if (hash === newHash) {
          blobCheckStarted = true;
          // This test gate models external work. Production IDB fallback does
          // not need waitFor because it starts in the resumed callback.
          return Dexie.waitFor(blobCheckGate).then(() => originalHas(hash));
        }
        return originalHas(hash);
      });

      const linkPromise = linkPdfToBook({
        bookId,
        pdfBytes: newBytes,
        pdfFilename: 'new.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore: delayedBlobStore,
        getPageCount: async () => 2,
      });

      while (!blobCheckStarted) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      const concurrentEditPromise = db.transaction('rw', db.charts, async () => {
        const chart = await db.charts.get('chart-concurrent-edit');
        if (!chart) throw new Error('Expected chart-concurrent-edit to exist');
        await db.charts.put({ ...chart, label: 'edited-concurrently' });
      });

      // Give the concurrent writer a chance to queue behind the link transaction.
      await new Promise((resolve) => setTimeout(resolve, 0));
      releaseBlobCheck();

      const [result] = await Promise.all([linkPromise, concurrentEditPromise]);
      expect(result.unlinkedPreviousPdfId).toBe(oldHash);
      expect(result.updatedCharts).toBe(1);

      const chartAfter = await db.charts.get('chart-concurrent-edit');
      expect(chartAfter?.label).toBe('edited-concurrently');
      expect(chartAfter?.supersededPdfHashes).toEqual([oldHash]);
    });

    it('keeps exactly one active scan when two replacement relinks race', async () => {
      const bookId = 'book:concurrent-relinks';
      const oldBytes = new Uint8Array([111]);
      const bytesB = new Uint8Array([112]);
      const bytesC = new Uint8Array([113]);
      const oldHash = await sha256Hex(oldBytes);
      const hashB = await sha256Hex(bytesB);
      const hashC = await sha256Hex(bytesC);

      await db.books.put({
        id: bookId,
        title: 'Concurrent Relinks',
        projectIds: [],
        updatedAt: 1000,
      });
      await blobStore.put(oldHash, oldBytes);
      await db.pdfFiles.put({
        id: oldHash,
        filename: 'old.pdf',
        aliases: [],
        pageCount: 2,
        byteSize: oldBytes.byteLength,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.put(
        makeChart(bookId, {
          id: 'chart-concurrent-relink',
          songId: 'song-concurrent-relink',
        }),
      );

      let arrivals = 0;
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const getPageCount = async () => {
        arrivals++;
        if (arrivals === 2) {
          releaseGate();
        }
        await gate;
        return 2;
      };

      const [resultB, resultC] = await Promise.all([
        linkPdfToBook({
          bookId,
          pdfBytes: bytesB,
          pdfFilename: 'b.pdf',
          writtenFor: 'C',
          replaceExistingForInstrument: true,
          db,
          blobStore,
          getPageCount,
        }),
        linkPdfToBook({
          bookId,
          pdfBytes: bytesC,
          pdfFilename: 'c.pdf',
          writtenFor: 'C',
          replaceExistingForInstrument: true,
          db,
          blobStore,
          getPageCount,
        }),
      ]);

      const activeScans = (await db.pdfFiles.where('bookId').equals(bookId).toArray()).filter(
        (pdf) => pdf.writtenFor === 'C',
      );
      expect(activeScans).toHaveLength(1);
      const activeId = activeScans[0].id;
      expect([hashB, hashC]).toContain(activeId);

      const supersededNewHash = activeId === hashB ? hashC : hashB;
      expect((await db.pdfFiles.get(oldHash))?.bookId).toBeUndefined();
      expect((await db.pdfFiles.get(supersededNewHash))?.bookId).toBeUndefined();
      expect(new Set([resultB.unlinkedPreviousPdfId, resultC.unlinkedPreviousPdfId])).toEqual(
        new Set([oldHash, supersededNewHash]),
      );

      const chartAfter = await db.charts.get('chart-concurrent-relink');
      expect(chartAfter?.supersededPdfHashes).toEqual([oldHash, supersededNewHash]);
    });

    it('acquires mutation ownership before the relink transaction and uses lock-free injected IDB writes', async () => {
      const activeLocks = new Set<string>();
      const queues = new Map<string, Promise<unknown>>();
      const locks = {
        request<T>(name: string, _options: LockOptions, callback: () => Promise<T>): Promise<T> {
          const result = (queues.get(name) ?? Promise.resolve()).then(async () => {
            activeLocks.add(name);
            try {
              return await callback();
            } finally {
              activeLocks.delete(name);
            }
          });
          queues.set(
            name,
            result.catch(() => undefined),
          );
          return result;
        },
      };
      const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
      const putSpy = vi.spyOn(blobStore, 'put');
      const putUnlockedSpy = vi.spyOn(blobStore, 'putUnlocked');
      const originalBooksGet = db.books.get.bind(db.books);
      let lockHeldDuringTransaction = false;
      const booksGetSpy = vi.spyOn(db.books, 'get').mockImplementation((id) => {
        lockHeldDuringTransaction = activeLocks.has('hipfolio:blob-mutation');
        return originalBooksGet(id);
      });

      try {
        const bookId = 'book:locked-relink';
        await db.books.put({
          id: bookId,
          title: 'Locked Relink',
          projectIds: [],
          updatedAt: 1000,
        });
        const bytes = new Uint8Array([131, 132, 133]);
        const result = await linkPdfToBook({
          bookId,
          pdfBytes: bytes,
          pdfFilename: 'locked.pdf',
          writtenFor: 'C',
          db,
          blobStore,
          getPageCount: async () => 2,
        });

        expect(result.pdfFile.bookId).toBe(bookId);
        expect(putSpy).not.toHaveBeenCalled();
        expect(putUnlockedSpy).toHaveBeenCalledTimes(1);
        expect(lockHeldDuringTransaction).toBe(true);
        expect(activeLocks.size).toBe(0);
      } finally {
        putSpy.mockRestore();
        putUnlockedSpy.mockRestore();
        booksGetSpy.mockRestore();
        if (originalLocks) {
          Object.defineProperty(navigator, 'locks', originalLocks);
        } else {
          Reflect.deleteProperty(navigator, 'locks');
        }
      }
    });

    it('does not probe OPFS or touch blobs when the preflight rejection fires', async () => {
      const bookId = 'book:reject-no-probe';
      const bytesA = new Uint8Array([114]);
      const bytesB = new Uint8Array([115]);
      const hashA = await sha256Hex(bytesA);
      const hashB = await sha256Hex(bytesB);

      await db.books.put({ id: bookId, title: 'Reject No Probe', projectIds: [], updatedAt: 1000 });
      await blobStore.put(hashB, bytesB);
      await db.pdfFiles.put({
        id: hashB,
        filename: 'b.pdf',
        aliases: [],
        pageCount: 2,
        byteSize: bytesB.byteLength,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.put(
        makeChart(bookId, {
          id: 'chart-reject-no-probe',
          songId: 'song-reject-no-probe',
          supersededPdfHashes: [hashA, hashB],
        }),
      );

      const autoStore = new AutoBlobStore(db);
      const hasSpy = vi.spyOn(autoStore, 'has');
      const putSpy = vi.spyOn(autoStore, 'put');
      const prepareSpy = vi.spyOn(autoStore, 'prepareForRelink');
      const putInIdbSpy = vi.spyOn(autoStore, 'putInIdb');
      const putInOpfsSpy = vi.spyOn(autoStore, 'putInOpfs');
      const getDirectory = vi.fn(async () => {
        await Promise.resolve();
        throw new Error('OPFS probe should not run on rejected link');
      });
      const originalStorage = navigator.storage;
      Object.defineProperty(navigator, 'storage', {
        value: { getDirectory },
        configurable: true,
      });

      try {
        await expect(
          linkPdfToBook({
            bookId,
            pdfBytes: bytesA,
            pdfFilename: 'a.pdf',
            writtenFor: 'C',
            replaceExistingForInstrument: true,
            db,
            blobStore: autoStore,
            getPageCount: async () => 2,
          }),
        ).rejects.toThrow(/previously superseded/i);

        expect(getDirectory).not.toHaveBeenCalled();
        expect(hasSpy).not.toHaveBeenCalled();
        expect(putSpy).not.toHaveBeenCalled();
        expect(prepareSpy).not.toHaveBeenCalled();
        expect(putInIdbSpy).not.toHaveBeenCalled();
        expect(putInOpfsSpy).not.toHaveBeenCalled();
        expect(await db.blobs.get(hashA)).toBeUndefined();
        expect((await db.pdfFiles.get(hashB))?.bookId).toBe(bookId);
      } finally {
        hasSpy.mockRestore();
        putSpy.mockRestore();
        prepareSpy.mockRestore();
        putInIdbSpy.mockRestore();
        putInOpfsSpy.mockRestore();
        Object.defineProperty(navigator, 'storage', {
          value: originalStorage,
          configurable: true,
        });
      }
    });

    it('uses same-DB IDB fallback from the resumed transaction after an async OPFS probe', async () => {
      const bookId = 'book:auto-fallback';
      const pdfBytes = new Uint8Array([121, 122, 123]);
      const pdfHash = await sha256Hex(pdfBytes);
      await db.books.put({
        id: bookId,
        title: 'Auto Fallback',
        projectIds: [],
        updatedAt: 1000,
      });

      let fallbackSawActiveBlobTransaction = false;
      // Start the rejection timer inside the mock, just as a real browser
      // storage request would. isOpfsSupported handles the rejection directly.
      const getDirectory = vi.fn(
        () =>
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => reject(new Error('OPFS unavailable')), 0);
          }),
      );
      const originalStorage = navigator.storage;
      Object.defineProperty(navigator, 'storage', {
        value: { getDirectory },
        configurable: true,
      });

      try {
        const autoStore = new AutoBlobStore(db);
        const originalHasInIdb = autoStore.hasInIdb.bind(autoStore);
        vi.spyOn(autoStore, 'hasInIdb').mockImplementation((hash) => {
          const transaction = Dexie.currentTransaction;
          fallbackSawActiveBlobTransaction = Boolean(
            transaction?.active &&
              transaction.db === db &&
              transaction.storeNames.includes('blobs'),
          );
          return originalHasInIdb(hash);
        });

        const result = await linkPdfToBook({
          bookId,
          pdfBytes,
          pdfFilename: 'fallback.pdf',
          writtenFor: 'C',
          db,
          blobStore: autoStore,
          getPageCount: async () => 2,
        });

        expect(getDirectory).toHaveBeenCalledTimes(1);
        expect(fallbackSawActiveBlobTransaction).toBe(true);
        expect(result.pdfFile.id).toBe(pdfHash);
        expect((await db.pdfFiles.get(pdfHash))?.bookId).toBe(bookId);
        const stored = await db.blobs.get(pdfHash);
        expect(stored?.bytes).toEqual(pdfBytes);
      } finally {
        Object.defineProperty(navigator, 'storage', {
          value: originalStorage,
          configurable: true,
        });
      }
    });

    it('reuses the active bank’s selected private blob without a legacy write', async () => {
      const bookId = 'book:private-scan';
      const pdfBytes = new Uint8Array([120, 121]);
      const hash = await sha256Hex(pdfBytes);
      const objectId = 'private-scan';
      const bank = libraryBank(db, 'B');
      await bank.books.put({ id: bookId, title: 'Private Scan', projectIds: [], updatedAt: 1 });
      await db.restoreObjects.put({
        id: objectId,
        hash,
        size: pdfBytes.byteLength,
        backend: 'idb',
        state: 'verified',
        chunkCount: 1,
      });
      // fake-indexeddb's structured clone preserves native Blobs, not happy-dom Blobs.
      vi.stubGlobal('Blob', NativeBlob);
      try {
        await db.blobChunks.put({ objectId, index: 0, offset: 0, data: new Blob([pdfBytes]) });
        await bank.blobCatalog.put({ hash, kind: 'private', objectId });
        await db.libraryControl.put({ id: 'library', bank: 'B', revision: 1 });

        const autoStore = new AutoBlobStore(db);
        const prepare = vi.spyOn(autoStore, 'prepareForRelink').mockResolvedValue({
          opfsAvailable: false,
          opfsHas: false,
        });
        await linkPdfToBook({
          bookId,
          pdfBytes,
          pdfFilename: 'scan.pdf',
          writtenFor: 'C',
          db,
          blobStore: autoStore,
          getPageCount: async () => 2,
        });

        expect(prepare).not.toHaveBeenCalled();
        expect(await db.blobs.get(hash)).toBeUndefined();
        expect(await autoStore.get(hash)).toEqual(pdfBytes);
        expect((await bank.pdfFiles.get(hash))?.bookId).toBe(bookId);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('does not duplicate an IDB blob into OPFS after an OPFS lookup miss', async () => {
      const bookId = 'book:opfs-idb-lookup';
      const pdfBytes = new Uint8Array([126, 127, 128]);
      const pdfHash = await sha256Hex(pdfBytes);
      await db.books.put({
        id: bookId,
        title: 'OPFS IDB Lookup',
        projectIds: [],
        updatedAt: 1000,
      });
      await db.blobs.put({ hash: pdfHash, bytes: pdfBytes });

      const autoStore = new AutoBlobStore(db);
      vi.spyOn(autoStore, 'prepareForRelink').mockResolvedValue({
        opfsAvailable: true,
        opfsHas: false,
      });
      const putInOpfsSpy = vi.spyOn(autoStore, 'putInOpfs').mockResolvedValue();
      const putInIdbSpy = vi.spyOn(autoStore, 'putInIdb').mockResolvedValue();

      const result = await linkPdfToBook({
        bookId,
        pdfBytes,
        pdfFilename: 'existing-idb.pdf',
        writtenFor: 'C',
        db,
        blobStore: autoStore,
        getPageCount: async () => 2,
      });

      expect(result.pdfFile.id).toBe(pdfHash);
      expect(putInOpfsSpy).not.toHaveBeenCalled();
      expect(putInIdbSpy).not.toHaveBeenCalled();
      expect((await db.blobs.get(pdfHash))?.bytes).toEqual(pdfBytes);
    });

    it('resumes the transaction after a delayed external OPFS put', async () => {
      const bookId = 'book:delayed-opfs-put';
      const pdfBytes = new Uint8Array([129, 130, 131]);
      const pdfHash = await sha256Hex(pdfBytes);
      await db.books.put({
        id: bookId,
        title: 'Delayed OPFS Put',
        projectIds: [],
        updatedAt: 1000,
      });

      const autoStore = new AutoBlobStore(db);
      vi.spyOn(autoStore, 'prepareForRelink').mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ opfsAvailable: true, opfsHas: false }), 0);
          }),
      );
      let opfsBytes: Uint8Array | undefined;
      const putInOpfsSpy = vi.spyOn(autoStore, 'putInOpfs').mockImplementation(
        (_hash, bytes) =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              opfsBytes = bytes;
              resolve();
            }, 0);
          }),
      );
      const putInIdbSpy = vi.spyOn(autoStore, 'putInIdb').mockResolvedValue();

      const result = await linkPdfToBook({
        bookId,
        pdfBytes,
        pdfFilename: 'opfs.pdf',
        writtenFor: 'C',
        db,
        blobStore: autoStore,
        getPageCount: async () => 2,
      });

      expect(result.pdfFile.id).toBe(pdfHash);
      expect(putInOpfsSpy).toHaveBeenCalledWith(pdfHash, pdfBytes);
      expect(putInIdbSpy).not.toHaveBeenCalled();
      expect(opfsBytes).toEqual(pdfBytes);
      expect((await db.pdfFiles.get(pdfHash))?.bookId).toBe(bookId);
      expect(await db.blobs.get(pdfHash)).toBeUndefined();
    });

    it('rolls back cold IDB fallback on metadata failure and retains old data on retry', async () => {
      const bookId = 'book:auto-rollback';
      const oldBytes = new Uint8Array([124]);
      const newBytes = new Uint8Array([125]);
      const oldHash = await sha256Hex(oldBytes);
      const newHash = await sha256Hex(newBytes);

      await db.books.put({
        id: bookId,
        title: 'Auto Rollback',
        projectIds: [],
        updatedAt: 1000,
      });
      await blobStore.put(oldHash, oldBytes);
      await db.pdfFiles.put({
        id: oldHash,
        filename: 'old.pdf',
        aliases: [],
        pageCount: 2,
        byteSize: oldBytes.byteLength,
        bookId,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1000,
      });
      await db.charts.put(
        makeChart(bookId, {
          id: 'chart-auto-rollback',
          songId: 'song-auto-rollback',
        }),
      );

      const autoStore = new AutoBlobStore(db);
      const blobPutSpy = vi.spyOn(autoStore, 'putInIdb');
      const chartPutSpy = vi
        .spyOn(db.charts, 'put')
        .mockRejectedValueOnce(new Error('simulated metadata write failure'));

      try {
        await expect(
          linkPdfToBook({
            bookId,
            pdfBytes: newBytes,
            pdfFilename: 'new.pdf',
            writtenFor: 'C',
            replaceExistingForInstrument: true,
            db,
            blobStore: autoStore,
            getPageCount: async () => 2,
          }),
        ).rejects.toThrow('simulated metadata write failure');

        expect(blobPutSpy).toHaveBeenCalledTimes(1);
        expect(blobPutSpy).toHaveBeenCalledWith(newHash, newBytes);
        expect(await db.blobs.get(newHash)).toBeUndefined();
        expect(await db.pdfFiles.get(newHash)).toBeUndefined();
        expect((await db.pdfFiles.get(oldHash))?.bookId).toBe(bookId);
        expect((await db.blobs.get(oldHash))?.bytes).toEqual(oldBytes);
        const chartAfter = await db.charts.get('chart-auto-rollback');
        expect(chartAfter?.supersededPdfHashes).toEqual([]);
        expect(chartAfter?.updatedAt).toBe(1000);

        chartPutSpy.mockRestore();
        const retryResult = await linkPdfToBook({
          bookId,
          pdfBytes: newBytes,
          pdfFilename: 'new.pdf',
          writtenFor: 'C',
          replaceExistingForInstrument: true,
          db,
          blobStore: autoStore,
          getPageCount: async () => 2,
        });

        expect(retryResult.unlinkedPreviousPdfId).toBe(oldHash);
        expect(retryResult.updatedCharts).toBe(1);
        expect(blobPutSpy).toHaveBeenCalledTimes(2);
        expect((await db.blobs.get(newHash))?.bytes).toEqual(newBytes);
        expect((await db.pdfFiles.get(newHash))?.bookId).toBe(bookId);
        expect(await db.pdfFiles.get(oldHash)).toBeDefined();
        expect((await db.pdfFiles.get(oldHash))?.bookId).toBeUndefined();
        expect((await db.blobs.get(oldHash))?.bytes).toEqual(oldBytes);
        expect((await db.charts.get('chart-auto-rollback'))?.supersededPdfHashes).toEqual([
          oldHash,
        ]);
      } finally {
        blobPutSpy.mockRestore();
        chartPutSpy.mockRestore();
      }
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

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let capturedSignal: AbortSignal | undefined;
      let onFetch!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        onFetch = resolve;
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        onFetch();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      });

      try {
        const syncPromise = syncInstalledCuratedIndexes({ db });
        await fetchStarted;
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
