import { type BlobSelection, db } from './db';
import { withLibrary } from './libraryRepository';
import {
  isFsError,
  opfsRoot,
  PRIVATE_OPFS_DIRECTORY,
  type RestoreStorageOptions,
  readOpfsFile,
  readPrivateIdbBlob,
} from './restoreObjectPhysical';

const BLOB_MUTATION_LOCK = 'hipfolio:blob-mutation';
let localTail: Promise<unknown> = Promise.resolve();

/** Acquire once at the outer mutation boundary. Not reentrant. */
export async function withBlobMutationLock<T>(
  callback: () => Promise<T>,
  required = false,
  locks: RestoreStorageOptions['locks'] = globalThis.navigator?.locks,
  waitingSignal?: AbortSignal,
): Promise<T> {
  if (typeof locks?.request === 'function') {
    // A failed request is not permission to switch to a process-local lock.
    return await locks.request(
      BLOB_MUTATION_LOCK,
      { mode: 'exclusive', signal: waitingSignal },
      callback,
    );
  }
  if (required) throw new Error('Restore requires cross-context Web Locks');
  const result = localTail.then(callback);
  localTail = result.then(
    () => undefined,
    () => undefined,
  );
  return await result;
}

type SelectedRead =
  | { blob: Blob | null | undefined }
  | {
      directory: string;
      name: string;
      size?: number;
    };

export async function readSelectedBlob(
  hash: string,
  options: RestoreStorageOptions = {},
): Promise<Blob | null | undefined> {
  const targetDb = options.db ?? db;
  // Read the active bank's locator and any IDB payload in the same snapshot,
  // so publication and cleanup can't strand a reader on the previous selection.
  const resolve = () =>
    withLibrary(
      targetDb,
      'r',
      ['blobCatalog'],
      async ({ blobCatalog }): Promise<SelectedRead> => {
        const selection = await blobCatalog.get(hash);
        if (!selection) return { blob: undefined };
        switch (selection.kind) {
          case 'legacy-opfs':
            return { directory: 'blobs', name: hash };
          case 'legacy-idb': {
            const record = await targetDb.blobs.get(hash);
            return {
              blob: record?.bytes.byteLength
                ? new Blob([record.bytes as Uint8Array<ArrayBuffer>])
                : null,
            };
          }
          case 'private': {
            const record = await targetDb.restoreObjects.get(selection.objectId);
            if (
              record?.state !== 'verified' ||
              record.hash !== hash ||
              !Number.isSafeInteger(record.size) ||
              record.size < 1
            ) {
              return { blob: null };
            }
            if (record.backend === 'opfs') {
              return { directory: PRIVATE_OPFS_DIRECTORY, name: record.id, size: record.size };
            }
            return { blob: await readPrivateIdbBlob(targetDb, record) };
          }
        }
      },
      [targetDb.blobs, targetDb.restoreObjects, targetDb.blobChunks],
    );

  let selected = await resolve();
  while ('directory' in selected) {
    // The IDB snapshot has ended; OPFS cleanup can now race this lookup.
    const file = await readOpfsFile(options, selected.directory, selected.name);
    if (file?.size && (selected.size === undefined || selected.size === file.size)) return file;
    const next = await resolve();
    if (
      'directory' in next &&
      next.directory === selected.directory &&
      next.name === selected.name &&
      next.size === selected.size
    ) {
      return null;
    }
    selected = next;
  }
  return selected.blob;
}

export async function listSelectedHashes(options: RestoreStorageOptions = {}): Promise<string[]> {
  const targetDb = options.db ?? db;
  return await withLibrary(targetDb, 'r', ['blobCatalog'], async ({ blobCatalog }) => {
    return (await blobCatalog.toCollection().primaryKeys()) as string[];
  });
}

/** Caller holds the mutation lock. Dropping a selection is never physical cleanup. */
export async function removeSelectedBlob(
  hash: string,
  options: RestoreStorageOptions = {},
): Promise<void> {
  const targetDb = options.db ?? db;
  await withLibrary(targetDb, 'rw', ['blobCatalog'], async ({ blobCatalog }) => {
    await blobCatalog.delete(hash);
  });
}

/** Caller holds the mutation lock and also clears legacy OPFS and all v2 IDB tables. */
export async function clearPrivateOpfsObjectsForReset(
  options: RestoreStorageOptions = {},
): Promise<void> {
  const root = await opfsRoot(options);
  if (!root) {
    // A context with no OPFS access cannot certify reset of recorded OPFS data.
    if (await (options.db ?? db).restoreObjects.filter((row) => row.backend === 'opfs').first()) {
      throw new Error('Cannot verify reset of private OPFS objects');
    }
    return;
  }
  try {
    await root.removeEntry(PRIVATE_OPFS_DIRECTORY, { recursive: true });
  } catch (error) {
    if (!isFsError(error, 'NotFoundError')) throw error;
  }
  try {
    await root.getDirectoryHandle(PRIVATE_OPFS_DIRECTORY);
  } catch (error) {
    if (isFsError(error, 'NotFoundError')) return;
    throw error;
  }
  throw new Error('Private OPFS namespace remains after reset');
}

export type { BlobSelection };
