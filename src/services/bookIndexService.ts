import { parseCsvIndex } from '../engine/csvIndexParser';
import { normalizeTitle } from '../engine/titleMatch';
import { parseMusicalKey } from '../engine/transposition';
import { detectTranspositionFromPath } from '../engine/transpositionDetector';
import {
  ChartSchema,
  CuratedBookIndexFileSchema,
  CuratedIndexManifestSchema,
  SongSchema,
} from '../model/schemas';
import type {
  Book,
  Chart,
  CuratedBookIndexFile,
  CuratedIndexManifest,
  CuratedIndexManifestItem,
  InstrumentTransposition,
  KnownPdfScan,
  MusicalKey,
  PageAnchor,
  PdfFile,
  Song,
} from '../model/types';
import { pdfJsRenderer } from '../pdf/pdfJsRenderer';
import type { PdfOutlineItem } from '../pdf/types';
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
  putBook,
  putChart,
  putPdfFile,
  putSong,
  readResetEpoch,
} from '../storage/db';
import { sha256Hex } from '../storage/hash';
import { withLibrary } from '../storage/libraryRepository';
import { withBlobMutationLock } from '../storage/restoreObjectCatalog';

async function resolvePdfPageCount(
  bytes: Uint8Array,
  getPageCount?: (bytes: Uint8Array) => Promise<number>,
): Promise<number> {
  if (getPageCount) {
    return await getPageCount(bytes);
  }
  const { extractPdfPageCount } = await import('./importService');
  return await extractPdfPageCount(bytes);
}

export interface ImportFakebookFromCsvParams {
  bookTitle: string;
  csvText: string;
  igbBookCode?: string;
  pdfFile?: { name: string; bytes: Uint8Array };
  writtenFor?: InstrumentTransposition;
  projectId?: string;
  db?: HipFolioDb;
  blobStore?: BlobStore;
  getPageCount?: (bytes: Uint8Array) => Promise<number>;
}

export interface ImportFakebookFromCsvResult {
  book: Book;
  pdfFile?: PdfFile;
  createdSongs: number;
  reusedSongs: number;
  createdCharts: number;
}

interface NormalizedBookIndexEntry {
  title: string;
  bookPage: number;
  pageCount: number;
  label?: string;
  key?: MusicalKey;
  composer?: string;
  lyricist?: string;
  year?: number;
  copyrightStatus?: Song['copyrightStatus'];
  aliases?: string[];
  tags?: string[];
}

interface SyncBookIndexResult {
  createdSongs: number;
  reusedSongs: number;
  createdCharts: number;
  updatedCharts: number;
  prunedCharts: number;
}

/**
 * Shared helper for syncing fakebook index entries using (bookId, songId) chart identity.
 * - Updates matched charts in-place (preserving chart.id and Setlist/Annotation links)
 * - Clears any legacy pdfId/writtenFor stamped onto book charts
 * - Prunes orphaned book charts that are not referenced by any Setlist or PageAnnotation
 */
async function syncBookIndexEntries(
  bookId: string,
  entries: NormalizedBookIndexEntry[],
  options: {
    projectId?: string;
    tables: Pick<LibraryTables, 'songs' | 'charts' | 'setlists' | 'annotations'>;
  },
): Promise<SyncBookIndexResult> {
  const { projectId, tables } = options;

  let createdSongs = 0;
  let reusedSongs = 0;
  let createdCharts = 0;
  let updatedCharts = 0;
  let prunedCharts = 0;

  const existingSongs = await tables.songs.toArray();
  const songByNormTitle = new Map<string, Song>();
  for (const s of existingSongs) {
    songByNormTitle.set(s.normalizedTitle, s);
  }

  const existingCharts = (await tables.charts.where('bookId').equals(bookId).toArray()).sort(
    (a, b) => (a.bookPage ?? 0) - (b.bookPage ?? 0),
  );
  const existingBySongId = new Map<string, Chart[]>();
  for (const c of existingCharts) {
    const queue = existingBySongId.get(c.songId);
    if (queue) {
      queue.push(c);
    } else {
      existingBySongId.set(c.songId, [c]);
    }
  }

  const songsToPutById = new Map<string, Song>();
  const chartsToPut: Chart[] = [];

  for (const entry of entries) {
    const normTitle = normalizeTitle(entry.title);
    let song = songByNormTitle.get(normTitle);

    if (!song) {
      song = SongSchema.parse({
        id: crypto.randomUUID(),
        title: entry.title,
        normalizedTitle: normTitle,
        composer: entry.composer,
        lyricist: entry.lyricist,
        year: entry.year,
        copyrightStatus: entry.copyrightStatus,
        aliases: entry.aliases ?? [],
        tags: entry.tags ?? [],
        updatedAt: Date.now(),
      });
      songsToPutById.set(song.id, song);
      songByNormTitle.set(normTitle, song);
      createdSongs++;
    } else {
      reusedSongs++;
      let songModified = false;
      const updatedSong: Song = { ...song };
      if (entry.composer && !updatedSong.composer) {
        updatedSong.composer = entry.composer;
        songModified = true;
      }
      if (entry.lyricist && !updatedSong.lyricist) {
        updatedSong.lyricist = entry.lyricist;
        songModified = true;
      }
      if (entry.year && !updatedSong.year) {
        updatedSong.year = entry.year;
        songModified = true;
      }
      if (entry.copyrightStatus && !updatedSong.copyrightStatus) {
        updatedSong.copyrightStatus = entry.copyrightStatus;
        songModified = true;
      }
      if (entry.tags && entry.tags.length > 0) {
        const mergedTags = Array.from(new Set([...updatedSong.tags, ...entry.tags]));
        if (mergedTags.length !== updatedSong.tags.length) {
          updatedSong.tags = mergedTags;
          songModified = true;
        }
      }
      if (songModified) {
        const validatedSong = SongSchema.parse({
          ...updatedSong,
          updatedAt: Date.now(),
        });
        songsToPutById.set(validatedSong.id, validatedSong);
        songByNormTitle.set(normTitle, validatedSong);
        song = validatedSong;
      }
    }

    const queue = existingBySongId.get(song.id);
    const existingChart = queue?.shift();

    if (existingChart) {
      const nextLabel = entry.label ?? existingChart.label;
      const nextKey = entry.key ?? existingChart.key;
      const nextProjectIds =
        projectId && !existingChart.projectIds.includes(projectId)
          ? [...existingChart.projectIds, projectId]
          : existingChart.projectIds;
      const nextTags =
        entry.tags && entry.tags.length > 0
          ? Array.from(new Set([...existingChart.tags, ...entry.tags]))
          : existingChart.tags;

      const keyChanged =
        nextKey?.pitchClass !== existingChart.key?.pitchClass ||
        nextKey?.display !== existingChart.key?.display ||
        nextKey?.quality !== existingChart.key?.quality;

      const chartModified =
        existingChart.bookPage !== entry.bookPage ||
        existingChart.pageCount !== entry.pageCount ||
        existingChart.label !== nextLabel ||
        keyChanged ||
        existingChart.pdfId !== undefined ||
        existingChart.writtenFor !== undefined ||
        nextProjectIds !== existingChart.projectIds ||
        nextTags.length !== existingChart.tags.length;

      if (chartModified) {
        const updatedChart = ChartSchema.parse({
          ...existingChart,
          bookPage: entry.bookPage,
          pageCount: entry.pageCount,
          label: nextLabel,
          key: nextKey,
          pdfId: undefined,
          writtenFor: undefined,
          projectIds: nextProjectIds,
          tags: nextTags,
          updatedAt: Date.now(),
        });
        chartsToPut.push(updatedChart);
        updatedCharts++;
      }
    } else {
      const newChart = ChartSchema.parse({
        id: crypto.randomUUID(),
        songId: song.id,
        bookId,
        bookPage: entry.bookPage,
        pageCount: entry.pageCount,
        label: entry.label,
        key: entry.key,
        projectIds: projectId ? [projectId] : [],
        supersededPdfHashes: [],
        tags: entry.tags ?? [],
        updatedAt: Date.now(),
      });
      chartsToPut.push(newChart);
      createdCharts++;
    }
  }

  if (songsToPutById.size > 0) {
    await tables.songs.bulkPut(Array.from(songsToPutById.values()));
  }
  if (chartsToPut.length > 0) {
    await tables.charts.bulkPut(chartsToPut);
  }

  const orphanIds: string[] = [];
  for (const remaining of existingBySongId.values()) {
    for (const orphan of remaining) {
      orphanIds.push(orphan.id);
    }
  }

  if (orphanIds.length > 0) {
    const referencedChartIds = new Set<string>();
    const setlists = await tables.setlists.toArray();
    for (const setlist of setlists) {
      for (const item of setlist.items) {
        if (item.kind === 'chart') {
          referencedChartIds.add(item.chartId);
        }
      }
    }

    const annotations = await tables.annotations.where('chartId').anyOf(orphanIds).toArray();
    for (const annotation of annotations) {
      referencedChartIds.add(annotation.chartId);
    }

    const deletableOrphanIds = orphanIds.filter((id) => !referencedChartIds.has(id));
    if (deletableOrphanIds.length > 0) {
      await tables.charts.bulkDelete(deletableOrphanIds);
      prunedCharts = deletableOrphanIds.length;
    }
  }

  return {
    createdSongs,
    reusedSongs,
    createdCharts,
    updatedCharts,
    prunedCharts,
  };
}

