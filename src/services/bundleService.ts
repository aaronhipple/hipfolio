import { type AsyncZippable, strFromU8, strToU8, type Unzipped, unzip, zip } from 'fflate';
import { PortableBundleV1Schema } from '../model/schemas';
import type {
  AppSettings,
  AudioTrack,
  Book,
  BundleScope,
  Chart,
  PageAnnotation,
  PdfFile,
  PortableBundleV1,
  Project,
  Setlist,
  Song,
} from '../model/types';
import { type BlobStore, blobStore as defaultBlobStore } from '../storage/blobStore';
import {
  db as defaultDb,
  putAnnotation,
  putAppSettings,
  putAudioTrack,
  putBook,
  putChart,
  putPdfFile,
  putProject,
  putSetlist,
  putSong,
  type StandBookDb,
} from '../storage/db';
import { sha256Hex } from '../storage/hash';

function asyncZip(data: AsyncZippable): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    zip(data, (err, out) => {
      if (err) {
        reject(err);
      } else {
        resolve(out);
      }
    });
  });
}

function asyncUnzip(data: Uint8Array): Promise<Unzipped> {
  return new Promise((resolve, reject) => {
    unzip(data, (err, unzipped) => {
      if (err) {
        reject(err);
      } else {
        resolve(unzipped);
      }
    });
  });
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
  includeBlobs: boolean;
  db?: StandBookDb;
  blobStore?: BlobStore;
}

