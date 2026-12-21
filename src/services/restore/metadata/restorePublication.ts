import type { Table } from 'dexie';
import { startTransferTrace, type TransferTrace } from '../../../diagnostics/transferTrace';
import type { AppSettings } from '../../../model/types';
import {
  type BlobSelection,
  type HipFolioDb,
  type LibraryTables,
  libraryBank,
  RESTORE_RECEIPT_SCHEMA_VERSION,
  type RestoreJournalRecord,
  RestoreJournalStateSchema,
  type RestoreReceipt,
  RestoreReceiptSchema,
  readLibraryControl,
  readResetEpoch,
} from '../../../storage/db';
import {
  type LibraryControl,
  LibraryControlSchema,
  type RestoreCommit,
  RestoreCommitSchema,
  type RestoreStage,
  RestoreStageSchema,
} from '../../../storage/libraryPublicationSchema';
import { withLibrary } from '../../../storage/libraryRepository';
import { isRestoreHash, type RestoreJournal, type RestoreJournalState } from '../restoreJournal';
import type { RestoreRecovery } from '../restoreRecovery';
import {
  BUNDLE_MERGE_PLAN_VERSION,
  type BundleMergeSnapshot,
  planBundleMerge,
} from './bundleMergePlan';

const MAX_ROWS = 250;
const TARGET_BYTES = 512 * 1024;
const MAX_PLANS = 3;
// Bump the layout component if the order, contents, or prefix units change.
const STAGE_VERSION = BUNDLE_MERGE_PLAN_VERSION * 100 + 1;
const TABLES = [
  'projects',
  'books',
  'pdfFiles',
  'songs',
  'charts',
  'setlists',
  'audioTracks',
  'annotations',
  'settings',
  'blobCatalog',
] as const satisfies readonly (keyof LibraryTables)[];

export type { RestoreCommit } from '../../../storage/libraryPublicationSchema';

export interface RestorePublicationProgress {
  phase: 'staging' | 'committing' | 'published';
  next: number;
  total: number;
}

interface PublicationOptions {
  db: HipFolioDb;
  /** Immutable session payload read from this execution's journal. */
  row: RestoreJournalRecord;
  /** Validated, currently usable receipts for the objects-ready session under the blob lock. */
  receipts: readonly RestoreReceipt[];
  journal: RestoreJournal;
  execution: RestoreRecovery;
  onProgress?: (progress: RestorePublicationProgress) => void;
  /** Optional correlated transfer trace for the whole restore operation. */
  trace?: TransferTrace;
}

/** Historical commit lookup; publication also checks the current journal owner and fence. */
export async function readRestoreCommit(
  db: HipFolioDb,
  ownerId: string,
): Promise<RestoreCommit | undefined> {
  const row = await db.restoreCommits.get(ownerId);
  if (row === undefined) return undefined;
  const commit = RestoreCommitSchema.parse(row);
  if (commit.ownerId !== ownerId) throw new Error('Restore commit owner mismatch');
  return commit;
}

/** Small, coherent publication lookup. Caller includes control, journal and commits in its read transaction. */
export async function readRestorePublicationHeader(db: HipFolioDb, state: RestoreJournalState) {
  const commit = await readRestoreCommit(db, state.ownerId);
  if (state.phase !== 'published') {
    if (commit) throw new Error('Restore commit does not match journal state');
    return undefined;
  }
  const control = await readLibraryControl(db);
  if (
    !commit ||
    commit.fence !== state.fence ||
    control.bank !== commit.bank ||
    control.revision < commit.revision
  ) {
    throw new Error('Restore commit does not match published session');
  }
  return { commit, resetEpoch: await readResetEpoch(db) };
}

