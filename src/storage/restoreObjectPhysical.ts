import type { HipFolioDb, RestoreObjectRecord } from './db';
import { StreamingSha256 } from './hash';

import type { PrivateOpfsWorkerPort, PrivateOpfsWriter } from './restoreObjectSync';
import { PRIVATE_OPFS_DIRECTORY, RESTORE_OBJECT_CHUNK_BYTES } from './restoreObjectSyncProtocol';

export { PRIVATE_OPFS_DIRECTORY, RESTORE_OBJECT_CHUNK_BYTES };

export interface RestoreStorageOptions {
  db?: HipFolioDb;
  /** null means OPFS is unavailable, not that opening it failed. */
  getOpfsRoot?: () => Promise<FileSystemDirectoryHandle | null>;
  locks?: Pick<LockManager, 'request'> | null;
  /** Test injection for the experimental private writer; null denotes an absent Worker API. */
  createPrivateOpfsWorker?: () => PrivateOpfsWorkerPort | null;
}

export function isFsError(error: unknown, name: string): boolean {
  return error instanceof DOMException && error.name === name;
}

export async function opfsRoot(
  options: RestoreStorageOptions,
): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (options.getOpfsRoot) return await options.getOpfsRoot();
    const storage = globalThis.navigator?.storage;
    return typeof storage?.getDirectory === 'function' ? await storage.getDirectory() : null;
  } catch (error) {
    if (isFsError(error, 'NotSupportedError')) return null;
    throw error;
  }
}

export async function readOpfsFile(
  options: RestoreStorageOptions,
  dir: string,
  name: string,
  check?: () => void,
  requireRoot = false,
): Promise<File | null> {
  check?.();
  const root = await opfsRoot(options);
  check?.();
  if (!root) {
    if (requireRoot) throw new Error('Cannot read recorded private OPFS object');
    return null;
  }
  try {
    const directory = await root.getDirectoryHandle(dir);
    check?.();
    const handle = await directory.getFileHandle(name);
    check?.();
    return await handle.getFile();
  } catch (error) {
    if (isFsError(error, 'NotFoundError')) return null;
    throw error;
  }
}

/** Uses the real isolated target, never a legacy path or a cached capability probe. */
export async function openOpfsWriter(
  root: FileSystemDirectoryHandle,
  options: RestoreStorageOptions,
  id: string,
  check: () => void,
  markUnsettled: () => void,
): Promise<PrivateOpfsWriter | null> {
  const dir = await root.getDirectoryHandle(PRIVATE_OPFS_DIRECTORY, { create: true });
  check();
  const file = await dir.getFileHandle(id, { create: true });
  check();
  if (typeof file.createWritable === 'function') {
    try {
      const stream = await file.createWritable({ keepExistingData: false });
      return {
        writeAt: (position, bytes) =>
          stream.write({
            type: 'write',
            position,
            data: bytes as Uint8Array<ArrayBuffer>,
          }),
        seal: () => stream.close(),
        abort: () => stream.abort(),
      };
    } catch (error) {
      if (!isFsError(error, 'NotSupportedError')) throw error;
    }
  }
  // Safari 18 may expose OPFS only through a worker sync handle. This dynamic
  // branch belongs only to the dev writer, not the canonical readers/reset.
  if (import.meta.env.DEV && !import.meta.env.PROD) {
    check();
    const { openPrivateOpfsSyncWriter } = await import('./restoreObjectSync');
    check();
    const sync = await openPrivateOpfsSyncWriter(
      id,
      markUnsettled,
      options.createPrivateOpfsWorker,
    );
    if (sync) return sync;
  }
  check();
  // Do not change the recorded backend until the unused OPFS stub is gone.
  try {
    await dir.removeEntry(id);
  } catch (error) {
    if (!isFsError(error, 'NotFoundError')) throw error;
  }
  return null;
}

