import Dexie, { liveQuery } from 'dexie';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  libraryBank,
  migrateInstrumentTranspositionsToSiblingCharts,
  putChart,
  putSong,
  readLibraryControl,
} from './db';
import { withLibrary } from './libraryRepository';

let db: ReturnType<typeof createDb>;
beforeEach(() => {
  db = createDb('library-repository-test');
});
const song = (id: string) => ({
  id,
  title: id,
  normalizedTitle: id,
  aliases: [],
  tags: [],
  updatedAt: 1,
});

const readSongs = () =>
  withLibrary(db, 'r', ['songs'], ({ songs }, { bank, revision }) =>
    songs.toArray().then((rows) => ({ ids: rows.map(({ id }) => id), bank, revision })),
  );

afterEach(async () => {
  await db.delete();
});

describe('active library repository', () => {
  it('extends v3 in place and preserves the original catalog and metadata as bank A', async () => {
    const v3 = new Dexie(db.name);
    v3.version(3).stores({
      songs: 'id, normalizedTitle, title, *tags, updatedAt',
      blobCatalog: 'hash, objectId',
    });
    await v3.table('songs').put(song('existing'));
    await v3.table('blobCatalog').put({ hash: 'existing-hash', kind: 'legacy-idb' });
    v3.close();

    await expect(readSongs()).resolves.toEqual({ ids: ['existing'], bank: 'A', revision: 0 });
    await expect(libraryBank(db, 'B').songs.count()).resolves.toBe(0);
    await expect(libraryBank(db, 'A').blobCatalog.get('existing-hash')).resolves.toEqual({
      hash: 'existing-hash',
      kind: 'legacy-idb',
    });
  });

  it('switches active reads and helpers to B and commits nested metadata with one revision', async () => {
    await putSong(song('original'), db);
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 2 });

    await withLibrary(db, 'rw', ['songs'], async (tables, control) => {
      expect(control).toEqual({ id: 'library', bank: 'B', revision: 2 });
      await putSong(song('new'), db);
      expect(await tables.songs.get('new')).toEqual(song('new'));
      const nested = await readSongs();
      expect(nested).toEqual({ ids: ['new'], bank: 'B', revision: 2 });
    });

    await expect(readSongs()).resolves.toEqual({ ids: ['new'], bank: 'B', revision: 3 });
    await expect(libraryBank(db, 'A').songs.toArray()).resolves.toEqual([song('original')]);
  });

  it('rolls back both metadata and revision and refuses out-of-scope nested writes', async () => {
    await expect(
      withLibrary(db, 'rw', ['songs'], async () => {
        await putSong(song('not committed'), db);
        await putChart(
          { id: 'unexpected', songId: 'not committed', pageCount: 1, updatedAt: 1 },
          db,
        );
      }),
    ).rejects.toThrow('outside the active transaction scope');
    await expect(readSongs()).resolves.toEqual({ ids: [], bank: 'A', revision: 0 });
  });

  it('observes publication and active edits but not staging or writes to the retired bank', async () => {
    await putSong(song('old'), db);
    const stagingConnection = createDb(db.name);
    const values: Awaited<ReturnType<typeof readSongs>>[] = [];
    let queryRuns = 0;
    const sub = liveQuery(() => {
      queryRuns++;
      return readSongs();
    }).subscribe({ next: (value) => values.push(value) });
    try {
      await expect.poll(() => values.at(-1)).toEqual({ ids: ['old'], bank: 'A', revision: 1 });
      await libraryBank(stagingConnection, 'B').songs.put(song('staged'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(queryRuns).toBe(1);

      await stagingConnection.libraryControl.put({ id: 'library', bank: 'B', revision: 2 });
      await expect.poll(() => values.at(-1)).toEqual({ ids: ['staged'], bank: 'B', revision: 2 });
      await libraryBank(stagingConnection, 'A').songs.clear();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(queryRuns).toBe(2);

      await putSong(song('edit'), stagingConnection);
      await expect
        .poll(() => values.at(-1))
        .toEqual({ ids: ['edit', 'staged'], bank: 'B', revision: 3 });
    } finally {
      sub.unsubscribe();
      stagingConnection.close();
    }
  });

  it('migrates legacy chart metadata only in the active bank and is a no-op on repeat', async () => {
    const legacy = {
      id: 'legacy',
      songId: 'song',
      instrumentTranspositions: { C: 'c-hash', Bb: 'bb-hash' },
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1,
    };
    await libraryBank(db, 'A').charts.put(legacy);
    await libraryBank(db, 'B').charts.put(legacy);
    await db.libraryControl.put({ id: 'library', bank: 'B', revision: 1 });

    await expect(migrateInstrumentTranspositionsToSiblingCharts(db)).resolves.toBe(1);
    const rows = await withLibrary(db, 'r', ['charts'], ({ charts }) => charts.toArray());
    expect(rows.map(({ pdfId }) => pdfId).sort()).toEqual(['bb-hash', 'c-hash']);
    expect(rows.every((row) => !('instrumentTranspositions' in row))).toBe(true);
    expect(await libraryBank(db, 'A').charts.get(legacy.id)).toEqual(legacy);
    await expect(migrateInstrumentTranspositionsToSiblingCharts(db)).resolves.toBe(0);
    expect(await readLibraryControl(db)).toEqual({ id: 'library', bank: 'B', revision: 2 });
  });
});
