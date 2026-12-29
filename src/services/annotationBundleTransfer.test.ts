import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isSupportedPageAnnotation } from '../model/annotationPayloads';
import { IdbBlobStore } from '../storage/blobStore';
import { createDb, type HipFolioDb, libraryBank, readLibraryControl } from '../storage/db';
import { withLibrary } from '../storage/libraryRepository';
import { exportBundle, importBundle, inspectBundle } from './bundleService';
import { createProductionBundleRestore } from './restore/resumableRestore';

let testDb: HipFolioDb;
let blobStore: IdbBlobStore;

const supportingChart = (id: string, projectIds: string[] = []) => ({
  id,
  songId: `song-${id}`,
  pageCount: 1,
  projectIds,
  supersededPdfHashes: [],
  tags: [],
  updatedAt: 1,
});

const supportingSong = (id: string) => ({
  id,
  title: `Title ${id}`,
  normalizedTitle: `title ${id}`,
  aliases: [],
  tags: [],
  updatedAt: 1,
});

const supportedText = (id: string, chartId: string, updatedAt: number, text = 'note') => ({
  id,
  chartId,
  pageIndex: 0,
  kind: 'text' as const,
  data: { x: 0.25, y: 0.5, text, color: '#fff', fontSize: 0.04 },
  updatedAt,
  payloadVersion: 1,
});

function serialLocks() {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, _options: LockOptions, callback: () => Promise<T>): Promise<T> {
      const result = (queues.get(name) ?? Promise.resolve()).then(() => callback());
      queues.set(
        name,
        result.catch(() => undefined),
      );
      return result;
    },
  } as Pick<LockManager, 'request'>;
}

beforeEach(async () => {
  testDb = createDb(`annotation-bundle-${crypto.randomUUID()}`);
  await testDb.open();
  blobStore = new IdbBlobStore(testDb);
});

afterEach(async () => {
  testDb.close();
  await testDb.delete();
});

