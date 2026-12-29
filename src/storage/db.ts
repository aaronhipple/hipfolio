import Dexie, { type DBCore, type Middleware, type Table } from 'dexie';
import * as z from 'zod/mini';
import { isSameSupportedAnnotation, isSupportedPageAnnotation } from '../model/annotationPayloads';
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
import type {
  AppSettings,
  AudioTrack,
  Book,
  Chart,
  InstrumentTransposition,
  PageAnnotation,
  PdfFile,
  PortableBundleV1,
  Project,
  Setlist,
  Song,
} from '../model/types';
import { beginWriteActivity } from '../state/writeActivity';
import {
  type LibraryControl,
  LibraryControlSchema,
  type RestoreCommit,
  type RestoreStage,
} from './libraryPublicationSchema';
import { withLibrary } from './libraryRepository';

const libraryEntityStores = {
  books: 'id, title, *projectIds, updatedAt',
  pdfFiles: 'id, filename, bookId, writtenFor, *projectIds, createdAt',
  songs: 'id, normalizedTitle, title, *tags, updatedAt',
  charts: 'id, songId, bookId, pdfId, *projectIds, *supersededPdfHashes, *tags, updatedAt',
  projects: 'id, name',
  setlists: 'id, projectId, name, updatedAt',
  audioTracks: 'id, songId, chartId, *projectIds, createdAt',
  annotations: 'id, chartId, pageIndex, [chartId+pageIndex], updatedAt',
  settings: 'id',
} as const;
const blobCatalogStore = 'hash, objectId';
const libraryStores = { ...libraryEntityStores, blobCatalog: blobCatalogStore };

type LibraryEntityName = keyof typeof libraryEntityStores;
export type LibraryTableName = keyof typeof libraryStores;
export type LibraryTables = Pick<HipFolioDb, LibraryTableName>;
export type LibraryBank = LibraryControl['bank'];

export const libraryEntityNames = Object.keys(libraryEntityStores) as LibraryEntityName[];
const libraryTableNames = [...libraryEntityNames, 'blobCatalog'] as const;
const libraryBankBStores = Object.fromEntries(
  libraryTableNames.map((name) => [`${name}B`, libraryStores[name]]),
);

/** Internal tables; never part of a portable bundle. */
export const libraryInfrastructureTables = [
  ...libraryTableNames.map((name) => `${name}B` as const),
  'libraryControl',
  'restoreStage',
  'restoreCommits',
] as const;

/** Raw bank access is for publication and storage maintenance, not ordinary callers. */
export function libraryBank(targetDb: HipFolioDb, bank: LibraryBank): LibraryTables {
  return Object.fromEntries(
    libraryTableNames.map((name) => [
      name,
      bank === 'A' ? targetDb[name] : targetDb.table(`${name}B`),
    ]),
  ) as LibraryTables;
}

export async function readLibraryControl(targetDb: HipFolioDb): Promise<LibraryControl> {
  const row = await targetDb.libraryControl.get('library');
  // Absent on new installations and upgrades: the original tables are bank A.
  return row === undefined
    ? { id: 'library', bank: 'A', revision: 0 }
    : LibraryControlSchema.parse(row);
}

export interface IdbBlobRecord {
  hash: string;
  bytes: Uint8Array;
}

/** Internal storage infrastructure; cleared on reset, never exported. */
export const blobStorageTables = [
  'blobCatalog',
  'restoreObjects',
  'blobChunks',
  'restoreJournal',
  'restoreReceipts',
] as const;

/**
 * Singleton control table holding only reset fencing metadata. It is
 * intentionally retained (and its epoch advanced) across a factory reset so
 * in-flight imports cannot publish stale metadata after another context resets
 * the database. It is never part of portable exports.
 */
export const controlTables = ['control'] as const;
export const RESET_CONTROL_ID = 'reset';

export interface ControlRecord {
  id: typeof RESET_CONTROL_ID;
  /** Monotonic cross-context reset fence; incremented transactionally. */
  epoch: number;
}

/**
 * Reads the durable reset epoch from the supplied database connection. Missing
 * rows on a fresh database represent epoch 0. Callers must await this before
 * treating a metadata publication as fenced.
 */