/**
 * Imports a fakebook index from CSV text, creating a Book, Song records, and Chart records.
 * Optionally attaches a physical PDF scan if provided.
 */
export async function importFakebookFromCsv({
  bookTitle,
  csvText,
  igbBookCode,
  pdfFile,
  writtenFor = 'C',
  projectId,
  db = defaultDb,
  blobStore = defaultBlobStore,
  getPageCount,
}: ImportFakebookFromCsvParams): Promise<ImportFakebookFromCsvResult> {
  const parsedEntries = parseCsvIndex(csvText);

  let pdfHash: string | undefined;
  let pdfPageCount = 0;

  if (pdfFile) {
    pdfHash = await sha256Hex(pdfFile.bytes);
    if (!(await blobStore.has(pdfHash))) {
      await blobStore.put(pdfHash, pdfFile.bytes);
    }
    pdfPageCount = await resolvePdfPageCount(pdfFile.bytes, getPageCount);
  }

  let book!: Book;
  let pdfRecord: PdfFile | undefined;
  let createdSongs = 0;
  let reusedSongs = 0;
  let createdCharts = 0;

  await withLibrary(
    db,
    'rw',
    ['books', 'pdfFiles', 'songs', 'charts', 'setlists', 'annotations'],
    async (tables) => {
      const bookId = igbBookCode ? `book:${igbBookCode.toLowerCase()}` : crypto.randomUUID();
      const existingBook = await tables.books.get(bookId);

      if (existingBook) {
        const projectIds =
          projectId && !existingBook.projectIds.includes(projectId)
            ? [...existingBook.projectIds, projectId]
            : existingBook.projectIds;
        book = {
          ...existingBook,
          title: bookTitle,
          igbBookCode: igbBookCode ?? existingBook.igbBookCode,
          projectIds,
          updatedAt: Date.now(),
        };
        await putBook(book, db);
      } else {
        book = {
          id: bookId,
          title: bookTitle,
          igbBookCode,
          projectIds: projectId ? [projectId] : [],
          updatedAt: Date.now(),
        };
        await putBook(book, db);
      }

      if (pdfFile && pdfHash) {
        const existingPdf = await tables.pdfFiles.get(pdfHash);
        if (existingPdf) {
          const projectIds =
            projectId && !existingPdf.projectIds.includes(projectId)
              ? [...existingPdf.projectIds, projectId]
              : existingPdf.projectIds;
          pdfRecord = {
            ...existingPdf,
            bookId: book.id,
            kind: 'fakebook',
            writtenFor: writtenFor ?? existingPdf.writtenFor,
            projectIds,
          };
          await putPdfFile(pdfRecord, db);
        } else {
          pdfRecord = {
            id: pdfHash,
            filename: pdfFile.name,
            aliases: [],
            pageCount: pdfPageCount,
            byteSize: pdfFile.bytes.byteLength,
            bookId: book.id,
            kind: 'fakebook',
            writtenFor,
            projectIds: projectId ? [projectId] : [],
            pageAnchors: [],
            createdAt: Date.now(),
          };
          await putPdfFile(pdfRecord, db);
        }
      }

      const normalizedEntries: NormalizedBookIndexEntry[] = parsedEntries.map((entry) => ({
        title: entry.title,
        bookPage: entry.startPage,
        pageCount: entry.pageCount,
        key: entry.key ? (parseMusicalKey(entry.key) ?? undefined) : undefined,
        composer: entry.composer,
        lyricist: entry.lyricist,
        year: entry.year,
      }));

      const syncResult = await syncBookIndexEntries(book.id, normalizedEntries, {
        projectId,
        tables,
      });
      createdSongs = syncResult.createdSongs;
      reusedSongs = syncResult.reusedSongs;
      createdCharts = syncResult.createdCharts;
    },
  );

  return {
    book,
    pdfFile: pdfRecord,
    createdSongs,
    reusedSongs,
    createdCharts,
  };
}

