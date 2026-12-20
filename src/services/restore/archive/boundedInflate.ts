import zlibInflate from 'pako/lib/zlib/inflate.js';
import ZStream from 'pako/lib/zlib/zstream.js';

const INPUT_CHUNK_BYTES = 64 * 1024;
const OUTPUT_CHUNK_BYTES = 64 * 1024;

const Z_NO_FLUSH = 0;
const Z_OK = 0;
const Z_STREAM_END = 1;
const Z_NEED_DICT = 2;
const Z_DATA_ERROR = -3;
const Z_BUF_ERROR = -5;

/** Decoder-specific failure while reading, bounding or validating a DEFLATE entry. */
export class RestoreDecodeError extends Error {
  constructor(
    message: string,
    readonly reason: 'decode' | 'length' = 'decode',
  ) {
    super(message);
    this.name = 'RestoreDecodeError';
  }
}

function assertSize(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RestoreDecodeError(`Invalid restore DEFLATE ${label} size: ${value}`);
  }
}

function malformed(message: string | undefined): RestoreDecodeError {
  return new RestoreDecodeError(`Malformed DEFLATE stream${message ? `: ${message}` : ''}`);
}

/**
 * Decodes one raw DEFLATE (RFC 1951) entry with fixed 64 KiB input and output buffers.
 *
 * - `read(offset, length)` is called serially with `length <= 64 KiB`. It may return a
 *   shorter non-empty `Uint8Array`, but must not return an empty or oversized view.
 *   Errors thrown by `read` propagate unchanged.
 * - `consume(chunk)` is awaited before any further decode, read or output callback. `chunk`
 *   is a borrowed view into the reusable 64 KiB output buffer and is only valid until the
 *   returned promise settles. Copy it synchronously if it must be retained; do not mutate
 *   it or keep it after `consume` resolves. Errors thrown by `consume` propagate unchanged.
 * - `observe(outputBytes, allocatedOutputBytes, retainedInputBytes)` reports cumulative
 *   emitted output, the fixed output allocation bound (64 KiB), and bytes retained in
 *   the current input view. It is called once before decoding and after each
 *   decoder pass.
 *
 * The stream must end exactly at `compressedSize` with no unread or trailing input, and
 * must produce exactly `uncompressedSize` bytes. Output overruns are rejected without
 * extending the output allocation. Decoder cleanup (`inflateEnd`) always runs in `finally`.
 */
export async function inflateRestoreEntry(
  compressedSize: number,
  uncompressedSize: number,
  read: (offset: number, length: number) => Promise<Uint8Array>,
  consume: (chunk: Uint8Array) => Promise<void>,
  observe?: (outputBytes: number, allocatedOutputBytes: number, retainedInputBytes: number) => void,
): Promise<void> {
  assertSize(compressedSize, 'compressed');
  assertSize(uncompressedSize, 'uncompressed');

  const output = new Uint8Array(OUTPUT_CHUNK_BYTES);
  const strm = new ZStream();
  const initStatus = zlibInflate.inflateInit2(strm, -15);
  if (initStatus !== Z_OK) {
    zlibInflate.inflateEnd(strm);
    throw new RestoreDecodeError(`Unable to initialize DEFLATE decoder (${initStatus})`);
  }

  try {
    observe?.(0, output.byteLength, 0);
    let sourceOffset = 0;
    let totalOutput = 0;

    for (;;) {
      if (strm.avail_in === 0 && sourceOffset < compressedSize) {
        const requestLength = Math.min(INPUT_CHUNK_BYTES, compressedSize - sourceOffset);
        strm.input = null;
        const chunk = await read(sourceOffset, requestLength);
        if (!(chunk instanceof Uint8Array)) {
          throw new RestoreDecodeError('Restore DEFLATE read did not return a Uint8Array');
        }
        if (chunk.byteLength === 0) {
          throw new RestoreDecodeError('Restore DEFLATE source read made no progress');
        }
        if (chunk.byteLength > requestLength) {
          throw new RestoreDecodeError('Restore DEFLATE source read exceeded the requested range');
        }
        sourceOffset += chunk.byteLength;
        strm.input = chunk;
        strm.next_in = 0;
        strm.avail_in = chunk.byteLength;
      }

      const remainingOutput = uncompressedSize - totalOutput;
      const outputLimit =
        remainingOutput >= OUTPUT_CHUNK_BYTES ? OUTPUT_CHUNK_BYTES : remainingOutput + 1;
      strm.output = output;
      strm.next_out = 0;
      strm.avail_out = outputLimit;

      const availableInput = strm.avail_in;
      const status = zlibInflate.inflate(strm, Z_NO_FLUSH);
      const produced = strm.next_out;
      const consumedInput = availableInput - strm.avail_in;

      if (status !== Z_OK && status !== Z_STREAM_END && status !== Z_BUF_ERROR) {
        if (status === Z_DATA_ERROR || status === Z_NEED_DICT) {
          throw malformed(strm.msg);
        }
        throw new RestoreDecodeError(
          `DEFLATE decoder failed (${status}${strm.msg ? `: ${strm.msg}` : ''})`,
        );
      }

      if (produced > remainingOutput) {
        throw new RestoreDecodeError(
          `DEFLATE output exceeds declared uncompressed size (${uncompressedSize})`,
          'length',
        );
      }

      if (produced > 0) {
        totalOutput += produced;
      }

      if (status === Z_STREAM_END) {
        if (
          strm.avail_in !== 0 ||
          sourceOffset !== compressedSize ||
          strm.total_in !== compressedSize
        ) {
          throw new RestoreDecodeError('Trailing DEFLATE input after end of stream');
        }
        if (totalOutput !== uncompressedSize) {
          throw new RestoreDecodeError(
            `DEFLATE output size mismatch: expected ${uncompressedSize}, got ${totalOutput}`,
            'length',
          );
        }
      }

      observe?.(totalOutput, output.byteLength, strm.input?.byteLength ?? 0);
      if (produced > 0) await consume(output.subarray(0, produced));

      if (status === Z_STREAM_END) {
        return;
      }

      if (produced === 0 && consumedInput === 0) {
        if (strm.avail_in === 0 && sourceOffset >= compressedSize) {
          throw new RestoreDecodeError('Truncated DEFLATE stream');
        }
        throw new RestoreDecodeError('DEFLATE decoder made no progress');
      }
    }
  } finally {
    zlibInflate.inflateEnd(strm);
    strm.input = null;
    strm.output = null;
    strm.avail_in = 0;
    strm.avail_out = 0;
    strm.next_in = 0;
    strm.next_out = 0;
  }
}