export async function readResetEpoch(targetDb: HipFolioDb = db): Promise<number> {
  const record = await targetDb.control.get(RESET_CONTROL_ID);
  if (!record) return 0;
  if (!Number.isSafeInteger(record.epoch) || record.epoch < 0) {
    throw new Error('Invalid reset control epoch');
  }
  return record.epoch;
}

/**
 * Advances the durable reset epoch transactionally so reset fencing works
 * across tabs/workers/Dexie connections, not just module memory. Must be
 * called outside an active Dexie transaction (reset callers already hold the
 * shared blob mutation lock).
 */
export async function advanceResetEpoch(targetDb: HipFolioDb = db): Promise<number> {
  return await targetDb.transaction('rw', targetDb.control, async () => {
    const current = await targetDb.control.get(RESET_CONTROL_ID);
    const epoch = current?.epoch ?? 0;
    if (!Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(epoch + 1)) {
      throw new Error('Invalid reset control epoch');
    }
    const next = epoch + 1;
    await targetDb.control.put({ id: RESET_CONTROL_ID, epoch: next });
    return next;
  });
}

/** Rejects work whose captured durable epoch no longer matches targetDb. */
export async function assertResetEpoch(expected: number, targetDb: HipFolioDb = db): Promise<void> {
  const current = await readResetEpoch(targetDb);
  if (current !== expected) {
    throw new Error('Local data was reset during the operation');
  }
}

export type BlobSelection =
  | { hash: string; kind: 'legacy-opfs' | 'legacy-idb' }
  | { hash: string; kind: 'private'; objectId: string };

export interface RestoreObjectRecord {
  id: string;
  ownerId?: string;
  hash: string;
  size: number;
  backend: 'opfs' | 'idb';
  // `source-validated` is a receipt from the archive runner BEFORE physical seal.
  state: 'allocated' | 'source-validated' | 'sealed' | 'verified';
  chunkCount?: number;
}

export interface RestoreBackupIdentity {
  version: 1;
  size: number;
  manifestSha256: string;
  descriptorsSha256: string;
}

export const RESTORE_JOURNAL_KEY = 'active';
export const RESTORE_JOURNAL_STATE_KEY = 'state';
export const RESTORE_JOURNAL_SCHEMA_VERSION = 1 as const;
export const RESTORE_RECEIPT_SCHEMA_VERSION = 1 as const;

interface RestoreJournalPayload {
  /** Schema version is optional on inputs and always persisted by RestoreJournal. */
  schemaVersion?: typeof RESTORE_JOURNAL_SCHEMA_VERSION;
  key: typeof RESTORE_JOURNAL_KEY;
  ownerId: string;
  identity: RestoreBackupIdentity;
  manifest: PortableBundleV1;
  embedded: Array<{ hash: string; size: number }>;
}

export interface RestoreJournalRecord extends RestoreJournalPayload {
  phase: 'prepared' | 'paused' | 'needs-source' | 'objects-ready' | 'published';
}

interface RestoreJournalState {
  schemaVersion: typeof RESTORE_JOURNAL_SCHEMA_VERSION;
  key: typeof RESTORE_JOURNAL_STATE_KEY;
  ownerId: string;
  fence: string;
  phase: RestoreJournalRecord['phase'];
}

export type RestoreReceipt = {
  /** Schema version is optional on inputs and always persisted by RestoreJournal. */
  schemaVersion?: typeof RESTORE_RECEIPT_SCHEMA_VERSION;
  ownerId: string;
  hash: string;
  expectedSize: number | null;
} & (
  | { disposition: 'written' | 'reused'; locator: BlobSelection; provenSize: number }
  | { disposition: 'present' | 'missing' }
);

const RestoreHashSchema = z.string().check(z.regex(/^[a-f0-9]{64}$/));
const RestoreOwnerIdSchema = z.string().check(z.minLength(1), z.maxLength(512));
const RestoreObjectIdSchema = z
  .string()
  .check(z.regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/));
const RestoreSizeSchema = z.int().check(z.positive());

const RestoreBlobSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    hash: RestoreHashSchema,
    kind: z.literal('private'),
    objectId: RestoreObjectIdSchema,
  }),
  z.strictObject({ hash: RestoreHashSchema, kind: z.literal('legacy-opfs') }),
  z.strictObject({ hash: RestoreHashSchema, kind: z.literal('legacy-idb') }),
]);

const RestoreReceiptBaseShape = {
  schemaVersion: z.literal(RESTORE_RECEIPT_SCHEMA_VERSION),
  ownerId: RestoreOwnerIdSchema,
  hash: RestoreHashSchema,
  expectedSize: z.union([z.null(), RestoreSizeSchema]),
};

export const RestoreReceiptSchema = z
  .discriminatedUnion('disposition', [
    z.strictObject({ ...RestoreReceiptBaseShape, disposition: z.literal('present') }),
    // Legacy manifest PDF IDs are valid only as missing, never as blob hashes.
    z.strictObject({
      ...RestoreReceiptBaseShape,
      hash: z.string(),
      disposition: z.literal('missing'),
    }),
    z.strictObject({
      ...RestoreReceiptBaseShape,
      disposition: z.literal('written'),
      locator: RestoreBlobSelectionSchema,
      provenSize: RestoreSizeSchema,
    }),
    z.strictObject({
      ...RestoreReceiptBaseShape,
      disposition: z.literal('reused'),
      locator: RestoreBlobSelectionSchema,
      provenSize: RestoreSizeSchema,
    }),
  ])
  .check(
    z.refine((receipt) => {
      if (receipt.disposition === 'present' || receipt.disposition === 'missing') {
        return receipt.expectedSize === null;
      }
      return (
        (receipt.expectedSize === receipt.provenSize ||
          (receipt.disposition === 'reused' && receipt.expectedSize === null)) &&
        receipt.locator.hash === receipt.hash &&
        (receipt.disposition !== 'written' || receipt.locator.kind === 'private')
      );
    }, 'invalid-restore-receipt'),
  );

const RestoreBackupIdentitySchema = z.strictObject({
  version: z.literal(1),
  size: RestoreSizeSchema,
  manifestSha256: RestoreHashSchema,
  descriptorsSha256: RestoreHashSchema,
});

const RestoreEmbeddedSchema = z.strictObject({
  hash: RestoreHashSchema,
  size: RestoreSizeSchema,
});

export const RestoreJournalPhaseSchema = z.enum([
  'prepared',
  'paused',
  'needs-source',
  'objects-ready',
  'published',
]);

const RestoreJournalPayloadShape = {
  schemaVersion: z.literal(RESTORE_JOURNAL_SCHEMA_VERSION),
  key: z.literal(RESTORE_JOURNAL_KEY),
  ownerId: RestoreOwnerIdSchema,
  identity: RestoreBackupIdentitySchema,
  manifest: PortableBundleV1Schema,
  embedded: z.array(RestoreEmbeddedSchema),
};

export const RestoreJournalPayloadSchema = z.strictObject(RestoreJournalPayloadShape).check(
  z.refine((row) => {
    const hashes = new Set<string>();
    for (const { hash } of row.embedded) {
      if (hashes.has(hash)) return false;
      hashes.add(hash);
    }
    return true;
  }, 'invalid-restore-journal'),
);

export const RestoreJournalStateSchema = z.strictObject({
  schemaVersion: z.literal(RESTORE_JOURNAL_SCHEMA_VERSION),
  key: z.literal(RESTORE_JOURNAL_STATE_KEY),
  ownerId: RestoreOwnerIdSchema,
  fence: RestoreObjectIdSchema,
  phase: RestoreJournalPhaseSchema,
});

export interface RestoreBlobChunk {
  objectId: string;
  index: number;
  offset: number;
  data: Blob;
}