function receiptPlan(
  row: RestoreJournalRecord,
  receipts: readonly RestoreReceipt[],
  journal: RestoreJournal,
) {
  const work = new Map(journal.workItems(row.ownerId).map(({ hash, size }) => [hash, size]));
  const selected = new Map<string, RestoreReceipt>();
  const catalog: BlobSelection[] = [];
  for (const input of receipts) {
    const receipt = RestoreReceiptSchema.parse({
      schemaVersion: RESTORE_RECEIPT_SCHEMA_VERSION,
      ...input,
    });
    if (
      receipt.ownerId !== row.ownerId ||
      work.get(receipt.hash) !== receipt.expectedSize ||
      selected.has(receipt.hash)
    )
      throw new Error('Restore receipt does not match publication work');
    selected.set(receipt.hash, receipt);
    if (receipt.disposition === 'written' || receipt.disposition === 'reused')
      catalog.push(receipt.locator);
  }
  if (selected.size !== work.size) throw new Error('Restore publication receipts are incomplete');
  // Count incoming PdfFile references, not unique work hashes or unembedded bytes.
  // Presence-only receipts keep metadata-only semantics without minting a locator.
  let missing = 0;
  for (const { id } of row.manifest.pdfFiles) {
    const lower = id.toLowerCase();
    const receipt = selected.get(isRestoreHash(lower) ? lower : id);
    if (!receipt) throw new Error('Restore receipt does not match publication work');
    if (receipt.disposition === 'missing') missing++;
  }
  return { catalog, missing };
}

function overlay<T>(base: readonly T[], changes: readonly T[], key: (row: T) => string): T[] {
  const rows = new Map(base.map((row) => [key(row), row]));
  for (const row of changes) rows.set(key(row), row);
  // Use IDB's string key order, not the browser locale.
  return [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);
}

interface WriteBatch {
  table: (typeof TABLES)[number];
  end: number;
  apply(): Promise<unknown>;
}

function buildWrites(
  tables: LibraryTables,
  snapshot: BundleMergeSnapshot & { catalog: BlobSelection[]; settingsRows: AppSettings[] },
  row: RestoreJournalRecord,
  catalog: BlobSelection[],
  execution: RestoreRecovery,
) {
  const merge = planBundleMerge(row.manifest, snapshot);
  const batches = new Map<number, WriteBatch>();
  let total = 0;
  const encoder = new TextEncoder();
  function add<T>(name: WriteBatch['table'], table: Table<T, string>, values: T[]) {
    let pending: T[] = [];
    let bytes = 0;
    function flush() {
      if (!pending.length) return;
      const rows = pending;
      batches.set(total, {
        table: name,
        end: total + rows.length,
        apply: () => table.bulkPut(rows),
      });
      total += rows.length;
      pending = [];
      bytes = 0;
      execution.check();
    }
    for (const value of values) {
      // Serialized size is a batching estimate, not the engine's physical I/O size.
      const size = encoder.encode(JSON.stringify(value)).byteLength;
      if (pending.length === MAX_ROWS || bytes + size > TARGET_BYTES) flush();
      pending.push(value);
      bytes += size;
      if (size > TARGET_BYTES) flush(); // A valid oversized row must be written alone.
    }
    flush();
  }
  const id = (value: { id: string }) => value.id;
  add('projects', tables.projects, overlay(snapshot.projects, merge.projects, id));
  add('books', tables.books, overlay(snapshot.books, merge.books, id));
  add('pdfFiles', tables.pdfFiles, overlay(snapshot.pdfFiles, merge.pdfFiles, id));
  add('songs', tables.songs, overlay(snapshot.songs, merge.songs, id));
  add('charts', tables.charts, overlay(snapshot.charts, merge.charts, id));
  add('setlists', tables.setlists, overlay(snapshot.setlists, merge.setlists, id));
  add('audioTracks', tables.audioTracks, overlay(snapshot.audioTracks, merge.audioTracks, id));
  add('annotations', tables.annotations, overlay(snapshot.annotations, merge.annotations, id));
  add(
    'settings',
    tables.settings,
    overlay(snapshot.settingsRows, merge.settings ? [merge.settings] : [], id),
  );
  add(
    'blobCatalog',
    tables.blobCatalog,
    overlay(snapshot.catalog, catalog, (value) => value.hash),
  );
  return { batches, total };
}

class LibraryRevisionChanged extends Error {}

/** Caller holds the shared blob mutation lock for this entire operation, including retries. */
export async function publishRestore(options: PublicationOptions): Promise<RestoreCommit> {
  const trace = options.trace ?? startTransferTrace('import');
  let phase: 'metadata-batch' | 'commit' = 'metadata-batch';
  let next = 0;
  trace.event(phase, 'started');
  try {
    return await stageAndPublish({
      ...options,
      onProgress(progress) {
        next = progress.next;
        if (progress.phase === 'committing' && phase === 'metadata-batch') {
          trace.event(phase, 'ok', { count: next });
          phase = 'commit';
          trace.event(phase, 'started', { count: next });
        } else if (progress.phase === 'published') {
          trace.event('commit', 'ok', { count: next, irreversible: 'committed' });
        }
        options.onProgress?.(progress);
      },
    });
  } catch (error) {
    // Do not infer rollback from an unacknowledged transaction or attach raw errors.
    trace.event(phase, 'error', { count: next });
    throw error;
  }
}

