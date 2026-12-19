import { clearDiagnostics, DIAGNOSTIC_STORAGE_KEY } from '../diagnostics/recorder';
import { sharedDocCache, sharedPageCache } from '../pdf/docCache';
import { type BlobStore, blobStore as defaultBlobStore } from '../storage/blobStore';
import { db as defaultDb, type HipFolioDb } from '../storage/db';

const DIAGNOSTICS_CLEAR_WAIT_MS = 1_000;

export interface ResetLocalAppDataParams {
  db?: HipFolioDb;
  blobStore?: BlobStore;
}

/**
 * Clean-slate factory reset of all local HipFolio data:
 * - Clears in-memory PDF document and rendered page caches
 * - Clears all content-addressed blobs (OPFS + IndexedDB fallback)
 * - Clears all Dexie metadata tables in a single rw transaction
 * - Removes all `hipfolio.*` localStorage keys (leaving unrelated keys intact)
 */
export async function resetLocalAppData(
  params: ResetLocalAppDataParams = {},
): Promise<{ diagnosticsCleared: boolean }> {
  const targetDb = params.db ?? defaultDb;
  const targetBlobStore = params.blobStore ?? defaultBlobStore;

  // Revoke live recorders as well as the durable checkpoint. Do not delete
  // its revocation marker outside the recorder's serialized storage protocol.
  const revokeDiagnostics = clearDiagnostics().catch(() => false);
  sharedPageCache.clear();
  await sharedDocCache.clear();

  await targetBlobStore.clear();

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
      ]);
    },
  );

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
  try {
    const diagnosticsCleared = await Promise.race([
      revokeDiagnostics,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), DIAGNOSTICS_CLEAR_WAIT_MS);
      }),
    ]);
    return { diagnosticsCleared };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