function createDbWriteActivityMiddleware(): Middleware<DBCore> {
  return {
    stack: 'dbcore',
    name: 'HipFolioWriteActivity',
    create(down) {
      const activeTransactions = new WeakMap<object, () => void>();
      return {
        ...down,
        table(tableName: string) {
          const downTable = down.table(tableName);
          return {
            ...downTable,
            mutate(req) {
              const transKey = req.trans as object;
              let release = activeTransactions.get(transKey);
              if (!release) {
                release = beginWriteActivity();
                const trans = req.trans as unknown as {
                  addEventListener?: (type: string, listener: () => void) => void;
                  removeEventListener?: (type: string, listener: () => void) => void;
                };
                const onDone = () => {
                  trans.removeEventListener?.('complete', onDone);
                  trans.removeEventListener?.('abort', onDone);
                  const current = activeTransactions.get(transKey);
                  if (current) {
                    activeTransactions.delete(transKey);
                    current();
                  }
                };
                activeTransactions.set(transKey, release);
                trans.addEventListener?.('complete', onDone);
                trans.addEventListener?.('abort', onDone);
              }
              try {
                return downTable.mutate(req);
              } catch (error) {
                const current = activeTransactions.get(transKey);
                if (current) {
                  activeTransactions.delete(transKey);
                  current();
                }
                throw error;
              }
            },
          };
        },
      };
    },
  };
}

export class HipFolioDb extends Dexie {
  private opening?: ReturnType<Dexie['open']>;
  private metadataReopen?: ReturnType<Dexie['open']>;

  // Track explicit and Dexie auto-opens alike. Recovery must not close a handle
  // while an earlier open is pending (even if isOpen() is true during upgrade).
  override open(): ReturnType<Dexie['open']> {
    if (this.opening) return this.opening;
    const opening = super.open();
    this.opening = opening;
    const clear = () => {
      if (this.opening === opening) this.opening = undefined;
    };
    void opening.then(clear, clear);
    return opening;
  }

  override close(options?: Parameters<Dexie['close']>[0]): void {
    // Hydration's own close/open can race recovery. While this request is
    // pending, a cancelling close would hide it from subsequent open callers.
    // Still allow Dexie's non-cancelling versionchange/onclose handling.
    if (this.metadataReopen && (options === undefined || options.disableAutoOpen)) return;
    super.close(options);
  }

  reopenForMetadataRecovery(): ReturnType<Dexie['open']> {
    if (this.metadataReopen) return this.metadataReopen;
    // Join an auto-open if one is already running. Otherwise there is no
    // await between close and open; preserve normal auto-open policy.
    if (!this.opening) this.close({ disableAutoOpen: false });
    const opening = this.opening ?? this.open();
    this.metadataReopen = opening;
    const clear = () => {
      if (this.metadataReopen === opening) this.metadataReopen = undefined;
    };
    void opening.then(clear, clear);
    return opening;
  }

  books!: Table<Book, string>;
  pdfFiles!: Table<PdfFile, string>;
  songs!: Table<Song, string>;
  charts!: Table<Chart, string>;
  projects!: Table<Project, string>;
  setlists!: Table<Setlist, string>;
  audioTracks!: Table<AudioTrack, string>;
  annotations!: Table<PageAnnotation, string>;
  settings!: Table<AppSettings, string>;
  blobs!: Table<IdbBlobRecord, string>;
  blobCatalog!: Table<BlobSelection, string>;
  restoreObjects!: Table<RestoreObjectRecord, string>;
  blobChunks!: Table<RestoreBlobChunk, [string, number]>;
  control!: Table<ControlRecord, string>;
  restoreJournal!: Table<
    RestoreJournalPayload | RestoreJournalState,
    typeof RESTORE_JOURNAL_KEY | typeof RESTORE_JOURNAL_STATE_KEY
  >;
  restoreReceipts!: Table<RestoreReceipt, [string, string]>;
  libraryControl!: Table<LibraryControl, 'library'>;
  restoreStage!: Table<RestoreStage, 'stage'>;
  restoreCommits!: Table<RestoreCommit, string>;