describe('annotation bundle scope', () => {
  it('includes all/exported/direct-ref annotations and excludes out-of-scope or sibling-only annotations', async () => {
    await testDb.projects.bulkPut([
      { id: 'p1', name: 'Project One', color: '#111', updatedAt: 1 },
      { id: 'p2', name: 'Project Two', color: '#222', updatedAt: 1 },
    ]);
    await testDb.songs.bulkPut(
      ['s1', 'song-c-project-only', 'song-c-other-project'].map(supportingSong),
    );
    await testDb.charts.bulkPut([
      {
        ...supportingChart('c-direct', ['p1']),
        songId: 's1',
        pdfId: 'pdf-direct',
      },
      supportingChart('c-project-only', ['p1']),
      supportingChart('c-other-project', ['p2']),
      {
        ...supportingChart('c-sibling', ['p1']),
        songId: 's1',
        pdfId: 'pdf-sibling',
        writtenFor: 'Bb',
      },
    ]);
    await testDb.setlists.put({
      id: 'set-1',
      name: 'Direct Ref Set',
      projectId: 'p1',
      items: [
        { id: 'section-1', kind: 'section', title: 'Set One' },
        { id: 'item-direct', kind: 'chart', chartId: 'c-direct' },
      ],
      updatedAt: 1,
    });

    const annotations = [
      {
        ...supportedText('ann-direct', 'c-direct', 10),
        extraTopLevel: { key: 'Bb' },
      },
      {
        id: 'ann-project-only',
        chartId: 'c-project-only',
        pageIndex: 1,
        kind: 'legacy-ink',
        data: { arbitrary: { points: 'opaque' } },
        updatedAt: 11,
        legacyField: 'preserve-me',
      },
      {
        id: 'ann-sibling',
        chartId: 'c-sibling',
        pageIndex: 0,
        kind: 'stamp',
        data: { x: 0.5, y: 0.5, stamp: 'DS', color: '#0f0' },
        updatedAt: 12,
        payloadVersion: 1,
      },
      {
        id: 'ann-other-project',
        chartId: 'c-other-project',
        pageIndex: 0,
        kind: 'text',
        data: { any: 'shape' },
        updatedAt: 13,
        payloadVersion: 5,
      },
      {
        id: 'ann-orphan',
        chartId: 'missing-chart',
        pageIndex: 0,
        kind: 'text',
        data: { legacy: true },
        updatedAt: 14,
      },
    ];
    await testDb.annotations.bulkPut(
      annotations as unknown as Parameters<typeof testDb.annotations.bulkPut>[0],
    );

    for (const [scope, targetId, ids] of [
      ['full', undefined, annotations.map((row) => row.id)],
      ['project', 'p1', ['ann-direct', 'ann-project-only', 'ann-sibling']],
      ['setlist', 'set-1', ['ann-direct']],
    ] as const) {
      const included = new Set<string>(ids);
      const expected = new Map(
        annotations.filter((row) => included.has(row.id)).map((row) => [row.id, row]),
      );
      for (const asGigbundleZip of [false, true]) {
        const exported = await exportBundle({
          scope,
          targetId,
          includeBlobs: false,
          asGigbundleZip,
          db: testDb,
          blobStore,
        });
        const recipient = createDb(`annotation-scope-${scope}-${crypto.randomUUID()}`);
        try {
          await recipient.open();
          if (asGigbundleZip) {
            if (!exported.blob) throw new Error('Expected a ZIP export');
            const engine = createProductionBundleRestore({
              db: recipient,
              locks: serialLocks(),
              getOpfsRoot: async () => null,
              backoffsMs: [0, 0, 0],
              random: () => 0.5,
            });
            expect((await readLibraryControl(recipient)).bank).toBe('A');
            await expect(
              engine.startDirect(new File([exported.blob], exported.filename), 'transfer'),
            ).resolves.toMatchObject({ phase: 'published' });
            expect((await readLibraryControl(recipient)).bank).toBe('B');
          } else {
            await importBundle(exported.data as string, {
              db: recipient,
              blobStore: new IdbBlobStore(recipient),
            });
          }
          await withLibrary(recipient, 'r', ['annotations', 'charts'], async (tables) => {
            const rows = await tables.annotations.toArray();
            expect(new Map(rows.map((row) => [row.id, row]))).toEqual(expected);
            if (scope === 'setlist') {
              // Sibling chart transfers but marks only do if the chart is directly referenced.
              expect(await tables.charts.get('c-sibling')).toBeDefined();
            }
          });
        } finally {
          await recipient.delete();
        }
      }
    }

    const books = await exportBundle({
      scope: 'books',
      targetId: 'missing-book',
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    expect(JSON.parse(books.data as string).annotations).toEqual([]);
  });
});

describe('legacy JSON annotation end-to-end', () => {
  it('preserves opaque annotations, extra fields, and unsupported records through import/export', async () => {
    const annotations = [
      {
        ...supportedText('ann-supported', 'chart-legacy', 100, 'keep'),
        extraTopLevelField: { key: 'Eb' },
        extraArray: [1, 2, 3],
      },
      {
        id: 'ann-no-version',
        chartId: 'chart-legacy',
        pageIndex: 1,
        kind: 'text',
        data: { text: 'legacy shape' },
        updatedAt: 101,
        legacyOnly: 'preserved',
      },
      {
        id: 'ann-unknown-kind',
        chartId: 'chart-legacy',
        pageIndex: 0,
        kind: 'future-kind',
        data: { anything: [1, { nested: true }] },
        updatedAt: 102,
        payloadVersion: 1,
        topLevel: 'still-here',
      },
      {
        id: 'ann-unknown-version',
        chartId: 'chart-legacy',
        pageIndex: 0,
        kind: 'stamp',
        data: { x: 0.5, y: 0.5, stamp: 'DS', color: '#fff' },
        updatedAt: 103,
        payloadVersion: 4,
        futureField: { enabled: true },
      },
      {
        id: 'ann-invalid-v1',
        chartId: 'chart-legacy',
        pageIndex: 0,
        kind: 'highlight',
        data: { points: [{ x: 1.5, y: -0.5 }], color: '#ff0', width: 0.02 },
        updatedAt: 104,
        payloadVersion: 1,
        extra: 'preserved',
      },
    ];
    const bundle = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 1000,
      scope: 'full',
      songs: [supportingSong('s-legacy')],
      charts: [{ ...supportingChart('chart-legacy'), songId: 's-legacy' }],
      annotations,
    });

    const inspection = await inspectBundle(bundle, { blobStore });
    expect(inspection.counts.annotations).toBe(5);

    await importBundle(bundle, { db: testDb, blobStore });
    const stored = await testDb.annotations.toArray();
    expect(stored).toEqual(
      expect.arrayContaining(annotations.map((annotation) => expect.objectContaining(annotation))),
    );
    expect(stored).toHaveLength(5);
    const storedById = new Map(stored.map((annotation) => [annotation.id, annotation]));
    expect(storedById.get('ann-supported')).toEqual(annotations[0]);
    expect(storedById.get('ann-no-version')).toEqual(annotations[1]);
    expect(storedById.get('ann-unknown-kind')).toEqual(annotations[2]);
    expect(storedById.get('ann-unknown-version')).toEqual(annotations[3]);
    expect(storedById.get('ann-invalid-v1')).toEqual(annotations[4]);
    expect(isSupportedPageAnnotation(storedById.get('ann-supported'))).toBe(true);
    expect(isSupportedPageAnnotation(storedById.get('ann-no-version'))).toBe(false);
    expect(isSupportedPageAnnotation(storedById.get('ann-unknown-kind'))).toBe(false);
    expect(isSupportedPageAnnotation(storedById.get('ann-unknown-version'))).toBe(false);
    expect(isSupportedPageAnnotation(storedById.get('ann-invalid-v1'))).toBe(false);

    const exported = await exportBundle({
      scope: 'full',
      includeBlobs: false,
      db: testDb,
      blobStore,
    });
    const exportedAnnotations = JSON.parse(exported.data as string).annotations;
    expect(exportedAnnotations).toEqual(
      expect.arrayContaining(annotations.map((annotation) => expect.objectContaining(annotation))),
    );
    expect(exportedAnnotations).toHaveLength(5);

    const recipientDb = createDb(`annotation-recipient-${crypto.randomUUID()}`);
    try {
      await recipientDb.open();
      await importBundle(exported.data as string, {
        db: recipientDb,
        blobStore: new IdbBlobStore(recipientDb),
      });
      const reimported = await recipientDb.annotations.toArray();
      expect(reimported).toHaveLength(5);
      expect(new Map(reimported.map((annotation) => [annotation.id, annotation]))).toEqual(
        new Map(stored.map((annotation) => [annotation.id, annotation])),
      );
    } finally {
      recipientDb.close();
      await recipientDb.delete();
    }
  });
});