export interface ImportFakebookFromOutlineParams {
  bookTitle: string;
  pdfBytes: Uint8Array;
  pdfFilename: string;
  writtenFor?: InstrumentTransposition;
  projectId?: string;
  db?: HipFolioDb;
  blobStore?: BlobStore;
  getOutlineAndPageCount?: (bytes: Uint8Array) => Promise<{
    outline: PdfOutlineItem[];
    pageCount: number;
  }>;
}

export interface ImportFakebookFromOutlineResult {
  book: Book;
  pdfFile: PdfFile;
  createdSongs: number;
  reusedSongs: number;
  createdCharts: number;
  /**
   * True when this PDF was already linked to an existing Book and the import
   * was a no-op. Callers can direct the user to the existing Book (for example
   * through Manage Books) instead of reporting a fresh creation.
   */
  existingBook?: boolean;
}

// Abort rather than complete a write transaction if it finds a late no-op:
// withLibrary advances the revision on every successful 'rw' callback.
class OutlineBookAlreadyExists extends Error {
  constructor(readonly result: ImportFakebookFromOutlineResult) {
    super('PDF is already linked to a Book');
  }
}

async function checkOutlineImportPdf(
  tables: Pick<LibraryTables, 'books' | 'pdfFiles'>,
  pdfHash: string,
  pdfFilename: string,
): Promise<ImportFakebookFromOutlineResult | undefined> {
  const existingPdf = await tables.pdfFiles.get(pdfHash);
  if (!existingPdf) return;

  const prefix = `Cannot import "${pdfFilename}" from PDF bookmarks:`;
  if (existingPdf.kind === 'standalone') {
    throw new Error(
      `${prefix} this PDF is already registered as a standalone PDF. Use Manage Books to link it to a Book scan or manage the existing PDF instead.`,
    );
  }
  if (existingPdf.kind === 'flattened-setlist') {
    throw new Error(
      `${prefix} this PDF is already registered as a flattened setlist PDF. Use Manage Books to manage the existing PDF instead.`,
    );
  }
  if (!existingPdf.bookId) {
    throw new Error(
      `${prefix} this PDF is already registered without a Book link. Use Manage Books to link or repair the Book scan instead.`,
    );
  }

  const book = await tables.books.get(existingPdf.bookId);
  if (!book) {
    throw new Error(
      `${prefix} its linked Book is missing. Use Manage Books to repair the Book scan instead.`,
    );
  }

  return {
    book,
    pdfFile: existingPdf,
    createdSongs: 0,
    reusedSongs: 0,
    createdCharts: 0,
    existingBook: true,
  };
}

function flattenOutline(items: PdfOutlineItem[]): Array<{ title: string; pageNumber: number }> {
  const result: Array<{ title: string; pageNumber: number }> = [];

  function recurse(list: PdfOutlineItem[]) {
    for (const item of list) {
      const trimmedTitle = item.title?.trim() ?? '';
      if (item.pageNumber !== null && item.pageNumber >= 1 && trimmedTitle.length > 0) {
        result.push({ title: trimmedTitle, pageNumber: item.pageNumber });
      }
      if (item.items && item.items.length > 0) {
        recurse(item.items);
      }
    }
  }

  recurse(items);
  return result;
}

/**
 * Extracts the document bookmarks (outline) from a PDF and imports them as a fakebook index.
 * Flattens all outline entries with valid page numbers and infers page count between consecutive entries.
 */
