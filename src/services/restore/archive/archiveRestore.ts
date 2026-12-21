import {
  createRestoreArchiveTrace,
  type RestoreArchiveFailure,
  type RestoreArchiveTrace,
  startTransferTrace,
  type TransferTrace,
} from '../../../diagnostics/transferTrace';
import type { PortableBundleV1 } from '../../../model/types';
import type { RestoreBackupIdentity } from '../../../storage/db';
import { StreamingSha256 } from '../../../storage/hash';
import { readRestoreZipIndex } from '../../bundleZipPreview';
import { inflateRestoreEntry, RestoreDecodeError } from './boundedInflate';
import {
  RESTORE_CHUNK_BYTES,
  type RestoreRangeSource,
  type RestoreZipEntry,
  readRestoreRange,
  restoreRangeSource,
} from './ranges';

const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});

export type RestoreArchiveInput = Blob | RestoreRangeSource;

export interface RestoreArchivePreview {
  readonly scope: PortableBundleV1['scope'];
  readonly embeddedBlobCount: number;
  readonly embeddedBlobBytes: number;
}

export interface RestoreArchiveTraceOptions {
  /** Correlates preview/extraction with the caller's transfer operation when supplied. */
  trace?: TransferTrace;
  /**
   * Wraps the accepted source for one operation's reads. The accepted archive
   * keeps the original source; a replacement source is never accepted.
   */
  wrapSource?: (source: RestoreRangeSource) => RestoreRangeSource;
}

interface AcceptedArchive {
  source: RestoreRangeSource;
  manifestBytes: Uint8Array;
  entries: readonly RestoreZipEntry[];
  manifest: PortableBundleV1;
  blobs: ReadonlyMap<string, readonly RestoreZipEntry[]>;
  preview: RestoreArchivePreview;
}

// Confirmation is a capability tied to the exact source and index accepted at preview.
// Neither a replacement source nor caller-edited offsets can be supplied with it.
const acceptedPreviews = new WeakMap<RestoreArchivePreview, AcceptedArchive>();

export interface UnpublishedRestoreTarget {
  /** Borrowed bytes: do not mutate or retain after acknowledgement. */
  writeAt(offset: number, bytes: Uint8Array): Promise<void>;
  /** Called only after source length, CRC and SHA-256 pass. Must not publish. */
  seal(): Promise<void>;
  /** Discard this target only. Must not affect another object or canonical storage. */
  discard(): Promise<void>;
}

export interface RestoreArchiveDependencies {
  /** Read-only candidate lookup. The runner proves the actual bytes, not metadata or size. */
  resolveLocal(hash: string): Promise<RestoreRangeSource | null>;
  /** Must create a private, unpublished target; there is intentionally no publish API. */
  openTarget(hash: string, size: number): Promise<UnpublishedRestoreTarget>;
  /**
   * Optional SHA proof hook returning the proven byte size, or null when no
   * local candidate is SHA-proven. Supplying it bypasses resolveLocal proof.
   */
  proveLocal?(hash: string): Promise<number | null>;
  /** Optional metadata-only presence check that never reads payload bytes. */
  hasLocal?(hash: string): Promise<boolean>;
}

export interface RestoreArchiveResult {
  readonly verifiedArchiveBlobCount: number;
  readonly reusedLocalBlobCount: number;
  readonly missingReferencedPdfCount: number;
  readonly presentUnverifiedPdfCount: number;
}

export class RestoreArchiveValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreArchiveValidationError';
  }
}

function fail(
  trace: RestoreArchiveTrace | undefined,
  operation: RestoreArchiveFailure,
  message: string,
): never {
  trace?.fail(operation);
  throw new RestoreArchiveValidationError(message);
}

async function step<T>(
  trace: RestoreArchiveTrace | undefined,
  operation: RestoreArchiveFailure,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    trace?.fail(operation);
    throw error;
  }
}

function traceSource(source: RestoreRangeSource, trace?: RestoreArchiveTrace): RestoreRangeSource {
  if (!trace) return source;
  return {
    size: source.size,
    async read(offset, length) {
      trace.range(length);
      return step(trace, 'source-read', async () => {
        const bytes = await source.read(offset, length);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
          throw new Error('Invalid restore source: inexact range read');
        }
        return bytes;
      });
    },
  };
}

