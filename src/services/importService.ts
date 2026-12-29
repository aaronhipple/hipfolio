import { parseIgbset } from '../engine/igbsetParser';
import { parseIrealInput } from '../engine/irealParser';
import { parseIrealKey } from '../engine/irealTransposer';
import { parseTextSetlist } from '../engine/textSetlistParser';
import {
  normalizeFilenameKey,
  normalizeTitle,
  stripFilenameNoise,
  titleSimilarity,
} from '../engine/titleMatch';
import {
  detectTranspositionFromPath,
  detectTranspositionFromPdfText,
} from '../engine/transpositionDetector';
import { BookSchema, ChartSchema, SongSchema } from '../model/schemas';
import type {
  Book,
  Chart,
  InstrumentTransposition,
  MusicalKey,
  PdfFile,
  Setlist,
  SetlistItem,
  Song,
} from '../model/types';
import { loadPdfJs } from '../pdf/pdfJsLoader';
import { pdfJsRenderer } from '../pdf/pdfJsRenderer';
import {
  AutoBlobStore,
  type BlobStore,
  blobStore as defaultBlobStore,
  IdbBlobStore,
  OpfsBlobStore,
} from '../storage/blobStore';
import {
  assertResetEpoch,
  db as defaultDb,
  type HipFolioDb,
  type LibraryTables,
  putChart,
  putPdfFile,
  putSetlist,
  putSong,
  readResetEpoch,
} from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { withLibrary } from '../storage/libraryRepository';
import { withBlobMutationLock } from '../storage/restoreObjectCatalog';

const pdfImportTables = ['pdfFiles', 'songs', 'charts', 'setlists'] as const;

/** Keep blob reuse/writes and their metadata publication in the same lock scope. */
async function publishPdfImport(
  db: HipFolioDb,
  blobStore: BlobStore,
  epoch: number,
  blobs: ReadonlyMap<string, Uint8Array>,
  publish: (tables: Pick<LibraryTables, (typeof pdfImportTables)[number]>) => Promise<void>,
  validateBeforeWrites?: (tables: Pick<LibraryTables, 'charts' | 'songs'>) => Promise<unknown>,
): Promise<void> {
  await withBlobMutationLock(async () => {
    await assertResetEpoch(epoch, db);
    if (validateBeforeWrites) {
      await withLibrary(db, 'r', ['charts', 'songs'], validateBeforeWrites);
    }
    for (const [hash, bytes] of blobs) {
      if (await blobStore.has(hash)) continue;
      if (blobStore instanceof AutoBlobStore) {
        const { opfsAvailable } = await blobStore.prepareForRelink(hash);
        if (opfsAvailable) await blobStore.putInOpfs(hash, bytes);
        else await blobStore.putInIdb(hash, bytes);
      } else if (blobStore instanceof OpfsBlobStore || blobStore instanceof IdbBlobStore) {
        await blobStore.putUnlocked(hash, bytes);
      } else {
        await blobStore.put(hash, bytes);
      }
    }
    await withLibrary(
      db,
      'rw',
      pdfImportTables,
      async (tables) => {
        await assertResetEpoch(epoch, db);
        await publish(tables);
      },
      [db.control],
    );
  });
}

/**
 * Extracts text from page 1 of a PDF byte array.
 * Non-fatal: returns an empty string on any error or image-only scan.
 */
export async function extractPdfFirstPageText(
  bytes: Uint8Array,
  getFirstPageText?: (bytes: Uint8Array) => Promise<string>,
): Promise<string> {
  if (getFirstPageText) {
    try {
      return await getFirstPageText(bytes);
    } catch {
      return '';
    }
  }
  try {
    const { getDocument } = await loadPdfJs();
    const base = import.meta.env?.BASE_URL ?? '/';
    const wasmUrl = `${base.endsWith('/') ? base : `${base}/`}pdfjs-wasm/`;
    const loadingTask = getDocument({
      data: bytes.slice(),
      wasmUrl,
    });
    const doc = await loadingTask.promise;
    try {
      if (doc.numPages < 1) return '';
      const page = await doc.getPage(1);
      try {
        const textContent = await page.getTextContent();
        const text = textContent.items
          .map((item) => ('str' in item ? (item.str as string) : ''))
          .join(' ');
        return text;
      } finally {
        page.cleanup?.();
      }
    } finally {
      await loadingTask.destroy();
    }
  } catch {
    return '';
  }
}

/**
 * Extracts the page count from a PDF byte array.
 * Uses `pdfjs-dist` via `pdfJsRenderer` by default, or an optional custom `getPageCount`
 * callback (e.g. fast stubs for unit tests).
 */
export async function extractPdfPageCount(
  bytes: Uint8Array,
  getPageCount?: (bytes: Uint8Array) => Promise<number>,
): Promise<number> {
  if (getPageCount) {
    return await getPageCount(bytes);
  }
  const handle = await pdfJsRenderer.openDocument(bytes);
  try {
    return handle.pageCount;
  } finally {
    await handle.dispose();
  }
}

export interface ImportIgbsetParams {
  igbsetText: string;
  igbsetFilename: string;
  pdfFiles: Array<{ name: string; bytes: Uint8Array }>;
  projectId?: string;
  setlistName?: string;
  db?: HipFolioDb;
  blobStore?: BlobStore;
  getPageCount?: (bytes: Uint8Array) => Promise<number>;
}

export interface ImportIgbsetResult {
  setlist: Setlist;
  importedPdfs: number;
  reusedPdfs: number;
  createdCharts: number;
  createdSongs: number;
  unmatchedEntries: string[];
}

/**
 * Imports an iGigBook setlist (.igbset) along with accompanying PDF files.
 *
 * - Deduplicates incoming PDFs by SHA-256 against `db.pdfFiles`.
 * - Reuses existing PDF files (and appends new filenames as aliases).
 * - Matches .igbset entries to PDFs via `normalizeFilenameKey`.
 * - Auto-groups charts under canonical Songs by `normalizeTitle(entry.title)`.
 * - Creates Charts and a Setlist, recording unmatched entries as stage placeholders.
 */
