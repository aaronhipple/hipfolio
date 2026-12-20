import { effect } from '@preact/signals';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import { sharedDocCache, sharedPageCache } from '../pdf/docCache';
import { createDb, type HipFolioDb, libraryBank, putProject } from '../storage/db';
import {
  booksSignal,
  chartsSignal,
  hydrateAppState,
  isHydratedSignal,
  pdfFilesSignal,
  projectsSignal,
  setlistsSignal,
  settingsSignal,
  songsSignal,
  startAppStateSync,
} from './appState';

function resetSignals(): void {
  projectsSignal.value = [];
  booksSignal.value = [];
  pdfFilesSignal.value = [];
  songsSignal.value = [];
  chartsSignal.value = [];
  setlistsSignal.value = [];
  settingsSignal.value = { ...DEFAULT_APP_SETTINGS };
  isHydratedSignal.value = false;
}

function project(id: string, name: string) {
  return { id, name, color: '#3b82f6', updatedAt: 1 };
}

describe('appState active-generation hydration and sync', () => {
  const databases: HipFolioDb[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const db of databases.splice(0)) {
      await db.delete();
    }
    resetSignals();
    vi.restoreAllMocks();
  });

  it('hydrates one coherent snapshot and updates signals in one batch', async () => {
    resetSignals();
    const db = createDb(`appstate-batch-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await db.projects.put(project('p1', 'Project One'));
    await db.books.put({ id: 'b1', title: 'Book One', projectIds: ['p1'], updatedAt: 1 });
    await db.settings.put({ ...DEFAULT_APP_SETTINGS, id: 'app', theme: 'dark' });

    const pageClear = vi.spyOn(sharedPageCache, 'clear');
    const docClear = vi.spyOn(sharedDocCache, 'clear').mockResolvedValue(undefined);

    let effectRuns = 0;
    const stopEffect = effect(() => {
      void projectsSignal.value;
      void booksSignal.value;
      void pdfFilesSignal.value;
      void songsSignal.value;
      void chartsSignal.value;
      void setlistsSignal.value;
      void settingsSignal.value;
      effectRuns++;
    });
    const runsBeforeHydration = effectRuns;

    await hydrateAppState(db);

    expect(effectRuns).toBe(runsBeforeHydration + 1);
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p1']);
    expect(booksSignal.value.map((row) => row.id)).toEqual(['b1']);
    expect(settingsSignal.value.theme).toBe('dark');
    expect(isHydratedSignal.value).toBe(true);
    expect(pageClear).toHaveBeenCalledTimes(1);
    expect(docClear).toHaveBeenCalledTimes(1);
    stopEffect();
  });

  it('treats staging-bank writes as silent and refreshes on publication', async () => {
    resetSignals();
    const db = createDb(`appstate-generation-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await db.projects.put(project('p-a', 'Active A'));

    const pageClear = vi.spyOn(sharedPageCache, 'clear');
    const docClear = vi.spyOn(sharedDocCache, 'clear').mockResolvedValue(undefined);

    const cleanup = startAppStateSync(db);
    cleanups.push(cleanup);
    await vi.waitFor(() => expect(isHydratedSignal.value).toBe(true));
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-a']);
    pageClear.mockClear();
    docClear.mockClear();

    let observableRuns = 0;
    const stopEffect = effect(() => {
      void projectsSignal.value;
      observableRuns++;
    });
    const runsBeforeStaging = observableRuns;

    // Staging writes go straight to the inactive bank without touching control.
    await libraryBank(db, 'B').projects.put(project('p-b', 'Published B'));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-a']);
    expect(observableRuns).toBe(runsBeforeStaging);
    expect(pageClear).not.toHaveBeenCalled();
    expect(docClear).not.toHaveBeenCalled();

    await db.transaction('rw', db.libraryControl, async () => {
      await db.libraryControl.put({ id: 'library', bank: 'B', revision: 1 });
    });

    await vi.waitFor(() => expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-b']));
    expect(pageClear).toHaveBeenCalled();
    expect(docClear).toHaveBeenCalled();

    // Ordinary active-bank mutations refresh data without invalidating PDF caches.
    pageClear.mockClear();
    docClear.mockClear();
    await putProject(project('p-b2', 'Second B'), db);
    await vi.waitFor(() =>
      expect(projectsSignal.value.map((row) => row.id).sort()).toEqual(['p-b', 'p-b2']),
    );
    expect(pageClear).not.toHaveBeenCalled();
    expect(docClear).not.toHaveBeenCalled();
    stopEffect();
  });

  it('throws on failed manual refresh and preserves the previous snapshot', async () => {
    resetSignals();
    const db = createDb(`appstate-failure-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await db.projects.put(project('p-old', 'Old'));
    await db.settings.put({ ...DEFAULT_APP_SETTINGS, id: 'app', theme: 'light' });

    await hydrateAppState(db);
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-old']);
    expect(settingsSignal.value.theme).toBe('light');

    const getSpy = vi
      .spyOn(db.control, 'get')
      .mockRejectedValueOnce(new Error('metadata read failed'));
    await expect(hydrateAppState(db)).rejects.toThrow('metadata read failed');
    getSpy.mockRestore();

    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-old']);
    expect(settingsSignal.value.theme).toBe('light');
    expect(isHydratedSignal.value).toBe(true);

    await putProject(project('p-new', 'New'), db);
    await hydrateAppState(db);
    expect(projectsSignal.value.map((row) => row.id)).toContain('p-new');
  });

  it('migrates legacy charts before initial hydration and writes the marker through the active bank', async () => {
    resetSignals();
    const db = createDb(`appstate-migration-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await db.charts.put({
      id: 'legacy-chart',
      songId: 'song-1',
      pdfId: 'hash-c',
      writtenFor: 'C',
      instrumentTranspositions: { C: 'hash-c', Bb: 'hash-bb' },
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1,
    } as unknown as Parameters<typeof db.charts.put>[0]);

    const cleanup = startAppStateSync(db);
    cleanups.push(cleanup);

    await vi.waitFor(() => expect(isHydratedSignal.value).toBe(true));
    expect(chartsSignal.value).toHaveLength(2);
    expect(chartsSignal.value.map((chart) => chart.id)).toContain('legacy-chart');
    expect(await db.settings.get('migration_instrument_transpositions_v1')).toMatchObject({
      id: 'migration_instrument_transpositions_v1',
    });
  });
});
