import 'fake-indexeddb/auto';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppSettingsSchema,
  AudioTrackSchema,
  BookSchema,
  ChartSchema,
  PageAnnotationSchema,
  PdfFileSchema,
  PortableBundleV1Schema,
  ProjectSchema,
  SetlistSchema,
  SongSchema,
} from '../model/schemas';
import { type BlobStore, IdbBlobStore } from '../storage/blobStore';
import {
  blobStorageTables,
  controlTables,
  createDb,
  type HipFolioDb,
  libraryInfrastructureTables,
  readResetEpoch,
} from '../storage/db';
import { sha256Hex } from '../storage/hash';
import {
  exportBundle,
  exportCompactSetlistPacket,
  importBundle,
  inspectBundle,
  migrateBundle,
} from './bundleService';
import { resetLocalAppData } from './resetService';

describe('bundleService compatibility & completeness guardrails', () => {
  const openDbs: HipFolioDb[] = [];

  function makeDb(): HipFolioDb {
    const db = createDb(`BundleCompatDb_${Math.random().toString(36).slice(2)}`);
    openDbs.push(db);
    return db;
  }

  afterEach(async () => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db) {
        db.close();
        await db.delete();
      }
    }
  });

  it('guards table completeness: every non-blobs Dexie table is represented in PortableBundleV1Schema and full export', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);

    // Every non-internal Dexie table must exist on PortableBundleV1Schema.
    // 'blobs' is serialized as blobs/<sha256>.bin; restore tables, the inactive
    // metadata bank and publication/control state are private storage
    // infrastructure explicitly excluded from the export model.
    for (const internalTable of [
      ...blobStorageTables,
      ...libraryInfrastructureTables,
      ...controlTables,
    ]) {
      expect(db.tables.some((table) => table.name === internalTable)).toBe(true);
    }
    const excludedTables = new Set<string>([
      'blobs',
      ...blobStorageTables,
      ...libraryInfrastructureTables,
      ...controlTables,
    ]);
    const dexieTableNames = db.tables
      .map((t) => t.name)
      .filter((name) => !excludedTables.has(name));
    const schemaKeys = new Set(Object.keys(PortableBundleV1Schema.shape));

    for (const tableName of dexieTableNames) {
      expect(schemaKeys.has(tableName)).toBe(true);
    }

    // Confirm full JSON export emits every non-settings array key
    await db.control.put({ id: 'reset', epoch: 7 });
    const exported = await exportBundle({ scope: 'full', includeBlobs: false, db, blobStore });
    const parsed = JSON.parse(exported.data as string) as Record<string, unknown>;
    for (const tableName of dexieTableNames) {
      if (tableName === 'settings') continue; // optional when db.settings('app') is absent
      expect(Array.isArray(parsed[tableName])).toBe(true);
    }
    expect(parsed).not.toHaveProperty('control');
    expect(parsed).not.toHaveProperty('libraryControl');
    for (const internalTable of libraryInfrastructureTables) {
      expect(parsed).not.toHaveProperty(internalTable);
    }
    expect(exported.data as string).not.toContain('"epoch"');
  });

  it('retains only reset fencing metadata across reset and advances the durable epoch', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);
    await db.projects.put({ id: 'p1', name: 'Project', color: '#3b82f6', updatedAt: 1 });
    await db.blobs.put({ hash: 'legacy-hash', bytes: Uint8Array.of(1, 2) });
    const before = await readResetEpoch(db);

    await resetLocalAppData({ db, blobStore });

    expect(await readResetEpoch(db)).toBe(before + 1);
    expect(await db.control.toArray()).toEqual([{ id: 'reset', epoch: before + 1 }]);
    for (const table of db.tables) {
      if (table.name === 'control') continue;
      expect(await table.count(), table.name).toBe(0);
    }
  });

  it('fences a stale import across separate Dexie connections to the same database', async () => {
    const dbName = `BundleCompatCrossContext_${Math.random().toString(36).slice(2)}`;
    const dbA = createDb(dbName);
    const dbB = createDb(dbName);
    try {
      await Promise.all([dbA.open(), dbB.open()]);
      const storeA = new IdbBlobStore(dbA);
      const pdfBytes = Uint8Array.of(37, 80, 68, 70, 1, 2, 3);
      const pdfHash = await sha256Hex(pdfBytes);
      const now = Date.now();
      const zip = zipSync({
        'manifest.json': strToU8(
          JSON.stringify({
            schemaVersion: 1,
            exportedAt: now,
            scope: 'full',
            includesPdfBlobs: true,
            books: [],
            pdfFiles: [
              {
                id: pdfHash,
                filename: 'cross-context.pdf',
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
            songs: [],
            charts: [],
            projects: [],
            setlists: [],
            audioTracks: [],
            annotations: [],
          }),
        ),
        [`blobs/${pdfHash}.bin`]: pdfBytes,
      });

      let releaseWrite!: () => void;
      const writeGate = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      let markWriteEntered!: () => void;
      const writeEntered = new Promise<void>((resolve) => {
        markWriteEntered = resolve;
      });
      let paused = false;
      const pacingStore: BlobStore = {
        put: async (hash, bytes, options) => {
          if (!paused) {
            paused = true;
            markWriteEntered();
            await writeGate;
          }
          await storeA.put(hash, bytes, options);
        },
        putBlob: (hash, blob, options) => storeA.putBlob(hash, blob, options),
        get: (hash, options) => storeA.get(hash, options),
        getBlob: (hash, options) => storeA.getBlob(hash, options),
        readBlob: (hash, options) => storeA.readBlob(hash, options),
        has: (hash, options) => storeA.has(hash, options),
        delete: (hash, options) => storeA.delete(hash, options),
        listHashes: (options) => storeA.listHashes(options),
        clear: (options) => storeA.clear(options),
      };

      const importPromise = importBundle(zip, { db: dbA, blobStore: pacingStore });
      await writeEntered;
      expect(await readResetEpoch(dbA)).toBe(0);

      // Load a fresh module graph and reset through the second Dexie connection
      // so no module-local reset state is shared with the in-flight import.
      vi.resetModules();
      const [{ resetLocalAppData: resetFromOtherContext }, { IdbBlobStore: OtherIdbBlobStore }] =
        await Promise.all([import('./resetService'), import('../storage/blobStore')]);
      await resetFromOtherContext({ db: dbB, blobStore: new OtherIdbBlobStore(dbB) });
      expect(await readResetEpoch(dbA)).toBe(1);
      expect(await dbA.control.toArray()).toEqual([{ id: 'reset', epoch: 1 }]);
      expect(await dbA.projects.count()).toBe(0);

      // The stale import resumes after reset, writes a canonical blob again
      // (leaving it unreferenced), but must not publish metadata.
      releaseWrite();
      await expect(importPromise).rejects.toThrow(/reset during the operation/i);
      expect(await dbA.pdfFiles.count()).toBe(0);
      expect(await dbA.pdfFiles.get(pdfHash)).toBeUndefined();
      expect(await dbA.books.count()).toBe(0);
      expect(await storeA.has(pdfHash)).toBe(true);
    } finally {
      dbA.close();
      dbB.close();
      await dbA.delete();
    }
  });

  it('round-trips EVERY optional and non-default field across all 9 entity types + blobs through export -> reset -> import', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);

    const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 1, 2, 3]);
    const pdfHash = await sha256Hex(pdfBytes);
    await blobStore.put(pdfHash, pdfBytes);

    const audioBytes = new Uint8Array([73, 68, 51, 3, 0, 0, 0, 9, 8, 7]);
    const audioHash = await sha256Hex(audioBytes);
    await blobStore.put(audioHash, audioBytes);

    const project = ProjectSchema.parse({
      id: 'proj-jazz',
      name: 'Jazz Quartet',
      color: '#10b981',
      updatedAt: 1700000100,
    });

    const book = BookSchema.parse({
      id: 'book-rb1',
      title: 'Real Book Vol 1',
      igbBookCode: 'realbk1',
      indexVersion: 3,
      twelveKeyLayout: {
        order: [0, 5, 10, 3, 8, 1, 6, 11, 4, 9, 2, 7],
        pagesPerKey: 2,
        baseKey: 0,
      },
      projectIds: ['proj-jazz'],
      updatedAt: 1700000200,
    });

    const pdfFile = PdfFileSchema.parse({
      id: pdfHash,
      filename: 'realbk1-bb.pdf',
      aliases: ['RealBook1_Bb_5thEd.pdf'],
      pageCount: 412,
      byteSize: pdfBytes.byteLength,
      bookId: 'book-rb1',
      kind: 'fakebook',
      ownerSetlistId: 'set-gig-1',
      writtenFor: 'Bb',
      twelveKeyLayout: {
        order: [0, 5, 10, 3, 8, 1, 6, 11, 4, 9, 2, 7],
        pagesPerKey: 2,
        baseKey: 0,
      },
      projectIds: ['proj-jazz'],
      pageAnchors: [
        { bookPage: 1, pdfPage: 13, note: 'TOC offset' },
        { bookPage: 200, pdfPage: 214, note: 'Missing scan page 198' },
      ],
      missingBookPages: [198, 305],
      createdAt: 1700000300,
      updatedAt: 1700000350,
    });

    const song = SongSchema.parse({
      id: 'song-autumn',
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      composer: 'Joseph Kosma',
      lyricist: 'Johnny Mercer',
      year: 1945,
      copyrightStatus: 'copyrighted',
      aliases: ['Les Feuilles Mortes'],
      tags: ['Jazz', 'Standard', 'Ballad'],
      updatedAt: 1700000400,
    });

    const pdfChart = ChartSchema.parse({
      id: 'chart-autumn-pdf',
      songId: 'song-autumn',
      bookId: 'book-rb1',
      pdfId: pdfHash,
      label: 'Bb Trumpet Scan',
      key: { pitchClass: 7, display: 'Gm', quality: 'min' },
      writtenFor: 'Bb',
      bookPage: 34,
      pdfStartPage: 46,
      pdfPages: [46, 47],
      pageCount: 2,
      supersededPdfHashes: ['old-hash-v1'],
      projectIds: ['proj-jazz'],
      tags: ['Horn Section', 'Opener'],
      updatedAt: 1700000500,
    });

    const chordChart = ChartSchema.parse({
      id: 'chart-autumn-ireal',
      songId: 'song-autumn',
      bookId: 'book-rb1',
      label: 'Chord Grid',
      key: { pitchClass: 7, display: 'Gm', quality: 'min' },
      writtenFor: 'C',
      pageCount: 1,
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: '[T44*A|C-7 |F7 |Bb^7 |Eb^7 |A-7b5 |D7b9 |G-6 |G-6 ]',
        style: 'Medium Swing',
        tempo: 138,
        repeats: 3,
      },
      supersededPdfHashes: [],
      projectIds: ['proj-jazz'],
      tags: ['Chord Chart'],
      updatedAt: 1700000550,
    });

    const setlist = SetlistSchema.parse({
      id: 'set-gig-1',
      name: 'Friday Night Quartet',
      projectId: 'proj-jazz',
      items: [
        { id: 'item-sec-1', kind: 'section', title: 'Set 1' },
        {
          id: 'item-ch-1',
          kind: 'chart',
          chartId: 'chart-autumn-ireal',
          targetKey: { pitchClass: 2, display: 'Dm', quality: 'min' },
          instrumentOverride: 'Eb',
          tempo: '140 bpm',
          note: 'Bass intro 8 bars',
        },
        {
          id: 'item-ph-1',
          kind: 'placeholder',
          title: 'Encore Jam',
          songId: 'song-autumn',
          key: { pitchClass: 5, display: 'F', quality: 'maj' },
          tempo: 'Up Swing',
          note: 'Trade 4s',
          sourceHint: { pdfFilename: 'encore.pdf', startPage: 3, pageCount: 2 },
        },
      ],
      updatedAt: 1700000600,
    });

    const audioTrack = AudioTrackSchema.parse({
      id: audioHash,
      songId: 'song-autumn',
      chartId: 'chart-autumn-pdf',
      projectIds: ['proj-jazz'],
      filename: 'autumn-leaves-ref.mp3',
      title: 'Cannonball Reference',
      mimeType: 'audio/mpeg',
      durationSec: 342.5,
      createdAt: 1700000700,
    });

    const annotation = PageAnnotationSchema.parse({
      id: 'ann-1',
      chartId: 'chart-autumn-pdf',
      pageIndex: 0,
      kind: 'stamp',
      data: { label: 'D.S. al Coda', x: 0.72, y: 0.14, color: '#ef4444' },
      updatedAt: 1700000800,
    });

    const settings = AppSettingsSchema.parse({
      id: 'app',
      theme: 'light',
      activeInstrument: 'Bb',
      cueRotateForMultiPage: false,
      landscapeSpreadStep: 1,
      autoCropMargins: true,
      readerMode: 'paged',
      pedalNextKeys: ['ArrowRight', 'Enter'],
      pedalPrevKeys: ['ArrowLeft', 'Backspace'],
      preferredBookIds: ['book-rb1'],
      multiEditionClickAction: 'open-preferred',
      showBuildShaOverlay: true,
    });

    await db.projects.put(project);
    await db.books.put(book);
    await db.pdfFiles.put(pdfFile);
    await db.songs.put(song);
    await db.charts.bulkPut([pdfChart, chordChart]);
    await db.setlists.put(setlist);
    await db.audioTracks.put(audioTrack);
    await db.annotations.put(annotation);
    await db.settings.put(settings);

    const exported = await exportBundle({ scope: 'full', includeBlobs: true, db, blobStore });
    expect(exported.blob).toBeInstanceOf(Blob);

    await resetLocalAppData({ db, blobStore });
    expect(await db.songs.count()).toBe(0);
    expect(await db.settings.get('app')).toBeUndefined();
    expect(await blobStore.has(pdfHash)).toBe(false);

    const result = await importBundle(exported.blob as Blob, { db, blobStore });
    expect(result.importedBlobs).toBe(2);
    expect(result.missingPdfCount).toBe(0);

    expect(await db.projects.get('proj-jazz')).toEqual(project);
    expect(await db.books.get('book-rb1')).toEqual(book);
    expect(await db.pdfFiles.get(pdfHash)).toEqual(pdfFile);
    expect(await db.songs.get('song-autumn')).toEqual(song);
    expect(await db.charts.get('chart-autumn-pdf')).toEqual(pdfChart);
    expect(await db.charts.get('chart-autumn-ireal')).toEqual(chordChart);
    expect(await db.setlists.get('set-gig-1')).toEqual(setlist);
    expect(await db.audioTracks.get(audioHash)).toEqual(audioTrack);
    expect(await db.annotations.get('ann-1')).toEqual(annotation);
    expect(await db.settings.get('app')).toEqual(settings);
    expect(await blobStore.has(pdfHash)).toBe(true);
    expect(await blobStore.has(audioHash)).toBe(true);
  });

  it('backwards compatibility: imports a frozen minimal early-v1 golden bundle with legacy theme/readerMode and omitted newer fields', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);

    // DO NOT add newly invented fields to this frozen fixture — it represents an early v1 backup.
    const frozenLegacyV1Json = JSON.stringify({
      exportedAt: 1690000000000,
      scope: 'full',
      books: [
        {
          id: 'legacy-book-1',
          title: 'Legacy Fakebook',
          updatedAt: 1690000000000,
        },
      ],
      pdfFiles: [
        {
          id: 'legacy-pdf-sha',
          filename: 'legacy.pdf',
          pageCount: 100,
          byteSize: 12345,
          bookId: 'legacy-book-1',
          createdAt: 1690000000000,
        },
      ],
      songs: [
        {
          id: 'legacy-song-1',
          title: 'Blue Bossa',
          normalizedTitle: 'blue bossa',
          updatedAt: 1690000000000,
        },
      ],
      charts: [
        {
          id: 'legacy-chart-1',
          songId: 'legacy-song-1',
          bookId: 'legacy-book-1',
          pdfId: 'legacy-pdf-sha',
          bookPage: 42,
          pageCount: 1,
          updatedAt: 1690000000000,
        },
      ],
      projects: [{ id: 'legacy-proj-1', name: 'Old Combo' }],
      setlists: [
        {
          id: 'legacy-set-1',
          name: '2024 Gig',
          items: [
            { id: 'li-1', kind: 'chart', chartId: 'legacy-chart-1' },
            { id: 'li-2', kind: 'placeholder', title: 'Vocal Feature' },
          ],
          updatedAt: 1690000000000,
        },
      ],
      settings: {
        id: 'app',
        theme: 'stage',
        readerMode: 'continuous',
      },
    });

    const migrated = migrateBundle(frozenLegacyV1Json);
    expect(migrated.schemaVersion).toBe(1);
    expect(migrated.settings?.theme).toBe('dark');
    expect(migrated.settings?.readerMode).toBe('horizontal');
    expect(migrated.settings?.showBuildShaOverlay).toBe(false);
    expect(migrated.settings?.multiEditionClickAction).toBe('expand');
    expect(migrated.settings?.preferredBookIds).toEqual([]);
    expect(migrated.pdfFiles[0].writtenFor).toBe('C');
    expect(migrated.pdfFiles[0].pageAnchors).toEqual([]);

    const imported = await importBundle(frozenLegacyV1Json, { db, blobStore });
    expect(imported.mergedEntities).toBeGreaterThanOrEqual(6);
    expect((await db.settings.get('app'))?.theme).toBe('dark');
    expect((await db.settings.get('app'))?.readerMode).toBe('horizontal');
    expect((await db.charts.get('legacy-chart-1'))?.tags).toEqual([]);
  });

  it('forward compatibility: safely ignores unknown extra fields from newer app versions', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);

    const futureBundleJson = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 1750000000000,
      scope: 'full',
      futureRootField: { nested: true },
      songs: [
        {
          id: 'song-future',
          title: 'Solar',
          normalizedTitle: 'solar',
          updatedAt: 1750000000000,
          futureSongField: 'miles-davis-extra',
        },
      ],
      charts: [
        {
          id: 'chart-future',
          songId: 'song-future',
          pageCount: 1,
          updatedAt: 1750000000000,
          futureChartNotes: 'Repeat bridge 2x',
        },
      ],
      settings: {
        id: 'app',
        theme: 'dark',
        futureExperimentalFlag: true,
      },
    });

    const migrated = migrateBundle(futureBundleJson);
    expect(migrated.songs[0].title).toBe('Solar');

    await importBundle(futureBundleJson, { db, blobStore });
    expect((await db.songs.get('song-future'))?.title).toBe('Solar');
    expect((await db.charts.get('chart-future'))?.pageCount).toBe(1);
    expect((await db.settings.get('app'))?.theme).toBe('dark');
  });

  it('preserves Chart.tags (union) and non-empty key/label/writtenFor across both newer and older incoming merges', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);

    await db.songs.put(
      SongSchema.parse({
        id: 'song-1',
        title: 'All The Things You Are',
        normalizedTitle: 'all the things you are',
        updatedAt: 1000,
      }),
    );

    // Local chart already has manually labeled key + local tag
    await db.charts.put(
      ChartSchema.parse({
        id: 'chart-1',
        songId: 'song-1',
        label: 'Quartet Lead Sheet',
        key: { pitchClass: 8, display: 'Ab', quality: 'maj' },
        writtenFor: 'C',
        pageCount: 1,
        tags: ['Swing'],
        updatedAt: 2000,
      }),
    );

    // 1. Incoming NEWER chart has blank key/label/writtenFor + a different tag -> must NOT wipe local key/label/tags!
    const newerSparseBundle = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 3000,
      scope: 'full',
      songs: [
        {
          id: 'song-1',
          title: 'All The Things You Are',
          normalizedTitle: 'all the things you are',
          updatedAt: 3000,
        },
      ],
      charts: [
        {
          id: 'chart-1',
          songId: 'song-1',
          pageCount: 1,
          tags: ['Standard'],
          updatedAt: 3000,
        },
      ],
    });

    await importBundle(newerSparseBundle, { db, blobStore });
    const afterNewer = await db.charts.get('chart-1');
    expect(afterNewer?.key).toEqual({ pitchClass: 8, display: 'Ab', quality: 'maj' });
    expect(afterNewer?.label).toBe('Quartet Lead Sheet');
    expect(afterNewer?.writtenFor).toBe('C');
    expect(new Set(afterNewer?.tags)).toEqual(new Set(['Swing', 'Standard']));

    // 2. Local chart without key receives OLDER chart that has a key + extra tag -> must backfill key + union tags!
    await db.charts.put(
      ChartSchema.parse({
        id: 'chart-2',
        songId: 'song-1',
        pageCount: 1,
        tags: ['Ballad'],
        updatedAt: 5000,
      }),
    );

    const olderEnrichedBundle = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 4000,
      scope: 'full',
      songs: [
        {
          id: 'song-1',
          title: 'All The Things You Are',
          normalizedTitle: 'all the things you are',
          updatedAt: 4000,
        },
      ],
      charts: [
        {
          id: 'chart-2',
          songId: 'song-1',
          label: 'Vocal Key',
          key: { pitchClass: 5, display: 'F', quality: 'maj' },
          writtenFor: 'Bb',
          pageCount: 1,
          tags: ['Vocal'],
          updatedAt: 4000,
        },
      ],
    });

    await importBundle(olderEnrichedBundle, { db, blobStore });
    const afterOlder = await db.charts.get('chart-2');
    expect(afterOlder?.key).toEqual({ pitchClass: 5, display: 'F', quality: 'maj' });
    expect(afterOlder?.label).toBe('Vocal Key');
    expect(afterOlder?.writtenFor).toBe('Bb');
    expect(new Set(afterOlder?.tags)).toEqual(new Set(['Ballad', 'Vocal']));
  });

  it('exports a multi-book subset via scope: books + targetIds without leaking unselected books or standalone project charts', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);

    const pdfA = new Uint8Array([1, 2, 3, 4]);
    const hashA = await sha256Hex(pdfA);
    await blobStore.put(hashA, pdfA);

    const pdfC = new Uint8Array([5, 6, 7, 8]);
    const hashC = await sha256Hex(pdfC);
    await blobStore.put(hashC, pdfC);

    await db.projects.put(ProjectSchema.parse({ id: 'proj-private', name: 'Private Band' }));
    await db.books.bulkPut([
      BookSchema.parse({
        id: 'book-a',
        title: 'Book A',
        projectIds: ['proj-private'],
        updatedAt: 100,
      }),
      BookSchema.parse({ id: 'book-b', title: 'Book B', projectIds: [], updatedAt: 100 }),
      BookSchema.parse({
        id: 'book-c',
        title: 'Book C (Excluded)',
        projectIds: ['proj-private'],
        updatedAt: 100,
      }),
    ]);
    await db.pdfFiles.bulkPut([
      PdfFileSchema.parse({
        id: hashA,
        filename: 'book-a.pdf',
        pageCount: 10,
        byteSize: pdfA.byteLength,
        bookId: 'book-a',
        kind: 'fakebook',
        projectIds: ['proj-private'],
        createdAt: 100,
      }),
      PdfFileSchema.parse({
        id: hashC,
        filename: 'book-c.pdf',
        pageCount: 10,
        byteSize: pdfC.byteLength,
        bookId: 'book-c',
        kind: 'fakebook',
        projectIds: ['proj-private'],
        createdAt: 100,
      }),
    ]);
    await db.songs.bulkPut([
      SongSchema.parse({
        id: 's-a',
        title: 'Tune A',
        normalizedTitle: 'tune a',
        composer: 'Comp A',
        updatedAt: 100,
      }),
      SongSchema.parse({ id: 's-b', title: 'Tune B', normalizedTitle: 'tune b', updatedAt: 100 }),
      SongSchema.parse({ id: 's-c', title: 'Tune C', normalizedTitle: 'tune c', updatedAt: 100 }),
      SongSchema.parse({
        id: 's-solo',
        title: 'Private Chart',
        normalizedTitle: 'private chart',
        updatedAt: 100,
      }),
    ]);
    await db.charts.bulkPut([
      ChartSchema.parse({
        id: 'c-a',
        songId: 's-a',
        bookId: 'book-a',
        pdfId: hashA,
        bookPage: 1,
        pageCount: 1,
        projectIds: ['proj-private'],
        updatedAt: 100,
      }),
      ChartSchema.parse({
        id: 'c-b',
        songId: 's-b',
        bookId: 'book-b',
        bookPage: 2,
        pageCount: 1,
        updatedAt: 100,
      }),
      ChartSchema.parse({
        id: 'c-c',
        songId: 's-c',
        bookId: 'book-c',
        pdfId: hashC,
        bookPage: 3,
        pageCount: 1,
        updatedAt: 100,
      }),
      ChartSchema.parse({
        id: 'c-solo',
        songId: 's-solo',
        pageCount: 1,
        projectIds: ['proj-private'],
        updatedAt: 100,
      }),
    ]);

    const res = await exportBundle({
      scope: 'books',
      targetIds: ['book-a', 'book-b'],
      includeBlobs: true,
      db,
      blobStore,
    });
    expect(res.filename).toContain('books-2-selected');

    // Import into a clean recipient DB and verify exact isolation
    const recipientDb = makeDb();
    const recipientStore = new IdbBlobStore(recipientDb);
    const importRes = await importBundle(res.blob as Blob, {
      db: recipientDb,
      blobStore: recipientStore,
    });

    expect(importRes.importedBlobs).toBe(1);
    expect((await recipientDb.books.toArray()).map((b) => b.id).sort()).toEqual([
      'book-a',
      'book-b',
    ]);
    expect((await recipientDb.books.get('book-a'))?.projectIds).toEqual([]);
    expect((await recipientDb.charts.toArray()).map((c) => c.id).sort()).toEqual(['c-a', 'c-b']);
    expect((await recipientDb.songs.toArray()).map((s) => s.id).sort()).toEqual(['s-a', 's-b']);
    expect((await recipientDb.songs.get('s-a'))?.composer).toBe('Comp A');
    expect(await recipientDb.projects.count()).toBe(0);
    expect(await recipientStore.has(hashA)).toBe(true);
    expect(await recipientStore.has(hashC)).toBe(false);
  });

  it('propagates newer upstream PdfFile calibrations (pageAnchors & missingBookPages) while protecting against older/unstamped bundles', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);

    // Recipient has an older calibration on pdf-1
    await db.pdfFiles.put(
      PdfFileSchema.parse({
        id: 'sha-same-scan',
        filename: 'realbk1.pdf',
        pageCount: 400,
        byteSize: 1000,
        kind: 'fakebook',
        pageAnchors: [{ bookPage: 1, pdfPage: 13 }],
        missingBookPages: [99],
        createdAt: 1000,
        updatedAt: 2000,
      }),
    );

    // 1. Newer upstream calibration (updatedAt: 5000) MUST propagate cleanly
    const newerCalibrationBundle = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 5000,
      scope: 'full',
      pdfFiles: [
        {
          id: 'sha-same-scan',
          filename: 'realbk1.pdf',
          pageCount: 400,
          byteSize: 1000,
          kind: 'fakebook',
          pageAnchors: [
            { bookPage: 1, pdfPage: 13 },
            { bookPage: 200, pdfPage: 215 },
          ],
          missingBookPages: [99, 198],
          createdAt: 1000,
          updatedAt: 5000,
        },
      ],
    });

    await importBundle(newerCalibrationBundle, { db, blobStore });
    const afterNewer = await db.pdfFiles.get('sha-same-scan');
    expect(afterNewer?.pageAnchors).toEqual([
      { bookPage: 1, pdfPage: 13 },
      { bookPage: 200, pdfPage: 215 },
    ]);
    expect(afterNewer?.missingBookPages).toEqual([99, 198]);
    expect(afterNewer?.updatedAt).toBe(5000);

    // 2. Older / unstamped bundle MUST NOT clobber the newer calibration
    const staleBundle = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 3000,
      scope: 'full',
      pdfFiles: [
        {
          id: 'sha-same-scan',
          filename: 'realbk1.pdf',
          pageCount: 400,
          byteSize: 1000,
          kind: 'fakebook',
          pageAnchors: [{ bookPage: 1, pdfPage: 10 }],
          createdAt: 1000,
          updatedAt: 3000,
        },
      ],
    });

    await importBundle(staleBundle, { db, blobStore });
    const afterStale = await db.pdfFiles.get('sha-same-scan');
    expect(afterStale?.pageAnchors).toEqual([
      { bookPage: 1, pdfPage: 13 },
      { bookPage: 200, pdfPage: 215 },
    ]);
    expect(afterStale?.missingBookPages).toEqual([99, 198]);
    expect(afterStale?.updatedAt).toBe(5000);
  });

  it('stamps explicit bundleKind metadata and inspects bundles without mutating storage', async () => {
    const db = makeDb();
    const blobStore = new IdbBlobStore(db);
    const recipientDb = makeDb();
    const recipientStore = new IdbBlobStore(recipientDb);

    const pdfBytes = new TextEncoder().encode('%PDF-1.4\n%fake-realbook\n');
    const pdfHash = await sha256Hex(pdfBytes);
    await blobStore.put(pdfHash, pdfBytes);

    await db.books.put(
      BookSchema.parse({
        id: 'book-rb1',
        title: 'Real Book Vol. 1',
        updatedAt: 1000,
      }),
    );
    await db.pdfFiles.put(
      PdfFileSchema.parse({
        id: pdfHash,
        bookId: 'book-rb1',
        filename: 'realbk1.pdf',
        pageCount: 10,
        byteSize: pdfBytes.byteLength,
        kind: 'fakebook',
        writtenFor: 'C',
        createdAt: 1000,
      }),
    );
    await db.songs.put(
      SongSchema.parse({
        id: 'song-attya',
        title: 'All The Things You Are',
        normalizedTitle: 'all the things you are',
        updatedAt: 1000,
      }),
    );
    await db.charts.put(
      ChartSchema.parse({
        id: 'chart-rb1-attya',
        songId: 'song-attya',
        bookId: 'book-rb1',
        bookPage: 2,
        pageCount: 1,
        writtenFor: 'C',
        updatedAt: 1000,
      }),
    );
    await db.setlists.put(
      SetlistSchema.parse({
        id: 'set-friday',
        name: 'Friday Quartet',
        items: [{ id: 'it-1', kind: 'chart', chartId: 'chart-rb1-attya' }],
        updatedAt: 1000,
      }),
    );

    // 1. Metadata-only Setlist Sync (.gigbundle ZIP)
    const syncBundle = await exportBundle({
      scope: 'setlist',
      targetId: 'set-friday',
      includeBlobs: false,
      asGigbundleZip: true,
      db,
      blobStore,
    });
    expect(syncBundle.filename).toBe('friday-quartet-sync.gigbundle');

    // Inspect on recipient WITHOUT the PDF -> reports missing local PDF + explicit setlist-sync kind
    const missingInspection = await inspectBundle(syncBundle.data, { blobStore: recipientStore });
    expect(missingInspection.bundleKind).toBe('setlist-sync');
    expect(missingInspection.isLegacyInferred).toBe(false);
    expect(missingInspection.bundleLabel).toBe('Friday Quartet');
    expect(missingInspection.includesPdfBlobs).toBe(false);
    expect(missingInspection.embeddedBlobCount).toBe(0);
    expect(missingInspection.matchedLocalPdfCount).toBe(0);
    expect(missingInspection.missingLocalPdfFilenames).toEqual(['realbk1.pdf']);
    expect(missingInspection.primarySetlistId).toBe('set-friday');

    // Inspect on recipient WITH the PDF already stored -> reports matchedLocalPdfCount === 1
    await recipientStore.put(pdfHash, pdfBytes);
    const matchedInspection = await inspectBundle(syncBundle.data, { blobStore: recipientStore });
    expect(matchedInspection.matchedLocalPdfCount).toBe(1);
    expect(matchedInspection.missingLocalPdfFilenames).toEqual([]);

    // 2. Full backup explicit classification
    const fullBackup = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db,
      blobStore,
    });
    const fullInspection = await inspectBundle(fullBackup.data, { blobStore: recipientStore });
    expect(fullInspection.bundleKind).toBe('full-backup');
    expect(fullInspection.isLegacyInferred).toBe(false);
    expect(fullInspection.embeddedBlobCount).toBe(1);
  });

  it('exports and round-trips a Compact Gig Packet (.gigbundle) with extracted gig pages + live chord charts', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const sourceDb = makeDb();
    const sourceStore = new IdbBlobStore(sourceDb);
    const targetDb = makeDb();
    const targetStore = new IdbBlobStore(targetDb);

    // Build a real 5-page Bb fakebook PDF (we will only include 2 pages in the setlist!)
    const bookPdf = await PDFDocument.create();
    for (let i = 0; i < 5; i++) {
      bookPdf.addPage([612, 792]);
    }
    const bookPdfBytes = await bookPdf.save();
    const bookPdfHash = await sha256Hex(bookPdfBytes);
    await sourceStore.put(bookPdfHash, bookPdfBytes);

    await sourceDb.books.put(
      BookSchema.parse({
        id: 'book-bb',
        title: 'Big Fakebook',
        updatedAt: 1000,
      }),
    );
    await sourceDb.pdfFiles.put(
      PdfFileSchema.parse({
        id: bookPdfHash,
        bookId: 'book-bb',
        filename: 'big-fakebook-bb.pdf',
        pageCount: 5,
        byteSize: bookPdfBytes.byteLength,
        kind: 'fakebook',
        writtenFor: 'Bb',
        pageOffset: 0,
        createdAt: 1000,
      }),
    );
    await sourceDb.songs.bulkPut([
      SongSchema.parse({
        id: 'song-pdf-1',
        title: 'Blue Bossa',
        normalizedTitle: 'blue bossa',
        updatedAt: 1000,
      }),
      SongSchema.parse({
        id: 'song-chord-1',
        title: 'Autumn Leaves',
        normalizedTitle: 'autumn leaves',
        updatedAt: 1000,
      }),
    ]);
    await sourceDb.charts.bulkPut([
      ChartSchema.parse({
        id: 'chart-pdf-1',
        songId: 'song-pdf-1',
        bookId: 'book-bb',
        bookPage: 3,
        pageCount: 2,
        writtenFor: 'Bb',
        updatedAt: 1000,
      }),
      ChartSchema.parse({
        id: 'chart-chord-1',
        songId: 'song-chord-1',
        pageCount: 1,
        writtenFor: 'C',
        chordChart: {
          sourceFormat: 'ireal',
          title: 'Autumn Leaves',
          composer: 'Joseph Kosma',
          style: 'Medium Swing',
          key: { pitchClass: 7, display: 'G-', quality: 'min' },
          rawProgression: '{Cm7|F7|Bb^7|Eb^7}',
        },
        updatedAt: 1000,
      }),
    ]);
    await sourceDb.setlists.put(
      SetlistSchema.parse({
        id: 'set-gig',
        name: 'Jazz Club Gig',
        items: [
          { id: 'sec-1', kind: 'section', title: 'Set 1' },
          { id: 'it-pdf', kind: 'chart', chartId: 'chart-pdf-1', note: 'Latin groove' },
          { id: 'it-chord', kind: 'chart', chartId: 'chart-chord-1' },
          { id: 'it-ph', kind: 'placeholder', title: 'Encore Blues' },
        ],
        updatedAt: 1000,
      }),
    );

    // Export Compact Gig Packet for Bb horn
    const packet = await exportCompactSetlistPacket({
      setlistId: 'set-gig',
      instrument: 'Bb',
      db: sourceDb,
      blobStore: sourceStore,
    });
    expect(packet.filename).toBe('jazz-club-gig-bb-packet.gigbundle');

    // Inspect before import
    const inspection = await inspectBundle(packet.data, { blobStore: targetStore });
    expect(inspection.bundleKind).toBe('setlist-packet');
    expect(inspection.isLegacyInferred).toBe(false);
    expect(inspection.bundleLabel).toBe('Jazz Club Gig');
    expect(inspection.instrument).toBe('Bb');
    expect(inspection.includesPdfBlobs).toBe(true);
    expect(inspection.embeddedBlobCount).toBe(1);
    expect(inspection.counts.chordCharts).toBe(1);
    expect(inspection.counts.books).toBe(0); // Full 5-page fakebook was NOT leaked!

    // Import onto fresh recipient device
    const importRes = await importBundle(packet.data, { db: targetDb, blobStore: targetStore });
    expect(importRes.bundleKind).toBe('setlist-packet');
    expect(importRes.primarySetlistId).toBe('set-gig');
    expect(importRes.importedBlobs).toBe(1);
    expect(importRes.missingPdfCount).toBe(0);

    // Verify extracted PDF is ONLY 2 pages (not 5!) and tagged as flattened-setlist owned by set-gig
    const importedPdfs = await targetDb.pdfFiles.toArray();
    expect(importedPdfs).toHaveLength(1);
    expect(importedPdfs[0].kind).toBe('flattened-setlist');
    expect(importedPdfs[0].ownerSetlistId).toBe('set-gig');
    expect(importedPdfs[0].writtenFor).toBe('Bb');
    expect(importedPdfs[0].pageCount).toBe(2);

    // Verify live chord chart survived intact alongside section + placeholder
    const importedCharts = await targetDb.charts.toArray();
    expect(importedCharts.some((c) => Boolean(c.chordChart))).toBe(true);
    const importedSetlist = await targetDb.setlists.get('set-gig');
    expect(importedSetlist?.items).toHaveLength(4);
    expect(importedSetlist?.items[0].kind).toBe('section');
    expect(importedSetlist?.items[3].kind).toBe('placeholder');
  });

  it('warns for Compact Gig Packets only when exported charts have annotations (including opaque) and emits no annotation payloads', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const sourceDb = makeDb();
    const sourceStore = new IdbBlobStore(sourceDb);

    const pdf = await PDFDocument.create();
    pdf.addPage([612, 792]);
    const pdfBytes = await pdf.save();
    const pdfHash = await sha256Hex(pdfBytes);
    await sourceStore.put(pdfHash, pdfBytes);

    await sourceDb.songs.put(
      SongSchema.parse({
        id: 'song-1',
        title: 'Annotated Tune',
        normalizedTitle: 'annotated tune',
        updatedAt: 1,
      }),
    );
    await sourceDb.pdfFiles.put(
      PdfFileSchema.parse({
        id: pdfHash,
        filename: 'annotated-tune.pdf',
        pageCount: 1,
        byteSize: pdfBytes.byteLength,
        kind: 'standalone',
        writtenFor: 'C',
        createdAt: 1,
      }),
    );
    await sourceDb.charts.bulkPut([
      ChartSchema.parse({
        id: 'chart-exported',
        songId: 'song-1',
        pdfId: pdfHash,
        pdfStartPage: 1,
        pageCount: 1,
        updatedAt: 1,
      }),
      ChartSchema.parse({
        id: 'chart-irrelevant',
        songId: 'song-1',
        pdfId: pdfHash,
        pdfStartPage: 1,
        pageCount: 1,
        updatedAt: 1,
      }),
    ]);
    await sourceDb.setlists.put(
      SetlistSchema.parse({
        id: 'set-annotations',
        name: 'Annotation Warnings',
        items: [{ id: 'it-1', kind: 'chart', chartId: 'chart-exported' }],
        updatedAt: 1,
      }),
    );

    const exportPacket = () =>
      exportCompactSetlistPacket({
        setlistId: 'set-annotations',
        instrument: 'C',
        db: sourceDb,
        blobStore: sourceStore,
      });
    const manifestOf = (bytes: Uint8Array) => {
      const unzipped = unzipSync(bytes);
      return JSON.parse(strFromU8(unzipped['manifest.json'])) as Record<string, unknown>;
    };

    const baseline = await exportPacket();
    expect(baseline.warnings).toEqual([]);
    expect(manifestOf(baseline.data as Uint8Array).annotations).toEqual([]);

    await sourceDb.annotations.put(
      PageAnnotationSchema.parse({
        id: 'ann-irrelevant',
        chartId: 'chart-irrelevant',
        pageIndex: 0,
        kind: 'legacy-ink',
        data: { secret: 'IRRELEVANT_ANNOTATION_PAYLOAD' },
        updatedAt: 1,
      }),
    );
    const irrelevantOnly = await exportPacket();
    expect(irrelevantOnly.warnings).toEqual([]);

    await sourceDb.annotations.put(
      PageAnnotationSchema.parse({
        id: 'ann-opaque',
        chartId: 'chart-exported',
        pageIndex: 0,
        kind: 'legacy-opaque',
        data: { points: [{ x: 0.2, y: 0.3 }], secret: 'SECRET_ANNOTATION_PAYLOAD' },
        updatedAt: 2,
      }),
    );
    const annotated = await exportPacket();
    expect(annotated.warnings).toEqual(['Annotations are not included in Compact Gig Packets.']);
    const manifest = manifestOf(annotated.data as Uint8Array);
    expect(manifest.annotations).toEqual([]);
    expect(JSON.stringify(manifest)).not.toContain('SECRET_ANNOTATION_PAYLOAD');
    expect(JSON.stringify(manifest)).not.toContain('IRRELEVANT_ANNOTATION_PAYLOAD');
  });

  it('infers legacy v1 bundle kinds deterministically and rejects non-HipFolio ZIP archives', async () => {
    const db = makeDb();
    const store = new IdbBlobStore(db);

    // 1. Legacy v1 bundles without explicit `bundleKind` -> isLegacyInferred === true
    const legacyScopes: Array<{
      scope: 'full' | 'books' | 'project' | 'setlist';
      expectedKind: 'full-backup' | 'books' | 'project' | 'setlist-sync';
    }> = [
      { scope: 'full', expectedKind: 'full-backup' },
      { scope: 'books', expectedKind: 'books' },
      { scope: 'project', expectedKind: 'project' },
      { scope: 'setlist', expectedKind: 'setlist-sync' },
    ];

    for (const { scope, expectedKind } of legacyScopes) {
      const legacyJson = JSON.stringify({
        schemaVersion: 1,
        exportedAt: 1700000000000,
        scope,
        books: [],
        pdfFiles: [],
        songs: [],
        charts: [],
        projects: [],
        setlists: [],
      });
      const res = await inspectBundle(legacyJson, { blobStore: store });
      expect(res.bundleKind).toBe(expectedKind);
      expect(res.isLegacyInferred).toBe(true);
    }

    // 2. Non-HipFolio ZIP archive (missing manifest.json) -> rejects with descriptive error
    const { zipSync, strToU8 } = await import('fflate');
    const badZip = zipSync({ 'random.txt': strToU8('not a gigbundle') });
    await expect(inspectBundle(badZip, { blobStore: store })).rejects.toThrow(
      /missing or invalid manifest\.json/i,
    );
  });
});