async function consumeEntry(
  source: RestoreRangeSource,
  entry: RestoreZipEntry,
  consume: (offset: number, bytes: Uint8Array) => Promise<void>,
  trace?: RestoreArchiveTrace,
  hash?: string,
): Promise<void> {
  const sha = hash === undefined ? undefined : new StreamingSha256();
  let crc = 0xffffffff;
  let decoded = 0;
  const accept = async (bytes: Uint8Array) => {
    if (bytes.byteLength > entry.uncompressedSize - decoded) {
      fail(trace, 'length', 'Restore output exceeds declared size');
    }
    for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    sha?.update(bytes);
    const offset = decoded;
    decoded += bytes.byteLength;
    await consume(offset, bytes);
  };
  if (entry.method === 8) {
    let observed = 0;
    try {
      await inflateRestoreEntry(
        entry.compressedSize,
        entry.uncompressedSize,
        (offset, length) => readRestoreRange(source, entry.dataOffset + offset, length),
        accept,
        trace &&
          ((total, allocation, retainedInput) => {
            trace.decoder(total - observed, allocation, retainedInput);
            observed = total;
          }),
      );
    } catch (error) {
      if (error instanceof RestoreDecodeError) trace?.fail(error.reason);
      throw error;
    }
  } else {
    while (decoded < entry.compressedSize) {
      const bytes = await readRestoreRange(
        source,
        entry.dataOffset + decoded,
        Math.min(RESTORE_CHUNK_BYTES, entry.compressedSize - decoded),
      );
      await accept(bytes);
    }
  }
  if (decoded !== entry.uncompressedSize) fail(trace, 'length', 'Restore output length mismatch');
  if ((crc ^ 0xffffffff) >>> 0 !== entry.crc32) fail(trace, 'crc', 'Restore payload CRC mismatch');
  if (sha && sha.digestHex() !== hash) fail(trace, 'sha256', 'Restore payload SHA-256 mismatch');
}

async function validateArchive(
  input: RestoreArchiveInput,
  parseManifest: (text: string) => PortableBundleV1,
  trace?: RestoreArchiveTrace,
  wrapSource?: RestoreArchiveTraceOptions['wrapSource'],
): Promise<AcceptedArchive> {
  const source = input instanceof Blob ? restoreRangeSource(input) : input;
  const readSource = wrapSource ? wrapSource(source) : source;
  if (readSource.size !== source.size) {
    fail(trace, 'index', 'Restore source size changed');
  }
  const observed = traceSource(readSource, trace);
  const entries = await step(trace, 'index', () => readRestoreZipIndex(observed));
  const manifests: RestoreZipEntry[] = [];
  const blobs = new Map<string, RestoreZipEntry[]>();
  let embeddedBlobBytes = 0;
  for (const entry of entries) {
    if (entry.name === 'manifest.json') {
      manifests.push(entry);
      continue;
    }
    if (/(?:^|[/\\])manifest\.json$/i.test(entry.name)) {
      fail(trace, 'manifest', 'Competing or non-root manifest.json');
    }
    // Retain the nested and extensionless legacy blob paths, with one normalized ID.
    const hash = /(?:^|\/)blobs\/([a-f0-9]{64})(?:\.bin)?$/i.exec(entry.name)?.[1].toLowerCase();
    if (!hash) continue;
    const previous = blobs.get(hash);
    if (previous) {
      if (
        previous[0].crc32 !== entry.crc32 ||
        previous[0].uncompressedSize !== entry.uncompressedSize
      ) {
        fail(trace, 'index', 'Conflicting entries for the same restore blob');
      }
      previous.push(entry);
      continue;
    }
    blobs.set(hash, [entry]);
    embeddedBlobBytes += entry.uncompressedSize;
    if (!Number.isSafeInteger(embeddedBlobBytes))
      fail(trace, 'index', 'Restore byte count exceeds safe integer range');
  }
  const first = manifests[0];
  if (!first) fail(trace, 'manifest', 'Missing root manifest.json');
  if (first.uncompressedSize > MAX_MANIFEST_BYTES)
    fail(trace, 'manifest', 'Restore manifest exceeds the 32 MiB limit');
  const manifestBytes = new Uint8Array(first.uncompressedSize);
  await consumeEntry(
    observed,
    first,
    async (offset, bytes) => {
      manifestBytes.set(bytes, offset);
    },
    trace,
  );
  for (const entry of manifests.slice(1)) {
    if (entry.uncompressedSize !== first.uncompressedSize || entry.crc32 !== first.crc32) {
      fail(trace, 'manifest', 'Conflicting root manifest.json entries');
    }
    await consumeEntry(
      observed,
      entry,
      async (offset, bytes) => {
        if (bytes.some((byte, index) => byte !== manifestBytes[offset + index])) {
          fail(trace, 'manifest', 'Conflicting root manifest.json entries');
        }
      },
      trace,
    );
  }
  const manifest = await step(trace, 'manifest', async () =>
    parseManifest(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)),
  );
  const preview = Object.freeze({
    scope: manifest.scope,
    embeddedBlobBytes,
    embeddedBlobCount: blobs.size,
  });
  return { source, manifestBytes, entries, manifest, blobs, preview };
}

