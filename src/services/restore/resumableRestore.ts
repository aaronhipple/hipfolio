import Dexie from 'dexie';
import {
  startTransferTrace,
  type TransferEntry,
  type TransferFields,
  type TransferTrace,
  transferErrorCode,
} from '../../diagnostics/transferTrace';
import { hasHydratedLibraryGeneration, hydrateAppState } from '../../state/appState';
import { runWithWriteActivity } from '../../state/writeActivity';
import type { BlobStore } from '../../storage/blobStore';
import {
  db as defaultDb,
  RESTORE_JOURNAL_KEY,
  type RestoreJournalRecord,
  type RestoreReceipt,
  readLibraryControl,
} from '../../storage/db';
import { isIdbDisconnect } from '../../storage/idbRecovery';
import { withLibrary } from '../../storage/libraryRepository';
import { withBlobMutationLock } from '../../storage/restoreObjectCatalog';
import {
  PRIVATE_OPFS_DIRECTORY,
  type RestoreStorageOptions,
  readOpfsFile,
} from '../../storage/restoreObjectPhysical';
import { withRestoreObjectsLocked } from '../../storage/restoreObjects';
import {
  type ActiveRestoreLabMode,
  canInitiateExperimentalRestore,
  RESTORE_LAB_MODE,
} from '../../utils/restoreLab';
import { type BundleInspection, classifyBundleKind, migrateBundle } from '../bundleService';
import {
  describeRestoreArchive,
  previewRestoreArchive,
  type RestoreArchivePreview,
  RestoreArchiveValidationError,
  withArchiveExtraction,
} from './archive/archiveRestore';
import { RestoreDecodeError } from './archive/boundedInflate';
import type { RestoreRangeSource } from './archive/ranges';
import {
  publishRestore,
  type RestoreCommit,
  type RestorePublicationProgress,
  readRestoreCommit,
  readRestorePublicationHeader,
} from './metadata/restorePublication';
import {
  isRestoreHash,
  isVerifiedReceipt,
  RestoreJournal,
  type RestoreWorkItem,
  sameRestoreBackup,
} from './restoreJournal';
import {
  isUnavailableRestoreSource,
  RestoreRecovery,
  type RestoreRecoveryOptions,
  RestoreSourceError,
  type RestoreStop,
} from './restoreRecovery';

export type ExperimentalRestorePhase =
  | 'prepared'
  | 'needs-source'
  | 'paused'
  | 'needs-reopen'
  | 'objects-ready'
  | 'publishing'
  | 'published'
  | 'refresh-pending';

export type RestoreFailure = 'quota' | 'invalid-backup' | 'storage';

export interface ExperimentalRestoreStatus {
  phase: ExperimentalRestorePhase;
  /** Binary work across all file types. In production, written/reused count only PDFs. */
  verified: number;
  total: number;
  written: number;
  reused: number;
  pdfTotal?: number;
  pdfVerified?: number;
  failure?: RestoreFailure;
  progress?: RestorePublicationProgress;
  missing?: number;
}

export interface ProductionRestoreStatus extends ExperimentalRestoreStatus {
  /** Opaque, coordinator-local capability for discarding the observed pending session. */
  sessionToken?: string;
}

type StatusDetails = Partial<Omit<ExperimentalRestoreStatus, 'phase' | 'total' | 'verified'>>;

function countReceipts(receipts: readonly RestoreReceipt[]): {
  verified: number;
  written: number;
  reused: number;
} {
  let verified = 0;
  let written = 0;
  let reused = 0;
  for (const receipt of receipts) {
    if (receipt.disposition === 'written') {
      written += 1;
      verified += 1;
    } else if (receipt.disposition === 'reused') {
      reused += 1;
      verified += 1;
    }
  }
  return { verified, written, reused };
}

function copyStatus<T extends ExperimentalRestoreStatus>(status: T): T {
  return {
    ...status,
    ...(status.progress ? { progress: { ...status.progress } } : {}),
  };
}

function checkedSource(source: RestoreRangeSource, execution: RestoreRecovery): RestoreRangeSource {
  return {
    size: source.size,
    read: (offset, length) =>
      execution.retryRange(async () => {
        let bytes: Uint8Array;
        try {
          bytes = await source.read(offset, length);
        } catch (error) {
          throw new RestoreSourceError(error);
        }
        if (bytes.byteLength !== length) {
          throw new RestoreSourceError(new DOMException('Inexact backup read', 'NotReadableError'));
        }
        return bytes;
      }),
  };
}

function buildProductionInspection(
  manifest: ReturnType<typeof describeRestoreArchive>['manifest'],
  embeddedBlobIds: Set<string>,
  archive: RestoreArchivePreview,
  matchedLocalPdfCount: number,
  missingLocalPdfFilenames: string[],
): BundleInspection {
  const { bundleKind, isLegacyInferred } = classifyBundleKind(manifest, embeddedBlobIds);
  const bundleLabel =
    manifest.bundleLabel ||
    (manifest.scope === 'setlist'
      ? (manifest.setlists[0]?.name ?? 'Setlist')
      : manifest.scope === 'project'
        ? (manifest.projects[0]?.name ?? 'Project')
        : manifest.scope === 'books'
          ? manifest.books.length === 1
            ? manifest.books[0].title
            : `${manifest.books.length} Books`
          : 'Full Library');
  const chordCharts = manifest.charts.filter((chart) => Boolean(chart.chordChart)).length;
  const primarySetlist = manifest.setlists.length === 1 ? manifest.setlists[0] : undefined;
  return {
    bundleKind,
    isLegacyInferred,
    bundleLabel,
    scope: manifest.scope,
    exportedAt: manifest.exportedAt,
    includesPdfBlobs: manifest.includesPdfBlobs ?? embeddedBlobIds.size > 0,
    instrument: manifest.instrument,
    counts: {
      projects: manifest.projects.length,
      books: manifest.books.length,
      songs: manifest.songs.length,
      charts: manifest.charts.length,
      chordCharts,
      setlists: manifest.setlists.length,
      pdfFiles: manifest.pdfFiles.length,
      audioTracks: manifest.audioTracks.length,
      annotations: manifest.annotations.length,
    },
    embeddedBlobCount: archive.embeddedBlobCount,
    embeddedBlobBytes: archive.embeddedBlobBytes,
    matchedLocalPdfCount,
    missingLocalPdfFilenames,
    primarySetlistId: primarySetlist?.id,
    primarySetlistName: primarySetlist?.name,
  };
}

export interface ProductionBundlePreview {
  readonly filename: string;
  readonly inspection: BundleInspection;
  /** Opaque confirmation capability tied to the inspected source and archive. */
  readonly lease: object;
}

