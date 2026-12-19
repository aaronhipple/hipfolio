import { strFromU8, Unzip, type UnzipFile, UnzipInflate, UnzipPassThrough } from 'fflate';
import {
  isNoopTransferTrace,
  startTransferTrace,
  type TransferBackend,
  type TransferTrace,
  transferErrorCode,
} from '../diagnostics/transferTrace';
import { resolveChartPdfPages } from '../engine/pageResolver';
import { normalizeTitle } from '../engine/titleMatch';
import {
  AppSettingsSchema,
  AudioTrackSchema,
  BookSchema,
  ChartSchema,
  PageAnnotationSchema,
  PdfFileSchema,
  PortableBundleV1Schema,
  ProjectSchema,
  SetlistSchema,
  SongSchema,
} from '../model/schemas';
import type {
  AppSettings,
  AudioTrack,
  Book,
  BundleKind,
  BundleScope,
  Chart,
  InstrumentTransposition,
  PageAnnotation,
  PdfFile,
  PortableBundleV1,
  Project,
  Setlist,
  Song,
} from '../model/types';
import { runWithWriteActivity } from '../state/writeActivity';
import {
  type BlobStore,
  type BlobStoreOperationOptions,
  type BlobStreamWriter,
  blobStore as defaultBlobStore,
  IdbBlobStore,
  OpfsBlobStore,
  traceRestoreBlobs,
} from '../storage/blobStore';
import { db as defaultDb, type HipFolioDb } from '../storage/db';
import { StreamingSha256, sha256Hex } from '../storage/hash';
import { OPFS_STREAM_BATCH_CAP_BYTES, type OpfsRestoreImportContext } from '../storage/opfsFailure';
import { buildZipOffThread, extractGigPagesOffThread } from '../workers/exportWorkerClient';
import type { PdfPageExtractRequest, ZipBlobEntry } from '../workers/pdfPackerCore';
import { FooterlessZipStreamError, readBundleZipPreview } from './bundleZipPreview';
import {
  previewSetlistExportPlan,
  sanitizeExportSlug,
  sanitizeWinAnsi,
} from './setlistExportService';

const STREAM_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB
/**
 * Maximum compressed bytes handed to fflate in one push. This is an input-feed
 * bound only: DEFLATE can expand a small compressed feed into a much larger
 * inflated output chunk, so it is not a cap on fflate's output or memory use.
 */
export const ZIP_COMPRESSED_FEED_CAP_BYTES = 1024 * 1024; // 1 MiB compressed input

/**
 * Small PDFs are buffered in memory, hash-verified, and written with one
 * open/write/flush/close worker operation so no OPFS sync access handle is
 * held across ZIP chunks (Safari standalone mitigation). Unknown pre-manifest
 * blobs use the same provisional per-entry cap and spill to streaming on overflow.
 * Known PDFs require both their actual and declared uncompressed lengths to fit.
 */
export const SMALL_PDF_BUFFER_CAP_BYTES = 1024 * 1024; // 1 MiB uncompressed

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return chunks[0];
  }
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.byteLength;
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function forEachBlobChunk(
  blob: Blob,
  onChunk: (chunk: Uint8Array) => Promise<void> | void,
  chunkSize = STREAM_CHUNK_SIZE,
): Promise<void> {
  if (typeof blob.stream === 'function') {
    const reader = blob.stream().getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          await onChunk(value);
        }
      }
      return;
    } finally {
      reader.releaseLock();
    }
  }

  // Fallback for environments where Blob.prototype.stream is unavailable
  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    const slice = blob.slice(offset, Math.min(offset + chunkSize, blob.size));
    const buffer = await slice.arrayBuffer();
    if (buffer.byteLength > 0) {
      await onChunk(new Uint8Array(buffer));
    }
  }
}

/**
 * Proves an existing candidate by incremental SHA-256 and returns its size.
 * Only a hash encountered in the incoming archive is checked; there is no
 * eager whole-library hash pass. OPFS reads use bounded slices and custom
 * readers use bounded views. IndexedDB cannot byte-range a legacy row: Dexie
 * must materialize that one requested row, which is then hashed by direct
 * views without a second whole-array Blob copy or any whole-library load.
 */
async function proveExistingBlob(
  store: BlobStore,
  hash: string,
  expectedBytes?: number,
  failOnReadError = false,
): Promise<number | null> {
  try {
    const reader = typeof store.readBlob === 'function' ? await store.readBlob(hash) : null;
    if (reader) {
      const size = reader.size;
      if (!Number.isSafeInteger(size) || size <= 0) return null;
      if (expectedBytes !== undefined && size !== expectedBytes) return null;
      const hasher = new StreamingSha256();
      let offset = 0;
      while (offset < size) {
        const chunk = await reader.read(offset, OPFS_STREAM_BATCH_CAP_BYTES);
        if (
          !chunk ||
          chunk.byteLength === 0 ||
          chunk.byteLength > OPFS_STREAM_BATCH_CAP_BYTES ||
          chunk.byteLength > size - offset
        ) {
          throw new Error('Bounded read did not prove the existing blob');
        }
        hasher.update(chunk);
        offset += chunk.byteLength;
      }
      return hasher.digestHex() === hash ? size : null;
    }

    // Compatibility fallback for custom stores without a bounded reader.
    const blob = await store.getBlob(hash);
    if (!blob) return null;
    const size = blob.size;
    if (!Number.isSafeInteger(size) || size <= 0) return null;
    if (expectedBytes !== undefined && size !== expectedBytes) return null;

    const hasher = new StreamingSha256();
    let totalBytes = 0;
    await forEachBlobChunk(
      blob,
      (chunk) => {
        // A custom Blob stream may return an oversize chunk. Hash bounded
        // subarrays rather than retaining or copying that complete chunk.
        for (let offset = 0; offset < chunk.byteLength; offset += OPFS_STREAM_BATCH_CAP_BYTES) {
          const part = chunk.subarray(
            offset,
            Math.min(offset + OPFS_STREAM_BATCH_CAP_BYTES, chunk.byteLength),
          );
          totalBytes += part.byteLength;
          if (!Number.isSafeInteger(totalBytes) || totalBytes > size) {
            throw new Error('Existing blob exceeded its declared size');
          }
          hasher.update(part);
        }
      },
      OPFS_STREAM_BATCH_CAP_BYTES,
    );
    if (totalBytes !== size || hasher.digestHex() !== hash) return null;
    return size;
  } catch (error) {
    // Before writing, an unavailable candidate is not a proven mismatch.
    // Keep post-commit availability reporting best-effort as before.
    if (failOnReadError) throw error;
    return null;
  }
}

const IDB_BULK_PUT_CHUNK_SIZE = 500;

interface ImportMetadataTraceState {
  batchesStarted: number;
  batchesCommitted: number;
}

type TransferErrorCode = ReturnType<typeof transferErrorCode>;

function transferErrorCodeOr(error: unknown, fallback: TransferErrorCode): TransferErrorCode {
  const code = transferErrorCode(error);
  return code === 'unknown' ? fallback : code;
}

function blobStoreBackend(store: BlobStore): TransferBackend {
  if (store instanceof OpfsBlobStore) return 'opfs';
  if (store instanceof IdbBlobStore) return 'idb';
  return 'unknown';
}

function isLostIdbConnectionError(err: unknown): boolean {
  if (!err) return false;
  const name = err instanceof Error ? err.name : '';
  const message = err instanceof Error ? err.message : String(err);
  return (
    /connection to indexed database server lost/i.test(message) ||
    /indexed database/i.test(message) ||
    /database.*closed/i.test(message) ||
    name === 'DatabaseClosedError' ||
    name === 'UnknownError' ||
    name === 'InvalidStateError'
  );
}

async function runWithIdbReconnect<T>(
  targetDb: HipFolioDb,
  operation: () => Promise<T>,
  onProgress?: (message: string) => void,
  trace?: TransferTrace,
  maxRetries = 2,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      if (attempt >= maxRetries || !isLostIdbConnectionError(err)) {
        throw err;
      }
      attempt++;
      const verifiedCode = transferErrorCode(err);
      trace?.event('idb-reconnect', 'started', {
        code: verifiedCode === 'unknown' ? 'idb-reconnect' : verifiedCode,
        count: attempt,
      });
      onProgress?.('Reconnecting to local database...');
      try {
        try {
          targetDb.close();
        } catch {
          // ignore close errors on an already-terminated IDB handle
        }
        await new Promise((r) => setTimeout(r, 150 * attempt));
        await targetDb.open();
      } catch (reconnectErr) {
        trace?.event('idb-reconnect', 'error', {
          code: transferErrorCodeOr(reconnectErr, 'idb-reconnect'),
          count: attempt,
        });
        throw reconnectErr;
      }
      trace?.event('idb-reconnect', 'ok', {
        code: 'idb-reconnect',
        count: attempt,
      });
    }
  }
}

async function chunkedBulkPut<T>(
  table: { bulkPut(items: T[]): Promise<unknown> },
  items: T[],
  trace?: TransferTrace,
  metadataState?: ImportMetadataTraceState,
  chunkSize = IDB_BULK_PUT_CHUNK_SIZE,
): Promise<void> {
  for (let i = 0; i < items.length; i += chunkSize) {
    const batch = items.slice(i, i + chunkSize);
    if (metadataState) metadataState.batchesStarted++;
    const enteringFirstBatch = metadataState?.batchesStarted === 1;
    trace?.event(
      'metadata-batch',
      'started',
      { count: batch.length, ...(enteringFirstBatch ? { irreversible: 'uncertain' } : {}) },
      enteringFirstBatch,
    );
    try {
      await table.bulkPut(batch);
    } catch (err) {
      trace?.event('metadata-batch', 'error', {
        code: transferErrorCodeOr(err, 'metadata-failed'),
        count: batch.length,
        irreversible: metadataState && metadataState.batchesCommitted > 0 ? 'partial' : 'uncertain',
      });
      throw err;
    }
    if (metadataState) metadataState.batchesCommitted++;
    const first = metadataState?.batchesCommitted === 1;
    trace?.event(
      'metadata-batch',
      'ok',
      { count: batch.length, ...(first ? { irreversible: 'partial' } : {}) },
      first,
    );
  }
}

async function acquireTransferWakeLock(): Promise<(() => Promise<void>) | null> {
  try {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator) || !navigator.wakeLock) {
      return null;
    }
    const sentinel = await navigator.wakeLock.request('screen');
    return async () => {
      try {
        await sentinel.release();
      } catch {
        // ignore release errors
      }
    };
  } catch {
    return null;
  }
}

interface RestoreDiagnosticContext {
  canCapture: () => boolean;
  backupFilename: () => string | undefined;
}

interface StreamUnzipResult {
  bundle: PortableBundleV1;
  importedBlobs: number;
  skippedBlobs: number;
  writtenPdfCount: number;
  skippedPdfCount: number;
  /** Hashes whose bytes were written or proven during this streaming restore. */
  verifiedBlobSizes: Map<string, number>;
  /** Every blob hash encountered, including an entry that later fails. */
  attemptedBlobHashes: Set<string>;
  /** Whether this ZIP actually carried binary entries, unlike metadata-only Sync ZIPs. */
  hasBinaryEntries: boolean;
}