async function runTraced<T>(
  phase: 'preview' | 'extract-verify',
  run: (trace?: RestoreArchiveTrace) => Promise<T>,
  transferTrace?: TransferTrace,
): Promise<T> {
  const trace = createRestoreArchiveTrace(transferTrace ?? startTransferTrace('import'), phase);
  try {
    const result = await run(trace);
    trace?.finish('ok');
    return result;
  } catch (error) {
    trace?.finish('failed');
    throw error;
  }
}

export function previewRestoreArchive(
  input: RestoreArchiveInput,
  parseManifest: (text: string) => PortableBundleV1,
  options: RestoreArchiveTraceOptions = {},
): Promise<RestoreArchivePreview> {
  return runTraced(
    'preview',
    async (trace) => {
      const archive = await validateArchive(input, parseManifest, trace, options.wrapSource);
      acceptedPreviews.set(archive.preview, archive);
      return archive.preview;
    },
    options.trace,
  );
}

/** Derive the journal plan and identity from the same capability used to read payloads. */
export function describeRestoreArchive(preview: RestoreArchivePreview): {
  identity: RestoreBackupIdentity;
  manifest: PortableBundleV1;
  embedded: Array<{ hash: string; size: number }>;
} {
  const archive = acceptedPreviews.get(preview);
  if (!archive) throw new Error('Unrecognized restore preview');
  const manifestSha = new StreamingSha256();
  manifestSha.update(archive.manifestBytes);
  const descriptorsSha = new StreamingSha256();
  const encoder = new TextEncoder();
  // Version 1 is ordered by physical header location, not by central directory
  // iteration. Includes physical repeats, exact decoded paths and range semantics.
  for (const entry of [...archive.entries].sort(
    (a, b) => a.localHeaderOffset - b.localHeaderOffset,
  )) {
    descriptorsSha.update(
      encoder.encode(
        `${JSON.stringify([
          entry.localHeaderOffset,
          entry.dataOffset,
          entry.name,
          entry.flags,
          entry.method,
          entry.crc32,
          entry.compressedSize,
          entry.uncompressedSize,
        ])}\n`,
      ),
    );
  }
  return {
    identity: {
      version: 1,
      size: archive.source.size,
      manifestSha256: manifestSha.digestHex(),
      descriptorsSha256: descriptorsSha.digestHex(),
    },
    manifest: structuredClone(archive.manifest),
    embedded: Array.from(archive.blobs, ([hash, [entry]]) => ({
      hash,
      size: entry.uncompressedSize,
    })),
  };
}

type WriteArchiveObject = (
  hash: string,
  openTarget: (size: number) => Promise<UnpublishedRestoreTarget>,
) => Promise<void>;

/** One phase trace for a whole execution, not one event per object or retry. */
export async function withArchiveExtraction<T>(
  preview: RestoreArchivePreview,
  run: (write: WriteArchiveObject) => Promise<T>,
  options: RestoreArchiveTraceOptions = {},
): Promise<T> {
  return await runTraced(
    'extract-verify',
    async (trace) => {
      const archive = acceptedPreviews.get(preview);
      if (!archive) fail(trace, 'index', 'Unrecognized restore preview');
      const extractionSource = options.wrapSource
        ? options.wrapSource(archive.source)
        : archive.source;
      if (extractionSource.size !== archive.source.size) {
        fail(trace, 'index', 'Restore source size changed');
      }
      const source = traceSource(extractionSource, trace);
      return await run(async (hash, target) => {
        const entries = archive.blobs.get(hash);
        if (!entries) fail(trace, 'index', 'Unrecognized restore object');
        await writeArchiveObject(source, hash, entries, target, trace);
      });
    },
    options.trace,
  );
}

