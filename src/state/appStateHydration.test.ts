import { effect } from '@preact/signals';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import { sharedDocCache, sharedPageCache } from '../pdf/docCache';
import { advanceResetEpoch, createDb, type HipFolioDb, putProject } from '../storage/db';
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

describe('appState coherent snapshot application', () => {
  const databases: HipFolioDb[] = [];

  afterEach(async () => {
    for (const db of databases.splice(0)) {
      await db.delete();
    }
    resetSignals();
    vi.restoreAllMocks();
  });

  it('applies all library signals in a single batch', async () => {
    resetSignals();
    const db = createDb(`appstate-batch-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await db.projects.put(project('p1', 'Project'));
    await db.books.put({ id: 'b1', title: 'Book', projectIds: [], updatedAt: 1 });
    await db.settings.put({ ...DEFAULT_APP_SETTINGS, id: 'app', theme: 'dark' });

    let runs = 0;
    const stopEffect = effect(() => {
      void projectsSignal.value;
      void booksSignal.value;
      void pdfFilesSignal.value;
      void songsSignal.value;
      void chartsSignal.value;
      void setlistsSignal.value;
      void settingsSignal.value;
      runs++;
    });
    const runsBefore = runs;

    await hydrateAppState(db);

    expect(runs).toBe(runsBefore + 1);
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p1']);
    expect(booksSignal.value.map((row) => row.id)).toEqual(['b1']);
    expect(settingsSignal.value.theme).toBe('dark');
    stopEffect();
  });

  it('does not apply an older delayed result after a newer snapshot', async () => {
    resetSignals();
    const db = createDb(`appstate-order-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await putProject(project('p-old', 'Old'), db);

    const originalTransaction = db.transaction.bind(db);
    let delayFirst = true;
    let releaseOld!: () => void;
    let markOldCaptured!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const oldCaptured = new Promise<void>((resolve) => {
      markOldCaptured = resolve;
    });
    db.transaction = ((...args: Parameters<typeof originalTransaction>) => {
      const result = originalTransaction(...args);
      if (!delayFirst) return result;
      delayFirst = false;
      return result.then(async (value) => {
        markOldCaptured();
        await oldGate;
        return value;
      });
    }) as typeof db.transaction;

    const older = hydrateAppState(db);
    await oldCaptured;

    await db.projects.clear();
    await putProject(project('p-new', 'New'), db);
    await hydrateAppState(db);
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-new']);

    releaseOld();
    await older;
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-new']);
  });

  it('preserves prior signals and throws when refresh fails', async () => {
    resetSignals();
    const db = createDb(`appstate-failure-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await db.projects.put(project('p-old', 'Old'));
    await db.settings.put({ ...DEFAULT_APP_SETTINGS, id: 'app', theme: 'light' });

    await hydrateAppState(db);
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-old']);

    const pageClear = vi.spyOn(sharedPageCache, 'clear');
    const docClear = vi.spyOn(sharedDocCache, 'clear').mockResolvedValue(undefined);
    pageClear.mockClear();
    docClear.mockClear();

    const getSpy = vi
      .spyOn(db.control, 'get')
      .mockRejectedValueOnce(new Error('metadata read failed'));
    await expect(hydrateAppState(db)).rejects.toThrow('metadata read failed');
    getSpy.mockRestore();

    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-old']);
    expect(settingsSignal.value.theme).toBe('light');
    expect(isHydratedSignal.value).toBe(true);
    expect(pageClear).not.toHaveBeenCalled();
    expect(docClear).not.toHaveBeenCalled();
  });

  it('accepts a reset epoch with a lower revision and invalidates PDF caches', async () => {
    resetSignals();
    const db = createDb(`appstate-reset-${crypto.randomUUID()}`);
    databases.push(db);
    await db.open();
    await db.projects.put(project('p-old', 'Old'));
    await db.libraryControl.put({ id: 'library', bank: 'A', revision: 5 });
    await hydrateAppState(db);
    expect(projectsSignal.value.map((row) => row.id)).toEqual(['p-old']);

    const pageClear = vi.spyOn(sharedPageCache, 'clear');
    const docClear = vi.spyOn(sharedDocCache, 'clear').mockResolvedValue(undefined);
    pageClear.mockClear();
    docClear.mockClear();

    await advanceResetEpoch(db);
    await db.transaction('rw', [db.projects, db.libraryControl], async () => {
      await db.projects.clear();
      await db.libraryControl.put({ id: 'library', bank: 'A', revision: 0 });
    });
    await hydrateAppState(db);

    expect(projectsSignal.value).toEqual([]);
    expect(pageClear).toHaveBeenCalled();
    expect(docClear).toHaveBeenCalled();
  });
});
