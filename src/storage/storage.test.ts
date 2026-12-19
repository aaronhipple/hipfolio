import { beforeEach, describe, expect, it } from 'vitest';
import { PdfFileSchema, ProjectSchema } from '../model/schemas';
import { installFakeOpfsLocks } from '../test/fakeOpfsLocks';
import { AutoBlobStore, IdbBlobStore, OpfsBlobStore } from './blobStore';
import {
  createDb,
  type HipFolioDb,
  migrateInstrumentTranspositionsToSiblingCharts,
  putBook,
  putChart,
  putPdfFile,
  putSetlist,
  putSong,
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

  describe('HipFolioDb and validated write helpers', () => {
    let testDb: HipFolioDb;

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

    it('losslessly splits legacy Chart.instrumentTranspositions into clean sibling charts and is idempotent', async () => {
      const now = Date.now();
      const hashC = 'hash-autumn-c';
      const hashBb = 'hash-autumn-bb';

      await putSong(
        {
          id: 'song-autumn',
          title: 'Autumn Leaves',
          normalizedTitle: 'autumn leaves',
          updatedAt: now,
        },
        testDb,
      );

      await putPdfFile(
        {
          id: hashC,
          filename: 'Autumn Leaves (C).pdf',
          pageCount: 2,
          byteSize: 2048,
          writtenFor: 'C',
          projectIds: ['proj-1'],
          createdAt: now,
        },
        testDb,
      );

      await putPdfFile(
        {
          id: hashBb,
          filename: 'Autumn Leaves (Bb).pdf',
          pageCount: 3,
          byteSize: 3072,
          writtenFor: 'Bb',
          projectIds: ['proj-1'],
          createdAt: now,
        },
        testDb,
      );

      // Write a raw legacy chart record containing instrumentTranspositions
      await testDb.charts.put({
        id: 'legacy-chart-1',
        songId: 'song-autumn',
        pdfId: hashC,
        writtenFor: 'C',
        instrumentTranspositions: {
          C: hashC,
          Bb: hashBb,
        },
        pdfStartPage: 1,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: ['proj-1'],
        tags: ['jazz'],
        updatedAt: now,
      } as unknown as Parameters<typeof testDb.charts.put>[0]);

      // First migration pass
      const migrated1 = await migrateInstrumentTranspositionsToSiblingCharts(testDb);
      expect(migrated1).toBe(1);

      const chartsAfter1 = await testDb.charts.where('songId').equals('song-autumn').toArray();
      expect(chartsAfter1).toHaveLength(2);

      const cChart = chartsAfter1.find((c) => c.pdfId === hashC);
      const bbChart = chartsAfter1.find((c) => c.pdfId === hashBb);

      expect(cChart).toBeDefined();
      expect(cChart?.id).toBe('legacy-chart-1');
      expect(cChart?.writtenFor).toBe('C');
      expect(cChart?.pageCount).toBe(2);
      expect(cChart?.projectIds).toEqual(['proj-1']);
      expect('instrumentTranspositions' in (cChart as Record<string, unknown>)).toBe(false);

      expect(bbChart).toBeDefined();
      expect(bbChart?.id).not.toBe('legacy-chart-1');
      expect(bbChart?.songId).toBe('song-autumn');
      expect(bbChart?.writtenFor).toBe('Bb');
      expect(bbChart?.pageCount).toBe(3); // Resolved from db.pdfFiles.get(hashBb)
      expect(bbChart?.projectIds).toEqual(['proj-1']);
      expect('instrumentTranspositions' in (bbChart as Record<string, unknown>)).toBe(false);

      // Second migration pass must be completely idempotent
      const migrated2 = await migrateInstrumentTranspositionsToSiblingCharts(testDb);
      expect(migrated2).toBe(0);

      const chartsAfter2 = await testDb.charts.where('songId').equals('song-autumn').toArray();
      expect(chartsAfter2).toHaveLength(2);
      expect(chartsAfter2.map((c) => c.id).sort()).toEqual(chartsAfter1.map((c) => c.id).sort());
    });
  });

  describe('IdbBlobStore', () => {
    let testDb: HipFolioDb;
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

    it('performs putBlob and getBlob operations correctly', async () => {
      const hash = 'blobhash123';
      const bytes = new Uint8Array([11, 22, 33, 44]);
      const blob = new Blob([bytes]);

      expect(await blobStore.getBlob(hash)).toBeNull();

      await blobStore.putBlob(hash, blob);
      expect(await blobStore.has(hash)).toBe(true);

      const retrievedBlob = await blobStore.getBlob(hash);
      expect(retrievedBlob).not.toBeNull();
      expect(retrievedBlob).toBeInstanceOf(Blob);
      expect(retrievedBlob?.size).toBe(4);

      const buffer = await retrievedBlob?.arrayBuffer();
      expect(new Uint8Array(buffer ?? new ArrayBuffer(0))).toEqual(bytes);
    });

    it('AutoBlobStore falls back to IdbBlobStore when item exists in IDB', async () => {
      const idbStore = new IdbBlobStore(testDb);
      const hash = 'fallbackhash';
      const bytes = new Uint8Array([99, 88, 77]);
      await idbStore.put(hash, bytes);

      const autoStore = new AutoBlobStore(testDb);
      expect(await autoStore.has(hash)).toBe(true);
      expect(await autoStore.get(hash)).toEqual(bytes);

      const retrievedBlob = await autoStore.getBlob(hash);
      expect(retrievedBlob).not.toBeNull();
      const arrayBuffer = (await retrievedBlob?.arrayBuffer()) ?? new ArrayBuffer(0);
      expect(new Uint8Array(arrayBuffer)).toEqual(bytes);
    });

    it('AutoBlobStore delegates putBlob and getBlob correctly', async () => {
      const autoStore = new AutoBlobStore(testDb);
      const hash = 'autoblob123';
      const bytes = new Uint8Array([5, 6, 7, 8]);
      const blob = new Blob([bytes]);

      await autoStore.putBlob(hash, blob);
      expect(await autoStore.has(hash)).toBe(true);

      const retrievedBlob = await autoStore.getBlob(hash);
      expect(retrievedBlob).not.toBeNull();
      const arrayBuffer = (await retrievedBlob?.arrayBuffer()) ?? new ArrayBuffer(0);
      expect(new Uint8Array(arrayBuffer)).toEqual(bytes);
    });
  });

  describe('OpfsBlobStore', () => {
    it('handles getBlob returning null when file is missing or 0 bytes', async () => {
      const files = new Map<string, File>();
      const mockDir = {
        async getDirectoryHandle() {
          return mockDir;
        },
        async getFileHandle(name: string) {
          const file = files.get(name);
          if (!file) {
            throw new Error('Not found');
          }
          return {
            async getFile() {
              return file;
            },
          };
        },
      };

      const originalStorage = navigator.storage;
      Object.defineProperty(navigator, 'storage', {
        value: {
          getDirectory: async () => mockDir,
        },
        configurable: true,
      });

      try {
        const opfsStore = new OpfsBlobStore();
        expect(await opfsStore.getBlob('non-existent')).toBeNull();

        // 0-byte file
        files.set('empty', new File([], 'empty'));
        expect(await opfsStore.getBlob('empty')).toBeNull();

        // Non-empty file
        const normalFile = new File(['hello opfs'], 'normal');
        files.set('normal', normalFile);
        const retrieved = await opfsStore.getBlob('normal');
        expect(retrieved).not.toBeNull();
        expect(retrieved?.size).toBe(normalFile.size);
      } finally {
        Object.defineProperty(navigator, 'storage', {
          value: originalStorage,
          configurable: true,
        });
      }
    });

    it('streams via putBlob and cleans up on stream error so 0-byte ghost files do not remain', async () => {
      const removedEntries: string[] = [];
      let abortCalled = false;

      const mockWritable = new WritableStream({
        abort() {
          abortCalled = true;
        },
      });

      const mockDir = {
        async getDirectoryHandle() {
          return mockDir;
        },
        async getFileHandle() {
          return {
            createWritable: async () => mockWritable,
          };
        },
        async removeEntry(name: string) {
          removedEntries.push(name);
        },
      };

      const originalStorage = navigator.storage;
      Object.defineProperty(navigator, 'storage', {
        value: {
          getDirectory: async () => mockDir,
        },
        configurable: true,
      });

      try {
        const opfsStore = new OpfsBlobStore();
        // A blob stream that throws an error mid-stream
        const failingStream = new ReadableStream({
          start(controller) {
            controller.error(new Error('Stream failure'));
          },
        });
        const faultyBlob = {
          stream: () => failingStream,
        } as unknown as Blob;

        await expect(opfsStore.putBlob('ghost-hash', faultyBlob)).rejects.toThrow('Stream failure');
        expect(abortCalled).toBe(true);
        expect(removedEntries).toContain('ghost-hash');
      } finally {
        Object.defineProperty(navigator, 'storage', {
          value: originalStorage,
          configurable: true,
        });
      }
    });

    it('routes put and putBlob through the OPFS worker when createWritable is unavailable (iPadOS Safari)', async () => {
      const writtenByWorker = new Map<string, Uint8Array>();

      class MockWorker {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;

        postMessage(data: { id: number; hash: string; buffer: ArrayBuffer }) {
          writtenByWorker.set(data.hash, new Uint8Array(data.buffer));
          queueMicrotask(() => {
            this.onmessage?.({
              data: { id: data.id, ok: true },
            } as MessageEvent);
          });
        }

        terminate() {}
      }

      const mockDir = {
        async getDirectoryHandle() {
          return mockDir;
        },
        async getFileHandle() {
          // No createWritable (simulating iPadOS Safari main-thread FileSystemFileHandle)
          return {};
        },
        async removeEntry() {},
      };

      const originalStorage = navigator.storage;
      const originalWorker = globalThis.Worker;
      const originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
      installFakeOpfsLocks();
      Object.defineProperty(navigator, 'storage', {
        value: {
          getDirectory: async () => mockDir,
        },
        configurable: true,
      });
      Object.defineProperty(globalThis, 'Worker', {
        value: MockWorker,
        configurable: true,
      });

      try {
        const opfsStore = new OpfsBlobStore();
        const bytes1 = new Uint8Array([10, 20, 30, 40]);
        await opfsStore.put('safari-hash-1', bytes1);
        expect(writtenByWorker.get('safari-hash-1')).toEqual(bytes1);
        // Caller's Uint8Array must not be detached
        expect(bytes1.byteLength).toBe(4);

        const bytes2 = new Uint8Array([50, 60, 70]);
        await opfsStore.putBlob('safari-hash-2', new Blob([bytes2]));
        expect(writtenByWorker.get('safari-hash-2')).toEqual(bytes2);
      } finally {
        Object.defineProperty(navigator, 'storage', {
          value: originalStorage,
          configurable: true,
        });
        Object.defineProperty(globalThis, 'Worker', {
          value: originalWorker,
          configurable: true,
        });
        if (originalLocksDescriptor) {
          Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
        } else {
          Reflect.deleteProperty(navigator, 'locks');
        }
      }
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
