import Dexie, { type DBCore, type Middleware, type Table } from 'dexie';
import type * as z from 'zod/mini';
import {
  AppSettingsSchema,
  AudioTrackSchema,
  BookSchema,
  ChartSchema,
  PageAnnotationSchema,
  PdfFileSchema,
  ProjectSchema,
  SetlistSchema,
  SongSchema,
} from '../model/schemas';
import type {
  AppSettings,
  AudioTrack,
  Book,
  Chart,
  InstrumentTransposition,
  PageAnnotation,
  PdfFile,
  Project,
  Setlist,
  Song,
} from '../model/types';
import { beginWriteActivity } from '../state/writeActivity';

export interface IdbBlobRecord {
  hash: string;
  bytes: Uint8Array;
}

function createDbWriteActivityMiddleware(): Middleware<DBCore> {
  return {
    stack: 'dbcore',
    name: 'HipFolioWriteActivity',
    create(down) {
      const activeTransactions = new WeakMap<object, () => void>();
      return {
        ...down,
        table(tableName: string) {
          const downTable = down.table(tableName);
          return {
            ...downTable,
            mutate(req) {
              const transKey = req.trans as object;
              let release = activeTransactions.get(transKey);
              if (!release) {
                release = beginWriteActivity();
                const trans = req.trans as unknown as {
                  addEventListener?: (type: string, listener: () => void) => void;
                  removeEventListener?: (type: string, listener: () => void) => void;
                };
                const onDone = () => {
                  trans.removeEventListener?.('complete', onDone);
                  trans.removeEventListener?.('abort', onDone);
                  const current = activeTransactions.get(transKey);
                  if (current) {
                    activeTransactions.delete(transKey);
                    current();
                  }
                };
                activeTransactions.set(transKey, release);
                trans.addEventListener?.('complete', onDone);
                trans.addEventListener?.('abort', onDone);
              }
              try {
                return downTable.mutate(req);
              } catch (error) {
                const current = activeTransactions.get(transKey);
                if (current) {
                  activeTransactions.delete(transKey);
                  current();
                }
                throw error;
              }
            },
          };
        },
      };
    },
  };
}

export class HipFolioDb extends Dexie {
  books!: Table<Book, string>;
  pdfFiles!: Table<PdfFile, string>;
  songs!: Table<Song, string>;
  charts!: Table<Chart, string>;
  projects!: Table<Project, string>;
  setlists!: Table<Setlist, string>;
  audioTracks!: Table<AudioTrack, string>;
  annotations!: Table<PageAnnotation, string>;
  settings!: Table<AppSettings, string>;
  blobs!: Table<IdbBlobRecord, string>;

  constructor(dbName = 'HipFolioDb') {
    super(dbName);
    this.use(createDbWriteActivityMiddleware());
    this.version(1).stores({
      books: 'id, title, *projectIds, updatedAt',
      pdfFiles: 'id, filename, bookId, writtenFor, *projectIds, createdAt',
      songs: 'id, normalizedTitle, title, *tags, updatedAt',
      charts: 'id, songId, bookId, pdfId, *projectIds, *supersededPdfHashes, *tags, updatedAt',
      projects: 'id, name',
      setlists: 'id, projectId, name, updatedAt',
      audioTracks: 'id, songId, chartId, *projectIds, createdAt',
      annotations: 'id, chartId, pageIndex, [chartId+pageIndex], updatedAt',
      settings: 'id',
      blobs: 'hash',
    });
  }
}

export function createDb(name?: string): HipFolioDb {
  return new HipFolioDb(name);
}

export const db = createDb();

export async function putBook(
  book: z.input<typeof BookSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = BookSchema.parse(book);
  return await targetDb.books.put(validated);
}

export async function putPdfFile(
  pdfFile: z.input<typeof PdfFileSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = PdfFileSchema.parse(pdfFile);
  return await targetDb.pdfFiles.put(validated);
}

export async function putSong(
  song: z.input<typeof SongSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = SongSchema.parse(song);
  return await targetDb.songs.put(validated);
}

export async function putChart(
  chart: z.input<typeof ChartSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = ChartSchema.parse(chart);
  return await targetDb.charts.put(validated);
}

export async function putProject(
  project: z.input<typeof ProjectSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = ProjectSchema.parse(project);
  return await targetDb.projects.put(validated);
}

export async function putSetlist(
  setlist: z.input<typeof SetlistSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = SetlistSchema.parse(setlist);
  return await targetDb.setlists.put(validated);
}

export async function putAudioTrack(
  audioTrack: z.input<typeof AudioTrackSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = AudioTrackSchema.parse(audioTrack);
  return await targetDb.audioTracks.put(validated);
}

