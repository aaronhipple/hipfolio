import type { Table } from 'dexie';
import { captureStackFrames, validateStackFrames } from '../diagnostics/stackFrames';
import { tagTransferError } from '../diagnostics/transferTrace';
import { beginWriteActivity } from '../state/writeActivity';
import {
  advanceResetEpoch,
  blobStorageTables,
  db as defaultDb,
  type HipFolioDb,
  libraryBank,
} from './db';
import { withLibrary } from './libraryRepository';
import {
  classifyOpfsErrorKind,
  isOpfsConnectionLost,
  isOpfsErrorKind,
  isOpfsFailureSite,
  OPFS_STREAM_BATCH_CAP_BYTES,
  type OpfsErrorKind,
  type OpfsFailureDetails,
  type OpfsFailureSite,
  type OpfsRecoveryEvidence,
  type OpfsRestoreFailureDetails,
  type OpfsRestoreImportContext,
  type OpfsWorkerCorrelation,
  peekOpfsFailure,
  sanitizeOpfsRecovery,
  sanitizeOpfsWorkerRestoreDetails,
  tagOpfsFailure,
} from './opfsFailure';
import {
  acquireOpfsBlobLock,
  assertOpfsWorkerLocksAvailable,
  type HeldOpfsBlobLock,
  withOpfsBlobLock,
} from './opfsLocks';
import type { OpfsWorkerErrorCode, OpfsWorkerRequest, OpfsWorkerResponse } from './opfsWorker';
import {
  clearPrivateOpfsObjectsForReset,
  listSelectedHashes,
  readSelectedBlob,
  removeSelectedBlob,
  withBlobMutationLock,
} from './restoreObjectCatalog';
import {
  isFsError,
  PRIVATE_OPFS_DIRECTORY,
  proveBlob,
  proveLegacyIdb,
} from './restoreObjectPhysical';
import { StorageRecoveryBudget } from './storageRecovery';

export type BlobStoreBackend = 'opfs' | 'opfs-worker' | 'idb';

export interface BlobStoreOperationOptions {
  /** @internal Confirmed nonempty worker batch; safe independently of stack opt-in. */
  onOpfsWorkerBatch?: (byteLength: number) => void;
  /** Reports the actual backend selected for this operation without adding probes. */
  onBackend?: (backend: BlobStoreBackend) => void;
  /** Diagnostic-only observer for OPFS failure metadata; never disrupts storage. */
  onOpfsFailure?: (failure: OpfsFailureDetails) => void;
  /** Diagnostic-only observer after persisted proof of a recovered stream. */
  onOpfsRecovery?: (evidence: OpfsRecoveryEvidence) => void;
  /** Requests bounded frames and disclosed OPFS failure details when true. */
  captureStack?: boolean;
  /** Optional diagnostic gate evaluated per worker job. */
  shouldCaptureStack?: () => boolean;
  /** Trusted import metadata consumed only by the opted-in restore trace wrapper. */
  opfsRestoreContext?: OpfsRestoreImportContext;
}

export interface BlobStorePutOptions extends BlobStoreOperationOptions {
  transfer?: boolean;
}

export interface BlobStreamWriter {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** Bounded random-access reads used by content-hash proof. */
export interface BlobStoreReader {
  readonly size: number;
  read(offset: number, maxBytes: number): Promise<Uint8Array | null>;
  /** Opt-in for whole-proof restart, never for retrying an individual slice. */
  restartAfterReadFailure?(
    error: unknown,
  ): ((check: () => void) => Promise<BlobStoreReader | null>) | undefined;
}

export function opfsSnapshotReadSignature(
  error: unknown,
): 'connection-lost' | 'not-readable' | undefined {
  try {
    const name = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get?.call(error);
    if (name === 'NotReadableError') return 'not-readable';
    const message = Object.getOwnPropertyDescriptor(DOMException.prototype, 'message')?.get;
    if (name === 'UnknownError' && message?.call(error) === 'Connection is lost') {
      return 'connection-lost';
    }
  } catch {
    // Not a native DOMException.
  }
  return undefined;
}

function selectedBlobReader(blob: Blob): BlobStoreReader | null {
  if (blob.size <= 0) return null;
  return {
    size: blob.size,
    read: async (offset, maxBytes) => {
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(maxBytes) ||
        offset < 0 ||
        maxBytes <= 0 ||
        offset >= blob.size
      ) {
        return null;
      }
      const end = Math.min(blob.size, offset + maxBytes);
      const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      if (bytes.byteLength !== end - offset) {
        throw new Error('Inexact selected blob read');
      }
      return bytes;
    },
  };
}

/** Returns null when a non-conforming OPFS mock lacks the root removal API. */
async function resetPrivateOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
  if (typeof storage?.getDirectory !== 'function') return null;
  const root = await storage.getDirectory();
  if (typeof (root as { removeEntry?: unknown }).removeEntry !== 'function') return null;
  return root;
}