  constructor(dbName = 'HipFolioDb') {
    super(dbName);
    this.use(createDbWriteActivityMiddleware());
    this.version(1).stores({
      ...libraryEntityStores,
      blobs: 'hash',
    });
    // Existing metadata and canonical blobs stay in place; absence of a catalog
    // entry preserves legacy lookup. No eager copying or integrity assumptions.
    this.version(2).stores({
      blobCatalog: blobCatalogStore,
      restoreObjects: 'id, ownerId',
      blobChunks: '[objectId+index], objectId',
      control: 'id',
    });
    this.version(3).stores({
      restoreObjects: 'id, ownerId, [ownerId+hash]',
      // Immutable payload and small owner/phase state share a reset/transaction boundary.
      restoreJournal: 'key',
      // Garbage collection can check private receipt locators without scanning receipts.
      restoreReceipts: '[ownerId+hash], ownerId, locator.objectId',
    });
    this.version(4).stores({
      ...libraryBankBStores,
      libraryControl: 'id',
      restoreStage: 'id',
      restoreCommits: 'ownerId',
    });
  }
}

export function createDb(name?: string): HipFolioDb {
  return new HipFolioDb(name);
}

export const db = createDb();

export async function putBook(
  book: z.input<typeof BookSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = BookSchema.parse(book);
  return await withLibrary(targetDb, 'rw', ['books'], ({ books }) => books.put(validated));
}

export async function putPdfFile(
  pdfFile: z.input<typeof PdfFileSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = PdfFileSchema.parse(pdfFile);
  return await withLibrary(targetDb, 'rw', ['pdfFiles'], ({ pdfFiles }) => pdfFiles.put(validated));
}

export async function putSong(
  song: z.input<typeof SongSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = SongSchema.parse(song);
  return await withLibrary(targetDb, 'rw', ['songs'], ({ songs }) => songs.put(validated));
}

export async function putChart(
  chart: z.input<typeof ChartSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = ChartSchema.parse(chart);
  return await withLibrary(targetDb, 'rw', ['charts'], ({ charts }) => charts.put(validated));
}

export async function putProject(
  project: z.input<typeof ProjectSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = ProjectSchema.parse(project);
  return await withLibrary(targetDb, 'rw', ['projects'], ({ projects }) => projects.put(validated));
}

export async function putSetlist(
  setlist: z.input<typeof SetlistSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = SetlistSchema.parse(setlist);
  return await withLibrary(targetDb, 'rw', ['setlists'], ({ setlists }) => setlists.put(validated));
}

export async function putAudioTrack(
  audioTrack: z.input<typeof AudioTrackSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = AudioTrackSchema.parse(audioTrack);
  return await withLibrary(targetDb, 'rw', ['audioTracks'], ({ audioTracks }) =>
    audioTracks.put(validated),
  );
}

export async function putAnnotation(
  annotation: z.input<typeof PageAnnotationSchema>,
  targetDb: HipFolioDb = db,
  expectedResetEpoch?: number,
): Promise<string> {
  const validated = validateStageAnnotation(annotation);
  return await withLibrary(
    targetDb,
    'rw',
    ['annotations', 'charts'],
    async ({ annotations, charts }) => {
      if (expectedResetEpoch !== undefined) {
        await assertResetEpoch(expectedResetEpoch, targetDb);
      }
      const chart = await charts.get(validated.chartId);
      if (!chart) {
        throw new Error(`Chart not found for annotation: ${validated.chartId}`);
      }
      return annotations.put(validated);
    },
    expectedResetEpoch === undefined ? [] : [targetDb.control],
  );
}

function validateStageAnnotation(annotation: z.input<typeof PageAnnotationSchema>) {
  const validated = PageAnnotationSchema.parse(annotation);
  if (!isSupportedPageAnnotation(validated)) {
    throw new Error('Invalid page annotation: expected a supported v1 payload');
  }
  return validated;
}

export async function addStageAnnotation(
  annotation: z.input<typeof PageAnnotationSchema>,
  expectedResetEpoch: number,
  targetDb: HipFolioDb = db,
): Promise<string> {
  return (await restoreStageAnnotations([annotation], expectedResetEpoch, targetDb))[0];
}

