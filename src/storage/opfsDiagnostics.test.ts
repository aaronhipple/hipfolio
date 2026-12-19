import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpfsRestoreFailureSchema } from '../diagnostics/reportSchema';
import type { TransferFields, TransferTrace } from '../diagnostics/transferTrace';
import { transferErrorCode } from '../diagnostics/transferTrace';
import { importBundle, SMALL_PDF_BUFFER_CAP_BYTES } from '../services/bundleService';
import { installFakeOpfsLocks } from '../test/fakeOpfsLocks';
import { type BlobStoreOperationOptions, OpfsBlobStore } from './blobStore';
import { createDb } from './db';
import { sha256Hex } from './hash';
import {
  classifyOpfsErrorKind,
  createOpfsStructuredError,
  diagnosticStringByteLength,
  OPFS_DIAGNOSTIC_LIMITS,
  OPFS_STREAM_BATCH_CAP_BYTES,
  type OpfsFailureDetails,
  peekOpfsFailure,
  sanitizeOpfsWorkerRestoreDetails,
} from './opfsFailure';
import type { OpfsWorkerRequest, OpfsWorkerResponse } from './opfsWorker';
import { traceRestoreBlobs } from './restoreBlobTrace';

const VALID_FRAME = 'at write (https://example.test/worker.js:1:2)';
const originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');
const originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');

class FakeWorker {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent<OpfsWorkerResponse>) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  readonly requests: OpfsWorkerRequest[] = [];
  terminated = false;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(request: OpfsWorkerRequest, transfer: Transferable[] = []): void {
    this.requests.push(structuredClone(request, { transfer }));
  }

  respond(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<OpfsWorkerResponse>);
  }

  fail(): void {
    this.onerror?.();
  }

  terminate(): void {
    this.terminated = true;
  }
}

function installOpfsWithoutWritable() {
  const blobsDir = {
    getFileHandle: vi.fn(async () => ({})),
    removeEntry: vi.fn(async () => {}),
  };
  const root = {
    getDirectoryHandle: vi.fn(async () => blobsDir),
  };
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: vi.fn(async () => root) },
  });
  return { blobsDir, root };
}

async function waitForRequest(): Promise<{
  worker: FakeWorker;
  request: OpfsWorkerRequest;
}> {
  await vi.waitFor(() => {
    expect(FakeWorker.instances[0]?.requests).toHaveLength(1);
  });
  const worker = FakeWorker.instances[0];
  const request = worker?.requests[0];
  if (!worker || !request) throw new Error('OPFS worker request was not posted');
  return { worker, request };
}

async function settlePromises(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('Expected operation to reject');
}

function framedFailure(
  id: number,
  readFrames: () => string[],
  readDetails?: () => unknown,
): Record<string, unknown> {
  const response: Record<string, unknown> = {
    id,
    ok: false,
    site: 'write',
    errorKind: 'unknown',
  };
  Object.defineProperty(response, 'stackFrames', { get: readFrames });
  if (readDetails) Object.defineProperty(response, 'opfsRestore', { get: readDetails });
  return response;
}

interface FakeWorkerHandle {
  truncate(newSize: number): void;
  write(view: Uint8Array, options?: { at?: number }): number;
  getSize?(): number;
  flush(): void;
  close(): void;
}

function installWorkerHandle(handle: FakeWorkerHandle): void {
  const fileHandle = { createSyncAccessHandle: vi.fn(async () => handle) };
  const blobsDir = {
    getFileHandle: vi.fn(async () => fileHandle),
    removeEntry: vi.fn(async () => {}),
  };
  const root = { getDirectoryHandle: vi.fn(async () => blobsDir) };
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: vi.fn(async () => root) },
  });
}

function installMutableWorkerFs(
  initial: Map<string, Uint8Array>,
  options: {
    removeError?: (name: string) => Error | null;
    onHandle?: (name: string, node: { bytes: Uint8Array }) => Partial<FakeWorkerHandle> | undefined;
    onSlice?: (start: number, end: number) => void;
    onWholeRead?: () => void;
  } = {},
) {
  const files = new Map(initial);
  const removedEntries: string[] = [];
  const makeHandle = (name: string) => {
    const node = {
      get bytes(): Uint8Array {
        return files.get(name) ?? new Uint8Array(0);
      },
      set bytes(value: Uint8Array) {
        files.set(name, value);
      },
    };
    const base: FakeWorkerHandle = {
      truncate(newSize) {
        node.bytes = new Uint8Array(newSize);
      },
      write(view, writeOptions) {
        const at = writeOptions?.at ?? 0;
        const next = new Uint8Array(Math.max(node.bytes.byteLength, at + view.byteLength));
        next.set(node.bytes);
        next.set(view, at);
        node.bytes = next;
        return view.byteLength;
      },
      getSize() {
        return node.bytes.byteLength;
      },
      flush() {},
      close() {},
    };
    const overrides = options.onHandle?.(name, node) ?? {};
    return {
      kind: 'file',
      name,
      async getFile() {
        const bytes = node.bytes;
        const arrayBuffer = (value: Uint8Array): ArrayBuffer =>
          value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
        return {
          size: bytes.byteLength,
          async arrayBuffer() {
            options.onWholeRead?.();
            return arrayBuffer(bytes);
          },
          slice(start = 0, end = bytes.byteLength) {
            options.onSlice?.(start, end);
            const sliced = bytes.slice(start, end);
            return {
              size: sliced.byteLength,
              arrayBuffer: async () => arrayBuffer(sliced),
            };
          },
        } as unknown as File;
      },
      async createSyncAccessHandle() {
        return { ...base, ...overrides };
      },
    };
  };
  const dir = {
    kind: 'directory',
    name: 'blobs',
    async getFileHandle(name: string, handleOptions?: { create?: boolean }) {
      if (!files.has(name)) {
        if (handleOptions?.create) files.set(name, new Uint8Array(0));
        else {
          const error = new Error('NotFoundError');
          error.name = 'NotFoundError';
          throw error;
        }
      }
      return makeHandle(name);
    },
    async removeEntry(name: string) {
      const error = options.removeError?.(name);
      if (error) throw error;
      if (!files.has(name)) {
        const notFound = new Error('NotFoundError');
        notFound.name = 'NotFoundError';
        throw notFound;
      }
      removedEntries.push(name);
      files.delete(name);
    },
    async *entries() {
      for (const name of files.keys()) {
        yield [name, makeHandle(name)] as unknown as [string, FileSystemHandle];
      }
    },
    async *keys() {
      for (const name of files.keys()) {
        yield name;
      }
    },
  };
  const root = {
    kind: 'directory',
    name: '',
    async getDirectoryHandle() {
      return dir;
    },
  };
  const getDirectory = vi.fn(async () => root);
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory },
  });
  return { files, removedEntries, dir, root, getDirectory };
}

async function loadWorkerHandler(): Promise<{
  handler: (event: MessageEvent<OpfsWorkerRequest>) => Promise<void>;
  responses: OpfsWorkerResponse[];
}> {
  type Handler = (event: MessageEvent<OpfsWorkerRequest>) => Promise<void>;
  const responses: OpfsWorkerResponse[] = [];
  const scope: {
    onmessage: Handler | null;
    postMessage: (response: OpfsWorkerResponse) => void;
  } = {
    onmessage: null,
    postMessage: (response) => responses.push(response),
  };
  vi.stubGlobal('self', scope);
  vi.resetModules();
  await import('./opfsWorker');
  if (!scope.onmessage) throw new Error('OPFS worker handler was not installed');
  return { handler: scope.onmessage, responses };
}

async function loadWorkerHandlerPair(): Promise<{
  first: (event: MessageEvent<OpfsWorkerRequest>) => Promise<void>;
  second: (event: MessageEvent<OpfsWorkerRequest>) => Promise<void>;
  responses: OpfsWorkerResponse[];
}> {
  type Handler = (event: MessageEvent<OpfsWorkerRequest>) => Promise<void>;
  const responses: OpfsWorkerResponse[] = [];
  const makeScope = () => ({
    onmessage: null as Handler | null,
    // Both isolated module instances share this deterministic response sink;
    // the test switches the global scope only while installing/dispatching.
    postMessage: (response: OpfsWorkerResponse) => responses.push(response),
  });
  const firstScope = makeScope();
  vi.stubGlobal('self', firstScope);
  vi.resetModules();
  await import('./opfsWorker');
  const firstHandler = firstScope.onmessage;
  if (!firstHandler) throw new Error('First OPFS worker handler was not installed');

  const secondScope = makeScope();
  vi.stubGlobal('self', secondScope);
  vi.resetModules();
  await import('./opfsWorker');
  const secondHandler = secondScope.onmessage;
  if (!secondHandler) throw new Error('Second OPFS worker handler was not installed');

  return {
    first: (event) => {
      vi.stubGlobal('self', firstScope);
      return firstHandler(event);
    },
    second: (event) => {
      vi.stubGlobal('self', secondScope);
      return secondHandler(event);
    },
    responses,
  };
}

function workerMessage(data: OpfsWorkerRequest): MessageEvent<OpfsWorkerRequest> {
  return { data } as MessageEvent<OpfsWorkerRequest>;
}

beforeEach(() => {
  FakeWorker.instances.length = 0;
  vi.stubGlobal('Worker', FakeWorker);
  installFakeOpfsLocks();
  installOpfsWithoutWritable();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  if (originalStorageDescriptor) {
    Object.defineProperty(navigator, 'storage', originalStorageDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'storage');
  }
  if (originalLocksDescriptor) {
    Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
  } else {
    Reflect.deleteProperty(navigator, 'locks');
  }
});