async function streamUnzipBundle(
  source: Blob | Uint8Array,
  targetBlobStore: BlobStore,
  onProgress?: (message: string) => void,
  diagnostics?: RestoreDiagnosticContext,
  bufferingHint?: PortableBundleV1,
): Promise<StreamUnzipResult> {
  let manifestBytes: Uint8Array | null = null;
  // A central-directory hint may choose a buffering strategy, but only a
  // manifest actually read by this Unzip stream can satisfy/accept the bundle.
  let manifestSeen = false;
  let parsedBundle: PortableBundleV1 | null = null;
  // This lookup exists only during an opted-in restore. It is never serialized;
  // only the single matching manifest filename is passed to the target writer.
  const manifestPdfFilenames = new Map<string, string>();
  const manifestPdfHashes = new Set<string>();
  const manifestAudioHashes = new Set<string>();
  const manifestPdfDeclaredBytes = new Map<string, number>();
  const importedBlobHashes: string[] = [];
  const skippedBlobHashes: string[] = [];
  const verifiedBlobSizes = new Map<string, number>();
  const attemptedBlobHashes = new Set<string>();
  let hasBinaryEntries = false;
  const verificationCache = new Map<string, Promise<number | null>>();
  let totalBlobs = 0;
  let processedBlobs = 0;
  let importedBlobs = 0;
  let skippedBlobs = 0;
  let failed = false;
  let failure: unknown;
  let writeChain: Promise<void> = Promise.resolve();
  const startTasks: Array<() => Promise<void>> = [];
  const activeWriters = new Set<BlobStreamWriter>();
  let settlePromise: Promise<void> | null = null;

  const rememberError = (error: unknown): void => {
    if (!failed) {
      failed = true;
      failure = error;
    }
  };
  const throwIfFailed = (): void => {
    if (failed) throw failure;
  };
  const enqueueWrite = (task: () => Promise<void>): void => {
    // Keep the chain settled even after a failure so cleanup can await every
    // already-queued writer. Later tasks become no-ops after the first error.
    writeChain = writeChain.then(async () => {
      if (failed) return;
      try {
        await task();
      } catch (error) {
        rememberError(error);
      }
    });
  };
  const settleTasks = (): Promise<void> => {
    if (settlePromise) return settlePromise;
    settlePromise = (async () => {
      // A start task never awaits writeChain. The scheduler awaits the writes
      // after each individual start, avoiding both decoder concurrency and a
      // start -> write -> start cyclic wait.
      while (true) {
        while (!failed && startTasks.length > 0) {
          const start = startTasks.shift();
          if (!start) continue;
          try {
            await start();
          } catch (error) {
            rememberError(error);
          }
          await writeChain;
        }
        // Also drain writes queued by the final start or by an error callback.
        const drainedWrites = writeChain;
        await drainedWrites;
        if (failed) startTasks.length = 0;
        if (drainedWrites === writeChain && (failed || startTasks.length === 0)) break;
      }
    })().finally(() => {
      settlePromise = null;
    });
    return settlePromise;
  };
  const abortOutstandingWriters = async (): Promise<void> => {
    const writers = Array.from(activeWriters);
    activeWriters.clear();
    await Promise.all(
      writers.map(async (writer) => {
        try {
          await writer.abort();
        } catch {
          // Cleanup is best-effort and must not replace the original error.
        }
      }),
    );
  };
  const cleanupAfterError = async (error: unknown): Promise<never> => {
    // Record the source/push error before draining so a later cleanup/write
    // failure cannot replace it.
    rememberError(error);
    try {
      await settleTasks();
    } catch (settleError) {
      rememberError(settleError);
    }
    await abortOutstandingWriters();
    throw failure;
  };

  const indexBufferingManifest = (parsed: PortableBundleV1): void => {
    manifestPdfHashes.clear();
    manifestAudioHashes.clear();
    manifestPdfDeclaredBytes.clear();
    for (const pdf of parsed.pdfFiles) {
      const id = pdf.id.toLowerCase();
      manifestPdfHashes.add(id);
      if (Number.isSafeInteger(pdf.byteSize) && pdf.byteSize >= 0) {
        manifestPdfDeclaredBytes.set(id, pdf.byteSize);
      }
    }
    for (const audio of parsed.audioTracks) {
      manifestAudioHashes.add(audio.id.toLowerCase());
    }
  };
  const acceptManifest = (parsed: PortableBundleV1): void => {
    parsedBundle = parsed;
    indexBufferingManifest(parsed);
    totalBlobs = new Set([
      ...parsed.pdfFiles.map((p) => p.id),
      ...parsed.audioTracks.map((a) => a.id),
    ]).size;
    manifestPdfFilenames.clear();
    if (diagnostics?.canCapture()) {
      for (const pdf of parsed.pdfFiles) {
        manifestPdfFilenames.set(pdf.id, pdf.filename);
      }
    }
  };
  if (bufferingHint) {
    // Hint data is deliberately limited to transport choices. It does not set
    // manifestSeen, parsedBundle, progress totals, or diagnostic filenames.
    indexBufferingManifest(bufferingHint);
  }

  // List names only. Proof is deferred until the matching archive entry is
  // encountered, avoiding an eager hash of every blob in a large library.
  let candidateHashes = new Set<string>();
  let hasPreindexedHashes = false;
  try {
    const listedHashes = await targetBlobStore.listHashes();
    candidateHashes = new Set(listedHashes.map((hash) => hash.toLowerCase()));
    hasPreindexedHashes = true;
  } catch {
    candidateHashes = new Set();
    hasPreindexedHashes = false;
  }

  const proveCandidate = (hash: string, expectedBytes?: number): Promise<number | null> => {
    const key = `${hash}:${expectedBytes === undefined ? 'any' : expectedBytes}`;
    const cached = verificationCache.get(key);
    if (cached) return cached;
    const proof = proveExistingBlob(targetBlobStore, hash, expectedBytes, true);
    verificationCache.set(key, proof);
    return proof;
  };

  const unzipper = new Unzip();
  let discardNextInflate = false;
  class RestoreInflate extends UnzipInflate {
    static compression = 8;
    private readonly discard = discardNextInflate;

    push(chunk: Uint8Array, final: boolean): void {
      if (this.discard) {
        // Drain a proven duplicate/irrelevant entry without inflating it. In
        // particular, malformed duplicate DEFLATE data cannot poison a valid
        // local content-addressed candidate.
        this.ondata(null, new Uint8Array(0), final);
        return;
      }
      super.push(chunk, final);
    }
  }
  unzipper.register(RestoreInflate);
  unzipper.register(UnzipPassThrough);

  const startDecoder = (file: UnzipFile, discard: boolean): void => {
    discardNextInflate = discard;
    try {
      file.start();
    } catch (error) {
      // A discarded unknown/malformed entry is intentionally irrelevant once
      // its local hash proof (or irrelevant name) makes its bytes unnecessary.
      if (!discard) throw error;
    } finally {
      discardNextInflate = false;
    }
  };

  const pushCompressed = async (chunk: Uint8Array, final: boolean): Promise<void> => {
    if (chunk.byteLength === 0) {
      unzipper.push(chunk, final);
      await settleTasks();
      throwIfFailed();
      return;
    }
    for (let offset = 0; offset < chunk.byteLength; offset += ZIP_COMPRESSED_FEED_CAP_BYTES) {
      const end = Math.min(offset + ZIP_COMPRESSED_FEED_CAP_BYTES, chunk.byteLength);
      unzipper.push(chunk.subarray(offset, end), final && end === chunk.byteLength);
      await settleTasks();
      throwIfFailed();
    }
  };

  unzipper.onfile = (file) => {
    const isManifest = file.name === 'manifest.json' || file.name.endsWith('/manifest.json');
    const blobMatch = file.name.match(/(?:^|\/)blobs\/([a-f0-9]{64})(?:\.bin)?$/i);

    if (!isManifest && !blobMatch) {
      // Drain irrelevant entries too; otherwise fflate can retain an arbitrarily
      // large skipped compressed entry while looking for the next header.
      file.ondata = () => {};
      startTasks.push(async () => {
        startDecoder(file, true);
      });
      return;
    }

    if (blobMatch) {
      hasBinaryEntries = true;
      attemptedBlobHashes.add(blobMatch[1].toLowerCase());
    }

    const entryName = file.name;

    if (isManifest) {
      let manifestChunks: Uint8Array[] = [];
      file.ondata = (err, chunk, final) => {
        if (err) {
          rememberError(err);
          return;
        }
        if (chunk && chunk.byteLength > 0) {
          manifestChunks.push(chunk);
        }
        if (final) {
          const completedChunks = manifestChunks;
          manifestChunks = [];
          manifestBytes = concatChunks(completedChunks);
          completedChunks.length = 0;
          manifestSeen = true;
          parsedBundle = null;
          try {
            acceptManifest(migrateBundle(strFromU8(manifestBytes)));
          } catch {
            // Defer validation error until after unzip finishes
          }
        }
      };
      startTasks.push(async () => {
        startDecoder(file, false);
      });
      return;
    }

    if (blobMatch) {
      const hash = blobMatch[1].toLowerCase();
      const declaredZipBytes = ((): number | undefined => {
        try {
          const size = file.originalSize;
          return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0
            ? size
            : undefined;
        } catch {
          return undefined;
        }
      })();
      const expectedInflatedBytes = ((): number | undefined => {
        if (!diagnostics?.canCapture()) return undefined;
        try {
          const size = file.originalSize;
          return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0
            ? size
            : undefined;
        } catch {
          return undefined;
        }
      })();
      const restoreOptions = (): BlobStoreOperationOptions | undefined => {
        if (!diagnostics?.canCapture()) {
          manifestPdfFilenames.clear();
          return undefined;
        }
        const context: OpfsRestoreImportContext = {
          ...(expectedInflatedBytes !== undefined ? { expectedInflatedBytes } : {}),
        };
        const pdfFilename = manifestPdfFilenames.get(hash);
        if (pdfFilename) context.pdfFilename = pdfFilename;
        const backupFilename = diagnostics.backupFilename();
        if (backupFilename) context.backupFilename = backupFilename;
        return Object.keys(context).length > 0 ? { opfsRestoreContext: context } : undefined;
      };
      const manifestDeclaredBytes = manifestPdfDeclaredBytes.get(hash);
      const declaredWithinCap =
        (declaredZipBytes === undefined || declaredZipBytes <= SMALL_PDF_BUFFER_CAP_BYTES) &&
        (manifestDeclaredBytes === undefined ||
          manifestDeclaredBytes <= SMALL_PDF_BUFFER_CAP_BYTES);
      const knownPdf = manifestPdfHashes.has(hash);
      const knownAudio = manifestAudioHashes.has(hash);
      // With no accepted manifest yet, an unknown blob gets the same bounded
      // provisional buffer as a small PDF. Known audio keeps its streaming path;
      // unknown entries after an accepted manifest also remain streaming.
      const provisionalSmallBlob = !manifestSeen && !knownPdf && !knownAudio;
      const canBufferSmallPdf = declaredWithinCap && (knownPdf || provisionalSmallBlob);
      let streamInitialized = false;
      let streamSkipped = false;
      let streamWriter: BlobStreamWriter | null = null;
      let hasher: StreamingSha256 | null = null;
      let fallbackChunks: Uint8Array[] | null = null;
      let mode: 'buffer' | 'defer-stream' | 'stream' | 'fallback' = canBufferSmallPdf
        ? 'buffer'
        : 'defer-stream';
      let bufferedChunks: Uint8Array[] | null = canBufferSmallPdf ? [] : null;
      let bufferedHasher: StreamingSha256 | null = canBufferSmallPdf ? new StreamingSha256() : null;
      let bufferedBytes = 0;
      let streamedBytes = 0;

      const openStreamingTransport = async (): Promise<void> => {
        if (typeof targetBlobStore.openWriteStream === 'function') {
          const options = restoreOptions();
          streamWriter = options
            ? await targetBlobStore.openWriteStream(hash, options)
            : await targetBlobStore.openWriteStream(hash);
        }
        if (streamWriter) {
          activeWriters.add(streamWriter);
          hasher = new StreamingSha256();
          mode = 'stream';
        } else {
          fallbackChunks = [];
          mode = 'fallback';
        }
      };

      const prepareEntry = async (): Promise<void> => {
        if (streamInitialized || failed) return;
        streamInitialized = true;
        processedBlobs++;
        const progressMsg =
          totalBlobs >= processedBlobs
            ? `Importing file ${processedBlobs} of ${totalBlobs}...`
            : `Importing file ${processedBlobs}...`;
        onProgress?.(progressMsg);

        // Prove a local/duplicate candidate before constructing its decoder.
        const expectedExistingBytes =
          declaredZipBytes !== undefined && declaredZipBytes > 0 ? declaredZipBytes : undefined;
        const completedSize = verifiedBlobSizes.get(hash);
        const completedMatches =
          completedSize !== undefined &&
          (expectedExistingBytes === undefined || completedSize === expectedExistingBytes);
        const preindexed = candidateHashes.has(hash);
        const targetPresent =
          completedMatches ||
          preindexed ||
          (!hasPreindexedHashes && (await targetBlobStore.has(hash)));
        throwIfFailed();
        if (targetPresent) {
          const provenSize = completedMatches
            ? completedSize
            : await proveCandidate(hash, expectedExistingBytes);
          throwIfFailed();
          if (provenSize !== null && provenSize !== undefined) {
            streamSkipped = true;
            verifiedBlobSizes.set(hash, provenSize);
            skippedBlobs++;
            skippedBlobHashes.push(hash);
            bufferedChunks = null;
            bufferedHasher = null;
            fallbackChunks = null;
            const progressMsg = `Skipping existing file ${processedBlobs}${
              totalBlobs >= processedBlobs ? ` of ${totalBlobs}` : ''
            }...`;
            onProgress?.(progressMsg);
            return;
          }
        }
      };

      const writeStreamChunk = async (chunk: Uint8Array): Promise<void> => {
        if (!streamWriter || !hasher) return;
        hasher.update(chunk);
        await streamWriter.write(chunk);
        streamedBytes += chunk.byteLength;
      };

      file.ondata = (err, chunk, final) => {
        if (err) {
          rememberError(err);
          bufferedChunks = null;
          bufferedHasher = null;
          fallbackChunks = null;
          hasher = null;
          return;
        }

        // Snapshot this inflated chunk before fflate reuses its buffer. The
        // compressed-feed cap deliberately does not promise an output cap.
        const chunkCopy = chunk && chunk.byteLength > 0 ? chunk.slice() : null;

        enqueueWrite(async () => {
          if (streamSkipped) {
            return;
          }
          if (mode === 'defer-stream') {
            await openStreamingTransport();
          }

          if (chunkCopy) {
            if (mode === 'buffer') {
              if (bufferedBytes + chunkCopy.byteLength <= SMALL_PDF_BUFFER_CAP_BYTES) {
                bufferedChunks?.push(chunkCopy);
                bufferedHasher?.update(chunkCopy);
                bufferedBytes += chunkCopy.byteLength;
              } else {
                // Declared size fit the cap but the actual PDF grew past it.
                // Spill the buffered prefix into the existing streaming path.
                const priorChunks = bufferedChunks ?? [];
                bufferedChunks = null;
                bufferedHasher = null;
                await openStreamingTransport();
                if (streamWriter) {
                  mode = 'stream';
                  for (const prior of priorChunks) {
                    await writeStreamChunk(prior);
                  }
                  await writeStreamChunk(chunkCopy);
                } else if (fallbackChunks) {
                  mode = 'fallback';
                  fallbackChunks.push(...priorChunks, chunkCopy);
                }
              }
            } else if (mode === 'stream') {
              await writeStreamChunk(chunkCopy);
            } else if (mode === 'fallback' && fallbackChunks) {
              fallbackChunks.push(chunkCopy);
            }
          }

          if (final) {
            if (mode === 'buffer' && bufferedChunks && bufferedHasher) {
              const completedChunks = bufferedChunks;
              const completedHasher = bufferedHasher;
              bufferedChunks = null;
              bufferedHasher = null;
              const bytes = concatChunks(completedChunks);
              completedChunks.length = 0;
              const actualHash = completedHasher.digestHex();
              if (actualHash !== hash) {
                throw new Error(
                  `Blob hash mismatch for ${entryName}: expected ${hash}, computed ${actualHash}`,
                );
              }
              const options = restoreOptions();
              await targetBlobStore.put(
                hash,
                bytes,
                options ? { transfer: true, ...options } : { transfer: true },
              );
              verifiedBlobSizes.set(hash, bufferedBytes);
              importedBlobs++;
              importedBlobHashes.push(hash);
            } else if (mode === 'stream' && streamWriter && hasher) {
              const w = streamWriter;
              const actualHash = hasher.digestHex();
              hasher = null;
              if (actualHash !== hash) {
                throw new Error(
                  `Blob hash mismatch for ${entryName}: expected ${hash}, computed ${actualHash}`,
                );
              }
              await w.close();
              activeWriters.delete(w);
              streamWriter = null;
              verifiedBlobSizes.set(hash, streamedBytes);
              importedBlobs++;
              importedBlobHashes.push(hash);
            } else if (fallbackChunks) {
              const completed = fallbackChunks;
              fallbackChunks = null;
              let bytes: Uint8Array | null = concatChunks(completed);
              completed.length = 0;
              const actualHash = await sha256Hex(bytes);
              if (actualHash !== hash) {
                bytes = null;
                throw new Error(
                  `Blob hash mismatch for ${entryName}: expected ${hash}, computed ${actualHash}`,
                );
              }
              const completedSize = bytes.byteLength;
              const options = restoreOptions();
              await targetBlobStore.put(
                hash,
                bytes,
                options ? { transfer: true, ...options } : { transfer: true },
              );
              verifiedBlobSizes.set(hash, completedSize);
              importedBlobs++;
              importedBlobHashes.push(hash);
              bytes = null;
            }
          }
        });
      };

      startTasks.push(async () => {
        await prepareEntry();
        if (failed) return;
        if (streamSkipped) {
          file.ondata = () => {};
          startDecoder(file, true);
          return;
        }
        startDecoder(file, false);
      });
    }
  };

  try {
    if (source instanceof Blob) {
      await forEachBlobChunk(source, async (chunk) => {
        await pushCompressed(chunk, false);
      });
      await pushCompressed(new Uint8Array(0), true);
    } else {
      await pushCompressed(source, true);
    }
    throwIfFailed();

    if (!manifestSeen) {
      throw new Error('Invalid .gigbundle: missing manifest.json');
    }

    const bundle = parsedBundle ?? migrateBundle(strFromU8(manifestBytes ?? new Uint8Array(0)));
    const pdfHashes = new Set(bundle.pdfFiles.map((pdf) => pdf.id.toLowerCase()));
    const writtenPdfHashes = new Set(importedBlobHashes.filter((hash) => pdfHashes.has(hash)));
    // New PDF counters are distinct hashes and disjoint: a hash restored in this
    // run is counted as written, never also as skipped by a repeat ZIP entry.
    const skippedPdfHashes = new Set(
      skippedBlobHashes.filter((hash) => pdfHashes.has(hash) && !writtenPdfHashes.has(hash)),
    );
    const writtenPdfCount = writtenPdfHashes.size;
    const skippedPdfCount = skippedPdfHashes.size;
    return {
      bundle,
      importedBlobs,
      skippedBlobs,
      writtenPdfCount,
      skippedPdfCount,
      verifiedBlobSizes,
      attemptedBlobHashes,
      hasBinaryEntries,
    };
  } catch (error) {
    return cleanupAfterError(error);
  }
}