export interface BlobStore {
  put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void>;
  putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void>;
  openWriteStream?(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter | null>;
  get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null>;
  getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null>;
  /**
   * Optional bounded reader for proof without a Blob copy. IndexedDB must
   * materialize the one requested legacy row through Dexie; it can then expose
   * direct Uint8Array views without loading any other rows. Return null for no
   * candidate, but reject lookup/read failures rather than reporting absence.
   */
  readBlob?(hash: string, options?: BlobStoreOperationOptions): Promise<BlobStoreReader | null>;
  has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean>;
  delete(hash: string, options?: BlobStoreOperationOptions): Promise<void>;
  listHashes(options?: BlobStoreOperationOptions): Promise<string[]>;
  clear(options?: BlobStoreOperationOptions): Promise<void>;
}

function reportBackend(
  options: BlobStoreOperationOptions | undefined,
  backend: BlobStoreBackend,
): void {
  try {
    options?.onBackend?.(backend);
  } catch {
    // Backend observers are diagnostic-only and must never disrupt storage operations.
  }
}

function stackCaptureGate(options: BlobStoreOperationOptions | undefined): () => boolean {
  if (!options) return () => false;
  try {
    const callback = options.shouldCaptureStack;
    if (typeof callback === 'function') {
      return () => {
        try {
          return callback() === true;
        } catch {
          return false;
        }
      };
    }
    const requested = options.captureStack === true;
    return () => requested;
  } catch {
    return () => false;
  }
}

function shouldCaptureStack(options: BlobStoreOperationOptions | undefined): boolean {
  return stackCaptureGate(options)();
}

function noteOpfsFailure(
  error: unknown,
  site: OpfsFailureSite,
  options?: BlobStoreOperationOptions,
): void {
  try {
    if (typeof error !== 'object' || error === null) return;
    const captureAllowed = shouldCaptureStack(options);
    if (peekOpfsFailure(error, captureAllowed)) return;
    const errorKind = classifyOpfsErrorKind(error);
    let stackFrames: string[] | undefined;
    if (captureAllowed) {
      try {
        stackFrames = validateStackFrames(captureStackFrames(error));
      } catch {
        stackFrames = undefined;
      }
    }
    tagOpfsFailure(error, {
      site,
      errorKind,
      ...(stackFrames !== undefined ? { stackFrames } : {}),
    });
  } catch {
    // Failure tagging is diagnostic-only.
  }
}

function reportOpfsFailureForError(
  error: unknown,
  options: BlobStoreOperationOptions | undefined,
): void {
  const captureAllowed = shouldCaptureStack(options);
  const failure = peekOpfsFailure(error, captureAllowed);
  if (!failure) return;
  if (!captureAllowed) {
    // Overwrite the weak tag with its non-sensitive base so a revoked error
    // cannot retain the earlier message, import context, or frames.
    tagOpfsFailure(error, failure);
  }
  try {
    options?.onOpfsFailure?.(failure);
  } catch {
    // Failure observers are diagnostic-only and must never disrupt storage operations.
  }
}

const OPFS_WORKER_ERROR_CODES: ReadonlySet<string> = new Set<OpfsWorkerErrorCode>([
  'quota-exceeded',
]);

function parseOpfsWorkerErrorCode(value: unknown): OpfsWorkerErrorCode | undefined {
  return typeof value === 'string' && OPFS_WORKER_ERROR_CODES.has(value)
    ? (value as OpfsWorkerErrorCode)
    : undefined;
}

function readTrustedField(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function createOpfsWorkerProtocolError(): Error {
  const error = tagTransferError(new Error('Malformed OPFS worker reply'), 'worker-message-failed');
  tagOpfsFailure(error, { errorKind: 'unknown' });
  return error;
}

function createOpfsWorkerError(
  code: OpfsWorkerErrorCode | undefined,
  site: OpfsFailureSite | undefined,
  errorKind: OpfsErrorKind | undefined,
  stackFrames?: string[],
  stackAtFailureSite?: true,
  opfsRestore?: OpfsRestoreFailureDetails,
  opfsRecovery?: OpfsRecoveryEvidence,
): Error {
  let effectiveKind = errorKind;
  if (effectiveKind === undefined && code === 'quota-exceeded') {
    effectiveKind = 'quota-exceeded';
  }
  if (effectiveKind === undefined) effectiveKind = 'unknown';
  const details: OpfsFailureDetails = {
    ...(site !== undefined ? { site } : {}),
    errorKind: effectiveKind,
    ...(stackFrames ? { stackFrames, stackAtFailureSite } : {}),
    ...(opfsRestore ? { opfsRestore } : {}),
    ...(opfsRecovery ? { opfsRecovery } : {}),
  };
  if (code === 'quota-exceeded' || effectiveKind === 'quota-exceeded') {
    const error = new Error('OPFS worker quota exceeded') as Error & { code?: string };
    error.name = 'QuotaExceededError';
    error.code = 'quota-exceeded';
    tagTransferError(error, 'quota-exceeded');
    tagOpfsFailure(error, details);
    return error;
  }
  const error = new Error('OPFS worker operation failed');
  tagOpfsFailure(error, details);
  return error;
}

function createOpfsWorkerResponseError(
  data: object,
  allowSensitiveFields: boolean,
  expectedCorrelation: OpfsWorkerCorrelation,
): Error {
  const rawCode = readTrustedField(data, 'code');
  const code = parseOpfsWorkerErrorCode(rawCode);
  if (rawCode !== undefined && code === undefined) return createOpfsWorkerProtocolError();

  const rawSite = readTrustedField(data, 'site');
  const site = isOpfsFailureSite(rawSite) ? rawSite : undefined;
  if (rawSite !== undefined && site === undefined) return createOpfsWorkerProtocolError();

  const rawErrorKind = readTrustedField(data, 'errorKind');
  const errorKind = isOpfsErrorKind(rawErrorKind) ? rawErrorKind : undefined;
  if (rawErrorKind !== undefined && errorKind === undefined) {
    return createOpfsWorkerProtocolError();
  }
  if (code === 'quota-exceeded' && errorKind !== undefined && errorKind !== 'quota-exceeded') {
    return createOpfsWorkerProtocolError();
  }

  const stackFrames = allowSensitiveFields
    ? validateStackFrames(readTrustedField(data, 'stackFrames'))
    : undefined;
  const stackAtFailureSite =
    stackFrames && readTrustedField(data, 'stackAtFailureSite') === true ? true : undefined;
  let opfsRestore = allowSensitiveFields
    ? sanitizeOpfsWorkerRestoreDetails(readTrustedField(data, 'opfsRestore'))
    : undefined;
  const opfsRecovery =
    allowSensitiveFields && expectedCorrelation.streamId !== undefined
      ? sanitizeOpfsRecovery(readTrustedField(data, 'opfsRecovery'))
      : undefined;
  if (opfsRestore?.correlation) {
    const correlation = opfsRestore.correlation;
    const earlierProofTrigger =
      site === 'get-file' &&
      opfsRecovery?.stored !== undefined &&
      opfsRecovery.stored !== 'pass' &&
      correlation.requestId < expectedCorrelation.requestId;
    if (
      (correlation.requestId !== expectedCorrelation.requestId && !earlierProofTrigger) ||
      correlation.streamId !== expectedCorrelation.streamId
    ) {
      delete opfsRestore.correlation;
    }
    if (
      opfsRestore.message === undefined &&
      !opfsRestore.write &&
      !opfsRestore.connectionProbe &&
      !opfsRestore.correlation
    ) {
      opfsRestore = undefined;
    }
  }
  return createOpfsWorkerError(
    code,
    site,
    errorKind,
    stackFrames,
    stackAtFailureSite,
    opfsRestore,
    opfsRecovery,
  );
}

let opfsSupportedPromise: Promise<boolean> | null = null;

const OPFS_LIST_SIZE_CHECK_CONCURRENCY = 8;

interface OpfsDirectoryIterators {
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  keys?: () => AsyncIterable<string>;
}

async function listNonEmptyOpfsFiles(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const iterableDir = dir as unknown as OpfsDirectoryIterators;
  const entries: Array<{ name: string; handle: FileSystemHandle | null }> = [];

  // Prefer entries() so each handle comes from the directory walk instead of
  // issuing an extra getFileHandle() round trip per blob (notably on WebKit).
  if (typeof iterableDir.entries === 'function') {
    for await (const [name, handle] of iterableDir.entries()) {
      entries.push({ name, handle });
    }
  } else if (typeof iterableDir.keys === 'function') {
    for await (const name of iterableDir.keys()) {
      entries.push({ name, handle: null });
    }
  } else {
    return [];
  }
  const keep = new Array<boolean>(entries.length).fill(false);
  let nextIndex = 0;
  const workerCount = Math.min(OPFS_LIST_SIZE_CHECK_CONCURRENCY, entries.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < entries.length) {
      const index = nextIndex++;
      const entry = entries[index];
      try {
        const handle = entry.handle ?? (await dir.getFileHandle(entry.name));
        if (handle.kind === 'directory') {
          continue;
        }
        // getFile() exposes metadata including size; never read the file body here.
        const file = await (handle as FileSystemFileHandle).getFile();
        if (file.size > 0) {
          keep[index] = true;
        }
      } catch {
        // Missing/unreadable entries are not reusable. Leave unknown entries untouched.
      }
    }
  });
  await Promise.all(workers);
  return entries.filter((_, index) => keep[index]).map((entry) => entry.name);
}

function readErrorMessage(error: unknown): string {
  try {
    if (error instanceof Error) return error.message || error.name;
    return String(error);
  } catch {
    return 'unknown error';
  }
}

