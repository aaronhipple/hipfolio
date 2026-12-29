import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '../model/schemas';
import type {
  Book,
  Chart,
  PdfFile,
  Project,
  Setlist,
  SetlistChartItem,
  SetlistPlaceholderItem,
  SetlistSectionItem,
  Song,
} from '../model/types';
import * as setlistService from '../services/setlistService';
import {
  booksSignal,
  chartsSignal,
  isHydratedSignal,
  pdfFilesSignal,
  projectsSignal,
  selectedSetlistId,
  setlistsSignal,
  settingsSignal,
  songsSignal,
  startAppStateSync,
} from '../state/appState';
import { blobStore } from '../storage/blobStore';
import {
  db,
  putAppSettings,
  putBook,
  putChart,
  putPdfFile,
  putProject,
  putSetlist,
  putSong,
  readLibraryControl,
} from '../storage/db';
import { renumberDefaultSections, SetlistView } from './SetlistView';
import * as setlistEdits from './setlist/saveSetlistEdit';

vi.mock('../pdf/docCache', () => ({
  sharedDocCache: {
    getOrOpenBlob: vi.fn().mockResolvedValue({
      numPages: 5,
      getPageDimensions: vi.fn().mockResolvedValue({ width: 600, height: 800 }),
      renderPage: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
      evict: vi.fn().mockResolvedValue(undefined),
    }),
  },
  sharedPageCache: {
    get: vi.fn(),
    set: vi.fn(),
    has: vi.fn().mockReturnValue(false),
    clear: vi.fn(),
  },
}));

const syncCleanups: Array<() => void> = [];

