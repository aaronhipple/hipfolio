import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppSettingsSchema } from '../model/schemas';
import { AutoBlobStore, IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb } from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { resetLocalAppData } from './resetService';

const originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');

interface FakeOpfsOptions {
  failRemove?: (name: string) => Error | null;
  failEnumerate?: Error | null;
  failEnumerateAfterFirst?: Error | null;
  failOpen?: Error | null;
  noopRemove?: boolean;
}

function installMockOpfs(files: Map<string, string>, options: FakeOpfsOptions = {}) {
  const removedEntries: string[] = [];
  let enumerateCalls = 0;
  const blobsDir = {
    kind: 'directory' as const,
    name: 'blobs',
    async removeEntry(name: string) {
      const failure = options.failRemove?.(name);
      if (failure) throw failure;
      if (options.noopRemove) return;
      removedEntries.push(name);
      files.delete(name);
    },
    async *entries() {
      enumerateCalls += 1;
      if (options.failEnumerate) throw options.failEnumerate;
      if (enumerateCalls > 1 && options.failEnumerateAfterFirst) {
        throw options.failEnumerateAfterFirst;
      }
      for (const [name, size] of files) {
        yield [name, { kind: 'file', name, size }] as unknown as [string, FileSystemHandle];
      }
    },
  };
  const root = {
    kind: 'directory' as const,
    name: '',
    async getDirectoryHandle(name: string) {
      if (options.failOpen) throw options.failOpen;
      if (name === 'blobs') return blobsDir as unknown as FileSystemDirectoryHandle;
      const notFound = new Error('NotFoundError');
      notFound.name = 'NotFoundError';
      throw notFound;
    },
  };
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: vi.fn(async () => root) },
  });
  return { removedEntries, root };
}

function restoreNavigatorStorage(): void {
  if (originalStorageDescriptor) {
    Object.defineProperty(navigator, 'storage', originalStorageDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'storage');
  }
}

describe('resetService', () => {
  let testDb: HipFolioDb;
  let blobStore: IdbBlobStore;

  beforeEach(async () => {
    restoreNavigatorStorage();
    testDb = createDb(`test-reset-db-${Math.random()}`);
    await testDb.open();
    blobStore = new IdbBlobStore(testDb);
  });

  afterEach(async () => {
    restoreNavigatorStorage();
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

  it('clears and verifies both OPFS and IndexedDB blobs through AutoBlobStore even when OPFS probe would select IDB', async () => {
    const files = new Map<string, string>([
      ['opfs-hash-a', '10'],
      ['opfs-empty-hash', '0'],
    ]);
    installMockOpfs(files);
    await testDb.blobs.put({ hash: 'idb-hash', bytes: new Uint8Array([1, 2, 3]) });
    const autoStore = new AutoBlobStore(testDb);

    await resetLocalAppData({ db: testDb, blobStore: autoStore });

    expect(Array.from(files.keys())).toEqual([]);
    expect(await testDb.blobs.count()).toBe(0);
    expect(await testDb.blobs.toCollection().primaryKeys()).toEqual([]);
  });

  it('also clears OPFS when the injected blob store uses only IndexedDB', async () => {
    const files = new Map<string, string>([['stale-opfs-hash', '20']]);
    const opfs = installMockOpfs(files);
    await blobStore.put('idb-hash', new Uint8Array([1, 2, 3]));

    await resetLocalAppData({ db: testDb, blobStore });

    expect(opfs.removedEntries).toEqual(['stale-opfs-hash']);
    expect(files.size).toBe(0);
    expect(await testDb.blobs.count()).toBe(0);
  });

  it('treats a genuinely unavailable OPFS API as empty and still clears IndexedDB', async () => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: undefined,
    });
    await blobStore.put('idb-hash', new Uint8Array([1, 2, 3]));

    await expect(resetLocalAppData({ db: testDb, blobStore })).resolves.toEqual({
      diagnosticsCleared: true,
    });
    expect(await testDb.blobs.count()).toBe(0);
  });

  it('surfaces a generic OPFS access error instead of treating OPFS as unsupported, while still clearing IDB', async () => {
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => ({
          async getDirectoryHandle() {
            const error = new Error('permission denied');
            error.name = 'SecurityError';
            throw error;
          },
        }),
      },
    });
    await blobStore.put('idb-hash', new Uint8Array([1, 2, 3]));

    await expect(resetLocalAppData({ db: testDb, blobStore })).rejects.toThrow(
      /OPFS|permission denied/,
    );
    expect(await testDb.blobs.count()).toBe(0);
  });

  it('surfaces OPFS enumeration failures', async () => {
    installMockOpfs(new Map([['opfs-hash', '5']]), {
      failEnumerate: new Error('entries exploded'),
    });

    await expect(resetLocalAppData({ db: testDb, blobStore })).rejects.toThrow(/entries exploded/);
  });

  it('surfaces per-entry OPFS removal failures and reports remaining entries', async () => {
    const files = new Map<string, string>([
      ['opfs-ok', '5'],
      ['opfs-stuck', '7'],
    ]);
    installMockOpfs(files, {
      failRemove: (name) => (name === 'opfs-stuck' ? new Error('remove denied') : null),
    });

    await expect(resetLocalAppData({ db: testDb, blobStore })).rejects.toThrow(
      /opfs-stuck|remove denied|still present/,
    );
    expect(files.has('opfs-ok')).toBe(false);
    expect(files.has('opfs-stuck')).toBe(true);
  });

  it('aggregates OPFS removal failures with verification enumeration failure and still clears IndexedDB', async () => {
    const files = new Map<string, string>([['opfs-stuck', '7']]);
    installMockOpfs(files, {
      failRemove: (name) => (name === 'opfs-stuck' ? new Error('remove denied') : null),
      failEnumerateAfterFirst: new Error('verification entries exploded'),
    });
    await blobStore.put('idb-hash', new Uint8Array([1, 2, 3]));

    let caught: unknown;
    try {
      await resetLocalAppData({ db: testDb, blobStore });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('remove denied');
    expect(message).toContain('verification entries exploded');
    expect(files.has('opfs-stuck')).toBe(true);
    expect(await testDb.blobs.count()).toBe(0);
    expect(await testDb.blobs.toCollection().primaryKeys()).toEqual([]);
  });

  it('surfaces a failed OPFS reset verification when removals leave entries behind', async () => {
    const files = new Map<string, string>([['opfs-ghost', '5']]);
    installMockOpfs(files, { noopRemove: true });

    await expect(resetLocalAppData({ db: testDb, blobStore })).rejects.toThrow(
      /verification failed|still present/,
    );
    expect(files.has('opfs-ghost')).toBe(true);
  });

  it('surfaces IndexedDB blob clear backend failures', async () => {
    await blobStore.put('idb-hash', new Uint8Array([1, 2, 3]));
    const clear = vi.fn(async () => {
      throw new Error('idb clear exploded');
    });
    testDb.blobs.clear = clear as unknown as typeof testDb.blobs.clear;

    await expect(resetLocalAppData({ db: testDb, blobStore })).rejects.toThrow(
      /idb clear exploded/,
    );
    expect(clear).toHaveBeenCalled();
  });

  it('verifies actual IndexedDB blob entries are empty after clear resolves', async () => {
    await blobStore.put('idb-ghost', new Uint8Array([1, 2, 3]));
    testDb.blobs.clear = vi.fn(async () => {}) as unknown as typeof testDb.blobs.clear;

    await expect(resetLocalAppData({ db: testDb, blobStore })).rejects.toThrow(
      /verification failed|still present/,
    );
    expect(await testDb.blobs.count()).toBe(1);
  });
});
