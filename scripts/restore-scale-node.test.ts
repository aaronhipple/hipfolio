// @vitest-environment node
/**
 * Opt-in supplement for hosts where the real Chromium OPFS scale run is blocked
 * by the browser storage quota. This is NOT browser qualification: it exercises
 * the real archive parser/extraction and restore coordinator against a bounded,
 * mostly-sparse in-memory virtual OPFS sink and fake-indexeddb.
 */
import { closeSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExperimentalRestore } from '../src/services/restore/resumableRestore';
import { createDb, type HipFolioDb, libraryBank } from '../src/storage/db';

const hydrateAppState = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/state/appState', () => ({ hydrateAppState }));

const EXPECTED = {
  archiveBytes: 1_411_630_515,
  pdfCount: 474,
  projects: 4,
  books: 18,
  pdfFiles: 474,
  songs: 4_096,
  charts: 7_287,
  setlists: 3,
  metadataRecords: 11_882,
} as const;

const USER_METADATA_TABLES = [
  'projects',
  'books',
  'pdfFiles',
  'songs',
  'charts',
  'setlists',
  'audioTracks',
  'annotations',
] as const;

interface Segment {
  offset: number;
  bytes: Buffer;
}

interface VirtualFile {
  size: number;
  segments: Segment[];
}