export interface ExportBundleResult {
  filename: string;
  mimeType: string;
  data: Uint8Array | string;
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
  includeBlobs,
  db = defaultDb,
  blobStore = defaultBlobStore,
}: ExportBundleParams): Promise<ExportBundleResult> {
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
    settings = (await db.settings.toArray())[0];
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
    charts = await db.charts.filter((c) => c.projectIds.includes(targetId)).toArray();

    const chartIds = new Set(charts.map((c) => c.id));
    const songIds = new Set(charts.map((c) => c.songId));

    for (const s of setlists) {
      for (const item of s.items) {
        if (item.kind === 'placeholder' && item.songId) {
          songIds.add(item.songId);
        }
      }
    }

    if (songIds.size > 0) {
      songs = await db.songs.where('id').anyOf(Array.from(songIds)).toArray();
    }

    const pdfIds = new Set<string>();
    for (const c of charts) {
      if (c.pdfId) pdfIds.add(c.pdfId);
    }

    pdfFiles = await db.pdfFiles
      .filter((p) => p.projectIds.includes(targetId) || pdfIds.has(p.id))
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

    for (const c of charts) {
      songIds.add(c.songId);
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

    if (pdfIds.size > 0) {
      pdfFiles = await db.pdfFiles.where('id').anyOf(Array.from(pdfIds)).toArray();
    }
    if (bookIds.size > 0) {
      books = await db.books.where('id').anyOf(Array.from(bookIds)).toArray();
    }
  } else if (scope === 'books') {
    if (targetId) {
      const book = await db.books.get(targetId);
      if (book) {
        books = [book];
        filenameSlug = `${scope}-${book.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`;
      }
    } else {
      books = await db.books.toArray();
    }

    const bookIds = new Set(books.map((b) => b.id));
    charts = await db.charts.filter((c) => c.bookId != null && bookIds.has(c.bookId)).toArray();

    // Books scope contains book indexes only: strip pdfId so recipients link their own local scans
    charts = charts.map((c) => ({ ...c, pdfId: undefined }));

    const songIds = new Set(charts.map((c) => c.songId));
    if (songIds.size > 0) {
      songs = await db.songs.where('id').anyOf(Array.from(songIds)).toArray();
    }

    // Books scope contains book indexes only, never copyrighted PDF bytes
    pdfFiles = [];
  }

  const rawBundle: PortableBundleV1 = {
    schemaVersion: 1,
    exportedAt: Date.now(),
    scope,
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

  const dateStr = new Date().toISOString().slice(0, 10);
  const baseFilename = `standbook-${filenameSlug}-${dateStr}`;

  if (!includeBlobs) {
    return {
      filename: `${baseFilename}.json`,
      mimeType: 'application/json',
      data: JSON.stringify(bundle, null, 2),
    };
  }

  // Package manifest.json + OPFS blobs into .gigbundle ZIP
  const zipFiles: Record<string, Uint8Array> = {};
  zipFiles['manifest.json'] = strToU8(JSON.stringify(bundle, null, 2));

  for (const pdf of pdfFiles) {
    const bytes = await blobStore.get(pdf.id);
    if (bytes) {
      zipFiles[`blobs/${pdf.id}.bin`] = bytes;
    }
  }

  for (const track of audioTracks) {
    const bytes = await blobStore.get(track.id);
    if (bytes) {
      zipFiles[`blobs/${track.id}.bin`] = bytes;
    }
  }

  const zipped = await asyncZip(zipFiles);
  return {
    filename: `${baseFilename}.gigbundle`,
    mimeType: 'application/octet-stream',
    data: zipped,
  };
}

export interface ImportBundleParams {
  db?: StandBookDb;
  blobStore?: BlobStore;
}

export interface ImportBundleResult {
  importedBlobs: number;
  skippedBlobs: number;
  mergedEntities: number;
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
  input: string | Uint8Array,
  params: ImportBundleParams = {},
): Promise<ImportBundleResult> {
  const targetDb = params.db ?? defaultDb;
  const targetBlobStore = params.blobStore ?? defaultBlobStore;

  let importedBlobs = 0;
  let skippedBlobs = 0;
  let mergedEntities = 0;

  let bundle: PortableBundleV1;

  // Detect ZIP format (magic bytes: 0x50, 0x4B)
  const isZip =
    typeof input !== 'string' && input.length >= 2 && input[0] === 0x50 && input[1] === 0x4b;

  if (isZip) {
    const unzipped = await asyncUnzip(input as Uint8Array);

    let manifestBytes = unzipped['manifest.json'];
    if (!manifestBytes) {
      for (const k of Object.keys(unzipped)) {
        if (k === 'manifest.json' || k.endsWith('/manifest.json')) {
          manifestBytes = unzipped[k];
          break;
        }
      }
    }

    if (!manifestBytes) {
      throw new Error('Invalid .gigbundle: missing manifest.json');
    }

    const manifestText = strFromU8(manifestBytes);
    bundle = migrateBundle(manifestText);

    for (const [path, bytes] of Object.entries(unzipped)) {
      const match = path.match(/(?:^|\/)blobs\/([a-f0-9]{64})(?:\.bin)?$/i);
      if (match) {
        const hash = match[1].toLowerCase();
        const actualHash = await sha256Hex(bytes);
        if (actualHash !== hash) {
          throw new Error(
            `Blob hash mismatch for ${path}: expected ${hash}, computed ${actualHash}`,
          );
        }
        const has = await targetBlobStore.has(hash);
        if (has) {
          skippedBlobs++;
        } else {
          await targetBlobStore.put(hash, bytes);
          importedBlobs++;
        }
      }
    }
  } else {
    const text = typeof input === 'string' ? input : strFromU8(input);
    bundle = migrateBundle(text);
  }

  // Idempotently merge entities inside a single Dexie transaction
  await targetDb.transaction(
    'rw',
    [
      targetDb.projects,
      targetDb.books,
      targetDb.pdfFiles,
      targetDb.songs,
      targetDb.charts,
      targetDb.setlists,
      targetDb.audioTracks,
      targetDb.annotations,
      targetDb.settings,
    ],
    async () => {
      for (const proj of bundle.projects) {
        const existing = await targetDb.projects.get(proj.id);
        if (!existing || (proj.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
          await putProject(proj, targetDb);
          mergedEntities++;
        }
      }

      for (const book of bundle.books) {
        const existing = await targetDb.books.get(book.id);
        if (!existing || book.updatedAt >= existing.updatedAt) {
          await putBook(book, targetDb);
          mergedEntities++;
        }
      }

      for (const pdf of bundle.pdfFiles) {
        const existing = await targetDb.pdfFiles.get(pdf.id);
        if (!existing) {
          await putPdfFile(pdf, targetDb);
          mergedEntities++;
        } else {
          const aliases = Array.from(new Set([...existing.aliases, ...pdf.aliases]));
          const projectIds = Array.from(new Set([...existing.projectIds, ...pdf.projectIds]));
          const pageAnchors =
            pdf.pageAnchors && pdf.pageAnchors.length > 0 ? pdf.pageAnchors : existing.pageAnchors;
          const updated: PdfFile = {
            ...existing,
            ...pdf,
            aliases,
            projectIds,
            pageAnchors,
          };
          await putPdfFile(updated, targetDb);
          mergedEntities++;
        }
      }

      for (const song of bundle.songs) {
        const existing = await targetDb.songs.get(song.id);
        if (!existing || song.updatedAt >= existing.updatedAt) {
          await putSong(song, targetDb);
          mergedEntities++;
        }
      }

      for (const chart of bundle.charts) {
        const existing = await targetDb.charts.get(chart.id);
        if (!existing) {
          await putChart(chart, targetDb);
          mergedEntities++;
        } else if (chart.updatedAt >= existing.updatedAt) {
          const supersededPdfHashes = Array.from(
            new Set([
              ...(existing.supersededPdfHashes ?? []),
              ...(chart.supersededPdfHashes ?? []),
            ]),
          );
          const updated: Chart = {
            ...chart,
            supersededPdfHashes,
          };
          await putChart(updated, targetDb);
          mergedEntities++;
        } else {
          const combined = Array.from(
            new Set([
              ...(existing.supersededPdfHashes ?? []),
              ...(chart.supersededPdfHashes ?? []),
            ]),
          );
          if (combined.length > (existing.supersededPdfHashes ?? []).length) {
            await putChart(
              {
                ...existing,
                supersededPdfHashes: combined,
              },
              targetDb,
            );
          }
        }
      }

      for (const setlist of bundle.setlists) {
        const existing = await targetDb.setlists.get(setlist.id);
        if (!existing || setlist.updatedAt >= existing.updatedAt) {
          await putSetlist(setlist, targetDb);
          mergedEntities++;
        }
      }

      for (const track of bundle.audioTracks) {
        const existing = await targetDb.audioTracks.get(track.id);
        if (!existing) {
          await putAudioTrack(track, targetDb);
          mergedEntities++;
        }
      }

      for (const annotation of bundle.annotations) {
        const existing = await targetDb.annotations.get(annotation.id);
        if (!existing || annotation.updatedAt >= existing.updatedAt) {
          await putAnnotation(annotation, targetDb);
          mergedEntities++;
        }
      }

      if (bundle.settings) {
        await putAppSettings(bundle.settings, targetDb);
        mergedEntities++;
      }
    },
  );

  return { importedBlobs, skippedBlobs, mergedEntities };
}
