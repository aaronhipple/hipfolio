// @vitest-environment node
import { strToU8, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb, RESTORE_JOURNAL_STATE_KEY } from '../storage/db';
import { withBlobMutationLock } from '../storage/restoreObjectCatalog';
import { importBundle } from './bundleService';

const databases: HipFolioDb[] = [];

function freshDb() {
  const db = createDb(`bundle-saved-restore-guard-${crypto.randomUUID()}`);
  databases.push(db);
  return db;
}

afterEach(async () => {
  for (const db of databases.splice(0)) await db.delete();
});

function manifest(projectId: string) {
  return {
    schemaVersion: 1,
    exportedAt: 1,
    scope: 'full',
    projects: [
      {
        id: projectId,
        name: projectId,
        color: '#112233',
        updatedAt: 1,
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
}

function zipBytes(projectId: string) {
  return zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest(projectId))) }, { level: 0 });
}

function seedJournal(
  db: HipFolioDb,
  phase: 'prepared' | 'paused' | 'needs-source' | 'objects-ready' | 'published',
) {
  return db.restoreJournal.put({
    schemaVersion: 1,
    key: RESTORE_JOURNAL_STATE_KEY,
    ownerId: 'saved-owner',
    fence: crypto.randomUUID(),
    phase,
  });
}

describe('legacy ZIP import saved restore guard', () => {
  it.each(['prepared', 'paused', 'needs-source', 'objects-ready'] as const)(
    'blocks a legacy ZIP import while a %s session is saved, before writes',
    async (phase) => {
      const db = freshDb();
      const blobStore = new IdbBlobStore(db);
      await seedJournal(db, phase);
      await expect(importBundle(zipBytes(`blocked-${phase}`), { db, blobStore })).rejects.toThrow(
        /saved restore/i,
      );
      expect(await db.projects.count()).toBe(0);
      expect(await db.blobs.count()).toBe(0);
    },
  );

  it('allows normal JSON metadata imports while a session is nonterminal', async () => {
    const db = freshDb();
    const blobStore = new IdbBlobStore(db);
    await seedJournal(db, 'objects-ready');
    const json = JSON.stringify(manifest('json-allowed'));
    await expect(importBundle(json, { db, blobStore })).resolves.toMatchObject({
      mergedEntities: 1,
    });
    expect(await db.projects.get('json-allowed')).toBeDefined();

    const renamedJson = new File([json], 'renamed.gigbundle', { type: 'application/json' });
    await expect(importBundle(renamedJson, { db, blobStore })).resolves.toMatchObject({
      mergedEntities: 1,
    });
  });

  it('allows a ZIP import when the saved session is healthy and terminal', async () => {
    const db = freshDb();
    const blobStore = new IdbBlobStore(db);
    await seedJournal(db, 'published');
    await expect(
      importBundle(zipBytes('published-allowed'), { db, blobStore }),
    ).resolves.toMatchObject({ mergedEntities: 1 });
    expect(await db.projects.get('published-allowed')).toBeDefined();
  });

  it('blocks a ZIP import when journal state is missing or malformed', async () => {
    const db = freshDb();
    const blobStore = new IdbBlobStore(db);
    await db.restoreJournal.put({ key: 'active' } as never);
    await expect(importBundle(zipBytes('missing-state'), { db, blobStore })).rejects.toThrow(
      /saved restore/i,
    );

    const malformed = freshDb();
    await malformed.restoreJournal.put({
      schemaVersion: 1,
      key: RESTORE_JOURNAL_STATE_KEY,
      ownerId: '',
      fence: 'bad',
      phase: 'published',
    });
    await expect(
      importBundle(zipBytes('malformed-state'), {
        db: malformed,
        blobStore: new IdbBlobStore(malformed),
      }),
    ).rejects.toThrow(/saved restore/i);
  });

  it('performs the saved-session check under the shared blob mutation lock', async () => {
    const db = freshDb();
    const blobStore = new IdbBlobStore(db);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = withBlobMutationLock(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;

    let settled = false;
    const pending = importBundle(zipBytes('lock-order'), { db, blobStore }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);

    // The check must observe the journal state after acquiring the lock.
    await seedJournal(db, 'paused');
    release.resolve();
    await held;
    await expect(pending).rejects.toThrow(/saved restore/i);
    expect(await db.projects.count()).toBe(0);
  });
});