function isNotFoundError(error: unknown): boolean {
  try {
    if (typeof error === 'object' && error !== null) {
      const name = (error as { name?: unknown }).name;
      if (name === 'NotFoundError') return true;
      const message = (error as { message?: unknown }).message;
      if (message === 'NotFoundError') return true;
    }
  } catch {
    // Fall through to the conservative answer.
  }
  return false;
}

async function listOpfsEntryNamesForReset(dir: FileSystemDirectoryHandle): Promise<string[]> {
  const iterableDir = dir as unknown as OpfsDirectoryIterators;
  const names: string[] = [];
  if (typeof iterableDir.entries === 'function') {
    for await (const [name] of iterableDir.entries()) {
      names.push(name);
    }
    return names;
  }
  if (typeof iterableDir.keys === 'function') {
    for await (const name of iterableDir.keys()) {
      names.push(name);
    }
    return names;
  }
  throw new Error('OPFS blobs directory does not support entry enumeration');
}

/**
 * Clears every entry in the OPFS blobs directory and verifies it is empty.
 * Only a genuinely absent OPFS API (or a missing blobs directory) is treated as
 * unavailable; access, enumeration and per-entry removal errors are surfaced.
 */
export async function clearOpfsBlobStorageForReset(): Promise<'cleared' | 'unavailable'> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
    return 'unavailable';
  }

  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (error) {
    throw new Error(`Failed to access OPFS for reset: ${readErrorMessage(error)}`, {
      cause: error,
    });
  }

  let dir: FileSystemDirectoryHandle;
  try {
    dir = await root.getDirectoryHandle('blobs');
  } catch (error) {
    if (isNotFoundError(error)) return 'cleared';
    throw new Error(`Failed to open OPFS blobs directory for reset: ${readErrorMessage(error)}`, {
      cause: error,
    });
  }

  let names: string[];
  try {
    names = await listOpfsEntryNamesForReset(dir);
  } catch (error) {
    throw new Error(`Failed to enumerate OPFS blob entries for reset: ${readErrorMessage(error)}`, {
      cause: error,
    });
  }

  const removalFailures: Array<{ name: string; error: unknown }> = [];
  for (const name of names) {
    try {
      // A live legacy stream holds this per-hash lock until close/abort. Wait
      // for it so reset cannot delete a file that is still being written.
      await withOpfsBlobLock(
        name,
        async () => {
          await dir.removeEntry(name);
        },
        false,
      );
    } catch (error) {
      removalFailures.push({ name, error });
    }
  }

  let remaining: string[] | null = null;
  let verificationError: unknown;
  try {
    remaining = await listOpfsEntryNamesForReset(dir);
  } catch (error) {
    verificationError = error;
  }

  if (
    removalFailures.length > 0 ||
    verificationError !== undefined ||
    (remaining?.length ?? 0) > 0
  ) {
    const details: string[] = [];
    if (removalFailures.length > 0) {
      details.push(
        `could not remove ${removalFailures.length} of ${names.length} entries (${removalFailures
          .map(({ name, error }) => `${name}: ${readErrorMessage(error)}`)
          .join('; ')})`,
      );
    }
    if (verificationError !== undefined) {
      details.push(`could not verify remaining entries (${readErrorMessage(verificationError)})`);
    }
    if (remaining && remaining.length > 0) {
      details.push(`${remaining.length} entries still present (${remaining.join(', ')})`);
    }
    throw new Error(`OPFS blob reset verification failed: ${details.join('; ')}`, {
      cause: removalFailures[0]?.error ?? verificationError,
    });
  }
  return 'cleared';
}

export async function isOpfsSupported(): Promise<boolean> {
  if (opfsSupportedPromise !== null) {
    return opfsSupportedPromise;
  }
  opfsSupportedPromise = (async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
        return false;
      }
      const root = await navigator.storage.getDirectory();
      const testFile = await root.getFileHandle('__opfs_probe__', { create: true });
      if (typeof testFile.createWritable === 'function') {
        try {
          const writable = await testFile.createWritable();
          await writable.close();
          await root.removeEntry('__opfs_probe__').catch(() => {});
          return true;
        } catch {
          // Safari / iPadOS WebKit may expose createWritable() on FileSystemFileHandle
          // but throw when invoked; fall through to Dedicated Worker createSyncAccessHandle().
        }
      }
      await root.removeEntry('__opfs_probe__').catch(() => {});
      return typeof Worker === 'function';
    } catch {
      return false;
    }
  })();
  return opfsSupportedPromise;
}

export class OpfsBlobStore implements BlobStore {
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;
  private directoryGeneration = 0;
  // Native opens cannot be cancelled. A later lookup must not overlap a
  // timed-out recovery open for the same hash on this store.
  private readonly reopening = new Set<string>();
  private useWorkerWriter = false;
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private nextStreamId = 1;
  private pendingRequests = new Map<
    number,
    {
      worker: Worker;
      resolve: (recovery?: OpfsRecoveryEvidence) => void;
      reject: (err: Error) => void;
      isStreamClose: boolean;
      captureRequested: boolean;
      canCaptureStack: () => boolean;
      correlation: OpfsWorkerCorrelation;
    }
  >();
  private deadWorkers = new WeakSet<Worker>();

