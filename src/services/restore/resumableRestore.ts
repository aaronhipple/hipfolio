import { hydrateAppState } from '../../state/appState';
import { runWithWriteActivity } from '../../state/writeActivity';
import {
  db as defaultDb,
  RESTORE_JOURNAL_KEY,
  type RestoreJournalRecord,
  type RestoreReceipt,
  readLibraryControl,
} from '../../storage/db';
import { isIdbDisconnect } from '../../storage/idbRecovery';
import { withBlobMutationLock } from '../../storage/restoreObjectCatalog';
import type { RestoreStorageOptions } from '../../storage/restoreObjectPhysical';
import { withRestoreObjectsLocked } from '../../storage/restoreObjects';
import {
  type ActiveRestoreLabMode,
  canInitiateExperimentalRestore,
  RESTORE_LAB_MODE,
} from '../../utils/restoreLab';
import { migrateBundle } from '../bundleService';
import {
  describeRestoreArchive,
  previewRestoreArchive,
  type RestoreArchivePreview,
  withArchiveExtraction,
} from './archive/archiveRestore';
import { restoreRangeSource } from './archive/ranges';
import {
  publishRestore,
  type RestoreCommit,
  type RestorePublicationProgress,
  readRestoreCommit,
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

export interface ExperimentalRestoreStatus {
  phase: ExperimentalRestorePhase;
  verified: number;
  total: number;
  written: number;
  reused: number;
  progress?: RestorePublicationProgress;
  missing?: number;
}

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

function copyStatus(status: ExperimentalRestoreStatus): ExperimentalRestoreStatus {
  return {
    ...status,
    ...(status.progress ? { progress: { ...status.progress } } : {}),
  };
}

type ErrorCode =
  'wrong-backup' | 'invalid-backup' | 'busy' | 'session-changed' | 'needs-reopen' | 'unavailable';
const MESSAGES: Record<ErrorCode, string> = {
  'wrong-backup': 'Select the original backup to continue.',
  'invalid-backup': 'Could not validate the selected backup.',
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
  RestoreRecoveryOptions & { restoreLabMode?: ActiveRestoreLabMode };

/** Separate instances are useful for restart/fault tests; the UI uses the singleton below. */
export function createExperimentalRestore(options: ExperimentalRestoreOptions = {}) {
  const labMode = options.restoreLabMode === undefined ? RESTORE_LAB_MODE : options.restoreLabMode;
  const db = options.db ?? defaultDb;
  let active: RestoreRecovery | undefined;
  let observedOwner: string | null | undefined;
  let snapshot: ExperimentalRestoreStatus | null = null;
  let stopped: RestoreStop | undefined;
  // Hydration success is remembered only in this page/coordinator's memory.
  let hydratedOwner: string | null = null;

  function requireRestoreLab(): void {
    if (labMode === null) throw new ExperimentalRestoreError('unavailable');
  }

  function requireRestoreInitiation(): void {
    if (!canInitiateExperimentalRestore(labMode)) {
      throw new ExperimentalRestoreError('unavailable');
    }
  }

  function remember(
    phase: ExperimentalRestorePhase,
    total: number,
    verified: number,
    extra?: {
      written?: number;
      reused?: number;
      progress?: RestorePublicationProgress;
      missing?: number;
    },
  ) {
    snapshot = {
      phase,
      total,
      verified,
      written: extra?.written ?? 0,
      reused: extra?.reused ?? 0,
      ...(extra?.progress ? { progress: { ...extra.progress } } : {}),
      ...(extra?.missing !== undefined ? { missing: extra.missing } : {}),
    };
    return copyStatus(snapshot);
  }

  function stopResult(phase: RestoreStop): ExperimentalRestoreStatus {
    if (snapshot) return copyStatus({ ...snapshot, phase });
    throw new ExperimentalRestoreError(phase === 'needs-reopen' ? phase : 'unavailable');
  }

  async function abandonSession(
    execution: RestoreRecovery,
    journal: RestoreJournal,
    row: RestoreJournalRecord,
  ): Promise<void> {
    await withRestoreObjectsLocked(
      async (objects) => {
        const owned = await execution.retry(db, () => objects.listOwnedObjects());
        await execution.retry(db, () => journal.abandon(row.ownerId));
        observedOwner = null;
        snapshot = null;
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
    counts: { written: number; reused: number },
    missing: number,
  ): Promise<ExperimentalRestoreStatus> {
    try {
      execution.check();
      hydratedOwner = null;
      await hydrateAppState(db);
      execution.heartbeat();
      hydratedOwner = ownerId;
      return remember('published', total, verified, { ...counts, missing });
    } catch {
      execution.check(); // Pause cancellation and timeout still own the action outcome.
      hydratedOwner = null;
      return remember('refresh-pending', total, verified, { ...counts, missing });
    }
  }

  type PublicationState =
    | { commit: RestoreCommit }
    | { commit: undefined; phase: Exclude<RestoreJournalRecord['phase'], 'published'> };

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
      return { commit: undefined, phase: state.phase };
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

  async function preview(execution: RestoreRecovery, input: File): Promise<RestoreArchivePreview> {
    const source = restoreRangeSource(input);
    return await previewRestoreArchive(
      {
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
              throw new RestoreSourceError(
                new DOMException('Inexact backup read', 'NotReadableError'),
              );
            }
            return bytes;
          }),
      },
      migrateBundle,
    );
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
        const existing = new Map(receipts.map((receipt) => [receipt.hash, receipt]));
        const initialCounts = countReceipts(receipts);
        let verified = initialCounts.verified;
        let written = initialCounts.written;
        let reused = initialCounts.reused;
        observedOwner = ownerId;
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (publication.commit) {
          // A published session/receipt is terminal: never replay binary work.
          if (hydratedOwner === ownerId) {
            return remember('published', work.length, verified, {
              written,
              reused,
              missing: publication.commit.missing,
            });
          }
          return await hydrateCommitted(
            execution,
            ownerId,
            work.length,
            verified,
            { written, reused },
            publication.commit.missing,
          );
        }
        remember(publication.phase, work.length, verified, { written, reused });
        let archive: RestoreArchivePreview | undefined;
        if (file) {
          if (file.size !== row.identity.size) throw new ExperimentalRestoreError('wrong-backup');
          try {
            archive = await execution.retry(db, () => preview(execution, file));
          } catch (error) {
            execution.check();
            if (isUnavailableRestoreSource(error))
              return remember('needs-source', work.length, verified, { written, reused });
            throw new ExperimentalRestoreError('invalid-backup');
          }
          if (!sameRestoreBackup(row.identity, describeRestoreArchive(archive).identity)) {
            throw new ExperimentalRestoreError('wrong-backup');
          }
        }

        const finish = async (phase: RestoreJournalRecord['phase']) => {
          await execution.retry(db, () => journal.phase(ownerId, phase));
          return remember(phase, work.length, verified, { written, reused });
        };
        try {
          await finish('paused'); // A crash here leaves a resumable phase, never library publication.
          const unfinished = work.filter(({ hash }) => !existing.has(hash));
          const completed = work.filter(({ hash }) => existing.has(hash));
          const runPass = async (items: RestoreWorkItem[], write?: WriteObject) => {
            let needsSource = false;
            for (const item of items) {
              const update = (receipt?: RestoreReceipt) => {
                const previous = existing.get(item.hash);
                verified +=
                  Number(isVerifiedReceipt(receipt)) - Number(isVerifiedReceipt(previous));
                written +=
                  Number(receipt?.disposition === 'written') -
                  Number(previous?.disposition === 'written');
                reused +=
                  Number(receipt?.disposition === 'reused') -
                  Number(previous?.disposition === 'reused');
                if (receipt) existing.set(item.hash, receipt);
                else existing.delete(item.hash);
                remember('paused', work.length, verified, { written, reused });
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
          const needsSource = archive
            ? await withArchiveExtraction(archive, process)
            : await process();
          return await finish(needsSource ? 'needs-source' : 'objects-ready');
        } catch (error) {
          execution.check();
          if (error instanceof ExperimentalRestoreError) throw error;
          const phase = isUnavailableRestoreSource(error)
            ? 'needs-source'
            : isIdbDisconnect(error)
              ? 'needs-reopen'
              : 'paused';
          return remember(phase, work.length, verified, { written, reused });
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
        const existing = new Map(receipts.map((receipt) => [receipt.hash, receipt]));
        const initialCounts = countReceipts(receipts);
        let verified = initialCounts.verified;
        let written = initialCounts.written;
        let reused = initialCounts.reused;
        observedOwner = ownerId;
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (publication.commit) {
          if (hydratedOwner === ownerId) {
            return remember('published', work.length, verified, {
              written,
              reused,
              missing: publication.commit.missing,
            });
          }
          return await hydrateCommitted(
            execution,
            ownerId,
            work.length,
            verified,
            { written, reused },
            publication.commit.missing,
          );
        }
        remember(publication.phase, work.length, verified, { written, reused });
        if (publication.phase !== 'objects-ready') {
          return remember(publication.phase, work.length, verified, { written, reused });
        }

        // Re-prove every locally staged/reused binary before metadata can be published.
        let needsSource = false;
        for (const item of work) {
          const update = (receipt?: RestoreReceipt) => {
            const previous = existing.get(item.hash);
            verified += Number(isVerifiedReceipt(receipt)) - Number(isVerifiedReceipt(previous));
            written +=
              Number(receipt?.disposition === 'written') -
              Number(previous?.disposition === 'written');
            reused +=
              Number(receipt?.disposition === 'reused') -
              Number(previous?.disposition === 'reused');
            if (receipt) existing.set(item.hash, receipt);
            else existing.delete(item.hash);
            remember('objects-ready', work.length, verified, { written, reused });
          };
          const receipt = await execution.retry(db, () =>
            resolveItem(execution, journal, row, item, update),
          );
          update(receipt);
          if (!receipt) needsSource = true;
        }
        if (needsSource) {
          await execution.retry(db, () => journal.phase(ownerId, 'needs-source'));
          return remember('needs-source', work.length, verified, { written, reused });
        }

        remember('publishing', work.length, verified, { written, reused });
        const result = await publishRestore({
          db,
          row,
          receipts: Array.from(existing.values()),
          journal,
          execution,
          onProgress: (progress) => {
            execution.heartbeat();
            remember('publishing', work.length, verified, { written, reused, progress });
          },
        });
        return await hydrateCommitted(
          execution,
          ownerId,
          work.length,
          verified,
          { written, reused },
          result.missing,
        );
      },
      stopResult,
    );
  }

  async function refreshExperimentalRestore(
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
        const counts = countReceipts(receipts);
        observedOwner = ownerId;
        const publication = await readPublicationState(execution, journal, row, receipts);
        if (!publication.commit) throw new ExperimentalRestoreError('session-changed');
        remember('refresh-pending', work.length, counts.verified, {
          written: counts.written,
          reused: counts.reused,
          missing: publication.commit.missing,
        });
        return await hydrateCommitted(
          execution,
          ownerId,
          work.length,
          counts.verified,
          { written: counts.written, reused: counts.reused },
          publication.commit.missing,
        );
      },
      stopResult,
    );
  }

  async function startOverExperimentalRestore(): Promise<void> {
    return await action(undefined, async (execution, journal) => {
      const row = await execution.retry(db, () => journal.read());
      assertObserved(row);
      if (!row) return;
      await abandonSession(execution, journal, row);
    });
  }

  function peekExperimentalRestoreProgress(): ExperimentalRestoreStatus | null {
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
