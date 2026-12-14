import { beforeEach, describe, expect, it } from 'vitest';
import { PdfFileSchema, ProjectSchema } from '../model/schemas';
import { AutoBlobStore, IdbBlobStore } from './blobStore';
import {
  createDb,
  putBook,
  putChart,
  putPdfFile,
  putSetlist,
  putSong,
  type StandBookDb,
} from './db';
import { sha256Hex } from './hash';

describe('storage & database', () => {
  it('computes deterministic sha256Hex hashes', async () => {
    const data = new TextEncoder().encode('Hello Sheet Music PWA');
    const hash1 = await sha256Hex(data);
    const hash2 = await sha256Hex(data);

    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA-256 hex string length
  });

  describe('StandBookDb and validated write helpers', () => {
    let testDb: StandBookDb;

    beforeEach(async () => {
      testDb = createDb(`test-db-${Math.random()}`);
      await testDb.open();
    });

    it('rejects invalid Zod payloads in write helpers', async () => {
      // Missing id or invalid types for Book
      await expect(
        putBook({ title: 123 } as unknown as Parameters<typeof putBook>[0], testDb),
      ).rejects.toThrow();
    });

    it('stores and retrieves valid Book, PdfFile, Song, Chart, and Setlist records', async () => {
      const now = Date.now();

      // 1. Book
      const bookId = await putBook(
        {
          id: 'book-1',
          title: 'Fake Book Vol. 1',
          projectIds: ['proj-1'],
          updatedAt: now,
        },
        testDb,
      );
      expect(bookId).toBe('book-1');
      const retrievedBook = await testDb.books.get('book-1');
      expect(retrievedBook?.title).toBe('Fake Book Vol. 1');

      // 2. PdfFile
      const pdfId = await putPdfFile(
        {
          id: 'pdf-1',
          filename: 'fake_book.pdf',
          pageCount: 100,
          byteSize: 10240,
          writtenFor: 'C',
          createdAt: now,
        },
        testDb,
      );
      expect(pdfId).toBe('pdf-1');

      // 3. Song
      const songId = await putSong(
        {
          id: 'song-1',
          title: 'Autumn Leaves',
          normalizedTitle: 'autumn leaves',
          updatedAt: now,
        },
        testDb,
      );
      expect(songId).toBe('song-1');

      // 4. Chart
      const chartId = await putChart(
        {
          id: 'chart-1',
          songId: 'song-1',
          bookId: 'book-1',
          pdfId: 'pdf-1',
          pageCount: 2,
          updatedAt: now,
        },
        testDb,
      );
      expect(chartId).toBe('chart-1');

      // 5. Setlist with section, chart, and placeholder items
      const setlistId = await putSetlist(
        {
          id: 'set-1',
          name: 'Gig Set 1',
          items: [
            { id: 'item-1', kind: 'section', title: 'First Set' },
            { id: 'item-2', kind: 'chart', chartId: 'chart-1', note: 'Take it slow' },
            { id: 'item-3', kind: 'placeholder', title: 'Improvisation', tempo: 'Medium' },
          ],
          updatedAt: now,
        },
        testDb,
      );
      expect(setlistId).toBe('set-1');

      const retrievedSetlist = await testDb.setlists.get('set-1');
      expect(retrievedSetlist?.items).toHaveLength(3);
      expect(retrievedSetlist?.items[0].kind).toBe('section');
      expect(retrievedSetlist?.items[1].kind).toBe('chart');
      expect(retrievedSetlist?.items[2].kind).toBe('placeholder');
    });
  });

  describe('IdbBlobStore', () => {
    let testDb: StandBookDb;
    let blobStore: IdbBlobStore;

    beforeEach(async () => {
      testDb = createDb(`test-blob-db-${Math.random()}`);
      await testDb.open();
      blobStore = new IdbBlobStore(testDb);
    });

    it('performs put, get, has, listHashes, and delete operations correctly', async () => {
      const hash = 'abc123hash';
      const bytes = new Uint8Array([1, 2, 3, 4, 5]);

      expect(await blobStore.has(hash)).toBe(false);

      await blobStore.put(hash, bytes);
      expect(await blobStore.has(hash)).toBe(true);

      const retrieved = await blobStore.get(hash);
      expect(retrieved).toEqual(bytes);

      const hashes = await blobStore.listHashes();
      expect(hashes).toContain(hash);

      await blobStore.delete(hash);
      expect(await blobStore.has(hash)).toBe(false);
      expect(await blobStore.get(hash)).toBeNull();
    });

    it('AutoBlobStore falls back to IdbBlobStore when item exists in IDB', async () => {
      const idbStore = new IdbBlobStore(testDb);
      const hash = 'fallbackhash';
      const bytes = new Uint8Array([99, 88, 77]);
      await idbStore.put(hash, bytes);

      const autoStore = new AutoBlobStore(testDb);
      expect(await autoStore.has(hash)).toBe(true);
      expect(await autoStore.get(hash)).toEqual(bytes);
    });
  });

  describe('schema defaults', () => {
    it('applies schema defaults: writtenFor C on PdfFile, color #3b82f6 on Project', () => {
      const parsedPdf = PdfFileSchema.parse({
        id: 'pdf-default',
        filename: 'test.pdf',
        pageCount: 1,
        byteSize: 100,
        createdAt: Date.now(),
      });
      expect(parsedPdf.writtenFor).toBe('C');
      expect(parsedPdf.kind).toBe('standalone');

      const parsedProject = ProjectSchema.parse({
        id: 'proj-default',
        name: 'Default Project',
      });
      expect(parsedProject.color).toBe('#3b82f6');
    });
  });
});