interface FileSlice {
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface VirtualFileHandle {
  createWritable(): Promise<VirtualWriter>;
  getFile(): Promise<FileSlice>;
}

interface VirtualWriter {
  write(command: { type: 'write'; position: number; data: Uint8Array }): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface DirectoryHandleLike {
  entries(): AsyncGenerator<[string, { kind: 'file' }], void, unknown>;
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<
    VirtualFileHandle & {
      name: string;
    }
  >;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

function serialLocks(): Pick<LockManager, 'request'> {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, _options: LockOptions, callback: () => Promise<T>): Promise<T> {
      const result = (queues.get(name) ?? Promise.resolve()).then(callback);
      queues.set(
        name,
        result.catch(() => undefined),
      );
      return result;
    },
  } as Pick<LockManager, 'request'>;
}

function makeVirtualOpfs(options: { failOnOpen?: number } = {}) {
  const directories = new Map<string, Map<string, VirtualFile>>();
  const zero = Buffer.alloc(512 * 1024);
  const stats = {
    opens: 0,
    activeWriters: 0,
    peakActiveWriters: 0,
    writeCalls: 0,
    writtenLogicalBytes: 0,
    maxWriteChunkBytes: 0,
    failedWrites: 0,
    abortedWriters: 0,
  };
  let failedOnce = false;

  function fileSlice(file: VirtualFile): FileSlice {
    return {
      size: file.size,
      async arrayBuffer() {
        const buffer = new Uint8Array(file.size);
        for (const segment of file.segments) {
          buffer.set(segment.bytes, segment.offset);
        }
        return buffer.buffer;
      },
      // The proof path slices first; expose a lazy slice view that only materializes
      // the requested bounded range instead of the whole 3 MB object.
      slice(start = 0, end = file.size) {
        const from = Math.max(0, Math.min(file.size, Math.trunc(start)));
        const to = Math.max(from, Math.min(file.size, Math.trunc(end)));
        return {
          size: to - from,
          async arrayBuffer() {
            const out = new Uint8Array(to - from);
            for (const segment of file.segments) {
              const segStart = segment.offset;
              const segEnd = segment.offset + segment.bytes.byteLength;
              const overlapStart = Math.max(from, segStart);
              const overlapEnd = Math.min(to, segEnd);
              if (overlapEnd <= overlapStart) continue;
              out.set(
                segment.bytes.subarray(overlapStart - segStart, overlapEnd - segStart),
                overlapStart - from,
              );
            }
            return out.buffer;
          },
        } as FileSlice;
      },
    } as FileSlice;
  }

  function directory(name: string): Map<string, VirtualFile> {
    let dir = directories.get(name);
    if (!dir) {
      dir = new Map();
      directories.set(name, dir);
    }
    return dir;
  }

  const root: DirectoryHandleLike = {
    async *entries() {
      for (const [name, dir] of directories) {
        if (dir.size > 0) yield [name, { kind: 'file' }];
      }
    },
    async getDirectoryHandle(name, opts) {
      if (!directories.has(name)) {
        if (!opts?.create) throw new DOMException('', 'NotFoundError');
        directories.set(name, new Map());
      }
      return root;
    },
    async getFileHandle() {
      throw new Error('Root getFileHandle is not used');
    },
    async removeEntry(name) {
      directories.delete(name);
    },
  };

  function directoryHandle(name: string, dir: Map<string, VirtualFile>): DirectoryHandleLike {
    return {
      async *entries() {
        for (const [fileName] of dir) yield [fileName, { kind: 'file' }];
        void name;
      },
      async getDirectoryHandle() {
        return root;
      },
      async getFileHandle(fileName, opts) {
        if (!dir.has(fileName)) {
          if (!opts?.create) throw new DOMException('', 'NotFoundError');
          dir.set(fileName, { size: 0, segments: [] });
        }
        const handle = {
          name: fileName,
          async createWritable() {
            const openNumber = ++stats.opens;
            stats.activeWriters++;
            stats.peakActiveWriters = Math.max(stats.peakActiveWriters, stats.activeWriters);
            let offset = 0;
            const segments: Segment[] = [];
            let closed = false;
            const failInjected =
              options.failOnOpen === openNumber && !failedOnce
                ? () => {
                    failedOnce = true;
                    stats.failedWrites++;
                    throw new DOMException(
                      'Injected synthetic bounded sink failure',
                      'UnknownError',
                    );
                  }
                : undefined;
            const checkOpen = () => {
              if (closed) throw new DOMException('Writer is closed', 'InvalidStateError');
            };
            return {
              async write(command) {
                checkOpen();
                if (command.type !== 'write') throw new Error('Unsupported write command');
                if (command.position !== offset) {
                  throw new Error('Non-sequential virtual sink write');
                }
                if (command.data.byteLength > 512 * 1024) {
                  throw new Error('Virtual sink write exceeds 512 KiB bound');
                }
                stats.writeCalls++;
                stats.maxWriteChunkBytes = Math.max(
                  stats.maxWriteChunkBytes,
                  command.data.byteLength,
                );
                if (failInjected && command.position === 0) failInjected();
                const bytes = Buffer.from(
                  command.data.buffer,
                  command.data.byteOffset,
                  command.data.byteLength,
                );
                const allZero =
                  bytes.byteLength <= zero.byteLength &&
                  bytes.equals(zero.subarray(0, bytes.byteLength));
                if (!allZero) {
                  let first = 0;
                  while (first < bytes.byteLength && bytes[first] === 0) first++;
                  let last = bytes.byteLength - 1;
                  while (last > first && bytes[last] === 0) last--;
                  segments.push({
                    offset: offset + first,
                    bytes: Buffer.from(bytes.subarray(first, last + 1)),
                  });
                }
                offset += command.data.byteLength;
                stats.writtenLogicalBytes += command.data.byteLength;
              },
              async close() {
                checkOpen();
                closed = true;
                stats.activeWriters--;
                dir.set(fileName, { size: offset, segments });
              },
              async abort() {
                if (closed) return;
                closed = true;
                stats.activeWriters--;
                stats.abortedWriters++;
                dir.delete(fileName);
              },
            };
          },
          async getFile() {
            const file = dir.get(fileName);
            if (!file) throw new DOMException('', 'NotFoundError');
            return fileSlice(file);
          },
        };
        return handle;
      },
      async removeEntry(entryName) {
        if (!dir.delete(entryName)) throw new DOMException('', 'NotFoundError');
      },
    };
  }

  const rootHandle = {
    async *entries() {
      for (const [name] of directories) yield [name, { kind: 'file' as const }];
    },
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      if (!directories.has(name)) {
        if (!opts?.create) throw new DOMException('', 'NotFoundError');
        directories.set(name, new Map());
      }
      return directoryHandle(name, directory(name));
    },
    async getFileHandle() {
      throw new DOMException('', 'NotFoundError');
    },
    async removeEntry(name: string, opts?: { recursive?: boolean }) {
      if (opts?.recursive) {
        directories.delete(name);
        return;
      }
      if (!directories.delete(name)) throw new DOMException('', 'NotFoundError');
    },
  } as unknown as FileSystemDirectoryHandle;

