export const RESTORE_CHUNK_BYTES = 512 * 1024;

export interface RestoreRangeSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface RestoreZipEntry {
  readonly name: string;
  readonly flags: number;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly dataOffset: number;
  readonly localHeaderOffset: number;
}

function invalidRange(message: string): Error {
  return new Error(`Invalid restore range: ${message}`);
}

/** Reads an exact, bounded range from a restore source. */
export async function readRestoreRange(
  source: RestoreRangeSource,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) {
    throw invalidRange('offset and length must be non-negative safe integers');
  }
  if (!Number.isSafeInteger(source.size) || source.size < 0) {
    throw invalidRange('source size must be a non-negative safe integer');
  }
  if (length > RESTORE_CHUNK_BYTES) {
    throw invalidRange(`length ${length} exceeds the ${RESTORE_CHUNK_BYTES} byte cap`);
  }
  if (offset > source.size || length > source.size - offset) {
    throw invalidRange('out-of-bounds or truncated read');
  }
  const bytes = await source.read(offset, length);
  if (!(bytes instanceof Uint8Array)) {
    throw invalidRange('source read did not return a Uint8Array');
  }
  if (bytes.byteLength !== length) {
    throw invalidRange(
      `short read or inexact length (expected ${length}, received ${bytes.byteLength})`,
    );
  }
  return bytes;
}

export function restoreRangeSource(input: Blob | Uint8Array): RestoreRangeSource {
  if (input instanceof Blob) {
    return {
      size: input.size,
      read: async (offset, length) =>
        new Uint8Array(await input.slice(offset, offset + length).arrayBuffer()),
    };
  }
  return {
    size: input.byteLength,
    read: async (offset, length) => input.subarray(offset, offset + length),
  };
}