async function disconnectSync(): Promise<void> {
  for (const cleanup of syncCleanups.splice(0)) cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function stopSyncedLibrary(): Promise<void> {
  await disconnectSync();
  await db.delete();
}

async function persistSignalsAndSync(): Promise<void> {
  for (const cleanup of syncCleanups.splice(0)) cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await db.delete();
  await db.open();

  for (const project of projectsSignal.value) await putProject(project);
  for (const book of booksSignal.value) await putBook(book);
  for (const pdf of pdfFilesSignal.value) await putPdfFile(pdf);
  for (const song of songsSignal.value) await putSong(song);
  for (const chart of chartsSignal.value) await putChart(chart);
  for (const setlist of setlistsSignal.value) await putSetlist(setlist);
  await putAppSettings({ ...DEFAULT_APP_SETTINGS, ...settingsSignal.value });
  const cleanup = startAppStateSync(db);
  syncCleanups.push(cleanup);
  await vi.waitFor(() => expect(isHydratedSignal.value).toBe(true));
}

describe('SetlistView - Ephemeral Project Prioritization', () => {
  let container: HTMLDivElement;

  const mockProjects: Project[] = [
    { id: 'proj-1', name: 'Wedding Band', color: '#38bdf8' },
    { id: 'proj-2', name: 'Jazz Quartet', color: '#f472b6' },
  ];

  const mockSongs: Song[] = [
    {
      id: 'song-1',
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      aliases: [],
      tags: [],
      updatedAt: 1,
    },
    {
      id: 'song-2',
      title: 'Blue Bossa',
      normalizedTitle: 'blue bossa',
      aliases: [],
      tags: [],
      updatedAt: 1,
    },
  ];

  const mockCharts: Chart[] = [
    {
      id: 'chart-1',
      songId: 'song-1',
      pageCount: 1,
      projectIds: ['proj-1'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-2',
      songId: 'song-2',
      pageCount: 1,
      projectIds: ['proj-2'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
  ];

  const mockSetlist: Setlist = {
    id: 'setlist-1',
    name: 'Saturday Night Gig',
    items: [],
    updatedAt: 1,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    projectsSignal.value = mockProjects;
    songsSignal.value = mockSongs;
    chartsSignal.value = mockCharts;
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [mockSetlist];
    selectedSetlistId.value = mockSetlist.id;
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('does not render project assignment dropdown in header', () => {
    render(<SetlistView />, container);
    const headerProjectSelect = container.querySelector('header select');
    expect(headerProjectSelect).toBeNull();
  });

  it('renders ephemeral prioritize project select with All Projects and projects list', () => {
    render(<SetlistView />, container);
    const prioritizeSelect = container.querySelector(
      'select[aria-label="Prioritize project"]',
    ) as HTMLSelectElement | null;
    expect(prioritizeSelect).not.toBeNull();

    const options = Array.from(prioritizeSelect?.options ?? []).map((o) => o.text);
    expect(options).toEqual(['All Projects', 'Wedding Band', 'Jazz Quartet']);
    expect(prioritizeSelect?.value).toBe('');
  });

  it('partitions matching charts into prioritized project and other projects', async () => {
    render(<SetlistView />, container);

    // Initially with All Projects, no divider
    let divider = container.querySelector('[data-testid="other-projects-divider"]');
    expect(divider).toBeNull();

    // Select Wedding Band ('proj-1')
    const prioritizeSelect = container.querySelector(
      'select[aria-label="Prioritize project"]',
    ) as HTMLSelectElement;
    prioritizeSelect.value = 'proj-1';
    prioritizeSelect.dispatchEvent(new Event('change', { bubbles: true }));

    // Now divider appears after render tick
    await vi.waitFor(() => {
      divider = container.querySelector('[data-testid="other-projects-divider"]');
      expect(divider).not.toBeNull();
    });
    expect(divider?.textContent?.trim()).toBe('Other Projects');

    // Verify Wedding Band chart (Autumn Leaves) is rendered before divider,
    // and Jazz Quartet chart (Blue Bossa) is rendered after divider
    const chartTitles = Array.from(container.querySelectorAll('[class*="chartTitle"]')).map((el) =>
      el.textContent?.trim(),
    );
    expect(chartTitles).toEqual(['Autumn Leaves', 'Blue Bossa']);
  });

  it('does not render notes input fields on setlist chart items or placeholder items', () => {
    const setlistWithItems: Setlist = {
      id: 'setlist-1',
      name: 'Saturday Night Gig',
      items: [
        {
          id: 'item-1',
          kind: 'chart',
          chartId: 'chart-1',
          note: 'Existing chart note',
        },
        {
          id: 'item-2',
          kind: 'placeholder',
          title: 'Break / Drum Solo',
          note: 'Existing placeholder note',
        },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithItems];

    render(<SetlistView />, container);

    const stageNoteInputs = container.querySelectorAll(
      'input[aria-label="Stage note"], input[aria-label="Placeholder stage note"]',
    );
    expect(stageNoteInputs.length).toBe(0);
    expect(container.querySelector('input[placeholder*="Stage note"]')).toBeNull();
  });
});

describe('renumberDefaultSections', () => {
  it('renumbers default Set N sections sequentially in top-to-bottom order', () => {
    const items = [
      { id: '1', kind: 'section' as const, title: 'Set 2' },
      { id: '2', kind: 'chart' as const, chartId: 'c1' },
      { id: '3', kind: 'section' as const, title: 'Set 1' },
      { id: '4', kind: 'section' as const, title: 'Set 99' },
    ];
    const renumbered = renumberDefaultSections(items);
    expect(renumbered[0]).toEqual({ id: '1', kind: 'section', title: 'Set 1' });
    expect(renumbered[1]).toEqual({ id: '2', kind: 'chart', chartId: 'c1' });
    expect(renumbered[2]).toEqual({ id: '3', kind: 'section', title: 'Set 2' });
    expect(renumbered[3]).toEqual({ id: '4', kind: 'section', title: 'Set 3' });
  });

  it('preserves custom section labels like "Encore", "Extras", "Cocktail Hour" untouched while renumbering default sets', () => {
    const items = [
      { id: '1', kind: 'section' as const, title: 'Set 1' },
      { id: '2', kind: 'chart' as const, chartId: 'c1' },
      { id: '3', kind: 'section' as const, title: 'Encore' },
      { id: '4', kind: 'section' as const, title: 'Set 5' },
      { id: '5', kind: 'section' as const, title: 'Extras' },
      { id: '6', kind: 'section' as const, title: 'Cocktail Hour' },
    ];
    const renumbered = renumberDefaultSections(items);
    expect((renumbered[0] as SetlistSectionItem).title).toBe('Set 1');
    expect((renumbered[2] as SetlistSectionItem).title).toBe('Encore');
    expect((renumbered[3] as SetlistSectionItem).title).toBe('Set 2');
    expect((renumbered[4] as SetlistSectionItem).title).toBe('Extras');
    expect((renumbered[5] as SetlistSectionItem).title).toBe('Cocktail Hour');
  });

  it('renumbers correctly when sections are swapped or reordered', () => {
    const items = [
      { id: '1', kind: 'section' as const, title: 'Encore' },
      { id: '2', kind: 'section' as const, title: 'Set 2' },
      { id: '3', kind: 'section' as const, title: 'Set 1' },
    ];
    const renumbered = renumberDefaultSections(items);
    expect((renumbered[0] as SetlistSectionItem).title).toBe('Encore');
    expect((renumbered[1] as SetlistSectionItem).title).toBe('Set 1');
    expect((renumbered[2] as SetlistSectionItem).title).toBe('Set 2');
  });
});

describe('SetlistView - Section Editing and Renaming', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    songsSignal.value = [];
    chartsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
  });

  afterEach(async () => {
    render(null, container);
    container.remove();
    await stopSyncedLibrary();
  });

  it('allows inline editing of section title and updates setlist', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-sec',
      name: 'Gig with Sections',
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1' },
        { id: 'ph-1', kind: 'placeholder', title: 'Tune 1' },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();

    render(<SetlistView />, container);

    const sectionInput = container.querySelector(
      'input[aria-label="Section title"]',
    ) as HTMLInputElement | null;
    expect(sectionInput).not.toBeNull();
    expect(sectionInput?.value).toBe('Set 1');

    // Rename to "Encore"
    if (sectionInput) {
      sectionInput.value = 'Encore';
      sectionInput.dispatchEvent(new Event('input', { bubbles: true }));
    }

    await vi.waitFor(() => {
      const current = setlistsSignal.value.find((s) => s.id === 'setlist-test-sec');
      expect((current?.items[0] as SetlistSectionItem)?.title).toBe('Encore');
    });
  });

  it('applies preset chips like "Encore" and "Extras" to rename section', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-presets',
      name: 'Gig with Presets',
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1' },
        { id: 'sec-2', kind: 'section', title: 'Set 2' },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();

    render(<SetlistView />, container);

    const sectionInputs = container.querySelectorAll('input[aria-label="Section title"]');
    (sectionInputs[1] as HTMLInputElement).focus();

    const encoreChips = container.querySelectorAll('button[title="Convert to Encore"]');
    expect(encoreChips.length).toBe(2);

    // Mousedown on preset chip prevents input blur before click fires
    const mousedownEvent = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    (encoreChips[1] as HTMLButtonElement).dispatchEvent(mousedownEvent);
    expect(mousedownEvent.defaultPrevented).toBe(true);

    // Click Encore on the second section
    (encoreChips[1] as HTMLButtonElement).click();

    await vi.waitFor(() => {
      const current = setlistsSignal.value.find((s) => s.id === 'setlist-test-presets');
      expect((current?.items[0] as SetlistSectionItem)?.title).toBe('Set 1');
      expect((current?.items[1] as SetlistSectionItem)?.title).toBe('Encore');
    });
  });

  it('keeps a section title draft through debounce and failed save, then retries on blur', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-section-failure',
      name: 'Gig with section failure',
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1' },
        { id: 'ph-1', kind: 'placeholder', title: 'Tune 1' },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();

    const firstSave = Promise.withResolvers<Setlist>();
    const actualSave = setlistEdits.saveSetlistEdit;
    const saveSpy = vi
      .spyOn(setlistEdits, 'saveSetlistEdit')
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementation((...args) => actualSave(...args));
    render(<SetlistView />, container);

    const sectionInput = container.querySelector(
      'input[aria-label="Section title"]',
    ) as HTMLInputElement;
    sectionInput.focus();
    sectionInput.value = 'Set 2';
    sectionInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1), { timeout: 1500 });
    const liveSection = setlistsSignal.value.find((s) => s.id === setlistWithSection.id)
      ?.items[0] as SetlistSectionItem | undefined;
    expect(liveSection?.title).toBe('Set 1');
    expect(sectionInput.value).toBe('Set 2');

    firstSave.reject(new Error('Write failed'));
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not save');
      expect(sectionInput.value).toBe('Set 2');
    });

    sectionInput.blur();
    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2), { timeout: 1500 });
    await vi.waitFor(async () => {
      expect((await db.setlists.get(setlistWithSection.id))?.items[0]).toEqual({
        id: 'sec-1',
        kind: 'section',
        title: 'Set 2',
      });
    });
    expect(sectionInput.value).toBe('Set 2');
    saveSpy.mockRestore();
  });

  it('keeps newer section typing when an older renumbered preset echoes', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-section-newer-typing',
      name: 'Gig with section echo',
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1' },
        { id: 'sec-2', kind: 'section', title: 'Extras' },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();

    const firstSave = Promise.withResolvers<void>();
    const secondSave = Promise.withResolvers<void>();
    const actualSave = setlistEdits.saveSetlistEdit;
    const saveSpy = vi
      .spyOn(setlistEdits, 'saveSetlistEdit')
      .mockImplementationOnce(async (...args) => {
        await firstSave.promise;
        return actualSave(...args);
      })
      .mockImplementationOnce(async (...args) => {
        await secondSave.promise;
        return actualSave(...args);
      })
      .mockImplementation((...args) => actualSave(...args));
    render(<SetlistView />, container);

    const sectionInput = container.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Section title"]',
    )[1];
    container
      .querySelectorAll<HTMLButtonElement>('button[title="Convert to Set marker"]')[1]
      .click();
    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));

    sectionInput.value = 'Late Set';
    sectionInput.dispatchEvent(new Event('input', { bubbles: true }));
    const liveSection = () =>
      setlistsSignal.value.find(({ id }) => id === setlistWithSection.id)?.items[1];
    firstSave.resolve();
    await vi.waitFor(() => {
      expect(liveSection()).toEqual({ id: 'sec-2', kind: 'section', title: 'Set 2' });
      expect(sectionInput.value).toBe('Late Set');
    });

    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
    secondSave.resolve();
    await vi.waitFor(() => {
      expect(liveSection()).toEqual({ id: 'sec-2', kind: 'section', title: 'Late Set' });
      expect(sectionInput.value).toBe('Late Set');
    });
    saveSpy.mockRestore();
  });

  it('saves a reverted section title after an older in-flight save even when live data still matches', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-section-revert',
      name: 'Gig with section revert',
      items: [{ id: 'sec-1', kind: 'section', title: 'Set 1' }],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();

    const firstSave = Promise.withResolvers<void>();
    const actualSave = setlistEdits.saveSetlistEdit;
    const saveSpy = vi
      .spyOn(setlistEdits, 'saveSetlistEdit')
      .mockImplementationOnce(async (...args) => {
        await firstSave.promise;
        return actualSave(...args);
      })
      .mockImplementation((...args) => actualSave(...args));
    render(<SetlistView />, container);

    const encoreChip = container.querySelector<HTMLButtonElement>(
      'button[title="Convert to Encore"]',
    );
    expect(encoreChip).not.toBeNull();
    encoreChip?.click();
    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1), { timeout: 1500 });

    const sectionInput = container.querySelector(
      'input[aria-label="Section title"]',
    ) as HTMLInputElement;
    sectionInput.value = 'Set 1';
    sectionInput.dispatchEvent(new Event('input', { bubbles: true }));
    firstSave.resolve();

    await vi.waitFor(async () => {
      expect((await db.setlists.get(setlistWithSection.id))?.items[0]).toEqual({
        id: 'sec-1',
        kind: 'section',
        title: 'Set 1',
      });
    });
    expect(sectionInput.value).toBe('Set 1');
    saveSpy.mockRestore();
  });

  it('keeps a queued newer section title when an older save fails', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-section-queued-failure',
      name: 'Gig with queued section failure',
      items: [{ id: 'sec-1', kind: 'section', title: 'Set 1' }],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();

    const firstSave = Promise.withResolvers<void>();
    const actualSave = setlistEdits.saveSetlistEdit;
    const saveSpy = vi
      .spyOn(setlistEdits, 'saveSetlistEdit')
      .mockImplementationOnce(async () => {
        await firstSave.promise;
        throw new Error('Older write failed');
      })
      .mockImplementation((...args) => actualSave(...args));
    render(<SetlistView />, container);

    const sectionInput = container.querySelector(
      'input[aria-label="Section title"]',
    ) as HTMLInputElement;
    sectionInput.value = 'Encore';
    sectionInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1), { timeout: 1500 });

    sectionInput.value = 'Set 2';
    sectionInput.dispatchEvent(new Event('input', { bubbles: true }));
    firstSave.resolve();

    await vi.waitFor(async () => {
      expect((await db.setlists.get(setlistWithSection.id))?.items[0]).toEqual({
        id: 'sec-1',
        kind: 'section',
        title: 'Set 2',
      });
    });
    expect(sectionInput.value).toBe('Set 2');
    saveSpy.mockRestore();
  });

  it('renumbers default section presets while leaving typed section titles unrenumbered', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-preset-renumber',
      name: 'Gig with preset numbering',
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1' },
        { id: 'sec-2', kind: 'section', title: 'Set 5' },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();
    render(<SetlistView />, container);

    const setChips = container.querySelectorAll<HTMLButtonElement>(
      'button[title="Convert to Set marker"]',
    );
    const sectionInputs = container.querySelectorAll<HTMLInputElement>(
      'input[aria-label="Section title"]',
    );
    setChips[1].click();
    await vi.waitFor(() => {
      const live = setlistsSignal.value.find(({ id }) => id === setlistWithSection.id);
      expect(live?.items[1]).toEqual({ id: 'sec-2', kind: 'section', title: 'Set 2' });
      expect(Array.from(sectionInputs, (input) => input.value)).toEqual(['Set 1', 'Set 2']);
    });

    sectionInputs[0].value = 'Set 7';
    sectionInputs[0].dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(async () => {
      const saved = await db.setlists.get(setlistWithSection.id);
      expect(saved?.items.map((item) => (item.kind === 'section' ? item.title : ''))).toEqual([
        'Set 7',
        'Set 2',
      ]);
    });

    // The confirmed preset no longer shadows a later renumbering of the same row.
    await setlistEdits.saveSetlistEdit(setlistWithSection.id, { type: 'remove', itemId: 'sec-1' });
    await vi.waitFor(() => {
      expect(sectionInputs[0].isConnected).toBe(false);
      expect(sectionInputs[1].value).toBe('Set 1');
    });
  });

  it('restricts section row drag initiation to its grip and still reorders sections', async () => {
    const setlistWithSection: Setlist = {
      id: 'setlist-test-section-drag',
      name: 'Gig with section drag',
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1' },
        { id: 'ph-1', kind: 'placeholder', title: 'Tune 1' },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlistWithSection];
    selectedSetlistId.value = setlistWithSection.id;
    await persistSignalsAndSync();
    render(<SetlistView />, container);

    const rows = container.querySelectorAll<HTMLElement>('[data-testid="setlist-item-row"]');
    const sectionRow = rows[0];
    const placeholderRow = rows[1];
    expect(sectionRow.getAttribute('draggable')).not.toBe('true');

    const blockedDrag = new Event('dragstart', { bubbles: true, cancelable: true });
    sectionRow.dispatchEvent(blockedDrag);
    expect(blockedDrag.defaultPrevented).toBe(true);

    const grip = sectionRow.querySelector<HTMLElement>('span[title="Drag to reorder"]');
    expect(grip).not.toBeNull();
    grip?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    await vi.waitFor(() => expect(sectionRow.getAttribute('draggable')).toBe('true'));

    const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
    const dragStart = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(dragStart, 'dataTransfer', { value: dataTransfer });
    sectionRow.dispatchEvent(dragStart);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const dragOver = new Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(dragOver, 'dataTransfer', { value: dataTransfer });
    placeholderRow.dispatchEvent(dragOver);
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer });
    placeholderRow.dispatchEvent(drop);

    await vi.waitFor(async () => {
      const saved = await db.setlists.get(setlistWithSection.id);
      expect(saved?.items.map((item) => item.id)).toEqual(['ph-1', 'sec-1']);
    });
  });
});