/**
 * Validates and upgrades bundles to PortableBundleV1Schema (schemaVersion: 1).
 */
export function migrateBundle(raw: unknown): PortableBundleV1 {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Failed to parse bundle JSON: ${String(err)}`);
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid bundle format: expected an object');
  }

  const record = parsed as Record<string, unknown>;
  const schemaVersion = record.schemaVersion ?? 1;

  if (schemaVersion === 1) {
    return PortableBundleV1Schema.parse({
      ...record,
      schemaVersion: 1,
    });
  }

  throw new Error(`Unsupported bundle schemaVersion: ${String(schemaVersion)}`);
}

export interface ExportBundleParams {
  scope: BundleScope;
  targetId?: string;
  /** Optional multi-select IDs (used by `books` scope to export a chosen subset of books). */
  targetIds?: string[];
  includeBlobs: boolean;
  /** When true and includeBlobs is false, still package manifest.json inside a `.gigbundle` ZIP. */
  asGigbundleZip?: boolean;
  db?: HipFolioDb;
  blobStore?: BlobStore;
  onProgress?: (message: string) => void;
  trace?: TransferTrace;
}

export interface ExportBundleResult {
  filename: string;
  mimeType: string;
  data: Uint8Array | string;
  blob?: Blob;
}

/**
 * Exports application entities as a versioned PortableBundleV1 envelope.
 *
 * - When `includeBlobs: false`: returns formatted JSON string (`.json`).
 * - When `includeBlobs: true`: returns compressed ZIP binary (`.gigbundle`) containing `manifest.json` + `blobs/<hash>.bin`.
 */
export async function exportBundle({
  scope,
  targetId,
  targetIds,
  includeBlobs,
  asGigbundleZip = false,
  db = defaultDb,
  blobStore = defaultBlobStore,
  onProgress,
  trace = startTransferTrace('export', 'service'),
}: ExportBundleParams): Promise<ExportBundleResult> {
  trace.event('prepare', 'started');
  let phase: 'prepare' | 'blob-read' | 'result' = 'prepare';
  const releaseWakeLock = includeBlobs || asGigbundleZip ? await acquireTransferWakeLock() : null;
  try {
    let books: Book[] = [];
    let pdfFiles: PdfFile[] = [];
    let songs: Song[] = [];
    let charts: Chart[] = [];
    let projects: Project[] = [];
    let setlists: Setlist[] = [];
    let audioTracks: AudioTrack[] = [];
    let annotations: PageAnnotation[] = [];
    let settings: AppSettings | undefined;

    let filenameSlug: string = scope;

    if (scope === 'full') {
      [books, pdfFiles, songs, charts, projects, setlists, audioTracks, annotations] =
        await Promise.all([
          db.books.toArray(),
          db.pdfFiles.toArray(),
          db.songs.toArray(),
          db.charts.toArray(),
          db.projects.toArray(),
          db.setlists.toArray(),
          db.audioTracks.toArray(),
          db.annotations.toArray(),
        ]);
      settings = await db.settings.get('app');
    } else if (scope === 'project') {
      if (!targetId) {
        throw new Error("targetId is required when scope is 'project'");
      }
      const project = await db.projects.get(targetId);
      if (project) {
        projects = [project];
        filenameSlug = `${scope}-${project.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`;
      }

      setlists = await db.setlists.filter((s) => s.projectId === targetId).toArray();
      books = await db.books.filter((b) => b.projectIds.includes(targetId)).toArray();

      const bookIdSet = new Set(books.map((b) => b.id));
      const setlistChartIdSet = new Set<string>();
      const songIds = new Set<string>();

      for (const s of setlists) {
        for (const item of s.items) {
          if (item.kind === 'chart') {
            setlistChartIdSet.add(item.chartId);
          } else if (item.kind === 'placeholder' && item.songId) {
            songIds.add(item.songId);
          }
        }
      }

      // Collect charts from: projectIds ∪ exported books ∪ exported setlists
      charts = await db.charts
        .filter(
          (c) =>
            c.projectIds.includes(targetId) ||
            (c.bookId != null && bookIdSet.has(c.bookId)) ||
            setlistChartIdSet.has(c.id),
        )
        .toArray();

      // Ensure every bookId referenced by exported charts is included in books
      const missingBookIds = new Set<string>();
      for (const c of charts) {
        if (c.bookId && !bookIdSet.has(c.bookId)) {
          missingBookIds.add(c.bookId);
        }
        songIds.add(c.songId);
      }
      if (missingBookIds.size > 0) {
        const extraBooks = await db.books.where('id').anyOf(Array.from(missingBookIds)).toArray();
        books = [...books, ...extraBooks];
        for (const b of extraBooks) {
          bookIdSet.add(b.id);
        }
      }

      if (songIds.size > 0) {
        songs = await db.songs.where('id').anyOf(Array.from(songIds)).toArray();
      }

      const chartIds = new Set(charts.map((c) => c.id));
      const pdfIds = new Set<string>();
      for (const c of charts) {
        if (c.pdfId) pdfIds.add(c.pdfId);
      }

      pdfFiles = await db.pdfFiles
        .filter(
          (p) =>
            p.projectIds.includes(targetId) ||
            pdfIds.has(p.id) ||
            (p.bookId != null && bookIdSet.has(p.bookId)),
        )
        .toArray();

      if (chartIds.size > 0) {
        annotations = await db.annotations.where('chartId').anyOf(Array.from(chartIds)).toArray();
      }

      audioTracks = await db.audioTracks
        .filter(
          (a) =>
            a.projectIds.includes(targetId) ||
            (a.chartId != null && chartIds.has(a.chartId)) ||
            (a.songId != null && songIds.has(a.songId)),
        )
        .toArray();
    } else if (scope === 'setlist') {
      if (!targetId) {
        throw new Error("targetId is required when scope is 'setlist'");
      }
      const setlist = await db.setlists.get(targetId);
      if (!setlist) {
        throw new Error(`Setlist not found: ${targetId}`);
      }
      setlists = [setlist];
      filenameSlug = `${scope}-${setlist.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`;

      if (setlist.projectId) {
        const proj = await db.projects.get(setlist.projectId);
        if (proj) projects = [proj];
      }

      const chartIds = new Set<string>();
      const songIds = new Set<string>();

      for (const item of setlist.items) {
        if (item.kind === 'chart') {
          chartIds.add(item.chartId);
        } else if (item.kind === 'placeholder' && item.songId) {
          songIds.add(item.songId);
        }
      }

      if (chartIds.size > 0) {
        charts = await db.charts.where('id').anyOf(Array.from(chartIds)).toArray();
        annotations = await db.annotations.where('chartId').anyOf(Array.from(chartIds)).toArray();
      }

      const standaloneSongIds = new Set<string>();
      for (const c of charts) {
        songIds.add(c.songId);
        if (!c.bookId && !c.chordChart && c.pdfId) {
          standaloneSongIds.add(c.songId);
        }
      }

      // Include sibling standalone horn charts for standalone tunes in the setlist
      // (scoped to setlist.projectId when set, so exporting one band's setlist doesn't pull another band's chart).
      if (standaloneSongIds.size > 0) {
        const siblingCharts = await db.charts
          .where('songId')
          .anyOf(Array.from(standaloneSongIds))
          .filter((sib) => {
            if (sib.bookId || sib.chordChart || sib.pdfId == null) return false;
            if (setlist.projectId && !sib.projectIds.includes(setlist.projectId)) return false;
            return true;
          })
          .toArray();
        const chartById = new Map(charts.map((c) => [c.id, c]));
        for (const sib of siblingCharts) {
          if (!chartById.has(sib.id)) {
            chartById.set(sib.id, sib);
          }
        }
        charts = Array.from(chartById.values());
      }

      if (songIds.size > 0) {
        songs = await db.songs.where('id').anyOf(Array.from(songIds)).toArray();
      }

      const pdfIds = new Set<string>();
      const bookIds = new Set<string>();

      for (const c of charts) {
        if (c.pdfId) pdfIds.add(c.pdfId);
        if (c.bookId) bookIds.add(c.bookId);
      }

      if (pdfIds.size > 0 || bookIds.size > 0) {
        pdfFiles = await db.pdfFiles
          .filter((p) => pdfIds.has(p.id) || (p.bookId != null && bookIds.has(p.bookId)))
          .toArray();
      }
      if (bookIds.size > 0) {
        books = await db.books.where('id').anyOf(Array.from(bookIds)).toArray();
      }
    } else if (scope === 'books') {
      if (targetIds && targetIds.length > 0) {
        const uniqueIds = Array.from(new Set(targetIds));
        books = await db.books.where('id').anyOf(uniqueIds).toArray();
        if (books.length === 1) {
          filenameSlug = `${scope}-${books[0].title.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`;
        } else if (books.length > 1) {
          filenameSlug = `${scope}-${books.length}-selected`;
        }
      } else if (targetId) {
        const book = await db.books.get(targetId);
        if (book) {
          books = [book];
          filenameSlug = `${scope}-${book.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`;
        }
      } else {
        books = await db.books.toArray();
      }

      const bookIds = new Set(books.map((b) => b.id));
      // Books scope strips source-device projectIds so recipients keep clean local projects
      books = books.map((b) => ({ ...b, projectIds: [] }));
      charts = await db.charts.filter((c) => c.bookId != null && bookIds.has(c.bookId)).toArray();

      // Books scope strips projectIds; keep pdfId only if not a book chart (book charts resolve via bookId)
      charts = charts.map((c) => ({ ...c, pdfId: undefined, projectIds: [] }));

      const songIds = new Set(charts.map((c) => c.songId));
      if (songIds.size > 0) {
        songs = await db.songs.where('id').anyOf(Array.from(songIds)).toArray();
      }

      if (includeBlobs && bookIds.size > 0) {
        pdfFiles = await db.pdfFiles
          .filter((p) => p.bookId != null && bookIds.has(p.bookId))
          .toArray();
        pdfFiles = pdfFiles.map((p) => ({ ...p, projectIds: [] }));
      } else {
        pdfFiles = [];
      }
    }

    const bundleKind: BundleKind =
      scope === 'full'
        ? 'full-backup'
        : scope === 'books'
          ? 'books'
          : scope === 'project'
            ? 'project'
            : 'setlist-sync';

    const bundleLabel: string =
      scope === 'full'
        ? 'Full Library'
        : scope === 'project'
          ? (projects[0]?.name ?? 'Project')
          : scope === 'setlist'
            ? (setlists[0]?.name ?? 'Setlist')
            : books.length === 1
              ? books[0].title
              : books.length > 1
                ? `${books[0].title} + ${books.length - 1} more`
                : 'Books';

    const rawBundle: PortableBundleV1 = {
      schemaVersion: 1,
      exportedAt: Date.now(),
      scope,
      bundleKind,
      bundleLabel,
      includesPdfBlobs: includeBlobs && pdfFiles.length > 0,
      books,
      pdfFiles,
      songs,
      charts,
      projects,
      setlists,
      audioTracks,
      annotations,
      ...(settings ? { settings } : {}),
    };

    const bundle = PortableBundleV1Schema.parse(rawBundle);
    trace.event('prepare', 'ok');
    phase = 'result';

    const dateStr = new Date().toISOString().slice(0, 10);
    const baseFilename =
      scope === 'setlist' && setlists[0] && asGigbundleZip
        ? `${sanitizeExportSlug(setlists[0].name)}-sync`
        : `hipfolio-${filenameSlug}-${dateStr}`;

    if (!includeBlobs && !asGigbundleZip) {
      const jsonString = JSON.stringify(bundle, null, 2);
      const blob = new Blob([jsonString], { type: 'application/json' });
      trace.event('result', 'ok', { bytes: blob.size });
      return {
        filename: `${baseFilename}.json`,
        mimeType: 'application/json',
        data: jsonString,
        blob,
      };
    }

    // Stream manifest.json (DEFLATE) + OPFS blobs (STORE) into .gigbundle ZIP
    const blobIds = includeBlobs
      ? [...pdfFiles.map((pdf) => pdf.id), ...audioTracks.map((track) => track.id)]
      : [];

    const uniqueIds = Array.from(new Set(blobIds));
    const entries: ZipBlobEntry[] = [];
    phase = 'blob-read';
    if (uniqueIds.length) trace.event('blob-read', 'started', { count: uniqueIds.length });
    for (let i = 0; i < uniqueIds.length; i++) {
      const id = uniqueIds[i];
      if (uniqueIds.length > 1) {
        onProgress?.(`Preparing file ${i + 1} of ${uniqueIds.length}…`);
      }
      const b = await blobStore.getBlob(id);
      if (b) {
        entries.push({ path: `blobs/${id}.bin`, blob: b });
      }
    }

    if (uniqueIds.length) trace.event('blob-read', 'ok', { count: entries.length });
    phase = 'result';
    const manifestJson = JSON.stringify(bundle, null, 2);
    const blob = await buildZipOffThread(manifestJson, entries, onProgress, trace);
    const dataBytes =
      typeof Worker === 'undefined' ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(0);

    trace.event('result', 'ok', { bytes: blob.size });
    return {
      filename: `${baseFilename}.gigbundle`,
      mimeType: 'application/octet-stream',
      blob,
      data: dataBytes,
    };
  } catch (error) {
    if (phase !== 'result') trace.event(phase, 'error', { code: transferErrorCode(error) });
    trace.event('result', 'error', { code: transferErrorCode(error) });
    throw error;
  } finally {
    await releaseWakeLock?.();
  }
}

export interface CompactSetlistPacketParams {
  setlistId: string;
  instrument: InstrumentTransposition;
  db?: HipFolioDb;
  blobStore?: BlobStore;
  onProgress?: (message: string) => void;
  trace?: TransferTrace;
}

/**
 * Exports a self-contained, compact HipFolio `.gigbundle` (`bundleKind: 'setlist-packet'`)
 * for a single setlist in a specific horn transposition:
 * - Extracts ONLY the PDF pages needed for this gig into a single compact flattened PDF
 *   (`kind: 'flattened-setlist'`, `ownerSetlistId: setlist.id`, `writtenFor: instrument`).
 * - Preserves live transposable `irealb://` Chord Charts as native HipFolio chord charts.
 * - Preserves all section headers, placeholders, keys, tempos, composers, and gig notes.
 */
export async function exportCompactSetlistPacket({
  setlistId,
  instrument,
  db = defaultDb,
  blobStore = defaultBlobStore,
  onProgress,
  trace = startTransferTrace('export', 'service'),
}: CompactSetlistPacketParams): Promise<ExportBundleResult> {
  trace.event('prepare', 'started');
  let phase: 'prepare' | 'blob-read' | 'result' = 'prepare';
  const releaseWakeLock = await acquireTransferWakeLock();
  try {
    const setlist = await db.setlists.get(setlistId);
    if (!setlist) {
      throw new Error(`Setlist not found: ${setlistId}`);
    }

    onProgress?.('Analyzing setlist charts…');
    const [allCharts, allSongs, allBooks, allPdfFiles] = await Promise.all([
      db.charts.toArray(),
      db.songs.toArray(),
      db.books.toArray(),
      db.pdfFiles.toArray(),
    ]);

    const plan = previewSetlistExportPlan({
      setlist,
      instrument,
      charts: allCharts,
      songs: allSongs,
      books: allBooks,
      pdfFiles: allPdfFiles,
    });

    const chartById = new Map<string, Chart>(allCharts.map((c) => [c.id, c]));
    const songById = new Map<string, Song>(allSongs.map((s) => [s.id, s]));
    const pdfById = new Map<string, PdfFile>(allPdfFiles.map((p) => [p.id, p]));
    const planRowByItemId = new Map(plan.rows.map((r) => [r.itemId, r]));

    const sourceBlobMap = new Map<string, Blob>();
    const extractRequests: PdfPageExtractRequest[] = [];
    const pendingPacketItems: Array<{
      itemIndex: number;
      requestIndex: number;
      packetChartId: string;
      sourceChart: Chart;
      fallbackTitle: string;
      fallbackKey?: Chart['key'];
      fallbackNote?: string;
      fallbackTempo?: string;
    }> = [];

    const exportedSongsMap = new Map<string, Song>();
    const exportedCharts: Chart[] = [];
    const exportedItems: Setlist['items'] = [];

    for (const item of setlist.items) {
      if (item.kind === 'section') {
        exportedItems.push({ ...item });
        continue;
      }
      if (item.kind === 'placeholder') {
        if (item.songId) {
          const s = songById.get(item.songId);
          if (s) exportedSongsMap.set(s.id, s);
        }
        exportedItems.push({ ...item });
        continue;
      }

      const row = planRowByItemId.get(item.id);
      const resolvedChart =
        (row?.resolvedChartId ? chartById.get(row.resolvedChartId) : undefined) ??
        chartById.get(item.chartId);
      if (!resolvedChart) {
        exportedItems.push({
          id: item.id,
          kind: 'placeholder',
          title: '(Missing Chart)',
          key: item.targetKey,
          note: item.note,
          tempo: item.tempo,
        });
        continue;
      }

      const song = songById.get(resolvedChart.songId);
      if (song) exportedSongsMap.set(song.id, song);

      // Keep live chord charts as native transposable HipFolio chord charts (not rasterized!)
      if (resolvedChart.chordChart) {
        const clonedChordChart: Chart = {
          ...resolvedChart,
          bookId: undefined,
          projectIds: [],
        };
        exportedCharts.push(clonedChordChart);
        exportedItems.push({
          ...item,
          chartId: clonedChordChart.id,
        });
        continue;
      }

      // Resolve PDF file & pages for this chart (respecting the instrument-resolved PDF from previewSetlistExportPlan)
      let sourcePdf: PdfFile | undefined = row?.resolvedPdfId
        ? pdfById.get(row.resolvedPdfId)
        : undefined;
      if (!sourcePdf) {
        if (resolvedChart.bookId) {
          sourcePdf =
            allPdfFiles.find(
              (p) => p.bookId === resolvedChart.bookId && p.writtenFor === instrument,
            ) ?? allPdfFiles.find((p) => p.bookId === resolvedChart.bookId);
        } else if (resolvedChart.pdfId) {
          sourcePdf = pdfById.get(resolvedChart.pdfId);
        }
      }

      const fallbackTitle = song?.title ?? resolvedChart.label ?? 'Untitled';
      if (!sourcePdf) {
        exportedItems.push({
          id: item.id,
          kind: 'placeholder',
          songId: resolvedChart.songId,
          title: fallbackTitle,
          key: item.targetKey ?? resolvedChart.key,
          note: item.note,
          tempo: item.tempo,
        });
        continue;
      }

      const pages = resolveChartPdfPages(resolvedChart, sourcePdf, {
        targetKey: item.targetKey ?? resolvedChart.key,
        activeInstrument: instrument,
      });
      if (pages.length === 0) {
        exportedItems.push({
          id: item.id,
          kind: 'placeholder',
          songId: resolvedChart.songId,
          title: fallbackTitle,
          key: item.targetKey ?? resolvedChart.key,
          note: item.note,
          tempo: item.tempo,
        });
        continue;
      }

      if (!sourceBlobMap.has(sourcePdf.id)) {
        if (phase === 'prepare') {
          trace.event('prepare', 'ok');
          phase = 'blob-read';
          trace.event('blob-read', 'started');
        }
        const srcBlob = await blobStore.getBlob(sourcePdf.id);
        if (!srcBlob) {
          exportedItems.push({
            id: item.id,
            kind: 'placeholder',
            songId: resolvedChart.songId,
            title: fallbackTitle,
            key: item.targetKey ?? resolvedChart.key,
            note: item.note,
            tempo: item.tempo,
          });
          continue;
        }
        sourceBlobMap.set(sourcePdf.id, srcBlob);
      }

      const packetChartId = crypto.randomUUID();
      const requestIndex = extractRequests.length;
      extractRequests.push({
        pdfId: sourcePdf.id,
        filename: sourcePdf.filename,
        zeroBasedPages: pages.map((p: number) => p - 1),
      });
      const itemIndex = exportedItems.length;
      exportedItems.push({
        ...item,
        chartId: packetChartId,
      });
      pendingPacketItems.push({
        itemIndex,
        requestIndex,
        packetChartId,
        sourceChart: resolvedChart,
        fallbackTitle,
        fallbackKey: item.targetKey ?? resolvedChart.key,
        fallbackNote: item.note,
        fallbackTempo: item.tempo,
      });
    }

    if (phase === 'blob-read') trace.event('blob-read', 'ok', { count: sourceBlobMap.size });
    else trace.event('prepare', 'ok');
    phase = 'result';
    const slug = sanitizeExportSlug(setlist.name || 'setlist');
    const hornSuffix = instrument.toLowerCase();
    const pdfFiles: PdfFile[] = [];
    let compactPdfBytes: Uint8Array | null = null;
    let compactPdfId: string | null = null;

    if (extractRequests.length > 0) {
      // Run pdf-lib extraction + SHA-256 completely off the main thread in the Dedicated Worker!
      const extracted = await extractGigPagesOffThread(
        {
          title: sanitizeWinAnsi(setlist.name || 'Setlist'),
          keywords: ['hipfolio:flattened-setlist'],
          sourceBlobs: Array.from(sourceBlobMap.entries()).map(([pdfId, blob]) => ({
            pdfId,
            blob,
          })),
          requests: extractRequests,
        },
        onProgress,
        trace,
      );

      if (extracted.pageCount > 0 && extracted.pdfBytes.byteLength > 0) {
        compactPdfBytes = extracted.pdfBytes;
        compactPdfId = extracted.sha256;

        const packetPdfFile: PdfFile = PdfFileSchema.parse({
          id: compactPdfId,
          filename: `${slug}-${hornSuffix}-packet.pdf`,
          aliases: [],
          pageCount: extracted.pageCount,
          byteSize: compactPdfBytes.byteLength,
          kind: 'flattened-setlist',
          ownerSetlistId: setlist.id,
          writtenFor: instrument,
          pageAnchors: [],
          missingBookPages: [],
          projectIds: [],
          createdAt: Date.now(),
        });
        pdfFiles.push(packetPdfFile);

        for (const entry of pendingPacketItems) {
          const range = extracted.ranges[entry.requestIndex];
          if (!range) {
            exportedItems[entry.itemIndex] = {
              id: exportedItems[entry.itemIndex].id,
              kind: 'placeholder',
              songId: entry.sourceChart.songId,
              title: entry.fallbackTitle,
              key: entry.fallbackKey,
              note: entry.fallbackNote,
              tempo: entry.fallbackTempo,
            };
            continue;
          }
          const src = entry.sourceChart;
          exportedCharts.push(
            ChartSchema.parse({
              id: entry.packetChartId,
              songId: src.songId,
              pdfId: compactPdfId,
              pdfStartPage: range.startPage,
              pdfEndPage: range.endPage,
              pageCount: range.endPage - range.startPage + 1,
              writtenFor: instrument,
              key: src.key,
              label: src.label,
              tags: src.tags,
              projectIds: [],
              updatedAt: Date.now(),
            }),
          );
        }
      }
    }

    const exportedSetlist: Setlist = SetlistSchema.parse({
      id: setlist.id,
      name: setlist.name,
      items: exportedItems,
      updatedAt: Date.now(),
    });

    const bundle = PortableBundleV1Schema.parse({
      schemaVersion: 1,
      exportedAt: Date.now(),
      scope: 'setlist',
      bundleKind: 'setlist-packet',
      bundleLabel: setlist.name,
      includesPdfBlobs: compactPdfBytes != null,
      instrument,
      books: [],
      pdfFiles,
      songs: Array.from(exportedSongsMap.values()),
      charts: exportedCharts,
      projects: [],
      setlists: [exportedSetlist],
      audioTracks: [],
      annotations: [],
    });

    const manifestJson = JSON.stringify(bundle, null, 2);
    const zipEntries: ZipBlobEntry[] =
      compactPdfBytes && compactPdfId
        ? [
            {
              path: `blobs/${compactPdfId}.bin`,
              blob: new Blob([compactPdfBytes as BlobPart], { type: 'application/pdf' }),
            },
          ]
        : [];

    // Package ZIP off the main thread in the Dedicated Worker (with transparent test fallback)
    const blob = await buildZipOffThread(manifestJson, zipEntries, onProgress, trace);
    const dataBytes =
      typeof Worker === 'undefined' ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(0);

    trace.event('result', 'ok', { bytes: blob.size });
    return {
      filename: `${slug}-${hornSuffix}-packet.gigbundle`,
      mimeType: 'application/octet-stream',
      blob,
      data: dataBytes,
    };
  } catch (error) {
    if (phase !== 'result') trace.event(phase, 'error', { code: transferErrorCode(error) });
    trace.event('result', 'error', { code: transferErrorCode(error) });
    throw error;
  } finally {
    await releaseWakeLock?.();
  }
}

export interface BundleInspection {
  bundleKind: BundleKind;
  /** True only for older v1 bundles exported before explicit `bundleKind` classification existed. */
  isLegacyInferred: boolean;
  bundleLabel: string;
  scope: BundleScope;
  exportedAt: number;
  includesPdfBlobs: boolean;
  instrument?: InstrumentTransposition;
  counts: {
    projects: number;
    books: number;
    songs: number;
    charts: number;
    chordCharts: number;
    setlists: number;
    pdfFiles: number;
    audioTracks: number;
    annotations: number;
  };
  embeddedBlobCount: number;
  embeddedBlobBytes: number;
  matchedLocalPdfCount: number;
  missingLocalPdfFilenames: string[];
  primarySetlistId?: string;
  primarySetlistName?: string;
}

/**
 * Classifies a bundle's kind using explicit `bundle.bundleKind` when present,
 * falling back deterministically only for legacy v1 bundles without `bundleKind`.
 */
export function classifyBundleKind(
  bundle: PortableBundleV1,
  embeddedBlobIds: Set<string>,
): { bundleKind: BundleKind; isLegacyInferred: boolean } {
  if (bundle.bundleKind) {
    return { bundleKind: bundle.bundleKind, isLegacyInferred: false };
  }
  if (bundle.scope === 'full') {
    return { bundleKind: 'full-backup', isLegacyInferred: true };
  }
  if (bundle.scope === 'books') {
    return { bundleKind: 'books', isLegacyInferred: true };
  }
  if (bundle.scope === 'project') {
    return { bundleKind: 'project', isLegacyInferred: true };
  }
  const hasFlattenedPacketPdf = bundle.pdfFiles.some(
    (p) => p.kind === 'flattened-setlist' && embeddedBlobIds.has(p.id),
  );
  return {
    bundleKind: hasFlattenedPacketPdf ? 'setlist-packet' : 'setlist-sync',
    isLegacyInferred: true,
  };
}

/**
 * Reads the central directory and `manifest.json` of a normal ZIP without reading embedded
 * PDFs, then validates the manifest and checks local storage for referenced PDFs. A
 * validated known-size footerless ZIP stream uses the legacy streaming fallback.
 */
export async function inspectBundle(
  input: string | Uint8Array | Blob,
  params: { blobStore?: BlobStore; trace?: TransferTrace } = {},
): Promise<BundleInspection> {
  const targetBlobStore = params.blobStore ?? defaultBlobStore;
  const trace = params.trace ?? startTransferTrace('import', 'service');
  const backend = blobStoreBackend(targetBlobStore);
  const embeddedBlobIds = new Set<string>();
  let embeddedBlobBytes = 0;
  let bundle: PortableBundleV1 | null = null;
  let previewFailureFallback: TransferErrorCode = 'preview-failed';

  const inspectZipStreaming = async (source: Blob | Uint8Array): Promise<void> => {
    let manifestChunks: Uint8Array[] = [];
    let manifestFound = false;
    let streamError: Error | null = null;

    const unzipper = new Unzip();
    unzipper.register(UnzipPassThrough);
    unzipper.register(UnzipInflate);

    unzipper.onfile = (file) => {
      if (file.name === 'manifest.json') {
        manifestFound = true;
        file.ondata = (err, chunk, final) => {
          if (err) {
            streamError = streamError ?? err;
            return;
          }
          if (chunk && chunk.byteLength > 0) {
            manifestChunks.push(chunk);
          }
          if (final) {
            const bytes = concatChunks(manifestChunks);
            manifestChunks = [];
            try {
              bundle = migrateBundle(strFromU8(bytes));
            } catch (e) {
              streamError = streamError ?? (e instanceof Error ? e : new Error(String(e)));
            }
          }
        };
        file.start();
        return;
      }

      const blobMatch = /^blobs\/([a-f0-9]{64})\.bin$/i.exec(file.name);
      if (blobMatch) {
        embeddedBlobIds.add(blobMatch[1].toLowerCase());
        embeddedBlobBytes += file.originalSize ?? file.size ?? 0;
      }
      // Legacy footerless path: do not inflate binary blobs. fflate may retain skipped input.
    };

    if (source instanceof Blob) {
      await forEachBlobChunk(source, (chunk) => {
        if (streamError) throw streamError;
        unzipper.push(chunk, false);
      });
      unzipper.push(new Uint8Array(0), true);
    } else {
      for (let offset = 0; offset < source.byteLength; offset += STREAM_CHUNK_SIZE) {
        if (streamError) throw streamError;
        const end = Math.min(offset + STREAM_CHUNK_SIZE, source.byteLength);
        unzipper.push(source.subarray(offset, end), false);
      }
      unzipper.push(new Uint8Array(0), true);
    }

    if (streamError) throw streamError;
    if (!manifestFound || !bundle) {
      throw new Error('Invalid .gigbundle archive: missing or invalid manifest.json');
    }
  };

  const inspectZip = async (source: Blob | Uint8Array): Promise<void> => {
    try {
      const preview = await readBundleZipPreview(source);
      for (const id of preview.embeddedBlobIds) embeddedBlobIds.add(id);
      embeddedBlobBytes = preview.embeddedBlobBytes;
      if (!preview.manifestText) {
        throw new Error('Invalid .gigbundle archive: missing or invalid manifest.json');
      }
      bundle = migrateBundle(preview.manifestText);
    } catch (error) {
      if (!(error instanceof FooterlessZipStreamError)) throw error;
      console.warn(
        'HipFolio preview: footerless ZIP has no central directory; using the full-streaming fallback (higher memory/CPU).',
      );
      trace.event('extract-verify', 'started');
      try {
        await inspectZipStreaming(source);
        trace.event('extract-verify', 'ok');
      } catch (streamError) {
        previewFailureFallback = 'extract-verify-failed';
        trace.event('extract-verify', 'error', {
          code: transferErrorCodeOr(streamError, 'extract-verify-failed'),
        });
        throw streamError;
      }
    }
  };

  let previewStarted = false;
  const startPreview = () => {
    if (!previewStarted) {
      previewStarted = true;
      trace.event('preview', 'started');
    }
  };
  const inputBytes =
    typeof input === 'string' ? undefined : input instanceof Blob ? input.size : input.byteLength;

  try {
    if (typeof input === 'string') {
      trace.event('file-access', 'started');
      trace.event('file-access', 'ok');
      startPreview();
      bundle = migrateBundle(input);
    } else if (input instanceof Blob) {
      trace.event('file-access', 'started');
      let isZip = false;
      let text: string | null = null;
      try {
        const header = new Uint8Array(await input.slice(0, 2).arrayBuffer());
        isZip = header.length >= 2 && header[0] === 0x50 && header[1] === 0x4b;
        if (!isZip) {
          text = await input.text();
        }
        trace.event('file-access', 'ok', { bytes: input.size });
      } catch (err) {
        trace.event('file-access', 'error', {
          code: transferErrorCodeOr(err, 'file-access-failed'),
          bytes: input.size,
        });
        throw err;
      }
      startPreview();
      if (isZip) {
        await inspectZip(input);
      } else {
        bundle = migrateBundle(text ?? '');
      }
    } else {
      trace.event('file-access', 'started');
      trace.event('file-access', 'ok', { bytes: input.byteLength });
      startPreview();
      const isZip = input.length >= 2 && input[0] === 0x50 && input[1] === 0x4b;
      if (isZip) {
        await inspectZip(input);
      } else {
        bundle = migrateBundle(strFromU8(input));
      }
    }

    if (!bundle) {
      throw new Error('Could not parse HipFolio bundle manifest');
    }

    const { bundleKind, isLegacyInferred } = classifyBundleKind(bundle, embeddedBlobIds);

    const bundleLabel =
      bundle.bundleLabel ||
      (bundle.scope === 'setlist'
        ? (bundle.setlists[0]?.name ?? 'Setlist')
        : bundle.scope === 'project'
          ? (bundle.projects[0]?.name ?? 'Project')
          : bundle.scope === 'books'
            ? bundle.books.length === 1
              ? bundle.books[0].title
              : `${bundle.books.length} Books`
            : 'Full Library');

    let matchedLocalPdfCount = 0;
    const missingLocalPdfFilenames: string[] = [];
    if (bundle.pdfFiles.length > 0) {
      trace.event('blob-read', 'started', { backend });
      try {
        for (const pdf of bundle.pdfFiles) {
          if (embeddedBlobIds.has(pdf.id)) continue;
          const hasLocal = await targetBlobStore.has(pdf.id);
          if (hasLocal) {
            matchedLocalPdfCount++;
          } else {
            missingLocalPdfFilenames.push(pdf.filename);
          }
        }
      } catch (err) {
        previewFailureFallback = 'blob-read-failed';
        trace.event('blob-read', 'error', {
          code: transferErrorCodeOr(err, 'blob-read-failed'),
          backend,
        });
        throw err;
      }
      trace.event('blob-read', 'ok', {
        backend,
        count: bundle.pdfFiles.length,
      });
    }

    const chordCharts = bundle.charts.filter((c) => Boolean(c.chordChart)).length;
    const primarySetlist = bundle.setlists.length === 1 ? bundle.setlists[0] : undefined;

    const inspection: BundleInspection = {
      bundleKind,
      isLegacyInferred,
      bundleLabel,
      scope: bundle.scope,
      exportedAt: bundle.exportedAt,
      includesPdfBlobs: bundle.includesPdfBlobs ?? embeddedBlobIds.size > 0,
      instrument: bundle.instrument,
      counts: {
        projects: bundle.projects.length,
        books: bundle.books.length,
        songs: bundle.songs.length,
        charts: bundle.charts.length,
        chordCharts,
        setlists: bundle.setlists.length,
        pdfFiles: bundle.pdfFiles.length,
        audioTracks: bundle.audioTracks.length,
        annotations: bundle.annotations.length,
      },
      embeddedBlobCount: embeddedBlobIds.size,
      embeddedBlobBytes,
      matchedLocalPdfCount,
      missingLocalPdfFilenames,
      primarySetlistId: primarySetlist?.id,
      primarySetlistName: primarySetlist?.name,
    };
    trace.event('preview', 'ok', {
      bytes: embeddedBlobBytes,
      count: embeddedBlobIds.size,
      backend,
    });
    return inspection;
  } catch (error) {
    if (previewStarted) {
      trace.event('preview', 'error', {
        code: transferErrorCodeOr(error, previewFailureFallback),
        ...(inputBytes !== undefined ? { bytes: inputBytes } : {}),
        backend,
      });
    }
    throw error;
  }
}

export interface ImportBundleParams {
  db?: HipFolioDb;
  blobStore?: BlobStore;
  onProgress?: (message: string) => void;
  /** If true, overwrite existing local AppSettings with bundle.settings. Defaults to false (preserve recipient horn/theme). */
  overwriteSettings?: boolean;
  /** Optional trace shared with preview/entry UI; a service-owned trace is used when omitted. */
  trace?: TransferTrace;
  /** Trusted input name for opted-in OPFS failure context when input is not a File. */
  inputName?: string;
}

/**
 * Error raised when the restore has already committed but post-commit verification or reporting
 * failed. Callers must treat the restore as committed and must not retry it automatically.
 */
export class BundlePostCommitError extends Error {
  readonly committed = true as const;
  readonly code = 'post-commit-failed' as const;
  readonly cause: unknown;

  constructor(cause: unknown) {
    super('Import committed, but post-commit verification failed');
    this.name = 'BundlePostCommitError';
    this.cause = cause;
  }
}

export interface ImportBundleResult {
  /** Legacy combined blob count (PDFs plus legacy audio/media blobs). */
  importedBlobs: number;
  /** Legacy combined deduplicated blob count (PDFs plus legacy audio/media blobs). */
  skippedBlobs: number;
  /** PDF blobs actually written during this restore (excludes legacy audio/media). */
  writtenPdfCount?: number;
  /** PDF blobs skipped because they already existed locally (excludes legacy audio/media). */
  skippedPdfCount?: number;
  mergedEntities: number;
  /** Count of PdfFiles referenced by the bundle whose binary blobs are not currently stored on this device. */
  missingPdfCount: number;
  bundleKind: BundleKind;
  bundleLabel: string;
  primarySetlistId?: string;
  primarySetlistName?: string;
}

/**
 * Idempotently imports a `.gigbundle` ZIP or metadata `.json` file.
 *
 * - Detects ZIP (PK header) vs JSON string.
 * - Migrates manifest to V1.
 * - Extracts and stores blobs not already in `blobStore`.
 * - Merges DB records by UUID and `updatedAt >= existing.updatedAt`.
 */
export async function importBundle(
  input: string | Uint8Array | Blob,
  params: ImportBundleParams = {},
): Promise<ImportBundleResult> {
  const trace = params.trace ?? startTransferTrace('import', 'service');
  return runWithWriteActivity(async () => {
    const releaseWakeLock = await acquireTransferWakeLock();
    try {
      return await importBundleInner(input, { ...params, trace });
    } finally {
      await releaseWakeLock?.();
    }
  });
}

async function importBundleInner(
  input: string | Uint8Array | Blob,
  params: ImportBundleParams = {},
): Promise<ImportBundleResult> {
  const targetDb = params.db ?? defaultDb;
  const targetBlobStore = params.blobStore ?? defaultBlobStore;
  const { onProgress } = params;
  const trace = params.trace ?? startTransferTrace('import', 'service');
  const backend = blobStoreBackend(targetBlobStore);

  let importedBlobs = 0;
  let skippedBlobs = 0;
  let writtenPdfCount = 0;
  let skippedPdfCount = 0;
  let mergedEntities = 0;
  let blobWriteStarted = false;
  let blobWritten = false;
  let streamingRestore: StreamUnzipResult | null = null;
  const metadataState: ImportMetadataTraceState = { batchesStarted: 0, batchesCommitted: 0 };

  const metadataFailureIrreversible = (): 'partial' | 'uncertain' | 'not-committed' => {
    if (metadataState.batchesCommitted > 0 || blobWritten) return 'partial';
    if (metadataState.batchesStarted > 0 || blobWriteStarted) return 'uncertain';
    return 'not-committed';
  };

  const migrateWithTrace = (raw: string | Uint8Array): PortableBundleV1 => {
    trace.event('extract-verify', 'started', { backend });
    try {
      const parsed = typeof raw === 'string' ? migrateBundle(raw) : migrateBundle(strFromU8(raw));
      trace.event('extract-verify', 'ok', { backend });
      return parsed;
    } catch (err) {
      trace.event('extract-verify', 'error', {
        code: transferErrorCodeOr(err, 'extract-verify-failed'),
        backend,
      });
      throw err;
    }
  };

  const preloadBufferingHint = async (
    source: Blob | Uint8Array,
  ): Promise<PortableBundleV1 | undefined> => {
    try {
      const preview = await readBundleZipPreview(source);
      return preview.manifestText ? migrateBundle(preview.manifestText) : undefined;
    } catch {
      // Footerless, nested-manifest and other preview limitations use the
      // provisional cap. The streaming reader still performs all acceptance.
      return undefined;
    }
  };

  const unzipWithTrace = async (source: Blob | Uint8Array) => {
    const observedStore = isNoopTransferTrace(trace)
      ? targetBlobStore
      : traceRestoreBlobs(targetBlobStore, trace, (state) => {
          if (state === 'started') blobWriteStarted = true;
          else blobWritten = true;
        });
    trace.event('extract-verify', 'started');
    try {
      const diagnosticContext: RestoreDiagnosticContext | undefined = isNoopTransferTrace(trace)
        ? undefined
        : {
            canCapture: () => trace.canCaptureStack?.() === true,
            backupFilename: () => {
              if (trace.canCaptureStack?.() !== true) return undefined;
              try {
                if (typeof params.inputName === 'string') return params.inputName;
                if (typeof File !== 'undefined' && input instanceof File) return input.name;
              } catch {
                // Input metadata is optional diagnostic context.
              }
              return undefined;
            },
          };
      const bufferingHint = await preloadBufferingHint(source);
      const unzipped = await streamUnzipBundle(
        source,
        observedStore,
        onProgress,
        diagnosticContext,
        bufferingHint,
      );
      streamingRestore = unzipped;
      trace.event('extract-verify', 'ok', {
        count: unzipped.importedBlobs + unzipped.skippedBlobs,
        writtenPdfCount: unzipped.writtenPdfCount,
        skippedPdfCount: unzipped.skippedPdfCount,
        irreversible: metadataFailureIrreversible(),
      });
      return unzipped;
    } catch (err) {
      trace.event('extract-verify', 'error', {
        code: transferErrorCodeOr(err, 'extract-verify-failed'),
        irreversible: metadataFailureIrreversible(),
      });
      throw err;
    }
  };

  let bundle: PortableBundleV1;

  if (typeof input === 'string') {
    trace.event('file-access', 'started');
    trace.event('file-access', 'ok');
    bundle = migrateWithTrace(input);
  } else if (input instanceof Blob) {
    trace.event('file-access', 'started');
    let isZip = false;
    let text: string | null = null;
    try {
      const headerBuf = await input.slice(0, 2).arrayBuffer();
      const header = new Uint8Array(headerBuf);
      isZip = header.length >= 2 && header[0] === 0x50 && header[1] === 0x4b;
      if (!isZip) {
        text = await input.text();
      }
      trace.event('file-access', 'ok', { bytes: input.size });
    } catch (err) {
      trace.event('file-access', 'error', {
        code: transferErrorCodeOr(err, 'file-access-failed'),
        bytes: input.size,
      });
      throw err;
    }

    if (isZip) {
      const unzipped = await unzipWithTrace(input);
      bundle = unzipped.bundle;
      importedBlobs = unzipped.importedBlobs;
      skippedBlobs = unzipped.skippedBlobs;
      writtenPdfCount = unzipped.writtenPdfCount;
      skippedPdfCount = unzipped.skippedPdfCount;
    } else {
      bundle = migrateWithTrace(text ?? '');
    }
  } else {
    // Uint8Array: detect ZIP magic bytes (0x50, 0x4B)
    trace.event('file-access', 'started');
    trace.event('file-access', 'ok', { bytes: input.byteLength });
    const isZip = input.length >= 2 && input[0] === 0x50 && input[1] === 0x4b;
    if (isZip) {
      const unzipped = await unzipWithTrace(input);
      bundle = unzipped.bundle;
      importedBlobs = unzipped.importedBlobs;
      skippedBlobs = unzipped.skippedBlobs;
      writtenPdfCount = unzipped.writtenPdfCount;
      skippedPdfCount = unzipped.skippedPdfCount;
    } else {
      bundle = migrateWithTrace(input);
    }
  }

  const totalRecords =
    bundle.projects.length +
    bundle.books.length +
    bundle.pdfFiles.length +
    bundle.songs.length +
    bundle.charts.length +
    bundle.setlists.length +
    bundle.audioTracks.length +
    bundle.annotations.length +
    (bundle.settings ? 1 : 0);

  onProgress?.(
    bundle.charts.length > 0
      ? `Merging ${bundle.charts.length.toLocaleString()} charts...`
      : `Merging ${totalRecords.toLocaleString()} records...`,
  );

  // Read existing metadata and compute/Zod-validate merge batches OUTSIDE the write transaction
  // so WebKit's IDBServer isn't held open across 15,000+ synchronous Zod parses, and automatically
  // recover (close + reopen + retry) if iPadOS Safari restarted IDBServer during a large OPFS unzip.
  trace.event('commit', 'started', { irreversible: metadataFailureIrreversible() });
  try {
    await runWithIdbReconnect(
      targetDb,
      async () => {
        mergedEntities = 0;
        trace.event('metadata-read', 'started');
        let existingProjects: Project[] = [];
        let existingBooks: Book[] = [];
        let existingPdfFiles: PdfFile[] = [];
        let existingSongs: Song[] = [];
        let existingCharts: Chart[] = [];
        let existingSetlists: Setlist[] = [];
        let existingAudioTracks: AudioTrack[] = [];
        let existingAnnotations: PageAnnotation[] = [];
        let existingSettings: AppSettings | undefined;
        try {
          [
            existingProjects,
            existingBooks,
            existingPdfFiles,
            existingSongs,
            existingCharts,
            existingSetlists,
            existingAudioTracks,
            existingAnnotations,
            existingSettings,
          ] = await Promise.all([
            bundle.projects.length > 0 ? targetDb.projects.toArray() : Promise.resolve([]),
            bundle.books.length > 0 ? targetDb.books.toArray() : Promise.resolve([]),
            bundle.pdfFiles.length > 0 ? targetDb.pdfFiles.toArray() : Promise.resolve([]),
            bundle.songs.length > 0 ? targetDb.songs.toArray() : Promise.resolve([]),
            bundle.charts.length > 0 ? targetDb.charts.toArray() : Promise.resolve([]),
            bundle.setlists.length > 0 ? targetDb.setlists.toArray() : Promise.resolve([]),
            bundle.audioTracks.length > 0 ? targetDb.audioTracks.toArray() : Promise.resolve([]),
            bundle.annotations.length > 0 ? targetDb.annotations.toArray() : Promise.resolve([]),
            bundle.settings ? targetDb.settings.get('app') : Promise.resolve(undefined),
          ]);
          trace.event('metadata-read', 'ok', {
            count:
              existingProjects.length +
              existingBooks.length +
              existingPdfFiles.length +
              existingSongs.length +
              existingCharts.length +
              existingSetlists.length +
              existingAudioTracks.length +
              existingAnnotations.length +
              (existingSettings ? 1 : 0),
          });
        } catch (err) {
          trace.event('metadata-read', 'error', {
            code: transferErrorCodeOr(err, 'metadata-failed'),
            irreversible: metadataFailureIrreversible(),
          });
          throw err;
        }

        const projectMap = new Map(existingProjects.map((p) => [p.id, p]));
        const projectsToPut: Project[] = [];
        for (const proj of bundle.projects) {
          const existing = projectMap.get(proj.id);
          if (!existing || (proj.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
            const validated = ProjectSchema.parse(proj);
            projectMap.set(validated.id, validated);
            projectsToPut.push(validated);
            mergedEntities++;
          }
        }

        const bookMap = new Map(existingBooks.map((b) => [b.id, b]));
        const booksToPut: Book[] = [];
        for (const book of bundle.books) {
          const existing = bookMap.get(book.id);
          if (!existing) {
            const validated = BookSchema.parse(book);
            bookMap.set(validated.id, validated);
            booksToPut.push(validated);
            mergedEntities++;
          } else {
            const mergedProjectIds = Array.from(
              new Set([...(existing.projectIds ?? []), ...(book.projectIds ?? [])]),
            );
            if (book.updatedAt >= existing.updatedAt) {
              const validated = BookSchema.parse({
                ...book,
                projectIds: mergedProjectIds,
              });
              bookMap.set(validated.id, validated);
              booksToPut.push(validated);
              mergedEntities++;
            } else if (mergedProjectIds.length > (existing.projectIds ?? []).length) {
              const validated = BookSchema.parse({
                ...existing,
                projectIds: mergedProjectIds,
              });
              bookMap.set(validated.id, validated);
              booksToPut.push(validated);
            }
          }
        }

        const pdfMap = new Map(existingPdfFiles.map((p) => [p.id, p]));
        const pdfFilesToPut: PdfFile[] = [];
        for (const pdf of bundle.pdfFiles) {
          const existing = pdfMap.get(pdf.id);
          if (!existing) {
            const validated = PdfFileSchema.parse(pdf);
            pdfMap.set(validated.id, validated);
            pdfFilesToPut.push(validated);
            mergedEntities++;
          } else {
            const aliases = Array.from(new Set([...existing.aliases, ...pdf.aliases]));
            const projectIds = Array.from(new Set([...existing.projectIds, ...pdf.projectIds]));
            // Adopt incoming calibration (pageAnchors & missingBookPages) when incoming has a strictly
            // newer updatedAt; otherwise preserve recipient's existing calibration (backfilling if empty).
            const incomingCalibrationNewer = (pdf.updatedAt ?? 0) > (existing.updatedAt ?? 0);
            const pageAnchors = incomingCalibrationNewer
              ? pdf.pageAnchors
              : existing.pageAnchors && existing.pageAnchors.length > 0
                ? existing.pageAnchors
                : pdf.pageAnchors;
            const missingBookPages = incomingCalibrationNewer
              ? pdf.missingBookPages
              : existing.missingBookPages && existing.missingBookPages.length > 0
                ? existing.missingBookPages
                : pdf.missingBookPages;
            const mergedUpdatedAt =
              Math.max(existing.updatedAt ?? 0, pdf.updatedAt ?? 0) || undefined;
            const updated: PdfFile = PdfFileSchema.parse({
              ...pdf,
              ...existing,
              aliases,
              projectIds,
              pageAnchors,
              missingBookPages,
              ...(mergedUpdatedAt !== undefined ? { updatedAt: mergedUpdatedAt } : {}),
            });
            pdfMap.set(updated.id, updated);
            pdfFilesToPut.push(updated);
            mergedEntities++;
          }
        }

        // Cross-device Song dedup: match by id first, then fall back to normalizedTitle
        const songMap = new Map(existingSongs.map((s) => [s.id, s]));
        const songByNormTitle = new Map<string, Song>();
        for (const s of existingSongs) {
          const norm = s.normalizedTitle || normalizeTitle(s.title);
          if (norm && !songByNormTitle.has(norm)) {
            songByNormTitle.set(norm, s);
          }
        }
        const songIdRemap = new Map<string, string>();
        const songsToPutMap = new Map<string, Song>();

        for (const song of bundle.songs) {
          const norm = song.normalizedTitle || normalizeTitle(song.title);
          let existing = songMap.get(song.id);
          let matchedByTitle = false;

          if (!existing && norm) {
            const byTitle = songByNormTitle.get(norm);
            if (byTitle) {
              existing = byTitle;
              matchedByTitle = true;
              songIdRemap.set(song.id, byTitle.id);
            }
          }

          if (!existing) {
            const validated = SongSchema.parse(song);
            songMap.set(validated.id, validated);
            if (norm) {
              songByNormTitle.set(norm, validated);
            }
            songsToPutMap.set(validated.id, validated);
            mergedEntities++;
          } else {
            const mergedAliases = Array.from(
              new Set([
                ...(existing.aliases ?? []),
                ...(song.aliases ?? []),
                ...(matchedByTitle && song.title !== existing.title ? [song.title] : []),
              ]),
            );
            const mergedTags = Array.from(
              new Set([...(existing.tags ?? []), ...(song.tags ?? [])]),
            );
            if (song.updatedAt >= existing.updatedAt) {
              const validated = SongSchema.parse({
                ...existing,
                ...song,
                id: existing.id,
                composer: song.composer || existing.composer,
                lyricist: song.lyricist || existing.lyricist,
                year: song.year ?? existing.year,
                copyrightStatus: song.copyrightStatus ?? existing.copyrightStatus,
                aliases: mergedAliases,
                tags: mergedTags,
              });
              songMap.set(validated.id, validated);
              if (norm) {
                songByNormTitle.set(norm, validated);
              }
              songsToPutMap.set(validated.id, validated);
              mergedEntities++;
            } else {
              const needsMetadataBackfill =
                mergedAliases.length > (existing.aliases ?? []).length ||
                mergedTags.length > (existing.tags ?? []).length ||
                (!existing.composer && Boolean(song.composer)) ||
                (!existing.lyricist && Boolean(song.lyricist)) ||
                (existing.year === undefined && song.year !== undefined);
              if (needsMetadataBackfill) {
                const validated = SongSchema.parse({
                  ...existing,
                  composer: existing.composer || song.composer,
                  lyricist: existing.lyricist || song.lyricist,
                  year: existing.year ?? song.year,
                  copyrightStatus: existing.copyrightStatus ?? song.copyrightStatus,
                  aliases: mergedAliases,
                  tags: mergedTags,
                });
                songMap.set(validated.id, validated);
                if (norm) {
                  songByNormTitle.set(norm, validated);
                }
                songsToPutMap.set(validated.id, validated);
              }
            }
          }
        }

        // Cross-device Book/iReal & Standalone PDF Chart dedup + projectIds union
        const chartMap = new Map(existingCharts.map((c) => [c.id, c]));
        const bookChartKeyMap = new Map<string, Chart>();
        const standaloneChartKeyMap = new Map<string, Chart>();
        const makeBookChartKey = (c: {
          bookId: string;
          songId: string;
          bookPage?: number;
          chordChart?: { sourceFormat: string };
        }) =>
          `${c.bookId}::${c.songId}::${c.bookPage ?? 0}::${c.chordChart?.sourceFormat ?? 'pdf'}`;
        const makeStandaloneChartKey = (c: {
          songId: string;
          pdfId: string;
          writtenFor?: string;
          pdfStartPage?: number;
        }) => `${c.songId}::${c.pdfId}::${c.writtenFor ?? ''}::${c.pdfStartPage ?? 0}`;

        for (const c of existingCharts) {
          if (c.bookId) {
            bookChartKeyMap.set(
              makeBookChartKey({
                bookId: c.bookId,
                songId: c.songId,
                bookPage: c.bookPage,
                chordChart: c.chordChart,
              }),
              c,
            );
          } else if (c.pdfId) {
            standaloneChartKeyMap.set(
              makeStandaloneChartKey({
                songId: c.songId,
                pdfId: c.pdfId,
                writtenFor: c.writtenFor,
                pdfStartPage: c.pdfStartPage,
              }),
              c,
            );
          }
        }

        const chartIdRemap = new Map<string, string>();
        const chartsToPutMap = new Map<string, Chart>();

        for (const chart of bundle.charts) {
          const remappedSongId = songIdRemap.get(chart.songId) ?? chart.songId;
          let existing = chartMap.get(chart.id);

          if (!existing && chart.bookId) {
            const key = makeBookChartKey({
              bookId: chart.bookId,
              songId: remappedSongId,
              bookPage: chart.bookPage,
              chordChart: chart.chordChart,
            });
            const byBookKey = bookChartKeyMap.get(key);
            if (byBookKey) {
              existing = byBookKey;
              chartIdRemap.set(chart.id, byBookKey.id);
            }
          } else if (!existing && !chart.bookId && chart.pdfId) {
            const key = makeStandaloneChartKey({
              songId: remappedSongId,
              pdfId: chart.pdfId,
              writtenFor: chart.writtenFor,
              pdfStartPage: chart.pdfStartPage,
            });
            const byStandaloneKey = standaloneChartKeyMap.get(key);
            if (byStandaloneKey) {
              existing = byStandaloneKey;
              chartIdRemap.set(chart.id, byStandaloneKey.id);
            }
          }

          if (!existing) {
            const validated = ChartSchema.parse({
              ...chart,
              songId: remappedSongId,
            });
            chartMap.set(validated.id, validated);
            if (validated.bookId) {
              bookChartKeyMap.set(
                makeBookChartKey({
                  bookId: validated.bookId,
                  songId: validated.songId,
                  bookPage: validated.bookPage,
                  chordChart: validated.chordChart,
                }),
                validated,
              );
            } else if (validated.pdfId) {
              standaloneChartKeyMap.set(
                makeStandaloneChartKey({
                  songId: validated.songId,
                  pdfId: validated.pdfId,
                  writtenFor: validated.writtenFor,
                  pdfStartPage: validated.pdfStartPage,
                }),
                validated,
              );
            }
            chartsToPutMap.set(validated.id, validated);
            mergedEntities++;
          } else {
            const mergedProjectIds = Array.from(
              new Set([...(existing.projectIds ?? []), ...(chart.projectIds ?? [])]),
            );
            const mergedTags = Array.from(
              new Set([...(existing.tags ?? []), ...(chart.tags ?? [])]),
            );
            const supersededPdfHashes = Array.from(
              new Set([
                ...(existing.supersededPdfHashes ?? []),
                ...(chart.supersededPdfHashes ?? []),
              ]),
            );
            if (chart.updatedAt >= existing.updatedAt) {
              const updated: Chart = ChartSchema.parse({
                ...chart,
                id: existing.id,
                songId: remappedSongId,
                key: chart.key ?? existing.key,
                label: chart.label || existing.label,
                writtenFor: chart.writtenFor ?? existing.writtenFor,
                tags: mergedTags,
                projectIds: mergedProjectIds,
                supersededPdfHashes,
              });
              chartMap.set(updated.id, updated);
              if (updated.bookId) {
                bookChartKeyMap.set(
                  makeBookChartKey({
                    bookId: updated.bookId,
                    songId: updated.songId,
                    bookPage: updated.bookPage,
                    chordChart: updated.chordChart,
                  }),
                  updated,
                );
              }
              chartsToPutMap.set(updated.id, updated);
              mergedEntities++;
            } else {
              const needsChartBackfill =
                mergedProjectIds.length > (existing.projectIds ?? []).length ||
                mergedTags.length > (existing.tags ?? []).length ||
                supersededPdfHashes.length > (existing.supersededPdfHashes ?? []).length ||
                (!existing.key && Boolean(chart.key)) ||
                (!existing.label && Boolean(chart.label)) ||
                (!existing.writtenFor && Boolean(chart.writtenFor));
              if (needsChartBackfill) {
                const updated: Chart = ChartSchema.parse({
                  ...existing,
                  key: existing.key ?? chart.key,
                  label: existing.label || chart.label,
                  writtenFor: existing.writtenFor ?? chart.writtenFor,
                  tags: mergedTags,
                  projectIds: mergedProjectIds,
                  supersededPdfHashes,
                });
                chartMap.set(updated.id, updated);
                chartsToPutMap.set(updated.id, updated);
              }
            }
          }
        }

        const setlistMap = new Map(existingSetlists.map((s) => [s.id, s]));
        const setlistsToPut: Setlist[] = [];
        for (const setlist of bundle.setlists) {
          const existing = setlistMap.get(setlist.id);
          if (!existing || setlist.updatedAt >= existing.updatedAt) {
            const remappedItems = setlist.items.map((item) => {
              if (item.kind === 'chart') {
                const remappedChartId = chartIdRemap.get(item.chartId) ?? item.chartId;
                return remappedChartId === item.chartId
                  ? item
                  : { ...item, chartId: remappedChartId };
              }
              if (item.kind === 'placeholder' && item.songId) {
                const remappedSongId = songIdRemap.get(item.songId) ?? item.songId;
                return remappedSongId === item.songId ? item : { ...item, songId: remappedSongId };
              }
              return item;
            });
            const validated = SetlistSchema.parse({
              ...setlist,
              items: remappedItems,
            });
            setlistMap.set(validated.id, validated);
            setlistsToPut.push(validated);
            mergedEntities++;
          }
        }

        const audioTrackMap = new Map(existingAudioTracks.map((t) => [t.id, t]));
        const audioTracksToPut: AudioTrack[] = [];
        for (const track of bundle.audioTracks) {
          const existing = audioTrackMap.get(track.id);
          if (!existing) {
            const remappedSongId = track.songId
              ? (songIdRemap.get(track.songId) ?? track.songId)
              : undefined;
            const remappedChartId = track.chartId
              ? (chartIdRemap.get(track.chartId) ?? track.chartId)
              : undefined;
            const validated = AudioTrackSchema.parse({
              ...track,
              ...(remappedSongId !== undefined ? { songId: remappedSongId } : {}),
              ...(remappedChartId !== undefined ? { chartId: remappedChartId } : {}),
            });
            audioTrackMap.set(validated.id, validated);
            audioTracksToPut.push(validated);
            mergedEntities++;
          }
        }

        const annotationMap = new Map(existingAnnotations.map((a) => [a.id, a]));
        const annotationsToPut: PageAnnotation[] = [];
        for (const annotation of bundle.annotations) {
          const existing = annotationMap.get(annotation.id);
          if (!existing || annotation.updatedAt >= existing.updatedAt) {
            const remappedChartId = chartIdRemap.get(annotation.chartId) ?? annotation.chartId;
            const validated = PageAnnotationSchema.parse({
              ...annotation,
              chartId: remappedChartId,
            });
            annotationMap.set(validated.id, validated);
            annotationsToPut.push(validated);
            mergedEntities++;
          }
        }

        const settingsToPut =
          bundle.settings && (!existingSettings || params?.overwriteSettings)
            ? AppSettingsSchema.parse({
                ...bundle.settings,
                id: 'app',
              })
            : null;
        if (settingsToPut) {
          mergedEntities++;
        }

        // Commit in independent 500-record chunks (each chunk is its own tiny IDB transaction)
        // so WebKit's IDBServer never buffers 15,000+ records in one uncommitted IPC transaction.
        if (projectsToPut.length > 0) {
          await chunkedBulkPut(targetDb.projects, projectsToPut, trace, metadataState);
        }
        if (booksToPut.length > 0) {
          await chunkedBulkPut(targetDb.books, booksToPut, trace, metadataState);
        }
        if (pdfFilesToPut.length > 0) {
          await chunkedBulkPut(targetDb.pdfFiles, pdfFilesToPut, trace, metadataState);
        }
        if (songsToPutMap.size > 0) {
          await chunkedBulkPut(
            targetDb.songs,
            Array.from(songsToPutMap.values()),
            trace,
            metadataState,
          );
        }
        if (chartsToPutMap.size > 0) {
          await chunkedBulkPut(
            targetDb.charts,
            Array.from(chartsToPutMap.values()),
            trace,
            metadataState,
          );
        }
        if (setlistsToPut.length > 0) {
          await chunkedBulkPut(targetDb.setlists, setlistsToPut, trace, metadataState);
        }
        if (audioTracksToPut.length > 0) {
          await chunkedBulkPut(targetDb.audioTracks, audioTracksToPut, trace, metadataState);
        }
        if (annotationsToPut.length > 0) {
          await chunkedBulkPut(targetDb.annotations, annotationsToPut, trace, metadataState);
        }
        if (settingsToPut) {
          metadataState.batchesStarted++;
          const enteringFirstBatch = metadataState.batchesStarted === 1;
          trace.event(
            'metadata-batch',
            'started',
            { count: 1, ...(enteringFirstBatch ? { irreversible: 'uncertain' } : {}) },
            enteringFirstBatch,
          );
          try {
            await targetDb.settings.put(settingsToPut);
          } catch (err) {
            trace.event('metadata-batch', 'error', {
              code: transferErrorCodeOr(err, 'metadata-failed'),
              count: 1,
              irreversible: metadataState.batchesCommitted > 0 ? 'partial' : 'uncertain',
            });
            throw err;
          }
          metadataState.batchesCommitted++;
          const first = metadataState.batchesCommitted === 1;
          trace.event(
            'metadata-batch',
            'ok',
            { count: 1, ...(first ? { irreversible: 'partial' } : {}) },
            first,
          );
        }
      },
      onProgress,
      trace,
    );
    trace.event('commit', 'ok', {
      irreversible: 'committed',
      count: mergedEntities,
    });
  } catch (err) {
    trace.event('commit', 'error', {
      code: transferErrorCodeOr(err, 'metadata-failed'),
      irreversible: metadataFailureIrreversible(),
    });
    throw err;
  }

  trace.event('post-commit', 'started', { irreversible: 'committed' });
  try {
    // Check whether any imported PdfFile references are missing binary blobs locally.
    // verifiedBlobSizes contains a fresh candidate proof or a successful
    // hash-checked write, never presence alone. Other present/attempted ZIP
    // candidates need proof too: denied cleanup can leave a partial namesake.
    let missingPdfCount = 0;
    const postCommitBlobPresent = async (pdf: PdfFile, present: boolean): Promise<boolean> => {
      const hash = pdf.id.toLowerCase();
      if (streamingRestore?.verifiedBlobSizes.has(hash)) return true;
      if (
        streamingRestore?.hasBinaryEntries &&
        (present || streamingRestore.attemptedBlobHashes.has(hash))
      ) {
        const provenSize = await proveExistingBlob(targetBlobStore, hash);
        if (provenSize === null) return false;
        streamingRestore.verifiedBlobSizes.set(hash, provenSize);
        return true;
      }
      // JSON/metadata-only references retain their legacy presence rules.
      return present;
    };
    trace.event('blob-read', 'started', { backend, irreversible: 'committed' });
    try {
      try {
        const presentHashes = new Set(
          (await targetBlobStore.listHashes()).map((h) => h.toLowerCase()),
        );
        for (const pdf of bundle.pdfFiles) {
          if (!(await postCommitBlobPresent(pdf, presentHashes.has(pdf.id.toLowerCase())))) {
            missingPdfCount++;
          }
        }
      } catch {
        for (const pdf of bundle.pdfFiles) {
          const present = await targetBlobStore.has(pdf.id);
          if (!(await postCommitBlobPresent(pdf, present))) {
            missingPdfCount++;
          }
        }
      }
      trace.event('blob-read', 'ok', {
        backend,
        count: bundle.pdfFiles.length,
        irreversible: 'committed',
      });
    } catch (err) {
      trace.event('blob-read', 'error', {
        code: transferErrorCodeOr(err, 'blob-read-failed'),
        backend,
        irreversible: 'committed',
      });
      throw err;
    }

    onProgress?.('Import complete!');

    const { bundleKind } = classifyBundleKind(bundle, new Set(bundle.pdfFiles.map((p) => p.id)));
    const bundleLabel =
      bundle.bundleLabel ||
      (bundle.scope === 'setlist'
        ? (bundle.setlists[0]?.name ?? 'Setlist')
        : bundle.scope === 'project'
          ? (bundle.projects[0]?.name ?? 'Project')
          : bundle.scope === 'books'
            ? `${bundle.books.length} Books`
            : 'Full Library');
    const primarySetlist = bundle.setlists.length === 1 ? bundle.setlists[0] : undefined;

    const result: ImportBundleResult = {
      importedBlobs,
      skippedBlobs,
      writtenPdfCount,
      skippedPdfCount,
      mergedEntities,
      missingPdfCount,
      bundleKind,
      bundleLabel,
      primarySetlistId: primarySetlist?.id,
      primarySetlistName: primarySetlist?.name,
    };
    trace.event('post-commit', 'ok', {
      irreversible: 'committed',
      count: missingPdfCount,
      writtenPdfCount,
      skippedPdfCount,
    });
    return result;
  } catch (err) {
    trace.event('post-commit', 'error', {
      code: transferErrorCodeOr(err, 'post-commit-failed'),
      irreversible: 'committed',
    });
    throw new BundlePostCommitError(err);
  }
}
