// @vitest-environment node
import Dexie from 'dexie';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as recorder from '../../diagnostics/recorder';
import { DiagnosticReportSchema } from '../../diagnostics/reportSchema';
import { hasHydratedLibraryGeneration, projectsSignal } from '../../state/appState';
import { AutoBlobStore } from '../../storage/blobStore';
import {
  createDb,
  type HipFolioDb,
  libraryBank,
  RESTORE_JOURNAL_KEY,
  RESTORE_JOURNAL_STATE_KEY,
  readLibraryControl,
  readResetEpoch,
} from '../../storage/db';
import { sha256Hex } from '../../storage/hash';
import { withBlobMutationLock } from '../../storage/restoreObjectCatalog';
import { exportBundle } from '../bundleService';
import { RestoreJournal } from './restoreJournal';
import { createProductionBundleRestore, type ProductionRestoreStatus } from './resumableRestore';

const hydrateAppState = vi.hoisted(() => vi.fn());
vi.mock('../../state/appState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../state/appState')>()),
  hydrateAppState,
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function serialLocks(): Pick<LockManager, 'request'> {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, options: LockOptions, callback: () => Promise<T>): Promise<T> {
      const result = (queues.get(name) ?? Promise.resolve()).then(() => {
        options.signal?.throwIfAborted();
        return callback();
      });
      queues.set(
        name,
        result.catch(() => undefined),
      );
      return result;
    },
  } as Pick<LockManager, 'request'>;
}

const databases: HipFolioDb[] = [];
const peers: HipFolioDb[] = [];
const a = Uint8Array.of(1, 5, 6);
const b = Uint8Array.of(7, 2, 3);

beforeEach(async () => {
  const actual =
    await vi.importActual<typeof import('../../state/appState')>('../../state/appState');
  hydrateAppState.mockReset();
  hydrateAppState.mockImplementation(actual.hydrateAppState);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await recorder.clearDiagnostics();
  for (const peer of peers.splice(0)) peer.close();
  for (const db of databases.splice(0)) await db.delete();
});

function storage() {
  const db = createDb(`production-restore-${crypto.randomUUID()}`);
  databases.push(db);
  return {
    db,
    locks: serialLocks(),
    getOpfsRoot: async (): Promise<FileSystemDirectoryHandle | null> => null,
    backoffsMs: [0, 0, 0] as const,
    random: () => 0.5,
  };
}

function peerOf(db: HipFolioDb): HipFolioDb {
  const peer = createDb(db.name);
  peers.push(peer);
  return peer;
}

async function backup(
  parts: Uint8Array[] = [a, b],
  options: {
    exportedAt?: number;
    omitBlobs?: boolean;
    audioOnly?: boolean;
    filename?: string;
    projects?: Array<{ id: string; name: string; color: string; updatedAt: number }>;
  } = {},
) {
  const hashes = await Promise.all(parts.map(sha256Hex));
  const manifest = {
    schemaVersion: 1,
    exportedAt: options.exportedAt ?? 1,
    scope: 'full',
    projects: options.projects ?? [],
    pdfFiles: options.audioOnly
      ? []
      : hashes.map((id, index) => ({
          id,
          filename: `private-${index}.pdf`,
          pageCount: 1,
          byteSize: parts[index].length,
          createdAt: 1,
        })),
    audioTracks: options.audioOnly
      ? hashes.map((id) => ({
          id,
          filename: 'private-audio.mp3',
          title: 'Legacy audio',
          mimeType: 'audio/mpeg',
          createdAt: 1,
        }))
      : [],
  };
  const zip = zipSync(
    {
      'manifest.json': strToU8(JSON.stringify(manifest)),
      ...(options.omitBlobs
        ? {}
        : Object.fromEntries(hashes.map((id, index) => [`blobs/${id}.bin`, parts[index]]))),
    },
    { level: 0 },
  );
  return {
    file: new File(
      [zip as Uint8Array<ArrayBuffer>],
      options.filename ?? 'private-backup.gigbundle',
    ),
    hashes,
  };
}

function pendingToken(status: ProductionRestoreStatus | null): string {
  if (!status?.sessionToken) throw new Error('Expected a pending restore session token');
  return status.sessionToken;
}