describe('SetlistView - Single-Line Rows, Inline Details Drawer, Auto-Match & Manual Link', () => {
  let container: HTMLDivElement;

  const mockProjects: Project[] = [
    { id: 'proj-1', name: 'Wedding Band', color: '#38bdf8' },
    { id: 'proj-2', name: 'Jazz Quartet', color: '#f472b6' },
  ];

  const mockSongs: Song[] = [
    {
      id: 'song-1',
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      aliases: [],
      tags: [],
      updatedAt: 1,
    },
    {
      id: 'song-2',
      title: 'Blue Bossa',
      normalizedTitle: 'blue bossa',
      aliases: [],
      tags: [],
      updatedAt: 1,
    },
  ];

  const mockCharts: Chart[] = [
    {
      id: 'chart-autumn-p2',
      songId: 'song-1',
      label: 'Quartet Chart',
      pageCount: 1,
      projectIds: ['proj-2'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-autumn-p1',
      songId: 'song-1',
      label: 'Wedding Chart',
      pageCount: 1,
      projectIds: ['proj-1'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-bossa',
      songId: 'song-2',
      pageCount: 1,
      projectIds: ['proj-2'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
  ];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = mockProjects;
    songsSignal.value = mockSongs;
    chartsSignal.value = mockCharts;
    booksSignal.value = [];
    pdfFilesSignal.value = [];
  });

  afterEach(async () => {
    render(null, container);
    container.remove();
    await stopSyncedLibrary();
  });

  it('renders single-line rows without always-visible key/tempo inputs and opens inline details drawer on pencil click', async () => {
    const setlist: Setlist = {
      id: 'sl-single-line',
      name: 'Single Line Gig',
      items: [
        {
          id: 'ph-1',
          kind: 'placeholder',
          title: 'Autumn Leaves',
          key: { pitchClass: 7, display: 'Gm', quality: 'min' },
          tempo: '140',
          note: 'Bass intro',
        },
        {
          id: 'ch-1',
          kind: 'chart',
          chartId: 'chart-bossa',
          note: 'Vamp',
        },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlist];
    selectedSetlistId.value = setlist.id;
    await persistSignalsAndSync();

    render(<SetlistView />, container);

    // No always-visible key/tempo/title inputs on rows
    expect(container.querySelector('input[aria-label="Placeholder key"]')).toBeNull();
    expect(container.querySelector('input[aria-label="Placeholder tempo"]')).toBeNull();
    expect(container.querySelector('input[aria-label="Placeholder title"]')).toBeNull();
    expect(container.querySelector('[data-testid="item-details-drawer"]')).toBeNull();

    // Summary text renders cleanly inline
    const rows = container.querySelectorAll('[data-testid="setlist-item-row"]');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('Autumn Leaves');
    expect(rows[0].textContent).toContain('Gm · 140 · Bass intro');
    expect(rows[1].textContent).toContain('Blue Bossa');
    expect(rows[1].textContent).toContain('Vamp');

    // Click pencil on placeholder row
    const editButtons = container.querySelectorAll('[data-testid="edit-item-details-btn"]');
    expect(editButtons.length).toBe(2);
    (editButtons[0] as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="item-details-drawer"]')).not.toBeNull();
    });

    const titleInput = container.querySelector(
      'input[aria-label="Edit title"]',
    ) as HTMLInputElement;
    const keyInput = container.querySelector('input[aria-label="Edit key"]') as HTMLInputElement;
    const tempoInput = container.querySelector(
      'input[aria-label="Edit tempo"]',
    ) as HTMLInputElement;
    const noteInput = container.querySelector('input[aria-label="Edit note"]') as HTMLInputElement;
    expect(titleInput).not.toBeNull();
    expect(keyInput.value).toBe('Gm');
    expect(tempoInput.value).toBe('140');
    expect(noteInput.value).toBe('Bass intro');

    titleInput.value = 'Autumn Leaves (Vocal)';
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'Eb';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    tempoInput.value = '160';
    tempoInput.dispatchEvent(new Event('input', { bubbles: true }));
    noteInput.value = 'Drum intro';
    noteInput.dispatchEvent(new Event('input', { bubbles: true }));

    // Wait for Preact to flush controlled input state updates before submitting
    await vi.waitFor(() => {
      expect(
        (container.querySelector('input[aria-label="Edit note"]') as HTMLInputElement).value,
      ).toBe('Drum intro');
    });

    const doneBtn = container.querySelector(
      '[data-testid="edit-details-done-btn"]',
    ) as HTMLButtonElement;
    doneBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="item-details-drawer"]')).toBeNull();
      const updated = setlistsSignal.value.find((s) => s.id === 'sl-single-line');
      const ph = updated?.items[0] as SetlistPlaceholderItem;
      expect(ph.title).toBe('Autumn Leaves (Vocal)');
      expect(ph.key?.display).toBe('Eb');
      expect(ph.tempo).toBe('160');
      expect(ph.note).toBe('Drum intro');
    });
  });

  it('auto-matches chartless placeholders preferring prioritizedProjectId and preserves metadata', async () => {
    const setlist: Setlist = {
      id: 'sl-auto-match',
      name: 'Auto Match Gig',
      items: [
        {
          id: 'ph-match',
          kind: 'placeholder',
          title: 'Autumn Leaves!',
          key: { pitchClass: 7, display: 'Gm', quality: 'min' },
          tempo: '132',
          note: 'Rubato',
        },
        {
          id: 'ph-miss',
          kind: 'placeholder',
          title: 'Totally Unknown Tune',
        },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlist];
    selectedSetlistId.value = setlist.id;
    await persistSignalsAndSync();

    render(<SetlistView />, container);

    // Prioritize Wedding Band ('proj-1') so chart-autumn-p1 is preferred over chart-autumn-p2
    const prioritizeSelect = container.querySelector(
      'select[aria-label="Prioritize project"]',
    ) as HTMLSelectElement;
    prioritizeSelect.value = 'proj-1';
    prioritizeSelect.dispatchEvent(new Event('change', { bubbles: true }));

    // Wait for Preact to flush prioritizedProjectId state update
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="other-projects-divider"]')).not.toBeNull();
    });

    const matchBtn = container.querySelector(
      '[data-testid="auto-match-placeholders-btn"]',
    ) as HTMLButtonElement | null;
    expect(matchBtn).not.toBeNull();
    matchBtn?.click();

    await vi.waitFor(() => {
      const status = container.querySelector('[data-testid="auto-match-status"]');
      expect(status?.textContent?.trim()).toBe('Matched 1 of 2');
    });

    const updated = setlistsSignal.value.find((s) => s.id === 'sl-auto-match');
    const upgraded = updated?.items[0] as SetlistChartItem;
    expect(upgraded.id).toBe('ph-match');
    expect(upgraded.kind).toBe('chart');
    expect(upgraded.chartId).toBe('chart-autumn-p1');
    expect(upgraded.targetKey?.display).toBe('Gm');
    expect(upgraded.tempo).toBe('132');
    expect(upgraded.note).toBe('Rubato');
    expect(updated?.items[1].kind).toBe('placeholder');
  });

  it('supports manual 1-tap linking of a chartless placeholder from the library picker', async () => {
    const setlist: Setlist = {
      id: 'sl-manual-link',
      name: 'Manual Link Gig',
      items: [
        { id: 'sec-1', kind: 'section', title: 'Set 1' },
        {
          id: 'ph-link',
          kind: 'placeholder',
          title: 'Blue Bossa',
          key: { pitchClass: 0, display: 'Cm', quality: 'min' },
          tempo: 'Med Bossa',
          note: 'Percussion intro',
        },
      ],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlist];
    selectedSetlistId.value = setlist.id;
    await persistSignalsAndSync();

    render(<SetlistView />, container);

    const linkBtn = container.querySelector(
      '[data-testid="link-placeholder-btn"]',
    ) as HTMLButtonElement | null;
    expect(linkBtn).not.toBeNull();
    linkBtn?.click();

    await vi.waitFor(() => {
      const modal = container.querySelector('[data-testid="choose-chart-modal"]');
      expect(modal).not.toBeNull();
      expect(modal?.textContent).toContain('Link Chart · #1 Blue Bossa');
    });

    const searchInput = container.querySelector(
      'input[aria-label="Search charts to link"]',
    ) as HTMLInputElement;
    // Search stays empty while Best Matches surfaces fuzzy candidates for 1-tap linking
    expect(searchInput.value).toBe('');
    const list = container.querySelector('[data-testid="choose-chart-list"]');
    expect(list).not.toBeNull();
    expect(list?.textContent).toContain('Blue Bossa');

    // Click the chart option to bind in-place
    const bindChartBtn = list?.querySelector(
      'button[aria-label="Link Blue Bossa to placeholder"]',
    ) as HTMLButtonElement | null;
    expect(bindChartBtn).not.toBeNull();
    bindChartBtn?.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="choose-chart-modal"]')).toBeNull();
      const updated = setlistsSignal.value.find((s) => s.id === 'sl-manual-link');
      const linked = updated?.items[1] as SetlistChartItem;
      expect(linked.id).toBe('ph-link');
      expect(linked.kind).toBe('chart');
      expect(linked.chartId).toBe('chart-bossa');
      expect(linked.targetKey?.display).toBe('Cm');
      expect(linked.tempo).toBe('Med Bossa');
      expect(linked.note).toBe('Percussion intro');
    });

    expect(searchInput.value).toBe('');
  });
});

