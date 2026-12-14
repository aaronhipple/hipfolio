import Dexie, { type Table } from 'dexie';
import type { z } from 'zod';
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
  PageAnnotation,
  PdfFile,
  Project,
  Setlist,
  Song,
} from '../model/types';

export interface IdbBlobRecord {
  hash: string;
  bytes: Uint8Array;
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