describe('annotation merge and remapping', () => {
  it('merges by id with newer/equal incoming wins and preserves older local records', async () => {
    await testDb.charts.put(supportingChart('c-merge'));
    await testDb.annotations.bulkPut([
      supportedText('ann-newer', 'c-merge', 200, 'local-old'),
      supportedText('ann-equal', 'c-merge', 200, 'local-equal'),
      supportedText('ann-older', 'c-merge', 400, 'local-newest'),
    ]);
    const incoming = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 500,
      scope: 'full',
      annotations: [
        supportedText('ann-newer', 'c-merge', 300, 'incoming-newer'),
        supportedText('ann-equal', 'c-merge', 200, 'incoming-equal'),
        supportedText('ann-older', 'c-merge', 300, 'incoming-stale'),
        supportedText('ann-new', 'c-merge', 100, 'incoming-new'),
      ],
    });

    await importBundle(incoming, { db: testDb, blobStore });

    expect((await testDb.annotations.get('ann-newer'))?.data).toEqual({
      x: 0.25,
      y: 0.5,
      text: 'incoming-newer',
      color: '#fff',
      fontSize: 0.04,
    });
    expect((await testDb.annotations.get('ann-equal'))?.data).toEqual({
      x: 0.25,
      y: 0.5,
      text: 'incoming-equal',
      color: '#fff',
      fontSize: 0.04,
    });
    expect((await testDb.annotations.get('ann-older'))?.data).toEqual({
      x: 0.25,
      y: 0.5,
      text: 'local-newest',
      color: '#fff',
      fontSize: 0.04,
    });
    expect((await testDb.annotations.get('ann-new'))?.data).toEqual({
      x: 0.25,
      y: 0.5,
      text: 'incoming-new',
      color: '#fff',
      fontSize: 0.04,
    });
  });

  it('remaps annotation chartId through chart dedup while preserving opaque fields', async () => {
    await testDb.books.put({
      id: 'book-shared',
      title: 'Shared Book',
      projectIds: [],
      updatedAt: 1,
    });
    await testDb.songs.put({
      id: 'song-local',
      title: 'Shared Tune',
      normalizedTitle: 'shared tune',
      aliases: [],
      tags: [],
      updatedAt: 1,
    });
    await testDb.charts.put({
      id: 'chart-local',
      songId: 'song-local',
      bookId: 'book-shared',
      bookPage: 4,
      pageCount: 1,
      projectIds: [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1,
    });

    const incoming = JSON.stringify({
      schemaVersion: 1,
      exportedAt: 100,
      scope: 'full',
      books: [{ id: 'book-shared', title: 'Shared Book', projectIds: [], updatedAt: 1 }],
      songs: [
        {
          id: 'song-remote',
          title: 'Shared Tune',
          normalizedTitle: 'shared tune',
          aliases: [],
          tags: [],
          updatedAt: 1,
        },
      ],
      charts: [
        {
          id: 'chart-remote',
          songId: 'song-remote',
          bookId: 'book-shared',
          bookPage: 4,
          pageCount: 1,
          projectIds: [],
          supersededPdfHashes: [],
          tags: [],
          updatedAt: 1,
        },
      ],
      annotations: [
        {
          ...supportedText('ann-remapped-supported', 'chart-remote', 20),
          extraTopLevel: 'kept',
        },
        {
          id: 'ann-remapped-opaque',
          chartId: 'chart-remote',
          pageIndex: 2,
          kind: 'legacy-kind',
          data: { freeform: ['a', 'b'] },
          updatedAt: 21,
          payloadVersion: 8,
          legacyTopLevel: { keep: true },
        },
      ],
    });

    await importBundle(incoming, { db: testDb, blobStore });

    expect(await testDb.songs.count()).toBe(1);
    expect(await testDb.charts.count()).toBe(1);
    const supported = await testDb.annotations.get('ann-remapped-supported');
    expect(supported).toEqual({
      ...supportedText('ann-remapped-supported', 'chart-local', 20),
      extraTopLevel: 'kept',
    });
    const opaque = await testDb.annotations.get('ann-remapped-opaque');
    expect(opaque).toEqual({
      id: 'ann-remapped-opaque',
      chartId: 'chart-local',
      pageIndex: 2,
      kind: 'legacy-kind',
      data: { freeform: ['a', 'b'] },
      updatedAt: 21,
      payloadVersion: 8,
      legacyTopLevel: { keep: true },
    });
  });
});

