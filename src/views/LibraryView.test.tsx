import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chart, Song } from '../model/types';
import * as metadataService from '../services/metadataService';
import {
  booksSignal,
  chartsSignal,
  pdfFilesSignal,
  projectsSignal,
  selectedProjectId,
  setlistsSignal,
  songsSignal,
} from '../state/appState';
import { LibraryView } from './LibraryView';

describe('LibraryView - Phase 2 Wave 2C features', () => {
  let container: HTMLDivElement;

  const mockSongPD: Song = {
    id: 'song-pd',
    title: 'Public Domain Tune',
    normalizedTitle: 'public domain tune',
    year: 1920,
    copyrightStatus: 'public-domain',
    aliases: [],
    tags: ['trad'],
    updatedAt: 1000,
  };

  const mockSongCopyrighted: Song = {
    id: 'song-cr',
    title: 'Modern Copyrighted Tune',
    normalizedTitle: 'modern copyrighted tune',
    year: 2020,
    copyrightStatus: 'copyrighted',
    aliases: [],
    tags: ['pop'],
    updatedAt: 1000,
  };

  const mockChartPD: Chart = {
    id: 'chart-pd',
    songId: 'song-pd',
    label: 'Trad Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const mockChartCR: Chart = {
    id: 'chart-cr',
    songId: 'song-cr',
    label: 'Modern Sheet',
    pageCount: 2,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;

    songsSignal.value = [mockSongPD, mockSongCopyrighted];
    chartsSignal.value = [mockChartPD, mockChartCR];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders HipFolio header brand text', () => {
    render(<LibraryView />, container);
    const headerTitle = container.querySelector('h2');
    expect(headerTitle?.textContent).toBe('HipFolio');
  });

  it('filters library using Public Domain (US) filter pill', async () => {
    render(<LibraryView />, container);

    // Initially both songs are visible
    expect(container.textContent).toContain('Public Domain Tune');
    expect(container.textContent).toContain('Modern Copyrighted Tune');

    const pdFilterBtn = container.querySelector(
      '[data-testid="pd-filter-btn"]',
    ) as HTMLButtonElement;
    expect(pdFilterBtn).not.toBeNull();

    // Click filter
    pdFilterBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    // Only PD song should be visible
    expect(container.textContent).toContain('Public Domain Tune');
    expect(container.textContent).not.toContain('Modern Copyrighted Tune');

    // Click again to toggle off
    pdFilterBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.textContent).toContain('Public Domain Tune');
    expect(container.textContent).toContain('Modern Copyrighted Tune');
  });

  it('opens MetadataModal when clicking edit (✎) button on a song row', async () => {
    render(<LibraryView />, container);

    const editBtns = container.querySelectorAll('[data-testid="song-edit-btn"]');
    expect(editBtns.length).toBeGreaterThan(0);

    // Modal not open initially
    expect(container.querySelector('[data-testid="metadata-modal"]')).toBeNull();

    // Click first edit button
    (editBtns[0] as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector('[data-testid="metadata-modal"]')).not.toBeNull();
  });

  it('shows Merge Songs button in bulk bar when selected charts span 2+ songs', async () => {
    const mergeSpy = vi
      .spyOn(metadataService, 'mergeSongs')
      .mockResolvedValue({ targetSong: mockSongPD, movedCharts: 1, deletedSongs: 1 });
    window.confirm = vi.fn().mockReturnValue(true);

    render(<LibraryView />, container);

    // Select first chart
    const checkboxes = container.querySelectorAll(
      'input[type="checkbox"][aria-label^="Select chart"]',
    );
    expect(checkboxes.length).toBe(2);

    (checkboxes[0] as HTMLInputElement).click();
    (checkboxes[1] as HTMLInputElement).click();
    await new Promise((r) => setTimeout(r, 20));

    // Merge Songs button should appear
    const mergeBtn = container.querySelector(
      '[data-testid="bulk-merge-songs-btn"]',
    ) as HTMLButtonElement;
    expect(mergeBtn).not.toBeNull();

    // Click merge
    mergeBtn.click();
    await vi.waitFor(() => {
      expect(mergeSpy).toHaveBeenCalled();
    });
  });

  it('opens BookManagerModal when clicking Books & Indexes button in sidebar', async () => {
    render(<LibraryView />, container);

    const booksBtn = container.querySelector(
      '[data-testid="books-manager-btn"]',
    ) as HTMLButtonElement;
    expect(booksBtn).not.toBeNull();

    expect(container.querySelector('[data-testid="book-manager-modal"]')).toBeNull();

    booksBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector('[data-testid="book-manager-modal"]')).not.toBeNull();
  });
});
