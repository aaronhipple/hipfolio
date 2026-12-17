import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import { type BlobStore, IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { exportBundle, importBundle, inspectBundle, migrateBundle } from './bundleService';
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

  it('round-trips iReal Pro Chord Book, chordChart, and Setlist targetKey in full and setlist scopes', async () => {
    const now = Date.now();
    const bookId = 'book:ireal-jazz-standards';
    const songId = 'song-ireal-1';
    const chartId = 'chart-ireal-1';
    const setlistId = 'setlist-ireal-1';

    await testDb.books.put({
      id: bookId,
      title: 'Jazz Standards (iReal)',
      projectIds: [],
      updatedAt: now,
    });
    await testDb.songs.put({
      id: songId,
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      composer: 'Joseph Kosma',
      aliases: [],
      tags: ['standard'],
      updatedAt: now,
    });
    await testDb.charts.put({
      id: chartId,
      songId,
      bookId,
      label: 'Jazz Standards (iReal)',
      key: { pitchClass: 7, display: 'Gm', quality: 'min' },
      pageCount: 1,
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: '[*A{Cm7 |F7 |Bb^7 |Eb^7 |Am7b5 |D7b9 |Gm6 |Gm6 }]',
        style: 'Medium Swing',
        tempo: 160,
        repeats: 3,
      },
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: now,
    });
    await testDb.setlists.put({
      id: setlistId,
      name: 'Vocalist Gig',
      items: [
        {
          id: 'slot-1',
          kind: 'chart',
          chartId,
          targetKey: { pitchClass: 4, display: 'Em', quality: 'min' },
          tempo: '148',
          note: 'Singer key',
        },
      ],
      updatedAt: now,
    });

    // 1. Full scope round-trip (.gigbundle)
    const fullExport = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: testDb,
      blobStore,
    });
    const fullTargetDb = createDb(`test-ireal-full-${Math.random()}`);
    await fullTargetDb.open();
    const fullTargetBlobs = new IdbBlobStore(fullTargetDb);

    await importBundle(fullExport.blob as Blob, {
      db: fullTargetDb,
      blobStore: fullTargetBlobs,
    });

    const fullChart = await fullTargetDb.charts.get(chartId);
    expect(fullChart?.chordChart).toEqual({
      sourceFormat: 'ireal',
      rawProgression: '[*A{Cm7 |F7 |Bb^7 |Eb^7 |Am7b5 |D7b9 |Gm6 |Gm6 }]',
      style: 'Medium Swing',
      tempo: 160,
      repeats: 3,
    });
    const fullSetlist = await fullTargetDb.setlists.get(setlistId);
    expect(fullSetlist?.items[0]).toMatchObject({
      kind: 'chart',
      chartId,
      targetKey: { pitchClass: 4, display: 'Em', quality: 'min' },
    });

    // 2. Setlist scope round-trip (.gigbundle)
    const setlistExport = await exportBundle({
      scope: 'setlist',
      targetId: setlistId,
      includeBlobs: true,
      db: testDb,
      blobStore,
    });
    const setlistTargetDb = createDb(`test-ireal-setlist-${Math.random()}`);
    await setlistTargetDb.open();
    const setlistTargetBlobs = new IdbBlobStore(setlistTargetDb);

    await importBundle(setlistExport.blob as Blob, {
      db: setlistTargetDb,
      blobStore: setlistTargetBlobs,
    });

    expect(await setlistTargetDb.books.get(bookId)).toBeDefined();
    expect(await setlistTargetDb.songs.get(songId)).toBeDefined();
    expect((await setlistTargetDb.charts.get(chartId))?.chordChart?.rawProgression).toContain(
      'Cm7 |F7',
    );
    expect((await setlistTargetDb.setlists.get(setlistId))?.items[0]).toMatchObject({
      kind: 'chart',
      chartId,
      targetKey: { pitchClass: 4, display: 'Em', quality: 'min' },
    });
  });

  it('deduplicates cross-device Songs by normalizedTitle and iReal Charts, remaps setlists/annotations, and never exports migration marker as settings', async () => {
    const now = Date.now();
    const bookId = 'book:ireal-shared';

    // Device A (source): has migration marker BEFORE 'app' settings + Song/Chart with Device A UUIDs
    await testDb
      .table<Record<string, unknown>, string>('settings')
      .put({ id: 'migration_instrument_transpositions_v1', completedAt: now - 1000 });
    await testDb.settings.put({
      ...DEFAULT_APP_SETTINGS,
      id: 'app',
      activeInstrument: 'Bb',
      preferredBookIds: [bookId],
    });
    await testDb.books.put({
      id: bookId,
      title: 'Shared iReal Book',
      projectIds: ['proj-device-a'],
      updatedAt: now,
    });
    await testDb.songs.put({
      id: 'song-device-a',
      title: 'Stella By Starlight',
      normalizedTitle: 'stella by starlight',
      composer: 'Victor Young',
      aliases: [],
      tags: ['ballad'],
      updatedAt: now,
    });
    await testDb.charts.put({
      id: 'chart-device-a',
      songId: 'song-device-a',
      bookId,
      pageCount: 1,
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: '[Em7b5 |A7b9 |Cm7 |F7 ]',
      },
      supersededPdfHashes: [],
      projectIds: ['proj-device-a'],
      tags: [],
      updatedAt: now,
    });
    await testDb.annotations.put({
      id: 'ann-device-a',
      chartId: 'chart-device-a',
      pageIndex: 0,
      kind: 'text',
      data: { text: 'Rubato intro' },
      updatedAt: now,
    });
    await testDb.setlists.put({
      id: 'setlist-device-a',
      name: 'Device A Set',
      items: [{ id: 'slot-a', kind: 'chart', chartId: 'chart-device-a' }],
      updatedAt: now,
    });

    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: false,
      db: testDb,
      blobStore,
    });

    const parsedExport = JSON.parse(exported.data as string);
    // Must export 'app' settings, never the migration marker!
    expect(parsedExport.settings).toBeDefined();
    expect(parsedExport.settings.id).toBe('app');
    expect(parsedExport.settings.activeInstrument).toBe('Bb');

    // Device B (target): already imported the same song & iReal book with DIFFERENT UUIDs and its own projectId
    const deviceBDb = createDb(`test-device-b-${Math.random()}`);
    await deviceBDb.open();
    const deviceBBlobs = new IdbBlobStore(deviceBDb);

    await deviceBDb.books.put({
      id: bookId,
      title: 'Shared iReal Book',
      projectIds: ['proj-device-b'],
      updatedAt: now - 500,
    });
    await deviceBDb.songs.put({
      id: 'song-device-b',
      title: 'Stella by Starlight',
      normalizedTitle: 'stella by starlight',
      aliases: [],
      tags: ['jazz'],
      updatedAt: now - 500,
    });
    await deviceBDb.charts.put({
      id: 'chart-device-b',
      songId: 'song-device-b',
      bookId,
      pageCount: 1,
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: '[Em7b5 |A7b9 |Cm7 |F7 ]',
      },
      supersededPdfHashes: [],
      projectIds: ['proj-device-b'],
      tags: [],
      updatedAt: now - 500,
    });

    await importBundle(exported.data as string, {
      db: deviceBDb,
      blobStore: deviceBBlobs,
    });

    // Zero duplicate songs or charts!
    const allSongs = await deviceBDb.songs.toArray();
    expect(allSongs).toHaveLength(1);
    expect(allSongs[0].id).toBe('song-device-b');
    expect(allSongs[0].composer).toBe('Victor Young');
    expect(allSongs[0].tags).toEqual(expect.arrayContaining(['jazz', 'ballad']));

    const allCharts = await deviceBDb.charts.toArray();
    expect(allCharts).toHaveLength(1);
    expect(allCharts[0].id).toBe('chart-device-b');
    expect(allCharts[0].songId).toBe('song-device-b');
    expect(allCharts[0].projectIds).toEqual(
      expect.arrayContaining(['proj-device-a', 'proj-device-b']),
    );

    const mergedBook = await deviceBDb.books.get(bookId);
    expect(mergedBook?.projectIds).toEqual(
      expect.arrayContaining(['proj-device-a', 'proj-device-b']),
    );

    // Setlist & annotation remapped to Device B's surviving chartId
    const importedSetlist = await deviceBDb.setlists.get('setlist-device-a');
    expect(importedSetlist?.items[0]).toMatchObject({
      kind: 'chart',
      chartId: 'chart-device-b',
    });

    const importedAnn = await deviceBDb.annotations.get('ann-device-a');
    expect(importedAnn?.chartId).toBe('chart-device-b');

    // Settings normalized to id: 'app'
    const importedSettings = await deviceBDb.settings.get('app');
    expect(importedSettings?.activeInstrument).toBe('Bb');
  });

  it('closes dependency graph for project scope and strips projectIds in books scope', async () => {
    const now = Date.now();
    const projectId = 'proj-closure';
    const pdfBytes = new Uint8Array([9, 8, 7]);
    const fakebookPdfId = await sha256Hex(pdfBytes);
    await blobStore.put(fakebookPdfId, pdfBytes);

    await testDb.projects.put({ id: projectId, name: 'Quartet', color: '#222', updatedAt: now });
    // Book B1 is assigned to project; Book B2 is NOT assigned to project, only referenced via a setlist chart
    await testDb.books.bulkPut([
      { id: 'book-proj', title: 'Project Book', projectIds: [projectId], updatedAt: now },
      { id: 'book-extra', title: 'Extra Book', projectIds: [], updatedAt: now },
    ]);
    await testDb.pdfFiles.put({
      id: fakebookPdfId,
      filename: 'project-book.pdf',
      aliases: [],
      pageCount: 100,
      byteSize: pdfBytes.byteLength,
      bookId: 'book-proj',
      kind: 'fakebook',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: now,
    });
    await testDb.songs.bulkPut([
      {
        id: 's-from-book',
        title: 'Book Tune',
        normalizedTitle: 'book tune',
        aliases: [],
        tags: [],
        updatedAt: now,
      },
      {
        id: 's-from-setlist',
        title: 'Setlist Tune',
        normalizedTitle: 'setlist tune',
        aliases: [],
        tags: [],
        updatedAt: now,
      },
    ]);
    // Neither chart directly has projectIds: [projectId], yet both belong to the project graph!
    await testDb.charts.bulkPut([
      {
        id: 'c-from-book',
        songId: 's-from-book',
        bookId: 'book-proj',
        bookPage: 10,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: now,
      },
      {
        id: 'c-from-setlist',
        songId: 's-from-setlist',
        bookId: 'book-extra',
        bookPage: 20,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: now,
      },
    ]);
    await testDb.setlists.put({
      id: 'sl-proj',
      name: 'Quartet Set',
      projectId,
      items: [{ id: 'i-1', kind: 'chart', chartId: 'c-from-setlist' }],
      updatedAt: now,
    });

    const projectExport = await exportBundle({
      scope: 'project',
      targetId: projectId,
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    const projectBundle = JSON.parse(projectExport.data as string);
    expect(projectBundle.books.map((b: { id: string }) => b.id)).toEqual(
      expect.arrayContaining(['book-proj', 'book-extra']),
    );
    expect(projectBundle.charts.map((c: { id: string }) => c.id)).toEqual(
      expect.arrayContaining(['c-from-book', 'c-from-setlist']),
    );
    expect(projectBundle.songs.map((s: { id: string }) => s.id)).toEqual(
      expect.arrayContaining(['s-from-book', 's-from-setlist']),
    );
    expect(projectBundle.pdfFiles.map((p: { id: string }) => p.id)).toContain(fakebookPdfId);

    // Books scope must strip projectIds
    const booksExport = await exportBundle({
      scope: 'books',
      targetId: 'book-proj',
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    const booksBundle = JSON.parse(booksExport.data as string);
    expect(booksBundle.books[0].projectIds).toEqual([]);
    expect(booksBundle.charts[0].projectIds).toEqual([]);
  });

  it('recovers automatically when WebKit throws "Connection to Indexed Database server lost" during merge', async () => {
    const now = Date.now();
    await testDb.songs.put({
      id: 'song-idb-recover',
      title: 'Blue in Green',
      normalizedTitle: 'blue in green',
      composer: 'Miles Davis',
      aliases: [],
      tags: [],
      updatedAt: now,
    });

    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: false,
      db: testDb,
      blobStore,
    });

    const targetDb = createDb(`test-idb-recover-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      // Simulate iPadOS Safari killing WebKit's IDBServer on the first write batch
      const origBulkPut = targetDb.songs.bulkPut.bind(targetDb.songs);
      let failedOnce = false;
      targetDb.songs.bulkPut = ((...args: Parameters<typeof origBulkPut>) => {
        if (!failedOnce) {
          failedOnce = true;
          return Promise.reject(new Error('Connection to Indexed Database server lost'));
        }
        return origBulkPut(...args);
      }) as typeof targetDb.songs.bulkPut;

      const progressMessages: string[] = [];
      const result = await importBundle(exported.data, {
        db: targetDb,
        blobStore,
        onProgress: (m) => progressMessages.push(m),
      });

      expect(failedOnce).toBe(true);
      expect(progressMessages).toContain('Reconnecting to local database...');
      expect(result.mergedEntities).toBeGreaterThanOrEqual(1);
      const importedSong = await targetDb.songs.get('song-idb-recover');
      expect(importedSong?.title).toBe('Blue in Green');
    } finally {
      await targetDb.delete();
    }
  });

  it('skips already-installed blobs before buffering via listHashes() on re-import', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
    const pdfHash = await sha256Hex(pdfBytes);
    await blobStore.put(pdfHash, pdfBytes);

    await testDb.pdfFiles.put({
      id: pdfHash,
      filename: 'already-here.pdf',
      aliases: [],
      pageCount: 1,
      byteSize: pdfBytes.byteLength,
      kind: 'standalone',
      writtenFor: 'C',
      pageAnchors: [],
      projectIds: [],
      createdAt: now,
    });

    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: testDb,
      blobStore,
    });

    let putCalls = 0;
    const trackingBlobStore: BlobStore = {
      ...blobStore,
      put: async (hash, bytes, options) => {
        putCalls++;
        return blobStore.put(hash, bytes, options);
      },
      putBlob: (hash, blob) => blobStore.putBlob(hash, blob),
      get: (hash) => blobStore.get(hash),
      getBlob: (hash) => blobStore.getBlob(hash),
      has: (hash) => blobStore.has(hash),
      delete: (hash) => blobStore.delete(hash),
      listHashes: () => blobStore.listHashes(),
      clear: () => blobStore.clear(),
    };

    const result = await importBundle(exported.data, {
      db: testDb,
      blobStore: trackingBlobStore,
    });

    expect(putCalls).toBe(0);
    expect(result.importedBlobs).toBe(0);
    expect(result.skippedBlobs).toBe(1);
  });

  it('streams new blobs chunk-by-chunk via openWriteStream() without calling put()', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array(64 * 1024);
    for (let i = 0; i < pdfBytes.length; i++) {
      pdfBytes[i] = (i * 29 + 7) & 0xff;
    }
    const pdfHash = await sha256Hex(pdfBytes);
    await blobStore.put(pdfHash, pdfBytes);

    await testDb.pdfFiles.put({
      id: pdfHash,
      filename: 'streamed-book.pdf',
      aliases: [],
      pageCount: 10,
      byteSize: pdfBytes.byteLength,
      kind: 'fakebook',
      writtenFor: 'C',
      pageAnchors: [],
      projectIds: [],
      createdAt: now,
    });

    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: testDb,
      blobStore,
    });

    const targetDb = createDb(`test-stream-write-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const targetIdbStore = new IdbBlobStore(targetDb);
      let putCalls = 0;
      let streamOpened = 0;
      let streamClosed = 0;
      let totalStreamBytes = 0;

      const streamingBlobStore: BlobStore = {
        put: async (hash, bytes, options) => {
          putCalls++;
          return targetIdbStore.put(hash, bytes, options);
        },
        putBlob: (hash, blob) => targetIdbStore.putBlob(hash, blob),
        openWriteStream: async (hash) => {
          streamOpened++;
          const chunks: Uint8Array[] = [];
          return {
            write: async (chunk) => {
              totalStreamBytes += chunk.byteLength;
              chunks.push(chunk.slice());
            },
            close: async () => {
              streamClosed++;
              const merged = new Uint8Array(chunks.reduce((acc, c) => acc + c.byteLength, 0));
              let offset = 0;
              for (const c of chunks) {
                merged.set(c, offset);
                offset += c.byteLength;
              }
              await targetIdbStore.put(hash, merged);
            },
            abort: async () => {
              chunks.length = 0;
            },
          };
        },
        get: (hash) => targetIdbStore.get(hash),
        getBlob: (hash) => targetIdbStore.getBlob(hash),
        has: (hash) => targetIdbStore.has(hash),
        delete: (hash) => targetIdbStore.delete(hash),
        listHashes: () => targetIdbStore.listHashes(),
        clear: () => targetIdbStore.clear(),
      };

      const result = await importBundle(exported.data, {
        db: targetDb,
        blobStore: streamingBlobStore,
      });

      expect(putCalls).toBe(0);
      expect(streamOpened).toBe(1);
      expect(streamClosed).toBe(1);
      expect(totalStreamBytes).toBe(pdfBytes.byteLength);
      expect(result.importedBlobs).toBe(1);
      const stored = await targetIdbStore.get(pdfHash);
      expect(stored?.byteLength).toBe(pdfBytes.byteLength);
    } finally {
      await targetDb.delete();
    }
  });

  it('exportBundle with includeBlobs and multiple PDFs invokes onProgress, acquires/releases wakeLock, and passes inspectBundle & importBundle', async () => {
    const now = Date.now();
    const pdf1Bytes = new Uint8Array([10, 20, 30, 40]);
    const pdf2Bytes = new Uint8Array([50, 60, 70, 80, 90]);
    const pdf1Id = await sha256Hex(pdf1Bytes);
    const pdf2Id = await sha256Hex(pdf2Bytes);

    await testDb.pdfFiles.bulkPut([
      {
        id: pdf1Id,
        filename: 'chart-one.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: pdf1Bytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: now,
      },
      {
        id: pdf2Id,
        filename: 'chart-two.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: pdf2Bytes.byteLength,
        kind: 'standalone',
        writtenFor: 'Bb',
        projectIds: [],
        pageAnchors: [],
        createdAt: now,
      },
    ]);
    await testDb.songs.put({
      id: 'song-multi',
      title: 'Multi PDF Tune',
      normalizedTitle: 'multi pdf tune',
      aliases: [],
      tags: [],
      updatedAt: now,
    });
    await testDb.charts.bulkPut([
      {
        id: 'chart-multi-1',
        songId: 'song-multi',
        pdfId: pdf1Id,
        pageCount: 1,
        writtenFor: 'C',
        projectIds: [],
        tags: [],
        supersededPdfHashes: [],
        updatedAt: now,
      },
      {
        id: 'chart-multi-2',
        songId: 'song-multi',
        pdfId: pdf2Id,
        pageCount: 1,
        writtenFor: 'Bb',
        projectIds: [],
        tags: [],
        supersededPdfHashes: [],
        updatedAt: now,
      },
    ]);
    await blobStore.put(pdf1Id, pdf1Bytes);
    await blobStore.put(pdf2Id, pdf2Bytes);

    let wakeLockRequested = 0;
    let wakeLockReleased = 0;
    const originalWakeLockDescriptor = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: async (type: string) => {
          expect(type).toBe('screen');
          wakeLockRequested++;
          return {
            release: async () => {
              wakeLockReleased++;
            },
          };
        },
      },
    });

    const targetDb = createDb(`test-multi-export-target-${Math.random()}`);
    await targetDb.open();
    const targetBlobStore = new IdbBlobStore(targetDb);
    const progressMessages: string[] = [];

    try {
      const exported = await exportBundle({
        scope: 'full',
        includeBlobs: true,
        db: testDb,
        blobStore,
        onProgress: (msg) => progressMessages.push(msg),
      });

      expect(exported.filename.endsWith('.gigbundle')).toBe(true);
      expect(exported.blob).toBeInstanceOf(Blob);
      if (!exported.blob) {
        throw new Error('Expected exported.blob to be defined');
      }
      expect(exported.data).toBeInstanceOf(Uint8Array);
      expect((exported.data as Uint8Array).byteLength).toBeGreaterThan(0);

      expect(wakeLockRequested).toBe(1);
      expect(wakeLockReleased).toBe(1);
      expect(progressMessages.some((m) => m.includes('Preparing file 1 of 2'))).toBe(true);
      expect(progressMessages.some((m) => m.includes('Preparing file 2 of 2'))).toBe(true);
      expect(progressMessages.some((m) => m.includes('Packaging file 1 of 2'))).toBe(true);
      expect(progressMessages.some((m) => m.includes('Packaging file 2 of 2'))).toBe(true);

      const inspected = await inspectBundle(exported.blob, { blobStore: targetBlobStore });
      expect(inspected.embeddedBlobCount).toBe(2);
      expect(inspected.counts.pdfFiles).toBe(2);
      expect(inspected.counts.charts).toBe(2);

      const imported = await importBundle(exported.data, {
        db: targetDb,
        blobStore: targetBlobStore,
      });
      expect(imported.importedBlobs).toBe(2);
      expect(imported.missingPdfCount).toBe(0);

      const restored1 = await targetBlobStore.get(pdf1Id);
      const restored2 = await targetBlobStore.get(pdf2Id);
      expect(restored1).toEqual(pdf1Bytes);
      expect(restored2).toEqual(pdf2Bytes);
    } finally {
      if (originalWakeLockDescriptor) {
        Object.defineProperty(navigator, 'wakeLock', originalWakeLockDescriptor);
      } else {
        delete (navigator as unknown as { wakeLock?: unknown }).wakeLock;
      }
      await targetDb.delete();
    }
  });
});