// Both a new Stage mark and Undo must fail rather than replace any existing
// row (including opaque rows inserted by imports or other tabs).
export async function restoreStageAnnotations(
  records: readonly z.input<typeof PageAnnotationSchema>[],
  expectedResetEpoch: number,
  targetDb: HipFolioDb = db,
): Promise<string[]> {
  if (!records.length) return [];
  const validated = records.map(validateStageAnnotation);
  return await withLibrary(
    targetDb,
    'rw',
    ['annotations', 'charts'],
    async ({ annotations, charts }) => {
      await assertResetEpoch(expectedResetEpoch, targetDb);
      const chartIds = [...new Set(validated.map(({ chartId }) => chartId))];
      const existingCharts = await charts.bulkGet(chartIds);
      const missing = existingCharts.indexOf(undefined);
      if (missing >= 0) throw new Error(`Chart not found for annotation: ${chartIds[missing]}`);
      // Let a bulkAdd constraint error abort the entire library transaction.
      return annotations.bulkAdd(validated, { allKeys: true });
    },
    [targetDb.control],
  );
}

export async function deleteStageAnnotation(
  expected: PageAnnotation,
  expectedResetEpoch: number,
  targetDb: HipFolioDb = db,
): Promise<PageAnnotation> {
  const { records } = await deleteStageAnnotations([expected], expectedResetEpoch, targetDb);
  return records[0];
}

/** Compare the entire group before deleting any row; one stale mark rejects the sweep. */
export async function deleteStageAnnotations(
  expected: readonly PageAnnotation[],
  expectedResetEpoch: number,
  targetDb: HipFolioDb = db,
): Promise<{ records: PageAnnotation[]; revision: number }> {
  const ids = expected.map(({ id }) => id);
  if (!ids.length || new Set(ids).size !== ids.length) {
    throw new Error('Expected a non-empty group of distinct annotation IDs');
  }
  return await withLibrary(
    targetDb,
    'rw',
    ['annotations'],
    async ({ annotations }, control) => {
      await assertResetEpoch(expectedResetEpoch, targetDb);
      const stored = await annotations.bulkGet(ids);
      const records = expected.map((snapshot, i) => {
        const current = stored[i];
        if (!isSameSupportedAnnotation(snapshot, current)) {
          throw new Error('The selected annotation has changed or is no longer editable');
        }
        // Save the stored record, not a projection of its known fields.
        return current;
      });
      await annotations.bulkDelete(ids);
      return { records, revision: control.revision + 1 };
    },
    [targetDb.control],
  );
}

/** Replace editable text fields only, against the expected visible revision.
 * Edits and Undo both advance the timestamp so stale bundles cannot win a merge.
 */
export async function replaceStageTextAnnotation(
  { before, after }: { before: PageAnnotation; after: PageAnnotation },
  expectedResetEpoch: number,
  targetDb: HipFolioDb = db,
) {
  const next = validateStageAnnotation(after);
  if (
    before.kind !== 'text' ||
    next.kind !== 'text' ||
    before.id !== next.id ||
    before.chartId !== next.chartId ||
    before.pageIndex !== next.pageIndex
  ) {
    throw new Error('A text replacement must keep the same annotation identity');
  }
  return await withLibrary(
    targetDb,
    'rw',
    ['annotations', 'charts'],
    async ({ annotations, charts }) => {
      await assertResetEpoch(expectedResetEpoch, targetDb);
      const current = await annotations.get(before.id);
      if (!isSameSupportedAnnotation(before, current) || current.kind !== 'text') {
        throw new Error('The selected annotation has changed or is no longer editable');
      }
      if (!(await charts.get(current.chartId))) {
        throw new Error(`Chart not found for annotation: ${current.chartId}`);
      }
      const replacement = {
        ...current,
        updatedAt: Math.max(Date.now(), current.updatedAt + 1),
        data: {
          ...current.data,
          x: next.data.x,
          y: next.data.y,
          text: next.data.text,
          fontSize: next.data.fontSize,
        },
      };
      await annotations.put(replacement);
      return { before: current, after: replacement };
    },
    [targetDb.control],
  );
}

export async function putAppSettings(
  settings: z.input<typeof AppSettingsSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = AppSettingsSchema.parse(settings);
  return await withLibrary(targetDb, 'rw', ['settings'], ({ settings }) => settings.put(validated));
}

const VALID_TRANSPOSITIONS: ReadonlySet<InstrumentTransposition> = new Set<InstrumentTransposition>(
  ['C', 'Bb', 'Eb', 'Bass'],
);

/**
 * Idempotent, lossless migration from legacy `Chart.instrumentTranspositions` map
 * into clean sibling `Chart` records (1 Song → N sibling Charts).
 */