  return {
    root: rootHandle,
    stats,
    snapshot() {
      const files = [...(directories.get('restore-objects')?.values() ?? [])];
      return {
        ...stats,
        restoredFiles: files.length,
        restoredLogicalBytes: files.reduce((sum, file) => sum + file.size, 0),
        restoredNonzeroBytes: files.reduce(
          (sum, file) =>
            sum + file.segments.reduce((acc, segment) => acc + segment.bytes.byteLength, 0),
          0,
        ),
        canonicalBlobsDir: directories.has('blobs'),
      };
    },
  };
}

class FsRangeFile extends Blob {
  private readonly fd: number;
  private readonly fileSize: number;
  constructor(path: string) {
    super([]);
    this.fileSize = statSync(path).size;
    this.fd = openSync(path, 'r');
  }
  override get size() {
    return this.fileSize;
  }
  override slice(start = 0, end = this.fileSize) {
    const from = Math.max(0, Math.min(this.fileSize, Math.trunc(start)));
    const to = Math.max(from, Math.min(this.fileSize, Math.trunc(end)));
    const fd = this.fd;
    return {
      size: to - from,
      async arrayBuffer() {
        const buffer = new ArrayBuffer(to - from);
        const view = new Uint8Array(buffer);
        let read = 0;
        while (read < view.byteLength) {
          const count = readSync(fd, view, read, view.byteLength - read, from + read);
          if (count <= 0) throw new DOMException('Short read', 'NotReadableError');
          read += count;
        }
        return buffer;
      },
    } as unknown as Blob;
  }
  close() {
    closeSync(this.fd);
  }
}

function userMetadataTotal(counts: Record<string, number>) {
  return USER_METADATA_TABLES.reduce((sum, name) => sum + (counts[name] ?? 0), 0);
}

async function dbSnapshot(db: HipFolioDb) {
  const control = await db.libraryControl.get('library');
  const activeBank = control?.bank === 'B' ? 'B' : 'A';
  const bank = libraryBank(db, activeBank);
  const activeCounts: Record<string, number> = {};
  for (const name of [...USER_METADATA_TABLES, 'settings', 'blobCatalog'] as const) {
    activeCounts[name] = await bank[name].count();
  }
  const catalog = await bank.blobCatalog.toArray();
  const blobCatalogKinds: Record<string, number> = {};
  for (const row of catalog) {
    const kind = String(row.kind);
    blobCatalogKinds[kind] = (blobCatalogKinds[kind] ?? 0) + 1;
  }
  const journalState = await db.restoreJournal.get('state');
  const stage = await db.restoreStage.get('stage');
  const receipts = await db.restoreReceipts.toArray();
  const objects = await db.restoreObjects.toArray();
  const objectIdsDigest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      objects
        .map((row) => row.id)
        .sort()
        .join('\n'),
    ),
  );
  const commits = await db.restoreCommits.toArray();
  return {
    activeBank,
    control: control ? { bank: control.bank, revision: control.revision } : null,
    activeCounts,
    blobCatalogKinds,
    journalPhase: journalState && 'phase' in journalState ? String(journalState.phase) : null,
    stage: stage ? { bank: stage.bank, next: stage.next, total: stage.total } : null,
    commits: commits.length,
    commitMissing: commits.reduce((sum, row) => sum + row.missing, 0),
    receipts: {
      count: receipts.length,
      written: receipts.filter((row) => row.disposition === 'written').length,
      reused: receipts.filter((row) => row.disposition === 'reused').length,
    },
    objects: {
      count: objects.length,
      ownedCount: objects.filter((row) => typeof row.ownerId === 'string').length,
      totalBytes: objects.reduce((sum, row) => sum + row.size, 0),
      verified: objects.filter((row) => row.state === 'verified').length,
      byBackend: objects.reduce<Record<string, number>>((acc, row) => {
        acc[row.backend] = (acc[row.backend] ?? 0) + 1;
        return acc;
      }, {}),
    },
    objectIdsDigest: [...new Uint8Array(objectIdsDigest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(''),
  };
}

const cleanupDbs: HipFolioDb[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of cleanupDbs.splice(0)) await db.delete();
});