async function stageAndPublish({
  db,
  row,
  receipts,
  journal,
  execution,
  onProgress,
}: PublicationOptions): Promise<RestoreCommit> {
  const { ownerId } = row;
  const { libraryControl, restoreJournal, restoreStage, restoreCommits } = db;
  const smallTables = [libraryControl, restoreJournal, restoreStage];
  const notify = (
    phase: RestorePublicationProgress['phase'],
    { next, total }: Pick<RestoreStage, 'next' | 'total'>,
  ) => {
    try {
      onProgress?.({ phase, next, total });
    } catch {
      // Progress observers cannot affect publication or its durable result.
    }
  };
  async function reconcile(control: Readonly<LibraryControl>) {
    const state = await journal.assertPublicationOwner(ownerId);
    const commit = await readRestoreCommit(db, ownerId);
    execution.check();
    if (commit) {
      if (
        state.phase !== 'published' ||
        commit.fence !== state.fence ||
        control.bank !== commit.bank ||
        control.revision < commit.revision
      ) {
        throw new Error('Restore commit does not match published session');
      }
      return { commit } as const;
    }
    if (state.phase !== 'objects-ready') throw new Error('Restore is not ready for publication');
    return { state } as const;
  }

  for (let attempt = 0; attempt < MAX_PLANS; attempt++) {
    const base = await execution.retry(db, () =>
      withLibrary(
        db,
        'r',
        TABLES,
        async (tables, control) => {
          const resolved = await reconcile(control);
          if (resolved.commit) return { commit: resolved.commit } as const;
          // Read in dependency order, without issuing simultaneous full-table reads.
          // toArray follows primary-key order, including the planner's tie breaks.
          async function read<T>(table: Table<T, string>): Promise<T[]> {
            execution.check();
            const rows = await table.toArray();
            execution.heartbeat();
            return rows;
          }
          const projects = await read(tables.projects);
          const books = await read(tables.books);
          const pdfFiles = await read(tables.pdfFiles);
          const songs = await read(tables.songs);
          const charts = await read(tables.charts);
          const setlists = await read(tables.setlists);
          const audioTracks = await read(tables.audioTracks);
          const annotations = await read(tables.annotations);
          const settingsRows = await read(tables.settings);
          const catalog = await read(tables.blobCatalog);
          return {
            control,
            fence: resolved.state.fence,
            snapshot: {
              projects,
              books,
              pdfFiles,
              songs,
              charts,
              setlists,
              audioTracks,
              annotations,
              settings: settingsRows.find(({ id }) => id === 'app'),
              settingsRows,
              catalog,
            },
          } as const;
        },
        [restoreJournal, restoreCommits],
      ),
    );
    if (base.commit) {
      notify('published', { next: 0, total: 0 });
      return base.commit;
    }
    const { bank: activeBank, revision: baseRevision } = base.control;
    const bank = activeBank === 'A' ? 'B' : 'A';
    const tables = libraryBank(db, bank);
    const physical = TABLES.map((name) => tables[name]);
    const planned = receiptPlan(row, receipts, journal);
    const writes = buildWrites(tables, base.snapshot, row, planned.catalog, execution);
    execution.check();
    const expected = {
      id: 'stage',
      ownerId,
      fence: base.fence,
      bank,
      baseRevision,
      version: STAGE_VERSION,
    } as const;
    const matches = (stage: RestoreStage) =>
      stage.ownerId === ownerId &&
      stage.fence === expected.fence &&
      stage.bank === bank &&
      stage.baseRevision === expected.baseRevision &&
      stage.version === expected.version;
    function assertBase(control: Readonly<LibraryControl>) {
      if (control.revision !== baseRevision || control.bank !== activeBank)
        throw new LibraryRevisionChanged();
    }
    async function assertStagingOwner() {
      const state = await journal.assertPublicationOwner(ownerId);
      if (state.phase !== 'objects-ready' || state.fence !== expected.fence)
        throw new Error('Restore publication owner changed');
      assertBase(await readLibraryControl(db));
      execution.check();
    }
    async function readStage() {
      const stage = await restoreStage.get('stage');
      execution.check();
      return stage === undefined ? undefined : RestoreStageSchema.parse(stage);
    }
    function confirmStage(stage: RestoreStage | undefined, total: number) {
      if (!stage || !matches(stage) || stage.total !== total)
        throw new Error('Restore stage changed');
      return stage;
    }

    try {
      const initial = await execution.retry(db, () =>
        db.transaction('rw', [...smallTables, ...physical], async () => {
          await assertStagingOwner();
          const existing = await readStage();
          if (existing && matches(existing)) {
            // A receipt mutation must invalidate this prefix in the same transaction.
            if (existing.total < writes.total) throw new Error('Invalid restore stage length');
            return existing;
          }
          const counts = await Promise.all(physical.map((table) => table.count()));
          const stage = RestoreStageSchema.parse({
            ...expected,
            next: 0,
            total: counts.reduce((a, b) => a + b, writes.total),
          });
          execution.check();
          await restoreStage.put(stage);
          execution.check();
          return stage;
        }),
      );
      // The prefix first consumes the original inactive rows, then the planned puts.
      // On resume the clear length can be derived without materializing deleted keys.
      const clearLength = initial.total - writes.total;
      let cursor = initial;
      notify('staging', cursor);
      while (cursor.next < cursor.total) {
        const before = cursor.next;
        const batch = before < clearLength ? undefined : writes.batches.get(before - clearLength);
        if (!batch && before >= clearLength) throw new Error('Invalid restore stage prefix');
        const scope = batch ? [tables[batch.table]] : physical;
        cursor = await execution.retry(db, () =>
          db.transaction('rw', [...smallTables, ...scope], async () => {
            await assertStagingOwner();
            const stage = confirmStage(await readStage(), initial.total);
            if (stage.next > before) return stage; // The previous bounded batch committed despite a lost acknowledgement.
            if (stage.next !== before) throw new Error('Restore stage moved backward');
            let next: number;
            if (batch) {
              await batch.apply();
              next = clearLength + batch.end;
            } else {
              next = before;
              for (const table of physical) {
                const candidates = await table.toCollection().limit(MAX_ROWS).primaryKeys();
                if (!candidates.length) continue;
                const keys: string[] = [];
                let bytes = 0;
                for (const key of candidates) {
                  // UTF-16 key size estimate; as with puts an oversized item is alone.
                  const size = 2 * key.length;
                  if (keys.length && bytes + size > TARGET_BYTES) break;
                  keys.push(key);
                  bytes += size;
                }
                next += keys.length;
                if (next > clearLength) throw new Error('Invalid restore stage clear prefix');
                execution.check();
                await table.bulkDelete(keys);
                break;
              }
              if (next === before) throw new Error('Incomplete restore stage clear prefix');
            }
            execution.check();
            await restoreStage.put({ ...stage, next });
            execution.check();
            return { ...stage, next };
          }),
        );
        notify('staging', cursor);
      }

      notify('committing', cursor);
      const commit = await execution.retry(db, () =>
        db.transaction('rw', [...smallTables, restoreCommits], async () => {
          const control = await readLibraryControl(db);
          const resolved = await reconcile(control);
          if (resolved.commit) return resolved.commit;
          if (resolved.state.fence !== expected.fence)
            throw new Error('Restore publication owner changed');
          assertBase(control);
          const stage = confirmStage(await readStage(), initial.total);
          if (stage.next !== stage.total) throw new Error('Restore stage is incomplete');
          const nextControl = LibraryControlSchema.parse({
            ...control,
            bank,
            revision: control.revision + 1,
          });
          const result = RestoreCommitSchema.parse({
            ownerId,
            fence: resolved.state.fence,
            bank,
            revision: nextControl.revision,
            missing: planned.missing,
          });
          execution.check();
          await restoreCommits.add(result);
          execution.check();
          await libraryControl.put(nextControl);
          execution.check();
          await restoreJournal.put(
            RestoreJournalStateSchema.parse({ ...resolved.state, phase: 'published' }),
          );
          execution.check();
          await restoreStage.delete('stage');
          execution.check();
          return result;
        }),
      );
      notify('published', cursor);
      return commit;
    } catch (error) {
      if (!(error instanceof LibraryRevisionChanged)) throw error;
    }
  }
  throw new Error('Library kept changing during restore publication');
}