export async function importIgbsetWithPdfs({
  igbsetText,
  igbsetFilename,
  pdfFiles,
  projectId,
  setlistName,
  db = defaultDb,
  blobStore = defaultBlobStore,
  getPageCount,
}: ImportIgbsetParams): Promise<ImportIgbsetResult> {
  const epoch = await readResetEpoch(db);
  const parsedEntries = parseIgbset(igbsetText);

  let importedPdfs = 0;
  let reusedPdfs = 0;
  let createdCharts = 0;
  let createdSongs = 0;
  const unmatchedEntries: string[] = [];

  // Hash and inspect input outside the lock and metadata transaction.
  const pdfMetadata = new Map<string, { hash: string; pageCount: number }>();
  const blobs = new Map<string, Uint8Array>();
  for (const file of pdfFiles) {
    const hash = await sha256Hex(file.bytes);
    const pageCount = await extractPdfPageCount(file.bytes, getPageCount);
    pdfMetadata.set(file.name, { hash, pageCount });
    blobs.set(hash, file.bytes);
  }

  let setlist!: Setlist;
  const newSetlistId = crypto.randomUUID();
  const touchedPdfFiles = new Map<string, PdfFile>();

  await publishPdfImport(db, blobStore, epoch, blobs, async (tables) => {
    for (const file of pdfFiles) {
      const meta = pdfMetadata.get(file.name);
      if (!meta) continue;
      const { hash, pageCount } = meta;
      let existingPdf = await tables.pdfFiles.get(hash);

      if (existingPdf) {
        reusedPdfs++;
        let modified = false;
        const aliases = [...existingPdf.aliases];
        if (existingPdf.filename !== file.name && !aliases.includes(file.name)) {
          aliases.push(file.name);
          modified = true;
        }
        const projectIds = [...existingPdf.projectIds];
        if (projectId && !projectIds.includes(projectId)) {
          projectIds.push(projectId);
          modified = true;
        }
        if (modified) {
          existingPdf = {
            ...existingPdf,
            aliases,
            projectIds,
          };
          await putPdfFile(existingPdf, db);
        }
        touchedPdfFiles.set(existingPdf.id, existingPdf);
      } else {
        importedPdfs++;
        const newPdf: PdfFile = {
          id: hash,
          filename: file.name,
          aliases: [],
          pageCount,
          byteSize: file.bytes.byteLength,
          kind: 'flattened-setlist',
          ownerSetlistId: newSetlistId,
          writtenFor: 'C',
          projectIds: projectId ? [projectId] : [],
          pageAnchors: [],
          createdAt: Date.now(),
        };
        await putPdfFile(newPdf, db);
        touchedPdfFiles.set(newPdf.id, newPdf);
      }
    }

    // Cache all available PDFs for filename matching
    const allPdfFiles = await tables.pdfFiles.toArray();

    function findMatchedPdf(pdfFilename: string): PdfFile | undefined {
      const targetKey = normalizeFilenameKey(pdfFilename);
      const targetLower = pdfFilename.toLowerCase();

      // Priority 1: Exact filename match
      const exactMatch = allPdfFiles.find(
        (p) =>
          p.filename.toLowerCase() === targetLower ||
          p.aliases.some((a) => a.toLowerCase() === targetLower),
      );
      if (exactMatch) return exactMatch;

      // Priority 2: Normalized filename key match
      return allPdfFiles.find((p) => {
        if (normalizeFilenameKey(p.filename) === targetKey) return true;
        return p.aliases.some((a) => normalizeFilenameKey(a) === targetKey);
      });
    }

    // Cache existing songs and charts
    const existingSongs = await tables.songs.toArray();
    const songCache = new Map<string, Song>();
    for (const song of existingSongs) {
      songCache.set(song.normalizedTitle, song);
    }

    const existingCharts = await tables.charts.toArray();

    const setlistItems: SetlistItem[] = [];

    // Map each entry to a Song and Chart (or Placeholder)
    for (const entry of parsedEntries) {
      const normTitle = normalizeTitle(entry.title);
      let song = songCache.get(normTitle);

      if (!song) {
        song = {
          id: crypto.randomUUID(),
          title: entry.title,
          normalizedTitle: normTitle,
          aliases: entry.subtitle ? [entry.rawTitle] : [],
          tags: [],
          updatedAt: Date.now(),
        };
        await putSong(song, db);
        songCache.set(normTitle, song);
        createdSongs++;
      }

      const matchedPdf = findMatchedPdf(entry.pdfFilename);

      if (matchedPdf) {
        // Reuse existing Chart if one already exists for (songId, pdfId, pdfStartPage)
        let chart = existingCharts.find(
          (c) =>
            c.songId === song.id &&
            c.pdfId === matchedPdf.id &&
            (c.pdfStartPage ?? 1) === entry.startPage,
        );

        if (chart) {
          if (projectId && !chart.projectIds.includes(projectId)) {
            chart = {
              ...chart,
              projectIds: [...chart.projectIds, projectId],
              updatedAt: Date.now(),
            };
            await putChart(chart, db);
          }
        } else {
          chart = {
            id: crypto.randomUUID(),
            songId: song.id,
            pdfId: matchedPdf.id,
            label: entry.subtitle,
            pdfStartPage: entry.startPage,
            pageCount: entry.pageCount,
            supersededPdfHashes: [],
            projectIds: projectId ? [projectId] : [],
            tags: [],
            updatedAt: Date.now(),
          };
          await putChart(chart, db);
          existingCharts.push(chart);
          createdCharts++;
        }

        setlistItems.push({
          id: crypto.randomUUID(),
          kind: 'chart',
          chartId: chart.id,
        });
      } else {
        unmatchedEntries.push(entry.title);
        setlistItems.push({
          id: crypto.randomUUID(),
          kind: 'placeholder',
          title: entry.title,
          songId: song.id,
          note: entry.subtitle,
          ...(entry.pdfFilename
            ? {
                sourceHint: {
                  pdfFilename: entry.pdfFilename,
                  startPage: entry.startPage > 0 ? entry.startPage : 1,
                  pageCount: entry.pageCount > 0 ? entry.pageCount : 1,
                },
              }
            : {}),
        });
      }
    }

    // Build and save the Setlist
    const finalSetlistName =
      setlistName ??
      (igbsetFilename ? igbsetFilename.replace(/\.igbset$/i, '') : 'Imported Setlist');

    setlist = {
      id: newSetlistId,
      name: finalSetlistName,
      projectId,
      items: setlistItems,
      updatedAt: Date.now(),
    };
    await putSetlist(setlist, db);

    // Heal placeholders before committing, while the referenced PDFs are still in scope.
    for (const pdfFile of touchedPdfFiles.values()) {
      await resolvePlaceholdersForPdf(pdfFile, { db, projectId });
    }
  });

  return {
    setlist,
    importedPdfs,
    reusedPdfs,
    createdCharts,
    createdSongs,
    unmatchedEntries,
  };
}