export async function removePrivateBytes(
  db: HipFolioDb,
  options: RestoreStorageOptions,
  record: RestoreObjectRecord,
  check?: () => void,
): Promise<void> {
  check?.();
  if (record.backend === 'idb') {
    await db.blobChunks.where('objectId').equals(record.id).delete();
    return;
  }
  const root = await opfsRoot(options);
  check?.();
  // Do not forget a possibly extant object just because this context can't see it.
  if (!root) throw new Error('Cannot verify removal of private OPFS object');
  try {
    const dir = await root.getDirectoryHandle(PRIVATE_OPFS_DIRECTORY);
    check?.();
    await dir.removeEntry(record.id);
  } catch (error) {
    if (!isFsError(error, 'NotFoundError')) throw error;
  }
}

export async function proveBlob(
  blob: Blob,
  hash: string,
  check: () => void,
  onProgress?: () => void,
): Promise<boolean> {
  const sha = new StreamingSha256();
  for (let offset = 0; offset < blob.size; ) {
    check();
    const end = Math.min(offset + RESTORE_OBJECT_CHUNK_BYTES, blob.size);
    const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    check();
    if (bytes.byteLength !== end - offset) throw new Error('Inexact OPFS proof read');
    sha.update(bytes);
    onProgress?.();
    offset = end;
  }
  check();
  return blob.size > 0 && sha.digestHex() === hash;
}

export function proveLegacyIdb(bytes: Uint8Array, hash: string): boolean {
  const sha = new StreamingSha256();
  // Legacy records are a single row; IndexedDB materializes that row upfront.
  for (let offset = 0; offset < bytes.byteLength; offset += RESTORE_OBJECT_CHUNK_BYTES) {
    sha.update(bytes.subarray(offset, offset + RESTORE_OBJECT_CHUNK_BYTES));
  }
  return bytes.byteLength > 0 && sha.digestHex() === hash;
}

/** Read fresh by primary key, one bounded row at a time. Never bulk-load proof data. */
async function visitChunks(
  db: HipFolioDb,
  record: RestoreObjectRecord,
  visit: (data: Blob) => void | Promise<void>,
  check: () => void,
): Promise<boolean> {
  const { id, size, chunkCount } = record;
  if (
    chunkCount === undefined ||
    !Number.isSafeInteger(chunkCount) ||
    chunkCount < 1 ||
    chunkCount > size
  ) {
    return false;
  }
  if ((await db.blobChunks.where('objectId').equals(id).count()) !== chunkCount) return false;
  let offset = 0;
  for (let index = 0; index < chunkCount; index++) {
    check();
    const chunk = await db.blobChunks.get([id, index]);
    if (!chunk || chunk.offset !== offset || !(chunk.data instanceof Blob)) return false;
    const length = chunk.data.size;
    if (length === 0 || length > RESTORE_OBJECT_CHUNK_BYTES || length > size - offset) return false;
    check();
    await visit(chunk.data);
    offset += length;
  }
  check();
  return offset === size;
}

export async function provePrivateBytes(
  db: HipFolioDb,
  options: RestoreStorageOptions,
  record: RestoreObjectRecord,
  check: () => void,
  onProgress?: () => void,
): Promise<boolean> {
  if (record.backend === 'opfs') {
    const file = await readOpfsFile(options, PRIVATE_OPFS_DIRECTORY, record.id, check, true);
    check();
    return (
      file !== null &&
      file.size === record.size &&
      (await proveBlob(file, record.hash, check, onProgress))
    );
  }
  const sha = new StreamingSha256();
  const complete = await visitChunks(
    db,
    record,
    async (data) => {
      const bytes = new Uint8Array(await data.arrayBuffer());
      check();
      if (bytes.byteLength !== data.size) throw new Error('Inexact IDB proof read');
      sha.update(bytes);
      onProgress?.();
    },
    check,
  );
  return complete && sha.digestHex() === record.hash;
}

export async function readPrivateIdbBlob(
  db: HipFolioDb,
  record: RestoreObjectRecord,
): Promise<Blob | null> {
  // Ordinary Blob consumers need the whole logical Blob; build from Blob parts
  // without materializing their byte arrays. The proof path does not assemble it.
  const parts: Blob[] = [];
  const complete = await visitChunks(
    db,
    record,
    (data) => {
      parts.push(data);
    },
    () => {},
  );
  return complete ? new Blob(parts) : null;
}
