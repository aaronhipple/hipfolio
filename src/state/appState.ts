import { batch, computed, signal } from '@preact/signals';
import { liveQuery } from 'dexie';
import { recordDiagnostic } from '../diagnostics/recorder';
import { buildLibrarySearchIndex, type LibrarySearchIndex } from '../engine/searchIndex';
import { AppSettingsSchema, DEFAULT_APP_SETTINGS } from '../model/schemas';
import type {
  AppSettings,
  Book,
  Chart,
  InstrumentTransposition,
  PdfFile,
  Project,
  Setlist,
  Song,
} from '../model/types';
import {
  db,
  type HipFolioDb,
  migrateInstrumentTranspositionsToSiblingCharts,
  putAppSettings,
} from '../storage/db';

const THEME_STORAGE_KEY = 'hipfolio.theme';

function readCachedTheme(): AppSettings['theme'] {
  try {
    const raw =
      typeof window !== 'undefined' ? window.localStorage?.getItem(THEME_STORAGE_KEY) : null;
    if (raw === 'dark' || raw === 'light' || raw === 'system') return raw;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_APP_SETTINGS.theme;
}

export function cacheThemePreference(theme: AppSettings['theme']): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem(THEME_STORAGE_KEY, theme);
    }
  } catch {
    // ignore storage errors
  }
}

function normalizeAppSettings(raw: unknown): AppSettings {
  const parsed = AppSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : { ...DEFAULT_APP_SETTINGS };
}

export const projectsSignal = signal<Project[]>([]);
export const booksSignal = signal<Book[]>([]);
export const pdfFilesSignal = signal<PdfFile[]>([]);
export const songsSignal = signal<Song[]>([]);
export const chartsSignal = signal<Chart[]>([]);
export const setlistsSignal = signal<Setlist[]>([]);
export const settingsSignal = signal<AppSettings>({
  ...DEFAULT_APP_SETTINGS,
  theme: readCachedTheme(),
});
export const dbReadySignal = signal<boolean>(false);
/** True once the initial IndexedDB snapshot has populated signals (prevents empty/onboarding flashes). */
export const isHydratedSignal = signal<boolean>(false);
export const hydrationFailedSignal = signal(false);

const CANONICAL_TRANSPOSITION_ORDER: readonly InstrumentTransposition[] = ['C', 'Bb', 'Eb', 'Bass'];

export const availableTranspositionsSignal = computed<InstrumentTransposition[]>(() => {
  const found = new Set<InstrumentTransposition>();
  for (const pdf of pdfFilesSignal.value) {
    if (pdf.writtenFor) {
      found.add(pdf.writtenFor);
    }
  }
  for (const chart of chartsSignal.value) {
    if (chart.writtenFor) {
      found.add(chart.writtenFor);
    }
  }
  return CANONICAL_TRANSPOSITION_ORDER.filter((inst) => found.has(inst));
});

/**
 * Shared pre-normalized reactive search index across Library, Setlist, Choose Chart,
 * and Stage Reader Audible drawer. Rebuilds only when library entities change—never on keystrokes.
 */
export const searchIndexSignal = computed<LibrarySearchIndex>(() =>
  buildLibrarySearchIndex({
    songs: songsSignal.value,
    charts: chartsSignal.value,
    books: booksSignal.value,
    projects: projectsSignal.value,
  }),
);

export type AppView = 'library' | 'setlist' | 'reader' | 'transfer' | 'settings';
export const activeView = signal<AppView>('library');
export const selectedProjectId = signal<string | null>(null);
export const selectedBookId = signal<string | null>(null);
export const selectedSetlistId = signal<string | null>(null);

export type PendingLibraryModal = 'import' | 'bookManager' | null;
export const pendingLibraryModalSignal = signal<PendingLibraryModal>(null);

export interface PendingShareImport {
  files: File[];
  irealLink?: string;
}
export const pendingShareImportSignal = signal<PendingShareImport | null>(null);

export interface ReaderState {
  setlistId: string | null;
  itemIndex: number;
  chartId: string | null;
  audibleChartId: string | null;
  queueChartIds?: string[];
  queueId?: string;
  queueLabel?: string;
  openLabelDock?: boolean;
  fromBook?: boolean;
}

const MAX_SESSION_QUEUES = 20;
const sessionQueuesById = new Map<string, string[]>();