  private async getBlobsDir(): Promise<FileSystemDirectoryHandle> {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
      throw new Error('OPFS is not supported in this environment');
    }
    if (!this.dirPromise) {
      this.directoryGeneration++;
      this.dirPromise = (async () => {
        const root = await navigator.storage.getDirectory();
        return await root.getDirectoryHandle('blobs', { create: true });
      })();
    }
    return this.dirPromise;
  }

  /** Retry only lookup and snapshot acquisition, never a consumer's read/cursor. */
  private async lookupSnapshot(hash: string): Promise<File | null> {
    if (this.reopening.has(hash)) throw new Error('Existing OPFS snapshot open is pending');
    const directory = this.dirPromise;
    const observedGeneration = this.directoryGeneration;
    let foundHandle = false;
    try {
      const dir = directory
        ? await directory
        : await (await navigator.storage.getDirectory()).getDirectoryHandle('blobs');
      const handle = await dir.getFileHandle(hash);
      foundHandle = true;
      const file = await handle.getFile();
      if (!directory && this.directoryGeneration === observedGeneration) {
        this.dirPromise = Promise.resolve(dir);
        this.directoryGeneration++;
      }
      return file;
    } catch (original) {
      if (!isOpfsConnectionLost(original)) {
        if (!foundHandle && isNotFoundError(original)) return null;
        throw original;
      }
      let generation: number | undefined;
      if (this.directoryGeneration === observedGeneration) {
        this.dirPromise = null;
        generation = ++this.directoryGeneration;
      }
      return await new StorageRecoveryBudget().recover('snapshot-before-handoff', original, {
        eligible: isOpfsConnectionLost,
        reacquire: async (check) => {
          const root = await navigator.storage.getDirectory();
          check();
          const dir = await root.getDirectoryHandle('blobs');
          check();
          const handle = await dir.getFileHandle(hash);
          check();
          const file = await handle.getFile();
          check();
          if (generation !== undefined && this.directoryGeneration === generation) {
            this.dirPromise = Promise.resolve(dir);
            this.directoryGeneration++;
          }
          return file;
        },
      });
    }
  }

  private getWorker(): Worker {
    if (typeof Worker !== 'function') {
      throw new Error('FileSystemFileHandle.createWritable and Web Workers are not supported');
    }
    if (!this.worker) {
      const worker = new Worker(new URL('./opfsWorker.ts', import.meta.url), {
        type: 'module',
      });
      const failWorker = (error: Error) => {
        this.deadWorkers.add(worker);
        for (const [id, pending] of this.pendingRequests) {
          if (pending.worker !== worker) continue;
          this.pendingRequests.delete(id);
          pending.reject(error);
        }
        worker.terminate();
        if (this.worker === worker) this.worker = null;
      };
      worker.onmessage = (event: MessageEvent<OpfsWorkerResponse>) => {
        try {
          const data: unknown = event.data;
          if (data === null || typeof data !== 'object') {
            failWorker(createOpfsWorkerProtocolError());
            return;
          }
          const id = readTrustedField(data, 'id');
          const ok = readTrustedField(data, 'ok');
          if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof ok !== 'boolean') {
            failWorker(createOpfsWorkerProtocolError());
            return;
          }
          const pending = this.pendingRequests.get(id);
          if (!pending || pending.worker !== worker) return;
          const allowStackFrames = pending.captureRequested && pending.canCaptureStack();
          if (ok) {
            this.pendingRequests.delete(id);
            const recovery =
              allowStackFrames && pending.isStreamClose
                ? sanitizeOpfsRecovery(readTrustedField(data, 'opfsRecovery'))
                : undefined;
            pending.resolve(recovery?.stored === 'pass' ? recovery : undefined);
            return;
          }
          const error = createOpfsWorkerResponseError(data, allowStackFrames, pending.correlation);
          this.pendingRequests.delete(id);
          pending.reject(error);
        } catch {
          failWorker(createOpfsWorkerProtocolError());
        }
      };
      worker.onerror = () =>
        failWorker(tagTransferError(new Error('OPFS worker error'), 'worker-failed'));
      worker.onmessageerror = () => failWorker(createOpfsWorkerProtocolError());
      this.worker = worker;
    }
    return this.worker;
  }

  private postWorkerRequest(
    worker: Worker,
    request: OpfsWorkerRequest,
    options?: BlobStoreOperationOptions,
    transfer?: Transferable[],
  ): Promise<OpfsRecoveryEvidence | undefined> {
    if (this.deadWorkers.has(worker)) {
      return Promise.reject(
        tagTransferError(new Error('OPFS worker is no longer available'), 'worker-failed'),
      );
    }
    const canCaptureStack = stackCaptureGate(options);
    const captureRequested = canCaptureStack();
    const outboundRequest = captureRequested ? { ...request, captureStack: true } : request;
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(request.id, {
        worker,
        resolve,
        reject,
        isStreamClose: request.op === 'closeStream',
        captureRequested,
        canCaptureStack,
        correlation: {
          requestId: request.id,
          ...('streamId' in request ? { streamId: request.streamId } : {}),
        },
      });
      try {
        if (transfer && transfer.length > 0) {
          worker.postMessage(outboundRequest, transfer);
        } else {
          worker.postMessage(outboundRequest);
        }
      } catch (err) {
        this.pendingRequests.delete(request.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async writeViaWorker(
    hash: string,
    buffer: ArrayBuffer,
    options?: BlobStoreOperationOptions,
  ): Promise<void> {
    // Sync handles are not held across worker messages. Never use the worker
    // route without an origin-wide lock that also covers delete/retry writers.
    assertOpfsWorkerLocksAvailable();
    const worker = this.getWorker();
    const id = this.nextRequestId++;
    // The worker solely owns one-shot cleanup. A main-thread cleanup can race a
    // retry and remove its newly-written blob, so failure details propagate here
    // without a second removeEntry() owner.
    await this.postWorkerRequest(worker, { id, op: 'write', hash, buffer }, options, [buffer]);
  }

  private async openWorkerStream(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter> {
    // Chunked workers intentionally release native handles between batches;
    // Web Locks, not worker-local maps, protect the complete hash lifetime.
    assertOpfsWorkerLocksAvailable();
    const worker = this.getWorker();
    const streamId = this.nextStreamId++;
    await this.postWorkerRequest(
      worker,
      {
        id: this.nextRequestId++,
        op: 'openStream',
        streamId,
        hash,
      },
      options,
    );
    let closed = false;
    let aborted = false;
    let failed = false;
    let failure: unknown;
    let tail: Promise<void> = Promise.resolve();

    // A writer has one ordered dispatch chain. The worker independently
    // serializes by hash, so concurrent writers cannot exchange offsets or
    // cleanup ownership even if a caller misuses this interface.
    const enqueue = (operation: () => Promise<void>): Promise<void> => {
      const result = tail.then(operation);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };
    const postAbort = async (): Promise<void> => {
      await this.postWorkerRequest(
        worker,
        {
          id: this.nextRequestId++,
          op: 'abortStream',
          streamId,
          hash,
        },
        options,
      );
    };

    return {
      write: (chunk: Uint8Array) =>
        enqueue(async () => {
          if (closed || aborted || chunk.byteLength === 0) return;
          if (failed) throw failure;
          // Copy only one bounded subarray at a time for transfer. Never copy
          // or coalesce the complete inflated PDF in the main thread.
          for (let offset = 0; offset < chunk.byteLength; offset += OPFS_STREAM_BATCH_CAP_BYTES) {
            const end = Math.min(offset + OPFS_STREAM_BATCH_CAP_BYTES, chunk.byteLength);
            const copy = new Uint8Array(end - offset);
            copy.set(chunk.subarray(offset, end));
            // The worker transfer detaches copy.buffer before the reply arrives.
            const batchBytes = copy.byteLength;
            try {
              await this.postWorkerRequest(
                worker,
                {
                  id: this.nextRequestId++,
                  op: 'writeStream',
                  streamId,
                  hash,
                  buffer: copy.buffer,
                },
                options,
                [copy.buffer],
              );
              try {
                options?.onOpfsWorkerBatch?.(batchBytes);
              } catch {
                // Internal restore observers are diagnostic-only.
              }
            } catch (err) {
              failed = true;
              failure = err;
              noteOpfsFailure(err, 'stream-write', options);
              reportOpfsFailureForError(err, options);
              throw err;
            }
          }
        }),
      close: () =>
        enqueue(async () => {
          if (closed || aborted) return;
          closed = true;
          if (failed) {
            // Never flush a known-failed partial stream as a successful close.
            try {
              await postAbort();
            } catch {
              // Preserve the original write failure and its bounded details.
            }
            throw failure;
          }
          try {
            const recovery = await this.postWorkerRequest(
              worker,
              {
                id: this.nextRequestId++,
                op: 'closeStream',
                streamId,
                hash,
              },
              options,
            );
            if (recovery && shouldCaptureStack(options)) {
              try {
                options?.onOpfsRecovery?.(recovery);
              } catch {
                // Diagnostic observers cannot change a proven storage result.
              }
            }
          } catch (err) {
            // The worker retires failed ownership after best-effort cleanup;
            // this idempotent abort is harmless if that cleanup already ran.
            try {
              await postAbort();
            } catch {
              // Cleanup is best-effort; retry verification handles any leftover.
            }
            noteOpfsFailure(err, 'stream-close', options);
            reportOpfsFailureForError(err, options);
            throw err;
          }
        }),
      abort: () =>
        enqueue(async () => {
          if (closed || aborted) return;
          aborted = true;
          closed = true;
          try {
            await postAbort();
          } catch (err) {
            if (!failed) {
              noteOpfsFailure(err, 'abort', options);
              reportOpfsFailureForError(err, options);
            }
          }
        }),
    };
  }

  // The restore operation owns the write-activity scope for streaming writes.
  async openWriteStream(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter> {
    // Serialize stream admission with reset/restore mutations. The per-hash lock
    // is then held for the full stream lifetime, so reset/delete also wait for
    // close/abort before removing this entry instead of deleting a live file.
    return await withBlobMutationLock(() => this.openWriteStreamUnlocked(hash, options), false);
  }

  private async openWriteStreamUnlocked(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter> {
    let site: OpfsFailureSite = 'directory';
    let lock: HeldOpfsBlobLock | null = null;
    let lockHeld = false;
    const releaseLock = async (): Promise<void> => {
      if (!lockHeld) return;
      lockHeld = false;
      await lock?.release();
    };
    try {
      if (this.useWorkerWriter) {
        reportBackend(options, 'opfs-worker');
        site = 'open-sync-handle';
        return await this.openWorkerStream(hash, options);
      }

      lock = await acquireOpfsBlobLock(hash, false);
      lockHeld = true;
      const dir = await this.getBlobsDir();
      site = 'get-file';
      const fileHandle = await dir.getFileHandle(hash, { create: true });
      const fallbackToWorker = async (): Promise<BlobStreamWriter> => {
        // Release before posting openStream: the worker acquires the same
        // origin-wide lock itself, so holding this one would self-deadlock.
        await releaseLock();
        this.useWorkerWriter = true;
        reportBackend(options, 'opfs-worker');
        site = 'open-sync-handle';
        return this.openWorkerStream(hash, options);
      };
      if (typeof fileHandle.createWritable !== 'function') {
        return await fallbackToWorker();
      }
      let writable: FileSystemWritableFileStream;
      site = 'create-writable';
      try {
        writable = await fileHandle.createWritable();
      } catch (err) {
        if (typeof Worker === 'function') {
          return await fallbackToWorker();
        }
        await dir.removeEntry(hash).catch(() => {});
        throw err;
      }
      reportBackend(options, 'opfs');
      let closed = false;
      const cleanupNative = async (): Promise<void> => {
        await writable.abort().catch(() => {});
        await dir.removeEntry(hash).catch(() => {});
      };
      return {
        write: async (chunk: Uint8Array) => {
          if (closed || chunk.byteLength === 0) return;
          try {
            await writable.write(chunk as Uint8Array<ArrayBuffer>);
          } catch (err) {
            closed = true;
            noteOpfsFailure(err, 'stream-write', options);
            reportOpfsFailureForError(err, options);
            try {
              await cleanupNative();
            } finally {
              await releaseLock();
            }
            throw err;
          }
        },
        close: async () => {
          if (closed) return;
          closed = true;
          try {
            await writable.close();
          } catch (err) {
            noteOpfsFailure(err, 'stream-close', options);
            reportOpfsFailureForError(err, options);
            await cleanupNative();
            throw err;
          } finally {
            await releaseLock();
          }
        },
        abort: async () => {
          if (closed) return;
          closed = true;
          try {
            await writable.abort();
          } catch (err) {
            noteOpfsFailure(err, 'abort', options);
            reportOpfsFailureForError(err, options);
          } finally {
            await dir.removeEntry(hash).catch(() => {});
            await releaseLock();
          }
        },
      };
    } catch (err) {
      await releaseLock();
      noteOpfsFailure(err, site, options);
      reportOpfsFailureForError(err, options);
      throw err;
    }
  }

  async put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    return await withBlobMutationLock(() => this.putUnlocked(hash, bytes, options), false);
  }

  async putUnlocked(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    const release = beginWriteActivity();
    let site: OpfsFailureSite = 'directory';
    try {
      const toTransferableBuffer = (): ArrayBuffer => {
        if (
          options?.transfer &&
          bytes.buffer instanceof ArrayBuffer &&
          bytes.byteOffset === 0 &&
          bytes.byteLength === bytes.buffer.byteLength
        ) {
          return bytes.buffer;
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      };
      const writeWithWorker = async (): Promise<void> => {
        this.useWorkerWriter = true;
        reportBackend(options, 'opfs-worker');
        site = 'write';
        await this.writeViaWorker(hash, toTransferableBuffer(), options);
      };

      if (this.useWorkerWriter) {
        await writeWithWorker();
        return;
      }
      let fallbackToWorker = false;
      await withOpfsBlobLock(
        hash,
        async () => {
          const dir = await this.getBlobsDir();
          site = 'get-file';
          const fileHandle = await dir.getFileHandle(hash, { create: true });
          if (typeof fileHandle.createWritable !== 'function') {
            fallbackToWorker = true;
            return;
          }
          let writable: FileSystemWritableFileStream;
          site = 'create-writable';
          try {
            writable = await fileHandle.createWritable();
          } catch (err) {
            if (typeof Worker === 'function') {
              fallbackToWorker = true;
              return;
            }
            await dir.removeEntry(hash).catch(() => {});
            throw err;
          }
          reportBackend(options, 'opfs');
          try {
            site = 'write';
            await writable.write(bytes as Uint8Array<ArrayBuffer>);
            site = 'close';
            await writable.close();
          } catch (err) {
            noteOpfsFailure(err, site, options);
            await writable.abort().catch(() => {});
            await dir.removeEntry(hash).catch(() => {});
            throw err;
          }
        },
        false,
      );
      // The native lock has been released before the worker acquires it.
      if (fallbackToWorker) await writeWithWorker();
    } catch (err) {
      noteOpfsFailure(err, site, options);
      reportOpfsFailureForError(err, options);
      throw err;
    } finally {
      release();
    }
  }

  async putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void> {
    return await withBlobMutationLock(() => this.putBlobUnlocked(hash, blob, options), false);
  }

  async putBlobUnlocked(
    hash: string,
    blob: Blob,
    options?: BlobStoreOperationOptions,
  ): Promise<void> {
    const release = beginWriteActivity();
    let site: OpfsFailureSite = 'directory';
    try {
      const writeWithWorker = async (): Promise<void> => {
        this.useWorkerWriter = true;
        reportBackend(options, 'opfs-worker');
        site = 'write';
        const buffer = await blob.arrayBuffer();
        await this.writeViaWorker(hash, buffer, options);
      };
      if (this.useWorkerWriter) {
        await writeWithWorker();
        return;
      }
      let fallbackToWorker = false;
      await withOpfsBlobLock(
        hash,
        async () => {
          const dir = await this.getBlobsDir();
          site = 'get-file';
          const fileHandle = await dir.getFileHandle(hash, { create: true });
          if (typeof fileHandle.createWritable !== 'function') {
            fallbackToWorker = true;
            return;
          }
          let writable: FileSystemWritableFileStream;
          site = 'create-writable';
          try {
            writable = await fileHandle.createWritable();
          } catch (err) {
            if (typeof Worker === 'function') {
              fallbackToWorker = true;
              return;
            }
            await dir.removeEntry(hash).catch(() => {});
            throw err;
          }
          reportBackend(options, 'opfs');
          try {
            site = 'stream-write';
            await blob.stream().pipeTo(writable);
          } catch (err) {
            noteOpfsFailure(err, 'stream-write', options);
            await writable.abort().catch(() => {});
            await dir.removeEntry(hash).catch(() => {});
            throw err;
          }
        },
        false,
      );
      if (fallbackToWorker) await writeWithWorker();
    } catch (err) {
      noteOpfsFailure(err, site, options);
      reportOpfsFailureForError(err, options);
      throw err;
    } finally {
      release();
    }
  }

  async get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null> {
    reportBackend(options, 'opfs');
    try {
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash);
      const file = await fileHandle.getFile();
      if (file.size === 0) {
        return null;
      }
      const buffer = await file.arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null> {
    reportBackend(options, 'opfs');
    try {
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash);
      const file = await fileHandle.getFile();
      if (file.size === 0) {
        return null;
      }
      return file;
    } catch {
      return null;
    }
  }

  async readBlob(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStoreReader | null> {
    reportBackend(options, 'opfs');
    // Unlike a missing file, a denied/unavailable lookup must not lead the
    // bounded reader to silently switch backends.
    const file = await this.lookupSnapshot(hash);
    if (!file || file.size === 0) return null;
    return this.snapshotReader(hash, file);
  }

  private async reopenSnapshot(hash: string, check: () => void): Promise<File | null> {
    check();
    if (this.reopening.has(hash)) throw new Error('Existing OPFS snapshot open is pending');
    this.reopening.add(hash);
    try {
      const root = await navigator.storage.getDirectory();
      check();
      const dir = await root.getDirectoryHandle('blobs');
      check();
      const handle = await dir.getFileHandle(hash);
      check();
      const file = await handle.getFile();
      check();
      return file;
    } catch (error) {
      check();
      if (isNotFoundError(error)) return null;
      throw error;
    } finally {
      this.reopening.delete(hash);
    }
  }

  private snapshotReader(hash: string, file: File): BlobStoreReader {
    const { size, lastModified } = file;
    let restartableFailure: unknown;
    return {
      size,
      restartAfterReadFailure: (error) => {
        if (restartableFailure === undefined || restartableFailure !== error) return undefined;
        restartableFailure = undefined;
        return async (check) => {
          const fresh = await this.reopenSnapshot(hash, check);
          check();
          if (!fresh || fresh.size !== size || fresh.lastModified !== lastModified) return null;
          return this.snapshotReader(hash, fresh);
        };
      },
      read: async (offset, maxBytes) => {
        restartableFailure = undefined;
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(maxBytes) ||
          offset < 0 ||
          maxBytes <= 0 ||
          offset >= file.size
        ) {
          return null;
        }
        const end = Math.min(file.size, offset + maxBytes);
        const slice = file.slice(offset, end);
        try {
          return new Uint8Array(await slice.arrayBuffer());
        } catch (error) {
          // WebKit's FileReaderLoader maps many underlying Blob read failures
          // to NotReadableError. This is not proof of a disconnect: only a
          // fresh snapshot of the same entry plus full proof can justify reuse.
          if (opfsSnapshotReadSignature(error)) {
            restartableFailure = error;
          }
          throw error;
        }
      },
    };
  }

  async has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean> {
    reportBackend(options, 'opfs');
    try {
      const dir = await this.getBlobsDir();
      const fileHandle = await dir.getFileHandle(hash);
      const file = await fileHandle.getFile();
      return file.size > 0;
    } catch {
      return false;
    }
  }

  async delete(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    await withBlobMutationLock(() => this.deleteUnlocked(hash, options), false);
  }

  async deleteUnlocked(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    const release = beginWriteActivity();
    try {
      reportBackend(options, 'opfs');
      await withOpfsBlobLock(
        hash,
        async () => {
          try {
            const dir = await this.getBlobsDir();
            await dir.removeEntry(hash).catch(() => {});
          } catch {
            // Idempotent: ignore if not found
          }
        },
        false,
      );
    } finally {
      release();
    }
  }

  async listHashes(options?: BlobStoreOperationOptions): Promise<string[]> {
    reportBackend(options, 'opfs');
    const dir = await this.getBlobsDir();
    return await listNonEmptyOpfsFiles(dir);
  }

  async clear(options?: BlobStoreOperationOptions): Promise<void> {
    await withBlobMutationLock(() => this.clearUnlocked(options), false);
  }

  async clearUnlocked(options?: BlobStoreOperationOptions): Promise<void> {
    const release = beginWriteActivity();
    try {
      reportBackend(options, 'opfs');
      await clearOpfsBlobStorageForReset();
    } finally {
      release();
    }
  }
}

export class IdbBlobStore implements BlobStore {
  private db: HipFolioDb;

  constructor(dbInstance?: HipFolioDb) {
    this.db = dbInstance ?? defaultDb;
  }

  async put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    await withBlobMutationLock(() => this.putUnlocked(hash, bytes, options), false);
  }

  async putUnlocked(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    reportBackend(options, 'idb');
    await this.db.blobs.put({ hash, bytes });
  }

  async putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void> {
    await withBlobMutationLock(() => this.putBlobUnlocked(hash, blob, options), false);
  }

  async putBlobUnlocked(
    hash: string,
    blob: Blob,
    options?: BlobStoreOperationOptions,
  ): Promise<void> {
    reportBackend(options, 'idb');
    const buffer = await blob.arrayBuffer();
    await this.putUnlocked(hash, new Uint8Array(buffer), options);
  }

  async get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null> {
    reportBackend(options, 'idb');
    const record = await this.db.blobs.get(hash);
    if (!record) {
      return null;
    }
    if (record.bytes instanceof Uint8Array) {
      return record.bytes;
    }
    return new Uint8Array(record.bytes);
  }

  async getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null> {
    const bytes = await this.get(hash, options);
    if (!bytes) {
      return null;
    }
    return new Blob([bytes as BlobPart]);
  }

  async readBlob(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStoreReader | null> {
    // Dexie/IndexedDB has no bounded byte-range read for a legacy Uint8Array
    // row: this get() materializes that one row. Keep the returned views direct
    // rather than cloning the complete array into a Blob; never load the library.
    const bytes = await this.get(hash, options);
    if (!bytes || bytes.byteLength === 0) return null;
    return {
      size: bytes.byteLength,
      read: async (offset, maxBytes) => {
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(maxBytes) ||
          offset < 0 ||
          maxBytes <= 0 ||
          offset >= bytes.byteLength
        ) {
          return null;
        }
        return bytes.subarray(offset, Math.min(bytes.byteLength, offset + maxBytes));
      },
    };
  }

  async has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean> {
    reportBackend(options, 'idb');
    return (await this.db.blobs.where('hash').equals(hash).count()) > 0;
  }

  async delete(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    await withBlobMutationLock(() => this.deleteUnlocked(hash, options), false);
  }

  async deleteUnlocked(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    reportBackend(options, 'idb');
    await this.db.blobs.delete(hash);
  }

  async listHashes(options?: BlobStoreOperationOptions): Promise<string[]> {
    reportBackend(options, 'idb');
    const keys = await this.db.blobs.toCollection().primaryKeys();
    return keys as string[];
  }

  async clear(options?: BlobStoreOperationOptions): Promise<void> {
    await withBlobMutationLock(() => this.clearUnlocked(options), false);
  }

  async clearUnlocked(options?: BlobStoreOperationOptions): Promise<void> {
    reportBackend(options, 'idb');
    await this.db.blobs.clear();
    let remaining: number;
    try {
      remaining = await this.db.blobs.count();
    } catch (error) {
      throw new Error(`Failed to verify IndexedDB blob reset: ${readErrorMessage(error)}`, {
        cause: error,
      });
    }
    if (remaining > 0) {
      throw new Error(
        `IndexedDB blob reset verification failed: ${remaining} entries still present`,
      );
    }
  }
}

type SelectedMissingState =
  | { kind: 'legacy-idb'; missing: boolean }
  | { kind: 'legacy-opfs'; missing: true }
  | { kind: 'private-idb'; missing: boolean }
  | { kind: 'private-opfs'; missing: true; objectId: string }
  | { kind: 'none' };

/**
 * Reads the selected locator and its IDB payload state in one coherent active
 * bank snapshot. OPFS existence is checked only after the snapshot ends.
 */
async function readSelectedMissingState(
  targetDb: HipFolioDb,
  hash: string,
): Promise<SelectedMissingState> {
  return await withLibrary(
    targetDb,
    'r',
    ['blobCatalog'],
    async ({ blobCatalog }): Promise<SelectedMissingState> => {
      const selection = await blobCatalog.get(hash);
      if (!selection) return { kind: 'none' };
      switch (selection.kind) {
        case 'legacy-opfs':
          return { kind: 'legacy-opfs', missing: true };
        case 'legacy-idb': {
          const record = await targetDb.blobs.get(selection.hash);
          return { kind: 'legacy-idb', missing: !record || record.bytes.byteLength === 0 };
        }
        case 'private': {
          const record = await targetDb.restoreObjects.get(selection.objectId);
          if (!record || record.hash !== selection.hash) {
            return { kind: 'private-idb', missing: true };
          }
          if (record.state !== 'verified') return { kind: 'private-idb', missing: false };
          if (record.backend === 'idb') {
            if (
              record.chunkCount === undefined ||
              !Number.isSafeInteger(record.chunkCount) ||
              record.chunkCount < 1
            ) {
              return { kind: 'private-idb', missing: false };
            }
            const count = await targetDb.blobChunks.where('objectId').equals(record.id).count();
            return { kind: 'private-idb', missing: count < record.chunkCount };
          }
          return { kind: 'private-opfs', missing: true, objectId: record.id };
        }
      }
    },
    [targetDb.blobs, targetDb.restoreObjects, targetDb.blobChunks],
  );
}

async function selectedOpfsMissing(state: { directory: string; name: string }): Promise<boolean> {
  try {
    const storage = globalThis.navigator?.storage;
    if (typeof storage?.getDirectory !== 'function') return false;
    const root = await storage.getDirectory();
    const dir = await root.getDirectoryHandle(state.directory);
    const handle = await dir.getFileHandle(state.name);
    const file = await handle.getFile();
    return file.size === 0;
  } catch (error) {
    return isFsError(error, 'NotFoundError');
  }
}

export interface AutoBlobStorePreparation {
  opfsAvailable: boolean;
  opfsHas: boolean;
}

export class AutoBlobStore implements BlobStore {
  private opfsStore: OpfsBlobStore | null = null;
  private readonly idbStore: IdbBlobStore;
  private readonly db: HipFolioDb;
  private isOpfsPromise: Promise<boolean> | null = null;

  constructor(dbInstance?: HipFolioDb) {
    this.db = dbInstance ?? defaultDb;
    this.idbStore = new IdbBlobStore(this.db);
  }

  private async isOpfs(): Promise<boolean> {
    if (!this.isOpfsPromise) {
      this.isOpfsPromise = isOpfsSupported();
    }
    return this.isOpfsPromise;
  }

  private getOpfs(): OpfsBlobStore {
    if (!this.opfsStore) {
      this.opfsStore = new OpfsBlobStore();
    }
    return this.opfsStore;
  }

  /**
   * Used only when an explicit selected locator is conclusively missing. A
   * legacy candidate is returned only after its bytes prove the content hash,
   * so stale or corrupt legacy copies can never mask a missing selection.
   */
  private async readProvenLegacyBlob(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<Blob | null> {
    if (await this.isOpfs()) {
      const blob = await this.getOpfs().getBlob(hash, options);
      if (blob && blob.size > 0 && (await proveBlob(blob, hash, () => {}))) {
        return blob;
      }
    }
    const bytes = await this.idbStore.get(hash, options);
    if (bytes && bytes.byteLength > 0 && proveLegacyIdb(bytes, hash)) {
      return new Blob([bytes as Uint8Array<ArrayBuffer>]);
    }
    return null;
  }

  private async resolveMissingSelectedBlob(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<Blob | null> {
    const state = await readSelectedMissingState(this.db, hash);
    switch (state.kind) {
      case 'none':
        return null;
      case 'legacy-idb':
      case 'private-idb':
        if (!state.missing) return null;
        break;
      case 'legacy-opfs':
        if (!(await selectedOpfsMissing({ directory: 'blobs', name: hash }))) return null;
        break;
      case 'private-opfs':
        if (
          !(await selectedOpfsMissing({
            directory: PRIVATE_OPFS_DIRECTORY,
            name: state.objectId,
          }))
        ) {
          return null;
        }
        break;
    }
    return await this.readProvenLegacyBlob(hash, options);
  }

  /**
   * Performs only external OPFS work for a book-scan relink. The caller keeps
   * the transaction alive with Dexie.waitFor, then uses the IDB methods below
   * from the resumed transaction callback rather than from this async task.
   */
  async prepareForRelink(hash: string): Promise<AutoBlobStorePreparation> {
    if (!(await this.isOpfs())) {
      return { opfsAvailable: false, opfsHas: false };
    }
    return { opfsAvailable: true, opfsHas: await this.getOpfs().has(hash) };
  }

  /** Same-DB fallback operations for the resumed relink transaction callback. */
  hasInIdb(hash: string): Promise<boolean> {
    return this.idbStore.has(hash);
  }

  putInIdb(hash: string, bytes: Uint8Array): Promise<void> {
    // Called from inside a resumed Dexie transaction; acquiring an outer
    // cross-context lock here would drop the transaction zone or deadlock reset.
    return this.idbStore.putUnlocked(hash, bytes);
  }

  putInOpfs(hash: string, bytes: Uint8Array): Promise<void> {
    return this.getOpfs().putUnlocked(hash, bytes);
  }

  async put(hash: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void> {
    if (await this.isOpfs()) {
      return this.getOpfs().put(hash, bytes, options);
    }
    return this.idbStore.put(hash, bytes, options);
  }

  async putBlob(hash: string, blob: Blob, options?: BlobStoreOperationOptions): Promise<void> {
    if (await this.isOpfs()) {
      return this.getOpfs().putBlob(hash, blob, options);
    }
    return this.idbStore.putBlob(hash, blob, options);
  }

  async openWriteStream(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStreamWriter | null> {
    if (await this.isOpfs()) {
      return this.getOpfs().openWriteStream(hash, options);
    }
    return null;
  }

  async get(hash: string, options?: BlobStoreOperationOptions): Promise<Uint8Array | null> {
    const selected = await readSelectedBlob(hash, { db: this.db });
    if (selected !== undefined) {
      if (selected === null) {
        const replacement = await this.resolveMissingSelectedBlob(hash, options);
        return replacement ? new Uint8Array(await replacement.arrayBuffer()) : null;
      }
      return new Uint8Array(await selected.arrayBuffer());
    }
    if (await this.isOpfs()) {
      const result = await this.getOpfs().get(hash, options);
      if (result !== null) {
        return result;
      }
      return this.idbStore.get(hash, options);
    }
    return this.idbStore.get(hash, options);
  }

  async getBlob(hash: string, options?: BlobStoreOperationOptions): Promise<Blob | null> {
    const selected = await readSelectedBlob(hash, { db: this.db });
    if (selected !== undefined) {
      return selected ?? (await this.resolveMissingSelectedBlob(hash, options));
    }
    if (await this.isOpfs()) {
      const result = await this.getOpfs().getBlob(hash, options);
      if (result !== null) {
        return result;
      }
      return this.idbStore.getBlob(hash, options);
    }
    return this.idbStore.getBlob(hash, options);
  }

  async readBlob(
    hash: string,
    options?: BlobStoreOperationOptions,
  ): Promise<BlobStoreReader | null> {
    const selected = await readSelectedBlob(hash, { db: this.db });
    if (selected !== undefined) {
      if (selected === null) {
        const replacement = await this.resolveMissingSelectedBlob(hash, options);
        return replacement ? selectedBlobReader(replacement) : null;
      }
      return selectedBlobReader(selected);
    }
    if (await this.isOpfs()) {
      const result = await this.getOpfs().readBlob(hash, options);
      if (result !== null) return result;
    }
    return this.idbStore.readBlob(hash, options);
  }

  async has(hash: string, options?: BlobStoreOperationOptions): Promise<boolean> {
    const selected = await readSelectedBlob(hash, { db: this.db });
    if (selected !== undefined) {
      if (selected !== null) return selected.size > 0;
      const replacement = await this.resolveMissingSelectedBlob(hash, options);
      return replacement !== null && replacement.size > 0;
    }
    if (await this.isOpfs()) {
      const exists = await this.getOpfs().has(hash, options);
      if (exists) {
        return true;
      }
    }
    return this.idbStore.has(hash, options);
  }

  async delete(hash: string, options?: BlobStoreOperationOptions): Promise<void> {
    await withBlobMutationLock(async () => {
      await removeSelectedBlob(hash, { db: this.db });
      if (await this.isOpfs()) {
        await this.getOpfs().deleteUnlocked(hash, options);
        await this.idbStore.deleteUnlocked(hash, options);
        return;
      }
      await this.idbStore.deleteUnlocked(hash, options);
    }, false);
  }

  async listHashes(options?: BlobStoreOperationOptions): Promise<string[]> {
    const selectedHashes = await listSelectedHashes({ db: this.db });
    if (await this.isOpfs()) {
      const opfsHashes = await this.getOpfs().listHashes(options);
      const idbHashes = await this.idbStore.listHashes(options);
      return Array.from(new Set([...selectedHashes, ...opfsHashes, ...idbHashes]));
    }
    const idbHashes = await this.idbStore.listHashes(options);
    return Array.from(new Set([...selectedHashes, ...idbHashes]));
  }

  /** Legacy OPFS + IDB clear only. Caller already holds the mutation lock. */
  async clearLegacyUnlocked(options?: BlobStoreOperationOptions): Promise<void> {
    const failures: Array<{ backend: string; error: unknown }> = [];
    try {
      reportBackend(options, 'opfs');
      await clearOpfsBlobStorageForReset();
    } catch (error) {
      failures.push({ backend: 'OPFS', error });
    }
    try {
      await this.idbStore.clearUnlocked(options);
    } catch (error) {
      failures.push({ backend: 'IndexedDB', error });
    }
    if (failures.length > 0) {
      const message = failures
        .map(({ backend, error }) => `${backend}: ${readErrorMessage(error)}`)
        .join('; ');
      throw new Error(`Blob store reset failed: ${message}`, { cause: failures[0].error });
    }
  }

  /** Clears every blob namespace. Caller already holds the mutation lock. */
  async clearUnlocked(options?: BlobStoreOperationOptions): Promise<void> {
    // Advance the durable cross-context fence before deleting blobs so an
    // in-flight import that captured the previous epoch cannot publish.
    await advanceResetEpoch(this.db);
    const failures: Array<{ backend: string; error: unknown }> = [];
    try {
      await this.clearLegacyUnlocked(options);
    } catch (error) {
      failures.push({ backend: 'legacy blob stores', error });
    }
    let privateOpfsCleared = false;
    try {
      await clearPrivateOpfsObjectsForReset({
        db: this.db,
        getOpfsRoot: resetPrivateOpfsRoot,
      });
      privateOpfsCleared = true;
    } catch (error) {
      failures.push({ backend: 'private OPFS', error });
    }
    // Preserve restore evidence on private cleanup denial so a retry with OPFS
    // inaccessible cannot certify success while private files may remain.
    if (privateOpfsCleared) {
      try {
        const tableMap = new Map<string, Table>();
        const bankACatalog = libraryBank(this.db, 'A').blobCatalog;
        tableMap.set(bankACatalog.name, bankACatalog);
        tableMap.set(this.db.restoreObjects.name, this.db.restoreObjects);
        tableMap.set(this.db.blobChunks.name, this.db.blobChunks);
        tableMap.set(this.db.restoreJournal.name, this.db.restoreJournal);
        tableMap.set(this.db.restoreReceipts.name, this.db.restoreReceipts);
        for (const name of blobStorageTables) {
          if (!tableMap.has(name)) tableMap.set(name, this.db.table(name));
        }
        const bankBCatalog = libraryBank(this.db, 'B').blobCatalog;
        tableMap.set(bankBCatalog.name, bankBCatalog);
        tableMap.set(this.db.restoreStage.name, this.db.restoreStage);
        tableMap.set(this.db.restoreCommits.name, this.db.restoreCommits);
        const tables = [...tableMap.values()];
        await this.db.transaction('rw', tables, async () => {
          await Promise.all(tables.map((table) => table.clear()));
        });
        for (const table of tables) {
          if ((await table.count()) > 0) {
            throw new Error(`${table.name} entries still present`);
          }
        }
      } catch (error) {
        failures.push({ backend: 'restore tables', error });
      }
    }
    if (failures.length > 0) {
      const message = failures
        .map(({ backend, error }) => `${backend}: ${readErrorMessage(error)}`)
        .join('; ');
      throw new Error(`Blob store reset failed: ${message}`, { cause: failures[0].error });
    }
  }

  async clear(options?: BlobStoreOperationOptions): Promise<void> {
    await withBlobMutationLock(() => this.clearUnlocked(options), false);
  }
}

export function createBlobStore(dbInstance?: HipFolioDb): BlobStore {
  return new AutoBlobStore(dbInstance);
}

export const blobStore: BlobStore = createBlobStore();

export { traceRestoreBlobs } from './restoreBlobTrace';
