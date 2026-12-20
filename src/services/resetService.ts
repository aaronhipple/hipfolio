import type { Table } from 'dexie';
import { clearDiagnostics, DIAGNOSTIC_STORAGE_KEY } from '../diagnostics/recorder';
import { sharedDocCache, sharedPageCache } from '../pdf/docCache';
import {
  AutoBlobStore,
  type BlobStore,
  clearOpfsBlobStorageForReset,
  blobStore as defaultBlobStore,
  IdbBlobStore,
  OpfsBlobStore,
} from '../storage/blobStore';
import {
  advanceResetEpoch,
  blobStorageTables,
  db as defaultDb,
  type HipFolioDb,
  libraryBank,
  libraryInfrastructureTables,
} from '../storage/db';
import {
  clearPrivateOpfsObjectsForReset,
  withBlobMutationLock,
} from '../storage/restoreObjectCatalog';

const DIAGNOSTICS_CLEAR_WAIT_MS = 1_000;

export interface ResetLocalAppDataParams {
  db?: HipFolioDb;
  blobStore?: BlobStore;
}

async function resetPrivateOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
  if (typeof storage?.getDirectory !== 'function') return null;
  const root = await storage.getDirectory();
  // Legacy mocks may expose only the blobs directory. A real OPFS root always
  // supports recursive removal; if rows claim private OPFS data, core refuses
  // to certify reset when this returns null.
  if (typeof (root as { removeEntry?: unknown }).removeEntry !== 'function') return null;
  return root;
}

function readErrorMessage(error: unknown): string {
  try {
    if (error instanceof Error) return error.message || error.name;
    return String(error);
  } catch {
    return 'unknown error';
  }
}

/**
 * Clean-slate factory reset of all local HipFolio data:
 * - Clears in-memory PDF document and rendered page caches
 * - Clears and verifies all content-addressed blobs in both OPFS and IndexedDB
 * - Clears all Dexie metadata tables (including the IDB blob fallback) and verifies blobs empty
 * - Removes all `hipfolio.*` localStorage keys (leaving unrelated keys intact)
 */
