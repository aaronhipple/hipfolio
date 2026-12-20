import {
  type BlobSelection,
  db,
  type HipFolioDb,
  libraryBank,
  type RestoreObjectRecord,
} from './db';
import { withLibrary } from './libraryRepository';
import { withBlobMutationLock } from './restoreObjectCatalog';
import {
  openOpfsWriter,
  opfsRoot,
  PRIVATE_OPFS_DIRECTORY,
  proveBlob,
  proveLegacyIdb,
  provePrivateBytes,
  RESTORE_OBJECT_CHUNK_BYTES,
  type RestoreStorageOptions,
  readOpfsFile,
  removePrivateBytes,
} from './restoreObjectPhysical';
import type { PrivateOpfsWriter } from './restoreObjectSync';

const TEMPORARY_OWNER_PREFIX = 'restore-temporary:';

export interface RestoreObjectOptions extends RestoreStorageOptions {
  /** Stable journal/session identity; omit for a fresh, recoverably temporary owner. */
  ownerId?: string;
  /** Opt in with a stable ownerId to keep verified and ambiguous objects after scope exit. */
  retainAmbiguous?: boolean;
  /** Revokes dispatch after an execution is paused/timed out. */
  checkCurrent?: () => void;
  /** Bounded byte I/O or durable receipt acknowledgement. */
  onProgress?: () => void;
}

export interface RestoreObjectTarget {
  readonly objectId: string;
  writeAt(offset: number, bytes: Uint8Array): Promise<void>;
  /** Call only after validating the archive source AND every physical repeat. */
  seal(): Promise<void>;
  discard(): Promise<void>;
}

interface ProvenLocalCandidate {
  selection: BlobSelection;
  size: number;
}

export interface ScopedRestoreObjects {
  readonly ownerId: string;
  openTarget(hash: string, size: number): Promise<RestoreObjectTarget>;
  /** SHA proof only; does not change the locator used by ordinary reads. */
  proveLocal(hash: string): Promise<number | null>;
  /** Use the returned locator at future publication; ordinary reads may resolve differently. */
  proveLocalCandidate(hash: string): Promise<ProvenLocalCandidate | null>;
  proveSelection(selection: BlobSelection): Promise<ProvenLocalCandidate | null>;
  hasLocal(hash: string): Promise<boolean>;
  listOwnedObjects(hash?: string): Promise<RestoreObjectRecord[]>;
  /** A source-validated row with a lost physical seal ack is eligible for full reproof. */
  reproveOwnedObject(id: string): Promise<RestoreObjectRecord | null>;
  releaseOwnedObject(id: string): Promise<void>;
  discardOwnedObject(id: string): Promise<void>;
  cleanReleasedObject(id: string): Promise<void>;
  collectGarbage(): Promise<{ removed: number; deferred: number }>;
  /** Test/dev only. No production caller should publish through these APIs. */
  selectObjectForTesting(id: string): Promise<boolean>;
  selectProvenLocalForTesting(hash: string): Promise<boolean>;
}

interface OpenAttempt {
  record: RestoreObjectRecord;
  writer?: PrivateOpfsWriter;
  offset: number;
  chunkCount: number;
  writable: boolean;
}

function assertHash(hash: string): void {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid restore object hash');
}

/** Neither normal library routes nor metadata publication use this experimental scope. */
export async function withRestoreObjects<T>(
  callback: (objects: ScopedRestoreObjects) => Promise<T>,
  options: RestoreObjectOptions = {},
): Promise<T> {
  return await withBlobMutationLock(
    () => withRestoreObjectsLocked(callback, options),
    true,
    options.locks,
  );
}

