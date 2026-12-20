import {
  type PrivateOpfsAck,
  type PrivateOpfsCommand,
  type PrivateOpfsOperation,
  RESTORE_OBJECT_CHUNK_BYTES,
} from './restoreObjectSyncProtocol';

export type PrivateOpfsWorkerPort = Pick<
  Worker,
  'onmessage' | 'onerror' | 'onmessageerror' | 'postMessage' | 'terminate'
>;

export interface PrivateOpfsWriter {
  writeAt(offset: number, bytes: Uint8Array): Promise<void>;
  seal(size: number): Promise<void>;
  abort(): Promise<void>;
}

function isAck(value: unknown, seq: number, id: string): value is PrivateOpfsAck {
  if (!value || typeof value !== 'object') return false;
  const ack = value as Partial<PrivateOpfsAck>;
  return (
    ack.seq === seq &&
    ack.id === id &&
    (ack.result === 'ok' ||
      ack.result === 'unsupported' ||
      ack.result === 'unsettled' ||
      (ack.result === 'failed' &&
        typeof ack.name === 'string' &&
        /^[A-Za-z]{1,40}$/.test(ack.name)))
  );
}

/** Null denotes explicit lack of support, not a failed or unacknowledged write. */
export async function openPrivateOpfsSyncWriter(
  id: string,
  markUnsettled: () => void,
  createWorker?: () => PrivateOpfsWorkerPort | null,
): Promise<PrivateOpfsWriter | null> {
  const port = createWorker
    ? createWorker()
    : typeof Worker === 'function'
      ? new Worker(new URL('./restoreObjectSync.worker.ts', import.meta.url), { type: 'module' })
      : null;
  if (!port) return null;
  const worker: PrivateOpfsWorkerPort = port;

  let seq = 0;
  let stopped = false;
  let pending:
    | {
        op: PrivateOpfsOperation['op'];
        resolve: (result: boolean) => void;
        reject: (error: Error) => void;
      }
    | undefined;

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (pending) {
      // Termination is not an acknowledgement that an in-flight native operation
      // or its close settled. The enclosing scope must keep the origin lock.
      markUnsettled();
      pending.reject(new Error('Private OPFS worker command outcome is unknown'));
      pending = undefined;
    }
    worker.terminate();
  }

  worker.onerror = stop;
  worker.onmessageerror = stop;
  worker.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (
      !pending ||
      !isAck(data, seq, id) ||
      data.result === 'unsettled' ||
      (data.result === 'unsupported' && pending.op !== 'open')
    ) {
      stop();
      return;
    }
    const replyTo = pending;
    pending = undefined;
    if (data.result === 'failed') {
      stop();
      replyTo.reject(new DOMException(`Private OPFS sync ${replyTo.op} failed`, data.name));
    } else {
      replyTo.resolve(data.result === 'ok');
    }
  };

  function command(operation: PrivateOpfsOperation): Promise<boolean> {
    return new Promise((resolve, reject) => {
      if (stopped || pending) throw new Error('Private OPFS worker is unavailable or busy');
      const message: PrivateOpfsCommand = { id, seq: ++seq, ...operation };
      pending = { op: operation.op, resolve, reject };
      try {
        worker.postMessage(message, message.op === 'write' ? [message.buffer] : []);
      } catch (error) {
        // Synchronous serialization/enqueue failure did not send a command.
        pending = undefined;
        stop();
        throw error;
      }
    });
  }

  if (!(await command({ op: 'open' }))) {
    stop();
    return null;
  }
  return {
    async writeAt(offset, bytes) {
      if (bytes.byteLength < 1 || bytes.byteLength > RESTORE_OBJECT_CHUNK_BYTES) {
        throw new Error('Invalid private OPFS write size');
      }
      // Never transfer a view into the restore runner's reusable buffer, or copy
      // unrelated bytes from its backing allocation.
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await command({ op: 'write', offset, buffer: copy.buffer });
    },
    async seal(size) {
      await command({ op: 'seal', size });
      stop();
    },
    async abort() {
      // Between acknowledged commands the worker owns no native handle.
      stop();
    },
  };
}