export async function importFakebookFromOutline({
  bookTitle,
  pdfBytes,
  pdfFilename,
  writtenFor = 'C',
  projectId,
  db = defaultDb,
  blobStore = defaultBlobStore,
  getOutlineAndPageCount,
}: ImportFakebookFromOutlineParams): Promise<ImportFakebookFromOutlineResult> {
  const epoch = await readResetEpoch(db);
  const pdfHash = await sha256Hex(pdfBytes);
  const inspect = (tables: Pick<LibraryTables, 'books' | 'pdfFiles'>) =>
    checkOutlineImportPdf(tables, pdfHash, pdfFilename);
  const preflight = () => withLibrary(db, 'r', ['books', 'pdfFiles'], inspect);
  const preliminary = await preflight();
  if (preliminary) return preliminary;

  let outline: PdfOutlineItem[];
  let pageCount: number;

  if (getOutlineAndPageCount) {
    const res = await getOutlineAndPageCount(pdfBytes);
    outline = res.outline;
    pageCount = res.pageCount;
  } else {
    const handle = await pdfJsRenderer.openDocument(pdfBytes);
    try {
      outline = await handle.getOutline();
      pageCount = handle.pageCount;
    } finally {
      await handle.dispose();
    }
  }

  const flattened = flattenOutline(outline);
  const entriesWithPageCount = flattened.map((entry, i) => {
    let inferred: number;
    if (i < flattened.length - 1) {
      const diff = flattened[i + 1].pageNumber - entry.pageNumber;
      inferred = Math.max(1, diff);
    } else {
      inferred = Math.max(1, pageCount - entry.pageNumber + 1);
    }
    return {
      title: entry.title,
      pageNumber: entry.pageNumber,
      pageCount: inferred,
    };
  });

  const publish = async (tables: Pick<LibraryTables, 'songs'>) => {
    let createdSongs = 0;
    let reusedSongs = 0;
    let createdCharts = 0;
    const bookId = crypto.randomUUID();
    const book: Book = {
      id: bookId,
      title: bookTitle,
      projectIds: projectId ? [projectId] : [],
      updatedAt: Date.now(),
    };
    await putBook(book, db);

    const pdfFile: PdfFile = {
      id: pdfHash,
      filename: pdfFilename,
      aliases: [],
      pageCount,
      byteSize: pdfBytes.byteLength,
      bookId,
      kind: 'fakebook',
      writtenFor,
      projectIds: projectId ? [projectId] : [],
      pageAnchors: [],
      createdAt: Date.now(),
    };
    await putPdfFile(pdfFile, db);

    const existingSongs = await tables.songs.toArray();
    const songByNormTitle = new Map<string, Song>();
    for (const s of existingSongs) {
      songByNormTitle.set(s.normalizedTitle, s);
    }

    for (const entry of entriesWithPageCount) {
      const norm = normalizeTitle(entry.title);
      let song = songByNormTitle.get(norm);

      if (!song) {
        song = {
          id: crypto.randomUUID(),
          title: entry.title,
          normalizedTitle: norm,
          aliases: [],
          tags: [],
          updatedAt: Date.now(),
        };
        await putSong(song, db);
        songByNormTitle.set(norm, song);
        createdSongs++;
      } else {
        reusedSongs++;
      }

      const chart: Chart = {
        id: crypto.randomUUID(),
        songId: song.id,
        bookId,
        bookPage: entry.pageNumber,
        pageCount: entry.pageCount,
        projectIds: projectId ? [projectId] : [],
        supersededPdfHashes: [],
        tags: [],
        updatedAt: Date.now(),
      };
      await putChart(chart, db);
      createdCharts++;
    }
    return { book, pdfFile, createdSongs, reusedSongs, createdCharts };
  };

  return await withBlobMutationLock(async () => {
    await assertResetEpoch(epoch, db);
    // Parsing ran without the lock. Another import may now own this hash.
    const current = await preflight();
    if (current) return current;

    let writeIdbBlob: (() => Promise<void>) | undefined;
    let writeExternalBlob: (() => Promise<void>) | undefined;
    if (blobStore instanceof IdbBlobStore) {
      writeIdbBlob = async () => {
        if (!(await blobStore.has(pdfHash))) await blobStore.putUnlocked(pdfHash, pdfBytes);
      };
    } else if (!(await blobStore.has(pdfHash))) {
      if (blobStore instanceof AutoBlobStore) {
        const { opfsAvailable, opfsHas } = await blobStore.prepareForRelink(pdfHash);
        if (!opfsAvailable) {
          writeIdbBlob = async () => {
            if (!(await blobStore.hasInIdb(pdfHash))) await blobStore.putInIdb(pdfHash, pdfBytes);
          };
        } else if (!opfsHas && !(await blobStore.hasInIdb(pdfHash))) {
          writeExternalBlob = () => blobStore.putInOpfs(pdfHash, pdfBytes);
        }
      } else if (blobStore instanceof OpfsBlobStore) {
        writeExternalBlob = () => blobStore.putUnlocked(pdfHash, pdfBytes);
      } else {
        writeExternalBlob = () => blobStore.put(pdfHash, pdfBytes);
      }
    }

    if (writeExternalBlob) {
      // OPFS probing may have yielded to metadata-only edits.
      const afterProbe = await preflight();
      if (afterProbe) return afterProbe;
      await writeExternalBlob();
    }

    try {
      return await withLibrary(
        db,
        'rw',
        ['books', 'pdfFiles', 'songs', 'charts'],
        async (tables) => {
          await assertResetEpoch(epoch, db);
          const existing = await inspect(tables);
          if (existing) throw new OutlineBookAlreadyExists(existing);
          // Keep same-DB blob writes in the metadata transaction for rollback.
          await writeIdbBlob?.();
          return await publish(tables);
        },
        [db.control, ...(writeIdbBlob ? [db.blobs] : [])],
      );
    } catch (error) {
      if (error instanceof OutlineBookAlreadyExists) return error.result;
      throw error;
    }
  });
}

function normalizeBookMatchKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function getBookMatchKeys(book: Book): Set<string> {
  const keys = new Set<string>();
  const add = (val?: string) => {
    if (!val) return;
    const norm = normalizeBookMatchKey(val);
    if (norm) keys.add(norm);
  };
  add(book.igbBookCode);
  add(book.id);
  add(book.id.replace(/^book:/i, ''));
  add(book.title);
  return keys;
}

function getManifestItemMatchKeys(item: CuratedIndexManifestItem): Set<string> {
  const keys = new Set<string>();
  const add = (val?: string) => {
    if (!val) return;
    const norm = normalizeBookMatchKey(val);
    if (norm) keys.add(norm);
  };
  add(item.igbBookCode);
  add(item.bookId);
  add(item.bookId.replace(/^book:/i, ''));
  add(item.filename.replace(/\.json$/i, ''));
  add(item.title);
  if (item.filenameAliases) {
    for (const alias of item.filenameAliases) {
      add(alias);
    }
  }
  return keys;
}

export interface FilenameBookMatchResult {
  matchedBook?: Book;
  manifestMatch?: CuratedIndexManifestItem;
  writtenFor: InstrumentTransposition;
  transpositionDetected: boolean;
}

/**
 * Matches a dropped PDF filename (or path) to an installed Book and/or curated manifest entry,
 * detecting the instrument transposition and stripping transposition tokens before matching.
 */
export function matchFilenameToCuratedBook(
  filename: string,
  manifest: CuratedIndexManifest | null,
  existingBooks: Book[],
): FilenameBookMatchResult {
  const detection = detectTranspositionFromPath(filename);
  const transpositionDetected = detection.transposition !== null;
  const writtenFor: InstrumentTransposition = detection.transposition ?? 'C';

  const cleanKey = normalizeBookMatchKey(detection.cleanTitle);
  const rawStem = filename.replace(/\.pdf$/i, '').trim();
  const rawKey = normalizeBookMatchKey(rawStem);

  const candidateKeys = cleanKey ? [cleanKey] : [];
  if (rawKey && rawKey !== cleanKey) {
    candidateKeys.push(rawKey);
  }

  let matchedBook: Book | undefined;
  let manifestMatch: CuratedIndexManifestItem | undefined;

  for (const key of candidateKeys) {
    if (!matchedBook) {
      matchedBook = existingBooks.find((b) => getBookMatchKeys(b).has(key));
    }
    if (!manifestMatch && manifest) {
      manifestMatch = manifest.indexes.find((idx) => getManifestItemMatchKeys(idx).has(key));
    }
    if (matchedBook || manifestMatch) {
      break;
    }
  }

  // Cross-link matchedBook and manifestMatch so callers always get both when available
  if (matchedBook && !manifestMatch && manifest) {
    const targetBookId = matchedBook.id;
    manifestMatch = manifest.indexes.find((idx) => idx.bookId === targetBookId);
  } else if (manifestMatch && !matchedBook) {
    const targetBookId = manifestMatch.bookId;
    matchedBook = existingBooks.find((b) => b.id === targetBookId);
  }

  return {
    matchedBook,
    manifestMatch,
    writtenFor,
    transpositionDetected,
  };
}