describe('production bundle restore service', () => {
  it('inspects without a session, then publishes the exact accepted archive preview', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    const { file, hashes } = await backup([a, b], {
      projects: [{ id: 'project-1', name: 'Production Project', color: '#112233', updatedAt: 1 }],
    });

    const preview = await engine.inspect(file, 'transfer');
    expect(preview.filename).toBe('private-backup.gigbundle');
    expect(preview.lease).toBeTypeOf('object');
    expect(preview.inspection).toMatchObject({
      bundleKind: 'full-backup',
      bundleLabel: 'Full Library',
      scope: 'full',
      counts: { projects: 1, pdfFiles: 2 },
      embeddedBlobCount: 2,
      matchedLocalPdfCount: 0,
      missingLocalPdfFilenames: [],
    });
    expect(await options.db.restoreJournal.count()).toBe(0);
    expect(await options.db.restoreReceipts.count()).toBe(0);

    await expect(engine.start({ ...preview } as typeof preview)).rejects.toMatchObject({
      code: 'session-changed',
    });
    const published = await engine.start(preview);
    expect(published).toMatchObject({
      phase: 'published',
      total: 2,
      verified: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    const journalRow = await options.db.restoreJournal.get(RESTORE_JOURNAL_KEY);
    if (journalRow?.key !== RESTORE_JOURNAL_KEY) throw new Error('Missing restore journal');
    expect(journalRow.manifest.pdfFiles.map(({ id }) => id)).toEqual(hashes);
    expect(await options.db.restoreReceipts.toArray()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ disposition: 'written', hash: hashes[0] }),
        expect.objectContaining({ disposition: 'written', hash: hashes[1] }),
      ]),
    );
    await expect(engine.start(preview)).rejects.toMatchObject({ code: 'session-changed' });
  });

  it('correlates startDirect diagnostics under the entry', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    await engine.startDirect((await backup([a])).file, 'onboarding');
    hydrateAppState.mockClear();
    const { file, hashes } = await backup([a, b], {
      filename: 'private-onboarding.gigbundle',
    });
    await recorder.enableDiagnostics();

    const published = await engine.startDirect(file, 'onboarding');
    expect(published).toMatchObject({
      phase: 'published',
      total: 2,
      verified: 2,
      written: 1,
      reused: 1,
      missing: 0,
    });
    expect(published.sessionToken).toBeUndefined();
    expect(hydrateAppState).toHaveBeenCalledTimes(1);
    const report = DiagnosticReportSchema.parse(JSON.parse(recorder.getDiagnosticReport()));
    const imported = report.events.filter((event) => event.direction === 'import');
    expect(new Set(imported.map((event) => event.operation)).size).toBe(1);
    expect(imported.every((event) => event.entry === 'onboarding')).toBe(true);
    expect(imported).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'preview', outcome: 'ok' }),
        expect.objectContaining({ phase: 'extract-verify', outcome: 'ok' }),
        expect.objectContaining({
          phase: 'commit',
          outcome: 'ok',
          irreversible: 'committed',
        }),
        expect.objectContaining({
          phase: 'post-commit',
          outcome: 'ok',
          irreversible: 'committed',
          writtenPdfCount: 1,
          skippedPdfCount: 1,
        }),
      ]),
    );
    expect(JSON.stringify(report)).not.toContain('private-onboarding.gigbundle');
    expect(JSON.stringify(report)).not.toContain('private-0.pdf');
    expect(JSON.stringify(report)).not.toContain(hashes[0]);

    expect(await engine.status()).toMatchObject({ phase: 'published', written: 1 });
  });

  it.each(['inspect', 'startDirect'] as const)(
    'reports an unreadable source before acceptance through %s without saving a session',
    async (method) => {
      const options = storage();
      const engine = createProductionBundleRestore(options);
      const { file } = await backup([a]);
      vi.spyOn(file, 'slice').mockImplementation(() => {
        const slice = new Blob();
        vi.spyOn(slice, 'arrayBuffer').mockRejectedValue(
          new DOMException('private provider detail', 'NotReadableError'),
        );
        return slice;
      });
      await recorder.enableDiagnostics();
      await expect(engine[method](file, 'transfer')).rejects.toMatchObject({
        code: 'source-unavailable',
        message: 'Could not read the backup. Select it again.',
      });
      const report = recorder.getDiagnosticReport();
      expect(report).toContain('file-access-failed');
      expect(report).not.toContain('private provider detail');
      expect(await options.db.restoreJournal.count()).toBe(0);
      expect(await engine.status()).toBeNull();
      await expect(
        engine[method](new File(['invalid archive'], 'invalid.gigbundle'), 'transfer'),
      ).rejects.toMatchObject({ code: 'invalid-backup' });
    },
  );

  it('records a hydration failure as post-commit without exposing its error details', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    const { file } = await backup([a]);
    await recorder.enableDiagnostics();
    const preview = await engine.inspect(file, 'transfer');
    hydrateAppState.mockRejectedValueOnce(new Error('private hydration detail'));
    const status = await engine.start(preview);
    expect(status.phase).toBe('refresh-pending');
    expect(status.sessionToken).toBeUndefined();
    const raw = recorder.getDiagnosticReport();
    const { events } = DiagnosticReportSchema.parse(JSON.parse(raw));
    const operation = events.find(({ phase }) => phase === 'preview')?.operation;
    expect(operation).toBeDefined();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'commit', outcome: 'ok', operation }),
        expect.objectContaining({
          phase: 'post-commit',
          outcome: 'error',
          code: 'post-commit-failed',
          irreversible: 'committed',
          writtenPdfCount: 1,
          skippedPdfCount: 0,
          operation,
        }),
      ]),
    );
    expect(raw).not.toContain('private hydration detail');
    expect(await options.db.restoreCommits.count()).toBe(1);
  });

  it('does not resurface completed restores when startup hydration wins or discovery runs first', async () => {
    const options = storage();
    const { file } = await backup([a], {
      projects: [{ id: 'after-publish', name: 'Restored', color: '#112233', updatedAt: 1 }],
    });
    await createProductionBundleRestore(options).startDirect(file, 'onboarding');

    const coldDb = peerOf(options.db);
    const control = await readLibraryControl(coldDb);
    const epoch = await readResetEpoch(coldDb);
    const read = vi.spyOn(RestoreJournal.prototype, 'read');
    const receipts = vi.spyOn(RestoreJournal.prototype, 'receipts');
    const lock = vi.spyOn(options.locks, 'request');
    expect(hasHydratedLibraryGeneration(coldDb, epoch, control)).toBe(false);
    expect(await createProductionBundleRestore({ ...options, db: coldDb }).status()).toBeNull();
    expect(projectsSignal.peek().map(({ id }) => id)).toContain('after-publish');
    expect(hasHydratedLibraryGeneration(coldDb, epoch, control)).toBe(true);
    expect(hasHydratedLibraryGeneration(coldDb, epoch + 1, control)).toBe(false);
    expect(
      hasHydratedLibraryGeneration(coldDb, epoch, { ...control, revision: control.revision + 1 }),
    ).toBe(false);
    hydrateAppState.mockClear();
    expect(await createProductionBundleRestore({ ...options, db: coldDb }).status()).toBeNull();
    expect(hydrateAppState).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(receipts).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
  });

  it('offers explicit refresh only after hydration failed and does not replay restore work', async () => {
    const options = storage();
    const { file } = await backup([a]);
    await createProductionBundleRestore(options).startDirect(file, 'onboarding');
    const fresh = createProductionBundleRestore({ ...options, db: peerOf(options.db) });
    hydrateAppState.mockRejectedValueOnce(new Error('private hydration failure'));
    expect(await fresh.status()).toMatchObject({ phase: 'refresh-pending', written: 1 });
    expect(await fresh.status()).toMatchObject({ phase: 'refresh-pending', written: 1 });
    expect(hydrateAppState).toHaveBeenCalledTimes(2);
    const checkpoint = vi.spyOn(RestoreJournal.prototype, 'checkpoint');
    const slice = vi.spyOn(file, 'slice');
    expect(await fresh.refresh()).toMatchObject({ phase: 'published', written: 1 });
    expect(checkpoint).not.toHaveBeenCalled();
    expect(slice).not.toHaveBeenCalled();
    expect(await options.db.restoreCommits.count()).toBe(1);
    expect(await options.db.restoreObjects.count()).toBe(1);
  });

  it('pauses safely during a binary write and resumes from the original file in the same lock/lifecycle', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    const { file, hashes } = await backup([a, b]);
    const entered = deferred();
    const release = deferred();
    const originalAdd = options.db.blobChunks.add.bind(options.db.blobChunks);
    vi.spyOn(options.db.blobChunks, 'add').mockImplementation((value, key) => {
      entered.resolve();
      return Dexie.Promise.resolve(release.promise).then(() => originalAdd(value, key));
    });

    const controller = new AbortController();
    const running = engine.startDirect(file, 'transfer', controller.signal);
    await entered.promise;
    controller.abort();
    await expect(engine.startDirect(file, 'transfer')).rejects.toMatchObject({ code: 'busy' });
    release.resolve();
    const paused = await running;
    expect(paused).toMatchObject({ phase: 'paused', total: 2, verified: 0 });
    const token = pendingToken(paused);
    expect(await options.db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY)).toMatchObject({
      phase: 'paused',
    });
    expect(await options.db.restoreCommits.count()).toBe(0);

    expect(await engine.resume()).toMatchObject({
      phase: 'needs-source',
      total: 2,
      verified: 0,
      sessionToken: token,
    });
    const resumed = await engine.resume(file);
    expect(resumed).toMatchObject({
      phase: 'published',
      total: 2,
      verified: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    const journalRow = await options.db.restoreJournal.get(RESTORE_JOURNAL_KEY);
    if (journalRow?.key !== RESTORE_JOURNAL_KEY) throw new Error('Missing restore journal');
    expect(journalRow.manifest.pdfFiles.map(({ id }) => id)).toEqual(hashes);
    expect(await options.db.restoreCommits.count()).toBe(1);
  });

  it('reads pending progress across tabs while writing and rejects a queued stale discard after publication', async () => {
    const options = storage();
    const writer = createProductionBundleRestore(options);
    const observer = createProductionBundleRestore({
      ...options,
      db: peerOf(options.db),
      watchdogMs: 1000,
    });
    const { file, hashes } = await backup([a]);
    const entered = deferred();
    const release = deferred();
    const originalAdd = options.db.blobChunks.add.bind(options.db.blobChunks);
    vi.spyOn(options.db.blobChunks, 'add').mockImplementationOnce((value, key) => {
      entered.resolve();
      return Dexie.Promise.resolve(release.promise).then(() => originalAdd(value, key));
    });
    const running = writer.startDirect(file, 'transfer');
    await entered.promise;
    try {
      const pending = await observer.status();
      expect(pending).toMatchObject({ phase: 'paused', total: 1, verified: 0 });
      const staleDiscard = expect(observer.discard(pendingToken(pending))).rejects.toMatchObject({
        code: 'session-changed',
      });
      release.resolve();
      await staleDiscard;
      expect(await running).toMatchObject({ phase: 'published', written: 1 });
      expect(await options.db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY)).toMatchObject({
        phase: 'published',
      });
      expect(await options.db.restoreCommits.count()).toBe(1);
      expect(await new AutoBlobStore(options.db).has(hashes[0])).toBe(true);
    } finally {
      release.resolve();
      await running;
    }
  });

  it('forbids production initiation in rollback while allowing status and pending discard', async () => {
    const options = storage();
    const qa = createProductionBundleRestore(options);
    const rollback = createProductionBundleRestore({ ...options, restoreLabMode: 'rollback' });
    const { file } = await backup([a]);
    await expect(rollback.inspect(file, 'transfer')).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(rollback.startDirect(file, 'onboarding')).rejects.toMatchObject({
      code: 'unavailable',
    });
    vi.spyOn(options.db.blobChunks, 'add').mockRejectedValueOnce(
      new DOMException('private', 'QuotaExceededError'),
    );
    expect(await qa.startDirect(file, 'onboarding')).toMatchObject({
      phase: 'paused',
      failure: 'quota',
    });
    const pending = await rollback.status();
    expect(pending).toMatchObject({ phase: 'paused' });
    await rollback.discard(pendingToken(pending));
    expect(await options.db.restoreJournal.count()).toBe(0);
    expect(await rollback.status()).toBeNull();
  });

  it('rejects session A’s token after a newer status call observes replacement session B', async () => {
    const options = storage();
    const writer = createProductionBundleRestore(options);
    const observer = createProductionBundleRestore({ ...options, db: peerOf(options.db) });
    const first = await backup([a]);
    const second = await backup([b]);
    const quota = new DOMException('private', 'QuotaExceededError');
    const add = vi.spyOn(options.db.blobChunks, 'add').mockRejectedValueOnce(quota);
    const preview = await writer.inspect(first.file, 'transfer');
    const started = await writer.start(preview);
    expect(started).toMatchObject({ phase: 'paused' });
    const tokenA = pendingToken(await observer.status());
    await writer.discard(pendingToken(started));
    add.mockRejectedValueOnce(quota);
    expect(await writer.startDirect(second.file, 'transfer')).toMatchObject({ phase: 'paused' });
    const tokenB = pendingToken(await observer.status());
    expect(tokenB).not.toBe(tokenA);
    const before = await options.db.restoreJournal.toArray();
    expect(JSON.stringify(before)).not.toContain(tokenB);
    await expect(observer.discard(tokenA)).rejects.toMatchObject({ code: 'session-changed' });
    expect(await options.db.restoreJournal.toArray()).toEqual(before);
    await observer.discard(tokenB);
    expect(await observer.status()).toBeNull();
  });

  it('checks the observed fence after acquiring the discard lock, even for the same owner', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    const { file } = await backup([a]);
    vi.spyOn(options.db.blobChunks, 'add').mockRejectedValueOnce(
      new DOMException('private', 'QuotaExceededError'),
    );
    const pending = await engine.startDirect(file, 'transfer');
    const token = pendingToken(pending);
    const entered = deferred();
    const release = deferred();
    const replacementFence = crypto.randomUUID();
    const rotateFence = withBlobMutationLock(
      async () => {
        entered.resolve();
        await release.promise;
        const state = await options.db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY);
        if (state?.key !== RESTORE_JOURNAL_STATE_KEY) throw new Error('Missing journal state');
        await options.db.restoreJournal.put({ ...state, fence: replacementFence });
      },
      true,
      options.locks,
    );
    await entered.promise;
    const discard = expect(engine.discard(token)).rejects.toMatchObject({
      code: 'session-changed',
    });
    release.resolve();
    await rotateFence;
    await discard;
    expect(await options.db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY)).toMatchObject({
      fence: replacementFence,
    });
    const nextToken = pendingToken(await engine.status());
    expect(nextToken).not.toBe(token);
    await engine.discard(nextToken);
  });

  it('retains the safe staging failure through status reconciliation and can retry publication', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    const { file } = await backup([a]);
    await recorder.enableDiagnostics();
    const quota = new DOMException('private storage details', 'QuotaExceededError');
    vi.spyOn(libraryBank(options.db, 'B').pdfFiles, 'bulkPut').mockRejectedValueOnce(
      new Dexie.BulkError('private bulk message', { 0: quota }),
    );
    const paused = await engine.startDirect(file, 'transfer');
    expect(paused).toMatchObject({ phase: 'paused', verified: 1, failure: 'quota' });
    expect(await engine.status()).toMatchObject({
      phase: 'objects-ready',
      verified: 1,
      failure: 'quota',
    });
    expect(await options.db.restoreCommits.count()).toBe(0);
    const raw = recorder.getDiagnosticReport();
    const { events } = DiagnosticReportSchema.parse(JSON.parse(raw));
    expect(events).toContainEqual(
      expect.objectContaining({
        phase: 'result',
        outcome: 'error',
        code: 'quota-exceeded',
        irreversible: 'partial',
        writtenPdfCount: 1,
        skippedPdfCount: 0,
      }),
    );
    expect(raw).not.toContain('private storage details');
    expect(raw).not.toContain(pendingToken(paused));
    const published = await engine.resume();
    expect(published).toMatchObject({ phase: 'published', written: 1 });
    expect(published.failure).toBeUndefined();
  });

  it('counts audio as file work but not PDF writes or reuse, and reexports its actual bytes', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    const { file, hashes } = await backup([a], { audioOnly: true });
    const counts = {
      phase: 'published',
      total: 1,
      verified: 1,
      written: 0,
      reused: 0,
      pdfTotal: 0,
      pdfVerified: 0,
    };
    expect(await engine.startDirect(file, 'onboarding')).toMatchObject(counts);
    expect(await engine.startDirect(file, 'onboarding')).toMatchObject(counts);
    expect(await options.db.restoreReceipts.toArray()).toEqual([
      expect.objectContaining({ disposition: 'reused' }),
    ]);
    const result = await exportBundle({
      scope: 'full',
      includeBlobs: true,
      db: options.db,
      blobStore: new AutoBlobStore(options.db),
    });
    expect(result.data).toBeInstanceOf(Uint8Array);
    if (typeof result.data === 'string') throw new Error('Expected ZIP bytes');
    expect(unzipSync(result.data)[`blobs/${hashes[0]}.bin`]).toEqual(a);
  });

  it('checks local presence from accepted metadata without reading staged payload bytes', async () => {
    const options = storage();
    const engine = createProductionBundleRestore(options);
    const first = await backup([a], { exportedAt: 10 });
    await engine.startDirect(first.file, 'onboarding');

    const getChunk = vi.spyOn(options.db.blobChunks, 'get');
    const manifestOnly = await backup([a], { exportedAt: 10, omitBlobs: true });
    const preview = await engine.inspect(manifestOnly.file, 'library-import');
    expect(preview.inspection).toMatchObject({
      matchedLocalPdfCount: 1,
      missingLocalPdfFilenames: [],
      embeddedBlobCount: 0,
    });
    expect(getChunk).not.toHaveBeenCalled();

    const restored = await engine.start(preview);
    expect(restored).toMatchObject({
      phase: 'published',
      total: 1,
      verified: 0,
      written: 0,
      reused: 0,
      missing: 0,
    });
    expect(await options.db.restoreReceipts.toArray()).toEqual([
      expect.objectContaining({
        hash: first.hashes[0],
        disposition: 'present',
      }),
    ]);
  });
});
