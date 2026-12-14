import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppSettingsSchema } from '../model/schemas';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { resetLocalAppData } from './resetService';

describe('resetService', () => {
  let testDb: HipFolioDb;
  let blobStore: IdbBlobStore;

  beforeEach(async () => {
    testDb = createDb(`test-reset-db-${Math.random()}`);
    await testDb.open();
    blobStore = new IdbBlobStore(testDb);
  });

  afterEach(async () => {
    await testDb.delete();
    if (typeof localStorage !== 'undefined') {
      localStorage.clear();
    }
  });

  it('wipes all Dexie tables, clears blobs, and removes hipfolio.* localStorage keys while keeping unrelated keys', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array([10, 20, 30, 40]);
    const pdfHash = await sha256Hex(pdfBytes);

    await testDb.projects.put({
      id: 'proj-1',
      name: 'Big Band',
      color: '#3b82f6',
      updatedAt: now,
    });
    await testDb.books.put({
      id: 'book-1',
      title: 'Real Book Vol 1',
      projectIds: ['proj-1'],
      updatedAt: now,
    });
    await testDb.pdfFiles.put({
      id: pdfHash,
      filename: 'realbook.pdf',
      aliases: [],
      pageCount: 400,
      byteSize: pdfBytes.byteLength,
      kind: 'fakebook',
      bookId: 'book-1',
      writtenFor: 'C',
      projectIds: ['proj-1'],
      pageAnchors: [],
      createdAt: now,
    });
    await testDb.songs.put({
      id: 'song-1',
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      aliases: [],
      tags: ['jazz'],
      updatedAt: now,
    });
    await testDb.charts.put({
      id: 'chart-1',
      songId: 'song-1',
      bookId: 'book-1',
      bookPage: 12,
      pageCount: 1,
      projectIds: ['proj-1'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: now,
    });
    await testDb.setlists.put({
      id: 'set-1',
      name: 'Friday Gig',
      projectId: 'proj-1',
      items: [{ id: 'item-1', kind: 'chart', chartId: 'chart-1' }],
      updatedAt: now,
    });
    await testDb.audioTracks.put({
      id: 'audio-1',
      songId: 'song-1',
      chartId: 'chart-1',
      projectIds: ['proj-1'],
      filename: 'ref.mp3',
      title: 'Reference Recording',
      mimeType: 'audio/mpeg',
      createdAt: now,
    });
    await testDb.annotations.put({
      id: 'ann-1',
      chartId: 'chart-1',
      pageIndex: 0,
      kind: 'text',
      data: { text: 'DC al Coda' },
      updatedAt: now,
    });
    await testDb.settings.put(AppSettingsSchema.parse({ id: 'app', theme: 'light' }));

    await blobStore.put(pdfHash, pdfBytes);

    localStorage.setItem('hipfolio.lastView', 'library');
    localStorage.setItem('hipfolio.stagePrefs', '{"zoom":1.2}');
    localStorage.setItem('unrelated.app.setting', 'keep-me');

    // Sanity check before reset
    expect(await testDb.projects.count()).toBe(1);
    expect(await testDb.books.count()).toBe(1);
    expect(await testDb.pdfFiles.count()).toBe(1);
    expect(await testDb.songs.count()).toBe(1);
    expect(await testDb.charts.count()).toBe(1);
    expect(await testDb.setlists.count()).toBe(1);
    expect(await testDb.audioTracks.count()).toBe(1);
    expect(await testDb.annotations.count()).toBe(1);
    expect(await testDb.settings.count()).toBe(1);
    expect(await blobStore.has(pdfHash)).toBe(true);

    await resetLocalAppData({ db: testDb, blobStore });

    expect(await testDb.projects.count()).toBe(0);
    expect(await testDb.books.count()).toBe(0);
    expect(await testDb.pdfFiles.count()).toBe(0);
    expect(await testDb.songs.count()).toBe(0);
    expect(await testDb.charts.count()).toBe(0);
    expect(await testDb.setlists.count()).toBe(0);
    expect(await testDb.audioTracks.count()).toBe(0);
    expect(await testDb.annotations.count()).toBe(0);
    expect(await testDb.settings.count()).toBe(0);
    expect(await blobStore.has(pdfHash)).toBe(false);
    expect(await blobStore.listHashes()).toEqual([]);

    expect(localStorage.getItem('hipfolio.lastView')).toBeNull();
    expect(localStorage.getItem('hipfolio.stagePrefs')).toBeNull();
    expect(localStorage.getItem('unrelated.app.setting')).toBe('keep-me');
  });
});
