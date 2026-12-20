import { runWithWriteActivity } from '../../state/writeActivity';
import {
  db as defaultDb,
  RESTORE_JOURNAL_KEY,
  type RestoreJournalRecord,
  type RestoreReceipt,
} from '../../storage/db';
import { isIdbDisconnect } from '../../storage/idbRecovery';
import { withBlobMutationLock } from '../../storage/restoreObjectCatalog';
import type { RestoreStorageOptions } from '../../storage/restoreObjectPhysical';
import { withRestoreObjectsLocked } from '../../storage/restoreObjects';
import { migrateBundle } from '../bundleService';
import {
  describeRestoreArchive,
  previewRestoreArchive,
  type RestoreArchivePreview,
  withArchiveExtraction,
} from './archive/archiveRestore';
import { restoreRangeSource } from './archive/ranges';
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

export interface ExperimentalRestoreStatus {
  phase: 'prepared' | 'needs-source' | 'paused' | 'needs-reopen' | 'objects-ready';
  verified: number;
  total: number;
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

function requireDevelopment(): void {
  if (!import.meta.env.DEV || import.meta.env.PROD)
    throw new ExperimentalRestoreError('unavailable');
}

/** Separate instances are useful for restart/fault tests; the UI uses the singleton below. */
export function createExperimentalRestore(
  options: RestoreStorageOptions & RestoreRecoveryOptions = {},
) {
  const db = options.db ?? defaultDb;
  let active: RestoreRecovery | undefined;
  let observedOwner: string | null | undefined;
  let snapshot: ExperimentalRestoreStatus | null = null;
  let stopped: RestoreStop | undefined;

  function remember(phase: ExperimentalRestoreStatus['phase'], total: number, verified: number) {
    snapshot = { phase, total, verified };
    return { ...snapshot };
  }

  async function action<T>(
    signal: AbortSignal | undefined,
    work: (execution: RestoreRecovery, journal: RestoreJournal) => Promise<T>,
    onStop?: (reason: RestoreStop) => T,
    mutates = true,
  ): Promise<T> {
    requireDevelopment();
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
    requireDevelopment();
    if (active && stopped && snapshot) return { ...snapshot };
    return await action(
      undefined,
      async (execution, journal) => {
        const row = await execution.retry(db, () => journal.read());
        const receipts = row ? await execution.retry(db, () => journal.receipts(row.ownerId)) : [];
        observedOwner = row?.ownerId ?? null;
        if (!row) {
          snapshot = null;
          return null;
        }
        return remember(
          row.phase,
          journal.workItems(row.ownerId).length,
          receipts.filter(isVerifiedReceipt).length,
        );
      },
      undefined,
      false,
    );
  }

  async function prepareExperimentalRestore(file: File): Promise<ExperimentalRestoreStatus> {
    return await action(undefined, async (execution, journal) => {
      const current = await execution.retry(db, () => journal.read());
      assertObserved(current);
      if (current) throw new ExperimentalRestoreError('session-changed');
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
        let verified = receipts.filter(isVerifiedReceipt).length;
        observedOwner = ownerId;
        remember(row.phase, work.length, verified);
        let archive: RestoreArchivePreview | undefined;
        if (file) {
          if (file.size !== row.identity.size) throw new ExperimentalRestoreError('wrong-backup');
          try {
            archive = await execution.retry(db, () => preview(execution, file));
          } catch (error) {
            execution.check();
            if (isUnavailableRestoreSource(error))
              return remember('needs-source', work.length, verified);
            throw new ExperimentalRestoreError('invalid-backup');
          }
          if (!sameRestoreBackup(row.identity, describeRestoreArchive(archive).identity)) {
            throw new ExperimentalRestoreError('wrong-backup');
          }
        }

        const finish = async (phase: RestoreJournalRecord['phase']) => {
          await execution.retry(db, () => journal.phase(ownerId, phase));
          return remember(phase, work.length, verified);
        };
        try {
          await finish('paused'); // A crash here leaves a resumable phase, never library publication.
          const unfinished = work.filter(({ hash }) => !existing.has(hash));
          const completed = work.filter(({ hash }) => existing.has(hash));
          const runPass = async (items: RestoreWorkItem[], write?: WriteObject) => {
            let needsSource = false;
            for (const item of items) {
              const update = (receipt?: RestoreReceipt) => {
                verified +=
                  Number(isVerifiedReceipt(receipt)) -
                  Number(isVerifiedReceipt(existing.get(item.hash)));
                if (receipt) existing.set(item.hash, receipt);
                else existing.delete(item.hash);
                remember('paused', work.length, verified);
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
          return remember(phase, work.length, verified);
        }
      },
      (phase) => {
        if (snapshot) return { ...snapshot, phase };
        throw new ExperimentalRestoreError(phase === 'needs-reopen' ? phase : 'unavailable');
      },
    );
  }

  async function startOverExperimentalRestore(): Promise<void> {
    return await action(undefined, async (execution, journal) => {
      const row = await execution.retry(db, () => journal.read());
      assertObserved(row);
      if (!row) return;
      await withRestoreObjectsLocked(
        async (objects) => {
          const owned = await execution.retry(db, () => objects.listOwnedObjects());
          await execution.retry(db, () => journal.abandon(row.ownerId));
          observedOwner = null;
          snapshot = null;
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
    });
  }

  return {
    getExperimentalRestoreStatus,
    prepareExperimentalRestore,
    resumeExperimentalRestore,
    startOverExperimentalRestore,
  };
}

export const {
  getExperimentalRestoreStatus,
  prepareExperimentalRestore,
  resumeExperimentalRestore,
  startOverExperimentalRestore,
} = createExperimentalRestore();