/** Internal restore coordinator seam. The caller must already hold the origin blob lock. */
export async function withRestoreObjectsLocked<T>(
  callback: (objects: ScopedRestoreObjects) => Promise<T>,
  options: RestoreObjectOptions,
): Promise<T> {
  const targetDb = options.db ?? db;
  const ownerId = options.ownerId ?? `${TEMPORARY_OWNER_PREFIX}${crypto.randomUUID()}`;
  if (!ownerId || options.ownerId?.startsWith(TEMPORARY_OWNER_PREFIX)) {
    throw new Error('Invalid restore owner');
  }
  if (options.retainAmbiguous && options.ownerId === undefined) {
    throw new Error('Retained restore objects require a stable ownerId');
  }
  let live = true;
  let pending: Promise<unknown> | undefined;
  let attempt: OpenAttempt | undefined;
  let nativeUnsettled = false;

  function check(): void {
    options.checkCurrent?.();
    if (!live) throw new Error('Restore object scope expired');
    if (nativeUnsettled) throw new Error('Private OPFS ownership is unsettled');
  }

  function run<R>(work: () => Promise<R>, active?: OpenAttempt): Promise<R> {
    try {
      check();
    } catch (error) {
      return Promise.reject(error);
    }
    if (pending || attempt !== active) {
      return Promise.reject(new Error('Restore object operation already active or target retired'));
    }
    const operation = Promise.resolve().then(async () => {
      check();
      const value = await work();
      check();
      return value;
    });
    pending = operation;
    const settled = () => {
      pending = undefined;
    };
    void operation.then(settled, settled);
    return operation;
  }

  async function update(
    record: RestoreObjectRecord,
    changes: Partial<RestoreObjectRecord>,
  ): Promise<void> {
    if ((await targetDb.restoreObjects.update(record.id, changes)) !== 1) {
      throw new Error('Restore object identity disappeared');
    }
    Object.assign(record, changes);
    options.onProgress?.();
  }

  async function owned(id: string): Promise<RestoreObjectRecord | undefined> {
    const record = await targetDb.restoreObjects.get(id);
    return record?.ownerId === ownerId ? record : undefined;
  }

  async function cleanup(record: RestoreObjectRecord, guard?: () => void): Promise<boolean> {
    const bankA = libraryBank(targetDb, 'A');
    const bankB = libraryBank(targetDb, 'B');
    const defer = await targetDb.transaction(
      'r',
      [targetDb.restoreObjects, targetDb.restoreReceipts, bankA.blobCatalog, bankB.blobCatalog],
      async () => {
        const current = await targetDb.restoreObjects.get(record.id);
        if (current?.ownerId !== undefined || record.ownerId !== undefined) return true;
        if (await bankA.blobCatalog.where('objectId').equals(record.id).first()) return true;
        if (await bankB.blobCatalog.where('objectId').equals(record.id).first()) return true;
        if (await targetDb.restoreReceipts.where('locator.objectId').equals(record.id).first()) {
          return true;
        }
        return false;
      },
    );
    if (defer) return false;
    await removePrivateBytes(targetDb, options, record, guard);
    guard?.();
    // Drop the durable identity last. If cleanup was denied or its outcome is
    // uncertain, a later sweep has a record to inspect and retry.
    await targetDb.restoreObjects.delete(record.id);
    return true;
  }

  async function releaseAndClean(record: RestoreObjectRecord): Promise<void> {
    await update(record, { ownerId: undefined });
    await cleanup(record);
  }

  async function cleanSession(abandoned: boolean): Promise<void> {
    for (;;) {
      const owners = targetDb.restoreObjects.where('ownerId');
      const rows = await (abandoned
        ? owners.startsWith(TEMPORARY_OWNER_PREFIX)
        : owners.equals(ownerId)
      )
        .limit(100)
        .toArray();
      if (!rows.length) return;
      for (const row of rows) {
        await update(row, { ownerId: undefined });
        try {
          await cleanup(row);
        } catch {
          // Unowned, so an explicit garbage sweep can retry physical cleanup.
        }
      }
    }
  }

  async function retire(open: OpenAttempt): Promise<void> {
    attempt = undefined;
    // Never retry close or reuse this identity. Abort may reject on an
    // errored/closed async stream, but no dispatched command is still pending.
    await open.writer?.abort();
    if (options.retainAmbiguous) return;
    // Consult the durable row: the backend or seal acknowledgement may have been lost.
    const record = await owned(open.record.id);
    if (record) await releaseAndClean(record);
  }

  async function verify(record: RestoreObjectRecord): Promise<RestoreObjectRecord | null> {
    check();
    if (record.state === 'allocated') return null;
    const valid = await provePrivateBytes(targetDb, options, record, check, options.onProgress);
    check();
    if (!valid) return null;
    // During recovery, only a pre-seal source validation receipt makes a
    // complete, freshly SHA-proven but unacknowledged physical seal adoptable.
    if (record.state === 'source-validated') {
      await update(record, { state: 'sealed' });
      check();
    }
    if (record.state === 'sealed') await update(record, { state: 'verified' });
    check();
    return record;
  }

  async function proveCandidate(selection: BlobSelection): Promise<ProvenLocalCandidate | null> {
    const { hash } = selection;
    if (selection.kind === 'private') {
      const record = await targetDb.restoreObjects.get(selection.objectId);
      check();
      if (record?.hash !== hash || record.state !== 'verified') return null;
      return (await provePrivateBytes(targetDb, options, record, check, options.onProgress))
        ? { size: record.size, selection }
        : null;
    }
    if (selection.kind === 'legacy-opfs') {
      const file = await readOpfsFile(options, 'blobs', hash, check);
      check();
      return file && (await proveBlob(file, hash, check, options.onProgress))
        ? { size: file.size, selection }
        : null;
    }
    const record = await targetDb.blobs.get(hash);
    check();
    if (record) options.onProgress?.();
    return record && proveLegacyIdb(record.bytes, hash)
      ? { size: record.bytes.byteLength, selection }
      : null;
  }

  async function findLocal(hash: string): Promise<ProvenLocalCandidate | null> {
    assertHash(hash);
    const selected = await withLibrary(targetDb, 'r', ['blobCatalog'], ({ blobCatalog }) =>
      blobCatalog.get(hash),
    );
    check();
    if (selected) {
      const proven = await proveCandidate(selected);
      check();
      if (proven) return proven;
    }
    // An unreadable file rejects. Only absence or a completed negative
    // proof can send us to alternative candidates. No selection changes here.
    if (selected?.kind !== 'legacy-opfs') {
      const opfs = await proveCandidate({ hash, kind: 'legacy-opfs' });
      check();
      if (opfs) return opfs;
    }
    return selected?.kind === 'legacy-idb'
      ? null
      : await proveCandidate({ hash, kind: 'legacy-idb' });
  }

  const scope: ScopedRestoreObjects = {
    ownerId,
    openTarget: (hash, size) =>
      run(async () => {
        assertHash(hash);
        if (!Number.isSafeInteger(size) || size < 1) throw new Error('Invalid restore object size');
        // Determine root availability before recording an OPFS allocation.
        // An IDB-only context cannot prove removal of a recorded OPFS path.
        const root = await opfsRoot(options);
        check();
        const record: RestoreObjectRecord = {
          id: crypto.randomUUID(),
          ownerId,
          hash,
          size,
          backend: root ? 'opfs' : 'idb',
          state: 'allocated',
        };
        // Set the local attempt only after a successful add. If add itself loses
        // acknowledgement, the owner index still makes the allocation discoverable.
        await targetDb.restoreObjects.add(record);
        const open: OpenAttempt = { record, offset: 0, chunkCount: 0, writable: true };
        attempt = open;
        check();
        options.onProgress?.();
        if (root) {
          const writer = await openOpfsWriter(root, options, record.id, check, () => {
            nativeUnsettled = true;
          });
          // Retain the acquired writer for teardown even if the scope expired mid-open.
          if (writer) open.writer = writer;
          check();
          if (!writer) await update(record, { backend: 'idb' });
        }
        check();
        return {
          objectId: record.id,
          writeAt: (offset, bytes) =>
            run(async () => {
              if (
                !open.writable ||
                !(bytes instanceof Uint8Array) ||
                offset !== open.offset ||
                bytes.byteLength < 1 ||
                bytes.byteLength > RESTORE_OBJECT_CHUNK_BYTES ||
                bytes.byteLength > size - offset
              ) {
                throw new Error('Invalid restore object write');
              }
              // Do not permit replay after an unknown write acknowledgement.
              open.writable = false;
              const length = bytes.byteLength;
              if (open.writer) {
                await open.writer.writeAt(offset, bytes);
              } else {
                await targetDb.blobChunks.add({
                  objectId: record.id,
                  index: open.chunkCount,
                  offset,
                  data: new Blob([bytes as Uint8Array<ArrayBuffer>]),
                });
              }
              check();
              open.chunkCount++;
              open.offset += length;
              open.writable = true;
              options.onProgress?.();
            }, open),
          seal: () =>
            run(async () => {
              if (!open.writable || open.offset !== size)
                throw new Error('Incomplete restore object');
              open.writable = false;
              await update(record, { state: 'source-validated', chunkCount: open.chunkCount });
              check();
              if (open.writer) {
                await open.writer.seal(size);
                open.writer = undefined;
              }
              check();
              await update(record, { state: 'sealed' });
              check();
              if (!(await verify(record)))
                throw new Error('Stored restore object failed SHA proof');
              attempt = undefined;
            }, open),
          discard: () => run(() => retire(open), open),
        };
      }),
    proveLocal: (hash) => run(async () => (await findLocal(hash))?.size ?? null),
    proveLocalCandidate: (hash) => run(() => findLocal(hash)),
    proveSelection: (selection) => run(() => proveCandidate(selection)),
    hasLocal: (hash) =>
      run(async () => {
        assertHash(hash);
        const selected = await withLibrary(
          targetDb,
          'r',
          ['blobCatalog'],
          async ({ blobCatalog }) => {
            const selection = await blobCatalog.get(hash);
            if (selection?.kind !== 'private')
              return { selection, row: undefined, chunksOk: false };
            const row = await targetDb.restoreObjects.get(selection.objectId);
            let chunksOk = false;
            if (row?.state === 'verified' && row.hash === hash && row.backend === 'idb') {
              const count = await targetDb.blobChunks.where('objectId').equals(row.id).count();
              chunksOk = count > 0 && count === row.chunkCount;
            }
            return { selection, row, chunksOk };
          },
          [targetDb.restoreObjects, targetDb.blobChunks],
        );
        check();
        if (selected.selection?.kind === 'private') {
          const row = selected.row;
          if (row?.state === 'verified' && row.hash === hash) {
            if (row.backend === 'opfs') {
              const file = await readOpfsFile(options, PRIVATE_OPFS_DIRECTORY, row.id, check, true);
              check();
              if (file?.size && file.size === row.size) return true;
            } else if (selected.chunksOk) {
              return true;
            }
          }
        }
        const file = await readOpfsFile(options, 'blobs', hash, check);
        check();
        if (file?.size) return true;
        return Boolean((await targetDb.blobs.get(hash))?.bytes.byteLength);
      }),
    listOwnedObjects: (hash) =>
      run(async () => {
        return await (hash === undefined
          ? targetDb.restoreObjects.where('ownerId').equals(ownerId)
          : targetDb.restoreObjects.where('[ownerId+hash]').equals([ownerId, hash])
        ).toArray();
      }),
    reproveOwnedObject: (id) =>
      run(async () => {
        const record = await owned(id);
        check();
        return record ? await verify(record) : null;
      }),
    releaseOwnedObject: (id) =>
      run(async () => {
        const record = await owned(id);
        check();
        if (record) await update(record, { ownerId: undefined });
      }),
    discardOwnedObject: (id) =>
      run(async () => {
        const record = await owned(id);
        check();
        if (!record) return;
        await update(record, { ownerId: undefined });
        check();
        try {
          await cleanup(record, check);
        } catch {
          check(); // A later sweep can retry removal of this unowned object.
        }
      }),
    cleanReleasedObject: (id) =>
      run(async () => {
        const record = await targetDb.restoreObjects.get(id);
        check();
        if (record) await cleanup(record, check);
      }),
    collectGarbage: () => run(() => sweep(targetDb, (row) => cleanup(row, check), check)),
    selectObjectForTesting: (id) =>
      run(async () => {
        const record = await owned(id);
        check();
        if (!record || !(await verify(record))) return false;
        check();
        await withLibrary(targetDb, 'rw', ['blobCatalog'], async ({ blobCatalog }) => {
          await blobCatalog.put({ hash: record.hash, kind: 'private', objectId: id });
        });
        return true;
      }),
    selectProvenLocalForTesting: (hash) =>
      run(async () => {
        const candidate = await findLocal(hash);
        check();
        if (!candidate) return false;
        await withLibrary(targetDb, 'rw', ['blobCatalog'], async ({ blobCatalog }) => {
          await blobCatalog.put(candidate.selection);
        });
        return true;
      }),
  };

  try {
    // Under the origin lock these temporary owners can only be from a prior
    // interrupted page/scope, never from a concurrent writer.
    if (!options.retainAmbiguous) await cleanSession(true);
    check();
    return await callback(scope);
  } finally {
    live = false;
    // Revocation is not cancellation. Even if the callback timed out or
    // detached a command, reset/other contexts stay blocked until it settles.
    try {
      await pending;
    } catch {
      /* the caller owns the command error */
    }
    if (nativeUnsettled) {
      // No timeout or terminate() can certify native settlement. Keep the
      // Web Lock until this page goes away rather than racing a reset/sweep.
      await new Promise<never>(() => {});
    }
    if (attempt) {
      try {
        await retire(attempt);
      } catch {
        /* durable identity left for recovery/cleanup */
      }
    }
    if (!options.retainAmbiguous) await cleanSession(false);
  }
}

async function sweep(
  db: HipFolioDb,
  cleanup: (row: RestoreObjectRecord) => Promise<boolean>,
  check: () => void,
): Promise<{ removed: number; deferred: number }> {
  let removed = 0;
  let deferred = 0;
  // Small pages of object metadata, never PDF contents.
  let cursor: string | undefined;
  for (;;) {
    check();
    const page = await (cursor === undefined
      ? db.restoreObjects.toCollection()
      : db.restoreObjects.where(':id').above(cursor)
    )
      .limit(100)
      .toArray();
    if (!page.length) return { removed, deferred };
    for (const row of page) {
      check();
      try {
        if (await cleanup(row)) removed++;
      } catch {
        deferred++;
      }
      cursor = row.id;
    }
  }
}

export { RESTORE_OBJECT_CHUNK_BYTES };