/**
 * Finds the best matching KnownPdfScan calibration profile for a given transposition and pageCount.
 * Prefers an exact (writtenFor, pageCount) match; otherwise falls back to a unique pageCount match.
 */
export function findMatchingKnownScan(
  knownScans: KnownPdfScan[] | undefined,
  writtenFor: InstrumentTransposition,
  pageCount: number,
): KnownPdfScan | undefined {
  if (!knownScans || knownScans.length === 0) return undefined;

  const exact = knownScans.find(
    (scan) => scan.writtenFor === writtenFor && scan.pageCount === pageCount,
  );
  if (exact) return exact;

  const samePageCount = knownScans.filter((scan) => scan.pageCount === pageCount);
  if (samePageCount.length === 1) return samePageCount[0];

  return undefined;
}

function resolveSeededCalibration(params: {
  pageOffset?: number;
  pageAnchors?: PageAnchor[];
  missingBookPages?: number[];
  matchedKnownScan?: KnownPdfScan;
}): {
  pageAnchors: PageAnchor[];
  missingBookPages: number[] | undefined;
  usedKnownScan: boolean;
} {
  const { pageOffset, pageAnchors, missingBookPages, matchedKnownScan } = params;

  const hasExplicitAnchors = pageAnchors !== undefined && pageAnchors.length > 0;
  const hasExplicitOffset = pageOffset !== undefined;
  const hasExplicitMissing = missingBookPages !== undefined;

  let resolvedAnchors: PageAnchor[] = [];
  let usedKnownScan = false;

  if (hasExplicitAnchors) {
    resolvedAnchors = [...pageAnchors].sort((a, b) => a.bookPage - b.bookPage);
  } else if (hasExplicitOffset) {
    if (pageOffset !== 0) {
      resolvedAnchors = [
        {
          bookPage: Math.max(1, 1 - pageOffset),
          pdfPage: Math.max(1, 1 + pageOffset),
        },
      ];
    }
  } else if (matchedKnownScan) {
    usedKnownScan = true;
    if (matchedKnownScan.pageAnchors.length > 0) {
      resolvedAnchors = [...matchedKnownScan.pageAnchors].sort((a, b) => a.bookPage - b.bookPage);
    } else if (matchedKnownScan.pageOffset !== undefined && matchedKnownScan.pageOffset !== 0) {
      resolvedAnchors = [
        {
          bookPage: Math.max(1, 1 - matchedKnownScan.pageOffset),
          pdfPage: Math.max(1, 1 + matchedKnownScan.pageOffset),
        },
      ];
    }
  }

  let rawMissing: number[] | undefined;
  if (hasExplicitMissing) {
    rawMissing = missingBookPages;
  } else if (matchedKnownScan && matchedKnownScan.missingBookPages.length > 0) {
    rawMissing = matchedKnownScan.missingBookPages;
    usedKnownScan = true;
  }

  const normalizedMissing =
    rawMissing && rawMissing.length > 0
      ? Array.from(new Set(rawMissing)).sort((a, b) => a - b)
      : undefined;

  return {
    pageAnchors: resolvedAnchors,
    missingBookPages: normalizedMissing,
    usedKnownScan,
  };
}

export interface LinkPdfToBookParams {
  bookId: string;
  pdfBytes: Uint8Array;
  pdfFilename: string;
  writtenFor: InstrumentTransposition;
  replaceExistingForInstrument?: boolean;
  pageOffset?: number;
  pageAnchors?: PageAnchor[];
  missingBookPages?: number[];
  knownScans?: KnownPdfScan[];
  db?: HipFolioDb;
  blobStore?: BlobStore;
  getPageCount?: (bytes: Uint8Array) => Promise<number>;
}

export interface LinkPdfToBookResult {
  pdfFile: PdfFile;
  unlinkedPreviousPdfId?: string;
  updatedCharts: number;
  appliedKnownScan?: KnownPdfScan;
}

interface AffectedChartReplacement {
  chart: Chart;
  clearPdfId: boolean;
  clearWrittenFor: boolean;
}

function collectAffectedCharts(
  charts: Chart[],
  replacedPdfId: string,
  replacedInstrument: InstrumentTransposition,
): AffectedChartReplacement[] {
  const affected: AffectedChartReplacement[] = [];

  for (const chart of charts) {
    // Chord charts have no PDF scan.
    if (chart.chordChart) {
      continue;
    }

    if (chart.pdfId !== undefined) {
      // Explicit PDF override takes precedence; only the replaced scan is affected.
      if (chart.pdfId !== replacedPdfId) {
        continue;
      }
      affected.push({
        chart,
        clearPdfId: true,
        clearWrittenFor: chart.writtenFor === replacedInstrument,
      });
      continue;
    }

    if (chart.writtenFor !== undefined) {
      if (chart.writtenFor !== replacedInstrument) {
        continue;
      }
      affected.push({
        chart,
        clearPdfId: false,
        clearWrittenFor: true,
      });
      continue;
    }

    affected.push({
      chart,
      clearPdfId: false,
      clearWrittenFor: false,
    });
  }

  return affected;
}

function mergeSupersededHash(existing: string[], replacedPdfId: string): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const hash of existing) {
    if (!seen.has(hash)) {
      seen.add(hash);
      merged.push(hash);
    }
  }
  if (!seen.has(replacedPdfId)) {
    merged.push(replacedPdfId);
  }
  return merged;
}