interface ProductionLease {
  readonly file: File;
  readonly entry: TransferEntry;
  readonly archive: RestoreArchivePreview;
  readonly trace: TransferTrace;
  readonly token: object;
  used: boolean;
}

type ErrorCode =
  | 'wrong-backup'
  | 'invalid-backup'
  | 'source-unavailable'
  | 'busy'
  | 'session-changed'
  | 'needs-reopen'
  | 'unavailable';
const MESSAGES: Record<ErrorCode, string> = {
  'wrong-backup': 'Select the original backup to continue.',
  'invalid-backup': 'Could not validate the selected backup.',
  'source-unavailable': 'Could not read the backup. Select it again.',
  busy: 'Another restore action is still running.',
  'session-changed': 'The saved restore changed. Check its status and try again.',
  'needs-reopen': 'Reopen the app to continue safely.',
  unavailable: 'Could not complete the restore action. Try again.',
};

export class ExperimentalRestoreError extends Error {
  constructor(readonly code: ErrorCode) {
    super(MESSAGES[code]);
    this.name = 'ExperimentalRestoreError';
  }
}

type WriteObject = Parameters<Parameters<typeof withArchiveExtraction>[1]>[0];

type ExperimentalRestoreOptions = RestoreStorageOptions &
  RestoreRecoveryOptions & {
    restoreLabMode?: ActiveRestoreLabMode;
    /** Internal flag used by the production coordinator wrapper. */
    production?: boolean;
    /** Optional local presence backend for preview inspection. */
    blobStore?: BlobStore;
  };

export type ProductionRestoreOptions = Omit<ExperimentalRestoreOptions, 'production'>;