/**
 * Scans all setlists for `kind: 'placeholder'` items whose `sourceHint.pdfFilename` matches
 * `pdfFile.filename` or any of `pdfFile.aliases` (via `normalizeFilenameKey`), creating or
 * reusing the canonical Song and page-sliced Chart and upgrading each placeholder in-place
 * to a real `kind: 'chart'` item.
 */
export async function resolvePlaceholdersForPdf(
  pdfFile: PdfFile,
  params?: { db?: HipFolioDb; projectId?: string },
): Promise<number> {
  const targetDb = params?.db ?? defaultDb;
  const projectId = params?.projectId;

  const pdfKeys = new Set<string>();
  const mainKey = normalizeFilenameKey(pdfFile.filename);
  if (mainKey) pdfKeys.add(mainKey);
  for (const alias of pdfFile.aliases) {
    const aliasKey = normalizeFilenameKey(alias);
    if (aliasKey) pdfKeys.add(aliasKey);
  }
  if (pdfKeys.size === 0) return 0;

  let resolvedCount = 0;

  await withLibrary(targetDb, 'rw', ['songs', 'charts', 'setlists'], async (tables) => {
    const setlists = await tables.setlists.toArray();
    const matchingSetlists = setlists.filter((sl) =>
      sl.items.some(
        (item) =>
          item.kind === 'placeholder' &&
          item.sourceHint?.pdfFilename &&
          pdfKeys.has(normalizeFilenameKey(item.sourceHint.pdfFilename)),
      ),
    );
    if (matchingSetlists.length === 0) return;

    const existingSongs = await tables.songs.toArray();
    const songCache = new Map<string, Song>();
    for (const song of existingSongs) {
      songCache.set(song.normalizedTitle, song);
    }
    const existingCharts = await tables.charts.toArray();

    for (const setlist of matchingSetlists) {
      let setlistModified = false;
      const updatedItems: SetlistItem[] = [];

      for (const item of setlist.items) {
        if (
          item.kind !== 'placeholder' ||
          !item.sourceHint?.pdfFilename ||
          !pdfKeys.has(normalizeFilenameKey(item.sourceHint.pdfFilename))
        ) {
          updatedItems.push(item);
          continue;
        }

        const { startPage, pageCount } = item.sourceHint;
        const normTitle = normalizeTitle(item.title);
        let song = songCache.get(normTitle);
        if (!song) {
          song = {
            id: crypto.randomUUID(),
            title: item.title,
            normalizedTitle: normTitle,
            aliases: [],
            tags: [],
            updatedAt: Date.now(),
          };
          await putSong(song, targetDb);
          songCache.set(normTitle, song);
        }

        const chartIdx = existingCharts.findIndex(
          (c) =>
            c.songId === song.id &&
            c.pdfId === pdfFile.id &&
            (c.pdfStartPage ?? 1) === startPage &&
            c.pageCount === pageCount,
        );
        let chart = chartIdx >= 0 ? existingCharts[chartIdx] : undefined;

        if (chart) {
          if (projectId && !chart.projectIds.includes(projectId)) {
            chart = {
              ...chart,
              projectIds: [...chart.projectIds, projectId],
              updatedAt: Date.now(),
            };
            await putChart(chart, targetDb);
            existingCharts[chartIdx] = chart;
          }
        } else {
          chart = {
            id: crypto.randomUUID(),
            songId: song.id,
            pdfId: pdfFile.id,
            ...(item.note ? { label: item.note } : {}),
            pdfStartPage: startPage,
            pageCount,
            supersededPdfHashes: [],
            projectIds: projectId ? [projectId] : [],
            tags: [],
            updatedAt: Date.now(),
          };
          await putChart(chart, targetDb);
          existingCharts.push(chart);
        }

        updatedItems.push({
          id: item.id,
          kind: 'chart',
          chartId: chart.id,
          ...(item.key ? { targetKey: item.key } : {}),
          ...(item.tempo ? { tempo: item.tempo } : {}),
          ...(item.note ? { note: item.note } : {}),
        });
        setlistModified = true;
        resolvedCount++;
      }

      if (setlistModified) {
        await putSetlist(
          {
            ...setlist,
            items: updatedItems,
            updatedAt: Date.now(),
          },
          targetDb,
        );
      }
    }
  });

  return resolvedCount;
}

export type LoosePdfTranspositionChoice = InstrumentTransposition | 'edition';

export interface ProjectBookDiffCandidate {
  existingChartId: string;
  existingPdfId: string;
  existingTitle: string;
  similarity: number;
}

export interface ProjectBookDiffEntry {
  filename: string;
  hash: string;
  status: 'unchanged' | 'stale' | 'updated' | 'new';
  candidate?: ProjectBookDiffCandidate;
  existingChartId?: string;
  existingTitle?: string;
  similarity?: number;
  file: { name: string; bytes: Uint8Array; relativePath?: string };
  cleanTitle?: string;
  transposition?: LoosePdfTranspositionChoice;
  detectedBy?: 'batch' | 'folder' | 'filename' | 'pdf-text' | 'fallback';
  matchedExistingSongId?: string;
}

export type ProjectBookImportItem = ProjectBookDiffEntry;

export interface ProjectBookDiffPlan {
  entries: ProjectBookDiffEntry[];
  summary: {
    unchanged: number;
    stale: number;
    updated: number;
    new: number;
  };
}