/**
 * Links or upgrades a physical PDF scan for a Book.
 *
 * If replacing an existing scan for that transposition, unlinks the previous PDF
 * row (retaining it and its blob), links the new scan, and records the replaced
 * hash in `supersededPdfHashes` only on affected Charts while clearing matching
 * explicit overrides. Unrelated overrides, Chart IDs, Setlists, PageAnnotations,
 * and calibration are preserved. If any affected Chart already records the
 * incoming hash, the replacement is rejected before any writes.
 */
export async function linkPdfToBook({
  bookId,
  pdfBytes,
  pdfFilename,
  writtenFor,
  replaceExistingForInstrument = true,
  pageOffset,
  pageAnchors,
  missingBookPages,
  knownScans,
  db = defaultDb,
  blobStore = defaultBlobStore,
  getPageCount,
}: LinkPdfToBookParams): Promise<LinkPdfToBookResult> {
  const pdfHash = await sha256Hex(pdfBytes);
  // Page count extraction is a pure read and can happen outside the metadata
  // transaction.
  const pageCount = await resolvePdfPageCount(pdfBytes, getPageCount);

  const matchedKnownScan = findMatchingKnownScan(knownScans, writtenFor, pageCount);
  const seeded = resolveSeededCalibration({
    pageOffset,
    pageAnchors,
    missingBookPages,
    matchedKnownScan,
  });

  let newPdf!: PdfFile;
  let unlinkedPreviousPdfId: string | undefined;
  let updatedCharts = 0;
  let appliedKnownScan: KnownPdfScan | undefined;

  const scanTables = ['books', 'pdfFiles', 'charts'] as const;
  const readRelink = async (tables: Pick<LibraryTables, (typeof scanTables)[number]>) => {
    const book = await tables.books.get(bookId);
    if (!book) throw new Error(`Book "${bookId}" not found`);

    const existingPdfs = await tables.pdfFiles.where('bookId').equals(bookId).toArray();
    const oldPdf = existingPdfs.find((p) => p.writtenFor === writtenFor);
    const replacedPdf =
      replaceExistingForInstrument && oldPdf && oldPdf.id !== pdfHash ? oldPdf : undefined;
    const affectedCharts = replacedPdf
      ? collectAffectedCharts(
          await tables.charts.where('bookId').equals(bookId).toArray(),
          replacedPdf.id,
          writtenFor,
        )
      : [];
    if (affectedCharts.some(({ chart }) => (chart.supersededPdfHashes ?? []).includes(pdfHash))) {
      throw new Error(
        `Requested scan hash "${pdfHash}" was previously superseded for this Book/instrument (Book "${bookId}", instrument ${writtenFor}) and cannot be reactivated`,
      );
    }
    return { book, oldPdf, replacedPdf, affectedCharts };
  };

  await withBlobMutationLock(async () => {
    let autoIdbFallback = false;
    if (!(blobStore instanceof IdbBlobStore)) {
      // Reject known invalid relinks before touching OPFS, and recheck in the
      // write transaction so edits made during the probe are never overwritten.
      await withLibrary(db, 'r', scanTables, readRelink);
      if (blobStore instanceof AutoBlobStore) {
        // The active catalog may already select a private restore object.
        // Check through AutoBlobStore before considering any legacy writes.
        if (!(await blobStore.has(pdfHash))) {
          const prepared = await blobStore.prepareForRelink(pdfHash);
          autoIdbFallback = !prepared.opfsAvailable;
          if (prepared.opfsAvailable && !prepared.opfsHas && !(await blobStore.hasInIdb(pdfHash))) {
            await blobStore.putInOpfs(pdfHash, pdfBytes);
          }
        }
      } else if (!(await blobStore.has(pdfHash))) {
        if (blobStore instanceof OpfsBlobStore) await blobStore.putUnlocked(pdfHash, pdfBytes);
        else await blobStore.put(pdfHash, pdfBytes);
      }
    }

    await withLibrary(
      db,
      'rw',
      scanTables,
      async (tables) => {
        const { book, oldPdf, replacedPdf, affectedCharts } = await readRelink(tables);
        // Same-DB fallback writes roll back with the relink metadata.
        if (blobStore instanceof AutoBlobStore && autoIdbFallback) {
          if (!(await blobStore.hasInIdb(pdfHash))) await blobStore.putInIdb(pdfHash, pdfBytes);
        } else if (blobStore instanceof IdbBlobStore && !(await blobStore.has(pdfHash))) {
          await blobStore.putUnlocked(pdfHash, pdfBytes);
        }

        if (replacedPdf) {
          await putPdfFile(
            {
              ...replacedPdf,
              bookId: undefined,
            },
            db,
          );
          unlinkedPreviousPdfId = replacedPdf.id;
        }

        const existingPdf = await tables.pdfFiles.get(pdfHash);
        if (existingPdf) {
          const projectIds = Array.from(new Set([...existingPdf.projectIds, ...book.projectIds]));
          const aliases =
            existingPdf.filename !== pdfFilename && !existingPdf.aliases.includes(pdfFilename)
              ? [...existingPdf.aliases, pdfFilename]
              : existingPdf.aliases;

          const hasExistingCalibration =
            existingPdf.pageAnchors.length > 0 || (existingPdf.missingBookPages?.length ?? 0) > 0;

          const resolvedAnchors = hasExistingCalibration
            ? existingPdf.pageAnchors
            : seeded.pageAnchors.length > 0
              ? seeded.pageAnchors
              : (oldPdf?.pageAnchors ?? []);

          const resolvedMissingPages = hasExistingCalibration
            ? existingPdf.missingBookPages
            : (seeded.missingBookPages ?? oldPdf?.missingBookPages);

          if (!hasExistingCalibration && seeded.usedKnownScan && matchedKnownScan) {
            appliedKnownScan = matchedKnownScan;
          }

          newPdf = {
            ...existingPdf,
            filename: existingPdf.filename,
            aliases,
            bookId,
            kind: 'fakebook',
            writtenFor,
            projectIds,
            pageAnchors: resolvedAnchors,
            ...(resolvedMissingPages !== undefined
              ? { missingBookPages: resolvedMissingPages }
              : {}),
          };
          await putPdfFile(newPdf, db);
        } else {
          const resolvedAnchors =
            seeded.pageAnchors.length > 0 ? seeded.pageAnchors : (oldPdf?.pageAnchors ?? []);
          const resolvedMissingPages = seeded.missingBookPages ?? oldPdf?.missingBookPages;

          if (seeded.usedKnownScan && matchedKnownScan) {
            appliedKnownScan = matchedKnownScan;
          }

          newPdf = {
            id: pdfHash,
            filename: pdfFilename,
            aliases: [],
            pageCount,
            byteSize: pdfBytes.byteLength,
            bookId,
            kind: 'fakebook',
            writtenFor,
            projectIds: [...book.projectIds],
            pageAnchors: resolvedAnchors,
            ...(resolvedMissingPages !== undefined
              ? { missingBookPages: resolvedMissingPages }
              : {}),
            createdAt: Date.now(),
          };
          await putPdfFile(newPdf, db);
        }

        if (replacedPdf) {
          for (const affected of affectedCharts) {
            const chart = affected.chart;
            const existingHistory = chart.supersededPdfHashes ?? [];
            const alreadyRecorded = existingHistory.includes(replacedPdf.id);
            if (alreadyRecorded && !affected.clearPdfId && !affected.clearWrittenFor) {
              continue;
            }

            const updatedChart: Chart = {
              ...chart,
              supersededPdfHashes: mergeSupersededHash(existingHistory, replacedPdf.id),
              updatedAt: Date.now(),
            };
            if (affected.clearPdfId) {
              delete updatedChart.pdfId;
            }
            if (affected.clearWrittenFor) {
              delete updatedChart.writtenFor;
            }
            await putChart(updatedChart, db);
            updatedCharts++;
          }
        }
      },
      [db.blobs],
    );
  }, false);

  return {
    pdfFile: newPdf,
    unlinkedPreviousPdfId,
    updatedCharts,
    appliedKnownScan,
  };
}