describe('SetlistView - Song-Grouped Chart Picker', () => {
  let container: HTMLDivElement;

  const mockBooks: Book[] = [
    {
      id: 'book:realbk6',
      title: 'The Real Book Vol. 1 (6th Ed.)',
      projectIds: [],
      updatedAt: 1,
    },
    {
      id: 'book:nrealbk1',
      title: 'The New Real Book Vol. 1',
      projectIds: [],
      updatedAt: 1,
    },
    {
      id: 'book:ireal-jazz',
      title: 'iReal Pro Jazz 1460',
      projectIds: [],
      updatedAt: 1,
    },
  ];

  const mockPdfs: PdfFile[] = [
    {
      id: 'pdf-real6',
      filename: 'realbk6.pdf',
      aliases: [],
      pageCount: 400,
      byteSize: 1024,
      kind: 'fakebook',
      bookId: 'book:realbk6',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    },
    {
      id: 'pdf-nreal1',
      filename: 'nrealbk1.pdf',
      aliases: [],
      pageCount: 400,
      byteSize: 1024,
      kind: 'fakebook',
      bookId: 'book:nrealbk1',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    },
  ];

  const mockSongs: Song[] = [
    {
      id: 'song-rm',
      title: "'Round Midnight",
      normalizedTitle: 'round midnight',
      aliases: [],
      tags: ['ballad'],
      updatedAt: 1,
    },
    {
      id: 'song-solo',
      title: 'Blue Bossa',
      normalizedTitle: 'blue bossa',
      aliases: [],
      tags: ['bossa'],
      updatedAt: 1,
    },
  ];

  const mockCharts: Chart[] = [
    {
      id: 'chart-rm-real6',
      songId: 'song-rm',
      bookId: 'book:realbk6',
      bookPage: 342,
      pageCount: 1,
      key: { pitchClass: 3, display: 'Ebm', quality: 'min' },
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-rm-nreal1',
      songId: 'song-rm',
      bookId: 'book:nrealbk1',
      bookPage: 295,
      pageCount: 1,
      key: { pitchClass: 3, display: 'Ebm', quality: 'min' },
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-rm-ireal',
      songId: 'song-rm',
      bookId: 'book:ireal-jazz',
      pageCount: 1,
      key: { pitchClass: 3, display: 'Ebm', quality: 'min' },
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: 'T44|Eb-7 |',
        style: 'Ballad',
      },
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-bossa-real6',
      songId: 'song-solo',
      bookId: 'book:realbk6',
      bookPage: 55,
      pageCount: 1,
      key: { pitchClass: 0, display: 'Cm', quality: 'min' },
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
  ];

  let prevSettings = settingsSignal.value;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    prevSettings = settingsSignal.value;

    projectsSignal.value = [];
    booksSignal.value = mockBooks;
    pdfFilesSignal.value = mockPdfs;
    songsSignal.value = mockSongs;
    chartsSignal.value = mockCharts;
    settingsSignal.value = {
      ...prevSettings,
      activeInstrument: 'C',
      preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
    };

    const setlist: Setlist = {
      id: 'sl-grouped-picker',
      name: 'Ballads Night',
      items: [],
      updatedAt: 1,
    };
    setlistsSignal.value = [setlist];
    selectedSetlistId.value = setlist.id;
  });

  afterEach(async () => {
    settingsSignal.value = prevSettings;
    render(null, container);
    container.remove();
    await stopSyncedLibrary();
  });

  it('groups multi-edition songs into a single row showing the preferred Book title and count', () => {
    render(<SetlistView />, container);

    const songRows = container.querySelectorAll('[data-testid="picker-song-row"]');
    expect(songRows.length).toBe(2);

    // First row alphabetically: 'Round Midnight (3 editions), preferred is The New Real Book Vol. 1
    expect(songRows[0].textContent).toContain("'Round Midnight");
    expect(songRows[0].textContent).toContain('(3)');
    expect(songRows[0].textContent).toContain('The New Real Book Vol. 1');

    // Second row: Blue Bossa (single edition) with its book title
    expect(songRows[1].textContent).toContain('Blue Bossa');
    expect(songRows[1].textContent).toContain('The Real Book Vol. 1 (6th Ed.)');

    // Collapsed by default: no edition sub-rows rendered
    expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(0);
  });

  it('adds the top-ranked preferred chart when clicking + on the parent row, and expands sibling editions when clicking the parent row', async () => {
    await persistSignalsAndSync();
    render(<SetlistView />, container);

    const songRows = container.querySelectorAll('[data-testid="picker-song-row"]');
    const parentRow = songRows[0] as HTMLElement;

    // 1. Clicking + on the parent row immediately adds the preferred chart (chart-rm-nreal1) without expanding
    const parentAddBtn = parentRow.querySelector(
      `button[aria-label="Add 'Round Midnight to setlist"]`,
    ) as HTMLButtonElement;
    expect(parentAddBtn).not.toBeNull();
    parentAddBtn.click();

    await vi.waitFor(() => {
      const current = setlistsSignal.value.find((s) => s.id === 'sl-grouped-picker');
      expect(current?.items.length).toBe(1);
      expect((current?.items[0] as SetlistChartItem | undefined)?.chartId).toBe('chart-rm-nreal1');
    });
    expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(0);

    // 2. Clicking the parent row expands all 3 sibling editions with their real Book titles
    parentRow.click();

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(3);
    });

    const editionRows = Array.from(
      container.querySelectorAll('[data-testid="picker-edition-row"]'),
    );
    expect(editionRows[0].textContent).toContain('The New Real Book Vol. 1');
    expect(editionRows[1].textContent).toContain('The Real Book Vol. 1 (6th Ed.)');
    expect(editionRows[2].textContent).toContain('iReal Pro Jazz 1460');
    expect(editionRows[2].textContent).toContain('Chords');

    // 3. Clicking + on the iReal edition adds that specific chart
    const irealAddBtn = editionRows[2].querySelector<HTMLButtonElement>(
      'button[aria-label^="Add "]',
    );
    expect(irealAddBtn).not.toBeNull();
    irealAddBtn?.click();

    await vi.waitFor(() => {
      const current = setlistsSignal.value.find((s) => s.id === 'sl-grouped-picker');
      expect(current?.items.length).toBe(2);
      expect((current?.items[1] as SetlistChartItem | undefined)?.chartId).toBe('chart-rm-ireal');
    });
  });

  it('prioritizes the selected Project chart as the + default in the picker over preferred fakebooks', async () => {
    const setlist: Setlist = {
      id: 'sl-proj-priority',
      name: 'Quartet Set',
      items: [],
      updatedAt: Date.now(),
    };
    const project = { id: 'proj-quartet', name: 'Jazz Quartet', color: '#10b981' };
    const book = {
      id: 'book-nrb1',
      title: 'The New Real Book Vol. 1',
      projectIds: [],
      updatedAt: 1,
    };
    const song: Song = {
      id: 'song-al',
      title: 'Autumn Leaves',
      normalizedTitle: 'autumn leaves',
      aliases: [],
      tags: [],
      updatedAt: 1,
    };
    const bookChart: Chart = {
      id: 'chart-al-book',
      songId: 'song-al',
      bookId: 'book-nrb1',
      bookPage: 10,
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1,
    };
    const projectChart: Chart = {
      id: 'chart-al-quartet',
      songId: 'song-al',
      pdfId: 'pdf-quartet-al',
      label: 'Quartet Arr',
      pageCount: 2,
      supersededPdfHashes: [],
      projectIds: ['proj-quartet'],
      tags: [],
      updatedAt: 2,
    };

    projectsSignal.value = [project];
    booksSignal.value = [book];
    songsSignal.value = [song];
    chartsSignal.value = [bookChart, projectChart];
    setlistsSignal.value = [setlist];
    selectedSetlistId.value = setlist.id;
    settingsSignal.value = {
      ...settingsSignal.value,
      preferredBookIds: ['book-nrb1'],
    };
    await persistSignalsAndSync();

    render(<SetlistView />, container);

    // Select "Jazz Quartet" in the Prioritize Project dropdown
    const select = container.querySelector(
      'select[aria-label="Prioritize project"]',
    ) as HTMLSelectElement;
    expect(select).not.toBeNull();
    select.value = 'proj-quartet';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    // Clicking + on Autumn Leaves MUST add chart-al-quartet (the project chart), NOT chart-al-book!
    await vi.waitFor(() => {
      const addBtn = container.querySelector(
        'button[aria-label="Add Autumn Leaves to setlist"]',
      ) as HTMLButtonElement;
      expect(addBtn).not.toBeNull();
    });
    const addBtn = container.querySelector(
      'button[aria-label="Add Autumn Leaves to setlist"]',
    ) as HTMLButtonElement;
    addBtn.click();

    await vi.waitFor(() => {
      const current = setlistsSignal.value.find((s) => s.id === 'sl-proj-priority');
      expect(current?.projectId).toBe('proj-quartet');
      expect(current?.items.length).toBe(1);
      expect((current?.items[0] as SetlistChartItem | undefined)?.chartId).toBe('chart-al-quartet');
    });
  });

  it('filters library picker via Tags popover and #tag search tokens while preserving musical sharps', async () => {
    const fSharpSong: Song = {
      id: 'song-fsharp',
      title: 'Blues in F#m',
      normalizedTitle: 'blues in f#m',
      aliases: [],
      tags: ['blues'],
      updatedAt: 1,
    };
    const fSharpChart: Chart = {
      id: 'chart-fsharp',
      songId: 'song-fsharp',
      pageCount: 1,
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    };

    songsSignal.value = [...mockSongs, fSharpSong];
    chartsSignal.value = [...mockCharts, fSharpChart];

    render(<SetlistView />, container);

    // 1. Open Tags popover
    const tagBtn = container.querySelector(
      '[data-testid="setlist-tag-filter-btn"]',
    ) as HTMLButtonElement | null;
    expect(tagBtn).not.toBeNull();
    expect(tagBtn?.textContent).toContain('Tags');
    tagBtn?.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="setlist-tag-filter-popover"]')).not.toBeNull();
    });

    // 2. Select 'ballad' tag from popover
    const popover = container.querySelector('[data-testid="setlist-tag-filter-popover"]');
    const balladOption = Array.from(popover?.querySelectorAll('button[role="option"]') ?? []).find(
      (b) => b.textContent?.trim() === 'ballad',
    ) as HTMLButtonElement | undefined;
    expect(balladOption).toBeDefined();
    balladOption?.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="setlist-tag-filter-popover"]')).toBeNull();
      expect(
        container.querySelector('[data-testid="setlist-tag-filter-btn"]')?.textContent?.trim(),
      ).toBe('#ballad');
      const rows = container.querySelectorAll('[data-testid="picker-song-row"]');
      expect(rows.length).toBe(1);
      expect(rows[0].textContent).toContain("'Round Midnight");
    });

    // 3. Clear active tag via inline × button
    const clearBtn = container.querySelector(
      '[data-testid="setlist-tag-filter-clear-btn"]',
    ) as HTMLButtonElement | null;
    expect(clearBtn).not.toBeNull();
    clearBtn?.click();

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="picker-song-row"]').length).toBe(3);
    });

    // 4. Filter via #bossa search token
    const searchInput = container.querySelector(
      'input[aria-label="Search charts"]',
    ) as HTMLInputElement;
    searchInput.value = '#bossa';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      const rows = container.querySelectorAll('[data-testid="picker-song-row"]');
      expect(rows.length).toBe(1);
      expect(rows[0].textContent).toContain('Blue Bossa');
    });

    // 5. Musical sharp like "F#m" is treated as normal text search, not a #tag token
    searchInput.value = 'F#m';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      const rows = container.querySelectorAll('[data-testid="picker-song-row"]');
      expect(rows.length).toBe(1);
      expect(rows[0].textContent).toContain('Blues in F#m');
    });
  });
});

