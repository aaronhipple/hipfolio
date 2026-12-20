import { isOpfsConnectionLost } from './opfsFailure';
import {
  PRIVATE_OPFS_DIRECTORY,
  type PrivateOpfsAck,
  type PrivateOpfsCommand,
  type PrivateOpfsFailureReason,
  RESTORE_OBJECT_CHUNK_BYTES,
} from './restoreObjectSyncProtocol';

function unsupported(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotSupportedError';
}

/** Map native failures to a fixed enum; raw messages/errors never cross the worker boundary. */
function failureReason(error: unknown): PrivateOpfsFailureReason {
  if (isOpfsConnectionLost(error)) return 'connection-lost';
  if (!(error instanceof DOMException)) return 'unknown';
  if (error.name === 'InvalidStateError') {
    const message = error.message;
    if (message === 'AccessHandle is closed.' || message === 'AccessHandle is closed') {
      return 'access-handle-closed';
    }
    return 'invalid-state';
  }
  switch (error.name) {
    case 'QuotaExceededError':
      return 'quota-exceeded';
    case 'SecurityError':
      return 'security-error';
    case 'NotFoundError':
      return 'not-found';
    case 'TypeMismatchError':
      return 'type-mismatch';
    case 'NotAllowedError':
      return 'not-allowed';
    case 'NoModificationAllowedError':
      return 'no-modification-allowed';
    case 'AbortError':
      return 'abort';
    case 'DataCloneError':
      return 'data-clone';
    case 'DataError':
      return 'data-error';
    case 'SyntaxError':
      return 'syntax-error';
    case 'NetworkError':
      return 'network-error';
    case 'EncodingError':
      return 'encoding-error';
    case 'OperationError':
      return 'operation-error';
    case 'TimeoutError':
      return 'timeout';
    case 'NotSupportedError':
      return 'not-supported';
    default:
      return 'unknown';
  }
}

/** One worker per object. Native handles never survive an acknowledged command. */
export function createPrivateOpfsHandler(
  storage: Pick<StorageManager, 'getDirectory'> | undefined,
) {
  let busy = false;
  let seq = 0;
  let objectId: string | undefined;
  let offset = 0;
  let writable = false;

  return async (command: PrivateOpfsCommand): Promise<PrivateOpfsAck> => {
    const { id, seq: requestSeq, op } = command;
    const reply = { id, seq: requestSeq };
    if (busy) return { ...reply, result: 'unsettled' };
    if (
      requestSeq !== seq + 1 ||
      typeof id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      (op === 'open' ? seq !== 0 : !writable || id !== objectId)
    ) {
      return { ...reply, result: 'failed', reason: 'invalid-state' };
    }
    seq = requestSeq;
    writable = false;
    busy = true;
    try {
      if (op === 'write') {
        if (
          command.offset !== offset ||
          !(command.buffer instanceof ArrayBuffer) ||
          command.buffer.byteLength < 1 ||
          command.buffer.byteLength > RESTORE_OBJECT_CHUNK_BYTES ||
          !Number.isSafeInteger(offset + command.buffer.byteLength)
        ) {
          throw new Error('Invalid private OPFS write');
        }
      } else if (op === 'seal') {
        if (command.size !== offset || offset === 0) throw new Error('Incomplete private object');
      } else if (op !== 'open') {
        throw new Error('Invalid private OPFS command');
      }

      // The main thread already allocated the object in the private namespace.
      // This worker cannot create a file, choose a path, or access canonical bytes.
      let handle: FileSystemSyncAccessHandle;
      try {
        if (typeof storage?.getDirectory !== 'function')
          throw new DOMException('', 'NotSupportedError');
        const root = await storage.getDirectory();
        const dir = await root.getDirectoryHandle(PRIVATE_OPFS_DIRECTORY);
        const file = await dir.getFileHandle(id);
        if (typeof file.createSyncAccessHandle !== 'function') {
          throw new DOMException('', 'NotSupportedError');
        }
        handle = await file.createSyncAccessHandle();
      } catch (error) {
        if (op === 'open' && unsupported(error)) return { ...reply, result: 'unsupported' };
        throw error;
      }

      let closed = false;
      try {
        try {
          if (handle.getSize() !== offset) throw new Error('Unexpected private OPFS file size');
          if (op === 'write') {
            const bytes = new Uint8Array(command.buffer);
            for (let written = 0; written < bytes.byteLength; ) {
              const remaining = bytes.subarray(written);
              const count = handle.write(remaining, { at: offset + written });
              if (!Number.isSafeInteger(count) || count < 1 || count > remaining.byteLength) {
                throw new Error('Invalid private OPFS byte count');
              }
              written += count;
            }
            offset += bytes.byteLength;
          }
          handle.flush();
          if (handle.getSize() !== offset) throw new Error('Inexact private OPFS file size');
        } finally {
          handle.close();
          closed = true;
        }
      } catch (error) {
        if (!closed) return { ...reply, result: 'unsettled' };
        throw error;
      }
      objectId = id;
      writable = op !== 'seal';
      return { ...reply, result: 'ok' };
    } catch (error) {
      return {
        ...reply,
        result: 'failed',
        reason: failureReason(error),
      };
    } finally {
      busy = false;
    }
  };
}

// Also importable from node tests to exercise the actual command handler.
if (typeof self !== 'undefined') {
  const handle = createPrivateOpfsHandler(self.navigator.storage);
  self.onmessage = ({ data }: MessageEvent<PrivateOpfsCommand>) => {
    void handle(data).then(
      (ack) => self.postMessage(ack),
      () => self.postMessage(null), // Malformed transport cannot certify settlement.
    );
  };
  self.onmessageerror = () => self.postMessage(null);
}