function getCuratedIndexesBaseUrl(baseUrl?: string): string {
  if (baseUrl) {
    return baseUrl.replace(/\/+$/, '');
  }
  const rawBase = (import.meta.env?.BASE_URL ?? '/').replace(/\/+$/, '');
  return `${rawBase}/indexes`;
}

async function fetchJsonWithOptionalTimeout(
  url: string,
  errorPrefix: string,
  timeoutMs?: number,
): Promise<unknown> {
  const controller = timeoutMs !== undefined && timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = controller
      ? await fetch(url, { signal: controller.signal })
      : await fetch(url);
    if (!response.ok) {
      throw new Error(`${errorPrefix}: ${response.status} ${response.statusText}`);
    }
    return await response.json();
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Fetches the curated fakebook index manifest from public/indexes/manifest.json.
 */
export async function fetchCuratedIndexManifest(
  baseUrl?: string,
  options?: { timeoutMs?: number },
): Promise<CuratedIndexManifest> {
  let url: string;
  if (!baseUrl) {
    url = `${getCuratedIndexesBaseUrl()}/manifest.json`;
  } else if (baseUrl.endsWith('.json')) {
    url = baseUrl;
  } else {
    url = `${baseUrl.replace(/\/+$/, '')}/manifest.json`;
  }

  const data = await fetchJsonWithOptionalTimeout(
    url,
    'Failed to fetch curated index manifest',
    options?.timeoutMs,
  );
  return CuratedIndexManifestSchema.parse(data);
}

/**
 * Fetches a single curated book index file by filename or URL.
 */
export async function fetchCuratedBookIndexFile(
  filenameOrUrl: string,
  baseUrl?: string,
  options?: { timeoutMs?: number },
): Promise<CuratedBookIndexFile> {
  let url: string;
  if (/^https?:\/\//i.test(filenameOrUrl)) {
    url = filenameOrUrl;
  } else if (baseUrl?.endsWith('.json')) {
    url = baseUrl;
  } else if (baseUrl) {
    url = `${baseUrl.replace(/\/+$/, '')}/${filenameOrUrl.replace(/^\/+/, '')}`;
  } else {
    url = `${getCuratedIndexesBaseUrl()}/${filenameOrUrl.replace(/^\/+/, '')}`;
  }

  const data = await fetchJsonWithOptionalTimeout(
    url,
    'Failed to fetch curated book index file',
    options?.timeoutMs,
  );
  return CuratedBookIndexFileSchema.parse(data);
}

export interface ImportUnindexedBookParams {
  pdfFilename: string;
  pdfBytes: Uint8Array;
  bookTitle?: string;
  writtenFor?: InstrumentTransposition;
  projectId?: string;
  db?: HipFolioDb;
  blobStore?: BlobStore;
  getPageCount?: (bytes: Uint8Array) => Promise<number>;
}

export interface ImportUnindexedBookResult {
  book: Book;
  pdfFile: PdfFile;
  song: Song;
  chart: Chart;
}

/**
 * Imports an unindexed physical fakebook PDF, creating a Book, Song, PdfFile, and full-book Chart.
 * This makes the PDF immediately readable from page 1 to pageCount and linkable to an index later.
 */
export async function importUnindexedBook({
  pdfFilename,
  pdfBytes,
  bookTitle,
  writtenFor = 'C',
  projectId,
  db = defaultDb,
  blobStore = defaultBlobStore,
  getPageCount,
}: ImportUnindexedBookParams): Promise<ImportUnindexedBookResult> {
  const title =
    bookTitle ||
    pdfFilename
      .replace(/\.pdf$/i, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() ||
    'Untitled Fakebook';

  const pdfHash = await sha256Hex(pdfBytes);
  if (!(await blobStore.has(pdfHash))) {
    await blobStore.put(pdfHash, pdfBytes);
  }
  const rawPageCount = await resolvePdfPageCount(pdfBytes, getPageCount);
  const pageCount = Math.max(1, rawPageCount);

  let book!: Book;
  let pdfFile!: PdfFile;
  let song!: Song;
  let chart!: Chart;

  await withLibrary(db, 'rw', ['books', 'pdfFiles', 'songs', 'charts'], async (tables) => {
    const bookId = crypto.randomUUID();
    book = {
      id: bookId,
      title,
      projectIds: projectId ? [projectId] : [],
      updatedAt: Date.now(),
    };
    await putBook(book, db);

    const existingPdf = await tables.pdfFiles.get(pdfHash);
    if (existingPdf) {
      const projectIds =
        projectId && !existingPdf.projectIds.includes(projectId)
          ? [...existingPdf.projectIds, projectId]
          : existingPdf.projectIds;
      pdfFile = {
        ...existingPdf,
        bookId: book.id,
        kind: 'fakebook',
        writtenFor: writtenFor ?? existingPdf.writtenFor,
        projectIds,
      };
      await putPdfFile(pdfFile, db);
    } else {
      pdfFile = {
        id: pdfHash,
        filename: pdfFilename,
        aliases: [],
        pageCount,
        byteSize: pdfBytes.byteLength,
        bookId: book.id,
        kind: 'fakebook',
        writtenFor,
        projectIds: projectId ? [projectId] : [],
        pageAnchors: [],
        createdAt: Date.now(),
      };
      await putPdfFile(pdfFile, db);
    }

    const norm = normalizeTitle(title);
    const existingSong = await tables.songs.where('normalizedTitle').equals(norm).first();
    if (existingSong) {
      song = existingSong;
    } else {
      song = {
        id: crypto.randomUUID(),
        title,
        normalizedTitle: norm,
        aliases: [],
        tags: [],
        updatedAt: Date.now(),
      };
      await putSong(song, db);
    }

    chart = {
      id: crypto.randomUUID(),
      songId: song.id,
      bookId: book.id,
      bookPage: 1,
      pageCount,
      projectIds: projectId ? [projectId] : [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: Date.now(),
    };
    await putChart(chart, db);
  });

  return {
    book,
    pdfFile,
    song,
    chart,
  };
}

export interface InstallOrUpdateCuratedIndexOptions {
  projectId?: string;
  db?: HipFolioDb;
}

export interface InstallCuratedIndexResult {
  book: Book;
  installedCharts: number;
  updatedCharts: number;
  createdSongs: number;
  reusedSongs: number;
}

/**
 * Installs or updates a curated fakebook index in IndexedDB without modifying existing PDF scan links,
 * pageAnchors, Setlists, or PageAnnotations.
 */
export async function installOrUpdateCuratedIndex(
  indexFile: CuratedBookIndexFile,
  options: InstallOrUpdateCuratedIndexOptions = {},
): Promise<InstallCuratedIndexResult> {
  const validated = CuratedBookIndexFileSchema.parse(indexFile);
  const { projectId, db = defaultDb } = options;

  let book!: Book;
  let installedCharts = 0;
  let updatedCharts = 0;
  let createdSongs = 0;
  let reusedSongs = 0;

  await withLibrary(
    db,
    'rw',
    ['books', 'pdfFiles', 'songs', 'charts', 'setlists', 'annotations'],
    async (tables) => {
      const existingBook = await tables.books.get(validated.bookId);

      if (existingBook) {
        const projectIds =
          projectId && !existingBook.projectIds.includes(projectId)
            ? [...existingBook.projectIds, projectId]
            : existingBook.projectIds;
        book = {
          ...existingBook,
          title: validated.title,
          igbBookCode: validated.igbBookCode ?? existingBook.igbBookCode,
          indexVersion: validated.indexVersion,
          projectIds,
          updatedAt: Date.now(),
        };
        await putBook(book, db);
      } else {
        book = {
          id: validated.bookId,
          title: validated.title,
          igbBookCode: validated.igbBookCode,
          indexVersion: validated.indexVersion,
          projectIds: projectId ? [projectId] : [],
          updatedAt: Date.now(),
        };
        await putBook(book, db);
      }

      const normalizedEntries: NormalizedBookIndexEntry[] = validated.entries.map((entry) => {
        let parsedKey: MusicalKey | undefined;
        if (entry.key) {
          if (typeof entry.key === 'string') {
            parsedKey = parseMusicalKey(entry.key) ?? undefined;
          } else {
            parsedKey = entry.key;
          }
        }
        return {
          title: entry.title,
          bookPage: entry.bookPage,
          pageCount: entry.pageCount,
          key: parsedKey,
          composer: entry.composer,
          lyricist: entry.lyricist,
          year: entry.year,
          copyrightStatus: entry.copyrightStatus,
          aliases: entry.aliases,
          tags: entry.tags,
        };
      });

      const syncResult = await syncBookIndexEntries(validated.bookId, normalizedEntries, {
        projectId,
        tables,
      });
      installedCharts = syncResult.createdCharts;
      updatedCharts = syncResult.updatedCharts;
      createdSongs = syncResult.createdSongs;
      reusedSongs = syncResult.reusedSongs;
    },
  );

  return {
    book,
    installedCharts,
    updatedCharts,
    createdSongs,
    reusedSongs,
  };
}

/**
 * Silently reconciles any already-installed curated books against the bundled
 * manifest on app startup whenever a canonical index fix bumps `indexVersion`.
 * Preserves linked PDFs, custom page anchors, keys, and setlists.
 */
export async function syncInstalledCuratedIndexes(options?: {
  db?: HipFolioDb;
  baseUrl?: string;
  timeoutMs?: number;
}): Promise<string[]> {
  const targetDb = options?.db ?? defaultDb;
  const baseUrl = options?.baseUrl;
  const timeoutMs = options?.timeoutMs ?? 3500;
  const updatedBookIds: string[] = [];

  try {
    const installedBooks = await withLibrary(targetDb, 'r', ['books'], ({ books }) =>
      books.toArray(),
    );
    if (installedBooks.length === 0) return updatedBookIds;

    const manifest = await fetchCuratedIndexManifest(baseUrl, { timeoutMs });
    const manifestByBookId = new Map(manifest.indexes.map((m) => [m.bookId, m]));

    for (const book of installedBooks) {
      const entry = manifestByBookId.get(book.id);
      if (!entry) continue;
      if ((book.indexVersion ?? 0) >= entry.indexVersion) continue;

      try {
        const indexFile = await fetchCuratedBookIndexFile(entry.filename, baseUrl, { timeoutMs });
        await installOrUpdateCuratedIndex(indexFile, { db: targetDb });
        updatedBookIds.push(book.id);
      } catch {
        // Ignore per-book fetch/sync errors (e.g. offline before precache completes)
      }
    }
  } catch {
    // Never block or crash app startup if manifest fetch fails
  }

  return updatedBookIds;
}
