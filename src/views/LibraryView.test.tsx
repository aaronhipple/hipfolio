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

  it('does not render Public Domain (US) filter button, but retains PD badge for public domain songs', () => {
    render(<LibraryView />, container);

    expect(container.querySelector('[data-testid="pd-filter-btn"]')).toBeNull();
    expect(container.textContent).toContain('Public Domain Tune');
    expect(container.textContent).toContain('Modern Copyrighted Tune');
    expect(container.querySelector('[title="Public Domain (US)"]')).not.toBeNull();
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

  it('opens Merge Songs confirmation modal and calls mergeSongs when confirmed', async () => {
    const mergeSpy = vi.spyOn(metadataService, 'mergeSongs').mockResolvedValue({
      survivingSong: mockSongPD,
      movedChartsCount: 1,
      deletedSongsCount: 1,
    });

    render(<LibraryView />, container);

    // Select both charts (spanning 2 distinct songs)
    const checkboxes = container.querySelectorAll(
      'input[type="checkbox"][aria-label^="Select chart"]',
    );
    expect(checkboxes.length).toBe(2);

    (checkboxes[0] as HTMLInputElement).click();
    (checkboxes[1] as HTMLInputElement).click();
    await new Promise((r) => setTimeout(r, 20));

    // Merge into 1 Song button should appear
    const mergeBtn = container.querySelector(
      '[data-testid="merge-songs-btn"]',
    ) as HTMLButtonElement;
    expect(mergeBtn).not.toBeNull();
    expect(mergeBtn.textContent).toBe('Merge into 1 Song');

    // Click merge button -> opens confirmation modal
    mergeBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const modal = container.querySelector('[data-testid="merge-songs-modal"]');
    expect(modal).not.toBeNull();

    const titleInput = container.querySelector(
      '[data-testid="merge-canonical-title-input"]',
    ) as HTMLInputElement;
    expect(titleInput).not.toBeNull();
    expect(titleInput.value).toBe('Public Domain Tune');

    // Confirm merge
    const confirmBtn = container.querySelector(
      '[data-testid="merge-confirm-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn).not.toBeNull();
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(mergeSpy).toHaveBeenCalledWith('song-pd', ['song-cr'], {
        canonicalTitle: 'Public Domain Tune',
      });
    });

    // Toast notification should appear
    await vi.waitFor(() => {
      const toast = container.querySelector('[data-testid="library-toast"]');
      expect(toast?.textContent).toBe('Merged 2 songs into "Public Domain Tune"');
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