describe('OPFS diagnostics blockers', () => {
  it('uses private structured tags and intrinsic brand-checked DOMException names', () => {
    const structured = createOpfsStructuredError('missing-stream', 'missing');
    expect(classifyOpfsErrorKind(structured)).toBe('missing-stream');
    expect(Object.getOwnPropertySymbols(structured)).toEqual([]);

    const nativeNames = new WeakMap<object, string>();
    class NativeDOMException {
      constructor(name: string) {
        nativeNames.set(this, name);
      }
    }
    Object.defineProperty(NativeDOMException.prototype, 'name', {
      get(this: object) {
        const name = nativeNames.get(this);
        if (name === undefined) throw new TypeError('Invalid DOMException brand');
        return name;
      },
    });
    vi.stubGlobal('DOMException', NativeDOMException);

    const nativeQuota = new NativeDOMException('QuotaExceededError');
    Object.defineProperty(nativeQuota, 'name', { configurable: true, value: 'SecurityError' });
    expect(classifyOpfsErrorKind(nativeQuota)).toBe('quota-exceeded');

    const forged = Object.create(NativeDOMException.prototype) as NativeDOMException;
    Object.defineProperty(forged, 'name', { value: 'QuotaExceededError' });
    expect(classifyOpfsErrorKind(forged)).toBe('unknown');

    const selfNamed = new Error('secret');
    selfNamed.name = 'QuotaExceededError';
    expect(classifyOpfsErrorKind(selfNamed)).toBe('unknown');
  });

  it('rejects a missing worker closeStream while keeping missing abort idempotent', async () => {
    type Handler = (event: MessageEvent<OpfsWorkerRequest>) => Promise<void>;
    const responses: OpfsWorkerResponse[] = [];
    const scope: {
      onmessage: Handler | null;
      postMessage: (response: OpfsWorkerResponse) => void;
    } = {
      onmessage: null,
      postMessage: (response) => {
        responses.push(response);
      },
    };
    vi.stubGlobal('self', scope);
    vi.resetModules();
    await import('./opfsWorker');

    const handler = scope.onmessage;
    if (!handler) throw new Error('OPFS worker handler was not installed');
    await handler({
      data: { id: 1, op: 'closeStream', streamId: 99 },
    } as MessageEvent<OpfsWorkerRequest>);
    await handler({
      data: { id: 2, op: 'abortStream', streamId: 99 },
    } as MessageEvent<OpfsWorkerRequest>);
    await handler({
      data: { id: 3, op: 'abortStream', streamId: 99 },
    } as MessageEvent<OpfsWorkerRequest>);

    expect(responses[0]).toMatchObject({
      id: 1,
      ok: false,
      site: 'stream-close',
      errorKind: 'missing-stream',
    });
    expect(responses[1]).toEqual({ id: 2, ok: true });
    expect(responses[2]).toEqual({ id: 3, ok: true });
  });

  it('accepts requested frames while the originating capture generation is live', async () => {
    const store = new OpfsBlobStore();
    const captureAllowed = true;
    let observed: OpfsFailureDetails | undefined;
    const operation = store.put('hash', new Uint8Array([1]), {
      shouldCaptureStack: () => captureAllowed,
      onOpfsFailure: (failure) => {
        observed = failure;
      },
    });
    const { worker, request } = await waitForRequest();
    expect(request.captureStack).toBe(true);

    const rejection = rejectionOf(operation);
    worker.respond({
      id: request.id,
      ok: false,
      site: 'write',
      errorKind: 'unknown',
      stackFrames: [VALID_FRAME],
    });
    await rejection;

    expect(observed?.stackFrames).toEqual([VALID_FRAME]);
  });

  it('does not read or persist frames after the originating generation is revoked', async () => {
    const store = new OpfsBlobStore();
    let generationActive = true;
    let observed: OpfsFailureDetails | undefined;
    const options: BlobStoreOperationOptions = {
      shouldCaptureStack: () => generationActive,
      onOpfsFailure: (failure) => {
        observed = failure;
      },
    };
    const operation = store.put('hash', new Uint8Array([1]), options);
    const { worker, request } = await waitForRequest();
    expect(request.captureStack).toBe(true);
    generationActive = false;
    options.shouldCaptureStack = () => true;
    const readFrames = vi.fn(() => [VALID_FRAME]);
    const readDetails = vi.fn(() => ({ message: 'SECRET_REVOKED_OPFS_MESSAGE' }));

    const rejection = rejectionOf(operation);
    worker.respond(framedFailure(request.id, readFrames, readDetails));
    await rejection;

    expect(readFrames).not.toHaveBeenCalled();
    expect(readDetails).not.toHaveBeenCalled();
    expect(observed?.stackFrames).toBeUndefined();
    expect(observed?.opfsRestore).toBeUndefined();
  });

  it('does not read worker frames or fall back to a local stack when not requested', async () => {
    const store = new OpfsBlobStore();
    let captureAllowed = false;
    let observed: OpfsFailureDetails | undefined;
    const events: Array<{ outcome: string; fields?: TransferFields }> = [];
    const trace: TransferTrace = {
      event: (_phase, outcome, fields) => {
        events.push({ outcome, fields });
      },
      canCaptureStack: () => captureAllowed,
    };
    const traced = traceRestoreBlobs(store, trace, () => {});
    const operation = traced.put('hash', new Uint8Array([1]), {
      onOpfsFailure: (failure) => {
        observed = failure;
      },
    });
    const { worker, request } = await waitForRequest();
    expect(request.captureStack).toBeUndefined();
    captureAllowed = true;
    const readFrames = vi.fn(() => [VALID_FRAME]);
    const readDetails = vi.fn(() => ({ message: 'SECRET_DISABLED_OPFS_MESSAGE' }));

    const rejection = rejectionOf(operation);
    worker.respond(framedFailure(request.id, readFrames, readDetails));
    await rejection;

    expect(readFrames).not.toHaveBeenCalled();
    expect(readDetails).not.toHaveBeenCalled();
    expect(observed?.stackFrames).toBeUndefined();
    expect(observed?.opfsRestore).toBeUndefined();
    expect(events.find((event) => event.outcome === 'error')?.fields?.stackFrames).toBeUndefined();
    expect(events.find((event) => event.outcome === 'error')?.fields?.opfsRestore).toBeUndefined();
  });

  it('rejects contradictory quota code and typed errorKind as a protocol error', async () => {
    const store = new OpfsBlobStore();
    const operation = store.put('hash', new Uint8Array([1]));
    const { worker, request } = await waitForRequest();

    const rejection = rejectionOf(operation);
    worker.respond({
      id: request.id,
      ok: false,
      code: 'quota-exceeded',
      site: 'write',
      errorKind: 'security-error',
    });
    const error = await rejection;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Malformed OPFS worker reply');
    expect(transferErrorCode(error)).toBe('worker-message-failed');
    expect(peekOpfsFailure(error)?.errorKind).toBe('unknown');
  });

  it('keeps a stream on its opening worker and rejects close after that worker dies', async () => {
    const store = new OpfsBlobStore();
    const opening = store.openWriteStream('hash');
    const { worker, request: openRequest } = await waitForRequest();
    worker.respond({ id: openRequest.id, ok: true });
    const writer = await opening;

    worker.fail();
    expect(worker.terminated).toBe(true);
    const closing = writer.close();
    const rejection = expect(closing).rejects.toThrow('OPFS worker is no longer available');
    await settlePromises();

    expect(FakeWorker.instances).toHaveLength(1);
    expect(worker.requests).toHaveLength(1);
    await rejection;
  });
});