export async function migrateInstrumentTranspositionsToSiblingCharts(
  targetDb: HipFolioDb = db,
): Promise<number> {
  const hasLegacyCharts = await withLibrary(targetDb, 'r', ['charts'], ({ charts }) =>
    charts.filter((chart) => 'instrumentTranspositions' in chart).first(),
  );
  if (!hasLegacyCharts) return 0;

  return await withLibrary(targetDb, 'rw', ['charts', 'pdfFiles'], async (tables) => {
    const allCharts = await tables.charts.toArray();
    const legacyCharts = allCharts.filter((chart) => {
      const raw = chart as unknown as Record<string, unknown>;
      return 'instrumentTranspositions' in raw;
    });

    if (legacyCharts.length === 0) {
      return 0;
    }

    // Track existing (songId, pdfId) pairs so we never create duplicate siblings
    const existingSongPdfPairs = new Set<string>();
    for (const c of allCharts) {
      if (c.pdfId) {
        existingSongPdfPairs.add(`${c.songId}::${c.pdfId}`);
      }
    }

    let migratedCount = 0;

    for (const chart of legacyCharts) {
      const raw = chart as unknown as Record<string, unknown>;
      const transRaw = raw.instrumentTranspositions;
      const transEntries: Array<[InstrumentTransposition, string]> = [];

      if (transRaw && typeof transRaw === 'object' && !Array.isArray(transRaw)) {
        for (const [trans, pdfHash] of Object.entries(transRaw as Record<string, unknown>)) {
          if (
            VALID_TRANSPOSITIONS.has(trans as InstrumentTransposition) &&
            typeof pdfHash === 'string' &&
            pdfHash.length > 0
          ) {
            transEntries.push([trans as InstrumentTransposition, pdfHash]);
          }
        }
      }

      // Determine primary pdfId and matching writtenFor on the existing chart
      let primaryPdfId = chart.pdfId;
      let primaryWrittenFor = chart.writtenFor;

      if (!primaryPdfId && transEntries.length > 0) {
        const cEntry = transEntries.find(([t]) => t === 'C') ?? transEntries[0];
        primaryPdfId = cEntry[1];
        primaryWrittenFor = primaryWrittenFor ?? cEntry[0];
      } else if (primaryPdfId && !primaryWrittenFor) {
        const matchingEntry = transEntries.find(([, hash]) => hash === primaryPdfId);
        if (matchingEntry) {
          primaryWrittenFor = matchingEntry[0];
        }
      }

      // Create clean sibling charts for each additional [trans, pdfHash]
      for (const [trans, pdfHash] of transEntries) {
        if (pdfHash === primaryPdfId) continue;

        const pairKey = `${chart.songId}::${pdfHash}`;
        if (existingSongPdfPairs.has(pairKey)) continue;

        const pdfFile = await tables.pdfFiles.get(pdfHash);
        const pageCount =
          pdfFile && pdfFile.pageCount > 0 ? pdfFile.pageCount : Math.max(1, chart.pageCount);

        const siblingChart: Chart = {
          id: crypto.randomUUID(),
          songId: chart.songId,
          pdfId: pdfHash,
          label: chart.label,
          key: chart.key,
          writtenFor: trans,
          pdfStartPage: 1,
          pageCount,
          supersededPdfHashes: [],
          projectIds: [...(chart.projectIds ?? [])],
          tags: [...(chart.tags ?? [])],
          updatedAt: Date.now(),
        };

        await putChart(siblingChart, targetDb);
        existingSongPdfPairs.add(pairKey);
      }

      // Clean legacy instrumentTranspositions key off the existing chart
      const { instrumentTranspositions: _removed, ...cleanRaw } = raw;
      const cleanedChart: Chart = {
        ...(cleanRaw as unknown as Chart),
        pdfId: primaryPdfId,
        writtenFor: primaryWrittenFor,
      };
      await putChart(cleanedChart, targetDb);
      if (primaryPdfId) {
        existingSongPdfPairs.add(`${chart.songId}::${primaryPdfId}`);
      }
      migratedCount++;
    }

    return migratedCount;
  });
}
