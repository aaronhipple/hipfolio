import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { withBlobMutationLock } from '../storage/restoreObjectCatalog';
import { deleteChordBook } from './importService';
import {
  deleteChartsAtomically,
  deleteFlattenedPacketAtomically,
  deleteSetlistAtomically,
  repairDatabaseIntegrity,
} from './integrityService';

describe('integrityService', () => {
  let testDb: HipFolioDb;
  let blobStore: IdbBlobStore;

  beforeEach(async () => {
    testDb = createDb(`test-integrity-db-${Math.random()}`);
    await testDb.open();
    blobStore = new IdbBlobStore(testDb);
  });

  it.each(['chart', 'setlist'] as const)(
    'preserves a PDF republished under the lock after %s metadata deletion',
    async (kind) => {
      const bytes = new Uint8Array([21, 22]);
      const hash = await sha256Hex(bytes);
      const pdf = {
        id: hash,
        filename: 'packet.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: bytes.byteLength,
        kind: 'flattened-setlist' as const,
        writtenFor: 'C' as const,
        ownerSetlistId: 'set',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      };
      await blobStore.put(hash, bytes);
      await testDb.pdfFiles.put(pdf);
      await testDb.charts.put({
        id: 'chart',
        songId: 'song',
        pdfId: hash,
        pageCount: 1,
        projectIds: [],
        supersededPdfHashes: [],
        tags: [],
        updatedAt: 1,
      });
      await testDb.setlists.put({
        id: 'set',
        name: 'Set',
        items: [{ kind: 'chart', id: 'item', chartId: 'chart' }],
        updatedAt: 1,
      });

      const lockHeld = Promise.withResolvers<void>();
      const pdfDeleting = Promise.withResolvers<void>();
      testDb.pdfFiles.hook('deleting', () => pdfDeleting.resolve());
      const publisher = withBlobMutationLock(async () => {
        lockHeld.resolve();
        await pdfDeleting.promise;
        // This write waits for the deleting transaction to commit.
        await testDb.pdfFiles.put(pdf);
      });
      await lockHeld.promise;
      const cleanup =
        kind === 'chart'
          ? deleteChartsAtomically(['chart'], testDb, blobStore)
          : deleteSetlistAtomically(
              'set',
              { deleteExclusiveFlattenedPdfs: true },
              testDb,
              blobStore,
            );

      const [, result] = await Promise.all([publisher, cleanup]);
      expect(result.deletedCharts).toBe(1);
      expect(result.deletedBlobs).toBe(0);
      expect(await testDb.pdfFiles.get(hash)).toEqual(pdf);
      expect(await blobStore.get(hash)).toEqual(bytes);
    },
  );

  describe('deleteChartsAtomically', () => {
    it('converts setlist chart items to placeholders, deletes annotations & orphan songs/PDFs/blobs, and preserves surviving songs', async () => {
      const now = Date.now();
      const standaloneBytes = new Uint8Array([10, 20, 30]);
      const standalonePdfId = await sha256Hex(standaloneBytes);
      const fakebookBytes = new Uint8Array([40, 50, 60]);
      const fakebookPdfId = await sha256Hex(fakebookBytes);

      await blobStore.put(standalonePdfId, standaloneBytes);
      await blobStore.put(fakebookPdfId, fakebookBytes);

      await testDb.books.put({
        id: 'book-rb1',
        title: 'Real Book 1',
        projectIds: [],
        updatedAt: now,
      });
      await testDb.pdfFiles.bulkPut([
        {
          id: standalonePdfId,
          filename: 'autumn-leaves.pdf',
          aliases: [],
          pageCount: 2,
          byteSize: standaloneBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: now,
        },
        {
          id: fakebookPdfId,
          filename: 'realbook1.pdf',
          aliases: [],
          pageCount: 400,
          byteSize: fakebookBytes.byteLength,
          bookId: 'book-rb1',
          kind: 'fakebook',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: now,
        },
      ]);

      // song-orphan has only 1 chart (standalone) -> song & PDF & blob should be deleted
      // song-shared has 2 charts (one deleted, one surviving) -> song survives
      await testDb.songs.bulkPut([
        {
          id: 'song-orphan',
          title: 'Autumn Leaves',
          normalizedTitle: 'autumn leaves',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'song-shared',
          title: 'All The Things You Are',
          normalizedTitle: 'all the things you are',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
      ]);

      await testDb.charts.bulkPut([
        {
          id: 'chart-standalone',
          songId: 'song-orphan',
          pdfId: standalonePdfId,
          key: { pitchClass: 7, display: 'Gm', quality: 'min' },
          pageCount: 2,
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'chart-shared-del',
          songId: 'song-shared',
          bookId: 'book-rb1',
          bookPage: 22,
          pageCount: 1,
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'chart-shared-keep',
          songId: 'song-shared',
          bookId: 'book-rb1',
          bookPage: 23,
          pageCount: 1,
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
      ]);

      await testDb.setlists.put({
        id: 'sl-1',
        name: 'Friday Gig',
        items: [
          {
            id: 'item-1',
            kind: 'chart',
            chartId: 'chart-standalone',
            tempo: '140',
            note: 'Swing feel',
          },
          {
            id: 'item-2',
            kind: 'chart',
            chartId: 'chart-shared-del',
            targetKey: { pitchClass: 8, display: 'Ab', quality: 'maj' },
            note: 'Vocal key',
          },
        ],
        updatedAt: now,
      });

      await testDb.annotations.bulkPut([
        {
          id: 'ann-1',
          chartId: 'chart-standalone',
          pageIndex: 0,
          kind: 'text',
          data: { text: 'Watch bridge' },
          updatedAt: now,
        },
        {
          id: 'ann-keep',
          chartId: 'chart-shared-keep',
          pageIndex: 0,
          kind: 'text',
          data: { text: 'Keep me' },
          updatedAt: now,
        },
      ]);

      await testDb.audioTracks.bulkPut([
        {
          id: 'track-orphan',
          songId: 'song-orphan',
          chartId: 'chart-standalone',
          projectIds: [],
          filename: 'al.mp3',
          title: 'AL Backing',
          mimeType: 'audio/mpeg',
          createdAt: now,
        },
        {
          id: 'track-shared',
          songId: 'song-shared',
          chartId: 'chart-shared-del',
          projectIds: [],
          filename: 'attya.mp3',
          title: 'ATTYA Backing',
          mimeType: 'audio/mpeg',
          createdAt: now,
        },
      ]);

      const result = await deleteChartsAtomically(
        ['chart-standalone', 'chart-shared-del'],
        testDb,
        blobStore,
      );

      expect(result).toEqual({
        deletedCharts: 2,
        convertedSetlistItems: 2,
        deletedSongs: 1,
        deletedAnnotations: 1,
        deletedBlobs: 1,
      });

      // Verify charts
      expect(await testDb.charts.get('chart-standalone')).toBeUndefined();
      expect(await testDb.charts.get('chart-shared-del')).toBeUndefined();
      expect(await testDb.charts.get('chart-shared-keep')).toBeDefined();

      // Verify songs
      expect(await testDb.songs.get('song-orphan')).toBeUndefined();
      expect(await testDb.songs.get('song-shared')).toBeDefined();

      // Verify setlist conversion
      const updatedSetlist = await testDb.setlists.get('sl-1');
      expect(updatedSetlist?.items).toHaveLength(2);
      expect(updatedSetlist?.items[0]).toEqual({
        id: 'item-1',
        kind: 'placeholder',
        title: 'Autumn Leaves',
        key: { pitchClass: 7, display: 'Gm', quality: 'min' },
        tempo: '140',
        note: 'Swing feel',
      });
      expect(updatedSetlist?.items[1]).toEqual({
        id: 'item-2',
        kind: 'placeholder',
        title: 'All The Things You Are',
        songId: 'song-shared',
        key: { pitchClass: 8, display: 'Ab', quality: 'maj' },
        note: 'Vocal key',
      });

      // Verify annotations
      expect(await testDb.annotations.get('ann-1')).toBeUndefined();
      expect(await testDb.annotations.get('ann-keep')).toBeDefined();

      // Verify audioTracks: orphan track deleted, shared track cleared chartId
      expect(await testDb.audioTracks.get('track-orphan')).toBeUndefined();
      const keptTrack = await testDb.audioTracks.get('track-shared');
      expect(keptTrack).toBeDefined();
      expect(keptTrack?.songId).toBe('song-shared');
      expect(keptTrack?.chartId).toBeUndefined();

      // Verify standalone PDF + blob deleted, fakebook PDF + blob preserved
      expect(await testDb.pdfFiles.get(standalonePdfId)).toBeUndefined();
      expect(await blobStore.has(standalonePdfId)).toBe(false);
      expect(await testDb.pdfFiles.get(fakebookPdfId)).toBeDefined();
      expect(await blobStore.has(fakebookPdfId)).toBe(true);
    });
  });

  describe('deleteSetlistAtomically', () => {
    it('deletes exclusive flattened-setlist PDFs while protecting project-owned standalone PDFs and shared PDFs', async () => {
      const now = Date.now();
      const flatBytes = new Uint8Array([1, 2, 3]);
      const flatPdfId = await sha256Hex(flatBytes);
      const projBytes = new Uint8Array([4, 5, 6]);
      const projPdfId = await sha256Hex(projBytes);
      const sharedBytes = new Uint8Array([7, 8, 9]);
      const sharedPdfId = await sha256Hex(sharedBytes);

      await blobStore.put(flatPdfId, flatBytes);
      await blobStore.put(projPdfId, projBytes);
      await blobStore.put(sharedPdfId, sharedBytes);

      await testDb.pdfFiles.bulkPut([
        {
          id: flatPdfId,
          filename: 'gig-flat.pdf',
          aliases: [],
          pageCount: 10,
          byteSize: flatBytes.byteLength,
          kind: 'flattened-setlist',
          writtenFor: 'C',
          projectIds: ['proj-1'],
          pageAnchors: [],
          createdAt: now,
        },
        {
          id: projPdfId,
          filename: 'band-arrangement.pdf',
          aliases: [],
          pageCount: 3,
          byteSize: projBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          projectIds: ['proj-1'],
          pageAnchors: [],
          createdAt: now,
        },
        {
          id: sharedPdfId,
          filename: 'shared-flat.pdf',
          aliases: [],
          pageCount: 5,
          byteSize: sharedBytes.byteLength,
          kind: 'flattened-setlist',
          writtenFor: 'C',
          projectIds: [],
          pageAnchors: [],
          createdAt: now,
        },
      ]);

      await testDb.songs.bulkPut([
        {
          id: 's-flat',
          title: 'Flat Tune',
          normalizedTitle: 'flat tune',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 's-proj',
          title: 'Proj Tune',
          normalizedTitle: 'proj tune',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 's-shared',
          title: 'Shared Tune',
          normalizedTitle: 'shared tune',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
      ]);

      await testDb.charts.bulkPut([
        {
          id: 'c-flat',
          songId: 's-flat',
          pdfId: flatPdfId,
          pageCount: 2,
          supersededPdfHashes: [],
          projectIds: ['proj-1'],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'c-proj',
          songId: 's-proj',
          pdfId: projPdfId,
          pageCount: 3,
          supersededPdfHashes: [],
          projectIds: ['proj-1'],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'c-shared',
          songId: 's-shared',
          pdfId: sharedPdfId,
          pageCount: 2,
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
      ]);

      await testDb.annotations.put({
        id: 'ann-flat',
        chartId: 'c-flat',
        pageIndex: 0,
        kind: 'stamp',
        data: { label: 'DC' },
        updatedAt: now,
      });

      await testDb.setlists.bulkPut([
        {
          id: 'sl-target',
          name: 'Target Setlist',
          items: [
            { id: 'i1', kind: 'chart', chartId: 'c-flat' },
            { id: 'i2', kind: 'chart', chartId: 'c-proj' },
            { id: 'i3', kind: 'chart', chartId: 'c-shared' },
          ],
          updatedAt: now,
        },
        {
          id: 'sl-other',
          name: 'Other Setlist',
          items: [{ id: 'i4', kind: 'chart', chartId: 'c-shared' }],
          updatedAt: now,
        },
      ]);

      const res = await deleteSetlistAtomically(
        'sl-target',
        { deleteExclusiveFlattenedPdfs: true },
        testDb,
        blobStore,
      );

      expect(res).toEqual({
        deletedSetlist: true,
        deletedPdfs: 1,
        deletedCharts: 1,
        deletedSongs: 1,
        deletedAnnotations: 1,
        deletedBlobs: 1,
      });

      // Exclusive flattened PDF deleted
      expect(await testDb.pdfFiles.get(flatPdfId)).toBeUndefined();
      expect(await blobStore.has(flatPdfId)).toBe(false);
      expect(await testDb.charts.get('c-flat')).toBeUndefined();
      expect(await testDb.songs.get('s-flat')).toBeUndefined();
      expect(await testDb.annotations.get('ann-flat')).toBeUndefined();

      // Project-owned standalone PDF preserved!
      expect(await testDb.pdfFiles.get(projPdfId)).toBeDefined();
      expect(await blobStore.has(projPdfId)).toBe(true);
      expect(await testDb.charts.get('c-proj')).toBeDefined();
      expect(await testDb.songs.get('s-proj')).toBeDefined();

      // Shared flattened PDF preserved!
      expect(await testDb.pdfFiles.get(sharedPdfId)).toBeDefined();
      expect(await blobStore.has(sharedPdfId)).toBe(true);
      expect(await testDb.charts.get('c-shared')).toBeDefined();
    });
  });

  describe('deleteChordBook', () => {
    it('converts setlist chart slots to placeholders, prunes preferredBookIds, and keeps songs referenced by placeholders or other charts', async () => {
      const now = Date.now();
      const bookId = 'book:ireal-jazz-1350';

      await testDb.books.put({
        id: bookId,
        title: 'Jazz 1350 (iReal)',
        projectIds: [],
        updatedAt: now,
      });

      await testDb.settings.put({
        ...DEFAULT_APP_SETTINGS,
        id: 'app',
        preferredBookIds: [bookId, 'book-other'],
      });

      await testDb.songs.bulkPut([
        {
          id: 's-orphan',
          title: 'Blue Bossa',
          normalizedTitle: 'blue bossa',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 's-placeholder',
          title: 'Solar',
          normalizedTitle: 'solar',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
      ]);

      await testDb.charts.bulkPut([
        {
          id: 'c-ireal-1',
          songId: 's-orphan',
          bookId,
          pageCount: 1,
          chordChart: { sourceFormat: 'ireal', rawProgression: '[Cm7]' },
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'c-ireal-2',
          songId: 's-placeholder',
          bookId,
          pageCount: 1,
          chordChart: { sourceFormat: 'ireal', rawProgression: '[Cm6]' },
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
      ]);

      await testDb.annotations.put({
        id: 'ann-ireal',
        chartId: 'c-ireal-1',
        pageIndex: 0,
        kind: 'text',
        data: { text: 'Latin' },
        updatedAt: now,
      });

      await testDb.setlists.put({
        id: 'sl-ireal',
        name: 'Jazz Night',
        items: [
          {
            id: 'slot-1',
            kind: 'chart',
            chartId: 'c-ireal-1',
            targetKey: { pitchClass: 0, display: 'Cm', quality: 'min' },
            note: 'Bossa',
          },
          {
            id: 'slot-2',
            kind: 'placeholder',
            title: 'Solar',
            songId: 's-placeholder',
          },
        ],
        updatedAt: now,
      });

      const res = await deleteChordBook(bookId, testDb);
      expect(res).toEqual({
        deletedCharts: 2,
        deletedOrphanSongs: 1,
      });

      expect(await testDb.books.get(bookId)).toBeUndefined();
      expect(await testDb.annotations.get('ann-ireal')).toBeUndefined();
      expect(await testDb.songs.get('s-orphan')).toBeUndefined();
      // s-placeholder is kept because an existing setlist placeholder references it
      expect(await testDb.songs.get('s-placeholder')).toBeDefined();

      const updatedSetlist = await testDb.setlists.get('sl-ireal');
      expect(updatedSetlist?.items[0]).toEqual({
        id: 'slot-1',
        kind: 'placeholder',
        title: 'Blue Bossa',
        key: { pitchClass: 0, display: 'Cm', quality: 'min' },
        note: 'Bossa',
      });

      const updatedSettings = await testDb.settings.get('app');
      expect(updatedSettings?.preferredBookIds).toEqual(['book-other']);
    });
  });

  describe('repairDatabaseIntegrity', () => {
    it('repairs stale preferredBookIds, stale projectIds, missing chart slots, dangling refs, orphan annotations, and orphan songs', async () => {
      const now = Date.now();

      await testDb.projects.put({
        id: 'proj-valid',
        name: 'Valid Band',
        color: '#111',
        updatedAt: now,
      });
      await testDb.books.put({
        id: 'book-valid',
        title: 'Valid Book',
        projectIds: ['proj-valid', 'proj-deleted'],
        updatedAt: now,
      });
      await testDb.settings.put({
        ...DEFAULT_APP_SETTINGS,
        id: 'app',
        preferredBookIds: ['book-valid', 'book-deleted'],
      });
      await testDb.pdfFiles.put({
        id: 'pdf-1',
        filename: 'orphan-book-ref.pdf',
        aliases: [],
        pageCount: 1,
        byteSize: 100,
        bookId: 'book-deleted',
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: ['proj-deleted'],
        pageAnchors: [],
        createdAt: now,
      });
      await testDb.songs.bulkPut([
        {
          id: 'song-live',
          title: 'Live Song',
          normalizedTitle: 'live song',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'song-orphan',
          title: 'Orphan Song',
          normalizedTitle: 'orphan song',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
      ]);
      await testDb.charts.put({
        id: 'chart-live',
        songId: 'song-live',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['proj-valid', 'proj-deleted'],
        tags: [],
        updatedAt: now,
      });
      await testDb.setlists.put({
        id: 'sl-broken',
        name: 'Broken Setlist',
        projectId: 'proj-deleted',
        items: [
          { id: 'i-missing', kind: 'chart', chartId: 'chart-nonexistent', note: 'Was here' },
          {
            id: 'i-dangling-song',
            kind: 'placeholder',
            title: 'Ghost',
            songId: 'song-nonexistent',
          },
        ],
        updatedAt: now,
      });
      await testDb.annotations.bulkPut([
        {
          id: 'ann-valid',
          chartId: 'chart-live',
          pageIndex: 0,
          kind: 'text',
          data: {},
          updatedAt: now,
        },
        {
          id: 'ann-orphan',
          chartId: 'chart-nonexistent',
          pageIndex: 0,
          kind: 'text',
          data: {},
          updatedAt: now,
        },
      ]);

      const report = await repairDatabaseIntegrity(testDb);
      expect(report).toEqual({
        prunedPreferredBooks: 1,
        prunedProjectRefs: 4,
        repairedSetlistItems: 1,
        clearedDanglingRefs: 2,
        deletedOrphanAnnotations: 1,
        deletedOrphanSongs: 1,
      });

      // Second run should be a clean no-op
      const secondReport = await repairDatabaseIntegrity(testDb);
      expect(secondReport).toEqual({
        prunedPreferredBooks: 0,
        prunedProjectRefs: 0,
        repairedSetlistItems: 0,
        clearedDanglingRefs: 0,
        deletedOrphanAnnotations: 0,
        deletedOrphanSongs: 0,
      });

      const repairedSetlist = await testDb.setlists.get('sl-broken');
      expect(repairedSetlist?.projectId).toBeUndefined();
      expect(repairedSetlist?.items[0]).toEqual({
        id: 'i-missing',
        kind: 'placeholder',
        title: '(Missing Chart)',
        note: 'Was here',
      });
      expect(repairedSetlist?.items[1]).toEqual({
        id: 'i-dangling-song',
        kind: 'placeholder',
        title: 'Ghost',
      });

      const repairedPdf = await testDb.pdfFiles.get('pdf-1');
      expect(repairedPdf?.bookId).toBeUndefined();
      expect(repairedPdf?.projectIds).toEqual([]);
    });
  });

  describe('ownerSetlistId & deleteFlattenedPacketAtomically', () => {
    it('cleans up an owned flattened-setlist PDF even if the setlist was later emptied', async () => {
      const now = Date.now();
      const ownedPdfId = 'e'.repeat(64);
      await blobStore.put(ownedPdfId, new Uint8Array([1, 2, 3]));

      await testDb.pdfFiles.put({
        id: ownedPdfId,
        filename: 'emptied-gig.pdf',
        aliases: [],
        pageCount: 10,
        byteSize: 3,
        kind: 'flattened-setlist',
        ownerSetlistId: 'sl-emptied',
        writtenFor: 'C',
        pageAnchors: [],
        missingBookPages: [],
        projectIds: [],
        createdAt: now,
      });
      await testDb.songs.put({
        id: 'song-orphan',
        title: 'Only In Packet',
        normalizedTitle: 'only in packet',
        aliases: [],
        tags: [],
        updatedAt: now,
      });
      await testDb.charts.put({
        id: 'chart-orphan',
        songId: 'song-orphan',
        pdfId: ownedPdfId,
        pdfStartPage: 1,
        pageCount: 1,
        writtenFor: 'C',
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: now,
      });
      await testDb.setlists.put({
        id: 'sl-emptied',
        name: 'Emptied Setlist',
        items: [], // User removed all items before deleting the setlist
        updatedAt: now,
      });

      const res = await deleteSetlistAtomically(
        'sl-emptied',
        { deleteExclusiveFlattenedPdfs: true },
        testDb,
        blobStore,
      );
      expect(res.deletedSetlist).toBe(true);
      expect(res.deletedPdfs).toBe(1);
      expect(res.deletedCharts).toBe(1);
      expect(res.deletedSongs).toBe(1);
      expect(await testDb.pdfFiles.get(ownedPdfId)).toBeUndefined();
      expect(await blobStore.has(ownedPdfId)).toBe(false);
    });

    it('deleteFlattenedPacketAtomically removes packet PDF, exclusive charts & orphan songs while preserving shared songs', async () => {
      const now = Date.now();
      const packetPdfId = 'f'.repeat(64);
      await blobStore.put(packetPdfId, new Uint8Array([9, 8, 7]));

      await testDb.pdfFiles.put({
        id: packetPdfId,
        filename: 'old-packet.pdf',
        aliases: [],
        pageCount: 4,
        byteSize: 3,
        kind: 'flattened-setlist',
        writtenFor: 'C',
        pageAnchors: [],
        missingBookPages: [],
        projectIds: [],
        createdAt: now,
      });
      await testDb.songs.bulkPut([
        {
          id: 'song-only-packet',
          title: 'Packet Tune',
          normalizedTitle: 'packet tune',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'song-shared-book',
          title: 'Shared Tune',
          normalizedTitle: 'shared tune',
          aliases: [],
          tags: [],
          updatedAt: now,
        },
      ]);
      await testDb.charts.bulkPut([
        {
          id: 'c-packet-1',
          songId: 'song-only-packet',
          pdfId: packetPdfId,
          pdfStartPage: 1,
          pageCount: 2,
          writtenFor: 'C',
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'c-packet-2',
          songId: 'song-shared-book',
          pdfId: packetPdfId,
          pdfStartPage: 3,
          pageCount: 2,
          writtenFor: 'C',
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
        {
          id: 'c-book-permanent',
          songId: 'song-shared-book',
          bookId: 'book-rb1',
          bookPage: 42,
          pageCount: 1,
          writtenFor: 'C',
          supersededPdfHashes: [],
          projectIds: [],
          tags: [],
          updatedAt: now,
        },
      ]);

      const res = await deleteFlattenedPacketAtomically(packetPdfId, testDb, blobStore);
      expect(res.deletedPdf).toBe(true);
      expect(res.deletedCharts).toBe(2);
      expect(res.deletedSongs).toBe(1);
      expect(await testDb.pdfFiles.get(packetPdfId)).toBeUndefined();
      expect(await blobStore.has(packetPdfId)).toBe(false);
      expect(await testDb.songs.get('song-only-packet')).toBeUndefined();
      expect(await testDb.songs.get('song-shared-book')).toBeDefined();
      expect(await testDb.charts.get('c-book-permanent')).toBeDefined();
    });
  });
});