export interface AnalyzeProjectBookImportParams {
  files: Array<{ name: string; bytes: Uint8Array; relativePath?: string }>;
  projectId: string;
  defaultTransposition?: 'auto' | InstrumentTransposition;
  db?: HipFolioDb;
  getFirstPageText?: (bytes: Uint8Array) => Promise<string>;
}

function recordProjectBookHash(seen: Set<string>, hash: string, filename: string): void {
  if (seen.has(hash)) {
    throw new Error(`Duplicate PDF in this batch: "${filename}". Select one copy and try again.`);
  }
  seen.add(hash);
}

/**
 * Analyzes incoming PDF files dropped into a Project, classifying each file into:
 * - `unchanged`: exact SHA-256 match in `db.pdfFiles`
 * - `stale`: SHA-256 found in an existing chart's `supersededPdfHashes`
 * - `updated`: fuzzy match (similarity >= 0.72 or exact normalized title) against an existing standalone chart in the project
 * - `new`: no match found
 */
export async function analyzeProjectBookImport({
  files,
  projectId,
  defaultTransposition = 'auto',
  db = defaultDb,
  getFirstPageText,
}: AnalyzeProjectBookImportParams): Promise<ProjectBookDiffPlan> {
  const entries: ProjectBookDiffEntry[] = [];
  const summary = { unchanged: 0, stale: 0, updated: 0, new: 0 };
  const hashes: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const hash = await sha256Hex(file.bytes);
    recordProjectBookHash(seen, hash, file.relativePath || file.name);
    hashes.push(hash);
  }

  const [allCharts, allSongs, existingPdfs] = await withLibrary(
    db,
    'r',
    ['charts', 'songs', 'pdfFiles'],
    ({ charts, songs, pdfFiles }) =>
      Promise.all([charts.toArray(), songs.toArray(), pdfFiles.bulkGet(hashes)]),
  );
  const songMap = new Map(allSongs.map((s) => [s.id, s]));

  const projectStandaloneCharts = allCharts.filter(
    (c) => c.projectIds.includes(projectId) && c.pdfId && !c.bookId,
  );

  // Build a set of stale hashes from supersededPdfHashes
  const staleHashSet = new Set<string>();
  for (const c of allCharts) {
    if (c.supersededPdfHashes) {
      for (const h of c.supersededPdfHashes) {
        staleHashSet.add(h);
      }
    }
  }

  for (const [index, file] of files.entries()) {
    const hash = hashes[index];

    // Multi-signal transposition detection
    const pathResult = detectTranspositionFromPath(file.relativePath || file.name);
    let detectedTransposition: LoosePdfTranspositionChoice | null = null;
    let detectedBy: 'batch' | 'folder' | 'filename' | 'pdf-text' | 'fallback' | undefined;
    const cleanTitle = pathResult.cleanTitle || stripFilenameNoise(file.name);
    const normTitle = normalizeTitle(cleanTitle);

    // Match normalizeTitle(cleanTitle) against existing Songs in Dexie
    const matchedSong = allSongs.find(
      (s) => s.normalizedTitle === normTitle || normalizeTitle(s.title) === normTitle,
    );

    if (defaultTransposition && defaultTransposition !== 'auto') {
      detectedTransposition = defaultTransposition;
      detectedBy = 'batch';
    } else if (pathResult.transposition !== null) {
      detectedTransposition = pathResult.transposition;
      detectedBy = pathResult.source === 'folder' ? 'folder' : 'filename';
    } else {
      const pageText = await extractPdfFirstPageText(file.bytes, getFirstPageText);
      const textTrans = detectTranspositionFromPdfText(pageText);
      if (textTrans !== null) {
        detectedTransposition = textTrans;
        detectedBy = 'pdf-text';
      } else {
        // Fallback: check if another file in the current batch with the same normTitle
        // has already claimed 'C' with a different hash.
        let batchCollides = false;
        for (const prev of entries) {
          const prevNorm = normalizeTitle(prev.cleanTitle ?? stripFilenameNoise(prev.filename));
          if (prevNorm === normTitle && prev.transposition === 'C' && prev.hash !== hash) {
            batchCollides = true;
            break;
          }
        }

        detectedTransposition = batchCollides ? 'edition' : 'C';
        detectedBy = 'fallback';
      }
    }

    // 3. Match against existing standalone charts in the project
    const fileNorm = normTitle;
    const fileKey = normalizeFilenameKey(file.name);

    let bestChart: Chart | undefined;
    let bestChartSong: Song | undefined;
    let bestChartSim = 0;

    for (const chart of projectStandaloneCharts) {
      const song = songMap.get(chart.songId);
      if (!song) continue;

      const isExact =
        fileNorm === song.normalizedTitle ||
        fileKey === song.normalizedTitle ||
        fileNorm === normalizeTitle(song.title);

      const sim = isExact ? 1.0 : titleSimilarity(file.name, song.title);

      if (sim >= 0.72 && sim > bestChartSim) {
        bestChartSim = sim;
        bestChart = chart;
        bestChartSong = song;
      }
    }

    // Resolved matched song (exact match on allSongs or best matching chart)
    const effectiveMatchedSong = matchedSong ?? bestChartSong;
    const effectiveMatchedSongId = effectiveMatchedSong?.id;

    // Check if an existing standalone chart on the matched song in the project ALREADY
    // has the same writtenFor (defaulting to 'C') with a different pdfId
    let sameTransChart: Chart | undefined;
    if (effectiveMatchedSongId && detectedTransposition !== 'edition') {
      sameTransChart = projectStandaloneCharts.find(
        (c) =>
          c.songId === effectiveMatchedSongId &&
          (c.writtenFor ?? 'C') === detectedTransposition &&
          c.pdfId !== hash,
      );
    }
    const targetExistingChart = sameTransChart ?? bestChart;

    const baseEntryFields = {
      filename: file.name,
      hash,
      file,
      cleanTitle,
      transposition: detectedTransposition,
      detectedBy,
      matchedExistingSongId: effectiveMatchedSongId,
      existingChartId: targetExistingChart?.id,
      existingTitle: effectiveMatchedSong?.title,
    };

    // 1. Stale: SHA-256 found in an existing chart's supersededPdfHashes
    if (staleHashSet.has(hash)) {
      entries.push({
        ...baseEntryFields,
        status: 'stale',
      });
      summary.stale++;
      continue;
    }

    // 2. Unchanged / New for exact SHA-256 match in db.pdfFiles
    // IMPORTANT: Never rely on `existingPdf.projectIds` alone — deleting charts
    // leaves `PdfFile` records behind with their original `projectIds`. Only mark
    // `unchanged` if an active `Chart` in the target project actually references
    // this PDF hash via c.pdfId.
    if (existingPdfs[index]) {
      const hasChartInProject = allCharts.some((c) => {
        const matchesScope = projectId ? c.projectIds.includes(projectId) : true;
        if (!matchesScope) return false;
        return c.pdfId === hash;
      });
      if (hasChartInProject) {
        entries.push({
          ...baseEntryFields,
          status: 'unchanged',
        });
        summary.unchanged++;
        continue;
      }
      entries.push({
        ...baseEntryFields,
        status: 'new',
      });
      summary.new++;
      continue;
    }

    // 3. Updated: ONLY when an existing standalone chart on the matched song in the project
    // ALREADY has a different PDF for that SAME transposition
    if (sameTransChart?.pdfId && effectiveMatchedSong) {
      entries.push({
        ...baseEntryFields,
        status: 'updated',
        candidate: {
          existingChartId: sameTransChart.id,
          existingPdfId: sameTransChart.pdfId,
          existingTitle: effectiveMatchedSong.title,
          similarity: bestChartSim || 1.0,
        },
        similarity: bestChartSim || 1.0,
      });
      summary.updated++;
      continue;
    }

    // 4. New: either attaching a new sibling transposition chart (if effectiveMatchedSongId is set)
    // or brand new song
    entries.push({
      ...baseEntryFields,
      status: 'new',
      ...(targetExistingChart?.pdfId && effectiveMatchedSong
        ? {
            candidate: {
              existingChartId: targetExistingChart.id,
              existingPdfId: targetExistingChart.pdfId,
              existingTitle: effectiveMatchedSong.title,
              similarity: bestChartSim || 1.0,
            },
            similarity: bestChartSim || 1.0,
          }
        : {}),
    });
    summary.new++;
  }

  return { entries, summary };
}

