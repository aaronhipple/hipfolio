import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';

// Real-browser regression for book-scan linking through the same-DB IndexedDB
// blob fallback. Uses Vite-served app modules directly from a blank same-origin
// page so the module-level OPFS probe starts fresh.
test('book scan link uses atomic same-DB IDB fallback when OPFS is unavailable', async ({
  page,
}) => {
  const expectedFirstHash = createHash('sha256')
    .update(new Uint8Array([131, 132, 133]))
    .digest('hex');
  const expectedSecondHash = createHash('sha256')
    .update(new Uint8Array([134, 135, 136]))
    .digest('hex');

  await page.route('**/__book-scan-storage-test__', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body></body></html>',
    });
  });
  await page.goto('/__book-scan-storage-test__');

  const result = await page.evaluate(async () => {
    const [{ createDb }, { AutoBlobStore }, { linkPdfToBook }, { sha256Hex }] = await Promise.all([
      import('/src/storage/db.ts'),
      import('/src/storage/blobStore.ts'),
      import('/src/services/bookIndexService.ts'),
      import('/src/storage/hash.ts'),
    ]);

    const db = createDb(`book-scan-storage-${crypto.randomUUID()}`);
    await db.open();

    const storageManager = navigator.storage;
    const originalGetDirectory = storageManager.getDirectory;
    let probeCount = 0;
    Object.defineProperty(storageManager, 'getDirectory', {
      value: () => {
        probeCount++;
        // Start the timer inside getDirectory so the mock has the same
        // rejection timing as a real, asynchronously failing browser probe.
        return new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('Forced OPFS unavailable')), 0);
        });
      },
      configurable: true,
    });

    try {
      const bookId = 'book:browser-fallback';
      const chartId = 'chart-browser-fallback';
      await db.books.put({
        id: bookId,
        title: 'Browser Fallback',
        projectIds: [],
        updatedAt: 1000,
      });
      await db.charts.put({
        id: chartId,
        songId: 'song-browser-fallback',
        bookId,
        pageCount: 2,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      });

      const firstBytes = new Uint8Array([131, 132, 133]);
      const secondBytes = new Uint8Array([134, 135, 136]);
      const firstHash = await sha256Hex(firstBytes);
      const secondHash = await sha256Hex(secondBytes);
      const autoStore = new AutoBlobStore(db);

      const firstLink = await linkPdfToBook({
        bookId,
        pdfBytes: firstBytes,
        pdfFilename: 'first.pdf',
        writtenFor: 'C',
        db,
        blobStore: autoStore,
        getPageCount: async () => 2,
      });

      const firstStored = await db.blobs.get(firstHash);
      const firstPdf = await db.pdfFiles.get(firstHash);
      const probeCountAfterFirstLink = probeCount;

      const originalChartsPut = db.charts.put.bind(db.charts);
      let failChartPut = true;
      db.charts.put = async (...args: unknown[]) => {
        if (failChartPut) {
          failChartPut = false;
          throw new Error('Forced metadata write failure');
        }
        return await originalChartsPut(...(args as Parameters<typeof originalChartsPut>));
      };
      let secondLinkError = '';
      try {
        await linkPdfToBook({
          bookId,
          pdfBytes: secondBytes,
          pdfFilename: 'second.pdf',
          writtenFor: 'C',
          replaceExistingForInstrument: true,
          db,
          blobStore: autoStore,
          getPageCount: async () => 2,
        });
      } catch (error) {
        secondLinkError = error instanceof Error ? error.message : String(error);
      } finally {
        db.charts.put = originalChartsPut;
      }

      const rolledBackBlob = await db.blobs.get(secondHash);
      const rolledBackPdf = await db.pdfFiles.get(secondHash);
      const oldPdfAfterRollback = await db.pdfFiles.get(firstHash);
      const oldBlobAfterRollback = await db.blobs.get(firstHash);
      const chartAfterRollback = await db.charts.get(chartId);

      // Retry after the cold-fallback rollback. The old row and bytes must
      // survive both the failed attempt and the successful replacement.
      const retryLink = await linkPdfToBook({
        bookId,
        pdfBytes: secondBytes,
        pdfFilename: 'second.pdf',
        writtenFor: 'C',
        replaceExistingForInstrument: true,
        db,
        blobStore: autoStore,
        getPageCount: async () => 2,
      });
      const retryStored = await db.blobs.get(secondHash);
      const retryPdf = await db.pdfFiles.get(secondHash);
      const oldPdfAfterRetry = await db.pdfFiles.get(firstHash);
      const oldBlobAfterRetry = await db.blobs.get(firstHash);
      const chartAfterRetry = await db.charts.get(chartId);

      return {
        firstLinkId: firstLink.pdfFile.id,
        firstHash,
        firstStoredBytes: firstStored ? Array.from(firstStored.bytes) : null,
        firstPdfBookId: firstPdf?.bookId ?? null,
        probeCountAfterFirstLink,
        secondLinkError,
        rolledBackBlob: rolledBackBlob !== undefined,
        rolledBackPdf: rolledBackPdf !== undefined,
        oldPdfRetainedAfterRollback: oldPdfAfterRollback !== undefined,
        oldPdfBookIdAfterRollback: oldPdfAfterRollback?.bookId ?? null,
        oldBlobBytesAfterRollback: oldBlobAfterRollback
          ? Array.from(oldBlobAfterRollback.bytes)
          : null,
        chartHistoryAfterRollback: chartAfterRollback?.supersededPdfHashes ?? null,
        retryLinkId: retryLink.pdfFile.id,
        retryStoredBytes: retryStored ? Array.from(retryStored.bytes) : null,
        retryPdfBookId: retryPdf?.bookId ?? null,
        oldPdfRetainedAfterRetry: oldPdfAfterRetry !== undefined,
        oldPdfBookIdAfterRetry: oldPdfAfterRetry?.bookId ?? null,
        oldBlobBytesAfterRetry: oldBlobAfterRetry ? Array.from(oldBlobAfterRetry.bytes) : null,
        chartHistoryAfterRetry: chartAfterRetry?.supersededPdfHashes ?? null,
        probeCount,
      };
    } finally {
      Object.defineProperty(storageManager, 'getDirectory', {
        value: originalGetDirectory,
        configurable: true,
      });
    }
  });

  expect(result.probeCountAfterFirstLink).toBe(1);
  expect(result).toEqual({
    firstLinkId: expectedFirstHash,
    firstHash: expectedFirstHash,
    firstStoredBytes: [131, 132, 133],
    firstPdfBookId: 'book:browser-fallback',
    probeCountAfterFirstLink: 1,
    secondLinkError: 'Forced metadata write failure',
    rolledBackBlob: false,
    rolledBackPdf: false,
    oldPdfRetainedAfterRollback: true,
    oldPdfBookIdAfterRollback: 'book:browser-fallback',
    oldBlobBytesAfterRollback: [131, 132, 133],
    chartHistoryAfterRollback: [],
    retryLinkId: expectedSecondHash,
    retryStoredBytes: [134, 135, 136],
    retryPdfBookId: 'book:browser-fallback',
    oldPdfRetainedAfterRetry: true,
    oldPdfBookIdAfterRetry: null,
    oldBlobBytesAfterRetry: [131, 132, 133],
    chartHistoryAfterRetry: [expectedFirstHash],
    probeCount: 1,
  });
});
