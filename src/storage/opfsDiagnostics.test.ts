import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransferFields, TransferTrace } from '../diagnostics/transferTrace';
import { transferErrorCode } from '../diagnostics/transferTrace';
import { type BlobStoreOperationOptions, OpfsBlobStore } from './blobStore';
import {
  classifyOpfsErrorKind,
  createOpfsStructuredError,
  diagnosticStringByteLength,
  OPFS_DIAGNOSTIC_LIMITS,
  type OpfsFailureDetails,
  peekOpfsFailure,
} from './opfsFailure';
import type { OpfsWorkerRequest, OpfsWorkerResponse } from './opfsWorker';
import { traceRestoreBlobs } from './restoreBlobTrace';

const VALID_FRAME = 'at write (https://example.test/worker.js:1:2)';
const originalStorageDescriptor = Object.getOwnPropertyDescriptor(navigator, 'storage');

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

  postMessage(request: OpfsWorkerRequest): void {
    this.requests.push(request);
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

function installOpfsWithoutWritable(): void {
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

function workerMessage(data: OpfsWorkerRequest): MessageEvent<OpfsWorkerRequest> {
  return { data } as MessageEvent<OpfsWorkerRequest>;
}

beforeEach(() => {
  FakeWorker.instances.length = 0;
  vi.stubGlobal('Worker', FakeWorker);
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

describe('OPFS restore failure details', () => {
  it('captures the original message and exact stream write state without retrying short writes', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const original = new DOMException(
      'synthetic native write detail /private/backup.pdf',
      'NoModificationAllowedError',
    );
    let attempt = 0;
    const write = vi.fn((view: Uint8Array, _options?: { at?: number }): number => {
      attempt += 1;
      if (attempt === 3) throw original;
      return attempt === 1 ? 2 : view.byteLength;
    });
    const getSize = vi.fn(() => 5);
    installWorkerHandle({
      truncate: vi.fn(),
      write,
      getSize,
      flush: vi.fn(),
      close: vi.fn(),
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
        buffer: new Uint8Array(3).buffer,
        captureStack: true,
      }),
    );
    now = 1_500;
    await handler(
      workerMessage({
        id: 4,
        op: 'writeStream',
        streamId: 42,
        buffer: new Uint8Array(5).buffer,
        captureStack: true,
      }),
    );

    expect(write.mock.calls.map((call) => call[1]?.at)).toEqual([0, 2, 5]);
    expect(write).toHaveBeenCalledTimes(3);
    expect(getSize).toHaveBeenCalledTimes(1);
    const failure = responses[3];
    if (!failure || failure.ok) throw new Error('Expected a worker write failure');
    expect(failure).toMatchObject({
      site: 'stream-write',
      // happy-dom does not expose the native DOMException brand getter.
      errorKind: 'unknown',
      opfsRestore: {
        message: 'synthetic native write detail /private/backup.pdf',
        correlation: { requestId: 4, streamId: 42 },
        write: {
          offset: 5,
          requestedBytes: 5,
          writeNumber: 3,
          handleAgeMs: 500,
          recentWrites: [
            { attemptedBytes: 4, returnedBytes: 2 },
            { attemptedBytes: 3, returnedBytes: 3 },
            { attemptedBytes: 5 },
          ],
          sizeProbe: { size: 5 },
        },
      },
    });
    expect(responses.slice(0, 3).every((response) => response.ok)).toBe(true);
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

  it('propagates valid stream fields but not worker-supplied import context', async () => {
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
    worker.respond({
      id: request.id,
      ok: false,
      site: 'stream-write',
      errorKind: 'operation-error',
      opfsRestore: {
        message: 'valid native detail',
        correlation: { requestId: request.id, streamId: request.streamId },
        write: {
          offset: 8,
          requestedBytes: 4,
          writeNumber: 2,
          handleAgeMs: 20,
          recentWrites: [{ attemptedBytes: 8, returnedBytes: 8 }, { attemptedBytes: 4 }],
        },
        importContext: { pdfFilename: 'untrusted-worker-name.pdf' },
      },
    });
    await rejection;

    expect(observed?.opfsRestore).toMatchObject({
      message: 'valid native detail',
      correlation: { requestId: request.id, streamId: request.streamId },
      write: { offset: 8, requestedBytes: 4, writeNumber: 2, handleAgeMs: 20 },
    });
    expect(observed?.opfsRestore?.importContext).toBeUndefined();
  });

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