export type ProjectBookDecision = 'replace' | 'separate' | 'skip';

function projectBookWrittenFor(entry: ProjectBookDiffEntry): InstrumentTransposition {
  return entry.transposition && entry.transposition !== 'edition' ? entry.transposition : 'C';
}

async function getReviewedProjectBookTarget(
  { charts, songs }: Pick<LibraryTables, 'charts' | 'songs'>,
  entry: ProjectBookDiffEntry,
  decision: Exclude<ProjectBookDecision, 'skip'>,
  projectId: string,
): Promise<Chart> {
  const candidate = entry.candidate;
  const chart = candidate && (await charts.get(candidate.existingChartId));
  if (
    !chart?.pdfId ||
    chart.bookId ||
    !chart.projectIds.includes(projectId) ||
    chart.pdfId !== candidate?.existingPdfId ||
    chart.songId !== entry.matchedExistingSongId ||
    (chart.writtenFor ?? 'C') !== projectBookWrittenFor(entry) ||
    !(await songs.get(chart.songId))
  ) {
    const action = decision === 'replace' ? 'replacement' : 'Keep Both';
    throw new Error(`The ${action} target for "${entry.filename}" changed. Review the PDFs again.`);
  }
  return chart;
}

export interface ApplyProjectBookImportParams {
  plan: ProjectBookDiffPlan;
  /** Explicit decisions for updated rows, keyed by PDF hash. Omitted updates are skipped. */
  decisions?: Record<string, ProjectBookDecision>;
  projectId: string;
  db?: HipFolioDb;
  blobStore?: BlobStore;
  getPageCount?: (bytes: Uint8Array) => Promise<number>;
}

/**
 * Applies the decisions from a project book import plan.
 *
 * For `'replace'`: stores new `PdfFile` + blob, updates existing `Chart.pdfId`,
 * pushes old `pdfId` to `Chart.supersededPdfHashes`, updates `pageCount` and `updatedAt`.
 */