describe('synthetic restore scale on real archive and coordinator path (not browser qualification)', () => {
  it('completes ~1.41 GB / 474 PDF / ~12k metadata with bounded sparse sink, interruption and reuse', async () => {
    const archivePath = process.env.RESTORE_SCALE_ARCHIVE;
    if (!archivePath) {
      throw new Error(
        'Set RESTORE_SCALE_ARCHIVE to a fixture generated by ' +
          'scripts/generate-restore-scale-fixture.mjs',
      );
    }
    const archiveBytes = statSync(archivePath).size;
    expect(archiveBytes).toBe(Number(process.env.RESTORE_SCALE_BYTES ?? EXPECTED.archiveBytes));
    const db = createDb(`restore-scale-node-${crypto.randomUUID()}`);
    cleanupDbs.push(db);
    const fs = makeVirtualOpfs({ failOnOpen: 6 });
    const options = {
      db,
      locks: serialLocks(),
      getOpfsRoot: async () => fs.root,
      backoffsMs: [0, 0, 0] as const,
      random: () => 0.5,
      restoreLabMode: 'dev' as const,
    };
    const file = new FsRangeFile(archivePath);
    const evidence: Record<string, unknown> = {
      schema: 'hipfolio-restore-scale-node-evidence-v1',
      synthetic: true,
      browserQualification: false,
      mode: 'real-archive-parser-extraction-and-coordinator-with-bounded-sparse-virtual-opfs-fake-indexeddb',
      archive: {
        bytes: archiveBytes,
        pdfs: EXPECTED.pdfCount,
        metadataRecords: EXPECTED.metadataRecords,
        metadataCounts: {
          projects: EXPECTED.projects,
          books: EXPECTED.books,
          pdfFiles: EXPECTED.pdfFiles,
          songs: EXPECTED.songs,
          charts: EXPECTED.charts,
          setlists: EXPECTED.setlists,
        },
      },
      bounds: {
        restoreArchiveChunkBytes: 512 * 1024,
        restoreObjectChunkBytes: 512 * 1024,
        metadataBatchMaxRows: 250,
        metadataBatchTargetBytes: 512 * 1024,
        manifestLimitBytes: 32 * 1024 * 1024,
        archiveEntryLimit: 20_000,
        watchdogMs: 15_000,
        recoveryBackoffsMs: [500, 1_500, 4_000],
        maxRecoveryEpisodesPerUnit: 2,
        maxRecoveryEpisodesPerExecution: 8,
        recoveryDeadlineMs: 20_000,
        maxRecoveryForegroundMs: 60_000,
        maxPublicationPlans: 3,
      },
      timingsMs: {},
      checkpoints: {},
      result: 'running',
    };
    const startedAt = Date.now();
    let preservePrototype: (() => void) | undefined;
    try {
      // Binary phase interrupted by one bounded sink failure on the 6th object.
      const prepareStarted = Date.now();
      const first = createExperimentalRestore(options);
      const prepared = await first.prepareExperimentalRestore(file as unknown as File);
      expect(prepared).toMatchObject({
        phase: 'prepared',
        total: EXPECTED.pdfCount,
        verified: 0,
        written: 0,
        reused: 0,
      });
      evidence.timingsMs.prepare = Date.now() - prepareStarted;
      const binaryStarted = Date.now();
      const interrupted = await first.resumeExperimentalRestore(file as unknown as File);
      expect(interrupted.phase).toBe('paused');
      expect(interrupted.written).toBeGreaterThanOrEqual(4);
      expect(interrupted.written).toBeLessThan(EXPECTED.pdfCount);
      evidence.timingsMs.binaryUntilInterrupt = Date.now() - binaryStarted;
      const afterInterrupt = await dbSnapshot(db);
      expect(afterInterrupt.journalPhase).toBe('paused');
      expect(afterInterrupt.receipts.written).toBe(interrupted.written);
      expect(afterInterrupt.objects.byBackend).toEqual({ opfs: expect.any(Number) });
      expect(fs.stats.failedWrites).toBe(1);
      const preserved = new Map(
        (await db.restoreReceipts.toArray())
          .filter((row) => row.disposition === 'written' && row.locator.kind === 'private')
          .map((row) => [row.hash, row.locator.kind === 'private' ? row.locator.objectId : '']),
      );
      expect(preserved.size).toBe(interrupted.written);
      evidence.checkpoints.binaryInterrupted = {
        statusWritten: interrupted.written,
        receipts: afterInterrupt.receipts,
        objects: afterInterrupt.objects,
        journalPhase: afterInterrupt.journalPhase,
        virtualSink: fs.snapshot(),
        activeUserMetadataRecords: userMetadataTotal(afterInterrupt.activeCounts),
      };

      // New coordinator instance resumes the same durable session.
      const resumeStarted = Date.now();
      const second = createExperimentalRestore(options);
      const ready = await second.resumeExperimentalRestore(file as unknown as File);
      expect(ready).toMatchObject({
        phase: 'objects-ready',
        total: EXPECTED.pdfCount,
        verified: EXPECTED.pdfCount,
        written: EXPECTED.pdfCount,
        reused: 0,
      });
      evidence.timingsMs.binaryResume = Date.now() - resumeStarted;
      const readySnapshot = await dbSnapshot(db);
      expect(readySnapshot.journalPhase).toBe('objects-ready');
      expect(readySnapshot.receipts).toMatchObject({
        count: EXPECTED.pdfCount,
        written: EXPECTED.pdfCount,
        reused: 0,
      });
      expect(readySnapshot.objects.count).toBe(EXPECTED.pdfCount);
      expect(readySnapshot.objects.verified).toBe(EXPECTED.pdfCount);
      expect(readySnapshot.objects.totalBytes).toBe(archiveBytes - 3_092_074 - 106_300);
      expect(readySnapshot.objects.byBackend).toEqual({ opfs: EXPECTED.pdfCount });
      expect(fs.snapshot().restoredFiles).toBe(EXPECTED.pdfCount);
      expect(fs.stats.peakActiveWriters).toBeLessThanOrEqual(1);
      expect(fs.stats.maxWriteChunkBytes).toBeLessThanOrEqual(512 * 1024);
      expect(userMetadataTotal(readySnapshot.activeCounts)).toBe(0);
      const preservedRows = await db.restoreReceipts.toArray();
      for (const [hash, objectId] of preserved) {
        const receipt = preservedRows.find((row) => row.hash === hash);
        expect(receipt?.disposition).toBe('written');
        expect(receipt?.locator).toMatchObject({ kind: 'private', objectId });
      }
      evidence.checkpoints.binariesReady = {
        receipts: readySnapshot.receipts,
        objects: readySnapshot.objects,
        objectIdsDigest: readySnapshot.objectIdsDigest,
        virtualSink: fs.snapshot(),
        preservedReceipts: preserved.size,
        activeUserMetadataRecords: userMetadataTotal(readySnapshot.activeCounts),
      };

      // Metadata phase interruption via a native IndexedDB put failure in the
      // second songsB batch (250-row batch bound). Prior batches stay durable.
      const originalPut = IDBObjectStore.prototype.put;
      let putCalls = 0;
      IDBObjectStore.prototype.put = function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (this.name === 'songsB') {
          putCalls++;
          if (putCalls >= 251) {
            IDBObjectStore.prototype.put = originalPut;
            throw new Error('Injected synthetic metadata interruption');
          }
        }
        return key === undefined
          ? originalPut.call(this, value)
          : originalPut.call(this, value, key);
      };
      preservePrototype = () => {
        IDBObjectStore.prototype.put = originalPut;
      };
      const metadataFaultStarted = Date.now();
      await expect(second.finishExperimentalRestore()).rejects.toThrow();
      preservePrototype();
      preservePrototype = undefined;
      expect(putCalls).toBe(251);
      evidence.timingsMs.metadataUntilFault = Date.now() - metadataFaultStarted;

      const interruptedMetadata = await dbSnapshot(db);
      expect(interruptedMetadata.journalPhase).toBe('objects-ready');
      expect(interruptedMetadata.activeBank).toBe('A');
      expect(interruptedMetadata.commits).toBe(0);
      expect(userMetadataTotal(interruptedMetadata.activeCounts)).toBe(0);
      expect(interruptedMetadata.stage).not.toBeNull();
      expect(interruptedMetadata.stage?.bank).toBe('B');
      expect(interruptedMetadata.stage?.next).toBeGreaterThan(0);
      expect(interruptedMetadata.stage?.next).toBeLessThan(interruptedMetadata.stage?.total ?? 0);
      const bankB = libraryBank(db, 'B');
      expect(await bankB.projects.count()).toBe(EXPECTED.projects);
      expect(await bankB.books.count()).toBe(EXPECTED.books);
      expect(await bankB.pdfFiles.count()).toBe(EXPECTED.pdfFiles);
      expect(await bankB.songs.count()).toBe(250);
      expect(await bankB.charts.count()).toBe(0);
      evidence.checkpoints.metadataInterrupted = {
        activeBank: interruptedMetadata.activeBank,
        control: interruptedMetadata.control,
        commits: interruptedMetadata.commits,
        journalPhase: interruptedMetadata.journalPhase,
        stage: interruptedMetadata.stage,
        bankBSongs: await bankB.songs.count(),
        activeUserMetadataRecords: userMetadataTotal(interruptedMetadata.activeCounts),
        receipts: interruptedMetadata.receipts,
        objects: interruptedMetadata.objects,
      };

      // Metadata resume on a fresh coordinator instance without the source file.
      const publishStarted = Date.now();
      const third = createExperimentalRestore(options);
      const published = await third.finishExperimentalRestore();
      expect(published).toMatchObject({
        phase: 'published',
        total: EXPECTED.pdfCount,
        verified: EXPECTED.pdfCount,
        written: EXPECTED.pdfCount,
        reused: 0,
        missing: 0,
      });
      evidence.timingsMs.metadataResumeAndPublish = Date.now() - publishStarted;
      const publishedSnapshot = await dbSnapshot(db);
      expect(publishedSnapshot.activeBank).toBe('B');
      expect(publishedSnapshot.journalPhase).toBe('published');
      expect(publishedSnapshot.stage).toBeNull();
      expect(publishedSnapshot.commits).toBe(1);
      expect(publishedSnapshot.commitMissing).toBe(0);
      expect(publishedSnapshot.activeCounts).toMatchObject({
        projects: EXPECTED.projects,
        books: EXPECTED.books,
        pdfFiles: EXPECTED.pdfFiles,
        songs: EXPECTED.songs,
        charts: EXPECTED.charts,
        setlists: EXPECTED.setlists,
        audioTracks: 0,
        annotations: 0,
      });
      expect(userMetadataTotal(publishedSnapshot.activeCounts)).toBe(EXPECTED.metadataRecords);
      expect(publishedSnapshot.blobCatalogKinds).toEqual({
        private: EXPECTED.pdfFiles,
      });
      expect(publishedSnapshot.objects.count).toBe(EXPECTED.pdfCount);
      expect(publishedSnapshot.objects.verified).toBe(EXPECTED.pdfCount);
      expect(publishedSnapshot.objects.ownedCount).toBe(EXPECTED.pdfCount);
      expect(fs.snapshot().restoredFiles).toBe(EXPECTED.pdfFiles);
      expect(fs.snapshot().restoredLogicalBytes).toBe(publishedSnapshot.objects.totalBytes);
      expect(fs.snapshot().restoredNonzeroBytes).toBeLessThan(10 * 1024 * 1024);
      expect(fs.snapshot().peakActiveWriters).toBeLessThanOrEqual(1);
      evidence.checkpoints.published = {
        activeBank: publishedSnapshot.activeBank,
        control: publishedSnapshot.control,
        activeCounts: publishedSnapshot.activeCounts,
        activeUserMetadataRecords: userMetadataTotal(publishedSnapshot.activeCounts),
        blobCatalogKinds: publishedSnapshot.blobCatalogKinds,
        journalPhase: publishedSnapshot.journalPhase,
        stage: publishedSnapshot.stage,
        commits: publishedSnapshot.commits,
        receipts: publishedSnapshot.receipts,
        objects: publishedSnapshot.objects,
        objectIdsDigest: publishedSnapshot.objectIdsDigest,
        virtualSink: fs.snapshot(),
      };

      // No-reset reuse: start a new session on the published library and continue
      // without the source file; all 474 selected objects are re-proven/reused.
      const reuseStarted = Date.now();
      await third.prepareExperimentalRestore(file as unknown as File);
      const reused = await third.resumeExperimentalRestore();
      expect(reused).toMatchObject({
        phase: 'objects-ready',
        total: EXPECTED.pdfCount,
        verified: EXPECTED.pdfCount,
        written: 0,
        reused: EXPECTED.pdfCount,
      });
      evidence.timingsMs.noResetReuse = Date.now() - reuseStarted;
      const reusedSnapshot = await dbSnapshot(db);
      expect(reusedSnapshot.receipts).toMatchObject({
        count: EXPECTED.pdfCount,
        written: 0,
        reused: EXPECTED.pdfCount,
      });
      expect(reusedSnapshot.objects.count).toBe(EXPECTED.pdfCount);
      expect(reusedSnapshot.objects.ownedCount).toBe(0);
      expect(reusedSnapshot.objects.verified).toBe(EXPECTED.pdfCount);
      expect(reusedSnapshot.objectIdsDigest).toBe(publishedSnapshot.objectIdsDigest);
      expect(fs.snapshot().restoredFiles).toBe(EXPECTED.pdfCount);
      expect(fs.snapshot().restoredLogicalBytes).toBe(publishedSnapshot.objects.totalBytes);
      expect(reusedSnapshot.activeCounts).toEqual(publishedSnapshot.activeCounts);
      expect(hydrateAppState).toHaveBeenCalled();
      evidence.checkpoints.noResetReuse = {
        journalPhase: reusedSnapshot.journalPhase,
        receipts: reusedSnapshot.receipts,
        objects: reusedSnapshot.objects,
        objectIdsDigest: reusedSnapshot.objectIdsDigest,
        virtualSink: fs.snapshot(),
        activeUserMetadataRecords: userMetadataTotal(reusedSnapshot.activeCounts),
      };

      await third.startOverExperimentalRestore();
      const finalSnapshot = await dbSnapshot(db);
      expect(finalSnapshot.journalPhase).toBeNull();
      expect(finalSnapshot.receipts.count).toBe(0);
      expect(finalSnapshot.objects.count).toBe(EXPECTED.pdfCount);
      expect(finalSnapshot.objectIdsDigest).toBe(publishedSnapshot.objectIdsDigest);
      expect(fs.snapshot().restoredFiles).toBe(EXPECTED.pdfCount);
      expect(finalSnapshot.activeCounts).toEqual(publishedSnapshot.activeCounts);
      evidence.checkpoints.finalAfterReuseCleanup = {
        journalPhase: finalSnapshot.journalPhase,
        receipts: finalSnapshot.receipts,
        objects: finalSnapshot.objects,
        objectIdsDigest: finalSnapshot.objectIdsDigest,
        virtualSink: fs.snapshot(),
        activeUserMetadataRecords: userMetadataTotal(finalSnapshot.activeCounts),
      };

      evidence.timingsMs.total = Date.now() - startedAt;
      evidence.result = 'passed';
    } catch (error) {
      evidence.result = 'failed';
      evidence.error =
        error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 800) : String(error);
      throw error;
    } finally {
      preservePrototype?.();
      file.close();
      const evidenceDir = join(process.cwd(), 'test-results');
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(
        join(evidenceDir, 'restore-scale-node-evidence.json'),
        `${JSON.stringify(evidence, null, 2)}\n`,
      );
      console.log(`Synthetic restore scale node evidence: ${JSON.stringify(evidence, null, 2)}`);
    }
  });
});
