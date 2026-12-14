import { beforeEach, describe, expect, it } from 'vitest';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { exportBundle, importBundle, migrateBundle } from './bundleService';
import { resetLocalAppData } from './resetService';

describe('bundleService', () => {
  let testDb: HipFolioDb;
  let blobStore: IdbBlobStore;

  beforeEach(async () => {
    testDb = createDb(`test-bundle-db-${Math.random()}`);
    await testDb.open();
    blobStore = new IdbBlobStore(testDb);
  });

  it('migrates valid bundles and rejects invalid schemaVersions or malformed payloads', () => {
    const valid = {
      schemaVersion: 1,
      exportedAt: Date.now(),
      scope: 'full',
      books: [],
      pdfFiles: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    };
    const migrated = migrateBundle(JSON.stringify(valid));
    expect(migrated.schemaVersion).toBe(1);

    // Invalid json string
    expect(() => migrateBundle('not json')).toThrow();
    // Non-object
    expect(() => migrateBundle(123)).toThrow();
    // Unsupported schemaVersion
    expect(() =>
      migrateBundle({
        schemaVersion: 99,
        exportedAt: Date.now(),
        scope: 'full',
        books: [],
        pdfFiles: [],
        songs: [],
        charts: [],
        projects: [],
        setlists: [],
        audioTracks: [],
        annotations: [],
      }),
    ).toThrow();
  });

  it('exports and imports bundles across scopes (full, project, setlist, books) with and without blobs', async () => {
    const now = Date.now();
    const projectId = 'proj-1';
    const setlistId = 'set-1';
    const bookId = 'book-1';
    const pdfBytes = new Uint8Array([1, 2, 3]);
    const pdfId = await sha256Hex(pdfBytes);

    await testDb.projects.put({
      id: projectId,
      name: 'Test Project',
      color: '#333333',
      updatedAt: now,
    });
    await testDb.books.put({
      id: bookId,
      title: 'Fake Book',
      projectIds: [projectId],
      updatedAt: now,
    });
    await testDb.pdfFiles.put({
      id: pdfId,
      filename: 'test.pdf',
      aliases: [],
      pageCount: 1,
      byteSize: 10,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: [projectId],
      pageAnchors: [],
      createdAt: now,
    });
    await testDb.songs.put({
      id: 'song-1',
      title: 'Tune 1',
      normalizedTitle: 'tune 1',
      aliases: [],
      tags: [],
      updatedAt: now,
    });
    await testDb.charts.put({
      id: 'chart-1',
      songId: 'song-1',
      bookId,
      pdfId,
      pageCount: 1,
      projectIds: [projectId],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: now,
    });
    await testDb.setlists.put({
      id: setlistId,
      name: 'Gig 1',
      projectId,
      items: [{ id: 'i-1', kind: 'chart', chartId: 'chart-1' }],
      updatedAt: now,
    });

    await blobStore.put(pdfId, pdfBytes);

    // 1. Export full JSON (includeBlobs: false)
    const jsonExport = await exportBundle({
      scope: 'full',
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    expect(jsonExport.mimeType).toBe('application/json');
    expect(jsonExport.filename).toMatch(/^hipfolio-full-\d{4}-\d{2}-\d{2}\.json$/);
    expect(typeof jsonExport.data).toBe('string');

    // Import JSON into fresh DB
    const freshDb = createDb(`test-fresh-db-${Math.random()}`);
    await freshDb.open();
    const freshBlobStore = new IdbBlobStore(freshDb);

    const importJsonRes = await importBundle(jsonExport.data as string, {
      db: freshDb,
      blobStore: freshBlobStore,
    });
    expect(importJsonRes.mergedEntities).toBeGreaterThan(0);

    // 2. Export gigbundle ZIP (includeBlobs: true) for project scope
    const zipExport = await exportBundle({
      scope: 'project',
      targetId: projectId,
      includeBlobs: true,
      db: testDb,
      blobStore,
    });
    expect(zipExport.mimeType).toBe('application/octet-stream');
    expect(zipExport.filename).toMatch(
      /^hipfolio-project-test_project-\d{4}-\d{2}-\d{2}\.gigbundle$/,
    );
    expect(zipExport.data instanceof Uint8Array).toBe(true);

    const freshDb2 = createDb(`test-fresh-db-2-${Math.random()}`);
    await freshDb2.open();
    const freshBlobStore2 = new IdbBlobStore(freshDb2);

    const importZipRes = await importBundle(zipExport.data as Uint8Array, {
      db: freshDb2,
      blobStore: freshBlobStore2,
    });
    expect(importZipRes.importedBlobs).toBe(1);
    expect(await freshBlobStore2.has(pdfId)).toBe(true);

    // 3. Export setlist scope
    const setlistExport = await exportBundle({
      scope: 'setlist',
      targetId: setlistId,
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    expect(setlistExport.filename).toContain('setlist-gig_1');

    // 4. Export books scope
    const booksExport = await exportBundle({
      scope: 'books',
      targetId: bookId,
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    expect(booksExport.filename).toContain('books-fake_book');
  });

  it('performs idempotent merge: skips existing blobs and preserves unrelated data', async () => {
    const now = Date.now();
    const existingProjectId = 'proj-unrelated';
    await testDb.projects.put({
      id: existingProjectId,
      name: 'Unrelated Project',
      color: '#111111',
      updatedAt: now,
    });

    const pdfBytes = new Uint8Array([9, 9, 9]);
    const sharedPdfId = await sha256Hex(pdfBytes);
    await testDb.pdfFiles.put({
      id: sharedPdfId,
      filename: 'shared.pdf',
      aliases: [],
      pageCount: 1,
      byteSize: 3,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: ['proj-new'],
      pageAnchors: [],
      createdAt: now,
    });
    await testDb.projects.put({
      id: 'proj-new',
      name: 'New Project',
      color: '#222222',
      updatedAt: now,
    });

    // Pre-populate blob in blobStore
    await blobStore.put(sharedPdfId, pdfBytes);

    // Export bundle with includeBlobs: true
    const zipExport = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: testDb,
      blobStore,
    });

    // Import into target DB that already has the blob
    const targetDb = createDb(`test-target-db-${Math.random()}`);
    await targetDb.open();
    const targetBlobStore = new IdbBlobStore(targetDb);
    await targetBlobStore.put(sharedPdfId, pdfBytes);

    await targetDb.projects.put({
      id: existingProjectId,
      name: 'Unrelated Project',
      color: '#111111',
      updatedAt: now,
    });

    const result = await importBundle(zipExport.data as Uint8Array, {
      db: targetDb,
      blobStore: targetBlobStore,
    });
    expect(result.skippedBlobs).toBe(1);
    expect(result.importedBlobs).toBe(0);

    // Verify unrelated project is still preserved
    const unrelatedProj = await targetDb.projects.get(existingProjectId);
    expect(unrelatedProj).toBeDefined();
    expect(unrelatedProj?.name).toBe('Unrelated Project');

    const newProj = await targetDb.projects.get('proj-new');
    expect(newProj).toBeDefined();
  });

  it('strips pdfId from charts when exporting with books scope', async () => {
    const now = Date.now();
    const bookId = 'book-books-scope';
    const pdfBytes = new Uint8Array([5, 5, 5]);
    const pdfId = await sha256Hex(pdfBytes);

    await testDb.books.put({
      id: bookId,
      title: 'Real Book Books Scope',
      projectIds: [],
      updatedAt: now,
    });
    await testDb.songs.put({
      id: 'song-books-1',
      title: 'Tune RB',
      normalizedTitle: 'tune rb',
      aliases: [],
      tags: [],
      updatedAt: now,
    });
    await testDb.charts.put({
      id: 'chart-books-1',
      songId: 'song-books-1',
      bookId,
      pdfId,
      pageCount: 1,
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: now,
    });

    const exportRes = await exportBundle({
      scope: 'books',
      targetId: bookId,
      includeBlobs: false,
      db: testDb,
      blobStore,
    });

    const parsed = JSON.parse(exportRes.data as string);
    expect(parsed.charts).toHaveLength(1);
    expect(parsed.charts[0].pdfId).toBeUndefined();
    expect(parsed.charts[0].bookId).toBe(bookId);
    expect(parsed.pdfFiles).toHaveLength(0);
  });

  it('throws a clear error on blob hash mismatch during import', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const fakeManifest = {
      schemaVersion: 1,
      exportedAt: Date.now(),
      scope: 'full',
      books: [],
      pdfFiles: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    };

    // Construct a zip file where filename says hash A but content has hash B
    const claimedHash = '0000000000000000000000000000000000000000000000000000000000000000';
    const corruptedZip = zipSync({
      'manifest.json': strToU8(JSON.stringify(fakeManifest)),
      [`blobs/${claimedHash}.bin`]: new Uint8Array([1, 2, 3]),
    });

    await expect(
      importBundle(corruptedZip, {
        db: testDb,
        blobStore,
      }),
    ).rejects.toThrow(/Blob hash mismatch/);
  });

  it('preserves existing pageAnchors and unions supersededPdfHashes on import', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array([7, 7, 7]);
    const pdfHash = await sha256Hex(pdfBytes);

    await testDb.pdfFiles.put({
      id: pdfHash,
      filename: 'anchors.pdf',
      aliases: ['anchor-v1.pdf'],
      pageCount: 10,
      byteSize: 100,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: ['p1'],
      pageAnchors: [{ bookPage: 1, pdfPage: 5 }],
      createdAt: now,
    });

    await testDb.charts.put({
      id: 'chart-superseded',
      songId: 'song-sup',
      pageCount: 2,
      supersededPdfHashes: ['old-hash-1'],
      projectIds: ['p1'],
      tags: [],
      updatedAt: now,
    });

    const incomingBundle = {
      schemaVersion: 1,
      exportedAt: now + 100,
      scope: 'full',
      books: [],
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'anchors.pdf',
          aliases: ['anchor-v2.pdf'],
          pageCount: 10,
          byteSize: 100,
          writtenFor: 'C',
          projectIds: ['p2'],
          pageAnchors: [], // Empty incoming anchors -> must preserve existing!
          createdAt: now,
        },
      ],
      songs: [],
      charts: [
        {
          id: 'chart-superseded',
          songId: 'song-sup',
          pageCount: 2,
          supersededPdfHashes: ['old-hash-2'],
          projectIds: ['p2'],
          tags: [],
          updatedAt: now + 100,
        },
      ],
      projects: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    };

    await importBundle(JSON.stringify(incomingBundle), {
      db: testDb,
      blobStore,
    });

    const updatedPdf = await testDb.pdfFiles.get(pdfHash);
    expect(updatedPdf?.pageAnchors).toEqual([{ bookPage: 1, pdfPage: 5 }]);
    expect(updatedPdf?.aliases).toContain('anchor-v1.pdf');
    expect(updatedPdf?.aliases).toContain('anchor-v2.pdf');

    const updatedChart = await testDb.charts.get('chart-superseded');
    expect(updatedChart?.supersededPdfHashes).toContain('old-hash-1');
    expect(updatedChart?.supersededPdfHashes).toContain('old-hash-2');
  });

  it('round-trips full library through streaming .gigbundle Blob export -> resetLocalAppData -> Blob import', async () => {
    const now = Date.now();
    const bookId = 'book-roundtrip';
    const songId = 'song-roundtrip';
    const chartId = 'chart-roundtrip';
    const setlistId = 'setlist-roundtrip';

    // Multi-byte synthetic PDF payload
    const pdfBytes = new Uint8Array(4096);
    for (let i = 0; i < pdfBytes.length; i++) {
      pdfBytes[i] = (i * 31 + 17) & 0xff;
    }
    const pdfHash = await sha256Hex(pdfBytes);

    const bookRecord = {
      id: bookId,
      title: 'Real Book Vol 1 (6th Ed)',
      igbBookCode: 'crealbk1',
      projectIds: [],
      updatedAt: now,
    };
    const pdfRecord = {
      id: pdfHash,
      filename: 'realbook1-c.pdf',
      aliases: ['rb1.pdf'],
      pageCount: 460,
      byteSize: pdfBytes.byteLength,
      kind: 'fakebook' as const,
      bookId,
      writtenFor: 'C' as const,
      pageAnchors: [
        { bookPage: 1, pdfPage: 14 },
        { bookPage: 200, pdfPage: 210 },
      ],
      missingBookPages: [42, 105, 106],
      projectIds: [],
      createdAt: now,
    };
    const songRecord = {
      id: songId,
      title: 'All The Things You Are',
      normalizedTitle: 'all the things you are',
      composer: 'Jerome Kern',
      lyricist: 'Oscar Hammerstein II',
      year: 1939,
      aliases: [],
      tags: ['standard'],
      updatedAt: now,
    };
    const chartRecord = {
      id: chartId,
      songId,
      bookId,
      bookPage: 22,
      pageCount: 2,
      projectIds: [],
      tags: ['standard'],
      supersededPdfHashes: [],
      updatedAt: now,
    };
    const setlistRecord = {
      id: setlistId,
      name: 'Saturday Quartet',
      items: [{ id: 'sl-item-1', kind: 'chart' as const, chartId }],
      updatedAt: now,
    };

    await testDb.books.put(bookRecord);
    await testDb.pdfFiles.put(pdfRecord);
    await testDb.songs.put(songRecord);
    await testDb.charts.put(chartRecord);
    await testDb.setlists.put(setlistRecord);
    await blobStore.put(pdfHash, pdfBytes);

    // 1. Export full .gigbundle (with streaming Blob)
    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: testDb,
      blobStore,
    });
    expect(exported.blob).toBeInstanceOf(Blob);

    // 2. Clean-slate factory reset
    await resetLocalAppData({ db: testDb, blobStore });
    expect(await testDb.books.count()).toBe(0);
    expect(await testDb.pdfFiles.count()).toBe(0);
    expect(await testDb.songs.count()).toBe(0);
    expect(await testDb.charts.count()).toBe(0);
    expect(await testDb.setlists.count()).toBe(0);
    expect(await blobStore.has(pdfHash)).toBe(false);

    // 3. Re-import directly from the exported Blob with progress tracking
    const progressMessages: string[] = [];
    const importRes = await importBundle(exported.blob as Blob, {
      db: testDb,
      blobStore,
      onProgress: (msg) => progressMessages.push(msg),
    });
    expect(importRes.importedBlobs).toBe(1);
    expect(importRes.skippedBlobs).toBe(0);
    expect(progressMessages.some((m) => m.includes('Importing file 1 of 1'))).toBe(true);
    expect(progressMessages.some((m) => m.includes('Merging 1 charts'))).toBe(true);

    // 4. Verify all records and PDF calibration fields + blob bytes are restored identically
    expect(await testDb.books.get(bookId)).toEqual(bookRecord);
    const restoredPdf = await testDb.pdfFiles.get(pdfHash);
    expect(restoredPdf).toEqual(pdfRecord);
    expect(restoredPdf?.pageAnchors).toEqual([
      { bookPage: 1, pdfPage: 14 },
      { bookPage: 200, pdfPage: 210 },
    ]);
    expect(restoredPdf?.missingBookPages).toEqual([42, 105, 106]);

    expect(await testDb.songs.get(songId)).toEqual(songRecord);
    expect(await testDb.charts.get(chartId)).toEqual(chartRecord);
    expect(await testDb.setlists.get(setlistId)).toEqual(setlistRecord);

    const restoredBytes = await blobStore.get(pdfHash);
    expect(restoredBytes).toEqual(pdfBytes);
  });
});