async function writeArchiveObject(
  source: RestoreRangeSource,
  hash: string,
  [entry, ...repeats]: readonly RestoreZipEntry[],
  openTarget: (size: number) => Promise<UnpublishedRestoreTarget>,
  trace?: RestoreArchiveTrace,
): Promise<void> {
  const target = await step(trace, 'sink-open', () => openTarget(entry.uncompressedSize));
  try {
    await consumeEntry(
      source,
      entry,
      async (offset, bytes) => {
        trace?.pending(bytes.byteLength);
        await step(trace, 'sink-write', () => target.writeAt(offset, bytes));
      },
      trace,
      hash,
    );
    // Every physical repeat must pass SHA, not just the declaration checks at preview.
    for (const repeat of repeats) await consumeEntry(source, repeat, async () => {}, trace, hash);
    await step(trace, 'sink-seal', () => target.seal());
  } catch (error) {
    try {
      await target.discard();
    } catch {
      // Preserve the first failure. A revoked scope tears down its own target.
    }
    throw error;
  }
}

async function proveLocal(
  deps: RestoreArchiveDependencies,
  hash: string,
  trace?: RestoreArchiveTrace,
  expectedSize?: number,
): Promise<boolean> {
  return step(trace, 'local-resolve', async () => {
    const assertSize = (size: number) => {
      if (expectedSize !== undefined && size !== expectedSize) {
        fail(trace, 'length', 'Verified local size contradicts the archive');
      }
    };
    if (deps.proveLocal) {
      const provenSize = await deps.proveLocal(hash);
      if (provenSize === null) return false;
      if (!Number.isSafeInteger(provenSize) || provenSize < 0) {
        throw new Error('Invalid local restore proof size');
      }
      assertSize(provenSize);
      return true;
    }
    const local = await deps.resolveLocal(hash);
    if (!local) return false;
    const size = local.size;
    if (!Number.isSafeInteger(size) || size < 0)
      throw new Error('Invalid local restore source size');
    const sha = new StreamingSha256();
    for (let offset = 0; offset < size; ) {
      const bytes = await readRestoreRange(
        local,
        offset,
        Math.min(RESTORE_CHUNK_BYTES, size - offset),
      );
      sha.update(bytes);
      offset += bytes.byteLength;
    }
    if (sha.digestHex() !== hash) return false;
    assertSize(size);
    return true;
  });
}

async function hasLocalPresence(
  deps: RestoreArchiveDependencies,
  hash: string,
  trace?: RestoreArchiveTrace,
): Promise<boolean> {
  return step(trace, 'local-resolve', async () => {
    if (deps.hasLocal) return await deps.hasLocal(hash);
    const local = await deps.resolveLocal(hash);
    return Boolean(local && local.size > 0);
  });
}

let running = false;

export async function runRestoreArchive(
  input: RestoreArchiveInput | RestoreArchivePreview,
  deps: RestoreArchiveDependencies,
  parseManifest: (text: string) => PortableBundleV1,
): Promise<RestoreArchiveResult> {
  if (running) throw new Error('An experimental archive restore is already running');
  running = true;
  try {
    return await runTraced('extract-verify', async (trace) => {
      const archive =
        input instanceof Blob || 'read' in input
          ? await validateArchive(input, parseManifest, trace)
          : acceptedPreviews.get(input);
      if (!archive) fail(trace, 'index', 'Unrecognized restore preview');
      const source = traceSource(archive.source, trace);
      let verifiedArchiveBlobCount = 0;
      let reusedLocalBlobCount = 0;
      for (const [hash, [entry, ...repeats]] of archive.blobs) {
        if (await proveLocal(deps, hash, trace, entry.uncompressedSize)) {
          reusedLocalBlobCount++;
          continue;
        }
        await writeArchiveObject(
          source,
          hash,
          [entry, ...repeats],
          (size) => deps.openTarget(hash, size),
          trace,
        );
        verifiedArchiveBlobCount++;
      }
      let missingReferencedPdfCount = 0;
      let presentUnverifiedPdfCount = 0;
      const pdfIds = new Set(archive.manifest.pdfFiles.map(({ id }) => id.toLowerCase()));
      for (const hash of pdfIds) {
        if (archive.blobs.has(hash)) continue;
        if (!/^[a-f0-9]{64}$/.test(hash)) {
          missingReferencedPdfCount++;
        } else if (archive.blobs.size === 0) {
          // Setlist Sync and other metadata-only bundles check availability, not content.
          if (await hasLocalPresence(deps, hash, trace)) presentUnverifiedPdfCount++;
          else missingReferencedPdfCount++;
        } else if (await proveLocal(deps, hash, trace)) {
          reusedLocalBlobCount++;
        } else {
          missingReferencedPdfCount++;
        }
      }
      return {
        verifiedArchiveBlobCount,
        reusedLocalBlobCount,
        missingReferencedPdfCount,
        presentUnverifiedPdfCount,
      };
    });
  } finally {
    running = false;
  }
}