function rememberSessionQueue(queueId: string, chartIds: string[]): void {
  if (sessionQueuesById.has(queueId)) {
    sessionQueuesById.delete(queueId);
  }
  sessionQueuesById.set(queueId, chartIds);
  if (sessionQueuesById.size > MAX_SESSION_QUEUES) {
    const oldestKey = sessionQueuesById.keys().next().value;
    if (oldestKey !== undefined) {
      sessionQueuesById.delete(oldestKey);
    }
  }
}

export const defaultReaderState: ReaderState = {
  setlistId: null,
  itemIndex: 0,
  chartId: null,
  audibleChartId: null,
  fromBook: undefined,
};

export const readerState = signal<ReaderState>({ ...defaultReaderState });

export interface NavigationHistoryState {
  view: AppView;
  activeSetlistId: string | null;
  reader: ReaderState;
}

export function currentNavigationSnapshot(): NavigationHistoryState {
  const currentReader = readerState.value;
  const shouldOmitQueueIds = Boolean(
    currentReader.queueChartIds && currentReader.queueChartIds.length > 100,
  );
  const snapshotReader: ReaderState = shouldOmitQueueIds
    ? (() => {
        const { queueChartIds: _omitted, ...rest } = currentReader;
        return rest;
      })()
    : { ...currentReader };
  return {
    view: activeView.value,
    activeSetlistId: selectedSetlistId.value,
    reader: snapshotReader,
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
      const restoredQueueChartIds = raw.reader
        ? (raw.reader.queueChartIds ??
          (raw.reader.queueId ? sessionQueuesById.get(raw.reader.queueId) : undefined))
        : undefined;
      readerState.value = raw.reader
        ? {
            setlistId: raw.reader.setlistId ?? null,
            itemIndex: raw.reader.itemIndex ?? 0,
            chartId: raw.reader.chartId ?? null,
            audibleChartId: raw.reader.audibleChartId ?? null,
            ...(restoredQueueChartIds ? { queueChartIds: restoredQueueChartIds } : {}),
            ...(raw.reader.queueId ? { queueId: raw.reader.queueId } : {}),
            ...(raw.reader.queueLabel !== undefined ? { queueLabel: raw.reader.queueLabel } : {}),
            ...(raw.reader.openLabelDock !== undefined
              ? { openLabelDock: raw.reader.openLabelDock }
              : {}),
            fromBook: raw.reader.fromBook ? true : undefined,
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

export function openChartInReader(chartId: string, options?: { fromBook?: boolean }): void {
  readerState.value = {
    setlistId: null,
    itemIndex: 0,
    chartId,
    audibleChartId: null,
    fromBook: options?.fromBook ? true : undefined,
  };
  activeView.value = 'reader';
  pushHistoryState();
}

export function openQueueInReader(
  chartIds: string[],
  options?: {
    startIndex?: number;
    openLabelDock?: boolean;
    fromBook?: boolean;
    queueLabel?: string;
  },
): void {
  if (chartIds.length === 0) return;
  const startIndex = Math.max(0, Math.min(options?.startIndex ?? 0, chartIds.length - 1));
  const queueId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  rememberSessionQueue(queueId, chartIds);
  readerState.value = {
    setlistId: null,
    itemIndex: startIndex,
    chartId: chartIds[startIndex],
    audibleChartId: null,
    queueChartIds: chartIds,
    queueId,
    queueLabel: options?.queueLabel,
    openLabelDock: options?.openLabelDock ?? false,
    fromBook: options?.fromBook ? true : undefined,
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
    fromBook: undefined,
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

export function buildBookProjectMap(books: Book[]): Map<string, ReadonlySet<string>> {
  const map = new Map<string, ReadonlySet<string>>();
  for (const book of books) {
    if (book.projectIds && book.projectIds.length > 0) {
      map.set(book.id, new Set(book.projectIds));
    }
  }
  return map;
}

export function chartBelongsToProject(
  chart: Chart,
  projectId: string,
  bookProjectMap: Map<string, ReadonlySet<string>>,
): boolean {
  if (chart.projectIds.includes(projectId)) return true;
  return chart.bookId ? (bookProjectMap.get(chart.bookId)?.has(projectId) ?? false) : false;
}

export function getChartEffectiveProjectIds(
  chart: Chart,
  _pdfFiles: PdfFile[],
  books: Book[],
): string[] {
  const projectIds = new Set<string>(chart.projectIds ?? []);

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

export async function hydrateAppState(targetDb: HipFolioDb = activeDb): Promise<void> {
  const [projects, books, pdfFiles, songs, charts, setlists, appSettings] = await Promise.all([
    targetDb.projects.toArray(),
    targetDb.books.toArray(),
    targetDb.pdfFiles.toArray(),
    targetDb.songs.toArray(),
    targetDb.charts.toArray(),
    targetDb.setlists.toArray(),
    targetDb.settings.get('app'),
  ]);

  batch(() => {
    projectsSignal.value = projects;
    booksSignal.value = books;
    pdfFilesSignal.value = pdfFiles;
    songsSignal.value = songs;
    chartsSignal.value = charts;
    setlistsSignal.value = setlists;
    if (appSettings) {
      settingsSignal.value = normalizeAppSettings(appSettings);
    }
  });
}

const MIGRATION_INSTRUMENT_TRANSPOSITIONS_ID = 'migration_instrument_transpositions_v1';

export function startAppStateSync(targetDb: HipFolioDb = db): () => void {
  activeDb = targetDb;

  let disposed = false;
  let subscriptions: Array<{ unsubscribe(): void }> = [];

  void (async () => {
    try {
      const migrationDone = await targetDb.settings.get(MIGRATION_INSTRUMENT_TRANSPOSITIONS_ID);
      if (migrationDone || disposed) return;
      await migrateInstrumentTranspositionsToSiblingCharts(targetDb);
      if (disposed) return;
      await targetDb
        .table<Record<string, unknown>, string>('settings')
        .put({ id: MIGRATION_INSTRUMENT_TRANSPOSITIONS_ID, completedAt: Date.now() });
    } catch (err) {
      console.error('Failed to migrate instrumentTranspositions:', err);
    }
  })();

  const attachSubscriptions = () => {
    if (disposed) return;
    subscriptions = [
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
            settingsSignal.value = normalizeAppSettings(val);
          }
        },
        error: (err) => {
          console.error('Dexie liveQuery error (settings):', err);
        },
      }),
    ];
  };

  const hydrateWithReconnect = async () => {
    hydrationFailedSignal.value = false;
    recordDiagnostic({ subsystem: 'hydration', phase: 'hydrate', outcome: 'started' }, true);
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (disposed) return;
      try {
        const [projects, books, pdfFiles, songs, charts, setlists, appSettings] =
          await targetDb.transaction(
            'r',
            [
              targetDb.projects,
              targetDb.books,
              targetDb.pdfFiles,
              targetDb.songs,
              targetDb.charts,
              targetDb.setlists,
              targetDb.settings,
            ],
            () =>
              Promise.all([
                targetDb.projects.toArray(),
                targetDb.books.toArray(),
                targetDb.pdfFiles.toArray(),
                targetDb.songs.toArray(),
                targetDb.charts.toArray(),
                targetDb.setlists.toArray(),
                targetDb.settings.get('app'),
              ]),
          );
        if (disposed) return;
        batch(() => {
          projectsSignal.value = projects;
          booksSignal.value = books;
          pdfFilesSignal.value = pdfFiles;
          songsSignal.value = songs;
          chartsSignal.value = charts;
          setlistsSignal.value = setlists;
          if (appSettings) {
            const normalized = normalizeAppSettings(appSettings);
            settingsSignal.value = normalized;
            cacheThemePreference(normalized.theme);
          }
          isHydratedSignal.value = true;
        });
        attachSubscriptions();
        recordDiagnostic({ subsystem: 'hydration', phase: 'hydrate', outcome: 'ok' }, true);
        return;
      } catch (err) {
        console.error(`Initial Dexie hydration error (attempt ${attempt + 1}):`, err);
        if (attempt < maxRetries && !disposed) {
          try {
            targetDb.close();
          } catch {
            // ignore close errors on an already-dead IDB handle
          }
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
          if (disposed) return;
          try {
            await targetDb.open();
          } catch {
            // next iteration will retry or fall through
          }
          continue;
        }
        if (!disposed) {
          isHydratedSignal.value = false;
          hydrationFailedSignal.value = true;
          recordDiagnostic(
            {
              subsystem: 'hydration',
              phase: 'hydrate',
              outcome: 'error',
              code: 'hydration-failed',
            },
            true,
            err,
          );
        }
      }
    }
  };

  void hydrateWithReconnect();

  dbReadySignal.value = true;

  return () => {
    disposed = true;
    for (const sub of subscriptions) {
      sub.unsubscribe();
    }
    subscriptions = [];
    dbReadySignal.value = false;
    isHydratedSignal.value = false;
    hydrationFailedSignal.value = false;
  };
}