describe('SetlistView - Chart Preview and Curation', () => {
  let container: HTMLDivElement;

  const mockProjects: Project[] = [
    { id: 'proj-1', name: 'Wedding Band', color: '#38bdf8', updatedAt: 1 },
    { id: 'proj-2', name: 'Jazz Quartet', color: '#f472b6', updatedAt: 1 },
  ];

  const mockBooks: Book[] = [
    { id: 'book-nreal1', title: 'The New Real Book Vol. 1', projectIds: [], updatedAt: 1 },
    { id: 'book-real6', title: 'The Real Book Vol. 1 (6th Ed.)', projectIds: [], updatedAt: 1 },
  ];

  const mockPdfs: PdfFile[] = [
    {
      id: 'pdf-nreal1',
      filename: 'nrealbk1.pdf',
      aliases: [],
      pageCount: 400,
      byteSize: 1024,
      kind: 'fakebook',
      bookId: 'book-nreal1',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    },
    {
      id: 'pdf-alt',
      filename: 'alt-scan.pdf',
      aliases: [],
      pageCount: 3,
      byteSize: 1024,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    },
    {
      id: 'pdf-missing',
      filename: 'missing-scan.pdf',
      aliases: [],
      pageCount: 2,
      byteSize: 1024,
      kind: 'standalone',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1,
    },
  ];

  const mockSongs: Song[] = [
    {
      id: 'song-rm',
      title: "'Round Midnight",
      normalizedTitle: 'round midnight',
      aliases: [],
      tags: ['ballad'],
      updatedAt: 1,
    },
    {
      id: 'song-bb',
      title: 'Blue Bossa',
      normalizedTitle: 'blue bossa',
      aliases: [],
      tags: ['bossa'],
      updatedAt: 1,
    },
  ];

  const mockCharts: Chart[] = [
    {
      id: 'chart-rm-book',
      songId: 'song-rm',
      bookId: 'book-nreal1',
      bookPage: 295,
      pageCount: 1,
      key: { pitchClass: 3, display: 'Ebm', quality: 'min' },
      projectIds: ['proj-1'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-rm-alt',
      songId: 'song-rm',
      pdfId: 'pdf-alt',
      label: 'Alternate Scan',
      pageCount: 3,
      key: { pitchClass: 3, display: 'Ebm', quality: 'min' },
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-rm-ireal',
      songId: 'song-rm',
      label: 'iReal Chords',
      pageCount: 1,
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: 'T44|Eb-7 |',
        preferredKey: { pitchClass: 3, display: 'Ebm', quality: 'min' },
        style: 'Ballad',
      },
      projectIds: ['proj-2'],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-rm-missing',
      songId: 'song-rm',
      pdfId: 'pdf-missing',
      label: 'Missing Scan',
      pageCount: 1,
      key: { pitchClass: 3, display: 'Ebm', quality: 'min' },
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
    {
      id: 'chart-bossa-real6',
      songId: 'song-bb',
      bookId: 'book-real6',
      bookPage: 55,
      pageCount: 1,
      key: { pitchClass: 0, display: 'Cm', quality: 'min' },
      projectIds: [],
      tags: [],
      supersededPdfHashes: [],
      updatedAt: 1,
    },
  ];

  const baseSetlist: Setlist = {
    id: 'sl-preview',
    name: 'Preview Gig',
    items: [{ id: 'sec-1', kind: 'section', title: 'Set 1' }],
    updatedAt: 1,
  };

  function resetPreviewFixtures(setlist: Setlist = baseSetlist): void {
    projectsSignal.value = mockProjects;
    booksSignal.value = mockBooks;
    pdfFilesSignal.value = mockPdfs;
    songsSignal.value = mockSongs;
    chartsSignal.value = mockCharts;
    setlistsSignal.value = [setlist];
    settingsSignal.value = {
      ...DEFAULT_APP_SETTINGS,
      activeInstrument: 'C',
      preferredBookIds: ['book-nreal1'],
    };
    selectedSetlistId.value = setlist.id;
    isHydratedSignal.value = false;
  }

  async function openRoundMidnightEditions(): Promise<void> {
    const searchInput = container.querySelector(
      'input[aria-label="Search charts"]',
    ) as HTMLInputElement;
    searchInput.value = 'Round';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      const rows = container.querySelectorAll('[data-testid="picker-song-row"]');
      expect(rows.length).toBe(1);
      expect(rows[0].textContent).toContain("'Round Midnight");
    });
    (container.querySelector('[data-testid="picker-song-row"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(4);
    });
  }

  function previewButton(label: string): HTMLButtonElement {
    const button = container.querySelector(
      `button[aria-label="Preview ${label}"]`,
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    return button as HTMLButtonElement;
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    resetPreviewFixtures();
  });

  afterEach(async () => {
    render(null, container);
    container.remove();
    await stopSyncedLibrary();
    vi.restoreAllMocks();
    settingsSignal.value = { ...DEFAULT_APP_SETTINGS };
    isHydratedSignal.value = false;
  });

  it('previews the exact alternate edition, preserves picker context, and only writes on explicit Add', async () => {
    resetPreviewFixtures();
    await persistSignalsAndSync();
    vi.spyOn(blobStore, 'has').mockResolvedValue(true);
    render(<SetlistView />, container);

    const searchInput = container.querySelector(
      'input[aria-label="Search charts"]',
    ) as HTMLInputElement;
    searchInput.value = 'Round';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      const rows = container.querySelectorAll('[data-testid="picker-song-row"]');
      expect(rows.length).toBe(1);
      expect(rows[0].textContent).toContain("'Round Midnight");
    });

    const prioritizeSelect = container.querySelector(
      'select[aria-label="Prioritize project"]',
    ) as HTMLSelectElement;
    prioritizeSelect.value = 'proj-1';
    prioritizeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(async () => {
      expect((await db.setlists.get('sl-preview'))?.projectId).toBe('proj-1');
    });

    (container.querySelector('[data-testid="picker-song-row"]') as HTMLElement).click();
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(4);
    });

    const beforePreviewSetlist = await db.setlists.get('sl-preview');
    const beforePreviewControl = await readLibraryControl(db);

    const trigger = previewButton("'Round Midnight (Alternate Scan)");
    expect(trigger.textContent).toBe('');
    expect(trigger.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(trigger.title).toBe('Preview chart');
    expect(trigger.nextElementSibling?.matches('button[aria-label^="Add "]')).toBe(true);
    trigger.click();
    await vi.waitFor(() => {
      const dialog = container.querySelector('dialog');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain("Preview: 'Round Midnight");
      expect(dialog?.textContent).toContain('Alternate Scan');
      expect(dialog?.textContent).toContain('alt-scan.pdf');
      expect(dialog?.textContent).toContain('of 3');
    });
    const previewDialog = container.querySelector('dialog');
    expect(previewDialog).not.toBeNull();
    expect(previewDialog?.textContent).toContain('PDF');
    expect(previewDialog?.textContent).toContain('Part: C');
    expect(previewDialog?.textContent).not.toContain('nrealbk1.pdf');

    // Multi-page preview turns pages without changing the setlist.
    const nextPageButton = previewDialog?.querySelector(
      'button[aria-label="Next page"]',
    ) as HTMLButtonElement | null;
    expect(nextPageButton).not.toBeNull();
    nextPageButton?.click();
    await vi.waitFor(() => {
      expect(container.querySelector('dialog')?.textContent).toContain('of 3');
      expect(container.querySelector('dialog')?.textContent).not.toContain('Pages 1–2 of 3');
    });

    // Picker context remains intact behind the dialog, and opening it made no writes.
    expect(searchInput.value).toBe('Round');
    expect(prioritizeSelect.value).toBe('proj-1');
    expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(4);
    expect(await db.setlists.get('sl-preview')).toEqual(beforePreviewSetlist);
    expect(await readLibraryControl(db)).toEqual(beforePreviewControl);

    (container.querySelector('button[aria-label="Close preview"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('dialog')).toBeNull();
    });

    // Closing preserves search, project filter, and expanded editions.
    expect(searchInput.value).toBe('Round');
    expect(prioritizeSelect.value).toBe('proj-1');
    expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(4);
    expect(await db.setlists.get('sl-preview')).toEqual(beforePreviewSetlist);
    expect(await readLibraryControl(db)).toEqual(beforePreviewControl);

    // Reopen the exact alternate edition and add it once.
    previewButton("'Round Midnight (Alternate Scan)").click();
    await vi.waitFor(() => {
      expect(container.querySelector('dialog')).not.toBeNull();
      expect(container.querySelector('dialog')?.textContent).toContain('alt-scan.pdf');
    });
    const addButton = Array.from(container.querySelectorAll('dialog button')).find(
      (button) => button.textContent?.trim() === 'Add to Setlist',
    ) as HTMLButtonElement;
    expect(addButton).toBeDefined();
    addButton.click();

    await vi.waitFor(async () => {
      expect(container.querySelector('dialog')).toBeNull();
      const saved = await db.setlists.get('sl-preview');
      expect(saved?.items).toHaveLength(2);
      expect(saved?.items[1]).toMatchObject({ kind: 'chart', chartId: 'chart-rm-alt' });
    });

    const saved = await db.setlists.get('sl-preview');
    expect(saved?.name).toBe('Preview Gig');
    expect(saved?.projectId).toBe('proj-1');
    expect(saved?.items[0]).toEqual(beforePreviewSetlist?.items[0]);
    const added = saved?.items[1];
    expect(Object.keys(added ?? {}).sort()).toEqual(['chartId', 'id', 'kind']);
    expect(added?.id).not.toBe('chart-rm-alt');
    expect(await readLibraryControl(db)).toEqual({
      ...beforePreviewControl,
      revision: beforePreviewControl.revision + 1,
    });

    // Adding also preserves the picker context so browsing can continue.
    expect(searchInput.value).toBe('Round');
    expect(prioritizeSelect.value).toBe('proj-1');
    expect(container.querySelectorAll('[data-testid="picker-edition-row"]').length).toBe(4);
    expect(container.textContent).toContain("Added 'Round Midnight to Preview Gig.");
  });

  it('previews chord charts directly without a PDF fallback', async () => {
    await persistSignalsAndSync();
    const hasSpy = vi.spyOn(blobStore, 'has').mockResolvedValue(true);
    render(<SetlistView />, container);
    await openRoundMidnightEditions();

    previewButton("'Round Midnight (iReal Chords · Jazz Quartet)").click();
    await vi.waitFor(() => {
      const dialog = container.querySelector('dialog');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('Chord chart');
      expect(dialog?.textContent).toContain('Key: Ebm');
      expect(dialog?.querySelector('[data-testid="stage-chord-chart-view"]')).not.toBeNull();
      expect(dialog?.querySelector('[data-testid="chord-chart-canvas"]')).not.toBeNull();
    });
    const dialog = container.querySelector('dialog');
    expect(dialog?.querySelector('[data-testid="missing-pdf-card"]')).toBeNull();
    expect(dialog?.querySelector('[data-testid="zoom-pan-wrapper"]')).toBeNull();
    expect(dialog?.querySelector('[aria-label="Chord chart"]')).not.toBeNull();
    expect(hasSpy).not.toHaveBeenCalled();
  });

  it('previews a missing PDF using that exact edition without silently choosing another edition', async () => {
    await persistSignalsAndSync();
    const hasSpy = vi
      .spyOn(blobStore, 'has')
      .mockImplementation(async (hash) => hash !== 'pdf-missing');
    render(<SetlistView />, container);
    await openRoundMidnightEditions();

    previewButton("'Round Midnight (Missing Scan)").click();
    await vi.waitFor(() => {
      const dialog = container.querySelector('dialog');
      expect(dialog).not.toBeNull();
      const missing = dialog?.querySelector('[data-testid="missing-pdf-card"]');
      expect(missing).not.toBeNull();
      expect(missing?.textContent).toContain('Missing PDF');
      expect(missing?.textContent).toContain('missing-scan.pdf');
      expect(dialog?.textContent).toContain('Missing Scan');
      expect(dialog?.textContent).toContain('missing-scan.pdf');
    });
    const dialog = container.querySelector('dialog');
    expect(dialog?.textContent).not.toContain('nrealbk1.pdf');
    expect(dialog?.textContent).not.toContain('alt-scan.pdf');
    expect(hasSpy).toHaveBeenCalledWith('pdf-missing');
  });

  it('supports direct Add without opening preview and persists the exact preferred chart once', async () => {
    await persistSignalsAndSync();
    render(<SetlistView />, container);
    const beforeSetlist = await db.setlists.get('sl-preview');
    const beforeControl = await readLibraryControl(db);

    const addButton = container.querySelector(
      `button[aria-label="Add 'Round Midnight to setlist"]`,
    ) as HTMLButtonElement | null;
    expect(addButton).not.toBeNull();
    addButton?.click();

    await vi.waitFor(async () => {
      const saved = await db.setlists.get('sl-preview');
      expect(saved?.items).toHaveLength(2);
      expect(saved?.items[1]).toMatchObject({ kind: 'chart', chartId: 'chart-rm-book' });
    });
    expect(container.querySelector('dialog')).toBeNull();
    expect(container.querySelector('[data-testid="choose-chart-modal"]')).toBeNull();
    const saved = await db.setlists.get('sl-preview');
    expect(saved?.items[0]).toEqual(beforeSetlist?.items[0]);
    expect(Object.keys(saved?.items[1] ?? {}).sort()).toEqual(['chartId', 'id', 'kind']);
    expect(await readLibraryControl(db)).toEqual({
      ...beforeControl,
      revision: beforeControl.revision + 1,
    });
    expect(container.textContent).toContain("Added 'Round Midnight to Preview Gig.");
  });

  it('keeps swapping and chartless conversion in place while preserving item identity and metadata', async () => {
    const setlistWithChart: Setlist = {
      ...baseSetlist,
      items: [
        {
          id: 'item-chart',
          kind: 'chart',
          chartId: 'chart-rm-book',
          targetKey: { pitchClass: 5, display: 'F', quality: 'maj' },
          tempo: '120',
          note: 'straight',
        },
      ],
    };
    resetPreviewFixtures(setlistWithChart);
    await persistSignalsAndSync();
    render(<SetlistView />, container);

    (container.querySelector('[data-testid="row-source-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      const modal = container.querySelector('[data-testid="choose-chart-modal"]');
      expect(modal).not.toBeNull();
      expect(modal?.textContent).toContain("Swap Chart · #1 'Round Midnight");
      expect(modal?.textContent).toContain('Current:');
      expect(modal?.textContent).toContain('The New Real Book Vol. 1');
    });

    const alternateOption = Array.from(
      container.querySelectorAll('[data-testid="choose-chart-option"]'),
    ).find((option) => option.textContent?.includes('Alternate Scan')) as HTMLButtonElement;
    expect(alternateOption).toBeDefined();
    alternateOption.click();

    await vi.waitFor(async () => {
      expect(container.querySelector('[data-testid="choose-chart-modal"]')).toBeNull();
      const saved = await db.setlists.get('sl-preview');
      expect(saved?.items[0]).toMatchObject({
        id: 'item-chart',
        kind: 'chart',
        chartId: 'chart-rm-alt',
        targetKey: { pitchClass: 5, display: 'F', quality: 'maj' },
        tempo: '120',
        note: 'straight',
      });
    });

    (container.querySelector('[data-testid="row-source-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="modal-unlink-chart-btn"]')).not.toBeNull();
    });
    (
      container.querySelector('[data-testid="modal-unlink-chart-btn"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(async () => {
      expect(container.querySelector('[data-testid="choose-chart-modal"]')).toBeNull();
      const saved = await db.setlists.get('sl-preview');
      expect(saved?.items[0]).toEqual({
        id: 'item-chart',
        kind: 'placeholder',
        title: "'Round Midnight",
        key: { pitchClass: 5, display: 'F', quality: 'maj' },
        tempo: '120',
        note: 'straight',
      });
    });
  });

  it('keeps the swap dialog open and preserves a replacement made after it opened', async () => {
    const item = { id: 'item-chart', kind: 'chart', chartId: 'chart-rm-book' } as const;
    const setlist = { ...baseSetlist, items: [item] };
    resetPreviewFixtures(setlist);
    await persistSignalsAndSync();
    render(<SetlistView />, container);

    (container.querySelector('[data-testid="row-source-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="choose-chart-modal"]')?.textContent).toContain(
        "Swap Chart · #1 'Round Midnight",
      );
    });
    const replacement = { ...item, chartId: 'chart-bossa-real6', note: 'New chart' };
    await putSetlist({ ...setlist, items: [replacement] });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="setlist-item-row"]')?.textContent).toContain(
        'Blue Bossa',
      );
    });

    (
      container.querySelector('[data-testid="modal-unlink-chart-btn"]') as HTMLButtonElement
    ).click();
    await vi.waitFor(() => {
      const modal = container.querySelector('[data-testid="choose-chart-modal"]');
      expect(modal?.querySelector('[role="alert"]')?.textContent).toContain('item changed');
    });
    expect((await db.setlists.get(setlist.id))?.items).toEqual([replacement]);
  });

  it('locks the details draft synchronously during a delayed save and preserves it on failure', async () => {
    const item = { id: 'item-chart', kind: 'chart', chartId: 'chart-rm-book' } as const;
    resetPreviewFixtures({
      ...baseSetlist,
      items: [item, { id: 'next', kind: 'placeholder', title: 'Next Tune' }],
    });
    await persistSignalsAndSync();
    const firstSave = Promise.withResolvers<Setlist>();
    const retry = Promise.withResolvers<void>();
    const save = setlistEdits.saveSetlistEdit;
    const saveSpy = vi
      .spyOn(setlistEdits, 'saveSetlistEdit')
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(async (...args) => {
        await retry.promise;
        return save(...args);
      });
    render(<SetlistView />, container);

    const [edit, editOther] = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="edit-item-details-btn"]',
    );
    edit.click();
    const noteSelector = 'input[aria-label="Edit note"]';
    await vi.waitFor(() => expect(container.querySelector(noteSelector)).not.toBeNull());
    const note = container.querySelector(noteSelector) as HTMLInputElement;
    const drawer = note.closest('form') as HTMLFormElement;
    const done = drawer.querySelector('button[type="submit"]') as HTMLButtonElement;
    const swap = drawer.querySelector('[data-testid="swap-chart-btn"]') as HTMLButtonElement;
    note.value = 'Bass intro';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    done.click();
    // Dispatch before Preact has applied the disabled attributes.
    note.value = 'Unsaved extra text';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    edit.click();
    editOther.click();
    swap.click();
    await vi.waitFor(() => {
      expect(note.disabled).toBe(true);
      expect(done.disabled).toBe(true);
      expect(swap.disabled).toBe(true);
      expect(container.querySelector(noteSelector)).toBe(note);
      expect(container.querySelector('[data-testid="choose-chart-modal"]')).toBeNull();
      expect(note.value).toBe('Bass intro');
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
    firstSave.reject(new Error('Write failed'));
    await vi.waitFor(() => {
      expect(drawer.querySelector('[role="alert"]')?.textContent).toContain('Could not save');
      expect(note.disabled).toBe(false);
      expect(note.value).toBe('Bass intro');
    });

    const cancel = Array.from(drawer.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement;
    done.click();
    cancel.click();
    await vi.waitFor(() => {
      expect(note.disabled).toBe(true);
      expect(container.querySelector(noteSelector)).toBe(note);
    });
    retry.resolve();
    await vi.waitFor(() => expect(container.querySelector(noteSelector)).toBeNull());
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect((await db.setlists.get(baseSetlist.id))?.items[0]).toEqual({
      ...item,
      note: 'Bass intro',
    });
  });

  it('locks paste text, priority and dismissal during a delayed save and preserves the draft on failure', async () => {
    await persistSignalsAndSync();
    const firstSave = Promise.withResolvers<Setlist>();
    const retry = Promise.withResolvers<void>();
    const save = setlistEdits.saveSetlistEdit;
    const saveSpy = vi
      .spyOn(setlistEdits, 'saveSetlistEdit')
      .mockImplementationOnce(() => firstSave.promise)
      .mockImplementationOnce(async (...args) => {
        await retry.promise;
        return save(...args);
      });
    render(<SetlistView />, container);

    (container.querySelector('[data-testid="paste-setlist-btn"]') as HTMLButtonElement).click();
    const textSelector = 'textarea[aria-label="Plain-text setlist content"]';
    await vi.waitFor(() => expect(container.querySelector(textSelector)).not.toBeNull());
    const text = container.querySelector(textSelector) as HTMLTextAreaElement;
    const dialog = text.parentElement as HTMLElement;
    const backdrop = dialog.parentElement as HTMLElement;
    const priority = dialog.querySelector('select') as HTMLSelectElement;
    const close = dialog.querySelector('button[aria-label="Close modal"]') as HTMLButtonElement;
    const button = (label: string) =>
      Array.from(dialog.querySelectorAll('button')).find(
        (candidate) => candidate.textContent?.trim() === label,
      ) as HTMLButtonElement;
    const submit = button('Add to Setlist');
    const cancel = button('Cancel');
    text.value = 'Uncharted Overture';
    text.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(dialog.textContent).toContain('Detected 1 tune'));

    submit.click();
    // Try all dismissal paths and a draft change before the first rerender.
    text.value += '\nUnsaved Second Tune';
    text.dispatchEvent(new Event('input', { bubbles: true }));
    priority.value = 'proj-2';
    priority.dispatchEvent(new Event('change', { bubbles: true }));
    submit.click();
    close.click();
    cancel.click();
    backdrop.click();
    text.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => {
      expect(container.querySelector(textSelector)).toBe(text);
      expect([text, priority, submit, close, cancel].every((control) => control.disabled)).toBe(
        true,
      );
      expect(text.value).toBe('Uncharted Overture');
      expect(priority.value).toBe('');
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
    firstSave.reject(new Error('Write failed'));
    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Could not save');
      expect(text.disabled).toBe(false);
      expect(text.value).toBe('Uncharted Overture');
    });

    submit.click();
    await vi.waitFor(() => expect(text.disabled).toBe(true));
    retry.resolve();
    await vi.waitFor(() => expect(container.querySelector(textSelector)).toBeNull());
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect((await db.setlists.get(baseSetlist.id))?.items).toEqual([
      ...baseSetlist.items,
      expect.objectContaining({ kind: 'placeholder', title: 'Uncharted Overture' }),
    ]);
  });

  it('guards preview Add against double submission and closing while saving', async () => {
    await persistSignalsAndSync();
    vi.spyOn(blobStore, 'has').mockResolvedValue(true);
    const actualAppend = setlistService.appendChartToSetlist;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const appendSpy = vi
      .spyOn(setlistService, 'appendChartToSetlist')
      .mockImplementation(async (setlistId, chartId, targetDb) => {
        await gate;
        return await actualAppend(setlistId, chartId, targetDb);
      });
    render(<SetlistView />, container);
    await openRoundMidnightEditions();
    const beforeControl = await readLibraryControl(db);

    previewButton("'Round Midnight (Alternate Scan)").click();
    await vi.waitFor(() => {
      expect(container.querySelector('dialog')).not.toBeNull();
    });
    const addButton = Array.from(container.querySelectorAll('dialog button')).find(
      (button) => button.textContent?.trim() === 'Add to Setlist',
    ) as HTMLButtonElement;
    addButton.click();
    await vi.waitFor(() => {
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(addButton.textContent).toContain('Adding');
    });

    addButton.click();
    (container.querySelector('button[aria-label="Close preview"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('dialog')).not.toBeNull();

    release();
    await vi.waitFor(async () => {
      expect(container.querySelector('dialog')).toBeNull();
      const saved = await db.setlists.get('sl-preview');
      expect(saved?.items).toHaveLength(2);
      expect(saved?.items[1]).toMatchObject({ kind: 'chart', chartId: 'chart-rm-alt' });
    });
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(await readLibraryControl(db)).toEqual({
      ...beforeControl,
      revision: beforeControl.revision + 1,
    });
  });

  it('reports append failure without closing or claiming success and writes nothing', async () => {
    await persistSignalsAndSync();
    vi.spyOn(blobStore, 'has').mockResolvedValue(true);
    vi.spyOn(setlistService, 'appendChartToSetlist').mockRejectedValue(
      new setlistService.SetlistAppendError('chart-missing'),
    );
    render(<SetlistView />, container);
    await openRoundMidnightEditions();
    const beforeSetlist = await db.setlists.get('sl-preview');
    const beforeControl = await readLibraryControl(db);

    previewButton("'Round Midnight (Alternate Scan)").click();
    await vi.waitFor(() => {
      expect(container.querySelector('dialog')).not.toBeNull();
    });
    const addButton = Array.from(container.querySelectorAll('dialog button')).find(
      (button) => button.textContent?.trim() === 'Add to Setlist',
    ) as HTMLButtonElement;
    addButton.click();

    await vi.waitFor(() => {
      const alert = container.querySelector('dialog [role="alert"]');
      expect(alert?.textContent).toBe('This chart no longer exists in your library.');
    });
    expect(container.querySelector('dialog')).not.toBeNull();
    expect(container.textContent).not.toContain("Added 'Round Midnight");
    expect(await db.setlists.get('sl-preview')).toEqual(beforeSetlist);
    expect(await readLibraryControl(db)).toEqual(beforeControl);
  });

  it('reports a missing destination after preview opens and blocks the add', async () => {
    await persistSignalsAndSync();
    vi.spyOn(blobStore, 'has').mockResolvedValue(true);
    render(<SetlistView />, container);
    await openRoundMidnightEditions();
    previewButton("'Round Midnight (Alternate Scan)").click();
    await vi.waitFor(() => {
      expect(container.querySelector('dialog')).not.toBeNull();
    });

    await db.setlists.delete('sl-preview');
    await vi.waitFor(() => {
      expect(container.querySelector('dialog [role="alert"]')?.textContent).toBe(
        'This setlist no longer exists.',
      );
    });
    const addButton = Array.from(container.querySelectorAll('dialog button')).find(
      (button) => button.textContent?.trim() === 'Add to Setlist',
    ) as HTMLButtonElement;
    expect(addButton.getAttribute('aria-disabled')).toBe('true');
    addButton.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.querySelector('dialog')).not.toBeNull();
    expect(await db.setlists.get('sl-preview')).toBeUndefined();
    expect(container.textContent).not.toContain("Added 'Round Midnight");
  });

  it('reports transactional editor save failure without mutating the saved setlist', async () => {
    await persistSignalsAndSync();
    render(<SetlistView />, container);
    await vi.waitFor(() => {
      expect(container.querySelector('input[aria-label="Section title"]')).not.toBeNull();
    });

    await disconnectSync();
    await db.setlists.delete('sl-preview');
    (container.querySelector('button[title="Convert to Encore"]') as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'Could not save the setlist edit. Reopen the setlist and try again.',
      );
    });
    expect(await db.setlists.get('sl-preview')).toBeUndefined();
    expect(setlistsSignal.value.find(({ id }) => id === 'sl-preview')?.items[0]).toMatchObject({
      kind: 'section',
      title: 'Set 1',
    });
  });
});
