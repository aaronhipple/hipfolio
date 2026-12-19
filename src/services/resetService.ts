import { clearDiagnostics, DIAGNOSTIC_STORAGE_KEY } from '../diagnostics/recorder';
import { sharedDocCache, sharedPageCache } from '../pdf/docCache';
import {
  AutoBlobStore,
  type BlobStore,
  clearOpfsBlobStorageForReset,
  blobStore as defaultBlobStore,
} from '../storage/blobStore';
import { db as defaultDb, type HipFolioDb } from '../storage/db';

const DIAGNOSTICS_CLEAR_WAIT_MS = 1_000;

export interface ResetLocalAppDataParams {
  db?: HipFolioDb;
  blobStore?: BlobStore;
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

  if (targetBlobStore instanceof AutoBlobStore) {
    // AutoBlobStore.clear clears and verifies both OPFS and IndexedDB
    // regardless of which backend would currently be selected for writes.
    try {
      await targetBlobStore.clear();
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
      await targetBlobStore.clear();
    } catch (error) {
      failures.push({ step: 'blob store', error });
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
  }

  try {
    await targetDb.transaction(
      'rw',
      [
        targetDb.projects,
        targetDb.books,
        targetDb.pdfFiles,
        targetDb.songs,
        targetDb.charts,
        targetDb.setlists,
        targetDb.audioTracks,
        targetDb.annotations,
        targetDb.settings,
        targetDb.blobs,
      ],
      async () => {
        await Promise.all([
          targetDb.projects.clear(),
          targetDb.books.clear(),
          targetDb.pdfFiles.clear(),
          targetDb.songs.clear(),
          targetDb.charts.clear(),
          targetDb.setlists.clear(),
          targetDb.audioTracks.clear(),
          targetDb.annotations.clear(),
          targetDb.settings.clear(),
          targetDb.blobs.clear(),
        ]);
      },
    );
    const remainingBlobs = await targetDb.blobs.toCollection().primaryKeys();
    if (remainingBlobs.length > 0) {
      throw new Error(
        `IndexedDB blob reset verification failed: ${remainingBlobs.length} entries still present`,
      );
    }
  } catch (error) {
    failures.push({ step: 'library metadata', error });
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