/** Separate instances are useful for restart/fault tests; the UI uses the singleton below. */
export function createExperimentalRestore(options: ExperimentalRestoreOptions = {}) {
  const labMode = options.restoreLabMode === undefined ? RESTORE_LAB_MODE : options.restoreLabMode;
  const productionMode = options.production === true;
  const db = options.db ?? defaultDb;
  let active: RestoreRecovery | undefined;
  let actionSequence = 0;
  let observedOwner: string | null | undefined;
  let snapshot: ProductionRestoreStatus | null = null;
  let pendingSession: { ownerId: string; fence: string; token: string } | undefined;
  let stopped: RestoreStop | undefined;
  // Hydration success is remembered only in this page/coordinator's memory.
  let hydratedOwner: string | null = null;
  let lastProductionEntry: TransferEntry | undefined;
  const productionLeases = new WeakMap<ProductionBundlePreview, ProductionLease>();

  function requireRestoreLab(): void {
    if (productionMode) return;
    if (labMode === null) throw new ExperimentalRestoreError('unavailable');
  }

  function requireRestoreInitiation(): void {
    if (productionMode) {
      // Compatible rollback builds may continue existing sessions, never start new ones.
      if (labMode === 'rollback') throw new ExperimentalRestoreError('unavailable');
      return;
    }
    if (!canInitiateExperimentalRestore(labMode)) {
      throw new ExperimentalRestoreError('unavailable');
    }
  }

  function observePendingSession(ownerId: string, fence: string): void {
    if (pendingSession?.ownerId !== ownerId || pendingSession.fence !== fence) {
      pendingSession = { ownerId, fence, token: crypto.randomUUID() };
    }
  }

  function remember(
    phase: ExperimentalRestorePhase,
    total: number,
    verified: number,
    extra?: StatusDetails,
  ) {
    snapshot = {
      phase,
      total,
      verified,
      written: 0,
      reused: 0,
      ...extra,
      ...(pendingSession && phase !== 'published' && phase !== 'refresh-pending'
        ? { sessionToken: pendingSession.token }
        : {}),
    };
    return copyStatus(snapshot);
  }

  function stopResult(phase: RestoreStop): ProductionRestoreStatus {
    if (snapshot) return copyStatus({ ...snapshot, phase });
    throw new ExperimentalRestoreError(phase === 'needs-reopen' ? phase : 'unavailable');
  }

  interface ReceiptTracker {
    readonly existing: Map<string, RestoreReceipt>;
    readonly pdfHashes?: ReadonlySet<string>;
    verified: number;
    written: number;
    reused: number;
  }

  function makeTracker(
    receipts: readonly RestoreReceipt[],
    row?: RestoreJournalRecord,
  ): ReceiptTracker {
    const tracker: ReceiptTracker = {
      existing: new Map(),
      verified: 0,
      written: 0,
      reused: 0,
      ...(productionMode && row
        ? {
            pdfHashes: new Set(
              row.manifest.pdfFiles.map(({ id }) => {
                const lower = id.toLowerCase();
                return isRestoreHash(lower) ? lower : id;
              }),
            ),
          }
        : {}),
    };
    for (const receipt of receipts) trackReceipt(tracker, receipt.hash, receipt);
    return tracker;
  }

  function trackerCounts(tracker: ReceiptTracker): StatusDetails {
    return {
      written: tracker.written,
      reused: tracker.reused,
      ...(tracker.pdfHashes
        ? {
            pdfTotal: tracker.pdfHashes.size,
            pdfVerified: tracker.written + tracker.reused,
          }
        : {}),
    };
  }

  function rememberTracked(
    phase: ExperimentalRestorePhase,
    total: number,
    tracker: ReceiptTracker,
    extra?: StatusDetails,
  ): ProductionRestoreStatus {
    return remember(phase, total, tracker.verified, { ...trackerCounts(tracker), ...extra });
  }

  function trackReceipt(tracker: ReceiptTracker, hash: string, receipt?: RestoreReceipt): void {
    const previous = tracker.existing.get(hash);
    tracker.verified += Number(isVerifiedReceipt(receipt)) - Number(isVerifiedReceipt(previous));
    if (!tracker.pdfHashes || tracker.pdfHashes.has(hash)) {
      tracker.written +=
        Number(receipt?.disposition === 'written') - Number(previous?.disposition === 'written');
      tracker.reused +=
        Number(receipt?.disposition === 'reused') - Number(previous?.disposition === 'reused');
    }
    if (receipt) tracker.existing.set(hash, receipt);
    else tracker.existing.delete(hash);
  }

  function recordReceipt(
    tracker: ReceiptTracker,
    hash: string,
    receipt: RestoreReceipt | undefined,
    phase: ExperimentalRestorePhase,
    total: number,
    progress?: RestorePublicationProgress,
  ): ExperimentalRestoreStatus {
    trackReceipt(tracker, hash, receipt);
    return rememberTracked(phase, total, tracker, progress ? { progress } : undefined);
  }

  async function abandonSession(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
    pendingOnly = false,
  ): Promise<void> {
    await withRestoreObjectsLocked(
      async (objects) => {
        const owned = await execution.retry(db, () => objects.listOwnedObjects());
        await execution.retry(db, () => journal.abandon(row.ownerId, pendingOnly));
        observedOwner = null;
        snapshot = null;
        pendingSession = undefined;
        if (hydratedOwner === row.ownerId) hydratedOwner = null;
        execution.heartbeat();
        // Only these formerly owned objects are eligible. Selected and other
        // owners' blobs, legacy bytes and all library metadata are left alone.
        for (const { id } of owned) {
          try {
            await objects.cleanReleasedObject(id);
            execution.heartbeat();
          } catch {
            execution.check(); // Best effort; the released row is sweepable later.
          }
        }
      },
      {
        ...options,
        db,
        ownerId: row.ownerId,
        retainAmbiguous: true,
        checkCurrent: execution.check,
      },
    );
  }

  async function hydrateCommitted(
    execution: RestoreRecovery,
    ownerId: string,
    total: number,
    verified: number,
    counts: StatusDetails,
    missing: number,
    trace?: TransferTrace,
  ): Promise<ProductionRestoreStatus> {
    if (productionMode) {
      pendingSession = undefined;
      remember('refresh-pending', total, verified, { ...counts, missing });
    }
    const fields: TransferFields = {
      irreversible: 'committed',
      count: missing,
      writtenPdfCount: counts.written,
      skippedPdfCount: counts.reused,
    };
    try {
      execution.check();
      hydratedOwner = null;
      await hydrateAppState(db);
      execution.heartbeat();
      hydratedOwner = ownerId;
      trace?.event('post-commit', 'ok', fields);
      return remember('published', total, verified, { ...counts, missing });
    } catch {
      trace?.event('post-commit', 'error', { ...fields, code: 'post-commit-failed' });
      execution.check(); // Pause cancellation and timeout still own the action outcome.
      hydratedOwner = null;
      return remember('refresh-pending', total, verified, { ...counts, missing });
    }
  }

  type PublicationState =
    | { commit: RestoreCommit }
    | {
        commit: undefined;
        phase: Exclude<RestoreJournalRecord['phase'], 'published'>;
        fence: string;
      };

  async function readPublicationState(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
    receipts: readonly RestoreReceipt[],
  ): Promise<PublicationState> {
    const { ownerId } = row;
    const state = await execution.retry(db, () => journal.assertPublicationOwner(ownerId));
    const commit = await execution.retry(db, () => readRestoreCommit(db, ownerId));
    if (!commit && state.phase !== 'published') {
      return { commit: undefined, phase: state.phase, fence: state.fence };
    }
    if (!commit || state.phase !== 'published') {
      throw new Error('Restore commit does not match journal state');
    }
    if (commit.ownerId !== ownerId) throw new Error('Restore commit owner mismatch');
    if (commit.fence !== state.fence) {
      throw new Error('Restore commit does not match published session');
    }
    const control = await execution.retry(db, () => readLibraryControl(db));
    execution.check();
    if (control.bank !== commit.bank || control.revision < commit.revision) {
      throw new Error('Restore commit does not match library control');
    }
    const work = new Set(journal.workItems(ownerId).map(({ hash }) => hash));
    const byHash = new Map<string, RestoreReceipt>();
    for (const receipt of receipts) {
      if (receipt.ownerId !== ownerId || !work.has(receipt.hash) || byHash.has(receipt.hash)) {
        throw new Error('Restore receipt does not match published session');
      }
      byHash.set(receipt.hash, receipt);
    }
    if (byHash.size !== work.size) {
      throw new Error('Restore publication receipts are incomplete');
    }
    let missing = 0;
    for (const { id } of row.manifest.pdfFiles) {
      const lower = id.toLowerCase();
      const receipt = byHash.get(isRestoreHash(lower) ? lower : id);
      if (!receipt) throw new Error('Restore receipt does not match publication work');
      if (receipt.disposition === 'missing') missing++;
    }
    if (missing !== commit.missing) {
      throw new Error('Restore commit does not match published receipts');
    }
    return { commit };
  }

  async function action<T>(
    signal: AbortSignal | undefined,
    work: (execution: RestoreRecovery, journal: RestoreJournal) => Promise<T>,
    onStop?: (reason: RestoreStop) => T,
    mutates = true,
  ): Promise<T> {
    requireRestoreLab();
    if (active)
      throw new ExperimentalRestoreError(stopped === 'needs-reopen' ? 'needs-reopen' : 'busy');
    const execution = new RestoreRecovery(signal, options);
    active = execution;
    actionSequence++;
    stopped = undefined;
    const settled = withBlobMutationLock(
      async () => {
        execution.check();
        const run = () => work(execution, new RestoreJournal(db, execution.check));
        return mutates ? await runWithWriteActivity(run) : await run();
      },
      true,
      options.locks,
      execution.controller.signal,
    )
      .then(
        (value) => ({ value, reason: execution.settle() }),
        (error: unknown) => ({ error, reason: execution.settle() }),
      )
      .finally(() => {
        active = undefined;
      });
    try {
      const outcome = await Promise.race([settled, execution.timedOut]);
      const { reason } = outcome;
      if (reason) {
        stopped = reason;
        if (snapshot) snapshot = { ...snapshot, phase: reason };
        if (onStop) return onStop(reason);
        throw new ExperimentalRestoreError(reason === 'needs-reopen' ? reason : 'unavailable');
      }
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    } catch (error) {
      if (error instanceof ExperimentalRestoreError) throw error;
      throw new ExperimentalRestoreError('unavailable');
    }
  }

  function assertObserved(row: RestoreJournalRecord | undefined): void {
    if (observedOwner !== undefined && observedOwner !== (row?.ownerId ?? null)) {
      throw new ExperimentalRestoreError('session-changed');
    }
  }

  async function preview(
    execution: RestoreRecovery,
    input: File,
    trace?: TransferTrace,
  ): Promise<RestoreArchivePreview> {
    return await previewRestoreArchive(input, migrateBundle, {
      ...(trace ? { trace } : {}),
      wrapSource: (source) => checkedSource(source, execution),
    });
  }

  async function getExperimentalRestoreStatus(): Promise<ExperimentalRestoreStatus | null> {
    requireRestoreLab();
    if (
      active &&
      snapshot &&
      (stopped || snapshot.phase === 'publishing' || snapshot.phase === 'refresh-pending')
    ) {
      return copyStatus(snapshot);
    }
    return await action(
      undefined,
      async (execution, journal) => {
        const row = await execution.retry(db, () => journal.read());
        const receipts = row ? await execution.retry(db, () => journal.receipts(row.ownerId)) : [];
        observedOwner = row?.ownerId ?? null;
        if (!row) {
          hydratedOwner = null;
          snapshot = null;
          return null;
        }
        const work = journal.workItems(row.ownerId);
        const counts = countReceipts(receipts);
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (publication.commit) {
          // Only an in-page hydration success may present a committed restore as done.
          const phase = hydratedOwner === row.ownerId ? 'published' : 'refresh-pending';
          return remember(phase, work.length, counts.verified, {
            written: counts.written,
            reused: counts.reused,
            missing: publication.commit.missing,
          });
        }
        return remember(publication.phase, work.length, counts.verified, {
          written: counts.written,
          reused: counts.reused,
        });
      },
      undefined,
      false,
    );
  }

  function readProductionDiscovery(execution: RestoreRecovery, details?: 'pending' | 'all') {
    const journal = new RestoreJournal(db, execution.check);
    const tables = [db.restoreJournal, db.restoreCommits, db.libraryControl, db.control];
    return execution.retry(db, () =>
      db.transaction('r', details ? [...tables, db.restoreReceipts] : tables, async () => {
        const state = await journal.readState();
        if (!state) return null;
        const publication = await readRestorePublicationHeader(db, state);
        if (!details || (publication && details !== 'all')) return { state, publication };
        const row = await journal.read();
        if (!row) throw new Error('Restore journal changed during discovery');
        const receipts = await journal.receipts(row.ownerId);
        return {
          state,
          publication,
          total: journal.workItems(row.ownerId).length,
          tracker: makeTracker(receipts, row),
        };
      }),
    );
  }

  async function getProductionStatus(): Promise<ProductionRestoreStatus | null> {
    if (active) return snapshot && copyStatus(snapshot);
    const sequence = actionSequence;
    const superseded = () => sequence !== actionSequence;
    const execution = new RestoreRecovery(undefined, options);
    const discover = async () => {
      const header = await readProductionDiscovery(execution);
      const result =
        header && !header.publication
          ? await readProductionDiscovery(execution, 'pending')
          : header;
      if (superseded()) return snapshot && copyStatus(snapshot);
      const previous = observedOwner === result?.state.ownerId ? snapshot : null;
      observedOwner = result?.state.ownerId ?? null;
      if (!result) {
        pendingSession = undefined;
        snapshot = null;
        return null;
      }
      if (!result.publication) {
        if (!result.tracker) throw new Error('Missing restore work');
        const { ownerId, fence } = result.state;
        observePendingSession(ownerId, fence);
        // Reconciliation after a local failure should not erase its safe reason.
        const failure =
          previous?.sessionToken === pendingSession?.token &&
          previous?.verified === result.tracker.verified
            ? previous.failure
            : undefined;
        return rememberTracked(
          result.state.phase,
          result.total,
          result.tracker,
          failure ? { failure } : undefined,
        );
      }

      pendingSession = undefined;
      const { commit, resetEpoch } = result.publication;
      if (!hasHydratedLibraryGeneration(db, resetEpoch, commit)) {
        if (previous?.phase === 'refresh-pending') return copyStatus(previous);
        try {
          // Discovery can race normal startup hydration (or publication by another tab).
          // Try once rather than turning an unhydrated page into a false refresh error.
          await hydrateAppState(db);
          execution.check();
        } catch {
          execution.check();
          if (superseded()) return snapshot && copyStatus(snapshot);
          if (!hasHydratedLibraryGeneration(db, resetEpoch, commit)) {
            const detailed = await readProductionDiscovery(execution, 'all');
            if (superseded()) return snapshot && copyStatus(snapshot);
            if (detailed?.publication?.commit.fence !== commit.fence || !detailed.tracker) {
              throw new ExperimentalRestoreError('session-changed');
            }
            if (!hasHydratedLibraryGeneration(db, resetEpoch, commit)) {
              return rememberTracked('refresh-pending', detailed.total, detailed.tracker, {
                missing: commit.missing,
              });
            }
          }
        }
      }
      if (superseded()) return snapshot && copyStatus(snapshot);
      if (
        previous &&
        (previous.phase === 'published' ||
          previous.phase === 'refresh-pending' ||
          previous.progress?.phase === 'committing')
      ) {
        return remember('published', previous.total, previous.verified, {
          written: previous.written,
          reused: previous.reused,
          pdfTotal: previous.pdfTotal,
          pdfVerified: previous.pdfVerified,
          missing: commit.missing,
        });
      }
      // An already hydrated historical restore is not pending work. Avoid loading
      // its manifest or receipt set just to reconstruct a past completion screen.
      snapshot = null;
      return null;
    };
    const pending = discover().finally(() => execution.settle());
    try {
      return await Promise.race([
        pending,
        execution.timedOut.then(() => {
          throw new ExperimentalRestoreError('needs-reopen');
        }),
      ]);
    } catch (error) {
      if (error instanceof ExperimentalRestoreError) throw error;
      throw new ExperimentalRestoreError(isIdbDisconnect(error) ? 'needs-reopen' : 'unavailable');
    }
  }

  async function prepareExperimentalRestore(file: File): Promise<ExperimentalRestoreStatus> {
    requireRestoreInitiation();
    return await action(undefined, async (execution, journal) => {
      const current = await execution.retry(db, () => journal.read());
      assertObserved(current);
      if (current) {
        const receipts = await execution.retry(db, () => journal.receipts(current.ownerId));
        const publication = await readPublicationState(execution, journal, current, receipts);
        if (!publication.commit) {
          throw new ExperimentalRestoreError('session-changed');
        }
        // A terminal lab session can be dismissed implicitly by starting a new one.
        await abandonSession(execution, journal, current);
      }
      let archive: RestoreArchivePreview;
      try {
        archive = await execution.retry(db, () => preview(execution, file));
      } catch {
        execution.check();
        throw new ExperimentalRestoreError('invalid-backup');
      }
      const row: RestoreJournalRecord = {
        key: RESTORE_JOURNAL_KEY,
        ownerId: crypto.randomUUID(),
        phase: 'prepared',
        ...describeRestoreArchive(archive),
      };
      await execution.retry(db, () => journal.prepare(row));
      observedOwner = row.ownerId;
      hydratedOwner = null;
      return remember(row.phase, journal.workItems(row.ownerId).length, 0);
    });
  }

  async function resolveItem(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
    item: RestoreWorkItem,
    onCheckpoint: (receipt?: RestoreReceipt) => void,
    write?: WriteObject,
  ): Promise<RestoreReceipt | undefined> {
    const { hash, size: expectedSize } = item;
    const { ownerId } = row;
    const base = { ownerId, hash, expectedSize };
    return await withRestoreObjectsLocked(
      async (objects) => {
        // Re-read on EVERY attempt, including after a lost transaction acknowledgement.
        const prior = await journal.receipt(ownerId, hash);
        execution.heartbeat();
        async function save(receipt?: RestoreReceipt) {
          await journal.checkpoint(ownerId, hash, receipt);
          execution.heartbeat();
          onCheckpoint(receipt);
          return receipt;
        }

        if (expectedSize === null && (row.embedded.length === 0 || !isRestoreHash(hash))) {
          const present = isRestoreHash(hash) && (await objects.hasLocal(hash));
          const disposition = present ? 'present' : 'missing';
          return prior?.disposition === disposition ? prior : await save({ ...base, disposition });
        }

        let disproved: string | undefined;
        if (prior?.disposition === 'written' && prior.locator.kind === 'private') {
          const proof = await objects.reproveOwnedObject(prior.locator.objectId);
          if (proof && proof.hash === hash && proof.size === expectedSize) return prior;
          disproved = prior.locator.objectId;
        } else if (prior?.disposition === 'reused') {
          const proof = await objects.proveSelection(prior.locator);
          if (
            proof &&
            proof.size === prior.provenSize &&
            (expectedSize === null || proof.size === expectedSize)
          )
            return prior;
        }
        if (prior && isVerifiedReceipt(prior)) await save();

        if (expectedSize !== null) {
          // Recover owned bytes BEFORE resolving other candidates or replaying the archive.
          // An allocated row (no durable source proof) is never adoptable, even with good bytes.
          for (const attempt of await objects.listOwnedObjects(hash)) {
            const proof =
              attempt.id !== disproved &&
              attempt.size === expectedSize &&
              (await objects.reproveOwnedObject(attempt.id));
            if (proof)
              return await save({
                ...base,
                disposition: 'written',
                provenSize: proof.size,
                locator: { hash, kind: 'private', objectId: proof.id },
              });
            await objects.discardOwnedObject(attempt.id);
          }
        }

        const local = await objects.proveLocalCandidate(hash);
        if (local) {
          if (expectedSize !== null && local.size !== expectedSize) {
            throw new ExperimentalRestoreError('invalid-backup');
          }
          return await save({
            ...base,
            disposition: 'reused',
            provenSize: local.size,
            locator: local.selection,
          });
        }
        if (expectedSize === null) {
          return prior?.disposition === 'missing'
            ? prior
            : await save({ ...base, disposition: 'missing' });
        }
        if (!write) return undefined;

        let objectId: string | undefined;
        await write(hash, async (size) => {
          if (expectedSize !== size) throw new ExperimentalRestoreError('invalid-backup');
          const target = await objects.openTarget(hash, size);
          objectId = target.objectId;
          return target;
        });
        if (!objectId) throw new Error('Restore target did not open');
        return await save({
          ...base,
          disposition: 'written',
          provenSize: expectedSize,
          locator: { hash, kind: 'private', objectId },
        });
      },
      {
        ...options,
        db,
        ownerId,
        retainAmbiguous: true,
        checkCurrent: execution.check,
        onProgress: execution.heartbeat,
      },
    );
  }

  async function processObjects(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
    tracker: ReceiptTracker,
    archive: RestoreArchivePreview | undefined,
    trace?: TransferTrace,
  ): Promise<boolean> {
    const work = journal.workItems(row.ownerId);
    const unfinished = work.filter(({ hash }) => !tracker.existing.has(hash));
    const completed = work.filter(({ hash }) => tracker.existing.has(hash));
    const runPass = async (items: RestoreWorkItem[], write?: WriteObject) => {
      let needsSource = false;
      for (const item of items) {
        const update = (receipt?: RestoreReceipt) => {
          recordReceipt(tracker, item.hash, receipt, 'paused', work.length);
        };
        const receipt = await execution.retry(db, () =>
          resolveItem(execution, journal, row, item, update, write),
        );
        update(receipt);
        if (!receipt) needsSource = true;
      }
      return needsSource;
    };
    const process = async (write?: WriteObject) => {
      // Finish all receipt-less work first. If any of it needs the file,
      // don't make the source prompt wait on previously completed proofs.
      if (await runPass(unfinished, write)) return true;
      return await runPass(completed, write);
    };
    if (!archive) return await process();
    return await withArchiveExtraction(archive, process, {
      wrapSource: (source) => checkedSource(source, execution),
      ...(trace ? { trace } : {}),
    });
  }

  async function publishReady(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
    tracker: ReceiptTracker,
    trace?: TransferTrace,
  ): Promise<ProductionRestoreStatus> {
    const work = journal.workItems(row.ownerId);
    // Re-prove every locally staged/reused binary before metadata can be published.
    let needsSource = false;
    for (const item of work) {
      const update = (receipt?: RestoreReceipt) => {
        recordReceipt(tracker, item.hash, receipt, 'objects-ready', work.length);
      };
      const receipt = await execution.retry(db, () =>
        resolveItem(execution, journal, row, item, update),
      );
      update(receipt);
      if (!receipt) needsSource = true;
    }
    if (needsSource) {
      await execution.retry(db, () => journal.phase(row.ownerId, 'needs-source'));
      return rememberTracked('needs-source', work.length, tracker);
    }

    rememberTracked('publishing', work.length, tracker);
    const result = await publishRestore({
      db,
      row,
      receipts: Array.from(tracker.existing.values()),
      journal,
      execution,
      ...(trace ? { trace } : {}),
      onProgress: (progress) => {
        execution.heartbeat();
        rememberTracked('publishing', work.length, tracker, { progress });
      },
    });
    return await hydrateCommitted(
      execution,
      row.ownerId,
      work.length,
      tracker.verified,
      trackerCounts(tracker),
      result.missing,
      trace,
    );
  }

  async function resumeExperimentalRestore(
    file?: File,
    signal?: AbortSignal,
  ): Promise<ExperimentalRestoreStatus> {
    return await action(
      signal,
      async (execution, journal) => {
        const row = await execution.retry(db, () => journal.read());
        assertObserved(row);
        if (!row) throw new ExperimentalRestoreError('session-changed');
        const { ownerId } = row;
        const work = journal.workItems(ownerId);
        const receipts = await execution.retry(db, () => journal.receipts(ownerId));
        const tracker = makeTracker(receipts);
        observedOwner = ownerId;
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (publication.commit) {
          // A published session/receipt is terminal: never replay binary work.
          if (hydratedOwner === ownerId) {
            return remember('published', work.length, tracker.verified, {
              written: tracker.written,
              reused: tracker.reused,
              missing: publication.commit.missing,
            });
          }
          return await hydrateCommitted(
            execution,
            ownerId,
            work.length,
            tracker.verified,
            { written: tracker.written, reused: tracker.reused },
            publication.commit.missing,
          );
        }
        remember(publication.phase, work.length, tracker.verified, {
          written: tracker.written,
          reused: tracker.reused,
        });
        let archive: RestoreArchivePreview | undefined;
        if (file) {
          if (file.size !== row.identity.size) throw new ExperimentalRestoreError('wrong-backup');
          try {
            archive = await execution.retry(db, () => preview(execution, file));
          } catch (error) {
            execution.check();
            if (isUnavailableRestoreSource(error))
              return remember('needs-source', work.length, tracker.verified, {
                written: tracker.written,
                reused: tracker.reused,
              });
            throw new ExperimentalRestoreError('invalid-backup');
          }
          if (!sameRestoreBackup(row.identity, describeRestoreArchive(archive).identity)) {
            throw new ExperimentalRestoreError('wrong-backup');
          }
        }

        const setPhase = async (phase: RestoreJournalRecord['phase']) => {
          await execution.retry(db, () => journal.phase(ownerId, phase));
          return remember(phase, work.length, tracker.verified, {
            written: tracker.written,
            reused: tracker.reused,
          });
        };
        try {
          await setPhase('paused'); // A crash here leaves a resumable phase, never library publication.
          const needsSource = await processObjects(execution, journal, row, tracker, archive);
          return await setPhase(needsSource ? 'needs-source' : 'objects-ready');
        } catch (error) {
          execution.check();
          if (error instanceof ExperimentalRestoreError) throw error;
          const phase = isUnavailableRestoreSource(error)
            ? 'needs-source'
            : isIdbDisconnect(error)
              ? 'needs-reopen'
              : 'paused';
          return remember(phase, work.length, tracker.verified, {
            written: tracker.written,
            reused: tracker.reused,
          });
        }
      },
      stopResult,
    );
  }

  async function finishExperimentalRestore(
    signal?: AbortSignal,
  ): Promise<ExperimentalRestoreStatus> {
    return await action(
      signal,
      async (execution, journal) => {
        const row = await execution.retry(db, () => journal.read());
        assertObserved(row);
        if (!row) throw new ExperimentalRestoreError('session-changed');
        const { ownerId } = row;
        const work = journal.workItems(ownerId);
        const receipts = await execution.retry(db, () => journal.receipts(ownerId));
        const tracker = makeTracker(receipts);
        observedOwner = ownerId;
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (publication.commit) {
          if (hydratedOwner === ownerId) {
            return remember('published', work.length, tracker.verified, {
              written: tracker.written,
              reused: tracker.reused,
              missing: publication.commit.missing,
            });
          }
          return await hydrateCommitted(
            execution,
            ownerId,
            work.length,
            tracker.verified,
            { written: tracker.written, reused: tracker.reused },
            publication.commit.missing,
          );
        }
        remember(publication.phase, work.length, tracker.verified, {
          written: tracker.written,
          reused: tracker.reused,
        });
        if (publication.phase !== 'objects-ready') {
          return remember(publication.phase, work.length, tracker.verified, {
            written: tracker.written,
            reused: tracker.reused,
          });
        }
        return await publishReady(execution, journal, row, tracker);
      },
      stopResult,
    );
  }

  async function inspectLocalPresence(hash: string): Promise<boolean> {
    if (options.blobStore) return await options.blobStore.has(hash);
    const selection = await withLibrary(db, 'r', ['blobCatalog'], ({ blobCatalog }) =>
      blobCatalog.get(hash),
    );
    if (selection) {
      if (selection.kind === 'legacy-idb') {
        const row = await db.blobs.get(hash);
        return Boolean(row?.bytes.byteLength);
      }
      if (selection.kind === 'legacy-opfs') {
        const file = await readOpfsFile(options, 'blobs', hash);
        return Boolean(file && file.size > 0);
      }
      if (selection.kind !== 'private') return false;
      const row = await db.restoreObjects.get(selection.objectId);
      if (
        row?.state !== 'verified' ||
        row.hash !== hash ||
        !Number.isSafeInteger(row.size) ||
        row.size < 1
      ) {
        return false;
      }
      if (row.backend === 'opfs') {
        const file = await readOpfsFile(options, PRIVATE_OPFS_DIRECTORY, row.id);
        return Boolean(file && file.size === row.size);
      }
      if (!row.chunkCount || !Number.isSafeInteger(row.chunkCount)) return false;
      const count = await db.blobChunks.where('objectId').equals(row.id).count();
      return count > 0 && count === row.chunkCount;
    }
    const legacyOpfs = await readOpfsFile(options, 'blobs', hash);
    if (legacyOpfs && legacyOpfs.size > 0) return true;
    const legacyIdb = await db.blobs.get(hash);
    return Boolean(legacyIdb?.bytes.byteLength);
  }

  async function readReplaceableSession(
    execution: RestoreRecovery,
    journal: RestoreJournal,
  ): Promise<RestoreJournalRecord | undefined> {
    const current = await execution.retry(db, () => journal.read());
    assertObserved(current);
    if (current) {
      const receipts = await execution.retry(db, () => journal.receipts(current.ownerId));
      const publication = await readPublicationState(execution, journal, current, receipts);
      if (!publication.commit) throw new ExperimentalRestoreError('session-changed');
    }
    return current;
  }

  async function abandonAndPrepare(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    current: RestoreJournalRecord | undefined,
    archive: RestoreArchivePreview,
  ): Promise<RestoreJournalRecord> {
    if (current) await abandonSession(execution, journal, current);
    const row: RestoreJournalRecord = {
      key: RESTORE_JOURNAL_KEY,
      ownerId: crypto.randomUUID(),
      phase: 'prepared',
      ...describeRestoreArchive(archive),
    };
    await execution.retry(db, () => journal.prepare(row));
    observedOwner = row.ownerId;
    hydratedOwner = null;
    return row;
  }

  function productionPreviewFailure(
    error: unknown,
    trace: TransferTrace,
  ): ExperimentalRestoreError {
    const unavailable =
      isUnavailableRestoreSource(error) ||
      (error instanceof DOMException && error.name === 'NotReadableError');
    trace.event('preview', 'error', {
      code: unavailable ? 'file-access-failed' : 'preview-failed',
    });
    return new ExperimentalRestoreError(unavailable ? 'source-unavailable' : 'invalid-backup');
  }

  function productionFailure(
    execution: RestoreRecovery,
    error: unknown,
    total: number,
    tracker: ReceiptTracker,
    trace: TransferTrace,
    stage: 'binary' | 'metadata',
  ): ProductionRestoreStatus {
    execution.check();
    const counts: TransferFields = {
      writtenPdfCount: tracker.written,
      skippedPdfCount: tracker.reused,
      // Confirmed private writes are partial transfer work, not a library commit.
      ...(Array.from(tracker.existing.values()).some(({ disposition }) => disposition === 'written')
        ? { irreversible: 'partial' }
        : {}),
    };
    if (isUnavailableRestoreSource(error)) {
      trace.event('result', 'error', { ...counts, code: 'file-access-failed' });
      return rememberTracked('needs-source', total, tracker);
    }
    const invalid =
      error instanceof RestoreArchiveValidationError ||
      error instanceof RestoreDecodeError ||
      (error instanceof ExperimentalRestoreError && error.code === 'invalid-backup');
    const quota =
      transferErrorCode(error) === 'quota-exceeded' ||
      (error instanceof Dexie.BulkError &&
        error.failures.some((item) => transferErrorCode(item) === 'quota-exceeded'));
    const failure: RestoreFailure = invalid ? 'invalid-backup' : quota ? 'quota' : 'storage';
    trace.event('result', 'error', {
      ...counts,
      code:
        failure === 'quota'
          ? 'quota-exceeded'
          : stage === 'binary'
            ? 'extract-verify-failed'
            : 'metadata-failed',
    });
    return rememberTracked(isIdbDisconnect(error) ? 'needs-reopen' : 'paused', total, tracker, {
      failure,
    });
  }

  async function stageProductionObjects(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
    tracker: ReceiptTracker,
    archive: RestoreArchivePreview | undefined,
    trace: TransferTrace,
  ): Promise<ProductionRestoreStatus> {
    const total = journal.workItems(row.ownerId).length;
    try {
      await execution.retry(db, () => journal.phase(row.ownerId, 'paused'));
      rememberTracked('paused', total, tracker);
      const needsSource = await processObjects(execution, journal, row, tracker, archive, trace);
      const nextPhase = needsSource ? 'needs-source' : 'objects-ready';
      await execution.retry(db, () => journal.phase(row.ownerId, nextPhase));
      return rememberTracked(nextPhase, total, tracker);
    } catch (error) {
      return productionFailure(execution, error, total, tracker, trace, 'binary');
    }
  }

  async function publishProductionReady(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
    tracker: ReceiptTracker,
    trace: TransferTrace,
  ): Promise<ProductionRestoreStatus> {
    const total = journal.workItems(row.ownerId).length;
    try {
      return await publishReady(execution, journal, row, tracker, trace);
    } catch (error) {
      execution.check();
      if (snapshot?.progress?.phase === 'committing') {
        // A failed acknowledgement is not evidence that the atomic flip failed.
        const publication = await readProductionDiscovery(execution).catch(() => null);
        const commit = publication?.publication?.commit;
        if (commit?.ownerId === row.ownerId) {
          trace.event('commit', 'ok', { irreversible: 'committed' });
          return await hydrateCommitted(
            execution,
            row.ownerId,
            total,
            tracker.verified,
            trackerCounts(tracker),
            commit.missing,
            trace,
          );
        }
      }
      return productionFailure(execution, error, total, tracker, trace, 'metadata');
    }
  }

  async function runNewProductionSession(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    current: RestoreJournalRecord | undefined,
    archive: RestoreArchivePreview,
    trace: TransferTrace,
  ): Promise<ProductionRestoreStatus> {
    const row = await abandonAndPrepare(execution, journal, current, archive);
    const state = await execution.retry(db, () => journal.assertPublicationOwner(row.ownerId));
    observePendingSession(state.ownerId, state.fence);
    const tracker = makeTracker([], row);
    rememberTracked(row.phase, journal.workItems(row.ownerId).length, tracker);
    const staged = await stageProductionObjects(execution, journal, row, tracker, archive, trace);
    return staged.phase === 'objects-ready'
      ? await publishProductionReady(execution, journal, row, tracker, trace)
      : staged;
  }

  async function inspectProductionBundle(
    file: File,
    entry: TransferEntry,
  ): Promise<ProductionBundlePreview> {
    requireRestoreInitiation();
    if (active) {
      throw new ExperimentalRestoreError(stopped === 'needs-reopen' ? 'needs-reopen' : 'busy');
    }
    const trace = startTransferTrace('import', entry);
    trace.event('preview', 'started');
    let archive: RestoreArchivePreview;
    try {
      archive = await previewRestoreArchive(file, migrateBundle, { trace });
    } catch (error) {
      throw productionPreviewFailure(error, trace);
    }
    const described = describeRestoreArchive(archive);
    const embeddedBlobIds = new Set(described.embedded.map(({ hash }) => hash));
    let matchedLocalPdfCount = 0;
    const missingLocalPdfFilenames: string[] = [];
    try {
      if (described.manifest.pdfFiles.length > 0) {
        trace.event('blob-read', 'started');
        for (const pdf of described.manifest.pdfFiles) {
          if (embeddedBlobIds.has(pdf.id)) continue;
          if (await inspectLocalPresence(pdf.id)) matchedLocalPdfCount += 1;
          else missingLocalPdfFilenames.push(pdf.filename);
        }
        trace.event('blob-read', 'ok', { count: described.manifest.pdfFiles.length });
      }
    } catch {
      trace.event('blob-read', 'error', { code: 'blob-read-failed' });
      trace.event('preview', 'error', { code: 'preview-failed' });
      throw new ExperimentalRestoreError('unavailable');
    }
    const inspection = buildProductionInspection(
      described.manifest,
      embeddedBlobIds,
      archive,
      matchedLocalPdfCount,
      missingLocalPdfFilenames,
    );
    trace.event('preview', 'ok', {
      bytes: archive.embeddedBlobBytes,
      count: archive.embeddedBlobCount,
    });
    const token = Object.freeze({});
    const preview = Object.freeze({
      filename: file.name,
      inspection,
      lease: token,
    });
    productionLeases.set(preview, {
      file,
      entry,
      archive,
      trace,
      token,
      used: false,
    });
    lastProductionEntry = entry;
    return preview;
  }

  async function startProductionRestore(
    preview: ProductionBundlePreview,
    signal?: AbortSignal,
  ): Promise<ProductionRestoreStatus> {
    requireRestoreInitiation();
    if (active) {
      throw new ExperimentalRestoreError(stopped === 'needs-reopen' ? 'needs-reopen' : 'busy');
    }
    const candidate = preview as ProductionBundlePreview | null | undefined;
    const lease =
      candidate && typeof candidate === 'object' ? productionLeases.get(candidate) : undefined;
    if (!lease || lease.token !== candidate?.lease || lease.used) {
      throw new ExperimentalRestoreError('session-changed');
    }
    lease.used = true;
    const trace = lease.trace;
    lastProductionEntry = lease.entry;
    return await action(
      signal,
      async (execution, journal) => {
        const current = await readReplaceableSession(execution, journal);
        return await runNewProductionSession(execution, journal, current, lease.archive, trace);
      },
      stopResult,
    );
  }

  async function startDirectProductionRestore(
    file: File,
    entry: TransferEntry,
    signal?: AbortSignal,
  ): Promise<ProductionRestoreStatus> {
    requireRestoreInitiation();
    return await action(
      signal,
      async (execution, journal) => {
        const current = await readReplaceableSession(execution, journal);
        const trace = startTransferTrace('import', entry);
        trace.event('preview', 'started');
        let archive: RestoreArchivePreview;
        try {
          archive = await previewRestoreArchive(file, migrateBundle, {
            trace,
            wrapSource: (source) => checkedSource(source, execution),
          });
        } catch (error) {
          execution.check();
          throw productionPreviewFailure(error, trace);
        }
        trace.event('preview', 'ok', {
          bytes: archive.embeddedBlobBytes,
          count: archive.embeddedBlobCount,
        });
        lastProductionEntry = entry;
        return await runNewProductionSession(execution, journal, current, archive, trace);
      },
      stopResult,
    );
  }

  async function resumeProductionRestore(
    file?: File,
    signal?: AbortSignal,
  ): Promise<ProductionRestoreStatus> {
    return await action(
      signal,
      async (execution, journal) => {
        const row = await execution.retry(db, () => journal.read());
        assertObserved(row);
        if (!row) throw new ExperimentalRestoreError('session-changed');
        const { ownerId } = row;
        const work = journal.workItems(ownerId);
        const receipts = await execution.retry(db, () => journal.receipts(ownerId));
        const tracker = makeTracker(receipts, row);
        observedOwner = ownerId;
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (publication.commit) {
          // A published session/receipt is terminal: never replay binary work.
          return await hydrateCommitted(
            execution,
            ownerId,
            work.length,
            tracker.verified,
            trackerCounts(tracker),
            publication.commit.missing,
          );
        }
        observePendingSession(ownerId, publication.fence);
        rememberTracked(publication.phase, work.length, tracker);
        let trace: TransferTrace | undefined;
        const getTrace = () =>
          (trace ??= startTransferTrace('import', lastProductionEntry ?? 'service'));
        let archive: RestoreArchivePreview | undefined;
        if (file) {
          if (file.size !== row.identity.size) throw new ExperimentalRestoreError('wrong-backup');
          try {
            archive = await execution.retry(db, () => preview(execution, file, getTrace()));
          } catch (error) {
            execution.check();
            if (isUnavailableRestoreSource(error))
              return rememberTracked('needs-source', work.length, tracker);
            throw new ExperimentalRestoreError('invalid-backup');
          }
          if (!sameRestoreBackup(row.identity, describeRestoreArchive(archive).identity)) {
            throw new ExperimentalRestoreError('wrong-backup');
          }
        }
        if (publication.phase !== 'objects-ready') {
          const status = await stageProductionObjects(
            execution,
            journal,
            row,
            tracker,
            archive,
            getTrace(),
          );
          if (status.phase !== 'objects-ready') return status;
        }
        return await publishProductionReady(execution, journal, row, tracker, getTrace());
      },
      stopResult,
    );
  }

  async function refreshExperimentalRestore(
    signal?: AbortSignal,
  ): Promise<ProductionRestoreStatus> {
    return await action(
      signal,
      async (execution, journal) => {
        const row = await execution.retry(db, () => journal.read());
        assertObserved(row);
        if (!row) throw new ExperimentalRestoreError('session-changed');
        const { ownerId } = row;
        const work = journal.workItems(ownerId);
        const receipts = await execution.retry(db, () => journal.receipts(ownerId));
        const tracker = makeTracker(receipts, row);
        observedOwner = ownerId;
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (!publication.commit) throw new ExperimentalRestoreError('session-changed');
        if (!productionMode) {
          rememberTracked('refresh-pending', work.length, tracker, {
            missing: publication.commit.missing,
          });
        }
        return await hydrateCommitted(
          execution,
          ownerId,
          work.length,
          tracker.verified,
          trackerCounts(tracker),
          publication.commit.missing,
        );
      },
      stopResult,
    );
  }

  async function startOverExperimentalRestore(): Promise<void> {
    const expectedOwner = observedOwner;
    return await action(undefined, async (execution, journal) => {
      const row = await execution.retry(db, () => journal.read());
      if (expectedOwner !== undefined && expectedOwner !== (row?.ownerId ?? null)) {
        throw new ExperimentalRestoreError('session-changed');
      }
      if (!row) return;
      if (productionMode && row.phase === 'published') {
        throw new ExperimentalRestoreError('session-changed');
      }
      await abandonSession(execution, journal, row, productionMode);
    });
  }

  async function discardProductionRestore(expectedSessionToken: string): Promise<void> {
    const expected = pendingSession;
    if (!expected || expected.token !== expectedSessionToken) {
      throw new ExperimentalRestoreError('session-changed');
    }
    await action(undefined, async (execution, journal) => {
      const row = await execution.retry(db, () => journal.read());
      if (row?.ownerId !== expected.ownerId || row.phase === 'published') {
        throw new ExperimentalRestoreError('session-changed');
      }
      // The journal binds its loaded fence again in the atomic abandon transaction.
      const state = await execution.retry(db, () => journal.assertPublicationOwner(row.ownerId));
      if (state.fence !== expected.fence || state.phase === 'published') {
        throw new ExperimentalRestoreError('session-changed');
      }
      await abandonSession(execution, journal, row, true);
    });
  }

  function peekExperimentalRestoreProgress(): ProductionRestoreStatus | null {
    return active && snapshot ? copyStatus(snapshot) : null;
  }

  return {
    getExperimentalRestoreStatus,
    peekExperimentalRestoreProgress,
    prepareExperimentalRestore,
    resumeExperimentalRestore,
    finishExperimentalRestore,
    refreshExperimentalRestore,
    retryExperimentalRestoreRefresh: refreshExperimentalRestore,
    startOverExperimentalRestore,
    dismissExperimentalRestore: startOverExperimentalRestore,
    getProductionStatus,
    inspectProductionBundle,
    startProductionRestore,
    startDirectProductionRestore,
    resumeProductionRestore,
    discardProductionRestore,
  };
}

export const {
  getExperimentalRestoreStatus,
  peekExperimentalRestoreProgress,
  prepareExperimentalRestore,
  resumeExperimentalRestore,
  finishExperimentalRestore,
  refreshExperimentalRestore,
  retryExperimentalRestoreRefresh,
  startOverExperimentalRestore,
  dismissExperimentalRestore,
} = createExperimentalRestore();

export function createProductionBundleRestore(options: ProductionRestoreOptions = {}) {
  const coordinator = createExperimentalRestore({ ...options, production: true });
  return {
    inspect: coordinator.inspectProductionBundle,
    start: coordinator.startProductionRestore,
    startDirect: coordinator.startDirectProductionRestore,
    status: coordinator.getProductionStatus,
    resume: coordinator.resumeProductionRestore,
    refresh: coordinator.refreshExperimentalRestore,
    discard: coordinator.discardProductionRestore,
    peek: coordinator.peekExperimentalRestoreProgress,
  };
}

export const productionBundleRestore = createProductionBundleRestore();