export async function putAnnotation(
  annotation: z.input<typeof PageAnnotationSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = PageAnnotationSchema.parse(annotation);
  return await targetDb.annotations.put(validated);
}

export async function putAppSettings(
  settings: z.input<typeof AppSettingsSchema>,
  targetDb: HipFolioDb = db,
): Promise<string> {
  const validated = AppSettingsSchema.parse(settings);
  return await targetDb.settings.put(validated);
}

const VALID_TRANSPOSITIONS: ReadonlySet<InstrumentTransposition> = new Set<InstrumentTransposition>(
  ['C', 'Bb', 'Eb', 'Bass'],
);

/**
 * Idempotent, lossless migration from legacy `Chart.instrumentTranspositions` map
 * into clean sibling `Chart` records (1 Song → N sibling Charts).
 */
export async function migrateInstrumentTranspositionsToSiblingCharts(
  targetDb: HipFolioDb = db,
): Promise<number> {
  return await targetDb.transaction('rw', [targetDb.charts, targetDb.pdfFiles], async () => {
    const allCharts = await targetDb.charts.toArray();
    const legacyCharts = allCharts.filter((chart) => {
      const raw = chart as unknown as Record<string, unknown>;
      return 'instrumentTranspositions' in raw;
    });

    if (legacyCharts.length === 0) {
      return 0;
    }

    // Track existing (songId, pdfId) pairs so we never create duplicate siblings
    const existingSongPdfPairs = new Set<string>();
    for (const c of allCharts) {
      if (c.pdfId) {
        existingSongPdfPairs.add(`${c.songId}::${c.pdfId}`);
      }
    }

    let migratedCount = 0;

    for (const chart of legacyCharts) {
      const raw = chart as unknown as Record<string, unknown>;
      const transRaw = raw.instrumentTranspositions;
      const transEntries: Array<[InstrumentTransposition, string]> = [];

      if (transRaw && typeof transRaw === 'object' && !Array.isArray(transRaw)) {
        for (const [trans, pdfHash] of Object.entries(transRaw as Record<string, unknown>)) {
          if (
            VALID_TRANSPOSITIONS.has(trans as InstrumentTransposition) &&
            typeof pdfHash === 'string' &&
            pdfHash.length > 0
          ) {
            transEntries.push([trans as InstrumentTransposition, pdfHash]);
          }
        }
      }

      // Determine primary pdfId and matching writtenFor on the existing chart
      let primaryPdfId = chart.pdfId;
      let primaryWrittenFor = chart.writtenFor;

      if (!primaryPdfId && transEntries.length > 0) {
        const cEntry = transEntries.find(([t]) => t === 'C') ?? transEntries[0];
        primaryPdfId = cEntry[1];
        primaryWrittenFor = primaryWrittenFor ?? cEntry[0];
      } else if (primaryPdfId && !primaryWrittenFor) {
        const matchingEntry = transEntries.find(([, hash]) => hash === primaryPdfId);
        if (matchingEntry) {
          primaryWrittenFor = matchingEntry[0];
        }
      }

      // Create clean sibling charts for each additional [trans, pdfHash]
      for (const [trans, pdfHash] of transEntries) {
        if (pdfHash === primaryPdfId) continue;

        const pairKey = `${chart.songId}::${pdfHash}`;
        if (existingSongPdfPairs.has(pairKey)) continue;

        const pdfFile = await targetDb.pdfFiles.get(pdfHash);
        const pageCount =
          pdfFile && pdfFile.pageCount > 0 ? pdfFile.pageCount : Math.max(1, chart.pageCount);

        const siblingChart: Chart = {
          id: crypto.randomUUID(),
          songId: chart.songId,
          pdfId: pdfHash,
          label: chart.label,
          key: chart.key,
          writtenFor: trans,
          pdfStartPage: 1,
          pageCount,
          supersededPdfHashes: [],
          projectIds: [...(chart.projectIds ?? [])],
          tags: [...(chart.tags ?? [])],
          updatedAt: Date.now(),
        };

        await putChart(siblingChart, targetDb);
        existingSongPdfPairs.add(pairKey);
      }

      // Clean legacy instrumentTranspositions key off the existing chart
      const { instrumentTranspositions: _removed, ...cleanRaw } = raw;
      const cleanedChart: Chart = {
        ...(cleanRaw as unknown as Chart),
        pdfId: primaryPdfId,
        writtenFor: primaryWrittenFor,
      };
      await putChart(cleanedChart, targetDb);
      if (primaryPdfId) {
        existingSongPdfPairs.add(`${chart.songId}::${primaryPdfId}`);
      }
      migratedCount++;
    }

    return migratedCount;
  });
}
