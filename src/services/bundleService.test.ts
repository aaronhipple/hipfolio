import Dexie from 'dexie';
import { strToU8, Unzip, zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import { type BlobStore, IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb, libraryBank, readLibraryControl } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { withLibrary } from '../storage/libraryRepository';
import { withBlobMutationLock } from '../storage/restoreObjectCatalog';
import {
  exportBundle,
  importBundle,
  inspectBundle,
  migrateBundle,
  SMALL_PDF_BUFFER_CAP_BYTES,
} from './bundleService';
import * as bundleZipPreview from './bundleZipPreview';
import { resetLocalAppData } from './resetService';

async function buildStreamingTestZip(
  entries: Array<{ name: string; bytes: Uint8Array }>,
): Promise<Uint8Array> {
  const { Zip, ZipPassThrough } = await import('fflate');
  const chunks: Uint8Array[] = [];
  let resolveDone: (() => void) | null = null;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const zip = new Zip((err, chunk, final) => {
    if (err) throw err;
    if (chunk) chunks.push(chunk.slice());
    if (final) resolveDone?.();
  });
  for (const entry of entries) {
    const file = new ZipPassThrough(entry.name);
    zip.add(file);
    file.push(entry.bytes, true);
  }
  zip.end();
  await done;
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function singlePdfManifest(hash: string, byteSize: number, now: number, filename: string) {
  return {
    schemaVersion: 1,
    exportedAt: now,
    scope: 'full',
    includesPdfBlobs: true,
    books: [],
    songs: [],
    charts: [],
    projects: [],
    setlists: [],
    audioTracks: [],
    annotations: [],
    pdfFiles: [
      {
        id: hash,
        filename,
        aliases: [],
        pageCount: 1,
        byteSize,
        kind: 'standalone',
        writtenFor: 'C',
        pageAnchors: [],
        projectIds: [],
        createdAt: now,
      },
    ],
  };
}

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

  it('exports and merges metadata only in the active bank after publication', async () => {
    const original = { id: 'project-a', name: 'Retired', color: '#333', updatedAt: 1 };
    const active = { id: 'project-b', name: 'Published', color: '#333', updatedAt: 1 };
    await libraryBank(testDb, 'A').projects.put(original);
    await libraryBank(testDb, 'B').projects.put(active);
    await testDb.libraryControl.put({ id: 'library', bank: 'B', revision: 1 });
    const result = await exportBundle({
      scope: 'full',
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    const manifest = migrateBundle(result.data);
    expect(manifest.projects).toEqual([active]);

    const edit = { ...active, name: 'Edited', updatedAt: 2 };
    await importBundle(JSON.stringify({ ...manifest, projects: [edit] }), {
      db: testDb,
      blobStore,
    });
    expect(await libraryBank(testDb, 'A').projects.toArray()).toEqual([original]);
    expect(await libraryBank(testDb, 'B').projects.toArray()).toEqual([edit]);
    expect(await readLibraryControl(testDb)).toEqual({ id: 'library', bank: 'B', revision: 2 });
  });

  it('completes later metadata batches when an ordinary edit interleaves between them', async () => {
    const now = Date.now();
    const manifest = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      projects: [
        {
          id: 'interleave-project',
          name: 'Incoming Project',
          color: '#123456',
          updatedAt: now,
        },
      ],
      books: [
        {
          id: 'interleave-book',
          title: 'Incoming Book',
          projectIds: ['interleave-project'],
          updatedAt: now,
        },
      ],
      pdfFiles: [],
      songs: [],
      charts: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    };
    const localEdit = {
      id: 'local-edit-project',
      name: 'Local Edit',
      color: '#abcdef',
      updatedAt: now,
    };
    const originalTransaction = testDb.transaction;
    let interleaved = false;
    testDb.transaction = ((...args: unknown[]) => {
      const [mode, tables] = args;
      if (
        !interleaved &&
        mode === 'rw' &&
        Array.isArray(tables) &&
        tables.some((table) => (table as { name?: string }).name === 'books')
      ) {
        interleaved = true;
        return (async () => {
          await withLibrary(testDb, 'rw', ['projects'], async ({ projects }) => {
            await projects.put(localEdit);
          });
          return await (originalTransaction as (...a: unknown[]) => unknown).apply(testDb, args);
        })();
      }
      return (originalTransaction as (...a: unknown[]) => unknown).apply(testDb, args);
    }) as typeof testDb.transaction;

    try {
      const result = await importBundle(JSON.stringify(manifest), {
        db: testDb,
        blobStore,
      });

      expect(interleaved).toBe(true);
      expect(result.mergedEntities).toBe(2);
    } finally {
      testDb.transaction = originalTransaction;
    }

    expect(await testDb.projects.get('interleave-project')).toMatchObject({
      name: 'Incoming Project',
    });
    expect(await testDb.projects.get(localEdit.id)).toEqual(localEdit);
    expect(await testDb.books.get('interleave-book')).toMatchObject({
      title: 'Incoming Book',
    });
    expect(await readLibraryControl(testDb)).toEqual({ id: 'library', bank: 'A', revision: 3 });
  });

  it('rejects before the first write if an ordinary edit wins the race to the first batch', async () => {
    const now = Date.now();
    const manifest = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      projects: [
        {
          id: 'rejected-project',
          name: 'Rejected Incoming',
          color: '#123456',
          updatedAt: now,
        },
      ],
      books: [],
      pdfFiles: [],
      songs: [],
      charts: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
    };
    const localEdit = {
      id: 'race-local-project',
      name: 'Local Race Winner',
      color: '#abcdef',
      updatedAt: now,
    };
    const originalTransaction = testDb.transaction;
    let interleaved = false;
    testDb.transaction = ((...args: unknown[]) => {
      const [mode, tables] = args;
      if (
        !interleaved &&
        mode === 'rw' &&
        Array.isArray(tables) &&
        tables.some((table) => (table as { name?: string }).name === 'projects')
      ) {
        interleaved = true;
        return (async () => {
          await withLibrary(testDb, 'rw', ['projects'], async ({ projects }) => {
            await projects.put(localEdit);
          });
          return await (originalTransaction as (...a: unknown[]) => unknown).apply(testDb, args);
        })();
      }
      return (originalTransaction as (...a: unknown[]) => unknown).apply(testDb, args);
    }) as typeof testDb.transaction;

    try {
      await expect(
        importBundle(JSON.stringify(manifest), { db: testDb, blobStore }),
      ).rejects.toThrow('Library changed while importing the bundle');
      expect(interleaved).toBe(true);
    } finally {
      testDb.transaction = originalTransaction;
    }

    expect(await testDb.projects.get('rejected-project')).toBeUndefined();
    expect(await testDb.projects.get(localEdit.id)).toEqual(localEdit);
    expect(await readLibraryControl(testDb)).toEqual({ id: 'library', bank: 'A', revision: 1 });
  });

  it('replans before the first write when a revision changes while awaiting the publication lock', async () => {
    const now = Date.now();
    const pdfBytes = Uint8Array.of(5, 6, 7, 8);
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = {
      ...singlePdfManifest(pdfHash, pdfBytes.length, now, 'replan.pdf'),
      projects: [
        {
          id: 'replan-project',
          name: 'Incoming Older',
          color: '#111111',
          updatedAt: now,
        },
      ],
      books: [
        {
          id: 'replan-book',
          title: 'Fresh Book',
          projectIds: ['replan-project'],
          updatedAt: now,
        },
      ],
    };
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${pdfHash}.bin`]: pdfBytes,
    });

    const blobWritten = Promise.withResolvers<void>();
    const releaseBlob = Promise.withResolvers<void>();
    const pacingStore: BlobStore = {
      put: async (hash, bytes, options) => {
        await blobStore.put(hash, bytes, options);
        blobWritten.resolve();
        await releaseBlob.promise;
      },
      putBlob: (hash, blob, options) => blobStore.putBlob(hash, blob, options),
      get: (hash, options) => blobStore.get(hash, options),
      getBlob: (hash, options) => blobStore.getBlob(hash, options),
      has: (hash, options) => blobStore.has(hash, options),
      delete: (hash, options) => blobStore.delete(hash, options),
      listHashes: (options) => blobStore.listHashes(options),
      clear: (options) => blobStore.clear(options),
    };
    const metadataRead = Promise.withResolvers<void>();
    const event = vi.fn((phase: string, outcome: string) => {
      if (phase === 'metadata-read' && outcome === 'ok') metadataRead.resolve();
    });

    const importPromise = importBundle(zip, {
      db: testDb,
      blobStore: pacingStore,
      trace: { event },
    });
    await blobWritten.promise;

    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const heldLock = withBlobMutationLock(async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;
    releaseBlob.resolve();
    await metadataRead.promise;

    const localNewer = {
      id: 'replan-project',
      name: 'Local Newer',
      color: '#222222',
      updatedAt: now + 1,
    };
    await withLibrary(testDb, 'rw', ['projects'], async ({ projects }) => {
      await projects.put(localNewer);
    });
    releaseLock.resolve();
    await heldLock;

    const result = await importPromise;
    expect(result).toMatchObject({ mergedEntities: 2, writtenPdfCount: 1 });
    expect(await testDb.projects.get('replan-project')).toEqual(localNewer);
    expect(await testDb.books.get('replan-book')).toMatchObject({ title: 'Fresh Book' });
    expect(await testDb.pdfFiles.get(pdfHash)).toBeDefined();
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

  it('verifies a small buffered PDF hash before any write call', async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const claimedHash = '1'.repeat(64);
    const manifest = {
      schemaVersion: 1,
      exportedAt: Date.now(),
      scope: 'full',
      includesPdfBlobs: true,
      books: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
      pdfFiles: [
        {
          id: claimedHash,
          filename: 'corrupt.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: 3,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: Date.now(),
        },
      ],
    };
    const corruptedZip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${claimedHash}.bin`]: new Uint8Array([1, 2, 3]),
    });
    let putCalls = 0;
    const trackingStore: BlobStore = {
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

    await expect(
      importBundle(corruptedZip, {
        db: testDb,
        blobStore: trackingStore,
      }),
    ).rejects.toThrow(/Blob hash mismatch/);
    expect(putCalls).toBe(0);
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

  it('rejects metadata publication when a factory reset occurs after a legacy blob write', async () => {
    const now = Date.now();
    const pdfBytes = Uint8Array.of(3, 1, 4, 1);
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = singlePdfManifest(pdfHash, pdfBytes.length, now, 'reset-race.pdf');
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${pdfHash}.bin`]: pdfBytes,
    });

    let releaseWrite!: () => void;
    const writeCanContinue = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let markWritten!: () => void;
    const blobWritten = new Promise<void>((resolve) => {
      markWritten = resolve;
    });
    let intercepted = false;
    const pacingStore: BlobStore = {
      put: async (hash, bytes, options) => {
        await blobStore.put(hash, bytes, options);
        if (!intercepted) {
          intercepted = true;
          markWritten();
          await writeCanContinue;
        }
      },
      putBlob: (hash, blob, options) => blobStore.putBlob(hash, blob, options),
      get: (hash, options) => blobStore.get(hash, options),
      getBlob: (hash, options) => blobStore.getBlob(hash, options),
      readBlob: (hash, options) => blobStore.readBlob(hash, options),
      has: (hash, options) => blobStore.has(hash, options),
      delete: (hash, options) => blobStore.delete(hash, options),
      listHashes: (options) => blobStore.listHashes(options),
      clear: (options) => blobStore.clear(options),
    };

    const importPromise = importBundle(zip, { db: testDb, blobStore: pacingStore });
    await blobWritten;
    await resetLocalAppData({ db: testDb, blobStore });
    expect(await blobStore.has(pdfHash)).toBe(false);
    releaseWrite();

    await expect(importPromise).rejects.toThrow(/reset during the operation/i);
    expect(await testDb.pdfFiles.count()).toBe(0);
    expect(await testDb.pdfFiles.get(pdfHash)).toBeUndefined();
    expect(await testDb.books.count()).toBe(0);
    expect(await blobStore.has(pdfHash)).toBe(false);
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

  it('keeps the verified PDF, spends a failed reopen attempt, then merges one fresh snapshot once', async () => {
    const now = Date.now();
    const pdf = strToU8('%PDF-1.7\nfixture');
    const hash = await sha256Hex(pdf);
    const song = {
      id: 'song-idb-recover',
      title: 'Blue in Green',
      normalizedTitle: 'blue in green',
      aliases: [],
      tags: [],
      updatedAt: now,
    };
    const manifest = { ...singlePdfManifest(hash, pdf.length, now, 'recovery.pdf'), songs: [song] };
    const input = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${hash}.bin`]: pdf,
    });
    const disconnect = new DOMException(
      'Connection to Indexed Database server lost. Refresh the page to try again.',
      'UnknownError',
    );
    await testDb.songs.put({ ...song, title: 'Local newer title', updatedAt: now + 1 });
    const songRead = vi.spyOn(testDb.songs, 'toArray').mockResolvedValueOnce([]);
    const pdfRead = vi.spyOn(testDb.pdfFiles, 'toArray').mockRejectedValueOnce(disconnect);
    const open = vi
      .spyOn(testDb, 'open')
      .mockRejectedValueOnce(new Dexie.OpenFailedError(disconnect));
    const writePdf = vi.spyOn(blobStore, 'put');
    const putMetadata = vi.spyOn(testDb.pdfFiles, 'bulkPut');
    const putSong = vi.spyOn(testDb.songs, 'bulkPut');
    const event = vi.fn();

    const result = await importBundle(input, { db: testDb, blobStore, trace: { event } });

    expect(writePdf).toHaveBeenCalledTimes(1);
    expect(await blobStore.get(hash)).toEqual(pdf);
    expect(result).toMatchObject({ writtenPdfCount: 1, missingPdfCount: 0, mergedEntities: 1 });
    expect(open).toHaveBeenCalledTimes(2);
    expect(pdfRead).toHaveBeenCalledTimes(2);
    expect(songRead).toHaveBeenCalledTimes(2);
    expect(putMetadata).toHaveBeenCalledTimes(1);
    expect(putSong).not.toHaveBeenCalled();
    expect((await testDb.songs.get(song.id))?.title).toBe('Local newer title');
    expect(
      event.mock.calls.filter(
        ([phase, outcome, fields]) =>
          phase === 'extract-verify' && outcome === 'ok' && !fields?.extractStep,
      ),
    ).toHaveLength(1);
    expect(
      event.mock.calls.filter(([phase, outcome]) => phase === 'commit' && outcome === 'ok'),
    ).toEqual([
      [
        'commit',
        'ok',
        expect.objectContaining({
          idbRecovery: expect.objectContaining({
            initialRead: 'disconnect',
            reopen: 'ok',
            reopens: [
              { attempt: 1, outcome: 'disconnect', elapsedMs: expect.any(Number) },
              { attempt: 2, outcome: 'ok', elapsedMs: expect.any(Number) },
            ],
            retryRead: 'ok',
            attempt: 2,
            writesStarted: true,
            batchesConfirmed: 1,
            batchOutcomeUnknown: false,
          }),
        }),
      ],
    ]);
  });

  describe('metadata-only reconnect boundaries', () => {
    const lost = () =>
      new DOMException('Connection to Indexed Database server lost', 'UnknownError');
    const input = JSON.stringify({
      ...singlePdfManifest('0'.repeat(64), 10, 1, 'unused.pdf'),
      pdfFiles: [],
      projects: [{ id: 'recovery-project', name: 'Local', color: '#333', updatedAt: 1 }],
    });
    const settle = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (error: unknown) => error,
      );

    const fakeRecoveryClock = () =>
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });

    function gate() {
      let open!: () => void;
      const reached = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { reached, open };
    }

    function observeFirstReopen() {
      const started = gate();
      const event = vi.fn((phase: string, outcome: string) => {
        if (phase === 'idb-reconnect' && outcome === 'started') started.open();
      });
      return { event, started: started.reached };
    }

    it('does not impose the recovery deadline on a healthy initial snapshot', async () => {
      fakeRecoveryClock();
      try {
        const started = gate();
        const finish = gate();
        const read = vi.spyOn(testDb.projects, 'toArray').mockImplementationOnce(() => {
          started.open();
          // Model a pending IndexedDB request instead of auto-committing an idle transaction.
          return Dexie.Promise.resolve(
            Dexie.waitFor(
              finish.reached.then(() => []),
              60_000,
            ),
          );
        });
        const reopen = vi.spyOn(testDb, 'reopenForMetadataRecovery');
        const put = vi.spyOn(testDb.projects, 'bulkPut');
        const done = importBundle(input, { db: testDb, blobStore });
        const result = expect(done).resolves.toMatchObject({ mergedEntities: 1 });
        await started.reached;
        expect(read).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(12_000);
        expect(put).not.toHaveBeenCalled();
        finish.open();
        vi.useRealTimers();
        await result;
        expect(reopen).not.toHaveBeenCalled();
        expect(put).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('shares the three attempts across failed opens and repeated snapshot disconnects', async () => {
      fakeRecoveryClock();
      try {
        const retryDisconnected = gate();
        const read = vi.spyOn(testDb.projects, 'toArray').mockRejectedValue(lost());
        const reopen = vi
          .spyOn(testDb, 'reopenForMetadataRecovery')
          .mockRejectedValueOnce(lost())
          .mockResolvedValueOnce(testDb)
          .mockRejectedValueOnce(lost());
        const put = vi.spyOn(testDb.projects, 'bulkPut');
        const started = gate();
        const event = vi.fn((phase: string, outcome: string) => {
          if (phase === 'idb-reconnect' && outcome === 'started') {
            started.open();
            if (read.mock.calls.length === 2) retryDisconnected.open();
          }
        });
        const done = settle(importBundle(input, { db: testDb, blobStore, trace: { event } }));
        await started.reached;
        await vi.advanceTimersByTimeAsync(249);
        expect(reopen).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(reopen).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(reopen).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(reopen).toHaveBeenCalledTimes(2);
        await retryDisconnected.reached;
        await vi.advanceTimersByTimeAsync(2999);
        expect(reopen).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(await done).toMatchObject({ name: 'UnknownError' });
        expect(reopen).toHaveBeenCalledTimes(3);
        expect(read).toHaveBeenCalledTimes(2);
        expect(put).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      new DOMException('Generic Indexed Database error', 'UnknownError'),
      new DOMException('Generic Indexed Database error', 'InvalidStateError'),
      new Dexie.DatabaseClosedError(
        new Dexie.OpenFailedError(new DOMException('Denied', 'SecurityError')),
      ),
      new Dexie.DatabaseClosedError(new DOMException('Full', 'QuotaExceededError')),
      new Dexie.OpenFailedError(new Dexie.SchemaError('Missing index')),
    ])('does not reopen for an unrelated read failure: $name', async (error) => {
      vi.spyOn(testDb.projects, 'toArray').mockRejectedValue(error);
      const reopen = vi.spyOn(testDb, 'reopenForMetadataRecovery');
      const put = vi.spyOn(testDb.projects, 'bulkPut');
      const failure = await settle(importBundle(input, { db: testDb, blobStore }));
      expect(
        failure instanceof Dexie.DexieError && failure.inner === error ? failure.inner : failure,
      ).toBe(error);
      expect(reopen).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    });

    it('stops after the first non-retryable reopen error', async () => {
      fakeRecoveryClock();
      try {
        const denied = new Dexie.OpenFailedError(new DOMException('Denied', 'NotAllowedError'));
        const read = vi.spyOn(testDb.projects, 'toArray').mockRejectedValue(lost());
        const reopen = vi.spyOn(testDb, 'reopenForMetadataRecovery').mockRejectedValue(denied);
        const { event, started } = observeFirstReopen();
        const done = settle(importBundle(input, { db: testDb, blobStore, trace: { event } }));
        await started;
        await vi.advanceTimersByTimeAsync(250);
        expect(await done).toBe(denied);
        expect(reopen).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['blocked', 'timeout'] as const)(
      'does not cancel or overlap an open on %s',
      async (fault) => {
        fakeRecoveryClock();
        let finish!: (db: Dexie) => void;
        const pending = new Dexie.Promise<Dexie>((resolve) => {
          finish = resolve;
        });
        const open = vi.spyOn(Dexie.prototype, 'open').mockReturnValueOnce(pending);
        const close = vi.spyOn(Dexie.prototype, 'close');
        try {
          const read = vi.spyOn(testDb.projects, 'toArray').mockRejectedValueOnce(lost());
          const put = vi.spyOn(testDb.projects, 'bulkPut');
          const { event, started } = observeFirstReopen();
          const done = settle(importBundle(input, { db: testDb, blobStore, trace: { event } }));
          await started;
          await vi.advanceTimersByTimeAsync(250);
          expect(open).toHaveBeenCalledTimes(1);
          await expect(importBundle(input, { db: testDb, blobStore })).rejects.toThrow('busy');
          if (fault === 'blocked') testDb.on.blocked.fire(new Event('blocked'));
          await vi.advanceTimersByTimeAsync(9750);
          expect(await done).toMatchObject({ message: expect.stringMatching(/blocked|timed out/) });
          expect(event).toHaveBeenCalledWith(
            'idb-reconnect',
            'error',
            expect.objectContaining({
              idbRecovery: expect.objectContaining({
                reopen: fault,
                attempt: 1,
                writesStarted: false,
              }),
            }),
            true,
          );
          await expect(importBundle(input, { db: testDb, blobStore })).rejects.toThrow('busy');
          testDb.close(); // e.g. hydration's own close/open while this recovery is stalled
          expect(testDb.open()).toBe(pending);
          expect(open).toHaveBeenCalledTimes(1);
          expect(close).toHaveBeenCalledTimes(1);
          finish(testDb);
          await vi.advanceTimersByTimeAsync(0);
          expect(read).toHaveBeenCalledTimes(1);
          expect(put).not.toHaveBeenCalled();
          open.mockRestore();
          vi.useRealTimers();
          await expect(importBundle(input, { db: testDb, blobStore })).resolves.toMatchObject({
            mergedEntities: 1,
          });
          expect(put).toHaveBeenCalledTimes(1);
        } finally {
          finish(testDb);
          open.mockRestore();
          close.mockRestore();
          vi.useRealTimers();
        }
      },
    );

    it('uses the same hard deadline for a stalled read after reopening, and ignores a late snapshot', async () => {
      fakeRecoveryClock();
      try {
        const retryStarted = gate();
        const finish = gate();
        const read = vi
          .spyOn(testDb.projects, 'toArray')
          .mockRejectedValueOnce(lost())
          .mockImplementationOnce(() => {
            retryStarted.open();
            return Dexie.Promise.resolve(
              Dexie.waitFor(
                finish.reached.then(() => []),
                60_000,
              ),
            );
          });
        const reopen = vi.spyOn(testDb, 'reopenForMetadataRecovery').mockResolvedValue(testDb);
        const put = vi.spyOn(testDb.projects, 'bulkPut');
        const { event, started } = observeFirstReopen();
        const done = settle(importBundle(input, { db: testDb, blobStore, trace: { event } }));
        await started;
        await vi.advanceTimersByTimeAsync(250);
        await retryStarted.reached;
        await vi.advanceTimersByTimeAsync(9749);
        expect(read).toHaveBeenCalledTimes(2);
        expect(put).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(await done).toMatchObject({ message: expect.stringContaining('timed out') });
        expect(event).toHaveBeenCalledWith(
          'metadata-read',
          'error',
          expect.objectContaining({
            idbRecovery: expect.objectContaining({
              initialRead: 'disconnect',
              reopen: 'ok',
              retryRead: 'timeout',
              elapsedMs: 10_000,
            }),
          }),
          true,
        );
        finish.open();
        await vi.advanceTimersByTimeAsync(0);
        expect(reopen).toHaveBeenCalledTimes(1);
        expect(put).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('skips already-installed blobs before decoding on re-import', async () => {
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

  it('buffers a small PDF delivered in multiple chunks, verifies its hash, and writes it in one put() call', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array(32 * 1024);
    for (let i = 0; i < pdfBytes.length; i++) {
      pdfBytes[i] = (i * 131 + 17) & 0xff;
    }
    const pdfHash = await sha256Hex(pdfBytes);
    await blobStore.put(pdfHash, pdfBytes);
    await testDb.pdfFiles.put({
      id: pdfHash,
      filename: 'small-chunked.pdf',
      aliases: [],
      pageCount: 2,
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
    const zipBytes = exported.data as Uint8Array;
    const chunkedZip = new Blob([zipBytes as BlobPart]);
    let sourceChunks = 0;
    Object.defineProperty(chunkedZip, 'stream', {
      configurable: true,
      value: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let offset = 0; offset < zipBytes.byteLength; offset += 512) {
              sourceChunks++;
              controller.enqueue(zipBytes.slice(offset, offset + 512));
            }
            controller.close();
          },
        }),
    });

    const targetDb = createDb(`test-small-one-shot-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const targetStore = new IdbBlobStore(targetDb);
      let putCalls = 0;
      let openStreamCalls = 0;
      let putBytes: Uint8Array | null = null;
      const trackingStore: BlobStore = {
        put: async (hash, bytes, options) => {
          putCalls++;
          putBytes = bytes.slice();
          return targetStore.put(hash, bytes, options);
        },
        putBlob: (hash, blob, options) => targetStore.putBlob(hash, blob, options),
        openWriteStream: async () => {
          openStreamCalls++;
          return null;
        },
        get: (hash, options) => targetStore.get(hash, options),
        getBlob: (hash, options) => targetStore.getBlob(hash, options),
        has: (hash, options) => targetStore.has(hash, options),
        delete: (hash, options) => targetStore.delete(hash, options),
        listHashes: (options) => targetStore.listHashes(options),
        clear: (options) => targetStore.clear(options),
      };

      const result = await importBundle(chunkedZip, {
        db: targetDb,
        blobStore: trackingStore,
      });

      expect(sourceChunks).toBeGreaterThan(1);
      expect(putCalls).toBe(1);
      expect(openStreamCalls).toBe(0);
      expect(putBytes).toEqual(pdfBytes);
      expect(result.importedBlobs).toBe(1);
      expect(result.writtenPdfCount).toBe(1);
      expect(result.skippedPdfCount).toBe(0);
      expect(await targetStore.get(pdfHash)).toEqual(pdfBytes);
    } finally {
      await targetDb.delete();
    }
  });

  it('buffers a small PDF that appears before the manifest for one-shot write while retaining streaming for audio', async () => {
    const { strToU8 } = await import('fflate');
    const now = Date.now();
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 1]);
    const pdfHash = await sha256Hex(pdfBytes);
    const audioHash = await sha256Hex(audioBytes);
    const manifest = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      includesPdfBlobs: true,
      books: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      audioTracks: [
        {
          id: audioHash,
          filename: 'track.mp3',
          title: 'Practice Track',
          mimeType: 'audio/mpeg',
          projectIds: [],
          createdAt: now,
        },
      ],
      annotations: [],
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'before-manifest.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: pdfBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: now,
        },
      ],
    };
    const zip = await buildStreamingTestZip([
      { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
      { name: `blobs/${audioHash}.bin`, bytes: audioBytes },
      { name: 'manifest.json', bytes: strToU8(JSON.stringify(manifest)) },
    ]);

    const targetDb = createDb(`test-before-manifest-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const targetStore = new IdbBlobStore(targetDb);
      const putHashes: string[] = [];
      const streamHashes: string[] = [];
      const trackingStore: BlobStore = {
        put: async (hash, bytes, options) => {
          putHashes.push(hash);
          return targetStore.put(hash, bytes, options);
        },
        putBlob: (hash, blob, options) => targetStore.putBlob(hash, blob, options),
        openWriteStream: async (hash) => {
          streamHashes.push(hash);
          const chunks: Uint8Array[] = [];
          return {
            write: async (chunk) => {
              chunks.push(chunk.slice());
            },
            close: async () => {
              const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
              const merged = new Uint8Array(total);
              let offset = 0;
              for (const chunk of chunks) {
                merged.set(chunk, offset);
                offset += chunk.byteLength;
              }
              await targetStore.put(hash, merged);
            },
            abort: async () => {
              chunks.length = 0;
            },
          };
        },
        get: (hash, options) => targetStore.get(hash, options),
        getBlob: (hash, options) => targetStore.getBlob(hash, options),
        has: (hash, options) => targetStore.has(hash, options),
        delete: (hash, options) => targetStore.delete(hash, options),
        listHashes: (options) => targetStore.listHashes(options),
        clear: (options) => targetStore.clear(options),
      };

      const result = await importBundle(new Blob([zip as BlobPart]), {
        db: targetDb,
        blobStore: trackingStore,
      });

      expect(putHashes).toEqual([pdfHash]);
      expect(streamHashes).toEqual([audioHash]);
      expect(result.importedBlobs).toBe(2);
      expect(result.writtenPdfCount).toBe(1);
      expect(result.skippedPdfCount).toBe(0);
      expect(await targetStore.get(pdfHash)).toEqual(pdfBytes);
      expect(await targetStore.get(audioHash)).toEqual(audioBytes);
    } finally {
      await targetDb.delete();
    }
  });

  it.each([true, false])(
    'hash-verifies a partial small blob on retry instead of skipping it (preindex: %s)',
    async (preindex) => {
      const now = Date.now();
      const pdfBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const pdfHash = await sha256Hex(pdfBytes);
      const manifest = singlePdfManifest(pdfHash, pdfBytes.byteLength, now, 'partial-retry.pdf');
      const zip = await buildStreamingTestZip([
        { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
        { name: 'manifest.json', bytes: strToU8(JSON.stringify(manifest)) },
      ]);
      const files = new Map<string, Uint8Array>();
      let failPut = true;
      let putCalls = 0;

      const makeStore = (): BlobStore => {
        const put = async (hash: string, bytes: Uint8Array): Promise<void> => {
          putCalls++;
          files.set(hash, bytes.slice(0, 2));
          if (failPut) {
            failPut = false;
            throw new Error('simulated interrupted one-shot write');
          }
          files.set(hash, bytes.slice());
        };
        return {
          put,
          putBlob: async (hash, blob) => put(hash, new Uint8Array(await blob.arrayBuffer())),
          get: async (hash) => files.get(hash) ?? null,
          getBlob: async (hash) => {
            const bytes = files.get(hash);
            return bytes ? new Blob([bytes as BlobPart]) : null;
          },
          has: async (hash) => files.has(hash),
          delete: async (hash) => {
            files.delete(hash);
          },
          listHashes: async () => {
            if (!preindex) throw new Error('custom store has no list support');
            return Array.from(files.keys());
          },
          clear: async () => {
            files.clear();
          },
        };
      };

      const targetDb = createDb(`test-partial-retry-${preindex}-${crypto.randomUUID()}`);
      await targetDb.open();
      try {
        await expect(importBundle(zip, { db: targetDb, blobStore: makeStore() })).rejects.toThrow(
          'simulated interrupted one-shot write',
        );
        expect(Array.from(files.get(pdfHash) ?? [])).toEqual([1, 2]);

        // Reopen both the store and DB: durability, not an in-memory marker,
        // must determine whether the next attempt can reuse the candidate.
        targetDb.close();
        await targetDb.open();
        const result = await importBundle(zip, { db: targetDb, blobStore: makeStore() });

        expect(putCalls).toBe(2);
        expect(result.importedBlobs).toBe(1);
        expect(result.skippedBlobs).toBe(0);
        expect(result.writtenPdfCount).toBe(1);
        expect(result.skippedPdfCount).toBe(0);
        expect(result.missingPdfCount).toBe(0);
        expect(files.get(pdfHash)).toEqual(pdfBytes);
      } finally {
        await targetDb.delete();
      }
    },
  );

  it.each([false, true])(
    'repairs a partial large blob after denied cleanup on direct/reload retry (reload: %s)',
    async (reload) => {
      const { zipSync } = await import('fflate');
      const now = Date.now();
      const validBytes = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
      const largeBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES * 2 + 8192);
      for (let index = 0; index < largeBytes.byteLength; index++) {
        largeBytes[index] = (index * 17 + 11) & 0xff;
      }
      const validHash = await sha256Hex(validBytes);
      const largeHash = await sha256Hex(largeBytes);
      const validManifest = singlePdfManifest(
        validHash,
        validBytes.byteLength,
        now,
        'valid-dedup.pdf',
      );
      const largeManifest = singlePdfManifest(
        largeHash,
        largeBytes.byteLength,
        now,
        'partial-large.pdf',
      );
      const manifest = {
        ...largeManifest,
        pdfFiles: [validManifest.pdfFiles[0], largeManifest.pdfFiles[0]],
      };
      const zip = zipSync({
        'manifest.json': strToU8(JSON.stringify(manifest)),
        [`blobs/${validHash}.bin`]: validBytes,
        [`blobs/${largeHash}.bin`]: largeBytes,
      });
      const files = new Map<string, Uint8Array>([[validHash, validBytes.slice()]]);
      const partialSize = SMALL_PDF_BUFFER_CAP_BYTES + 4096;
      let failLarge = true;
      const denyCleanup = true;
      let streamOpens = 0;
      const writeAt = (hash: string, chunk: Uint8Array, offset: number): void => {
        const previous = files.get(hash) ?? new Uint8Array(0);
        const next = new Uint8Array(Math.max(previous.byteLength, offset + chunk.byteLength));
        next.set(previous);
        next.set(chunk, offset);
        files.set(hash, next);
      };
      const makeStore = (): BlobStore => ({
        put: async (hash, bytes) => {
          files.set(hash, bytes.slice());
        },
        putBlob: async (hash, blob) => {
          files.set(hash, new Uint8Array(await blob.arrayBuffer()));
        },
        openWriteStream: async (hash) => {
          streamOpens++;
          if (hash === largeHash) files.set(hash, new Uint8Array(0));
          let offset = 0;
          return {
            write: async (chunk) => {
              if (hash === largeHash && failLarge) {
                const remaining = partialSize - offset;
                if (remaining <= 0) throw new Error('simulated later large batch failure');
                const part = chunk.subarray(0, Math.min(remaining, chunk.byteLength));
                writeAt(hash, part, offset);
                offset += part.byteLength;
                return;
              }
              writeAt(hash, chunk, offset);
              offset += chunk.byteLength;
            },
            close: async () => {
              if (hash === largeHash && failLarge) {
                throw new Error('simulated large close failure');
              }
            },
            abort: async () => {
              if (!denyCleanup) files.delete(hash);
            },
          };
        },
        get: async (hash) => files.get(hash)?.slice() ?? null,
        getBlob: async (hash) => {
          const bytes = files.get(hash);
          return bytes ? new Blob([bytes as BlobPart]) : null;
        },
        has: async (hash) => (files.get(hash)?.byteLength ?? 0) > 0,
        delete: async (hash) => {
          if (!denyCleanup) files.delete(hash);
        },
        listHashes: async () =>
          Array.from(files.entries())
            .filter(([, bytes]) => bytes.byteLength > 0)
            .map(([hash]) => hash),
        clear: async () => {
          files.clear();
        },
      });

      const targetDb = createDb(`test-large-partial-retry-${reload}-${crypto.randomUUID()}`);
      await targetDb.open();
      let store = makeStore();
      try {
        await expect(importBundle(zip, { db: targetDb, blobStore: store })).rejects.toThrow(
          /simulated large/,
        );
        expect(files.get(largeHash)?.byteLength).toBeGreaterThanOrEqual(SMALL_PDF_BUFFER_CAP_BYTES);
        expect(files.get(largeHash)?.byteLength).toBeLessThan(largeBytes.byteLength);
        expect(await targetDb.pdfFiles.count()).toBe(0);
        expect(await targetDb.songs.count()).toBe(0);

        failLarge = false;
        if (reload) {
          targetDb.close();
          await targetDb.open();
          store = makeStore();
        }
        const result = await importBundle(zip, { db: targetDb, blobStore: store });

        expect(result.importedBlobs).toBe(1);
        expect(result.skippedBlobs).toBe(1);
        expect(result.writtenPdfCount).toBe(1);
        expect(result.skippedPdfCount).toBe(1);
        expect(result.missingPdfCount).toBe(0);
        expect(streamOpens).toBe(2);
        expect(files.get(largeHash)).toEqual(largeBytes);
        expect(files.get(validHash)).toEqual(validBytes);
        expect(await targetDb.pdfFiles.count()).toBe(2);
      } finally {
        await targetDb.delete();
      }
    },
  );

  it.each(['nested', 'footerless'] as const)(
    'uses the provisional small-blob cap before a %s manifest',
    async (manifestKind) => {
      const now = Date.now();
      const pdfBytes = new Uint8Array([9, 8, 7, 6, 5, 4]);
      const pdfHash = await sha256Hex(pdfBytes);
      const manifest = singlePdfManifest(pdfHash, pdfBytes.byteLength, now, 'provisional.pdf');
      const completeZip = await buildStreamingTestZip([
        { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
        {
          name: manifestKind === 'nested' ? 'nested/manifest.json' : 'manifest.json',
          bytes: strToU8(JSON.stringify(manifest)),
        },
      ]);
      let zip = completeZip;
      if (manifestKind === 'footerless') {
        const view = new DataView(
          completeZip.buffer,
          completeZip.byteOffset,
          completeZip.byteLength,
        );
        const centralOffset = view.getUint32(completeZip.byteLength - 22 + 16, true);
        zip = completeZip.slice(0, centralOffset);
      }

      const targetDb = createDb(`test-provisional-${manifestKind}-${crypto.randomUUID()}`);
      await targetDb.open();
      try {
        const targetStore = new IdbBlobStore(targetDb);
        const putHashes: string[] = [];
        const streamHashes: string[] = [];
        const trackingStore: BlobStore = {
          put: async (hash, bytes, options) => {
            putHashes.push(hash);
            return targetStore.put(hash, bytes, options);
          },
          putBlob: (hash, blob, options) => targetStore.putBlob(hash, blob, options),
          openWriteStream: async (hash) => {
            streamHashes.push(hash);
            return null;
          },
          get: (hash, options) => targetStore.get(hash, options),
          getBlob: (hash, options) => targetStore.getBlob(hash, options),
          has: (hash, options) => targetStore.has(hash, options),
          delete: (hash, options) => targetStore.delete(hash, options),
          listHashes: (options) => targetStore.listHashes(options),
          clear: (options) => targetStore.clear(options),
        };

        const result = await importBundle(zip, { db: targetDb, blobStore: trackingStore });

        expect(putHashes).toEqual([pdfHash]);
        expect(streamHashes).toEqual([]);
        expect(result.importedBlobs).toBe(1);
        expect(result.writtenPdfCount).toBe(1);
        expect(await targetStore.get(pdfHash)).toEqual(pdfBytes);
      } finally {
        await targetDb.delete();
      }
    },
  );

  it('spills an unknown pre-manifest blob to streaming when it grows past the cap', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 2048);
    for (let index = 0; index < pdfBytes.byteLength; index++) {
      pdfBytes[index] = (index * 19 + 3) & 0xff;
    }
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = singlePdfManifest(pdfHash, pdfBytes.byteLength, now, 'provisional-spill.pdf');
    const zip = await buildStreamingTestZip([
      { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
      { name: 'nested/manifest.json', bytes: strToU8(JSON.stringify(manifest)) },
    ]);

    const targetDb = createDb(`test-provisional-spill-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const targetStore = new IdbBlobStore(targetDb);
      const putHashes: string[] = [];
      const streamHashes: string[] = [];
      let streamedBytes = 0;
      const trackingStore: BlobStore = {
        put: async (hash, bytes, options) => {
          putHashes.push(hash);
          return targetStore.put(hash, bytes, options);
        },
        putBlob: (hash, blob, options) => targetStore.putBlob(hash, blob, options),
        openWriteStream: async (hash) => {
          streamHashes.push(hash);
          const chunks: Uint8Array[] = [];
          return {
            write: async (chunk) => {
              streamedBytes += chunk.byteLength;
              chunks.push(chunk.slice());
            },
            close: async () => {
              const merged = new Uint8Array(
                chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
              );
              let offset = 0;
              for (const chunk of chunks) {
                merged.set(chunk, offset);
                offset += chunk.byteLength;
              }
              await targetStore.put(hash, merged);
            },
            abort: async () => {
              chunks.length = 0;
            },
          };
        },
        get: (hash, options) => targetStore.get(hash, options),
        getBlob: (hash, options) => targetStore.getBlob(hash, options),
        has: (hash, options) => targetStore.has(hash, options),
        delete: (hash, options) => targetStore.delete(hash, options),
        listHashes: (options) => targetStore.listHashes(options),
        clear: (options) => targetStore.clear(options),
      };

      const result = await importBundle(new Blob([zip as BlobPart]), {
        db: targetDb,
        blobStore: trackingStore,
      });

      expect(putHashes).toEqual([]);
      expect(streamHashes).toEqual([pdfHash]);
      expect(streamedBytes).toBe(pdfBytes.byteLength);
      expect(result.writtenPdfCount).toBe(1);
      expect(await targetStore.get(pdfHash)).toEqual(pdfBytes);
    } finally {
      await targetDb.delete();
    }
  });

  it('does not accept a buffering hint without a manifest read by the streaming reader', async () => {
    const now = Date.now();
    const missingHash = 'a'.repeat(64);
    const hint = singlePdfManifest(missingHash, 123, now, 'directory-only.pdf');
    const previewSpy = vi.spyOn(bundleZipPreview, 'readBundleZipPreview').mockResolvedValue({
      manifestText: JSON.stringify(hint),
      embeddedBlobIds: new Set(),
      embeddedBlobBytes: 0,
    });
    const targetDb = createDb(`test-directory-only-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      await expect(
        importBundle(new Uint8Array([0x50, 0x4b, 0x04, 0x03]), {
          db: targetDb,
          blobStore: new IdbBlobStore(targetDb),
        }),
      ).rejects.toThrow(/missing manifest/i);
      expect(await targetDb.pdfFiles.count()).toBe(0);
    } finally {
      previewSpy.mockRestore();
      await targetDb.delete();
    }
  });

  it('hash-verifies a valid existing blob over the cap before deduplicating it', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 1);
    pdfBytes.fill(0x5a);
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = singlePdfManifest(pdfHash, pdfBytes.byteLength, now, 'existing-large.pdf');
    const zip = await buildStreamingTestZip([
      { name: 'manifest.json', bytes: strToU8(JSON.stringify(manifest)) },
      { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
    ]);
    const existingBlob = new Blob([pdfBytes as BlobPart]);
    const nativeStream = existingBlob.stream.bind(existingBlob);
    let bodyReads = 0;
    Object.defineProperty(existingBlob, 'stream', {
      value: () => {
        bodyReads++;
        return nativeStream();
      },
    });
    let putCalls = 0;
    const existingStore: BlobStore = {
      put: async () => {
        putCalls++;
      },
      putBlob: async () => {
        putCalls++;
      },
      get: async () => pdfBytes,
      getBlob: async () => existingBlob,
      has: async () => true,
      delete: async () => {},
      listHashes: async () => [pdfHash],
      clear: async () => {},
    };
    const targetDb = createDb(`test-existing-large-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const result = await importBundle(zip, { db: targetDb, blobStore: existingStore });

      expect(bodyReads).toBeGreaterThan(0);
      expect(putCalls).toBe(0);
      expect(result.importedBlobs).toBe(0);
      expect(result.skippedBlobs).toBe(1);
      expect(result.writtenPdfCount).toBe(0);
      expect(result.skippedPdfCount).toBe(1);
    } finally {
      await targetDb.delete();
    }
  });

  it.each(['source-read', 'synchronous-push'] as const)(
    'settles and aborts outstanding ZIP writers after %s, then retries the same store',
    async (failureKind) => {
      const now = Date.now();
      const pdfBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 32 * 1024);
      for (let index = 0; index < pdfBytes.byteLength; index++) {
        pdfBytes[index] = (index * 31 + 7) & 0xff;
      }
      const pdfHash = await sha256Hex(pdfBytes);
      const manifest = singlePdfManifest(pdfHash, pdfBytes.byteLength, now, 'cleanup-retry.pdf');
      const zip = await buildStreamingTestZip([
        { name: 'manifest.json', bytes: strToU8(JSON.stringify(manifest)) },
        { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
      ]);
      const files = new Map<string, Uint8Array>();
      let abortCalls = 0;
      const store: BlobStore = {
        put: async (hash, bytes) => {
          files.set(hash, bytes.slice());
        },
        putBlob: async (hash, blob) => {
          files.set(hash, new Uint8Array(await blob.arrayBuffer()));
        },
        openWriteStream: async (hash) => {
          const chunks: Uint8Array[] = [];
          return {
            write: async (chunk) => {
              chunks.push(chunk.slice());
            },
            close: async () => {
              const bytes = new Uint8Array(
                chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
              );
              let offset = 0;
              for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
              }
              files.set(hash, bytes);
            },
            abort: async () => {
              abortCalls++;
              chunks.length = 0;
            },
          };
        },
        get: async (hash) => files.get(hash)?.slice() ?? null,
        getBlob: async (hash) => {
          const bytes = files.get(hash);
          return bytes ? new Blob([bytes as BlobPart]) : null;
        },
        has: async (hash) => files.has(hash),
        delete: async (hash) => {
          files.delete(hash);
        },
        listHashes: async () => Array.from(files.keys()),
        clear: async () => files.clear(),
      };
      const targetDb = createDb(`test-zip-cleanup-${failureKind}-${crypto.randomUUID()}`);
      await targetDb.open();
      const originalError = new Error(`${failureKind} original failure`);
      try {
        if (failureKind === 'source-read') {
          const source = new Blob([zip as BlobPart]);
          Object.defineProperty(source, 'stream', {
            configurable: true,
            value: () => {
              let sent = false;
              return new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (!sent) {
                    sent = true;
                    controller.enqueue(zip.slice(0, 64 * 1024));
                  } else {
                    controller.error(originalError);
                  }
                },
              });
            },
          });
          await expect(importBundle(source, { db: targetDb, blobStore: store })).rejects.toBe(
            originalError,
          );
        } else {
          const originalPush = Unzip.prototype.push;
          let pushes = 0;
          const pushSpy = vi.spyOn(Unzip.prototype, 'push').mockImplementation(function (
            this: Unzip,
            chunk,
            final,
          ) {
            pushes++;
            if (pushes === 2) throw originalError;
            return originalPush.call(this, chunk, final);
          });
          try {
            await expect(importBundle(zip, { db: targetDb, blobStore: store })).rejects.toBe(
              originalError,
            );
          } finally {
            pushSpy.mockRestore();
          }
        }
        expect(abortCalls).toBe(1);
        expect(files.size).toBe(0);

        const result = await importBundle(zip, { db: targetDb, blobStore: store });
        expect(result.importedBlobs).toBe(1);
        expect(result.missingPdfCount).toBe(0);
        expect(files.get(pdfHash)).toEqual(pdfBytes);
      } finally {
        await targetDb.delete();
      }
    },
  );

  it('keeps metadata-only Setlist Sync ZIP post-commit checks presence-only', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array([1, 3, 3, 7]);
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = {
      ...singlePdfManifest(pdfHash, pdfBytes.byteLength, now, 'sync-only.pdf'),
      scope: 'setlist',
      bundleKind: 'setlist-sync',
      includesPdfBlobs: false,
    };
    const zip = zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)) });
    const targetDb = createDb(`test-metadata-only-presence-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const store = new IdbBlobStore(targetDb);
      await store.put(pdfHash, pdfBytes);
      const readBlobSpy = vi.spyOn(store, 'readBlob');
      const getBlobSpy = vi.spyOn(store, 'getBlob');
      const result = await importBundle(zip, { db: targetDb, blobStore: store });
      expect(result.bundleKind).toBe('setlist-sync');
      expect(result.missingPdfCount).toBe(0);
      expect(readBlobSpy).not.toHaveBeenCalled();
      expect(getBlobSpy).not.toHaveBeenCalled();
    } finally {
      await targetDb.delete();
    }
  });

  it.each([
    { pattern: 'whole-manifest-first', chunkSize: 0, manifestFirst: true },
    { pattern: 'chunked-duplicates-first', chunkSize: 37, manifestFirst: false },
  ])(
    'proves a valid local duplicate before decoding malformed duplicate DEFLATE data ($pattern)',
    async ({ chunkSize, manifestFirst }) => {
      const now = Date.now();
      const validBytes = new Uint8Array(4096);
      validBytes.fill(0x41);
      const otherBytes = new Uint8Array(4096);
      otherBytes.fill(0x42);
      const validHash = await sha256Hex(validBytes);
      const otherHash = '0'.repeat(64);
      const manifest = singlePdfManifest(
        validHash,
        validBytes.byteLength,
        now,
        'malformed-duplicate.pdf',
      );
      const manifestEntry = ['manifest.json', strToU8(JSON.stringify(manifest))] as const;
      const validEntry = [`blobs/${validHash}.bin`, validBytes] as const;
      const otherEntry = [`blobs/${otherHash}.bin`, otherBytes] as const;
      const entries: Record<string, Uint8Array> = {};
      for (const entry of manifestFirst
        ? [manifestEntry, validEntry, otherEntry]
        : [validEntry, otherEntry, manifestEntry]) {
        entries[entry[0]] = entry[1];
      }
      const zip = zipSync(entries, { level: 6 });
      const otherName = strToU8(`blobs/${otherHash}.bin`);
      const validName = strToU8(`blobs/${validHash}.bin`);
      for (let offset = 0; offset <= zip.byteLength - otherName.byteLength; offset++) {
        if (otherName.every((byte, index) => zip[offset + index] === byte)) {
          zip.set(validName, offset);
        }
      }

      // zipSync writes known local sizes. Rename the second local entry to the
      // same hash, then make its raw DEFLATE block invalid (BTYPE=3).
      const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
      let offset = 0;
      let duplicateNumber = 0;
      let corrupted = false;
      while (offset + 30 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
        const flags = view.getUint16(offset + 6, true);
        const method = view.getUint16(offset + 8, true);
        const compressedSize = view.getUint32(offset + 18, true);
        const nameLength = view.getUint16(offset + 26, true);
        const extraLength = view.getUint16(offset + 28, true);
        const nameStart = offset + 30;
        const dataStart = nameStart + nameLength + extraLength;
        const name = zip.subarray(nameStart, nameStart + nameLength);
        if (
          name.length === validName.length &&
          name.every((byte, index) => byte === validName[index])
        ) {
          duplicateNumber++;
          if (duplicateNumber === 2) {
            expect(method).toBe(8);
            expect(compressedSize).toBeGreaterThan(0);
            zip[dataStart] = 0xff;
            corrupted = true;
            break;
          }
        }
        offset = dataStart + compressedSize + (flags & 8 ? 12 : 0);
      }
      expect(corrupted).toBe(true);

      const targetDb = createDb(`test-malformed-duplicate-${crypto.randomUUID()}`);
      await targetDb.open();
      try {
        const targetStore = new IdbBlobStore(targetDb);
        await targetStore.put(validHash, validBytes);
        const getBlobSpy = vi.spyOn(targetStore, 'getBlob');
        const readBlobSpy = vi.spyOn(targetStore, 'readBlob');
        let input: Uint8Array | Blob = zip;
        if (chunkSize > 0) {
          const blob = new Blob([zip as BlobPart]);
          Object.defineProperty(blob, 'stream', {
            configurable: true,
            value: () =>
              new ReadableStream<Uint8Array>({
                start(controller) {
                  for (let index = 0; index < zip.byteLength; index += chunkSize) {
                    controller.enqueue(zip.slice(index, index + chunkSize));
                  }
                  controller.close();
                },
              }),
          });
          input = blob;
        }
        const result = await importBundle(input, { db: targetDb, blobStore: targetStore });
        expect(result.importedBlobs).toBe(0);
        expect(result.skippedBlobs).toBe(2);
        expect(result.skippedPdfCount).toBe(1);
        expect(result.missingPdfCount).toBe(0);
        expect(await targetStore.get(validHash)).toEqual(validBytes);
        expect(readBlobSpy).toHaveBeenCalled();
        expect(getBlobSpy).not.toHaveBeenCalled();
      } finally {
        await targetDb.delete();
      }
    },
  );

  it('counts distinct disjoint PDF hashes when repeat ZIP entries target empty or prepopulated stores', async () => {
    const { strToU8 } = await import('fflate');
    const now = Date.now();
    const pdfBytes = new Uint8Array([3, 1, 4, 1, 5, 9]);
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      includesPdfBlobs: true,
      books: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'repeat.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: pdfBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: now,
        },
      ],
    };
    const zip = await buildStreamingTestZip([
      { name: 'manifest.json', bytes: strToU8(JSON.stringify(manifest)) },
      { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
      { name: `blobs/${pdfHash}.bin`, bytes: pdfBytes },
    ]);

    const emptyDb = createDb(`test-repeat-empty-${crypto.randomUUID()}`);
    await emptyDb.open();
    try {
      const emptyStore = new IdbBlobStore(emptyDb);
      const emptyResult = await importBundle(zip, { db: emptyDb, blobStore: emptyStore });
      expect(emptyResult.writtenPdfCount).toBe(1);
      expect(emptyResult.skippedPdfCount).toBe(0);
      expect(emptyResult.importedBlobs).toBe(1);
      expect(emptyResult.skippedBlobs).toBe(1);
    } finally {
      await emptyDb.delete();
    }

    const prepopulatedDb = createDb(`test-repeat-prepopulated-${crypto.randomUUID()}`);
    await prepopulatedDb.open();
    try {
      const prepopulatedStore = new IdbBlobStore(prepopulatedDb);
      await prepopulatedStore.put(pdfHash, pdfBytes);
      const prepopulatedResult = await importBundle(zip, {
        db: prepopulatedDb,
        blobStore: prepopulatedStore,
      });
      expect(prepopulatedResult.writtenPdfCount).toBe(0);
      expect(prepopulatedResult.skippedPdfCount).toBe(1);
      expect(prepopulatedResult.importedBlobs).toBe(0);
      expect(prepopulatedResult.skippedBlobs).toBe(2);
    } finally {
      await prepopulatedDb.delete();
    }
  });

  it('applies the small-PDF buffer cap per PDF at the exact boundary and streams larger PDFs in the same ZIP', async () => {
    const now = Date.now();
    const smallBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES);
    const largeBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 1);
    for (let i = 0; i < 4096; i++) {
      smallBytes[i] = (i * 7 + 1) & 0xff;
      largeBytes[i] = (i * 11 + 3) & 0xff;
    }
    const smallHash = await sha256Hex(smallBytes);
    const largeHash = await sha256Hex(largeBytes);
    await blobStore.put(smallHash, smallBytes);
    await blobStore.put(largeHash, largeBytes);
    await testDb.pdfFiles.bulkPut([
      {
        id: smallHash,
        filename: 'exact-cap.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: smallBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        pageAnchors: [],
        projectIds: [],
        createdAt: now,
      },
      {
        id: largeHash,
        filename: 'over-cap.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: largeBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        pageAnchors: [],
        projectIds: [],
        createdAt: now,
      },
    ]);
    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: testDb,
      blobStore,
    });

    const targetDb = createDb(`test-cap-boundary-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const targetStore = new IdbBlobStore(targetDb);
      const putHashes: string[] = [];
      const streamHashes: string[] = [];
      const streamingStore: BlobStore = {
        put: async (hash, bytes, options) => {
          putHashes.push(hash);
          return targetStore.put(hash, bytes, options);
        },
        putBlob: (hash, blob, options) => targetStore.putBlob(hash, blob, options),
        openWriteStream: async (hash) => {
          streamHashes.push(hash);
          const chunks: Uint8Array[] = [];
          return {
            write: async (chunk) => {
              chunks.push(chunk.slice());
            },
            close: async () => {
              const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
              const merged = new Uint8Array(total);
              let offset = 0;
              for (const chunk of chunks) {
                merged.set(chunk, offset);
                offset += chunk.byteLength;
              }
              await targetStore.put(hash, merged);
            },
            abort: async () => {
              chunks.length = 0;
            },
          };
        },
        get: (hash, options) => targetStore.get(hash, options),
        getBlob: (hash, options) => targetStore.getBlob(hash, options),
        has: (hash, options) => targetStore.has(hash, options),
        delete: (hash, options) => targetStore.delete(hash, options),
        listHashes: (options) => targetStore.listHashes(options),
        clear: (options) => targetStore.clear(options),
      };

      const result = await importBundle(exported.data as Uint8Array, {
        db: targetDb,
        blobStore: streamingStore,
      });

      expect(putHashes).toEqual([smallHash]);
      expect(streamHashes).toEqual([largeHash]);
      expect(result.importedBlobs).toBe(2);
      expect(result.writtenPdfCount).toBe(2);
      expect(result.skippedPdfCount).toBe(0);
      expect(await targetStore.get(smallHash)).toEqual(smallBytes);
      expect(await targetStore.get(largeHash)).toEqual(largeBytes);
    } finally {
      await targetDb.delete();
    }
  });

  it('streams new large PDFs chunk-by-chunk via openWriteStream() without calling put()', async () => {
    const now = Date.now();
    // Above the small-PDF buffering cap, so the existing streaming path is used.
    const pdfBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 1024);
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

  it('reports PDF written and skipped counts separately from legacy audio blobs', async () => {
    const now = Date.now();
    const pdfWrittenBytes = new Uint8Array([1, 2, 3, 4]);
    const pdfSkippedBytes = new Uint8Array([5, 6, 7, 8]);
    const audioBytes = new Uint8Array([9, 10, 11, 12]);
    const pdfWrittenHash = await sha256Hex(pdfWrittenBytes);
    const pdfSkippedHash = await sha256Hex(pdfSkippedBytes);
    const audioHash = await sha256Hex(audioBytes);
    await blobStore.put(pdfWrittenHash, pdfWrittenBytes);
    await blobStore.put(pdfSkippedHash, pdfSkippedBytes);
    await blobStore.put(audioHash, audioBytes);
    await testDb.pdfFiles.bulkPut([
      {
        id: pdfWrittenHash,
        filename: 'written.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: pdfWrittenBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        pageAnchors: [],
        projectIds: [],
        createdAt: now,
      },
      {
        id: pdfSkippedHash,
        filename: 'skipped.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: pdfSkippedBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        pageAnchors: [],
        projectIds: [],
        createdAt: now,
      },
    ]);
    await testDb.audioTracks.put({
      id: audioHash,
      filename: 'legacy.mp3',
      title: 'Legacy Practice Track',
      mimeType: 'audio/mpeg',
      projectIds: [],
      createdAt: now,
    });
    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: testDb,
      blobStore,
    });

    const targetDb = createDb(`test-pdf-counts-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const targetStore = new IdbBlobStore(targetDb);
      // Pre-populate one PDF and the legacy audio blob.
      await targetStore.put(pdfSkippedHash, pdfSkippedBytes);
      await targetStore.put(audioHash, audioBytes);

      const result = await importBundle(exported.data as Uint8Array, {
        db: targetDb,
        blobStore: targetStore,
      });

      expect(result.importedBlobs).toBe(1); // legacy combined: one PDF written, audio skipped
      expect(result.skippedBlobs).toBe(2); // legacy combined: one PDF + one audio skipped
      expect(result.writtenPdfCount).toBe(1);
      expect(result.skippedPdfCount).toBe(1);
      expect(await targetStore.has(pdfWrittenHash)).toBe(true);
    } finally {
      await targetDb.delete();
    }
  });

  it('spills buffered data to the streaming path when an unexpectedly small declared PDF grows past the cap or is declared large', async () => {
    const { Zip, ZipPassThrough, strToU8 } = await import('fflate');
    const now = Date.now();
    const normalBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const overflowBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 2048);
    const declaredLargeBytes = new Uint8Array(4096);
    for (let i = 0; i < overflowBytes.length; i++) overflowBytes[i] = (i * 13 + 5) & 0xff;
    for (let i = 0; i < declaredLargeBytes.length; i++) declaredLargeBytes[i] = (i * 17 + 9) & 0xff;
    const normalHash = await sha256Hex(normalBytes);
    const overflowHash = await sha256Hex(overflowBytes);
    const declaredLargeHash = await sha256Hex(declaredLargeBytes);
    const manifest = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      includesPdfBlobs: true,
      books: [],
      projects: [],
      songs: [],
      charts: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
      pdfFiles: [
        // ZIP streaming headers omit sizes; the manifest still declares these sizes.
        {
          id: overflowHash,
          filename: 'overflow.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: 1024,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: now,
        },
        {
          id: declaredLargeHash,
          filename: 'declared-large.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: SMALL_PDF_BUFFER_CAP_BYTES + 1,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: now,
        },
        {
          id: normalHash,
          filename: 'normal.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: normalBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: now,
        },
      ],
    };
    const chunks: Uint8Array[] = [];
    let resolveZip: (() => void) | null = null;
    const zipDone = new Promise<void>((resolve) => {
      resolveZip = resolve;
    });
    const zip = new Zip((err, chunk, final) => {
      if (err) throw err;
      if (chunk) chunks.push(chunk.slice());
      if (final) resolveZip?.();
    });
    const manifestEntry = new ZipPassThrough('manifest.json');
    zip.add(manifestEntry);
    manifestEntry.push(strToU8(JSON.stringify(manifest)), true);
    for (const [hash, bytes] of [
      [overflowHash, overflowBytes],
      [declaredLargeHash, declaredLargeBytes],
      [normalHash, normalBytes],
    ] as const) {
      const entry = new ZipPassThrough(`blobs/${hash}.bin`);
      zip.add(entry);
      entry.push(bytes, true);
    }
    zip.end();
    await zipDone;
    expect(resolveZip).not.toBeNull();
    const zipBytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      zipBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const chunkedZip = new Blob([zipBytes]);
    Object.defineProperty(chunkedZip, 'stream', {
      configurable: true,
      value: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let index = 0; index < zipBytes.byteLength; index += 64 * 1024) {
              controller.enqueue(zipBytes.slice(index, index + 64 * 1024));
            }
            controller.close();
          },
        }),
    });

    const targetDb = createDb(`test-cap-overflow-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      const targetStore = new IdbBlobStore(targetDb);
      const putHashes: string[] = [];
      const streamHashes: string[] = [];
      const streamingStore: BlobStore = {
        put: async (hash, bytes, options) => {
          putHashes.push(hash);
          return targetStore.put(hash, bytes, options);
        },
        putBlob: (hash, blob, options) => targetStore.putBlob(hash, blob, options),
        openWriteStream: async (hash) => {
          streamHashes.push(hash);
          const streamed: Uint8Array[] = [];
          return {
            write: async (chunk) => {
              streamed.push(chunk.slice());
            },
            close: async () => {
              const total = streamed.reduce((sum, chunk) => sum + chunk.byteLength, 0);
              const merged = new Uint8Array(total);
              let writeOffset = 0;
              for (const chunk of streamed) {
                merged.set(chunk, writeOffset);
                writeOffset += chunk.byteLength;
              }
              await targetStore.put(hash, merged);
            },
            abort: async () => {
              streamed.length = 0;
            },
          };
        },
        get: (hash, options) => targetStore.get(hash, options),
        getBlob: (hash, options) => targetStore.getBlob(hash, options),
        has: (hash, options) => targetStore.has(hash, options),
        delete: (hash, options) => targetStore.delete(hash, options),
        listHashes: (options) => targetStore.listHashes(options),
        clear: (options) => targetStore.clear(options),
      };

      const result = await importBundle(chunkedZip, {
        db: targetDb,
        blobStore: streamingStore,
      });

      expect(putHashes).toEqual([normalHash]);
      expect(streamHashes).toEqual([overflowHash, declaredLargeHash]);
      expect(result.importedBlobs).toBe(3);
      expect(result.writtenPdfCount).toBe(3);
      expect(await targetStore.get(normalHash)).toEqual(normalBytes);
      expect(await targetStore.get(overflowHash)).toEqual(overflowBytes);
      expect(await targetStore.get(declaredLargeHash)).toEqual(declaredLargeBytes);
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
