import { effect, signal } from '@preact/signals';
import { liveQuery } from 'dexie';
import type { AppSettings, Book, Chart, PdfFile, Project, Setlist, Song } from '../model/types';
import { db, type HipFolioDb, putAppSettings } from '../storage/db';

export const projectsSignal = signal<Project[]>([]);
export const booksSignal = signal<Book[]>([]);
export const pdfFilesSignal = signal<PdfFile[]>([]);
export const songsSignal = signal<Song[]>([]);
export const chartsSignal = signal<Chart[]>([]);
export const setlistsSignal = signal<Setlist[]>([]);
export const settingsSignal = signal<AppSettings>({
  id: 'app',
  theme: 'stage',
  activeInstrument: 'C',
  cueRotateForMultiPage: true,
  landscapeSpreadStep: 2,
  autoCropMargins: false,
  multiPageScrollMode: 'paged',
  pedalNextKeys: ['ArrowRight', 'ArrowDown', 'PageDown', ' '],
  pedalPrevKeys: ['ArrowLeft', 'ArrowUp', 'PageUp'],
});
export const dbReadySignal = signal<boolean>(false);

export type AppView = 'library' | 'setlist' | 'reader' | 'transfer' | 'settings';
export const activeView = signal<AppView>('library');
export const selectedProjectId = signal<string | null>(null);
export const selectedSetlistId = signal<string | null>(null);

export interface ReaderState {
  setlistId: string | null;
  itemIndex: number;
  chartId: string | null;
  audibleChartId: string | null;
}

export const readerState = signal<ReaderState>({
  setlistId: null,
  itemIndex: 0,
  chartId: null,
  audibleChartId: null,
});

let activeDb: HipFolioDb = db;

export function openChartInReader(chartId: string): void {
  readerState.value = {
    setlistId: null,
    itemIndex: 0,
    chartId,
    audibleChartId: null,
  };
  activeView.value = 'reader';
}

export function openSetlistInReader(setlistId: string, startIndex = 0): void {
  selectedSetlistId.value = setlistId;
  const setlist = setlistsSignal.value.find((s) => s.id === setlistId);
  const item = setlist?.items[startIndex];
  const chartId = item && item.kind === 'chart' ? item.chartId : null;

  readerState.value = {
    setlistId,
    itemIndex: startIndex,
    chartId,
    audibleChartId: null,
  };
  activeView.value = 'reader';
}

export function openAudibleInReader(chartId: string): void {
  readerState.value = {
    ...readerState.value,
    audibleChartId: chartId,
  };
  activeView.value = 'reader';
}

export function returnToSetlist(): void {
  readerState.value = {
    ...readerState.value,
    audibleChartId: null,
  };
}

export function closeReader(): void {
  const hasSetlist = Boolean(readerState.value.setlistId);
  readerState.value = {
    ...readerState.value,
    audibleChartId: null,
  };
  activeView.value = hasSetlist ? 'setlist' : 'library';
}

export async function updateSettings(
  patch: Partial<AppSettings>,
  targetDb: HipFolioDb = activeDb,
): Promise<void> {
  const updated: AppSettings = {
    ...settingsSignal.value,
    ...patch,
    id: settingsSignal.value.id || 'app',
  };
  await putAppSettings(updated, targetDb);
  settingsSignal.value = updated;
}

export function getChartEffectiveProjectIds(
  chart: Chart,
  pdfFiles: PdfFile[],
  books: Book[],
): string[] {
  const projectIds = new Set<string>(chart.projectIds ?? []);

  if (chart.pdfId) {
    const pdf = pdfFiles.find((p) => p.id === chart.pdfId);
    if (pdf?.projectIds) {
      for (const pid of pdf.projectIds) {
        projectIds.add(pid);
      }
    }
    if (pdf?.bookId) {
      const pdfBook = books.find((b) => b.id === pdf.bookId);
      if (pdfBook?.projectIds) {
        for (const pid of pdfBook.projectIds) {
          projectIds.add(pid);
        }
      }
    }
  }

  if (chart.bookId) {
    const book = books.find((b) => b.id === chart.bookId);
    if (book?.projectIds) {
      for (const pid of book.projectIds) {
        projectIds.add(pid);
      }
    }
  }

  return Array.from(projectIds);
}

export function startAppStateSync(targetDb: HipFolioDb = db): () => void {
  activeDb = targetDb;

  const subscriptions = [
    liveQuery(() => targetDb.projects.toArray()).subscribe({
      next: (val) => {
        projectsSignal.value = val;
      },
      error: (err) => {
        console.error('Dexie liveQuery error (projects):', err);
      },
    }),
    liveQuery(() => targetDb.books.toArray()).subscribe({
      next: (val) => {
        booksSignal.value = val;
      },
      error: (err) => {
        console.error('Dexie liveQuery error (books):', err);
      },
    }),
    liveQuery(() => targetDb.pdfFiles.toArray()).subscribe({
      next: (val) => {
        pdfFilesSignal.value = val;
      },
      error: (err) => {
        console.error('Dexie liveQuery error (pdfFiles):', err);
      },
    }),
    liveQuery(() => targetDb.songs.toArray()).subscribe({
      next: (val) => {
        songsSignal.value = val;
      },
      error: (err) => {
        console.error('Dexie liveQuery error (songs):', err);
      },
    }),
    liveQuery(() => targetDb.charts.toArray()).subscribe({
      next: (val) => {
        chartsSignal.value = val;
      },
      error: (err) => {
        console.error('Dexie liveQuery error (charts):', err);
      },
    }),
    liveQuery(() => targetDb.setlists.toArray()).subscribe({
      next: (val) => {
        setlistsSignal.value = val;
      },
      error: (err) => {
        console.error('Dexie liveQuery error (setlists):', err);
      },
    }),
    liveQuery(async () => {
      return await targetDb.settings.get('app');
    }).subscribe({
      next: (val) => {
        if (val) {
          settingsSignal.value = val;
        }
      },
      error: (err) => {
        console.error('Dexie liveQuery error (settings):', err);
      },
    }),
  ];

  const disposeThemeEffect = effect(() => {
    const theme = settingsSignal.value.theme;
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.dataset.theme = theme;
    }
  });

  dbReadySignal.value = true;

  return () => {
    disposeThemeEffect();
    for (const sub of subscriptions) {
      sub.unsubscribe();
    }
    dbReadySignal.value = false;
  };
}
