import { deflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { inflateRestoreEntry, RestoreDecodeError } from './boundedInflate';

const CHUNK_BYTES = 64 * 1024;

function pattern(size: number, seed = 0x12345678): Uint8Array {
  const bytes = new Uint8Array(size);
  let state = seed >>> 0;
  for (let index = 0; index < size; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[index] = state >>> 24;
  }
  return bytes;
}

interface Observed {
  outputBytes: number;
  allocatedOutputBytes: number;
  retainedInputBytes: number;
}

interface RunResult {
  output: Uint8Array;
  reads: Array<{ offset: number; length: number; returned: number }>;
  consumes: number[];
  observed: Observed[];
  maxPendingConsumes: number;
}

async function run(
  compressed: Uint8Array,
  uncompressedSize: number,
  options: { compressedSize?: number } = {},
): Promise<RunResult> {
  const reads: RunResult['reads'] = [];
  const consumes: number[] = [];
  const observed: Observed[] = [];
  const output = new Uint8Array(uncompressedSize);
  let outputOffset = 0;
  let pendingConsumes = 0;
  let maxPendingConsumes = 0;

  await inflateRestoreEntry(
    options.compressedSize ?? compressed.byteLength,
    uncompressedSize,
    async (offset, length) => {
      const returned = compressed.subarray(offset, offset + length);
      reads.push({ offset, length, returned: returned.byteLength });
      return returned;
    },
    async (chunk) => {
      pendingConsumes++;
      maxPendingConsumes = Math.max(maxPendingConsumes, pendingConsumes);
      output.set(chunk, outputOffset);
      outputOffset += chunk.byteLength;
      consumes.push(chunk.byteLength);
      await Promise.resolve();
      pendingConsumes--;
    },
    (outputBytes, allocatedOutputBytes, retainedInputBytes) => {
      observed.push({ outputBytes, allocatedOutputBytes, retainedInputBytes });
    },
  );

  return { output, reads, consumes, observed, maxPendingConsumes };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

describe('inflateRestoreEntry', () => {
  it('decodes an exact multi-input stream across multiple output chunks', async () => {
    const data = pattern(200 * 1024 + 37);
    const compressed = deflateSync(data);
    expect(compressed.byteLength).toBeGreaterThan(CHUNK_BYTES);

    const result = await run(compressed, data.byteLength);

    expect(result.output).toEqual(data);
    expect(result.reads.length).toBeGreaterThan(1);
    let expectedOffset = 0;
    for (const read of result.reads) {
      expect(read.length).toBeLessThanOrEqual(CHUNK_BYTES);
      expect(read.offset).toBe(expectedOffset);
      expect(read.returned).toBe(read.length);
      expectedOffset += read.returned;
    }
    expect(expectedOffset).toBe(compressed.byteLength);
    expect(result.consumes.length).toBeGreaterThan(1);
    expect(result.consumes.every((size) => size > 0 && size <= CHUNK_BYTES)).toBe(true);
    expect(result.consumes.reduce((total, size) => total + size, 0)).toBe(data.byteLength);
    expect(result.maxPendingConsumes).toBe(1);
    expect(result.observed[0]).toEqual({
      outputBytes: 0,
      allocatedOutputBytes: CHUNK_BYTES,
      retainedInputBytes: 0,
    });
    expect(result.observed.at(-1)?.outputBytes).toBe(data.byteLength);
  });

  it('decodes exact uncompressed size boundaries', async () => {
    for (const size of [0, 1, 63, 64, CHUNK_BYTES - 1, CHUNK_BYTES, CHUNK_BYTES + 1, 200_003]) {
      const data = pattern(size, size + 17);
      const compressed = deflateSync(data);
      const result = await run(compressed, size);
      expect(result.output).toEqual(data);
      expect(result.consumes.reduce((total, chunk) => total + chunk, 0)).toBe(size);
    }
  });

  it('bounds high-expansion output with a reusable 64 KiB allocation', async () => {
    const size = 16 * 1024 * 1024;
    const data = new Uint8Array(size);
    const compressed = deflateSync(data);

    const result = await run(compressed, size);

    // Avoid the test framework's deep comparison of 16 million individual bytes.
    expect(result.output.byteLength).toBe(size);
    expect(result.output.every((byte) => byte === 0)).toBe(true);
    expect(result.reads).toHaveLength(1);
    expect(result.consumes).toHaveLength(size / CHUNK_BYTES);
    expect(result.consumes.every((chunk) => chunk <= CHUNK_BYTES)).toBe(true);
    expect(result.observed.length).toBeGreaterThan(1);
    let previousOutput = 0;
    for (const observation of result.observed) {
      expect(observation.outputBytes).toBeGreaterThanOrEqual(previousOutput);
      expect(observation.outputBytes).toBeLessThanOrEqual(size);
      expect(observation.allocatedOutputBytes).toBe(CHUNK_BYTES);
      expect(observation.retainedInputBytes).toBeGreaterThanOrEqual(0);
      expect(observation.retainedInputBytes).toBeLessThanOrEqual(CHUNK_BYTES);
      previousOutput = observation.outputBytes;
    }
    expect(result.observed.at(-1)?.outputBytes).toBe(size);
  });

  it('rejects output overruns without allocating beyond the declared size', async () => {
    const data = new Uint8Array(200 * 1024);
    const compressed = deflateSync(data);
    const declaredSize = 100 * 1024;
    const consumed: number[] = [];
    const observed: Observed[] = [];

    await expect(
      inflateRestoreEntry(
        compressed.byteLength,
        declaredSize,
        async (offset, length) => compressed.subarray(offset, offset + length),
        async (chunk) => {
          consumed.push(chunk.byteLength);
        },
        (outputBytes, allocatedOutputBytes, retainedInputBytes) => {
          observed.push({ outputBytes, allocatedOutputBytes, retainedInputBytes });
        },
      ),
    ).rejects.toBeInstanceOf(RestoreDecodeError);

    expect(consumed.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(declaredSize);
    expect(observed.every((item) => item.outputBytes <= declaredSize)).toBe(true);
    expect(observed.every((item) => item.allocatedOutputBytes <= CHUNK_BYTES)).toBe(true);

    const oneByteOver = deflateSync(new Uint8Array(CHUNK_BYTES + 1));
    await expect(
      inflateRestoreEntry(
        oneByteOver.byteLength,
        CHUNK_BYTES,
        async (offset, length) => oneByteOver.subarray(offset, offset + length),
        async () => {},
      ),
    ).rejects.toBeInstanceOf(RestoreDecodeError);

    const nonEmptyStream = deflateSync(new Uint8Array([1]));
    await expect(
      inflateRestoreEntry(
        nonEmptyStream.byteLength,
        0,
        async (offset, length) => nonEmptyStream.subarray(offset, offset + length),
        async () => {},
      ),
    ).rejects.toBeInstanceOf(RestoreDecodeError);
  });

  it('rejects malformed streams', async () => {
    const malformed = new Uint8Array([0x07]);
    let consumed = 0;
    await expect(
      inflateRestoreEntry(
        malformed.byteLength,
        16,
        async (offset, length) => malformed.subarray(offset, offset + length),
        async (chunk) => {
          consumed += chunk.byteLength;
        },
      ),
    ).rejects.toThrow(RestoreDecodeError);
    expect(consumed).toBe(0);
  });

  it('rejects trailing input after exact stream end', async () => {
    const data = pattern(4096);
    const compressed = deflateSync(data);
    const trailing = new Uint8Array(compressed.byteLength + 3);
    trailing.set(compressed);
    trailing.set([1, 2, 3], compressed.byteLength);

    await expect(run(trailing, data.byteLength)).rejects.toThrow(/trailing/i);

    let reads = 0;
    await expect(
      inflateRestoreEntry(
        compressed.byteLength + 128 * 1024,
        data.byteLength,
        async (offset, length) => {
          reads++;
          if (offset >= compressed.byteLength) return new Uint8Array(length);
          return compressed.subarray(offset, Math.min(offset + length, compressed.byteLength));
        },
        async () => {},
      ),
    ).rejects.toBeInstanceOf(RestoreDecodeError);
    expect(reads).toBe(1);
  });

  it('rejects truncated streams and no-progress reads', async () => {
    const data = pattern(20_000);
    const compressed = deflateSync(data);

    await expect(
      run(compressed.subarray(0, compressed.byteLength - 1), data.byteLength),
    ).rejects.toThrow(/truncated|no progress/i);

    await expect(run(new Uint8Array(0), 0)).rejects.toThrow(RestoreDecodeError);

    await expect(
      inflateRestoreEntry(
        10,
        10,
        async () => new Uint8Array(0),
        async () => {},
      ),
    ).rejects.toThrow(/no progress/i);

    await expect(
      inflateRestoreEntry(
        10,
        10,
        async () => new Uint8Array(11),
        async () => {},
      ),
    ).rejects.toBeInstanceOf(RestoreDecodeError);
  });

  it('propagates read and consume errors unchanged', async () => {
    const readError = new Error('source read failed');
    await expect(
      inflateRestoreEntry(
        32,
        32,
        async () => {
          throw readError;
        },
        async () => {},
      ),
    ).rejects.toBe(readError);

    const data = pattern(4096);
    const compressed = deflateSync(data);
    const consumeError = new Error('sink write failed');
    await expect(
      inflateRestoreEntry(
        compressed.byteLength,
        data.byteLength,
        async (offset, length) => compressed.subarray(offset, offset + length),
        async () => {
          throw consumeError;
        },
      ),
    ).rejects.toBe(consumeError);
  });

  it('waits for consume acknowledgement before reading or consuming more', async () => {
    const data = pattern(200 * 1024, 0xabcdef01);
    const compressed = deflateSync(data);
    expect(compressed.byteLength).toBeGreaterThan(CHUNK_BYTES);

    let readCount = 0;
    let consumeCount = 0;
    let pendingConsumes = 0;
    let maxPendingConsumes = 0;
    const firstGate = deferred();
    const firstStarted = deferred();
    const secondStarted = deferred();
    const chunks: Uint8Array[] = [];

    const promise = inflateRestoreEntry(
      compressed.byteLength,
      data.byteLength,
      async (offset, length) => {
        readCount++;
        return compressed.subarray(offset, offset + length);
      },
      async (chunk) => {
        pendingConsumes++;
        maxPendingConsumes = Math.max(maxPendingConsumes, pendingConsumes);
        const copy = chunk.slice();
        consumeCount++;
        if (consumeCount === 1) firstStarted.resolve();
        if (consumeCount === 2) secondStarted.resolve();
        if (consumeCount === 1) {
          await firstGate.promise;
        }
        chunks.push(copy);
        pendingConsumes--;
      },
    );

    await firstStarted.promise;
    expect(consumeCount).toBe(1);
    expect(readCount).toBe(1);
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(readCount).toBe(1);
    expect(consumeCount).toBe(1);
    expect(maxPendingConsumes).toBe(1);

    firstGate.resolve();

    await secondStarted.promise;
    await promise;

    expect(readCount).toBeGreaterThan(1);
    expect(consumeCount).toBeGreaterThan(1);
    expect(maxPendingConsumes).toBe(1);
    const combined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(combined).toEqual(data);
  });

  it('supports short non-empty source reads', async () => {
    const data = pattern(10_000);
    const compressed = deflateSync(data);
    let nextOffset = 0;
    let reads = 0;
    const chunks: Uint8Array[] = [];

    await inflateRestoreEntry(
      compressed.byteLength,
      data.byteLength,
      async (offset, length) => {
        expect(offset).toBe(nextOffset);
        expect(length).toBeLessThanOrEqual(CHUNK_BYTES);
        reads++;
        const returned = compressed.subarray(offset, Math.min(offset + 13, offset + length));
        nextOffset += returned.byteLength;
        return returned;
      },
      async (chunk) => {
        chunks.push(chunk.slice());
      },
    );

    expect(reads).toBeGreaterThan(1);
    expect(nextOffset).toBe(compressed.byteLength);
    const output = new Uint8Array(data.byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(output).toEqual(data);
  });

  it('rejects invalid size arguments before reading', async () => {
    const invalid = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    for (const value of invalid) {
      let reads = 0;
      await expect(
        inflateRestoreEntry(
          value,
          0,
          async () => {
            reads++;
            return new Uint8Array(0);
          },
          async () => {},
        ),
      ).rejects.toBeInstanceOf(RestoreDecodeError);
      await expect(
        inflateRestoreEntry(
          0,
          value,
          async () => {
            reads++;
            return new Uint8Array(0);
          },
          async () => {},
        ),
      ).rejects.toBeInstanceOf(RestoreDecodeError);
      expect(reads).toBe(0);
    }
  });
});