describe('OPFS lost lookup connection discriminator', () => {
  const hash = 'a'.repeat(64);
  const connectionLost = () => new DOMException('Connection is lost', 'UnknownError');

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  function installLookupFailure(error = connectionLost()) {
    const locks = installFakeOpfsLocks();
    const write = vi.fn((bytes: Uint8Array) => bytes.byteLength);
    const syncHandle = { truncate: vi.fn(), write, flush: vi.fn(), close: vi.fn() };
    const createSyncAccessHandle = vi.fn(async () => syncHandle);
    const readBytes = vi.fn();
    const getFile = vi.fn(async () => ({ size: 2, arrayBuffer: readBytes }));
    const file = { createSyncAccessHandle, getFile };
    const stale = {
      getFileHandle: vi.fn(async () => file),
      removeEntry: vi.fn(async () => {}),
    };
    stale.getFileHandle
      .mockResolvedValueOnce(file)
      .mockResolvedValueOnce(file)
      .mockRejectedValueOnce(error);
    const fresh = {
      getFileHandle: vi.fn(async () => file),
      removeEntry: vi.fn(async () => {}),
    };
    const cachedRoot = { getDirectoryHandle: vi.fn(async () => stale) };
    const freshRoot = { getDirectoryHandle: vi.fn(async () => fresh) };
    const getDirectory = vi.fn(async () => freshRoot).mockResolvedValueOnce(cachedRoot);
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory },
    });
    return {
      locks,
      syncHandle,
      createSyncAccessHandle,
      readBytes,
      getFile,
      stale,
      fresh,
      freshRoot,
      getDirectory,
    };
  }

  async function warmStream(captureStack = true) {
    const { handler, responses } = await loadWorkerHandler();
    await handler(workerMessage({ id: 203, op: 'openStream', streamId: 3, hash, captureStack }));
    const write = (id: number) =>
      handler(
        workerMessage({
          id,
          op: 'writeStream',
          streamId: 3,
          hash,
          buffer: new ArrayBuffer(2),
          captureStack,
        }),
      );
    await write(204);
    expect(responses).toEqual([
      { id: 203, ok: true },
      { id: 204, ok: true },
    ]);
    return { handler, responses, failLookup: () => write(205) };
  }

  it('rejects a mismatched fresh EOF under the held lock without opening or replaying', async () => {
    const fs = installLookupFailure();
    const { handler, responses, failLookup } = await warmStream();
    expect(fs.getDirectory).toHaveBeenCalledTimes(1);
    expect(fs.getFile).not.toHaveBeenCalled();
    const locksInProbe: number[] = [];
    fs.getFile.mockImplementationOnce(async () => {
      locksInProbe.push(fs.locks.active.size);
      return { size: 1, arrayBuffer: fs.readBytes };
    });

    await failLookup();
    expect(responses[2]).toMatchObject({
      id: 205,
      ok: false,
      site: 'get-file',
      errorKind: 'unknown',
      opfsRestore: {
        message: 'Connection is lost',
        correlation: { requestId: 205, streamId: 3 },
      },
      opfsRecovery: {
        offset: 2,
        lookup: { stage: 'file-size', outcome: 'ok', size: 1, cleanup: 'removed' },
      },
    });
    expect(responses[2]).not.toHaveProperty('opfsRestore.connectionProbe');
    expect(responses[2]).not.toHaveProperty('opfsRestore.write');
    expect(fs.getDirectory).toHaveBeenCalledTimes(2);
    expect(fs.stale.getFileHandle).toHaveBeenLastCalledWith(hash, { create: false });
    expect(fs.freshRoot.getDirectoryHandle.mock.calls).toEqual([['blobs']]);
    expect(fs.fresh.getFileHandle.mock.calls).toEqual([[hash]]);
    expect(fs.getFile).toHaveBeenCalledTimes(1);
    expect(fs.readBytes).not.toHaveBeenCalled();
    expect(fs.createSyncAccessHandle).toHaveBeenCalledTimes(2);
    expect(fs.syncHandle.truncate).toHaveBeenCalledTimes(1);
    expect(fs.syncHandle.write).toHaveBeenCalledTimes(1);
    expect(locksInProbe).toEqual([1]);
    expect(fs.locks.requests).toHaveLength(1);
    expect(fs.locks.active.size).toBe(0);
    await handler(workerMessage({ id: 206, op: 'abortStream', hash, streamId: 3 }));
    expect(responses[3]).toEqual({ id: 206, ok: true });
    expect(fs.stale.removeEntry.mock.calls).toEqual([[hash]]);
    expect(fs.fresh.removeEntry).not.toHaveBeenCalled();
  });

  it.each([
    ['root', 'failed'],
    ['blobs-directory', 'not-found'],
    ['file-lookup', 'not-found'],
    ['file-size', 'failed'],
  ] as const)(
    'reports recovery at %s / %s without exposing reacquisition or cleanup errors',
    async (stage, outcome) => {
      const fs = installLookupFailure();
      const privateMessage = '/private/do-not-report';
      // happy-dom uses an own `name` field, not the browser's brand-checked getter.
      class ProbeDOMException extends Error {
        #nativeName = 'NotFoundError';
        get name() {
          return this.#nativeName;
        }
      }
      vi.stubGlobal('DOMException', ProbeDOMException);
      const nativeError =
        outcome === 'not-found' ? new ProbeDOMException(privateMessage) : new Error(privateMessage);
      const rejectAt = {
        root: fs.getDirectory,
        'blobs-directory': fs.freshRoot.getDirectoryHandle,
        'file-lookup': fs.fresh.getFileHandle,
        'file-size': fs.getFile,
      };
      rejectAt[stage].mockRejectedValueOnce(nativeError);
      fs.stale.removeEntry.mockRejectedValueOnce(new Error(privateMessage));
      const { responses, failLookup } = await warmStream();
      await failLookup();
      expect(responses[2]).toMatchObject({
        ok: false,
        site: 'get-file',
        errorKind: 'unknown',
        opfsRestore: { message: 'Connection is lost' },
        opfsRecovery: { offset: 2, lookup: { stage, outcome, cleanup: 'failed' } },
      });
      expect(responses[2]).not.toHaveProperty('opfsRecovery.lookup.size');
      expect(fs.syncHandle.write).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(responses[2])).not.toContain(privateMessage);
    },
  );

  it('times out a hanging fresh root, letting normal cleanup finish without later probe steps', async () => {
    const fs = installLookupFailure();
    const root = deferred<Awaited<ReturnType<typeof fs.getDirectory>>>();
    fs.getDirectory.mockReturnValueOnce(root.promise);
    const { responses, failLookup } = await warmStream();
    vi.useFakeTimers();
    try {
      const pending = failLookup();
      await vi.advanceTimersByTimeAsync(999);
      expect(responses).toHaveLength(2);
      expect(fs.stale.removeEntry).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(responses[2]).toMatchObject({
        ok: false,
        site: 'get-file',
        opfsRestore: { message: 'Connection is lost' },
        opfsRecovery: {
          offset: 2,
          lookup: { stage: 'root', outcome: 'timeout', cleanup: 'removed' },
        },
      });
      expect(fs.locks.active.size).toBe(0);
      root.resolve(fs.freshRoot);
      await settlePromises();
      expect(fs.freshRoot.getDirectoryHandle).not.toHaveBeenCalled();
      expect(responses).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    'does not recover initialization; only recording enables the failure probe (consent: %s)',
    async (captureStack) => {
      const fs = installLookupFailure();
      fs.stale.getFileHandle.mockReset().mockRejectedValueOnce(connectionLost());
      const { handler, responses } = await loadWorkerHandler();
      await handler(workerMessage({ id: 203, op: 'openStream', streamId: 3, hash, captureStack }));
      expect(responses[0]).toMatchObject({ ok: false, site: 'get-file' });
      expect(responses[0]).not.toHaveProperty('opfsRecovery');
      if (captureStack) {
        expect(responses[0]).toHaveProperty('opfsRestore.connectionProbe', {
          stage: 'file-size',
          outcome: 'ok',
          size: 2,
          cleanup: 'removed',
        });
      } else {
        expect(responses[0]).not.toHaveProperty('opfsRestore');
      }
      expect(fs.getDirectory).toHaveBeenCalledTimes(captureStack ? 2 : 1);
      expect(fs.createSyncAccessHandle).not.toHaveBeenCalled();
      await handler(workerMessage({ id: 206, hash, buffer: new ArrayBuffer(1) }));
      expect(responses[1]).toEqual({ id: 206, ok: true });
      expect(fs.getDirectory).toHaveBeenCalledTimes(captureStack ? 3 : 2);
    },
  );

  it('does not invalidate a replacement cache entry when a late lookup on the old directory fails', async () => {
    const fs = installLookupFailure();
    const { handler, responses, failLookup } = await warmStream(false);
    const oldLookup = deferred<Awaited<ReturnType<typeof fs.stale.getFileHandle>>>();
    // First make a lookup on another hash hang; the stream failure hits the old cache too.
    fs.stale.getFileHandle
      .mockReset()
      .mockReturnValueOnce(oldLookup.promise)
      .mockRejectedValueOnce(connectionLost());
    const pending = handler(
      workerMessage({ id: 206, hash: 'b'.repeat(64), buffer: new ArrayBuffer(1) }),
    );
    await vi.waitFor(() => expect(fs.stale.getFileHandle).toHaveBeenCalledTimes(1));
    await failLookup();
    const write = (id: number) =>
      handler(workerMessage({ id, hash: 'c'.repeat(64), buffer: new ArrayBuffer(1) }));
    await write(207);
    oldLookup.reject(connectionLost());
    await pending;
    await write(208);
    expect(fs.getDirectory).toHaveBeenCalledTimes(2);
    expect(responses.slice(2)).toMatchObject([
      { id: 205, ok: true },
      { id: 207, ok: true },
      { id: 206, ok: false },
      { id: 208, ok: true },
    ]);
  });

  it('does not publish an older recovery directory over a newer ordinary cache fill', async () => {
    const fs = installLookupFailure();
    const { handler, responses, failLookup } = await warmStream();
    const delayedRecovery = deferred<Awaited<ReturnType<typeof fs.getDirectory>>>();
    const otherDir = {
      ...fs.fresh,
      getFileHandle: vi.fn(async () => ({
        getFile: fs.getFile,
        createSyncAccessHandle: fs.createSyncAccessHandle,
      })),
    };
    fs.getDirectory
      .mockReturnValueOnce(delayedRecovery.promise)
      .mockResolvedValueOnce({ getDirectoryHandle: vi.fn(async () => otherDir) });
    const pending = failLookup();
    await vi.waitFor(() => expect(fs.getDirectory).toHaveBeenCalledTimes(2));
    const unrelated = 'b'.repeat(64);
    await handler(workerMessage({ id: 206, hash: unrelated, buffer: new ArrayBuffer(1) }));
    delayedRecovery.resolve(fs.freshRoot);
    await pending;
    await handler(workerMessage({ id: 207, hash: unrelated, buffer: new ArrayBuffer(1) }));
    expect(responses.slice(2)).toEqual([
      { id: 206, ok: true },
      { id: 205, ok: true },
      { id: 207, ok: true },
    ]);
    expect(fs.getDirectory).toHaveBeenCalledTimes(3);
    expect(otherDir.getFileHandle).toHaveBeenCalledTimes(2);
    expect(fs.fresh.getFileHandle.mock.calls).toEqual([[hash]]);
  });

  it('uses up the guarded attempt for the entire stream; a second loss retires ownership', async () => {
    const fs = installLookupFailure();
    const { handler, responses, failLookup } = await warmStream(false);
    await failLookup();
    expect(responses[2]).toEqual({ id: 205, ok: true });
    fs.fresh.getFileHandle.mockRejectedValueOnce(connectionLost());
    await handler(
      workerMessage({ id: 206, op: 'writeStream', hash, streamId: 3, buffer: new ArrayBuffer(2) }),
    );
    expect(responses[3]).toEqual({ id: 206, ok: false, site: 'get-file', errorKind: 'unknown' });
    expect(fs.getDirectory).toHaveBeenCalledTimes(2);
    expect(fs.syncHandle.write).toHaveBeenCalledTimes(2);
    expect(fs.fresh.removeEntry).toHaveBeenCalledOnce();
    expect(fs.locks.active.size).toBe(0);
  });

  it.each(['open', 'write', 'flush', 'close'] as const)(
    'never replays a failed %s, even with the exact connection message',
    async (fault) => {
      const fs = installLookupFailure();
      const { responses, failLookup } = await warmStream();
      const file = await fs.fresh.getFileHandle();
      fs.stale.getFileHandle.mockReset().mockResolvedValueOnce(file);
      const phase = {
        open: fs.createSyncAccessHandle,
        write: fs.syncHandle.write,
        flush: fs.syncHandle.flush,
        close: fs.syncHandle.close,
      }[fault];
      phase.mockImplementationOnce(() => {
        throw connectionLost();
      });
      await failLookup();
      expect(responses[2]).toMatchObject({
        ok: false,
        site: fault === 'open' ? 'open-sync-handle' : `stream-${fault}`,
        opfsRestore: { message: 'Connection is lost' },
      });
      expect(responses[2]).not.toHaveProperty('opfsRecovery');
      expect(fs.getDirectory).toHaveBeenCalledTimes(1);
      expect(fs.createSyncAccessHandle).toHaveBeenCalledTimes(3);
      expect(fs.syncHandle.write).toHaveBeenCalledTimes(fault === 'open' ? 1 : 2);
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'keeps the timeout if the fresh open settles late (%s)',
    async (settlement) => {
      const fs = installLookupFailure();
      const { handler, responses, failLookup } = await warmStream();
      const late = deferred<typeof fs.syncHandle>();
      fs.createSyncAccessHandle.mockReturnValueOnce(late.promise);
      vi.useFakeTimers();
      try {
        const pending = failLookup();
        await vi.advanceTimersByTimeAsync(1_000);
        await pending;
        const lateHandle = {
          ...fs.syncHandle,
          write: vi.fn(),
          close: vi.fn(() => {
            throw new Error('/private/late-close');
          }),
        };
        if (settlement === 'resolve') late.resolve(lateHandle);
        else late.reject(new Error('/private/late-open'));
        await settlePromises();
        expect(responses[2]).toMatchObject({
          ok: false,
          site: 'get-file',
          opfsRecovery: { retry: 'timeout' },
        });
        expect(responses[2]).not.toHaveProperty('opfsRecovery.retryFailureSite');
        expect(JSON.stringify(responses[2])).not.toContain('/private/');
        expect(lateHandle.close).toHaveBeenCalledTimes(settlement === 'resolve' ? 1 : 0);
        expect(lateHandle.write).not.toHaveBeenCalled();
        await handler(workerMessage({ id: 206, hash, buffer: new ArrayBuffer(1) }));
        expect(responses[3]).toEqual({ id: 206, ok: true });
        expect(fs.getDirectory).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['open', 'write', 'flush', 'close'] as const)(
    'preserves the initial get-file error and marks a failed retry at %s',
    async (fault) => {
      const fs = installLookupFailure();
      const { responses, failLookup } = await warmStream();
      const phase = {
        open: fs.createSyncAccessHandle,
        write: fs.syncHandle.write,
        flush: fs.syncHandle.flush,
        close: fs.syncHandle.close,
      }[fault];
      phase.mockImplementationOnce(() => {
        throw new DOMException(`/private/${fault}`, 'QuotaExceededError');
      });
      if (fault === 'write' || fault === 'flush') {
        fs.syncHandle.close.mockImplementationOnce(() => {
          throw new Error('/private/cleanup-close');
        });
      }
      await failLookup();
      expect(responses[2]).toMatchObject({
        ok: false,
        site: 'get-file',
        errorKind: 'unknown',
        opfsRestore: { message: 'Connection is lost' },
        opfsRecovery: {
          offset: 2,
          retry: 'failed',
          retryFailureSite: fault === 'open' ? 'open-sync-handle' : `stream-${fault}`,
          lookup: { cleanup: 'removed' },
        },
      });
      expect(JSON.stringify(responses[2])).not.toContain('/private/');
      expect(fs.getDirectory).toHaveBeenCalledTimes(2);
      expect(fs.syncHandle.write.mock.calls).toMatchObject(
        fault === 'open'
          ? [[new Uint8Array(2), { at: 0 }]]
          : [
              [new Uint8Array(2), { at: 0 }],
              [new Uint8Array(2), { at: 2 }],
            ],
      );
      expect(fs.locks.active.size).toBe(0);
    },
  );

  it('times out persisted verification without reading bytes from a late snapshot', async () => {
    const fs = installLookupFailure();
    const { handler, responses, failLookup } = await warmStream();
    await failLookup();
    const slice = vi.fn();
    const snapshot = deferred<{
      size: number;
      arrayBuffer: typeof fs.readBytes;
      slice: typeof slice;
    }>();
    fs.getFile.mockReturnValueOnce(snapshot.promise);
    vi.useFakeTimers();
    try {
      const pending = handler(
        workerMessage({
          id: 206,
          op: 'closeStream',
          streamId: 3,
          hash,
          captureStack: true,
        }),
      );
      await vi.advanceTimersByTimeAsync(59_999);
      expect(responses).toHaveLength(3);
      expect(fs.locks.active.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(responses[3]).toMatchObject({
        ok: false,
        site: 'get-file',
        opfsRestore: { message: 'Connection is lost' },
        opfsRecovery: { retry: 'ok', stored: 'timeout' },
      });
      expect(fs.locks.active.size).toBe(0);
      snapshot.resolve({ size: 4, arrayBuffer: fs.readBytes, slice });
      await settlePromises();
      expect(slice).not.toHaveBeenCalled();
      expect(fs.readBytes).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('strips raw probe fields and validates only the typed result', () => {
    const connectionProbe = {
      stage: 'file-lookup',
      outcome: 'not-found',
      error: '/private/file',
      cleanup: 'arbitrary text',
    };
    const sanitized = sanitizeOpfsWorkerRestoreDetails({ connectionProbe });
    expect(sanitized).toEqual({ connectionProbe: { stage: 'file-lookup', outcome: 'not-found' } });
    expect(OpfsRestoreFailureSchema.safeParse(sanitized).success).toBe(true);
    expect(OpfsRestoreFailureSchema.safeParse({ connectionProbe }).success).toBe(false);
    for (const invalid of [
      { stage: '/private/file', outcome: 'failed' },
      { stage: 'root', outcome: 'arbitrary' },
      { stage: 'file-lookup', outcome: 'ok', size: 2 },
      { stage: 'file-size', outcome: 'ok', size: -1 },
    ]) {
      expect(sanitizeOpfsWorkerRestoreDetails({ connectionProbe: invalid })).toBeUndefined();
      expect(OpfsRestoreFailureSchema.safeParse({ connectionProbe: invalid }).success).toBe(false);
    }
  });
});

describe('read-only OPFS snapshot recovery', () => {
  function installSnapshots(getFile: () => Promise<unknown>, reacquire: () => Promise<unknown>) {
    const oldFile = { getFile: vi.fn(getFile) };
    const newFile = { getFile: vi.fn(reacquire) };
    const oldDir = { getFileHandle: vi.fn(async () => oldFile) };
    const newDir = { getFileHandle: vi.fn(async () => newFile) };
    const newRoot = { getDirectoryHandle: vi.fn(async () => newDir) };
    const oldRoot = { getDirectoryHandle: vi.fn(async () => oldDir) };
    const getDirectory = vi.fn(async () => newRoot).mockResolvedValueOnce(oldRoot);
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory } });
    return { oldRoot, newRoot, newDir, newFile, getDirectory };
  }

  it('reopens the same snapshot read-only but never replays a slice after handoff', async () => {
    const lost = new Error('Connection is lost');
    const arrayBuffer = vi.fn(async () => {
      throw lost;
    });
    const slice = vi.fn(() => ({ arrayBuffer }));
    const store = new OpfsBlobStore();
    const fs = installSnapshots(
      async () => {
        throw lost;
      },
      async () => ({ size: 4, slice }),
    );
    const reader = await store.readBlob('same-hash');
    expect(reader?.size).toBe(4);
    expect(fs.oldRoot.getDirectoryHandle.mock.calls).toEqual([['blobs']]);
    expect(fs.newRoot.getDirectoryHandle.mock.calls).toEqual([['blobs']]);
    expect(fs.newDir.getFileHandle.mock.calls).toEqual([['same-hash']]);
    await expect(reader?.read(1, 2)).rejects.toBe(lost);
    expect(slice.mock.calls).toEqual([[1, 3]]);
    expect(arrayBuffer).toHaveBeenCalledOnce();
    expect(fs.newFile.getFile).toHaveBeenCalledOnce();
    expect(fs.getDirectory).toHaveBeenCalledTimes(2);
    expect(await store.has('same-hash')).toBe(true);
    expect(fs.getDirectory).toHaveBeenCalledTimes(2);
  });

  it('preserves the original bounded-reader error when the fresh lookup fails', async () => {
    const lost = new Error('Connection is lost');
    const fs = installSnapshots(
      async () => {
        throw lost;
      },
      async () => {
        throw new Error('other');
      },
    );
    await expect(new OpfsBlobStore().readBlob('same-hash')).rejects.toBe(lost);
    expect(fs.getDirectory).toHaveBeenCalledTimes(2);
    expect(fs.newFile.getFile).toHaveBeenCalledOnce();
  });
});

describe('persisted proof of recovered worker streams', () => {
  it.each([
    ['pass', true],
    ['pass', false],
    ['hash-mismatch', true],
    ['size-mismatch', true],
    ['read-failed', true],
  ] as const)(
    'reports %s only after persisted verification (capture %s)',
    async (outcome, capture) => {
      const locks = installFakeOpfsLocks();
      const pdf = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 23).fill(123);
      const hash = await sha256Hex(pdf);
      const manifest = {
        schemaVersion: 1,
        exportedAt: Date.now(),
        scope: 'full',
        includesPdfBlobs: true,
        books: [],
        songs: [],
        charts: [],
        projects: [],
        setlists: [],
        audioTracks: [],
        annotations: [],
        pdfFiles: [
          {
            id: hash,
            filename: 'test-recovered.pdf',
            aliases: [],
            pageCount: 1,
            byteSize: pdf.byteLength,
            kind: 'standalone',
            writtenFor: 'C',
            pageAnchors: [],
            projectIds: [],
            createdAt: Date.now(),
          },
        ],
      };
      const zip = zipSync({
        'manifest.json': strToU8(JSON.stringify(manifest)),
        [`blobs/${hash}.bin`]: pdf,
      });
      const positionedWrites: [number, number][] = [];
      const slices: [number, number][] = [];
      const wholeRead = vi.fn();
      const fs = installMutableWorkerFs(new Map(), {
        onHandle: (_name, node) => ({
          write(bytes, options) {
            const offset = options?.at ?? -1;
            expect(offset).toBe(node.bytes.byteLength);
            const end = offset + bytes.byteLength;
            const extra = outcome === 'size-mismatch' && end === pdf.byteLength ? 1 : 0;
            const next = new Uint8Array(end + extra);
            next.set(node.bytes);
            next.set(bytes, offset);
            node.bytes = next;
            positionedWrites.push([offset, bytes.byteLength]);
            return bytes.byteLength;
          },
        }),
        onWholeRead: wholeRead,
        onSlice(start, end) {
          expect(locks.active.size).toBe(1);
          slices.push([start, end]);
          if (outcome === 'read-failed') throw new Error('/private/native-read-error');
        },
      });
      let lostAt: number | undefined;
      const originalLookup = fs.dir.getFileHandle;
      vi.spyOn(fs.dir, 'getFileHandle').mockImplementation(async (name, options) => {
        if (!options?.create && positionedWrites.length === 1 && lostAt === undefined) {
          lostAt = fs.files.get(hash)?.byteLength;
          if (outcome === 'hash-mismatch') fs.files.get(hash)?.fill(5, 0, 1);
          throw new DOMException('Connection is lost', 'UnknownError');
        }
        return originalLookup(name, options);
      });
      const freshLookup = vi.fn(originalLookup);
      const freshRoot = {
        ...fs.root,
        getDirectoryHandle: vi.fn(async () => ({
          ...fs.dir,
          getFileHandle: freshLookup,
        })),
      };
      fs.getDirectory.mockImplementation(async () => (lostAt === undefined ? fs.root : freshRoot));

      const mainSelf = globalThis.self;
      const { handler, responses } = await loadWorkerHandler();
      const workerSelf = globalThis.self;
      vi.stubGlobal('self', mainSelf);
      let responseIndex = 0;
      class DetachingWorker {
        onmessage: ((event: MessageEvent<OpfsWorkerResponse>) => void) | null = null;
        postMessage(request: OpfsWorkerRequest, transfer: Transferable[] = []) {
          const data = structuredClone(request, { transfer });
          if ('buffer' in request) expect(request.buffer.byteLength).toBe(0);
          vi.stubGlobal('self', workerSelf);
          void handler(workerMessage(data)).then(() => {
            const response = responses[responseIndex++];
            vi.stubGlobal('self', mainSelf);
            if (response) this.onmessage?.({ data: response } as MessageEvent<OpfsWorkerResponse>);
          });
        }
        terminate() {}
      }
      vi.stubGlobal('Worker', DetachingWorker);
      const event = vi.fn<TransferTrace['event']>();
      const trace = { event, canCaptureStack: () => capture };
      const db = createDb(`recovered-worker-${crypto.randomUUID()}`);
      await db.open();
      try {
        const restore = importBundle(zip, { db, blobStore: new OpfsBlobStore(), trace });
        if (outcome === 'pass') {
          await expect(restore).resolves.toMatchObject({ writtenPdfCount: 1, skippedPdfCount: 0 });
          expect(await db.pdfFiles.get(hash)).toBeDefined();
          expect(fs.files.get(hash)).toEqual(pdf);
        } else {
          await expect(restore).rejects.toThrow('OPFS worker operation failed');
          expect(await db.pdfFiles.count()).toBe(0);
          expect(
            event.mock.calls.some(
              ([phase, , fields]) => phase === 'blob-write' && fields?.irreversible === 'partial',
            ),
          ).toBe(true);
          expect(
            event.mock.calls.some(([, , fields]) => fields?.irreversible === 'committed'),
          ).toBe(false);
        }
        expect(lostAt).toBe(positionedWrites[0]?.[1]);
        expect(positionedWrites[1]?.[0]).toBe(lostAt);
        expect(positionedWrites.reduce((sum, [, size]) => sum + size, 0)).toBe(pdf.byteLength);
        expect(freshRoot.getDirectoryHandle.mock.calls).toEqual([['blobs']]);
        expect(freshLookup.mock.calls[0]).toEqual([hash]);
        expect(slices).toHaveLength(
          outcome === 'size-mismatch' ? 0 : outcome === 'read-failed' ? 1 : 3,
        );
        for (const [start, end] of slices)
          expect(end - start).toBeLessThanOrEqual(OPFS_STREAM_BATCH_CAP_BYTES);
        expect(wholeRead).not.toHaveBeenCalled();
        expect(locks.active.size).toBe(0);
        const recoveryEvents = event.mock.calls.filter(([, , fields]) => !!fields?.opfsRecovery);
        if (capture) {
          expect(recoveryEvents).toHaveLength(1);
          expect(recoveryEvents[0]).toMatchObject([
            'blob-write',
            outcome === 'pass' ? 'ok' : 'error',
            {
              backend: 'opfs-worker',
              irreversible: 'partial',
              opfsRecovery: {
                offset: lostAt,
                lookup: { stage: 'file-size', outcome: 'ok', size: lostAt },
                retry: 'ok',
                stored: outcome,
              },
            },
          ]);
          if (outcome !== 'pass')
            expect(recoveryEvents[0]?.[2]).toMatchObject({
              site: 'get-file',
              opfsRestore: { message: 'Connection is lost', correlation: { streamId: 1 } },
            });
        } else {
          expect(recoveryEvents).toHaveLength(0);
          expect(JSON.stringify(responses)).not.toMatch(/opfsRecovery|opfsRestore/);
        }
      } finally {
        await db.delete();
      }
    },
  );
});

describe('OPFS restore failure details', () => {
  it('marks a completed worker batch partial before a later batch fails', async () => {
    const store = new OpfsBlobStore();
    const events: Array<{ outcome: string; fields?: TransferFields }> = [];
    const states: string[] = [];
    const trace: TransferTrace = {
      event: (_phase, outcome, fields) => {
        events.push({ outcome, fields });
      },
      canCaptureStack: () => false,
    };
    const traced = traceRestoreBlobs(store, trace, (state) => states.push(state));
    if (!traced.openWriteStream) throw new Error('Expected a streaming store');
    const opening = traced.openWriteStream('hash');
    const { worker, request: openRequest } = await waitForRequest();
    worker.respond({ id: openRequest.id, ok: true });
    const writer = await opening;
    if (!writer) throw new Error('Expected a worker writer');

    const first = writer.write(new Uint8Array([1, 2, 3]));
    await vi.waitFor(() => expect(worker.requests).toHaveLength(2));
    const firstRequest = worker.requests[1];
    worker.respond({ id: firstRequest.id, ok: true });
    await first;
    expect(states).toContain('written');

    const second = writer.write(new Uint8Array([4, 5]));
    await vi.waitFor(() => expect(worker.requests).toHaveLength(3));
    const secondRequest = worker.requests[2];
    const rejection = rejectionOf(second);
    worker.respond({
      id: secondRequest.id,
      ok: false,
      site: 'stream-write',
      errorKind: 'invalid-state',
    });
    await rejection;
    expect(events.find((event) => event.outcome === 'error')?.fields?.irreversible).toBe('partial');

    const aborting = writer.abort();
    await vi.waitFor(() => expect(worker.requests).toHaveLength(4));
    const abortRequest = worker.requests[3];
    worker.respond({ id: abortRequest.id, ok: true });
    await aborting;
  });

  it('marks the first confirmed ZIP subbatch partial before the second subbatch fails', async () => {
    const store = new OpfsBlobStore();
    const events: Array<{ outcome: string; fields?: TransferFields }> = [];
    const states: string[] = [];
    const trace: TransferTrace = {
      event: (_phase, outcome, fields) => {
        events.push({ outcome, fields });
      },
      // The internal batch callback is deliberately independent of stack opt-in.
      canCaptureStack: () => false,
    };
    const traced = traceRestoreBlobs(store, trace, (state) => states.push(state));
    if (!traced.openWriteStream) throw new Error('Expected a streaming store');
    const opening = traced.openWriteStream('hash');
    await vi.waitFor(() => expect(FakeWorker.instances[0]?.requests).toHaveLength(1));
    const worker = FakeWorker.instances[0];
    const openRequest = worker.requests[0];
    worker.respond({ id: openRequest.id, ok: true });
    const writer = await opening;
    if (!writer) throw new Error('Expected a worker writer');

    // One inflated ZIP chunk larger than the worker cap is split into two
    // requests. The first response must be observable before request two.
    const writing = writer.write(new Uint8Array(OPFS_STREAM_BATCH_CAP_BYTES + 17));
    const rejection = rejectionOf(writing);
    await vi.waitFor(() => expect(worker.requests).toHaveLength(2));
    const first = worker.requests[1];
    worker.respond({ id: first.id, ok: true });
    await vi.waitFor(() => expect(worker.requests).toHaveLength(3));
    expect(states).toContain('written');
    const second = worker.requests[2];
    worker.respond({
      id: second.id,
      ok: false,
      site: 'stream-write',
      errorKind: 'invalid-state',
    });
    await rejection;
    expect(events.find((event) => event.outcome === 'error')?.fields?.irreversible).toBe('partial');

    const aborting = writer.abort();
    await vi.waitFor(() => expect(worker.requests).toHaveLength(4));
    worker.respond({ id: worker.requests[3].id, ok: true });
    await aborting;
  });

  it('retries short writes and preserves the original later-batch failure and bounded probe', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const original = new DOMException(
      'synthetic native write detail /private/backup.pdf',
      'NoModificationAllowedError',
    );
    let attempt = 0;
    const write = vi.fn((view: Uint8Array, _options?: { at?: number }): number => {
      attempt += 1;
      if (attempt === 3) {
        now = 1_500;
        throw original;
      }
      return attempt === 1 ? 2 : view.byteLength;
    });
    const getSize = vi.fn(() => 4);
    const flush = vi.fn();
    const close = vi.fn();
    installWorkerHandle({
      truncate: vi.fn(),
      write,
      getSize,
      flush,
      close,
    });
    const { handler, responses } = await loadWorkerHandler();

    await handler(
      workerMessage({ id: 1, op: 'openStream', streamId: 42, hash: 'hash', captureStack: true }),
    );
    now = 1_100;
    await handler(
      workerMessage({
        id: 2,
        op: 'writeStream',
        streamId: 42,
        hash: 'hash',
        buffer: new Uint8Array(4).buffer,
        captureStack: true,
      }),
    );
    now = 1_200;
    await handler(
      workerMessage({
        id: 3,
        op: 'writeStream',
        streamId: 42,
        hash: 'hash',
        buffer: new Uint8Array(3).buffer,
        captureStack: true,
      }),
    );

    expect(write.mock.calls.map((call) => call[1]?.at)).toEqual([0, 2, 4]);
    expect(write).toHaveBeenCalledTimes(3);
    expect(getSize).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(2); // initialization + successful batch
    expect(close).toHaveBeenCalledTimes(3); // initialization + success + failed-batch cleanup
    const failure = responses[2];
    if (!failure || failure.ok) throw new Error('Expected a worker write failure');
    expect(failure).toMatchObject({
      site: 'stream-write',
      // happy-dom does not expose the native DOMException brand getter.
      errorKind: 'unknown',
      opfsRestore: {
        message: 'synthetic native write detail /private/backup.pdf',
        correlation: { requestId: 3, streamId: 42 },
        write: {
          offset: 4,
          requestedBytes: 3,
          writeNumber: 3,
          handleAgeMs: 300,
          recentWrites: [
            { attemptedBytes: 4, returnedBytes: 2 },
            { attemptedBytes: 2, returnedBytes: 2 },
            { attemptedBytes: 3 },
          ],
          sizeProbe: { size: 4 },
        },
      },
    });
    expect(responses.slice(0, 2).every((response) => response.ok)).toBe(true);

    // A failed stream cannot be closed as a successful partial commit.
    await handler(workerMessage({ id: 4, op: 'closeStream', streamId: 42, hash: 'hash' }));
    expect(responses[3]).toMatchObject({ ok: false, site: 'stream-close' });
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('bounds streaming history across batches and keeps probe errors separate', async () => {
    const original = new Error('tenth streaming batch failed');
    let attempt = 0;
    const write = vi.fn((view: Uint8Array) => {
      attempt++;
      if (attempt === 10) throw original;
      return view.byteLength;
    });
    const getSize = vi.fn(() => {
      throw new Error('separate streaming probe failure');
    });
    installWorkerHandle({
      truncate: vi.fn(),
      write,
      getSize,
      flush: vi.fn(),
      close: vi.fn(),
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({ id: 1, op: 'openStream', streamId: 88, hash: 'hash', captureStack: true }),
    );
    for (let batch = 1; batch <= 10; batch++) {
      await handler(
        workerMessage({
          id: batch + 1,
          op: 'writeStream',
          streamId: 88,
          hash: 'hash',
          buffer: new Uint8Array(batch).buffer,
          captureStack: true,
        }),
      );
    }

    const failure = responses[10];
    if (!failure || failure.ok) throw new Error('Expected the tenth batch to fail');
    expect(failure).toMatchObject({
      site: 'stream-write',
      opfsRestore: {
        message: 'tenth streaming batch failed',
        write: {
          offset: 45,
          requestedBytes: 10,
          writeNumber: 10,
          recentWrites: [
            { attemptedBytes: 3, returnedBytes: 3 },
            { attemptedBytes: 4, returnedBytes: 4 },
            { attemptedBytes: 5, returnedBytes: 5 },
            { attemptedBytes: 6, returnedBytes: 6 },
            { attemptedBytes: 7, returnedBytes: 7 },
            { attemptedBytes: 8, returnedBytes: 8 },
            { attemptedBytes: 9, returnedBytes: 9 },
            { attemptedBytes: 10 },
          ],
          sizeProbe: { error: 'separate streaming probe failure' },
        },
      },
    });
    expect(failure.opfsRestore?.write?.recentWrites).toHaveLength(
      OPFS_DIAGNOSTIC_LIMITS.recentWrites,
    );
    expect(responses.slice(0, 10).every((response) => response.ok)).toBe(true);
  });

  it('preserves a no-progress failure when probe and cleanup close also fail', async () => {
    const getSize = vi.fn(() => {
      throw new Error('probe must not replace no-progress');
    });
    const close = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw new Error('cleanup close must not replace no-progress');
      });
    installWorkerHandle({
      truncate: vi.fn(),
      write: vi.fn(() => 0),
      getSize,
      flush: vi.fn(),
      close,
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({ id: 1, op: 'openStream', streamId: 89, hash: 'hash', captureStack: true }),
    );
    // Initialization closes successfully; the failed data batch then also
    // exercises cleanup-close error precedence.
    await handler(
      workerMessage({
        id: 2,
        op: 'writeStream',
        streamId: 89,
        hash: 'hash',
        buffer: new Uint8Array(4).buffer,
        captureStack: true,
      }),
    );

    const failure = responses[1];
    if (!failure || failure.ok) throw new Error('Expected a no-progress failure');
    expect(failure).toMatchObject({
      site: 'stream-write',
      opfsRestore: {
        message: 'OPFS write made no progress',
        write: {
          offset: 0,
          requestedBytes: 4,
          writeNumber: 1,
          recentWrites: [{ attemptedBytes: 4, returnedBytes: 0 }],
          sizeProbe: { error: 'probe must not replace no-progress' },
        },
      },
    });
  });

  it('uses fresh bounded handles across messages and preserves bytes through short writes', async () => {
    interface HandleState {
      closed: boolean;
      invalidated: boolean;
      bytes: number;
    }
    const states: HandleState[] = [];
    const writeOffsets: number[] = [];
    let truncateCalls = 0;
    let flushCalls = 0;
    let closeCalls = 0;
    let shortWrites = 0;
    const { files } = installMutableWorkerFs(new Map(), {
      onHandle: (_name, node) => {
        const state: HandleState = { closed: false, invalidated: false, bytes: 0 };
        states.push(state);
        const assertUsable = () => {
          if (state.closed || state.invalidated) {
            throw new DOMException('AccessHandle is closed', 'InvalidStateError');
          }
        };
        return {
          truncate(newSize) {
            assertUsable();
            truncateCalls++;
            node.bytes = new Uint8Array(newSize);
            state.bytes = newSize;
          },
          write(view, options) {
            assertUsable();
            const at = options?.at ?? 0;
            const written = shortWrites < 3 ? Math.min(view.byteLength, 1024) : view.byteLength;
            shortWrites++;
            const next = new Uint8Array(Math.max(node.bytes.byteLength, at + written));
            next.set(node.bytes);
            next.set(view.subarray(0, written), at);
            node.bytes = next;
            state.bytes += written;
            writeOffsets.push(at);
            return written;
          },
          getSize() {
            assertUsable();
            return node.bytes.byteLength;
          },
          flush() {
            assertUsable();
            flushCalls++;
          },
          close() {
            assertUsable();
            state.closed = true;
            closeCalls++;
            expect(state.bytes).toBeLessThanOrEqual(OPFS_STREAM_BATCH_CAP_BYTES);
          },
        };
      },
    });
    const { handler, responses } = await loadWorkerHandler();
    const payload = new Uint8Array(OPFS_STREAM_BATCH_CAP_BYTES + 257);
    for (let index = 0; index < payload.byteLength; index++) {
      payload[index] = (index * 31 + 7) & 0xff;
    }
    const invalidateDispatchedHandles = () => {
      // Model WebKit invalidating a handle after the dispatch returns. A new
      // request must never attempt to reuse any of these objects.
      for (const state of states) {
        expect(state.closed).toBe(true);
        state.invalidated = true;
      }
    };

    await handler(workerMessage({ id: 1, op: 'openStream', streamId: 77, hash: 'hash' }));
    invalidateDispatchedHandles();
    const firstLength = OPFS_STREAM_BATCH_CAP_BYTES + 100;
    await handler(
      workerMessage({
        id: 2,
        op: 'writeStream',
        streamId: 77,
        hash: 'hash',
        buffer: payload.slice(0, firstLength).buffer,
      }),
    );
    invalidateDispatchedHandles();
    await handler(
      workerMessage({
        id: 3,
        op: 'writeStream',
        streamId: 77,
        hash: 'hash',
        buffer: payload.slice(firstLength).buffer,
      }),
    );
    invalidateDispatchedHandles();
    await handler(workerMessage({ id: 4, op: 'closeStream', streamId: 77, hash: 'hash' }));
    invalidateDispatchedHandles();

    expect(responses).toEqual([
      { id: 1, ok: true },
      { id: 2, ok: true },
      { id: 3, ok: true },
      { id: 4, ok: true },
    ]);
    expect(files.get('hash')).toEqual(payload);
    expect(truncateCalls).toBe(1);
    expect(writeOffsets[0]).toBe(0);
    expect(writeOffsets).toContain(OPFS_STREAM_BATCH_CAP_BYTES);
    expect(flushCalls).toBe(5); // open + three data batches + final close
    expect(closeCalls).toBe(5);
    expect(states).toHaveLength(5);
  });

  it('queues legacy write dispatches that arrive before openStream registration', async () => {
    const { files } = installMutableWorkerFs(new Map());
    const { handler, responses } = await loadWorkerHandler();
    await Promise.all([
      handler(workerMessage({ id: 1, op: 'openStream', streamId: 41, hash: 'hash' })),
      handler(
        workerMessage({
          id: 2,
          op: 'writeStream',
          streamId: 41,
          buffer: new Uint8Array([4, 5, 6]).buffer,
        }),
      ),
      handler(workerMessage({ id: 3, op: 'closeStream', streamId: 41 })),
    ]);

    expect(responses).toEqual([
      { id: 1, ok: true },
      { id: 2, ok: true },
      { id: 3, ok: true },
    ]);
    expect(Array.from(files.get('hash') ?? [])).toEqual([4, 5, 6]);
  });

  it('keeps concurrent hashes and stale stream cleanup isolated by ownership', async () => {
    const { files } = installMutableWorkerFs(new Map());
    const { handler, responses } = await loadWorkerHandler();
    await Promise.all([
      handler(workerMessage({ id: 1, op: 'openStream', streamId: 1, hash: 'a' })),
      handler(workerMessage({ id: 2, op: 'openStream', streamId: 2, hash: 'b' })),
    ]);
    await Promise.all([
      handler(
        workerMessage({
          id: 3,
          op: 'writeStream',
          streamId: 1,
          hash: 'a',
          buffer: new Uint8Array([1]).buffer,
        }),
      ),
      handler(
        workerMessage({
          id: 4,
          op: 'writeStream',
          streamId: 2,
          hash: 'b',
          buffer: new Uint8Array([2]).buffer,
        }),
      ),
    ]);

    // Close and reopen A in the same per-hash dispatch queue.
    await Promise.all([
      handler(workerMessage({ id: 5, op: 'closeStream', streamId: 1, hash: 'a' })),
      handler(workerMessage({ id: 6, op: 'openStream', streamId: 3, hash: 'a' })),
    ]);
    await Promise.all([
      handler(
        workerMessage({
          id: 7,
          op: 'writeStream',
          streamId: 3,
          hash: 'a',
          buffer: new Uint8Array([3]).buffer,
        }),
      ),
      // The old generation must not delete the newly reopened A file.
      handler(workerMessage({ id: 8, op: 'abortStream', streamId: 1, hash: 'a' })),
    ]);
    await handler(workerMessage({ id: 9, op: 'abortStream', streamId: 2, hash: 'a' }));
    await handler(
      workerMessage({
        id: 10,
        op: 'writeStream',
        streamId: 2,
        hash: 'b',
        buffer: new Uint8Array([4]).buffer,
      }),
    );
    await Promise.all([
      handler(workerMessage({ id: 11, op: 'closeStream', streamId: 3, hash: 'a' })),
      handler(workerMessage({ id: 12, op: 'closeStream', streamId: 2, hash: 'b' })),
    ]);

    expect(responses.find((response) => response.id === 9)).toMatchObject({
      ok: false,
      site: 'abort',
      errorKind: 'missing-stream',
    });
    for (const response of responses.filter((response) => response.id !== 9)) {
      expect(response).toMatchObject({ ok: true });
    }
    expect(Array.from(files.get('a') ?? [])).toEqual([3]);
    expect(Array.from(files.get('b') ?? [])).toEqual([2, 4]);
  });

  it('serializes cross-worker stream, one-shot, and late-abort lifetimes with origin locks', async () => {
    const { files } = installMutableWorkerFs(new Map([['hash', new Uint8Array([9])]]));
    const workers = await loadWorkerHandlerPair();

    await workers.first(workerMessage({ id: 1, op: 'openStream', streamId: 41, hash: 'hash' }));
    await workers.first(
      workerMessage({
        id: 2,
        op: 'writeStream',
        streamId: 41,
        hash: 'hash',
        buffer: new Uint8Array([1, 2]).buffer,
      }),
    );

    // The second worker's one-shot truncate/write must wait for the first
    // worker's stream lock, not merely its own worker-local hash queue.
    const oneShot = workers.second(
      workerMessage({
        id: 3,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array([7, 8]).buffer,
      }),
    );
    await settlePromises();
    expect(Array.from(files.get('hash') ?? [])).toEqual([1, 2]);
    expect(workers.responses.some((response) => response.id === 3)).toBe(false);

    await workers.first(workerMessage({ id: 4, op: 'closeStream', streamId: 41, hash: 'hash' }));
    await oneShot;
    expect(Array.from(files.get('hash') ?? [])).toEqual([7, 8]);

    // A late abort from the retired first generation cannot remove the blob
    // completed by the second worker.
    await workers.first(workerMessage({ id: 5, op: 'abortStream', streamId: 41, hash: 'hash' }));
    expect(Array.from(files.get('hash') ?? [])).toEqual([7, 8]);
  });

  it('coordinates main-thread delete with an open worker stream', async () => {
    const { files } = installMutableWorkerFs(new Map([['hash', new Uint8Array([9])]]));
    const workers = await loadWorkerHandlerPair();
    await workers.first(workerMessage({ id: 1, op: 'openStream', streamId: 51, hash: 'hash' }));
    const store = new OpfsBlobStore();
    const deleting = store.delete('hash');
    await settlePromises();
    expect(files.has('hash')).toBe(true);
    await workers.first(workerMessage({ id: 2, op: 'closeStream', streamId: 51, hash: 'hash' }));
    await deleting;
    expect(files.has('hash')).toBe(false);
  });

  it('fails closed without Web Locks and does not truncate an existing blob', async () => {
    Reflect.deleteProperty(navigator, 'locks');
    const { files } = installMutableWorkerFs(new Map([['hash', new Uint8Array([4, 5])]]));
    const { handler, responses } = await loadWorkerHandler();
    await handler(workerMessage({ id: 1, op: 'openStream', streamId: 1, hash: 'hash' }));
    await handler(
      workerMessage({ id: 2, op: 'write', hash: 'hash', buffer: new Uint8Array([8]).buffer }),
    );
    expect(responses).toHaveLength(2);
    expect(responses.every((response) => !response.ok)).toBe(true);
    expect(Array.from(files.get('hash') ?? [])).toEqual([4, 5]);
  });

  it('splits an oversize main-thread write into cap-sized worker requests', async () => {
    const store = new OpfsBlobStore();
    const opening = store.openWriteStream('hash');
    const { worker, request: openRequest } = await waitForRequest();
    worker.respond({ id: openRequest.id, ok: true });
    const writer = await opening;
    const payload = new Uint8Array(OPFS_STREAM_BATCH_CAP_BYTES + 17);
    const writing = writer.write(payload);
    await vi.waitFor(() => expect(worker.requests).toHaveLength(2));
    const first = worker.requests[1];
    if (first?.op !== 'writeStream') throw new Error('Expected first writeStream');
    expect(first.buffer.byteLength).toBe(OPFS_STREAM_BATCH_CAP_BYTES);
    expect(first.hash).toBe('hash');
    worker.respond({ id: first.id, ok: true });
    await vi.waitFor(() => expect(worker.requests).toHaveLength(3));
    const second = worker.requests[2];
    if (second?.op !== 'writeStream') throw new Error('Expected second writeStream');
    expect(second.buffer.byteLength).toBe(17);
    worker.respond({ id: second.id, ok: true });
    await writing;

    const closing = writer.close();
    await vi.waitFor(() => expect(worker.requests).toHaveLength(4));
    const close = worker.requests[3];
    if (close?.op !== 'closeStream') throw new Error('Expected closeStream');
    expect(close.hash).toBe('hash');
    worker.respond({ id: close.id, ok: true });
    await closing;
  });

  it('sends a single one-shot write worker request for a buffered small PDF', async () => {
    const store = new OpfsBlobStore();
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const write = store.put('small-pdf-hash', bytes);
    const { worker, request } = await waitForRequest();
    expect(worker.requests).toHaveLength(1);
    expect(request).toMatchObject({
      op: 'write',
      hash: 'small-pdf-hash',
    });
    if (!('buffer' in request)) throw new Error('Expected a one-shot write buffer');
    expect(Array.from(new Uint8Array(request.buffer))).toEqual([1, 2, 3, 4, 5]);
    worker.respond({ id: request.id, ok: true });
    await write;
    expect(worker.requests).toHaveLength(1);
  });

  it('does not race the worker with a second main-thread one-shot cleanup', async () => {
    const { blobsDir } = installOpfsWithoutWritable();
    const store = new OpfsBlobStore();
    const operation = store.put('hash', new Uint8Array([1, 2, 3]));
    const { worker, request } = await waitForRequest();

    worker.respond({ id: request.id, ok: false, site: 'write', errorKind: 'unknown' });
    await rejectionOf(operation);

    expect(blobsDir.removeEntry).not.toHaveBeenCalled();
  });

  it('isolates a getSize probe error from the original single-shot write failure', async () => {
    const original = new DOMException('original native message', 'QuotaExceededError');
    installWorkerHandle({
      truncate: vi.fn(),
      write: vi.fn(() => {
        throw original;
      }),
      getSize: vi.fn(() => {
        throw new Error('separate probe message');
      }),
      flush: vi.fn(),
      close: vi.fn(),
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({
        id: 9,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array(12).buffer,
        captureStack: true,
      }),
    );

    const failure = responses[0];
    if (!failure || failure.ok) throw new Error('Expected a worker write failure');
    expect(failure.errorKind).toBe('unknown');
    expect(failure.opfsRestore).toMatchObject({
      message: 'original native message',
      correlation: { requestId: 9 },
      write: {
        offset: 0,
        requestedBytes: 12,
        writeNumber: 1,
        recentWrites: [{ attemptedBytes: 12 }],
        sizeProbe: { error: 'separate probe message' },
      },
    });
  });

  it('completes a one-shot write across short writes before flushing and closing', async () => {
    const writes: Array<{ at?: number; bytes: number[] }> = [];
    const flush = vi.fn();
    const close = vi.fn();
    installWorkerHandle({
      truncate: vi.fn(),
      write: vi.fn((view: Uint8Array, options?: { at?: number }) => {
        writes.push({ at: options?.at, bytes: Array.from(view) });
        // Return short writes until all bytes are delivered.
        return Math.min(view.byteLength, 4);
      }),
      flush,
      close,
    });
    const { handler, responses } = await loadWorkerHandler();
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await handler(
      workerMessage({
        id: 4,
        op: 'write',
        hash: 'hash',
        buffer: payload.buffer,
        captureStack: true,
      }),
    );

    expect(writes.map((entry) => entry.at)).toEqual([0, 4, 8]);
    expect(writes.map((entry) => entry.bytes)).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [5, 6, 7, 8, 9, 10],
      [9, 10],
    ]);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(responses).toEqual([{ id: 4, ok: true }]);
  });

  it('records the offset and write number when a one-shot short write later fails', async () => {
    const original = new Error('second write failed');
    let attempt = 0;
    const write = vi.fn((view: Uint8Array, _options?: { at?: number }): number => {
      attempt += 1;
      if (attempt === 2) throw original;
      return Math.min(4, view.byteLength);
    });
    installWorkerHandle({
      truncate: vi.fn(),
      write,
      getSize: vi.fn(() => 4),
      flush: vi.fn(),
      close: vi.fn(),
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({
        id: 5,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array(10).buffer,
        captureStack: true,
      }),
    );

    expect(write.mock.calls.map((call) => call[1]?.at)).toEqual([0, 4]);
    const failure = responses[0];
    if (!failure || failure.ok) throw new Error('Expected a worker write failure');
    expect(failure).toMatchObject({
      id: 5,
      site: 'write',
      errorKind: 'unknown',
      opfsRestore: {
        message: 'second write failed',
        correlation: { requestId: 5 },
        write: {
          offset: 4,
          requestedBytes: 6,
          writeNumber: 2,
          recentWrites: [{ attemptedBytes: 10, returnedBytes: 4 }, { attemptedBytes: 6 }],
          sizeProbe: { size: 4 },
        },
      },
    });
  });

  it('bounds one-shot recent writes to eight entries with the failing write last', async () => {
    const original = new Error('tenth write failed');
    let attempt = 0;
    const write = vi.fn((_view: Uint8Array, _options?: { at?: number }): number => {
      attempt += 1;
      if (attempt === 10) throw original;
      return 1;
    });
    installWorkerHandle({
      truncate: vi.fn(),
      write,
      getSize: vi.fn(() => 9),
      flush: vi.fn(),
      close: vi.fn(),
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({
        id: 6,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array(12).buffer,
        captureStack: true,
      }),
    );

    expect(write).toHaveBeenCalledTimes(10);
    const failure = responses[0];
    if (!failure || failure.ok) throw new Error('Expected a worker write failure');
    expect(failure.opfsRestore).toMatchObject({
      message: 'tenth write failed',
      correlation: { requestId: 6 },
      write: {
        offset: 9,
        requestedBytes: 3,
        writeNumber: 10,
        recentWrites: [
          { attemptedBytes: 10, returnedBytes: 1 },
          { attemptedBytes: 9, returnedBytes: 1 },
          { attemptedBytes: 8, returnedBytes: 1 },
          { attemptedBytes: 7, returnedBytes: 1 },
          { attemptedBytes: 6, returnedBytes: 1 },
          { attemptedBytes: 5, returnedBytes: 1 },
          { attemptedBytes: 4, returnedBytes: 1 },
          { attemptedBytes: 3 },
        ],
      },
    });
    expect(failure.opfsRestore?.write?.recentWrites).toHaveLength(
      OPFS_DIAGNOSTIC_LIMITS.recentWrites,
    );
  });

  it('attempts one-shot cleanup when close throws and preserves the original failure', async () => {
    const original = new Error('original write failure');
    const closeError = new Error('close exploded');
    const close = vi.fn(() => {
      throw closeError;
    });
    const { files, removedEntries } = installMutableWorkerFs(new Map(), {
      onHandle: (name) =>
        name === 'hash'
          ? {
              write: () => {
                throw original;
              },
              close,
            }
          : undefined,
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({
        id: 7,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array(8).buffer,
        captureStack: true,
      }),
    );

    expect(close).toHaveBeenCalledTimes(1);
    expect(removedEntries).toEqual(['hash']);
    expect(files.size).toBe(0);
    const failure = responses[0];
    if (!failure || failure.ok) throw new Error('Expected a worker write failure');
    expect(failure).toMatchObject({
      site: 'write',
      opfsRestore: {
        message: 'original write failure',
        write: { offset: 0, requestedBytes: 8, writeNumber: 1 },
      },
    });
  });

  it('attempts one-shot removal when the primary close itself fails', async () => {
    const closeError = new Error('primary close failed');
    const { files, removedEntries } = installMutableWorkerFs(new Map(), {
      onHandle: (name) =>
        name === 'hash'
          ? {
              close() {
                throw closeError;
              },
            }
          : undefined,
    });
    const { handler, responses } = await loadWorkerHandler();

    await handler(
      workerMessage({
        id: 70,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array([1, 2, 3]).buffer,
        captureStack: true,
      }),
    );

    expect(removedEntries).toEqual(['hash']);
    expect(files.size).toBe(0);
    expect(responses[0]).toMatchObject({
      id: 70,
      ok: false,
      site: 'close',
      opfsRestore: { message: 'primary close failed' },
    });
  });

  it('leaves no marker and permits a clean one-shot retry after partial write/close/removal failure', async () => {
    const original = new Error('second write failed');
    const closeError = new Error('close exploded');
    let failing = true;
    let attempts = 0;
    const { files } = installMutableWorkerFs(new Map(), {
      removeError: (name) => (failing && name === 'hash' ? new Error('remove denied') : null),
      onHandle: (name, node) =>
        name === 'hash'
          ? {
              write(view, _options) {
                if (failing) {
                  attempts += 1;
                  if (attempts === 1) {
                    node.bytes = view.slice(0, 2);
                    return 2;
                  }
                  throw original;
                }
                node.bytes = view.slice();
                return view.byteLength;
              },
              close() {
                if (failing) throw closeError;
              },
            }
          : undefined,
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({
        id: 8,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array([1, 2, 3, 4, 5]).buffer,
        captureStack: true,
      }),
    );

    const failure = responses[0];
    if (!failure || failure.ok) throw new Error('Expected a worker write failure');
    expect(failure.opfsRestore).toMatchObject({
      message: 'second write failed',
      write: { offset: 2, requestedBytes: 3, writeNumber: 2 },
    });
    expect(files.has('hash')).toBe(true);
    expect(Array.from(files.keys())).toEqual(['hash']);

    failing = false;
    await handler(
      workerMessage({
        id: 9,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array([1, 2, 3, 4, 5]).buffer,
      }),
    );
    expect(responses[1]).toEqual({ id: 9, ok: true });
    expect(Array.from(files.keys())).toEqual(['hash']);
    expect(Array.from(files.get('hash') ?? [])).toEqual([1, 2, 3, 4, 5]);

    // A new store sees the same durable bytes after the retry, with no sidecar.
    const store = new OpfsBlobStore();
    expect(await store.listHashes()).toEqual(['hash']);
    expect(await store.has('hash')).toBe(true);
    expect(Array.from((await store.get('hash')) ?? [])).toEqual([1, 2, 3, 4, 5]);
  });

  it('hash-rejects a partial leftover and rewrites through the same warmed worker on retry', async () => {
    const now = Date.now();
    const pdfBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const pdfHash = await sha256Hex(pdfBytes);
    const manifest = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      includesPdfBlobs: true,
      books: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'warmed-worker-retry.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: pdfBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: now,
        },
      ],
    };
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${pdfHash}.bin`]: pdfBytes,
    });
    const original = new Error('second write failed');
    let failing = true;
    let attempts = 0;
    const { files } = installMutableWorkerFs(new Map(), {
      removeError: (name) => (failing && name === pdfHash ? new Error('remove denied') : null),
      onHandle: (name, node) =>
        name === pdfHash
          ? {
              write(view, _options) {
                if (failing) {
                  attempts += 1;
                  if (attempts === 1) {
                    node.bytes = view.slice(0, 2);
                    return 2;
                  }
                  throw original;
                }
                node.bytes = view.slice();
                return view.byteLength;
              },
              close() {
                if (failing) throw new Error('close exploded');
              },
            }
          : undefined,
    });
    const { handler, responses } = await loadWorkerHandler();
    const workerSelf = globalThis.self;
    // Construct the main-thread worker with window globals, then install the
    // worker scope only while its handler is dispatching a reply.
    vi.unstubAllGlobals();
    const mainSelf = globalThis.self;
    let responseIndex = 0;
    class LoopbackWorker {
      onmessage: ((event: MessageEvent<OpfsWorkerResponse>) => void) | null = null;
      onerror: (() => void) | null = null;
      onmessageerror: (() => void) | null = null;

      postMessage(request: OpfsWorkerRequest): void {
        vi.stubGlobal('self', workerSelf);
        void handler(workerMessage(request)).then(() => {
          const response = responses[responseIndex++];
          vi.stubGlobal('self', mainSelf);
          if (response) {
            queueMicrotask(() => {
              this.onmessage?.({ data: response } as MessageEvent<OpfsWorkerResponse>);
            });
          }
        });
      }

      terminate(): void {}
    }
    vi.stubGlobal('Worker', LoopbackWorker);
    const store = new OpfsBlobStore();
    const targetDb = createDb(`test-warmed-worker-retry-${crypto.randomUUID()}`);
    await targetDb.open();
    try {
      await expect(importBundle(zip, { db: targetDb, blobStore: store })).rejects.toThrow(
        'OPFS worker operation failed',
      );
      expect(Array.from(files.get(pdfHash) ?? [])).toEqual([1, 2]);
      expect(Array.from(files.keys())).toEqual([pdfHash]);

      failing = false;
      const result = await importBundle(zip, { db: targetDb, blobStore: store });

      expect(responses).toHaveLength(2);
      expect(responses[0]).toMatchObject({ ok: false, site: 'write' });
      expect(responses[1]).toEqual({ id: 2, ok: true });
      expect(files.get(pdfHash)).toEqual(pdfBytes);
      expect(Array.from(files.keys())).toEqual([pdfHash]);
      expect(result.importedBlobs).toBe(1);
      expect(result.skippedBlobs).toBe(0);
      expect(result.writtenPdfCount).toBe(1);
      expect(result.skippedPdfCount).toBe(0);
      expect(result.missingPdfCount).toBe(0);
    } finally {
      await targetDb.delete();
    }
  });

  it('aborts a ZIP source failure and retries on the same live OPFS worker', async () => {
    const pdfBytes = new Uint8Array(SMALL_PDF_BUFFER_CAP_BYTES + 4096);
    let randomState = 0x12345678;
    for (let index = 0; index < pdfBytes.byteLength; index++) {
      randomState ^= randomState << 13;
      randomState ^= randomState >>> 17;
      randomState ^= randomState << 5;
      pdfBytes[index] = randomState & 0xff;
    }
    const pdfHash = await sha256Hex(pdfBytes);
    const now = Date.now();
    const manifest = {
      schemaVersion: 1,
      exportedAt: now,
      scope: 'full',
      includesPdfBlobs: true,
      books: [],
      songs: [],
      charts: [],
      projects: [],
      setlists: [],
      audioTracks: [],
      annotations: [],
      pdfFiles: [
        {
          id: pdfHash,
          filename: 'source-retry.pdf',
          aliases: [],
          pageCount: 1,
          byteSize: pdfBytes.byteLength,
          kind: 'standalone',
          writtenFor: 'C',
          pageAnchors: [],
          projectIds: [],
          createdAt: now,
        },
      ],
    };
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify(manifest)),
      [`blobs/${pdfHash}.bin`]: pdfBytes,
    });
    const { files } = installMutableWorkerFs(new Map());
    const { handler, responses } = await loadWorkerHandler();
    const workerSelf = globalThis.self;
    vi.unstubAllGlobals();
    const mainSelf = globalThis.self;
    let responseIndex = 0;
    let workerInstances = 0;
    class LoopbackWorker {
      onmessage: ((event: MessageEvent<OpfsWorkerResponse>) => void) | null = null;
      onerror: (() => void) | null = null;
      onmessageerror: (() => void) | null = null;

      constructor() {
        workerInstances++;
      }

      postMessage(request: OpfsWorkerRequest): void {
        vi.stubGlobal('self', workerSelf);
        void handler(workerMessage(request)).then(() => {
          const response = responses[responseIndex++];
          vi.stubGlobal('self', mainSelf);
          if (response) {
            queueMicrotask(() => {
              this.onmessage?.({ data: response } as MessageEvent<OpfsWorkerResponse>);
            });
          }
        });
      }

      terminate(): void {}
    }
    vi.stubGlobal('Worker', LoopbackWorker);
    const store = new OpfsBlobStore();
    const targetDb = createDb(`test-source-worker-retry-${crypto.randomUUID()}`);
    await targetDb.open();
    const sourceError = new Error('original ZIP source read failure');
    try {
      const source = new Blob([zip as BlobPart]);
      Object.defineProperty(source, 'stream', {
        configurable: true,
        value: () => {
          let sent = false;
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(zip.slice(0, 64 * 1024));
              } else {
                controller.error(sourceError);
              }
            },
          });
        },
      });
      await expect(importBundle(source, { db: targetDb, blobStore: store })).rejects.toBe(
        sourceError,
      );
      const result = await importBundle(zip, { db: targetDb, blobStore: store });
      expect(result.importedBlobs).toBe(1);
      expect(result.missingPdfCount).toBe(0);
      expect(files.get(pdfHash)).toEqual(pdfBytes);
      expect(workerInstances).toBe(1);
    } finally {
      await targetDb.delete();
    }
  });

  it('does not read an exception message or probe getSize while capture is off', async () => {
    const readMessage = vi.fn(() => 'SECRET_DISABLED_NATIVE_MESSAGE');
    const original = new Error('placeholder');
    Object.defineProperty(original, 'message', { get: readMessage });
    const getSize = vi.fn(() => 10);
    installWorkerHandle({
      truncate: vi.fn(),
      write: vi.fn(() => {
        throw original;
      }),
      getSize,
      flush: vi.fn(),
      close: vi.fn(),
    });
    const { handler, responses } = await loadWorkerHandler();
    await handler(
      workerMessage({
        id: 2,
        op: 'write',
        hash: 'hash',
        buffer: new Uint8Array(1).buffer,
      }),
    );

    expect(readMessage).not.toHaveBeenCalled();
    expect(getSize).not.toHaveBeenCalled();
    expect(responses[0]).toMatchObject({ id: 2, ok: false, site: 'write' });
    expect(responses[0]).not.toHaveProperty('opfsRestore');
    expect(responses[0]).not.toHaveProperty('stackFrames');
  });

  it.each(['stream-write', 'get-file'] as const)(
    'propagates valid %s fields but not worker-supplied import context',
    async (site) => {
      const store = new OpfsBlobStore();
      let observed: OpfsFailureDetails | undefined;
      const opening = store.openWriteStream('hash', {
        captureStack: true,
        onOpfsFailure: (failure) => {
          observed = failure;
        },
      });
      const { worker, request: openRequest } = await waitForRequest();
      if (openRequest.op !== 'openStream') throw new Error('Expected openStream');
      worker.respond({ id: openRequest.id, ok: true });
      const writer = await opening;
      const operation = writer.write(new Uint8Array([1]));
      await vi.waitFor(() => expect(worker.requests).toHaveLength(2));
      const request = worker.requests[1];
      if (request?.op !== 'writeStream') throw new Error('Expected writeStream');
      const rejection = rejectionOf(operation);
      const details = {
        correlation: { requestId: request.id, streamId: request.streamId },
        ...(site === 'get-file'
          ? {
              message: 'Connection is lost',
              connectionProbe: { stage: 'root', outcome: 'failed', cleanup: 'removed' },
            }
          : {
              message: 'valid native detail',
              write: {
                offset: 8,
                requestedBytes: 4,
                writeNumber: 2,
                handleAgeMs: 20,
                recentWrites: [{ attemptedBytes: 8, returnedBytes: 8 }, { attemptedBytes: 4 }],
              },
            }),
      };
      worker.respond({
        id: request.id,
        ok: false,
        site,
        errorKind: site === 'get-file' ? 'unknown' : 'operation-error',
        opfsRestore: { ...details, importContext: { pdfFilename: 'untrusted-worker-name.pdf' } },
      });
      await rejection;

      expect(observed?.opfsRestore).toEqual(details);
    },
  );

  it('drops worker correlation that does not match the pending request', async () => {
    const store = new OpfsBlobStore();
    let observed: OpfsFailureDetails | undefined;
    const operation = store.put('hash', new Uint8Array([1]), {
      captureStack: true,
      onOpfsFailure: (failure) => {
        observed = failure;
      },
    });
    const { worker, request } = await waitForRequest();
    const rejection = rejectionOf(operation);
    worker.respond({
      id: request.id,
      ok: false,
      site: 'write',
      errorKind: 'unknown',
      opfsRestore: {
        message: 'message retained with invalid correlation removed',
        correlation: { requestId: request.id + 1, streamId: 99 },
      },
    });
    await rejection;

    expect(observed?.opfsRestore?.message).toBe(
      'message retained with invalid correlation removed',
    );
    expect(observed?.opfsRestore?.correlation).toBeUndefined();
  });

  it('purges already tagged sensitive details if the generation is revoked before delivery', async () => {
    const store = new OpfsBlobStore();
    let generationActive = true;
    let observed: OpfsFailureDetails | undefined;
    const operation = store.put('hash', new Uint8Array([1]), {
      shouldCaptureStack: () => generationActive,
      onOpfsFailure: (failure) => {
        observed = failure;
      },
    });
    const { worker, request } = await waitForRequest();
    const rejection = rejectionOf(operation);
    worker.respond({
      id: request.id,
      ok: false,
      site: 'write',
      errorKind: 'unknown',
      stackFrames: [VALID_FRAME],
      opfsRestore: { message: 'SECRET_REVOKED_BEFORE_DELIVERY' },
    });
    generationActive = false;
    const error = await rejection;

    expect(observed?.stackFrames).toBeUndefined();
    expect(observed?.opfsRestore).toBeUndefined();
    expect(peekOpfsFailure(error)?.stackFrames).toBeUndefined();
    expect(peekOpfsFailure(error)?.opfsRestore).toBeUndefined();
  });

  it('bounds malformed worker details without replacing the storage error', async () => {
    const store = new OpfsBlobStore();
    let observed: OpfsFailureDetails | undefined;
    const operation = store.put('hash', new Uint8Array([1]), {
      captureStack: true,
      onOpfsFailure: (failure) => {
        observed = failure;
      },
    });
    const { worker, request } = await waitForRequest();
    const rejection = rejectionOf(operation);
    const longMessage = 'x'.repeat(OPFS_DIAGNOSTIC_LIMITS.messageBytes + 100);
    worker.respond({
      id: request.id,
      ok: false,
      site: 'write',
      errorKind: 'unknown',
      opfsRestore: {
        message: longMessage,
        correlation: { requestId: request.id },
        write: {
          offset: 0,
          requestedBytes: 20,
          writeNumber: 1,
          handleAgeMs: 0,
          recentWrites: Array.from({ length: 20 }, (_, index) => ({
            attemptedBytes: index + 1,
            returnedBytes: 0,
          })),
        },
        importContext: { backupFilename: 'untrusted-backup.gigbundle' },
        hash: 'SECRET_WORKER_HASH',
      },
    });
    const error = await rejection;

    expect((error as Error).message).toBe('OPFS worker operation failed');
    const details = observed?.opfsRestore;
    expect(details?.message).toHaveLength(OPFS_DIAGNOSTIC_LIMITS.messageBytes);
    expect(diagnosticStringByteLength(details?.message ?? '')).toBeLessThanOrEqual(
      OPFS_DIAGNOSTIC_LIMITS.messageBytes,
    );
    expect(details?.truncated).toContain('message');
    expect(details?.write?.recentWrites).toHaveLength(OPFS_DIAGNOSTIC_LIMITS.recentWrites);
    expect(details?.write?.recentWrites[0]?.attemptedBytes).toBe(13);
    expect(details?.importContext).toBeUndefined();
    expect(details).not.toHaveProperty('hash');
  });
});