describe('production ZIP restore annotation publication', () => {
  it('publishes restored annotations into the newly active bank after the flip', async () => {
    const manifest = {
      schemaVersion: 1,
      exportedAt: 1000,
      scope: 'full',
      bundleKind: 'full-backup',
      projects: [{ id: 'proj-restore', name: 'Restored Project', color: '#333', updatedAt: 1 }],
      books: [{ id: 'book-restore', title: 'Restore Book', projectIds: [], updatedAt: 1 }],
      songs: [supportingSong('song-restore')],
      charts: [
        {
          ...supportingChart('chart-restore', ['proj-restore']),
          songId: 'song-restore',
          bookId: 'book-restore',
          bookPage: 6,
        },
      ],
      annotations: [
        {
          ...supportedText('ann-restored-supported', 'chart-restore', 50, 'restored'),
          extraTopLevel: { kept: true },
        },
        {
          id: 'ann-restored-opaque',
          chartId: 'chart-restore',
          pageIndex: 1,
          kind: 'legacy-unknown',
          data: { arbitrary: { preserved: true } },
          updatedAt: 51,
          payloadVersion: 6,
          extraOpaqueField: 'preserved',
        },
      ],
    };
    await testDb.books.put(manifest.books[0]);
    await testDb.songs.put({ ...manifest.songs[0], id: 'song-local' });
    await testDb.charts.put({ ...manifest.charts[0], songId: 'song-local', id: 'chart-local' });
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
    });
    const file = new File([zip as Uint8Array<ArrayBuffer>], 'annotations.gigbundle');

    const engine = createProductionBundleRestore({
      db: testDb,
      locks: serialLocks(),
      getOpfsRoot: async () => null,
      backoffsMs: [0, 0, 0],
      random: () => 0.5,
    });
    await expect(engine.startDirect(file, 'transfer')).resolves.toMatchObject({
      phase: 'published',
    });

    expect((await readLibraryControl(testDb)).bank).toBe('B');
    await withLibrary(testDb, 'r', ['annotations', 'charts', 'projects'], async (tables) => {
      const rows = await tables.annotations.toArray();
      expect(new Map(rows.map((row) => [row.id, row]))).toEqual(
        new Map(manifest.annotations.map((row) => [row.id, { ...row, chartId: 'chart-local' }])),
      );
      expect(await tables.charts.count()).toBe(1);
      expect(await tables.projects.count()).toBe(1);
    });
    expect(await libraryBank(testDb, 'A').annotations.count()).toBe(0);
  });
});
