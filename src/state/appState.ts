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
export const selectedBookId = signal<string | null>(null);
export const selectedSetlistId = signal<string | null>(null);

export interface ReaderState {
  setlistId: string | null;
  itemIndex: number;
  chartId: string | null;
  audibleChartId: string | null;
}

export const defaultReaderState: ReaderState = {
  setlistId: null,
  itemIndex: 0,
  chartId: null,
  audibleChartId: null,
};

export const readerState = signal<ReaderState>({ ...defaultReaderState });

export interface NavigationHistoryState {
  view: AppView;
  activeSetlistId: string | null;
  reader: ReaderState;
}

export function currentNavigationSnapshot(): NavigationHistoryState {
  return {
    view: activeView.value,
    activeSetlistId: selectedSetlistId.value,
    reader: { ...readerState.value },
  };
}

export const currentSnapshot = currentNavigationSnapshot;

let isRestoringHistory = false;
let historySyncInitialized = false;

function pushHistoryState(): void {
  if (isRestoringHistory || typeof window === 'undefined') return;
  try {
    window.history.pushState(currentNavigationSnapshot(), '');
  } catch {
    // ignore in restricted environments
  }
}

function replaceHistoryState(): void {
  if (isRestoringHistory || typeof window === 'undefined') return;
  try {
    window.history.replaceState(currentNavigationSnapshot(), '');
  } catch {
    // ignore in restricted environments
  }
}

const VALID_VIEWS: ReadonlySet<string> = new Set<AppView>([
  'library',
  'setlist',
  'reader',
  'transfer',
  'settings',
]);

function isValidView(val: unknown): val is AppView {
  return typeof val === 'string' && VALID_VIEWS.has(val);
}

function handlePopState(event: PopStateEvent): void {
  isRestoringHistory = true;
  try {
    const raw = event.state as Partial<NavigationHistoryState> | null | undefined;
    if (raw && typeof raw === 'object' && isValidView(raw.view)) {
      activeView.value = raw.view;
      selectedSetlistId.value = raw.activeSetlistId ?? null;
      readerState.value = raw.reader
        ? {
            setlistId: raw.reader.setlistId ?? null,
            itemIndex: raw.reader.itemIndex ?? 0,
            chartId: raw.reader.chartId ?? null,
            audibleChartId: raw.reader.audibleChartId ?? null,
          }
        : { ...defaultReaderState };
    } else {
      activeView.value = 'library';
      selectedSetlistId.value = null;
      readerState.value = { ...defaultReaderState };
    }
  } finally {
    isRestoringHistory = false;
  }
}

export function initHistorySync(): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  if (!historySyncInitialized) {
    historySyncInitialized = true;
    try {
      window.history.replaceState(currentNavigationSnapshot(), '');
    } catch {
      // ignore in restricted environments
    }
    window.addEventListener('popstate', handlePopState);
  }
  return () => {
    window.removeEventListener('popstate', handlePopState);
    historySyncInitialized = false;
  };
}

if (typeof window !== 'undefined') {
  initHistorySync();
}

export function resetNavigationState(): void {
  activeView.value = 'library';
  selectedSetlistId.value = null;
  readerState.value = { ...defaultReaderState };
}

let activeDb: HipFolioDb = db;

export function openSetlist(setlistId: string): void {
  selectedSetlistId.value = setlistId;
  activeView.value = 'setlist';
  pushHistoryState();
}

export function openSettings(): void {
  activeView.value = 'settings';
  pushHistoryState();
}

export function openTransfer(): void {
  activeView.value = 'transfer';
  pushHistoryState();
}

export function closeSetlist(): void {
  activeView.value = 'library';
  selectedSetlistId.value = null;
  replaceHistoryState();
}

export function openLibrary(): void {
  activeView.value = 'library';
  replaceHistoryState();
}

export const goHome = openLibrary;

export function openChartInReader(chartId: string): void {
  readerState.value = {
    setlistId: null,
    itemIndex: 0,
    chartId,
    audibleChartId: null,
  };
  activeView.value = 'reader';
  pushHistoryState();
}

export function switchChartInReader(chartId: string): void {
  if (readerState.value.audibleChartId) {
    readerState.value = {
      ...readerState.value,
      audibleChartId: chartId,
    };
  } else {
    readerState.value = {
      ...readerState.value,
      chartId,
    };
  }
  replaceHistoryState();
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
  pushHistoryState();
}

export function openAudibleInReader(chartId: string): void {
  readerState.value = {
    ...readerState.value,
    audibleChartId: chartId,
  };
  activeView.value = 'reader';
  pushHistoryState();
}

export function returnToSetlist(): void {
  readerState.value = {
    ...readerState.value,
    audibleChartId: null,
  };
  replaceHistoryState();
}

export function closeReader(): void {
  const hasSetlist = Boolean(readerState.value.setlistId);
  readerState.value = {
    ...readerState.value,
    audibleChartId: null,
  };
  activeView.value = hasSetlist ? 'setlist' : 'library';
  replaceHistoryState();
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