export async function applyProjectBookImport({
  plan,
  decisions = {},
  projectId,
  db = defaultDb,
  blobStore = defaultBlobStore,
  getPageCount,
}: ApplyProjectBookImportParams): Promise<{ added: number; replaced: number; skipped: number }> {
  const epoch = await readResetEpoch(db);
  let added = 0;
  let replaced = 0;
  const seen = new Set<string>();
  const replacementTargets = new Set<string>();
  const ready = plan.entries.flatMap<{
    entry: ProjectBookDiffEntry;
    decision: 'new' | Exclude<ProjectBookDecision, 'skip'>;
  }>((entry) => {
    recordProjectBookHash(seen, entry.hash, entry.file.relativePath || entry.filename);
    const decision =
      entry.status === 'new'
        ? 'new'
        : entry.status === 'updated'
          ? (decisions[entry.hash] ?? 'skip')
          : 'skip';
    if (decision === 'skip') return [];
    if (decision === 'replace') {
      if (!entry.candidate) throw new Error(`No replacement target for "${entry.filename}".`);
      const { existingChartId, existingTitle } = entry.candidate;
      if (replacementTargets.has(existingChartId)) {
        throw new Error(
          `Multiple PDFs are set to replace "${existingTitle}". Choose only one replacement for that chart.`,
        );
      }
      replacementTargets.add(existingChartId);
    }
    return [{ entry, decision }];
  });
  const skipped = plan.entries.length - ready.length;
  if (!ready.length) return { added, replaced, skipped };

  // Inspect input outside the lock and metadata transaction.
  const pageCounts = new Map<string, number>();
  const blobs = new Map<string, Uint8Array>();
  for (const { entry } of ready) {
    const pc = await extractPdfPageCount(entry.file.bytes, getPageCount);
    pageCounts.set(entry.hash, pc);
    blobs.set(entry.hash, entry.file.bytes);
  }

  const validateTargets = (tables: Pick<LibraryTables, 'charts' | 'songs'>) =>
    Promise.all(
      ready.map(async ({ entry, decision }) =>
        decision === 'new'
          ? { entry, decision: 'new' as const }
          : {
              entry,
              decision,
              target: await getReviewedProjectBookTarget(tables, entry, decision, projectId),
            },
      ),
    );

  const touchedPdfFiles = new Map<string, PdfFile>();
  const publish = async (tables: Pick<LibraryTables, (typeof pdfImportTables)[number]>) => {
    // Recheck the reviewed targets in the write transaction, before any rows in this batch change.
    const validated = await validateTargets(tables);
    const batchSongsByNormTitle = new Map<string, Song>();

    for (const item of validated) {
      const { entry, decision } = item;
      const pageCount = pageCounts.get(entry.hash) ?? 1;
      const fileTransposition = projectBookWrittenFor(entry);

      if (decision === 'replace') {
        const existingChart = item.target;
        let pdfFile = await tables.pdfFiles.get(entry.hash);
        if (!pdfFile) {
          pdfFile = {
            id: entry.hash,
            filename: entry.filename,
            aliases: [],
            pageCount,
            byteSize: entry.file.bytes.byteLength,
            kind: 'standalone',
            writtenFor: fileTransposition,
            projectIds: [projectId],
            pageAnchors: [],
            createdAt: Date.now(),
          };
          await putPdfFile(pdfFile, db);
        } else {
          let modified = false;
          if (pdfFile.filename !== entry.filename && !pdfFile.aliases.includes(entry.filename)) {
            pdfFile.aliases.push(entry.filename);
            modified = true;
          }
          if (!pdfFile.projectIds.includes(projectId)) {
            pdfFile.projectIds.push(projectId);
            modified = true;
          }
          if (modified) {
            await putPdfFile(pdfFile, db);
          }
        }
        touchedPdfFiles.set(pdfFile.id, pdfFile);

        const superseded = [...existingChart.supersededPdfHashes];
        if (
          existingChart.pdfId &&
          existingChart.pdfId !== entry.hash &&
          !superseded.includes(existingChart.pdfId)
        ) {
          superseded.push(existingChart.pdfId);
        }

        const updatedChart: Chart = {
          ...existingChart,
          pdfId: entry.hash,
          writtenFor: existingChart.writtenFor ?? fileTransposition,
          supersededPdfHashes: superseded,
          pageCount,
          pdfStartPage: 1,
          pdfPages: undefined,
          updatedAt: Date.now(),
        };
        await putChart(updatedChart, db);
        replaced++;
        continue;
      }

      // New PDFs and Keep Both editions share the same physical PDF upsert.
      let pdfFile = await tables.pdfFiles.get(entry.hash);
      if (!pdfFile) {
        pdfFile = {
          id: entry.hash,
          filename: entry.filename,
          aliases: [],
          pageCount,
          byteSize: entry.file.bytes.byteLength,
          kind: 'standalone',
          writtenFor: fileTransposition,
          projectIds: [projectId],
          pageAnchors: [],
          createdAt: Date.now(),
        };
        await putPdfFile(pdfFile, db);
      } else {
        let modified = false;
        if (entry.filename !== pdfFile.filename && !pdfFile.aliases.includes(entry.filename)) {
          pdfFile.aliases.push(entry.filename);
          modified = true;
        }
        if (!pdfFile.projectIds.includes(projectId)) {
          pdfFile.projectIds.push(projectId);
          modified = true;
        }
        if (modified) {
          await putPdfFile(pdfFile, db);
        }
      }
      touchedPdfFiles.set(pdfFile.id, pdfFile);

      if (decision === 'separate') {
        const newChart: Chart = {
          id: crypto.randomUUID(),
          songId: item.target.songId,
          pdfId: entry.hash,
          label: stripFilenameNoise(entry.filename),
          pdfStartPage: 1,
          pageCount,
          supersededPdfHashes: [],
          projectIds: [projectId],
          tags: [],
          updatedAt: Date.now(),
        };
        await putChart(newChart, db);
        added++;
        continue;
      }

      const cleanTitle = entry.cleanTitle ?? stripFilenameNoise(entry.filename);
      const normTitle = normalizeTitle(cleanTitle);

      let song: Song | undefined;
      if (entry.matchedExistingSongId) {
        song = await tables.songs.get(entry.matchedExistingSongId);
      }
      if (!song) {
        song = batchSongsByNormTitle.get(normTitle);
      }
      if (!song) {
        song = await tables.songs.where('normalizedTitle').equals(normTitle).first();
      }
      if (!song) {
        song = {
          id: crypto.randomUUID(),
          title: cleanTitle || entry.filename,
          normalizedTitle: normTitle,
          aliases: [],
          tags: [],
          updatedAt: Date.now(),
        };
        await putSong(song, db);
      }
      batchSongsByNormTitle.set(normTitle, song);

      const trans = entry.transposition ?? 'C';

      if (trans === 'edition') {
        const newChart: Chart = {
          id: crypto.randomUUID(),
          songId: song.id,
          pdfId: entry.hash,
          label: stripFilenameNoise(entry.filename),
          pdfStartPage: 1,
          pageCount,
          supersededPdfHashes: [],
          projectIds: [projectId],
          tags: [],
          updatedAt: Date.now(),
        };
        await putChart(newChart, db);
        added++;
        continue;
      }

      // Create a clean sibling standalone Chart (1 Song -> N sibling Charts)
      const newChart: Chart = {
        id: crypto.randomUUID(),
        songId: song.id,
        pdfId: entry.hash,
        writtenFor: trans,
        pdfStartPage: 1,
        pageCount,
        supersededPdfHashes: [],
        projectIds: [projectId],
        tags: [],
        updatedAt: Date.now(),
      };
      await putChart(newChart, db);
      added++;
    }

    // Heal placeholders in the same transaction as the imported PDF rows.
    for (const pdfFile of touchedPdfFiles.values()) {
      await resolvePlaceholdersForPdf(pdfFile, { db, projectId });
    }
  };
  await publishPdfImport(db, blobStore, epoch, blobs, publish, validateTargets);

  return { added, replaced, skipped };
}

