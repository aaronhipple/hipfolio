import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransferFields, TransferTrace } from '../diagnostics/transferTrace';
import { transferErrorCode } from '../diagnostics/transferTrace';
import { type BlobStoreOperationOptions, OpfsBlobStore } from './blobStore';
import {
  classifyOpfsErrorKind,
  createOpfsStructuredError,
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

function framedFailure(id: number, readFrames: () => string[]): Record<string, unknown> {
  const response: Record<string, unknown> = {
    id,
    ok: false,
    site: 'write',
    errorKind: 'unknown',
  };
  Object.defineProperty(response, 'stackFrames', { get: readFrames });
  return response;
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

    const rejection = rejectionOf(operation);
    worker.respond(framedFailure(request.id, readFrames));
    await rejection;

    expect(readFrames).not.toHaveBeenCalled();
    expect(observed?.stackFrames).toBeUndefined();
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

    const rejection = rejectionOf(operation);
    worker.respond(framedFailure(request.id, readFrames));
    await rejection;

    expect(readFrames).not.toHaveBeenCalled();
    expect(observed?.stackFrames).toBeUndefined();
    expect(events.find((event) => event.outcome === 'error')?.fields?.stackFrames).toBeUndefined();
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
