import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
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
import {
  AppSettingsSchema,
  AudioTrackSchema,
  BookSchema,
  ChartSchema,
  SetlistSchema,
  SongSchema,
} from '../model/schemas';
import type {
  AudioTrack,
  Book,
  Chart,
  InstrumentTransposition,
  MusicalKey,
  PdfFile,
  Setlist,
  SetlistItem,
  SetlistPlaceholderItem,
  Song,
} from '../model/types';
import { pdfJsRenderer } from '../pdf/pdfJsRenderer';
import { type BlobStore, blobStore as defaultBlobStore } from '../storage/blobStore';
import {
  db as defaultDb,
  type HipFolioDb,
  putChart,
  putPdfFile,
  putSetlist,
  putSong,
} from '../storage/db';
import { sha256Hex } from '../storage/hash';

if (typeof window !== 'undefined' && !GlobalWorkerOptions.workerSrc) {
  GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/legacy/build/pdf.worker.mjs',
    import.meta.url,
  ).toString();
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
    const base = import.meta.env?.BASE_URL ?? '/';
    const wasmUrl = `${base.endsWith('/') ? base : `${base}/`}pdfjs-wasm/`;
    const loadingTask = getDocument({ data: bytes.slice(), wasmUrl });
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
  const parsedEntries = parseIgbset(igbsetText);

  let importedPdfs = 0;
  let reusedPdfs = 0;
  let createdCharts = 0;
  let createdSongs = 0;
  const unmatchedEntries: string[] = [];

  // 1. Process provided PDF files outside transaction: hash, extract page counts, and store blobs
  const pdfMetadata = new Map<string, { hash: string; pageCount: number }>();
  for (const file of pdfFiles) {
    const hash = await sha256Hex(file.bytes);
    if (!(await blobStore.has(hash))) {
      await blobStore.put(hash, file.bytes);
    }
    const pageCount = await extractPdfPageCount(file.bytes, getPageCount);
    pdfMetadata.set(file.name, { hash, pageCount });
  }

  let setlist!: Setlist;
  const newSetlistId = crypto.randomUUID();
  const touchedPdfFiles = new Map<string, PdfFile>();

  // 2. Wrap all Dexie metadata reads and writes inside a single transaction
  await db.transaction('rw', [db.pdfFiles, db.songs, db.charts, db.setlists], async () => {
    for (const file of pdfFiles) {
      const meta = pdfMetadata.get(file.name);
      if (!meta) continue;
      const { hash, pageCount } = meta;
      let existingPdf = await db.pdfFiles.get(hash);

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
    const allPdfFiles = await db.pdfFiles.toArray();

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
    const existingSongs = await db.songs.toArray();
    const songCache = new Map<string, Song>();
    for (const song of existingSongs) {
      songCache.set(song.normalizedTitle, song);
    }

    const existingCharts = await db.charts.toArray();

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
  });

  // Auto-heal any placeholders in previously imported setlists that match the newly imported/reused PDFs
  for (const pdfFile of touchedPdfFiles.values()) {
    await resolvePlaceholdersForPdf(pdfFile, { db, projectId });
  }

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

  await targetDb.transaction(
    'rw',
    [targetDb.songs, targetDb.charts, targetDb.setlists],
    async () => {
      const setlists = await targetDb.setlists.toArray();
      const matchingSetlists = setlists.filter((sl) =>
        sl.items.some(
          (item) =>
            item.kind === 'placeholder' &&
            item.sourceHint?.pdfFilename &&
            pdfKeys.has(normalizeFilenameKey(item.sourceHint.pdfFilename)),
        ),
      );
      if (matchingSetlists.length === 0) return;

      const existingSongs = await targetDb.songs.toArray();
      const songCache = new Map<string, Song>();
      for (const song of existingSongs) {
        songCache.set(song.normalizedTitle, song);
      }
      const existingCharts = await targetDb.charts.toArray();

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
    },
  );

  return resolvedCount;
}

export type LoosePdfTranspositionChoice = InstrumentTransposition | 'edition';