/**
 * Creates a Setlist by parsing plain-text setlist lines (e.g. pasted from email / docs).
 *
 * - Recognizes sections ('Set 1', 'Encore') -> `kind: 'section'`
 * - Fuzzy matches tunes against charts in `projectId` (fallback to all charts)
 * - Unmatched tunes become `kind: 'placeholder'` items (preserving key and note)
 */
export async function createSetlistFromText({
  name,
  text,
  projectId,
  db = defaultDb,
}: {
  name: string;
  text: string;
  projectId?: string;
  db?: HipFolioDb;
}): Promise<{
  setlist: Setlist;
  matchedCount: number;
  placeholderCount: number;
  sectionCount: number;
}> {
  const parsed = parseTextSetlist(text);
  return await withLibrary(db, 'rw', ['charts', 'songs', 'setlists'], async ({ charts, songs }) => {
    let matchedCount = 0;
    let placeholderCount = 0;
    let sectionCount = 0;

    const [allCharts, allSongs] = await Promise.all([charts.toArray(), songs.toArray()]);
    const songMap = new Map(allSongs.map((s) => [s.id, s]));

    const projectCharts = projectId
      ? allCharts.filter((c) => c.projectIds.includes(projectId))
      : allCharts;
    const otherCharts = projectId ? allCharts.filter((c) => !c.projectIds.includes(projectId)) : [];

    function matchInCharts(title: string, candidates: Chart[]): Chart | null {
      const norm = normalizeTitle(title);

      // 1. Exact normalized title match
      for (const c of candidates) {
        const s = songMap.get(c.songId);
        if (s && (s.normalizedTitle === norm || normalizeTitle(s.title) === norm)) {
          return c;
        }
      }

      // 2. Fuzzy title similarity >= 0.72
      let bestChart: Chart | null = null;
      let bestSim = 0;
      for (const c of candidates) {
        const s = songMap.get(c.songId);
        if (!s) continue;
        const sim = titleSimilarity(title, s.title);
        if (sim >= 0.72 && sim > bestSim) {
          bestSim = sim;
          bestChart = c;
        }
      }
      return bestChart;
    }

    const items: SetlistItem[] = [];

    for (const line of parsed) {
      if (line.type === 'section') {
        sectionCount++;
        items.push({
          id: crypto.randomUUID(),
          kind: 'section',
          title: line.title,
        });
        continue;
      }

      let matched = matchInCharts(line.title, projectCharts);
      if (!matched && otherCharts.length > 0) {
        matched = matchInCharts(line.title, otherCharts);
      }

      if (matched) {
        matchedCount++;
        items.push({
          id: crypto.randomUUID(),
          kind: 'chart',
          chartId: matched.id,
          ...(line.key ? { targetKey: line.key as MusicalKey } : {}),
          ...(line.note ? { note: line.note } : {}),
        });
      } else {
        placeholderCount++;
        items.push({
          id: crypto.randomUUID(),
          kind: 'placeholder',
          title: line.title,
          ...(line.key ? { key: line.key as MusicalKey } : {}),
          ...(line.note ? { note: line.note } : {}),
        });
      }
    }

    const setlist: Setlist = {
      id: crypto.randomUUID(),
      name,
      projectId,
      items,
      updatedAt: Date.now(),
    };

    await putSetlist(setlist, db);

    return { setlist, matchedCount, placeholderCount, sectionCount };
  });
}

export interface ImportIrealOptions {
  projectId?: string | null;
  bookTitleOverride?: string;
  db?: HipFolioDb;
}

export interface ImportIrealResult {
  playlistCount: number;
  songCount: number;
  matchedExistingSongs: number;
  newSongs: number;
  bookTitles: string[];
}

function slugifyIrealBookName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'charts';
}

/**
 * Imports one or more iReal Pro playlists or single-song links (`irealb://`, `irealbook://`, or `.html`).
 *
 * - Creates or reuses a logical `Book` (`book:ireal-<slug>`) for multi-song or named playlists.
 * - Matches songs against existing `Song` records by `normalizeTitle` (backfilling missing `composer`,
 *   never duplicating existing songs).
 * - Upserts sibling `Chart` records with `chordChart` metadata using deterministic deduplication so
 *   re-importing the same playlist is 100% idempotent.
 * - Uses batched `bulkPut` inside a single Dexie transaction for high throughput (even 1,460+ songs).
 */