export async function resetLocalAppData(
  params: ResetLocalAppDataParams = {},
): Promise<{ diagnosticsCleared: boolean }> {
  const targetDb = params.db ?? defaultDb;
  const targetBlobStore = params.blobStore ?? defaultBlobStore;
  const failures: Array<{ step: string; error: unknown }> = [];

  // Revoke live recorders as well as the durable checkpoint. Do not delete
  // its revocation marker outside the recorder's serialized storage protocol.
  const revokeDiagnostics = clearDiagnostics().catch(() => false);
  try {
    sharedPageCache.clear();
  } catch (error) {
    failures.push({ step: 'page cache', error });
  }
  try {
    await sharedDocCache.clear();
  } catch (error) {
    failures.push({ step: 'document cache', error });
  }

  let fenceAdvanced = false;
  try {
    await withBlobMutationLock(async () => {
      // Invalidate any in-flight legacy restore before deleting storage by
      // advancing the durable cross-context reset epoch. The control table is
      // deliberately not cleared below: only this fencing metadata survives
      // reset, and all other local metadata/blobs are cleared. Publication
      // re-reads the epoch under the same shared lock before writing metadata.
      await advanceResetEpoch(targetDb);
      fenceAdvanced = true;
      if (targetBlobStore instanceof AutoBlobStore) {
        // AutoBlobStore's unlocked helper clears and verifies legacy OPFS and
        // IndexedDB regardless of which backend would currently be selected.
        try {
          await targetBlobStore.clearLegacyUnlocked();
        } catch (error) {
          failures.push({ step: 'blob stores', error });
        }
      } else {
        // Even when the injected store uses only IndexedDB, stale entries may
        // remain in OPFS from another backend/session. Only a genuinely absent
        // OPFS API is skipped; access/removal/enumeration errors are surfaced.
        try {
          await clearOpfsBlobStorageForReset();
        } catch (error) {
          failures.push({ step: 'OPFS blob store', error });
        }
        try {
          if (targetBlobStore instanceof IdbBlobStore) {
            await targetBlobStore.clearUnlocked();
          } else if (targetBlobStore instanceof OpfsBlobStore) {
            await targetBlobStore.clearUnlocked();
          } else {
            await targetBlobStore.clear();
          }
        } catch (error) {
          failures.push({ step: 'blob store', error });
        }
      }

      let privateOpfsCleared = false;
      try {
        await clearPrivateOpfsObjectsForReset({
          db: targetDb,
          getOpfsRoot: resetPrivateOpfsRoot,
        });
        privateOpfsCleared = true;
      } catch (error) {
        failures.push({ step: 'private OPFS', error });
      }

      // Preserve physical private restore evidence (objects, chunks and any
      // catalog references) when OPFS cleanup could not be verified. Clearing
      // those rows would let a retry with OPFS inaccessible certify success
      // while private files may still exist. Session/journal coordination is
      // not physical evidence: always invalidate it in the same metadata
      // transaction so a reset control change cannot leave a matchable stale
      // stage, journal, commit or receipt behind.
      const bankA = libraryBank(targetDb, 'A');
      const bankB = libraryBank(targetDb, 'B');
      const bankAEntities = Object.values(bankA).filter(
        (table) => table.name !== bankA.blobCatalog.name,
      );
      const bankBEntities = Object.values(bankB).filter(
        (table) => table.name !== bankB.blobCatalog.name,
      );
      const tableMap = new Map<string, Table>();
      for (const table of Object.values(bankA)) tableMap.set(table.name, table);
      for (const table of Object.values(bankB)) tableMap.set(table.name, table);
      tableMap.set(targetDb.blobs.name, targetDb.blobs);
      tableMap.set(targetDb.restoreObjects.name, targetDb.restoreObjects);
      tableMap.set(targetDb.blobChunks.name, targetDb.blobChunks);
      tableMap.set(targetDb.restoreJournal.name, targetDb.restoreJournal);
      tableMap.set(targetDb.restoreReceipts.name, targetDb.restoreReceipts);
      tableMap.set(targetDb.libraryControl.name, targetDb.libraryControl);
      tableMap.set(targetDb.restoreStage.name, targetDb.restoreStage);
      tableMap.set(targetDb.restoreCommits.name, targetDb.restoreCommits);
      const allResetNames = new Set<string>([
        ...bankAEntities.map((table) => table.name),
        ...bankBEntities.map((table) => table.name),
        ...libraryInfrastructureTables,
        ...blobStorageTables,
        'blobs',
      ]);
      const alwaysClearNames = new Set<string>([
        ...bankAEntities.map((table) => table.name),
        ...bankBEntities.map((table) => table.name),
        'blobs',
        'libraryControl',
        targetDb.restoreJournal.name,
        targetDb.restoreReceipts.name,
        targetDb.restoreStage.name,
        targetDb.restoreCommits.name,
      ]);
      const clearNames = privateOpfsCleared
        ? [...allResetNames]
        : [...alwaysClearNames].filter((name) => allResetNames.has(name));
      const clearTables = clearNames.map((name) => tableMap.get(name) ?? targetDb.table(name));
      try {
        await targetDb.transaction('rw', clearTables, async () => {
          await Promise.all(clearTables.map((table) => table.clear()));
        });
        for (const table of clearTables) {
          const remaining = await table.toCollection().primaryKeys();
          if (remaining.length > 0) {
            const label = table.name === 'blobs' ? 'blob' : table.name;
            throw new Error(
              `IndexedDB ${label} reset verification failed: ${remaining.length} entries still present`,
            );
          }
        }
      } catch (error) {
        failures.push({ step: 'library metadata', error });
      }

      try {
        const remaining = await targetBlobStore.listHashes();
        if (remaining.length > 0) {
          throw new Error(
            `Blob store reset verification failed: ${remaining.length} entries still present`,
          );
        }
      } catch (error) {
        failures.push({ step: 'blob store verification', error });
      }
    }, false);
  } catch (error) {
    failures.push({ step: fenceAdvanced ? 'storage lock' : 'reset fence', error });
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith('hipfolio.') && key !== DIAGNOSTIC_STORAGE_KEY) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Guarded for SSR/Node/private browsing environments
  }

  // The library reset above does not depend on diagnostics. Only the decision
  // to reload waits briefly for revocation, so a stalled lock cannot trap reset.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let diagnosticsCleared = false;
  try {
    diagnosticsCleared = await Promise.race([
      revokeDiagnostics,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), DIAGNOSTICS_CLEAR_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (failures.length > 0) {
    const message = failures
      .map(({ step, error }) => `${step}: ${readErrorMessage(error)}`)
      .join('; ');
    throw new Error(`Reset incomplete: ${message}`, { cause: failures[0].error });
  }
  return { diagnosticsCleared };
}