export interface ProjectBookDiffCandidate {
  existingChartId: string;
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

  const allCharts = await db.charts.toArray();
  const allSongs = await db.songs.toArray();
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

  for (const file of files) {
    const hash = await sha256Hex(file.bytes);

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
    const hasDifferentPdfForSameTrans = Boolean(sameTransChart);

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
    const existingPdf = await db.pdfFiles.get(hash);
    if (existingPdf) {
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
    if (hasDifferentPdfForSameTrans && sameTransChart && effectiveMatchedSong) {
      entries.push({
        ...baseEntryFields,
        status: 'updated',
        candidate: {
          existingChartId: sameTransChart.id,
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
      ...(targetExistingChart && effectiveMatchedSong
        ? {
            candidate: {
              existingChartId: targetExistingChart.id,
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

export interface ApplyProjectBookImportParams {
  plan: ProjectBookDiffPlan;
  decisions?: Record<string, 'replace' | 'separate' | 'new' | 'skip'>;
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
  let added = 0;
  let replaced = 0;
  let skipped = 0;

  // 1. Write blobs to blobStore and extract page counts outside transaction
  const pageCounts = new Map<string, number>();
  for (const entry of plan.entries) {
    const decision =
      decisions[entry.hash] ??
      decisions[entry.filename] ??
      (entry.status === 'unchanged' || entry.status === 'stale'
        ? 'skip'
        : entry.status === 'updated'
          ? 'replace'
          : 'new');

    if (decision === 'skip') {
      continue;
    }

    if (!(await blobStore.has(entry.hash))) {
      await blobStore.put(entry.hash, entry.file.bytes);
    }
    const pc = await extractPdfPageCount(entry.file.bytes, getPageCount);
    pageCounts.set(entry.hash, pc);
  }

  // 2. Wrap all Dexie metadata writes inside a single transaction
  const touchedPdfFiles = new Map<string, PdfFile>();
  await db.transaction('rw', [db.pdfFiles, db.songs, db.charts], async () => {
    const batchSongsByNormTitle = new Map<string, Song>();

    for (const entry of plan.entries) {
      const decision =
        decisions[entry.hash] ??
        decisions[entry.filename] ??
        (entry.status === 'unchanged' || entry.status === 'stale'
          ? 'skip'
          : entry.status === 'updated'
            ? 'replace'
            : 'new');

      if (decision === 'skip') {
        skipped++;
        continue;
      }

      const pageCount = pageCounts.get(entry.hash) ?? 1;
      const candidateChartId = entry.candidate?.existingChartId ?? entry.existingChartId;

      const fileTransposition =
        entry.transposition && entry.transposition !== 'edition' ? entry.transposition : 'C';

      if (decision === 'replace' && candidateChartId) {
        const existingChart = await db.charts.get(candidateChartId);
        if (existingChart) {
          let pdfFile = await db.pdfFiles.get(entry.hash);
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
      }

      if (decision === 'separate' && candidateChartId) {
        const existingChart = await db.charts.get(candidateChartId);
        if (existingChart) {
          let pdfFile = await db.pdfFiles.get(entry.hash);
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

          const newChart: Chart = {
            id: crypto.randomUUID(),
            songId: existingChart.songId,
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
      }

      // Default 'new' handling
      let pdfFile = await db.pdfFiles.get(entry.hash);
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

      const cleanTitle = entry.cleanTitle ?? stripFilenameNoise(entry.filename);
      const normTitle = normalizeTitle(cleanTitle);

      let song: Song | undefined;
      if (entry.matchedExistingSongId) {
        song = await db.songs.get(entry.matchedExistingSongId);
      }
      if (!song) {
        song = batchSongsByNormTitle.get(normTitle);
      }
      if (!song) {
        song = await db.songs.where('normalizedTitle').equals(normTitle).first();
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
  });

  // Auto-heal any setlist placeholders referencing the imported/reused PDFs
  for (const pdfFile of touchedPdfFiles.values()) {
    await resolvePlaceholdersForPdf(pdfFile, { db, projectId });
  }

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
  let matchedCount = 0;
  let placeholderCount = 0;
  let sectionCount = 0;

  const allCharts = await db.charts.toArray();
  const allSongs = await db.songs.toArray();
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

  await db.transaction('rw', [db.books, db.songs, db.charts], async () => {
    const [existingBooks, existingSongs, existingCharts] = await Promise.all([
      db.books.toArray(),
      db.songs.toArray(),
      db.charts.toArray(),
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
      await db.books.bulkPut(Array.from(booksToPut.values(), (b) => BookSchema.parse(b)));
    }
    if (songsToPut.size > 0) {
      await db.songs.bulkPut(Array.from(songsToPut.values(), (s) => SongSchema.parse(s)));
    }
    if (chartsToPut.size > 0) {
      await db.charts.bulkPut(Array.from(chartsToPut.values(), (c) => ChartSchema.parse(c)));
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

/**
 * Clears `projectIds` on a Book and all of its Charts in a single Dexie `rw` transaction.
 */
export async function clearBookProjectAssignments(
  bookId: string,
  db: HipFolioDb = defaultDb,
): Promise<{ updatedCharts: number }> {
  let updatedCharts = 0;
  const now = Date.now();

  await db.transaction('rw', [db.books, db.charts], async () => {
    const book = await db.books.get(bookId);
    if (book && book.projectIds.length > 0) {
      await db.books.put(
        BookSchema.parse({
          ...book,
          projectIds: [],
          updatedAt: now,
        }),
      );
    }

    const bookCharts = await db.charts.where('bookId').equals(bookId).toArray();
    const chartsToUpdate: Chart[] = [];
    for (const chart of bookCharts) {
      if (chart.projectIds.length > 0) {
        chartsToUpdate.push(
          ChartSchema.parse({
            ...chart,
            projectIds: [],
            updatedAt: now,
          }),
        );
      }
    }

    if (chartsToUpdate.length > 0) {
      await db.charts.bulkPut(chartsToUpdate);
    }
    updatedCharts = chartsToUpdate.length;
  });

  return { updatedCharts };
}

/**
 * Deletes a Chord Book, all of its Charts, and any Songs that become orphaned
 * (preserving shared Songs that still have other charts or setlist placeholder references).
 * Atomically converts affected setlist chart slots into placeholders, deletes chart annotations,
 * updates/deletes audioTracks, and prunes `bookId` from `AppSettings.preferredBookIds`.
 */
export async function deleteChordBook(
  bookId: string,
  db: HipFolioDb = defaultDb,
): Promise<{
  deletedCharts: number;
  deletedOrphanSongs: number;
}> {
  let deletedCharts = 0;
  let deletedOrphanSongs = 0;

  await db.transaction(
    'rw',
    [db.books, db.charts, db.songs, db.setlists, db.annotations, db.audioTracks, db.settings],
    async () => {
      const bookCharts = await db.charts.where('bookId').equals(bookId).toArray();
      const deletedChartIds = bookCharts.map((c) => c.id);
      const deletedChartIdSet = new Set(deletedChartIds);
      const chartById = new Map<string, Chart>(bookCharts.map((c) => [c.id, c]));
      const affectedSongIds = Array.from(new Set(bookCharts.map((c) => c.songId)));

      const loadedSongs = affectedSongIds.length > 0 ? await db.songs.bulkGet(affectedSongIds) : [];
      const songById = new Map<string, Song>();
      for (const song of loadedSongs) {
        if (song) songById.set(song.id, song);
      }

      // Determine surviving songs (remaining charts or existing setlist placeholder references)
      const remainingCharts =
        affectedSongIds.length > 0
          ? (await db.charts.where('songId').anyOf(affectedSongIds).toArray()).filter(
              (c) => !deletedChartIdSet.has(c.id),
            )
          : [];
      const survivingSongIds = new Set<string>(remainingCharts.map((c) => c.songId));

      const allSetlists = await db.setlists.toArray();
      for (const setlist of allSetlists) {
        for (const item of setlist.items) {
          if (item.kind === 'placeholder' && item.songId) {
            survivingSongIds.add(item.songId);
          }
        }
      }

      // Convert affected setlist chart slots into placeholders
      const now = Date.now();
      const setlistsToUpdate: Setlist[] = [];
      for (const setlist of allSetlists) {
        let modified = false;
        const nextItems: SetlistItem[] = setlist.items.map((item) => {
          if (item.kind === 'chart' && deletedChartIdSet.has(item.chartId)) {
            modified = true;
            const chart = chartById.get(item.chartId);
            const song = chart ? songById.get(chart.songId) : undefined;
            const title = song?.title || chart?.label || '(Deleted Chart)';
            const key = item.targetKey ?? chart?.key;
            const placeholder: SetlistPlaceholderItem = {
              id: item.id,
              kind: 'placeholder',
              title,
              ...(chart && survivingSongIds.has(chart.songId) ? { songId: chart.songId } : {}),
              ...(key ? { key } : {}),
              ...(item.tempo ? { tempo: item.tempo } : {}),
              ...(item.note ? { note: item.note } : {}),
            };
            return placeholder;
          }
          return item;
        });

        if (modified) {
          setlistsToUpdate.push(
            SetlistSchema.parse({
              ...setlist,
              items: nextItems,
              updatedAt: now,
            }),
          );
        }
      }
      if (setlistsToUpdate.length > 0) {
        await db.setlists.bulkPut(setlistsToUpdate);
      }

      // Delete annotations tied to deleted charts
      if (deletedChartIds.length > 0) {
        const chartAnnotations = await db.annotations
          .where('chartId')
          .anyOf(deletedChartIds)
          .toArray();
        if (chartAnnotations.length > 0) {
          await db.annotations.bulkDelete(chartAnnotations.map((a) => a.id));
        }
      }

      const orphanSongIds = affectedSongIds.filter((id) => !survivingSongIds.has(id));
      const orphanSongIdSet = new Set(orphanSongIds);

      // Update or delete audio tracks tied to deleted charts or orphaned songs
      const chartTracks =
        deletedChartIds.length > 0
          ? await db.audioTracks.where('chartId').anyOf(deletedChartIds).toArray()
          : [];
      const songTracks =
        orphanSongIds.length > 0
          ? await db.audioTracks.where('songId').anyOf(orphanSongIds).toArray()
          : [];

      const trackIdsToDelete = new Set<string>(songTracks.map((t) => t.id));
      const tracksToUpdate: AudioTrack[] = [];
      for (const track of chartTracks) {
        if (trackIdsToDelete.has(track.id)) continue;
        if (!track.songId || orphanSongIdSet.has(track.songId)) {
          trackIdsToDelete.add(track.id);
        } else {
          tracksToUpdate.push(
            AudioTrackSchema.parse({
              ...track,
              chartId: undefined,
            }),
          );
        }
      }
      if (trackIdsToDelete.size > 0) {
        await db.audioTracks.bulkDelete(Array.from(trackIdsToDelete));
      }
      if (tracksToUpdate.length > 0) {
        await db.audioTracks.bulkPut(tracksToUpdate);
      }

      // Delete charts, book, and orphan songs
      if (deletedChartIds.length > 0) {
        await db.charts.bulkDelete(deletedChartIds);
      }
      deletedCharts = deletedChartIds.length;

      await db.books.delete(bookId);

      if (orphanSongIds.length > 0) {
        await db.songs.bulkDelete(orphanSongIds);
      }
      deletedOrphanSongs = orphanSongIds.length;

      // Prune bookId from AppSettings.preferredBookIds
      const appSettings = await db.settings.get('app');
      if (appSettings?.preferredBookIds.includes(bookId)) {
        await db.settings.put(
          AppSettingsSchema.parse({
            ...appSettings,
            id: 'app',
            preferredBookIds: appSettings.preferredBookIds.filter((id) => id !== bookId),
          }),
        );
      }
    },
  );

  return { deletedCharts, deletedOrphanSongs };
}