export async function importIrealPlaylist(
  input: string,
  options: ImportIrealOptions = {},
): Promise<ImportIrealResult> {
  const { projectId, bookTitleOverride, db = defaultDb } = options;
  const playlists = parseIrealInput(input);
  const totalParsedSongs = playlists.reduce((sum, p) => sum + p.songs.length, 0);

  if (playlists.length === 0 || totalParsedSongs === 0) {
    throw new Error('No valid iReal Pro songs found in input.');
  }

  let songCount = 0;
  let matchedExistingSongs = 0;
  let newSongs = 0;
  const bookTitles: string[] = [];
  const bookTitleSet = new Set<string>();

  const now = Date.now();

  await withLibrary(db, 'rw', ['books', 'songs', 'charts'], async (tables) => {
    const [existingBooks, existingSongs, existingCharts] = await Promise.all([
      tables.books.toArray(),
      tables.songs.toArray(),
      tables.charts.toArray(),
    ]);

    const booksById = new Map<string, Book>(existingBooks.map((b) => [b.id, b]));
    const songsByNormTitle = new Map<string, Song>();
    const preExistingSongIds = new Set<string>();
    for (const s of existingSongs) {
      const norm = s.normalizedTitle || normalizeTitle(s.title);
      if (norm && !songsByNormTitle.has(norm)) {
        songsByNormTitle.set(norm, s);
      }
      preExistingSongIds.add(s.id);
    }

    const chartsByBookAndSong = new Map<string, Chart>();
    const standaloneIrealChartBySong = new Map<string, Chart>();
    for (const c of existingCharts) {
      if (c.chordChart?.sourceFormat !== 'ireal') continue;
      if (c.bookId) {
        chartsByBookAndSong.set(`${c.bookId}::${c.songId}`, c);
      } else {
        standaloneIrealChartBySong.set(c.songId, c);
      }
    }

    const booksToPut = new Map<string, Book>();
    const songsToPut = new Map<string, Song>();
    const chartsToPut = new Map<string, Chart>();
    const countedMatchedSongIds = new Set<string>();

    for (const playlist of playlists) {
      const useBook =
        playlist.songs.length > 1 || Boolean(playlist.name) || Boolean(bookTitleOverride?.trim());

      let bookId: string | undefined;
      let bookTitle: string | undefined;

      if (useBook) {
        const baseName = bookTitleOverride?.trim() || playlist.name?.trim();
        bookTitle = bookTitleOverride?.trim()
          ? bookTitleOverride.trim()
          : playlist.name?.trim()
            ? `${playlist.name.trim()} (iReal)`
            : 'iReal Pro Charts';
        const slug = slugifyIrealBookName(baseName || 'charts');
        bookId = `book:ireal-${slug}`;

        const existingBook = booksToPut.get(bookId) ?? booksById.get(bookId);
        const mergedProjectIds = Array.from(
          new Set([...(existingBook?.projectIds ?? []), ...(projectId ? [projectId] : [])]),
        );

        const bookRecord: Book = {
          ...(existingBook ?? {}),
          id: bookId,
          title: bookTitle,
          projectIds: mergedProjectIds,
          updatedAt: now,
        };
        booksById.set(bookId, bookRecord);
        booksToPut.set(bookId, bookRecord);

        if (!bookTitleSet.has(bookTitle)) {
          bookTitleSet.add(bookTitle);
          bookTitles.push(bookTitle);
        }
      }

      for (const parsedSong of playlist.songs) {
        const normTitle = normalizeTitle(parsedSong.title);
        let song = normTitle ? songsByNormTitle.get(normTitle) : undefined;

        if (song) {
          if (preExistingSongIds.has(song.id) && !countedMatchedSongIds.has(song.id)) {
            countedMatchedSongIds.add(song.id);
            matchedExistingSongs++;
          }
          if (!song.composer && parsedSong.composer) {
            song = {
              ...song,
              composer: parsedSong.composer,
              updatedAt: now,
            };
            songsByNormTitle.set(normTitle, song);
            songsToPut.set(song.id, song);
          }
        } else {
          song = {
            id: crypto.randomUUID(),
            title: parsedSong.title,
            normalizedTitle: normTitle,
            ...(parsedSong.composer ? { composer: parsedSong.composer } : {}),
            aliases: [],
            tags: [],
            updatedAt: now,
          };
          if (normTitle) {
            songsByNormTitle.set(normTitle, song);
          }
          songsToPut.set(song.id, song);
          newSongs++;
        }

        const existingChart = bookId
          ? chartsByBookAndSong.get(`${bookId}::${song.id}`)
          : standaloneIrealChartBySong.get(song.id);

        const mergedChartProjects = Array.from(
          new Set([...(existingChart?.projectIds ?? []), ...(projectId ? [projectId] : [])]),
        );

        const parsedKey = parseIrealKey(parsedSong.key);
        const sanitizedTempo =
          typeof parsedSong.tempo === 'number' &&
          Number.isFinite(parsedSong.tempo) &&
          Math.round(parsedSong.tempo) > 0
            ? Math.round(parsedSong.tempo)
            : undefined;
        const sanitizedRepeats =
          typeof parsedSong.repeats === 'number' &&
          Number.isFinite(parsedSong.repeats) &&
          Math.round(parsedSong.repeats) > 0
            ? Math.round(parsedSong.repeats)
            : undefined;

        const chart: Chart = {
          ...(existingChart ?? {}),
          id: existingChart?.id ?? crypto.randomUUID(),
          songId: song.id,
          ...(bookId ? { bookId } : {}),
          label: bookTitle ?? 'iReal Pro',
          ...(parsedKey
            ? { key: parsedKey }
            : existingChart?.key
              ? { key: existingChart.key }
              : {}),
          pageCount: 1,
          chordChart: {
            sourceFormat: 'ireal',
            rawProgression: parsedSong.rawProgression,
            ...(parsedSong.style ? { style: parsedSong.style } : {}),
            ...(sanitizedTempo !== undefined ? { tempo: sanitizedTempo } : {}),
            ...(sanitizedRepeats !== undefined ? { repeats: sanitizedRepeats } : {}),
          },
          supersededPdfHashes: existingChart?.supersededPdfHashes ?? [],
          projectIds: mergedChartProjects,
          tags: existingChart?.tags ?? [],
          updatedAt: now,
        };

        if (bookId) {
          chartsByBookAndSong.set(`${bookId}::${song.id}`, chart);
        } else {
          standaloneIrealChartBySong.set(song.id, chart);
        }
        chartsToPut.set(chart.id, chart);
        songCount++;
      }
    }

    if (booksToPut.size > 0) {
      await tables.books.bulkPut(Array.from(booksToPut.values(), (b) => BookSchema.parse(b)));
    }
    if (songsToPut.size > 0) {
      await tables.songs.bulkPut(Array.from(songsToPut.values(), (s) => SongSchema.parse(s)));
    }
    if (chartsToPut.size > 0) {
      await tables.charts.bulkPut(Array.from(chartsToPut.values(), (c) => ChartSchema.parse(c)));
    }
  });

  return {
    playlistCount: playlists.length,
    songCount,
    matchedExistingSongs,
    newSongs,
    bookTitles,
  };
}

/**
 * Returns `true` if a book is an iReal Pro / chord-only book:
 * either its ID starts with `'book:ireal-'`, or it has at least 1 chart and
 * every chart in the book has `Boolean(chart.chordChart)`.
 */
export function isChordBook(book: Book, charts: Chart[]): boolean {
  if (book.id.startsWith('book:ireal-')) return true;
  let count = 0;
  for (const chart of charts) {
    if (chart.bookId !== book.id) continue;
    if (!chart.chordChart) return false;
    count++;
  }
  return count > 0;
}

export { clearBookProjectAssignments, deleteChordBook } from './integrityService';
