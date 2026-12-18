import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book, Chart, PdfFile, Project, Song } from '../model/types';
import * as integrityService from '../services/integrityService';
import * as metadataService from '../services/metadataService';
import {
  activeView,
  booksSignal,
  chartsSignal,
  isHydratedSignal,
  pdfFilesSignal,
  projectsSignal,
  readerState,
  resetNavigationState,
  selectedBookId,
  selectedProjectId,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import * as dbModule from '../storage/db';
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
    selectedBookId.value = null;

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

    // Merge button should appear
    const mergeBtn = container.querySelector(
      '[data-testid="merge-songs-btn"]',
    ) as HTMLButtonElement;
    expect(mergeBtn).not.toBeNull();
    expect(mergeBtn.textContent).toBe('Merge');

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

describe('LibraryView - Books Sidebar & Book View', () => {
  let container: HTMLDivElement;

  const mockProject: Project = {
    id: 'proj-jazz',
    name: 'Jazz Combo',
    color: '#38bdf8',
    updatedAt: 1000,
  };

  const mockBook: Book = {
    id: 'book-rb6',
    title: 'Real Book Vol. 1 (6th Ed)',
    igbBookCode: 'crealbk1',
    projectIds: [],
    updatedAt: 1000,
  };

  const mockUnlinkedBook: Book = {
    id: 'book-sher',
    title: 'The New Real Book',
    igbBookCode: 'newreal1',
    projectIds: [],
    updatedAt: 1000,
  };

  const mockBookPdf: PdfFile = {
    id: 'pdf-rb6-c',
    filename: 'crealbk1.pdf',
    aliases: [],
    pageCount: 460,
    byteSize: 12000000,
    bookId: 'book-rb6',
    kind: 'fakebook',
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1000,
  };

  const songZebra: Song = {
    id: 'song-zebra',
    title: 'Zebra Blues',
    normalizedTitle: 'zebra blues',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const songAlpha: Song = {
    id: 'song-alpha',
    title: 'Alpha Waltz',
    normalizedTitle: 'alpha waltz',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const songOther: Song = {
    id: 'song-other',
    title: 'Standalone Chart',
    normalizedTitle: 'standalone chart',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartZebra: Chart = {
    id: 'chart-zebra',
    songId: 'song-zebra',
    bookId: 'book-rb6',
    pdfId: 'pdf-rb6-c',
    bookPage: 12,
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartAlpha: Chart = {
    id: 'chart-alpha',
    songId: 'song-alpha',
    bookId: 'book-rb6',
    pdfId: 'pdf-rb6-c',
    bookPage: 48,
    pageCount: 2,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartOther: Chart = {
    id: 'chart-other',
    songId: 'song-other',
    label: 'Gig Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: ['proj-jazz'],
    tags: [],
    updatedAt: 1000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    projectsSignal.value = [mockProject];
    booksSignal.value = [mockBook, mockUnlinkedBook];
    pdfFilesSignal.value = [mockBookPdf];
    setlistsSignal.value = [];
    songsSignal.value = [songZebra, songAlpha, songOther];
    chartsSignal.value = [chartZebra, chartAlpha, chartOther];
    selectedProjectId.value = 'proj-jazz';
    selectedBookId.value = null;
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();
  });

  it('selecting a Book filters charts, renders Book View banner, sorts by bookPage, and nudges page offset', async () => {
    const putPdfSpy = vi.spyOn(dbModule, 'putPdfFile').mockResolvedValue('pdf-rb6-c');

    render(<LibraryView />, container);

    // Books section renders in sidebar with chart counts
    const bookNavItems = container.querySelectorAll('[data-testid="book-nav-item"]');
    expect(bookNavItems.length).toBe(2);
    expect(bookNavItems[0].textContent).toContain('Real Book Vol. 1 (6th Ed)');
    expect(bookNavItems[0].textContent).toContain('2');

    // Click the first book
    (bookNavItems[0] as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));

    // Mutually exclusive with selectedProjectId
    expect(selectedBookId.value).toBe('book-rb6');
    expect(selectedProjectId.value).toBeNull();

    // Book View banner appears with book title, igbBookCode pill, PDF status, and sort toggle
    const banner = container.querySelector('[data-testid="book-view-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('Real Book Vol. 1 (6th Ed)');
    expect(banner?.textContent).toContain('crealbk1');
    expect(banner?.textContent).toContain('2 charts');
    expect(banner?.textContent).toContain('crealbk1.pdf');
    expect(banner?.textContent).toContain('Offset: 0');

    const sortToggle = container.querySelector('[data-testid="book-sort-toggle"]');
    expect(sortToggle).not.toBeNull();
    expect(sortToggle?.textContent).toContain('Sort: Page Order');
    expect(sortToggle?.textContent).toContain('A–Z');

    // Filtered to only the 2 charts in mockBook, sorted by bookPage ascending (p. 12 before p. 48)
    let rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('Zebra Blues');
    expect(rows[0].textContent).toContain('p. 12');
    expect(rows[1].textContent).toContain('Alpha Waltz');
    expect(rows[1].textContent).toContain('p. 48');
    expect(container.textContent).not.toContain('Standalone Chart');

    // Switch sort to A–Z
    const alphaBtn = container.querySelector(
      '[data-testid="book-sort-alpha-btn"]',
    ) as HTMLButtonElement;
    alphaBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
    expect(rows[0].textContent).toContain('Alpha Waltz');
    expect(rows[1].textContent).toContain('Zebra Blues');

    // Nudge inline Page Offset by -1
    const minusBtn = container.querySelector(
      '[data-testid="book-offset-minus"]',
    ) as HTMLButtonElement;
    expect(minusBtn).not.toBeNull();
    minusBtn.click();

    await vi.waitFor(() => {
      expect(putPdfSpy).toHaveBeenCalledTimes(1);
    });

    const savedPdf = putPdfSpy.mock.calls[0][0];
    expect(savedPdf.id).toBe('pdf-rb6-c');
    expect(savedPdf.pageAnchors).toEqual([{ bookPage: 2, pdfPage: 1 }]);

    // Signal and banner UI updated
    expect(pdfFilesSignal.value[0].pageAnchors).toEqual([{ bookPage: 2, pdfPage: 1 }]);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="book-offset-value"]')?.textContent).toBe(
        'Offset: -1',
      );
    });
  });

  it('shows Link PDF button for a book without a linked PDF and opens BookManagerModal', async () => {
    render(<LibraryView />, container);

    const bookNavItems = container.querySelectorAll('[data-testid="book-nav-item"]');
    (bookNavItems[1] as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));

    const linkPdfBtn = container.querySelector(
      '[data-testid="book-link-pdf-btn"]',
    ) as HTMLButtonElement;
    expect(linkPdfBtn).not.toBeNull();
    expect(linkPdfBtn.textContent).toBe('Link PDF');

    linkPdfBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector('[data-testid="book-manager-modal"]')).not.toBeNull();
  });

  it('manages page anchors: opens panel, adds sorted mid-book anchor, removes and resets cleanly', async () => {
    const putPdfSpy = vi.spyOn(dbModule, 'putPdfFile').mockResolvedValue('pdf-rb6-c');

    // Start with an existing anchor at bookPage 1 -> pdfPage 16 (offset +15)
    pdfFilesSignal.value = [
      {
        ...mockBookPdf,
        pageAnchors: [{ bookPage: 1, pdfPage: 16 }],
      },
    ];
    selectedBookId.value = 'book-rb6';
    selectedProjectId.value = null;

    render(<LibraryView />, container);

    const toggleBtn = container.querySelector(
      '[data-testid="book-anchors-toggle"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn.textContent).toBe('Anchors (1)');
    expect(container.querySelector('[data-testid="book-anchors-panel"]')).toBeNull();

    // Expand anchors panel
    toggleBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const panel = container.querySelector('[data-testid="book-anchors-panel"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('From book p. 1 → PDF p. 16 (offset +15)');

    // Add mid-book anchor: bookPage 200 -> pdfPage 213 (offset +13)
    const bookPageInput = container.querySelector(
      '[data-testid="anchor-book-page-input"]',
    ) as HTMLInputElement;
    const pdfPageInput = container.querySelector(
      '[data-testid="anchor-pdf-page-input"]',
    ) as HTMLInputElement;
    const addBtn = container.querySelector('[data-testid="add-anchor-btn"]') as HTMLButtonElement;

    bookPageInput.value = '200';
    bookPageInput.dispatchEvent(new Event('input', { bubbles: true }));
    pdfPageInput.value = '213';
    pdfPageInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    addBtn.click();

    await vi.waitFor(() => {
      expect(putPdfSpy).toHaveBeenCalledTimes(1);
    });

    const savedAfterAdd = putPdfSpy.mock.calls[0][0];
    expect(savedAfterAdd.pageAnchors).toEqual([
      { bookPage: 1, pdfPage: 16 },
      { bookPage: 200, pdfPage: 213 },
    ]);
    expect(pdfFilesSignal.value[0].pageAnchors).toEqual([
      { bookPage: 1, pdfPage: 16 },
      { bookPage: 200, pdfPage: 213 },
    ]);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="book-anchors-toggle"]')?.textContent).toBe(
        'Anchors (2)',
      );
      expect(container.querySelector('[data-testid="book-anchors-panel"]')?.textContent).toContain(
        'From book p. 200 → PDF p. 213 (offset +13)',
      );
    });

    // Remove the second anchor (bookPage 200)
    const removeBtns = container.querySelectorAll('[data-testid="remove-anchor-btn"]');
    expect(removeBtns.length).toBe(2);
    (removeBtns[1] as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(putPdfSpy).toHaveBeenCalledTimes(2);
      expect(container.querySelector('[data-testid="book-anchors-toggle"]')?.textContent).toBe(
        'Anchors (1)',
      );
    });
    expect(putPdfSpy.mock.calls[1][0].pageAnchors).toEqual([{ bookPage: 1, pdfPage: 16 }]);

    // Reset all anchors
    const resetBtn = container.querySelector(
      '[data-testid="reset-anchors-btn"]',
    ) as HTMLButtonElement;
    await vi.waitFor(() => {
      expect(resetBtn.disabled).toBe(false);
    });
    resetBtn.click();

    await vi.waitFor(() => {
      expect(putPdfSpy).toHaveBeenCalledTimes(3);
    });
    expect(putPdfSpy.mock.calls[2][0].pageAnchors).toEqual([]);
    expect(pdfFilesSignal.value[0].pageAnchors).toEqual([]);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="book-anchors-panel"]')?.textContent).toContain(
        'Default (offset 0 — no custom anchors)',
      );
      expect(container.querySelector('[data-testid="book-anchors-toggle"]')?.textContent).toBe(
        'Anchors (0)',
      );
    });
  });

  it('marks a Book View chart missing, hides it from All Songs & default Book View, and restores it via Show 1 missing', async () => {
    const putPdfSpy = vi.spyOn(dbModule, 'putPdfFile').mockResolvedValue('pdf-nrb1');

    const book: Book = {
      id: 'book-nrb1',
      title: 'New Real Book 1',
      igbBookCode: 'nrealbk1',
      projectIds: [],
      updatedAt: 1000,
    };
    const bookPdf: PdfFile = {
      id: 'pdf-nrb1',
      filename: 'nrealbk1.pdf',
      aliases: [],
      pageCount: 400,
      byteSize: 2048,
      bookId: 'book-nrb1',
      kind: 'fakebook',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1000,
    };
    const songMissing: Song = {
      id: 'song-missing-p3',
      title: 'A Child Is Born',
      normalizedTitle: 'a child is born',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const songPresent: Song = {
      id: 'song-present-p10',
      title: 'All Blues',
      normalizedTitle: 'all blues',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const chartMissing: Chart = {
      id: 'chart-p3',
      songId: 'song-missing-p3',
      bookId: 'book-nrb1',
      bookPage: 3,
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    };
    const chartPresent: Chart = {
      id: 'chart-p10',
      songId: 'song-present-p10',
      bookId: 'book-nrb1',
      bookPage: 10,
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    };

    booksSignal.value = [book];
    pdfFilesSignal.value = [bookPdf];
    songsSignal.value = [songMissing, songPresent];
    chartsSignal.value = [chartMissing, chartPresent];
    selectedBookId.value = 'book-nrb1';

    render(<LibraryView />, container);

    // Initially both charts are visible in Book View and toggle pill is hidden
    expect(container.textContent).toContain('A Child Is Born');
    expect(container.textContent).toContain('All Blues');
    expect(container.querySelector('[data-testid="book-show-missing-toggle"]')).toBeNull();

    // Mark first row (p. 3) missing
    const markMissingBtns = container.querySelectorAll('[data-testid="mark-page-missing-btn"]');
    expect(markMissingBtns.length).toBe(2);
    (markMissingBtns[0] as HTMLButtonElement).click();

    await vi.waitFor(() => {
      expect(putPdfSpy).toHaveBeenCalledTimes(1);
    });
    expect(putPdfSpy.mock.calls[0][0].missingBookPages).toEqual([3]);
    expect(pdfFilesSignal.value[0].missingBookPages).toEqual([3]);

    // Hidden from default Book View, and "Show 1 missing" pill appears
    await vi.waitFor(() => {
      expect(container.textContent).not.toContain('A Child Is Born');
      expect(container.textContent).toContain('All Blues');
      const toggle = container.querySelector('[data-testid="book-show-missing-toggle"]');
      expect(toggle?.textContent).toBe('Show 1 missing');
    });

    // Switch to All Projects -> missing book page is also hidden from All Songs
    selectedBookId.value = null;
    selectedProjectId.value = null;
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="book-view-banner"]')).toBeNull();
      expect(container.textContent).not.toContain('A Child Is Born');
      expect(container.textContent).toContain('All Blues');
    });

    // Switch back to Book View and toggle "Show 1 missing"
    selectedBookId.value = 'book-nrb1';
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="book-show-missing-toggle"]')).not.toBeNull();
    });
    (
      container.querySelector('[data-testid="book-show-missing-toggle"]') as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(container.textContent).toContain('A Child Is Born');
      expect(container.textContent).toContain('● Missing');
      expect(container.querySelector('[data-testid="restore-missing-page-btn"]')).not.toBeNull();
    });

    // Click Restore button
    (
      container.querySelector('[data-testid="restore-missing-page-btn"]') as HTMLButtonElement
    ).click();

    await vi.waitFor(() => {
      expect(putPdfSpy).toHaveBeenCalledTimes(2);
    });
    expect(putPdfSpy.mock.calls[1][0].missingBookPages).toBeUndefined();
    expect(pdfFilesSignal.value[0].missingBookPages).toBeUndefined();

    // Restored in default Book View and toggle pill disappears
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="book-show-missing-toggle"]')).toBeNull();
      expect(container.textContent).toContain('A Child Is Born');
      expect(container.textContent).not.toContain('● Missing');
    });
  });
});

describe('LibraryView - Virtualized Row Windowing', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('mounts only a bounded window of DOM rows for 300 songs and updates slice on scroll', async () => {
    const manySongs: Song[] = [];
    const manyCharts: Chart[] = [];
    for (let i = 1; i <= 300; i++) {
      const padded = String(i).padStart(3, '0');
      const songId = `song-${padded}`;
      manySongs.push({
        id: songId,
        title: `Tune ${padded}`,
        normalizedTitle: `tune ${padded}`,
        aliases: [],
        tags: [],
        updatedAt: 1000,
      });
      manyCharts.push({
        id: `chart-${padded}`,
        songId,
        label: `Sheet ${padded}`,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      });
    }

    songsSignal.value = manySongs;
    chartsSignal.value = manyCharts;

    render(<LibraryView />, container);

    // Initially only a bounded window (< 60 rows, NOT 300!) is mounted
    const initialRows = container.querySelectorAll('[data-testid="song-row"]');
    expect(initialRows.length).toBeGreaterThan(0);
    expect(initialRows.length).toBeLessThan(60);
    expect(container.textContent).toContain('Tune 001');
    expect(container.textContent).not.toContain('Tune 200');

    // Scroll down to row ~100 using the pointer-adaptive row height (38px fine / 52px coarse)
    const rowHeight = window.matchMedia?.('(pointer: fine) and (hover: hover)').matches ? 38 : 52;
    const tableBody = container.querySelector(
      '[data-testid="library-table-body"]',
    ) as HTMLDivElement;
    expect(tableBody).not.toBeNull();

    await vi.waitFor(
      () => {
        tableBody.scrollTop = 100 * rowHeight;
        tableBody.dispatchEvent(new Event('scroll'));
        expect(container.textContent).toContain('Tune 105');
        expect(container.textContent).not.toContain('Tune 001');
      },
      { timeout: 3000 },
    );

    const scrolledRows = container.querySelectorAll('[data-testid="song-row"]');
    expect(scrolledRows.length).toBeGreaterThan(0);
    expect(scrolledRows.length).toBeLessThan(60);
  });
});

describe('LibraryView - Bulk Quick Label', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    resetNavigationState();
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    resetNavigationState();
    vi.restoreAllMocks();
  });

  it('queues every selected chart in flattened-row order even when many are outside the virtualized window', async () => {
    const manySongs: Song[] = [];
    const manyCharts: Chart[] = [];
    for (let i = 1; i <= 300; i++) {
      const padded = String(i).padStart(3, '0');
      const songId = `song-${padded}`;
      manySongs.push({
        id: songId,
        title: `Tune ${padded}`,
        normalizedTitle: `tune ${padded}`,
        aliases: [],
        tags: [],
        updatedAt: 1000,
      });
      manyCharts.push({
        id: `chart-${padded}`,
        songId,
        label: `Sheet ${padded}`,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      });
    }

    songsSignal.value = manySongs;
    chartsSignal.value = manyCharts;

    render(<LibraryView />, container);

    const initialRows = container.querySelectorAll('[data-testid="song-row"]');
    expect(initialRows.length).toBeGreaterThan(0);
    expect(initialRows.length).toBeLessThan(60);
    expect(container.textContent).not.toContain('Tune 300');

    const selectAllCheckbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(selectAllCheckbox).not.toBeNull();
    selectAllCheckbox.click();
    await new Promise((r) => setTimeout(r, 20));

    const quickLabelBtn = container.querySelector(
      '[data-testid="bulk-quick-label-btn"]',
    ) as HTMLButtonElement;
    expect(quickLabelBtn).not.toBeNull();
    quickLabelBtn.click();

    expect(readerState.value.queueChartIds).toEqual(manyCharts.map((c) => c.id));
    expect(readerState.value.chartId).toBe('chart-001');
    expect(readerState.value.queueLabel).toBe('Selected Charts');
    expect(readerState.value.openLabelDock).toBe(true);
    expect(activeView.value).toBe('reader');
  });
});

describe('LibraryView - Multi-Edition Expand/Collapse & Alignment', () => {
  let container: HTMLDivElement;

  const songMulti1: Song = {
    id: 'song-multi-1',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const songMulti2: Song = {
    id: 'song-multi-2',
    title: 'Blue Bossa',
    normalizedTitle: 'blue bossa',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const songSingle: Song = {
    id: 'song-single-1',
    title: 'All The Things You Are',
    normalizedTitle: 'all the things you are',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartsFixture: Chart[] = [
    {
      id: 'chart-m1-a',
      songId: 'song-multi-1',
      label: 'Real Book C',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'chart-m1-b',
      songId: 'song-multi-1',
      label: 'Vocal Key Eb',
      pageCount: 2,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'chart-m2-a',
      songId: 'song-multi-2',
      label: 'Real Book 6th',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'chart-m2-b',
      songId: 'song-multi-2',
      label: 'Lead Sheet Bb',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'chart-s1',
      songId: 'song-single-1',
      label: 'Standard',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
  ];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    songsSignal.value = [songMulti1, songMulti2, songSingle];
    chartsSignal.value = chartsFixture;
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('starts multi-edition songs collapsed by default, toggles inline on row click, and supports Expand/Collapse All', async () => {
    render(<LibraryView />, container);

    // Collapsed by default: no sub-edition rows rendered
    expect(container.querySelectorAll('[data-parent-song-id]').length).toBe(0);

    // Header shows "Expand All" button
    const expandAllBtn = container.querySelector(
      '[data-testid="toggle-expand-all-btn"]',
    ) as HTMLButtonElement;
    expect(expandAllBtn).not.toBeNull();
    expect(expandAllBtn.textContent).toBe('Expand All');

    // Click parent row for Autumn Leaves -> expands its 2 editions
    const autumnRow = container.querySelector('[data-song-id="song-multi-1"]') as HTMLDivElement;
    expect(autumnRow).not.toBeNull();
    autumnRow.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelectorAll('[data-parent-song-id="song-multi-1"]').length).toBe(2);
    expect(container.querySelectorAll('[data-parent-song-id="song-multi-2"]').length).toBe(0);
    // Still "Expand All" because Blue Bossa is collapsed
    expect(expandAllBtn.textContent).toBe('Expand All');

    // Click "Expand All" -> expands both multi-edition songs
    expandAllBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelectorAll('[data-parent-song-id="song-multi-1"]').length).toBe(2);
    expect(container.querySelectorAll('[data-parent-song-id="song-multi-2"]').length).toBe(2);
    expect(expandAllBtn.textContent).toBe('Collapse All');

    // Click "Collapse All" -> collapses everything back to 0 sub-rows
    expandAllBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelectorAll('[data-parent-song-id]').length).toBe(0);
    expect(expandAllBtn.textContent).toBe('Expand All');
  });
});

describe('LibraryView - Progressive Multi-Transposition Horn Switcher', () => {
  let container: HTMLDivElement;

  const pdfC: PdfFile = {
    id: 'pdf-c',
    filename: 'RealBook-C.pdf',
    aliases: [],
    pageCount: 400,
    byteSize: 1000,
    bookId: 'book-1',
    kind: 'fakebook',
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1,
  };

  const pdfBb: PdfFile = {
    id: 'pdf-bb',
    filename: 'RealBook-Bb.pdf',
    aliases: [],
    pageCount: 400,
    byteSize: 1000,
    bookId: 'book-1',
    kind: 'fakebook',
    writtenFor: 'Bb',
    projectIds: [],
    pageAnchors: [],
    createdAt: 2,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    booksSignal.value = [];
    setlistsSignal.value = [];
    songsSignal.value = [];
    chartsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('does not clutter the Library toolbar with a global horn switcher', () => {
    pdfFilesSignal.value = [pdfC, pdfBb];
    render(<LibraryView />, container);
    expect(container.querySelector('[data-testid="library-instrument-switcher"]')).toBeNull();
  });
});

describe('LibraryView - Preferred Book Order & Multi-Edition Click Preference', () => {
  let container: HTMLDivElement;

  const bookReal6: Book = {
    id: 'book:realbk6',
    title: 'The Real Book Vol. 1 (6th Ed.)',
    projectIds: [],
    updatedAt: 1000,
  };

  const bookNewReal1: Book = {
    id: 'book:nrealbk1',
    title: 'The New Real Book Vol. 1',
    projectIds: [],
    updatedAt: 1000,
  };

  const pdfReal6: PdfFile = {
    id: 'pdf-real6',
    filename: 'realbk6.pdf',
    aliases: [],
    pageCount: 400,
    byteSize: 2000,
    bookId: 'book:realbk6',
    kind: 'fakebook',
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1000,
  };

  const pdfNewReal1: PdfFile = {
    id: 'pdf-nreal1',
    filename: 'nrealbk1.pdf',
    aliases: [],
    pageCount: 400,
    byteSize: 2000,
    bookId: 'book:nrealbk1',
    kind: 'fakebook',
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1000,
  };

  const songAutumn: Song = {
    id: 'song-autumn',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartReal6: Chart = {
    id: 'chart-autumn-real6',
    songId: 'song-autumn',
    bookId: 'book:realbk6',
    bookPage: 36,
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartNewReal1: Chart = {
    id: 'chart-autumn-nreal1',
    songId: 'song-autumn',
    bookId: 'book:nrealbk1',
    bookPage: 15,
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    resetNavigationState();
    projectsSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    booksSignal.value = [bookReal6, bookNewReal1];
    pdfFilesSignal.value = [pdfReal6, pdfNewReal1];
    songsSignal.value = [songAutumn];
    chartsSignal.value = [chartReal6, chartNewReal1];
    settingsSignal.value = {
      ...settingsSignal.value,
      activeInstrument: 'C',
      preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
      multiEditionClickAction: 'expand',
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    resetNavigationState();
    settingsSignal.value = {
      ...settingsSignal.value,
      preferredBookIds: [],
      multiEditionClickAction: 'expand',
    };
    vi.restoreAllMocks();
  });

  it('sorts multi-edition subcharts by preferredBookIds', async () => {
    render(<LibraryView />, container);

    const parentRow = container.querySelector(
      '[data-testid="song-row"][data-song-id="song-autumn"]',
    ) as HTMLElement;
    expect(parentRow).not.toBeNull();
    expect(parentRow.textContent).toContain('2 editions');

    // Expand via chevron button
    const expandBtn = parentRow.querySelector(
      '[data-testid="song-expand-btn"]',
    ) as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    expandBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const subRows = Array.from(container.querySelectorAll('[data-parent-song-id="song-autumn"]'));
    expect(subRows.length).toBe(2);
    expect(subRows[0].textContent).toContain('The New Real Book Vol. 1');
    expect(subRows[1].textContent).toContain('The Real Book Vol. 1 (6th Ed.)');

    // Collapse back so persistedExpandedSongIds stays clean
    expandBtn.click();
    await new Promise((r) => setTimeout(r, 20));
  });

  it('opens preferred chart directly on row click when multiEditionClickAction is open-preferred, while expand button toggles editions', async () => {
    settingsSignal.value = {
      ...settingsSignal.value,
      preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
      multiEditionClickAction: 'open-preferred',
    };

    render(<LibraryView />, container);

    const parentRow = container.querySelector(
      '[data-testid="song-row"][data-song-id="song-autumn"]',
    ) as HTMLElement;
    expect(parentRow).not.toBeNull();
    expect(parentRow.textContent).toContain('The New Real Book Vol. 1 · +1');

    // Clicking the chevron expands without opening reader
    const expandBtn = parentRow.querySelector(
      '[data-testid="song-expand-btn"]',
    ) as HTMLButtonElement;
    expandBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(activeView.value).toBe('library');
    expect(container.querySelectorAll('[data-parent-song-id="song-autumn"]').length).toBe(2);

    // Collapse back
    expandBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelectorAll('[data-parent-song-id="song-autumn"]').length).toBe(0);

    // Clicking the parent row opens the preferred chart directly in StageReaderView
    parentRow.click();
    expect(activeView.value).toBe('reader');
    expect(readerState.value.chartId).toBe('chart-autumn-nreal1');
  });
});

describe('LibraryView - Chord Books Sidebar, Header Actions & Chart Type Filter', () => {
  let container: HTMLDivElement;

  const pdfBook: Book = {
    id: 'book-rb6',
    title: 'Real Book Vol. 1',
    igbBookCode: 'crealbk1',
    projectIds: [],
    updatedAt: 1000,
  };

  const chordBook: Book = {
    id: 'book:ireal-jazz-1460',
    title: 'Jazz 1460 (iReal)',
    projectIds: ['proj-jazz'],
    updatedAt: 1000,
  };

  const songPdfOnly: Song = {
    id: 'song-pdf-only',
    title: 'PDF Standard',
    normalizedTitle: 'pdf standard',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const songChordOnly: Song = {
    id: 'song-chord-only',
    title: 'iReal Standard',
    normalizedTitle: 'ireal standard',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartPdf: Chart = {
    id: 'chart-pdf-1',
    songId: 'song-pdf-only',
    bookId: 'book-rb6',
    pdfId: 'pdf-rb6',
    bookPage: 10,
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartChord: Chart = {
    id: 'chart-chord-1',
    songId: 'song-chord-only',
    bookId: 'book:ireal-jazz-1460',
    pageCount: 1,
    chordChart: {
      sourceFormat: 'ireal',
      rawProgression: '[*AT44C^7 |A-7 |D-7 |G7 Z',
    },
    supersededPdfHashes: [],
    projectIds: ['proj-jazz'],
    tags: [],
    updatedAt: 1000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    setlistsSignal.value = [];
    pdfFilesSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    booksSignal.value = [pdfBook, chordBook];
    songsSignal.value = [songPdfOnly, songChordOnly];
    chartsSignal.value = [chartPdf, chartChord];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();
  });

  it('partitions Chord Books into sidebar-chord-books-section and hides them from PDF Books', () => {
    render(<LibraryView />, container);

    const pdfBookItems = container.querySelectorAll('[data-testid="book-nav-item"]');
    expect(pdfBookItems.length).toBe(1);
    expect(pdfBookItems[0].textContent).toContain('Real Book Vol. 1');
    expect(pdfBookItems[0].textContent).not.toContain('Jazz 1460 (iReal)');

    const chordBooksSection = container.querySelector(
      '[data-testid="sidebar-chord-books-section"]',
    );
    expect(chordBooksSection).not.toBeNull();

    const chordBookItems = container.querySelectorAll('[data-testid="sidebar-chord-book-item"]');
    expect(chordBookItems.length).toBe(1);
    expect(chordBookItems[0].textContent).toContain('Jazz 1460 (iReal)');
    expect(chordBookItems[0].textContent).toContain('1');
  });

  it('shows All | PDFs | Chords filter only when both chart types exist and filters rows accurately', async () => {
    // Only PDF charts -> filter hidden
    chartsSignal.value = [chartPdf];
    booksSignal.value = [pdfBook];
    render(<LibraryView />, container);
    expect(container.querySelector('[data-testid="chart-type-filter"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-chord-books-section"]')).toBeNull();

    // Both PDF and Chord charts -> filter visible
    chartsSignal.value = [chartPdf, chartChord];
    booksSignal.value = [pdfBook, chordBook];
    await new Promise((r) => setTimeout(r, 20));

    const filter = container.querySelector('[data-testid="chart-type-filter"]');
    expect(filter).not.toBeNull();
    expect(container.textContent).toContain('PDF Standard');
    expect(container.textContent).toContain('iReal Standard');

    // Click PDFs
    const pdfBtn = container.querySelector('[data-testid="chart-type-pdf"]') as HTMLButtonElement;
    pdfBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toContain('PDF Standard');
    expect(container.textContent).not.toContain('iReal Standard');

    // Click Chords
    const chordsBtn = container.querySelector(
      '[data-testid="chart-type-chords"]',
    ) as HTMLButtonElement;
    chordsBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).not.toContain('PDF Standard');
    expect(container.textContent).toContain('iReal Standard');

    // Click All
    const allBtn = container.querySelector('[data-testid="chart-type-all"]') as HTMLButtonElement;
    allBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toContain('PDF Standard');
    expect(container.textContent).toContain('iReal Standard');
  });

  it('renders Chord Book header without PDF controls, clears project assignments, and supports two-step delete', async () => {
    const clearSpy = vi
      .spyOn(integrityService, 'clearBookProjectAssignments')
      .mockResolvedValue({ updatedCharts: 1 });
    const deleteSpy = vi
      .spyOn(integrityService, 'deleteChordBook')
      .mockResolvedValue({ deletedCharts: 1, deletedOrphanSongs: 1 });

    render(<LibraryView />, container);

    // Click Chord Book in sidebar
    const chordBookBtn = container.querySelector(
      '[data-testid="sidebar-chord-book-item"]',
    ) as HTMLButtonElement;
    chordBookBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(selectedBookId.value).toBe('book:ireal-jazz-1460');
    // Chart type filter hidden when a book is selected
    expect(container.querySelector('[data-testid="chart-type-filter"]')).toBeNull();

    // PDF-only controls hidden
    expect(container.querySelector('[data-testid="book-link-pdf-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="book-offset-minus"]')).toBeNull();
    expect(container.querySelector('[data-testid="book-show-missing-toggle"]')).toBeNull();

    // Subtitle & Remove from Project button visible
    const banner = container.querySelector('[data-testid="book-view-banner"]');
    expect(banner?.textContent).toContain('Chord Book · 1 chart');

    const clearBtn = container.querySelector(
      '[data-testid="clear-book-project-btn"]',
    ) as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();
    clearBtn.click();

    await vi.waitFor(() => {
      expect(clearSpy).toHaveBeenCalledWith('book:ireal-jazz-1460');
    });

    // Two-step Delete
    const deleteBtn = container.querySelector(
      '[data-testid="delete-chord-book-btn"]',
    ) as HTMLButtonElement;
    expect(deleteBtn).not.toBeNull();
    deleteBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const confirmDeleteBtn = container.querySelector(
      '[data-testid="confirm-delete-chord-book-btn"]',
    ) as HTMLButtonElement;
    expect(confirmDeleteBtn).not.toBeNull();
    confirmDeleteBtn.click();

    await vi.waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith('book:ireal-jazz-1460');
      expect(selectedBookId.value).toBeNull();
      expect(selectedProjectId.value).toBeNull();
    });
  });

  it('bulk-edits composer, lyricist, and appends tags across selected songs without clobbering existing fields', async () => {
    const song1: Song = {
      id: 'song-bulk-1',
      title: 'Tune Alpha',
      normalizedTitle: 'tune alpha',
      composer: 'Old Composer',
      aliases: [],
      tags: ['swing'],
      updatedAt: 1000,
    };
    const song2: Song = {
      id: 'song-bulk-2',
      title: 'Tune Beta',
      normalizedTitle: 'tune beta',
      aliases: [],
      tags: ['latin'],
      updatedAt: 1000,
    };
    const chart1: Chart = {
      id: 'chart-bulk-1',
      songId: 'song-bulk-1',
      pdfId: 'pdf-bulk-1',
      writtenFor: 'C',
      pdfStartPage: 1,
      pageCount: 1,
      projectIds: [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1000,
    };
    const chart2: Chart = {
      id: 'chart-bulk-2',
      songId: 'song-bulk-2',
      pdfId: 'pdf-bulk-2',
      writtenFor: 'C',
      pdfStartPage: 1,
      pageCount: 1,
      projectIds: [],
      supersededPdfHashes: [],
      tags: [],
      updatedAt: 1000,
    };

    songsSignal.value = [song1, song2];
    chartsSignal.value = [chart1, chart2];
    booksSignal.value = [];
    pdfFilesSignal.value = [
      {
        id: 'pdf-bulk-1',
        filename: 'a.pdf',
        aliases: [],
        pageCount: 1,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        byteSize: 100,
        createdAt: 1000,
      },
      {
        id: 'pdf-bulk-2',
        filename: 'b.pdf',
        aliases: [],
        pageCount: 1,
        kind: 'standalone',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        byteSize: 100,
        createdAt: 1000,
      },
    ];
    selectedBookId.value = null;
    selectedProjectId.value = null;

    const bulkPutSongsSpy = vi.spyOn(dbModule.db.songs, 'bulkPut').mockResolvedValue('song-bulk-2');
    const bulkGetSongsSpy = vi
      .spyOn(dbModule.db.songs, 'bulkGet')
      .mockResolvedValue([song1, song2]);
    const bulkPutChartsSpy = vi
      .spyOn(dbModule.db.charts, 'bulkPut')
      .mockResolvedValue('chart-bulk-2');
    const bulkGetChartsSpy = vi
      .spyOn(dbModule.db.charts, 'bulkGet')
      .mockResolvedValue([chart1, chart2]);
    vi.spyOn(dbModule.db, 'transaction').mockImplementation((async (...args: unknown[]) => {
      const fn = args[args.length - 1] as () => Promise<unknown>;
      return fn();
    }) as never);

    render(<LibraryView />, container);

    // Select both rows via header select-all checkbox
    const selectAllCheckbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(selectAllCheckbox).not.toBeNull();
    selectAllCheckbox.click();
    await new Promise((r) => setTimeout(r, 20));

    // Open Bulk Edit Metadata modal
    const editMetaBtn = container.querySelector(
      '[data-testid="bulk-edit-metadata-btn"]',
    ) as HTMLButtonElement;
    expect(editMetaBtn).not.toBeNull();
    editMetaBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector('[data-testid="bulk-metadata-modal"]')).not.toBeNull();

    // Fill Composer + Lyricist + toggle 'funk' chip + select Written For Bb
    const composerInput = container.querySelector(
      '[data-testid="bulk-composer-input"]',
    ) as HTMLInputElement;
    composerInput.value = 'Duke Ellington';
    composerInput.dispatchEvent(new Event('input', { bubbles: true }));

    const lyricistInput = container.querySelector(
      '[data-testid="bulk-lyricist-input"]',
    ) as HTMLInputElement;
    lyricistInput.value = 'Billy Strayhorn';
    lyricistInput.dispatchEvent(new Event('input', { bubbles: true }));

    const funkChip = container.querySelector(
      '[data-testid="bulk-tag-chip-funk"]',
    ) as HTMLButtonElement;
    funkChip.click();

    const writtenSelect = container.querySelector(
      '[data-testid="bulk-written-for-select"]',
    ) as HTMLSelectElement;
    writtenSelect.value = 'Bb';
    writtenSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    const saveBtn = container.querySelector(
      '[data-testid="bulk-metadata-save-btn"]',
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    saveBtn.click();

    await vi.waitFor(() => {
      expect(bulkGetSongsSpy).toHaveBeenCalled();
      expect(bulkPutSongsSpy).toHaveBeenCalledTimes(1);
      expect(bulkGetChartsSpy).toHaveBeenCalled();
      expect(bulkPutChartsSpy).toHaveBeenCalledTimes(1);
    });

    const savedSongs = bulkPutSongsSpy.mock.calls[0][0] as Song[];
    expect(savedSongs).toHaveLength(2);
    expect(savedSongs[0].composer).toBe('Duke Ellington');
    expect(savedSongs[0].lyricist).toBe('Billy Strayhorn');
    // Appended without wiping existing 'swing' tag
    expect(savedSongs[0].tags).toEqual(['swing', 'funk']);
    expect(savedSongs[1].tags).toEqual(['latin', 'funk']);

    const savedCharts = bulkPutChartsSpy.mock.calls[0][0] as Chart[];
    expect(savedCharts.every((c) => c.writtenFor === 'Bb')).toBe(true);
  });

  it('auto-dismisses the bulk metadata save toast after 3500 ms', async () => {
    const song1: Song = {
      id: 'song-bulk-toast-1',
      title: 'Toast Tune Alpha',
      normalizedTitle: 'toast tune alpha',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const song2: Song = {
      id: 'song-bulk-toast-2',
      title: 'Toast Tune Beta',
      normalizedTitle: 'toast tune beta',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const chart1: Chart = {
      id: 'chart-bulk-toast-1',
      songId: 'song-bulk-toast-1',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    };
    const chart2: Chart = {
      id: 'chart-bulk-toast-2',
      songId: 'song-bulk-toast-2',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    };

    songsSignal.value = [song1, song2];
    chartsSignal.value = [chart1, chart2];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    selectedBookId.value = null;
    selectedProjectId.value = null;

    const bulkPutSongsSpy = vi
      .spyOn(dbModule.db.songs, 'bulkPut')
      .mockResolvedValue('song-bulk-toast-2');
    const bulkGetSongsSpy = vi
      .spyOn(dbModule.db.songs, 'bulkGet')
      .mockResolvedValue([song1, song2]);
    const bulkPutChartsSpy = vi
      .spyOn(dbModule.db.charts, 'bulkPut')
      .mockResolvedValue('chart-bulk-toast-2');
    const bulkGetChartsSpy = vi
      .spyOn(dbModule.db.charts, 'bulkGet')
      .mockResolvedValue([chart1, chart2]);
    vi.spyOn(dbModule.db, 'transaction').mockImplementation((async (...args: unknown[]) => {
      const fn = args[args.length - 1] as () => Promise<unknown>;
      return fn();
    }) as never);

    render(<LibraryView />, container);

    const selectAllCheckbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(selectAllCheckbox).not.toBeNull();
    selectAllCheckbox.click();
    await new Promise((r) => setTimeout(r, 20));

    const editMetaBtn = container.querySelector(
      '[data-testid="bulk-edit-metadata-btn"]',
    ) as HTMLButtonElement;
    editMetaBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const composerInput = container.querySelector(
      '[data-testid="bulk-composer-input"]',
    ) as HTMLInputElement;
    composerInput.value = 'Toast Composer';
    composerInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    const saveBtn = container.querySelector(
      '[data-testid="bulk-metadata-save-btn"]',
    ) as HTMLButtonElement;

    vi.useFakeTimers();
    try {
      saveBtn.click();
      for (let i = 0; i < 20; i++) {
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(0);

      expect(bulkGetSongsSpy).toHaveBeenCalled();
      expect(bulkPutSongsSpy).toHaveBeenCalledTimes(1);
      expect(bulkGetChartsSpy).not.toHaveBeenCalled();
      expect(bulkPutChartsSpy).not.toHaveBeenCalled();

      const toast = () => container.querySelector('[data-testid="library-toast"]');
      expect(toast()?.textContent).toBe('Updated metadata for 2 songs');

      await vi.advanceTimersByTimeAsync(3499);
      expect(toast()?.textContent).toBe('Updated metadata for 2 songs');

      await vi.advanceTimersByTimeAsync(1);
      expect(toast()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not flash OnboardingGuide or empty-state messages before initial IndexedDB hydration completes', async () => {
    songsSignal.value = [];
    booksSignal.value = [];
    chartsSignal.value = [];
    setlistsSignal.value = [];
    isHydratedSignal.value = false;

    render(<LibraryView />, container);
    expect(container.querySelector('[data-testid="onboarding-guide"]')).toBeNull();
    expect(container.textContent).not.toContain('Your library is empty');
    expect(container.textContent).not.toContain('No books installed');
    expect(container.textContent).not.toContain('No setlists yet');

    // Once hydration completes on an empty library, OnboardingGuide appears cleanly
    isHydratedSignal.value = true;
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="onboarding-guide"]')).not.toBeNull();
    });
  });
});

describe('LibraryView - Tags Popover & #tag Search', () => {
  let container: HTMLDivElement;

  const songAutumnSwing: Song = {
    id: 'song-autumn-swing',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: ['swing'],
    updatedAt: 1000,
  };

  const songMistyBallad: Song = {
    id: 'song-misty-ballad',
    title: 'Misty',
    normalizedTitle: 'misty',
    aliases: [],
    tags: ['ballad'],
    updatedAt: 1000,
  };

  const songBalladTitleOnly: Song = {
    id: 'song-ballad-title-only',
    title: 'Ballad for Trane',
    normalizedTitle: 'ballad for trane',
    aliases: [],
    tags: ['swing'],
    updatedAt: 1000,
  };

  const chartAutumnSwing: Chart = {
    id: 'chart-autumn-swing',
    songId: 'song-autumn-swing',
    label: 'Lead Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartMistyBallad: Chart = {
    id: 'chart-misty-ballad',
    songId: 'song-misty-ballad',
    label: 'Lead Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: ['bass-clef'],
    updatedAt: 1000,
  };

  const chartBalladTitleOnly: Chart = {
    id: 'chart-ballad-title-only',
    songId: 'song-ballad-title-only',
    label: 'Lead Sheet',
    pageCount: 1,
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
    selectedBookId.value = null;
    songsSignal.value = [songAutumnSwing, songMistyBallad, songBalladTitleOnly];
    chartsSignal.value = [chartAutumnSwing, chartMistyBallad, chartBalladTitleOnly];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('opens Tags popover, filters by selected tag, shows active pill with × clear button, and clears without reopening popover', async () => {
    render(<LibraryView />, container);

    // Popover is closed initially, clear button is not shown
    expect(container.querySelector('[data-testid="tag-filter-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="tag-filter-clear-btn"]')).toBeNull();

    const triggerBtn = container.querySelector(
      '[data-testid="tag-filter-btn"]',
    ) as HTMLButtonElement;
    expect(triggerBtn).not.toBeNull();
    expect(triggerBtn.textContent).toContain('Tags');

    // Open popover
    triggerBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const popover = container.querySelector('[data-testid="tag-filter-popover"]');
    expect(popover).not.toBeNull();

    // Select 'ballad'
    const balladOption = Array.from(popover?.querySelectorAll('button') ?? []).find(
      (btn) => btn.textContent?.trim() === 'ballad',
    ) as HTMLButtonElement;
    expect(balladOption).not.toBeNull();
    balladOption.click();
    await new Promise((r) => setTimeout(r, 20));

    // Popover closes, library filters to Misty only, active pill shows #ballad + × clear button
    expect(container.querySelector('[data-testid="tag-filter-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="tag-filter-btn"]')?.textContent).toContain(
      '#ballad',
    );
    const clearBtn = container.querySelector(
      '[data-testid="tag-filter-clear-btn"]',
    ) as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();

    let rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('Misty');

    // Click × clear button -> clears active tag without reopening popover
    clearBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector('[data-testid="tag-filter-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="tag-filter-clear-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="tag-filter-btn"]')?.textContent).toContain(
      'Tags',
    );
    rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
    expect(rows).toHaveLength(3);
  });

  it('filters strictly by tags when typing #ballad, prefix #bal, and combined autumn #swing in search', async () => {
    render(<LibraryView />, container);

    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    expect(searchInput.placeholder).toBe('Search songs, composers, #tags, keys...');

    const setSearch = (val: string) => {
      searchInput.value = val;
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    };

    try {
      // #ballad matches Misty (tag: ballad), NOT "Ballad for Trane" (tag: swing)
      setSearch('#ballad');
      await vi.waitFor(
        () => {
          const rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
          expect(rows).toHaveLength(1);
          expect(rows[0].textContent).toContain('Misty');
        },
        { timeout: 3000 },
      );

      // Prefix #bass-c matches chart.tags ['bass-clef'] on Misty
      setSearch('#bass-c');
      await vi.waitFor(
        () => {
          const rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
          expect(rows).toHaveLength(1);
          expect(rows[0].textContent).toContain('Misty');
        },
        { timeout: 3000 },
      );

      // Combined text + #tag: "autumn #swing" matches only Autumn Leaves
      setSearch('autumn #swing');
      await vi.waitFor(
        () => {
          const rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
          expect(rows).toHaveLength(1);
          expect(rows[0].textContent).toContain('Autumn Leaves');
        },
        { timeout: 3000 },
      );
    } finally {
      // Reset search so persistedLibrarySearchQuery stays clean for subsequent tests
      setSearch('');
      await vi.waitFor(
        () => {
          const rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
          expect(rows).toHaveLength(3);
        },
        { timeout: 3000 },
      );
    }
  }, 15_000);

  it('restores library scroll position when unmounting and remounting (returning from Stage Reader)', async () => {
    const manySongs: Song[] = [];
    const manyCharts: Chart[] = [];
    for (let i = 1; i <= 60; i++) {
      const id = `scroll-song-${String(i).padStart(2, '0')}`;
      manySongs.push({
        id,
        title: `Scroll Tune ${String(i).padStart(2, '0')}`,
        normalizedTitle: `scroll tune ${String(i).padStart(2, '0')}`,
        aliases: [],
        tags: [],
        updatedAt: 1000,
      });
      manyCharts.push({
        id: `scroll-chart-${i}`,
        songId: id,
        label: 'Lead Sheet',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      });
    }
    songsSignal.value = manySongs;
    chartsSignal.value = manyCharts;

    render(<LibraryView />, container);
    let firstTableBody: HTMLDivElement | null = null;
    await vi.waitFor(() => {
      firstTableBody = container.querySelector(
        '[data-testid="library-table-body"]',
      ) as HTMLDivElement | null;
      expect(firstTableBody).not.toBeNull();
    });

    // Simulate user scrolling down the library table
    if (!firstTableBody) throw new Error('Expected library-table-body to render');
    (firstTableBody as HTMLDivElement).scrollTop = 420;
    (firstTableBody as HTMLDivElement).dispatchEvent(new Event('scroll'));

    // Unmount (e.g. navigating to Stage Reader)
    render(null, container);

    // Remount (returning to Library)
    render(<LibraryView />, container);

    let restoredTableBody: HTMLDivElement | null = null;
    await vi.waitFor(() => {
      restoredTableBody = container.querySelector(
        '[data-testid="library-table-body"]',
      ) as HTMLDivElement | null;
      expect(restoredTableBody).not.toBeNull();
      expect(restoredTableBody?.scrollTop).toBe(420);
    });

    // Reset persisted scroll position for clean isolation
    if (restoredTableBody) {
      (restoredTableBody as HTMLDivElement).scrollTop = 0;
      (restoredTableBody as HTMLDivElement).dispatchEvent(new Event('scroll'));
    }
  });
});

describe('LibraryView - Bulk Project Creation & Selected Row Highlight', () => {
  let container: HTMLDivElement;

  const songSingle: Song = {
    id: 'song-single',
    title: 'Sweet Georgia Brown',
    normalizedTitle: 'sweet georgia brown',
    composer: 'Ben Bernie, Maceo Pinkard',
    year: 1925,
    aliases: [],
    tags: ['swing', 'trad'],
    updatedAt: 1000,
  };

  const songMulti: Song = {
    id: 'song-multi',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    composer: 'Joseph Kosma',
    year: 1945,
    aliases: [],
    tags: ['swing'],
    updatedAt: 1000,
  };

  const chartSingle: Chart = {
    id: 'chart-single',
    songId: 'song-single',
    label: 'Lead Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartMultiA: Chart = {
    id: 'chart-multi-a',
    songId: 'song-multi',
    label: 'Edition A',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  const chartMultiB: Chart = {
    id: 'chart-multi-b',
    songId: 'song-multi',
    label: 'Edition B',
    pageCount: 2,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);

    isHydratedSignal.value = true;
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;

    songsSignal.value = [songSingle, songMulti];
    chartsSignal.value = [chartSingle, chartMultiA, chartMultiB];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('includes enabled "+ New Project…" option in both desktop and mobile Assign to Project selects when projects is empty and creates/assigns project', async () => {
    const putProjectSpy = vi.spyOn(dbModule, 'putProject').mockResolvedValue('new-proj-id');
    const bulkGetSpy = vi.spyOn(dbModule.db.charts, 'bulkGet').mockResolvedValue([chartSingle]);
    const bulkPutSpy = vi.spyOn(dbModule.db.charts, 'bulkPut').mockResolvedValue('chart-single');

    render(<LibraryView />, container);

    // Select the single chart
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Sweet Georgia Brown"]',
    ) as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    checkbox.click();
    await new Promise((r) => setTimeout(r, 20));

    const desktopSelect = container.querySelector(
      '[data-testid="bulk-assign-project-select"]',
    ) as HTMLSelectElement;
    const mobileSelect = container.querySelector(
      '[data-testid="bulk-mobile-assign-project-select"]',
    ) as HTMLSelectElement;

    expect(desktopSelect).not.toBeNull();
    expect(mobileSelect).not.toBeNull();

    const desktopNewOpt = Array.from(desktopSelect.options).find((o) => o.value === '__new__');
    const mobileNewOpt = Array.from(mobileSelect.options).find((o) => o.value === '__new__');
    expect(desktopNewOpt).toBeDefined();
    expect(desktopNewOpt?.disabled).toBe(false);
    expect(desktopNewOpt?.textContent).toBe('+ New Project…');
    expect(mobileNewOpt).toBeDefined();
    expect(mobileNewOpt?.disabled).toBe(false);
    expect(mobileNewOpt?.textContent).toBe('+ New Project…');

    // Trigger "+ New Project…" from desktop select
    desktopSelect.value = '__new__';
    desktopSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    const modal = container.querySelector('[data-testid="bulk-new-project-modal"]');
    expect(modal).not.toBeNull();

    const nameInput = container.querySelector(
      '[data-testid="bulk-new-project-input"]',
    ) as HTMLInputElement;
    nameInput.value = 'Quartet Standards';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    const createBtn = container.querySelector(
      '[data-testid="bulk-new-project-create-btn"]',
    ) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(false);
    createBtn.click();

    await vi.waitFor(() => {
      expect(putProjectSpy).toHaveBeenCalledTimes(1);
      expect(bulkGetSpy).toHaveBeenCalledWith(['chart-single']);
      expect(bulkPutSpy).toHaveBeenCalledTimes(1);
    });

    const createdProj = putProjectSpy.mock.calls[0][0];
    expect(createdProj.name).toBe('Quartet Standards');
    expect(bulkPutSpy.mock.calls[0][0][0].projectIds).toContain(createdProj.id);
  });

  it('resets bulk select DOM value synchronously after picking "+ New Project…" or "+ New Setlist…" and cancelling', async () => {
    render(<LibraryView />, container);

    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Sweet Georgia Brown"]',
    ) as HTMLInputElement;
    checkbox.click();
    await new Promise((r) => setTimeout(r, 20));

    const desktopProjectSelect = container.querySelector(
      '[data-testid="bulk-assign-project-select"]',
    ) as HTMLSelectElement;
    const mobileProjectSelect = container.querySelector(
      '[data-testid="bulk-mobile-assign-project-select"]',
    ) as HTMLSelectElement;

    // Trigger "+ New Project…" on desktop select
    desktopProjectSelect.value = '__new__';
    desktopProjectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(desktopProjectSelect.value).toBe('');
    await new Promise((r) => setTimeout(r, 20));

    // Cancel modal
    const modal = container.querySelector('[data-testid="bulk-new-project-modal"]');
    expect(modal).not.toBeNull();
    const cancelBtn = Array.from(modal?.querySelectorAll('button') ?? []).find(
      (b) => b.textContent === 'Cancel',
    ) as HTMLButtonElement;
    cancelBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(container.querySelector('[data-testid="bulk-new-project-modal"]')).toBeNull();
    expect(desktopProjectSelect.value).toBe('');

    // Trigger "+ New Project…" on mobile select
    mobileProjectSelect.value = '__new__';
    mobileProjectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(mobileProjectSelect.value).toBe('');
    await new Promise((r) => setTimeout(r, 20));

    const modal2 = container.querySelector('[data-testid="bulk-new-project-modal"]');
    expect(modal2).not.toBeNull();
    const cancelBtn2 = Array.from(modal2?.querySelectorAll('button') ?? []).find(
      (b) => b.textContent === 'Cancel',
    ) as HTMLButtonElement;
    cancelBtn2.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(mobileProjectSelect.value).toBe('');

    // Trigger "+ New Setlist…" on desktop & mobile setlist selects
    const setlistSelects = Array.from(
      container.querySelectorAll('select[aria-label="Add selected to Setlist"]'),
    ) as HTMLSelectElement[];
    expect(setlistSelects).toHaveLength(2);

    for (const sel of setlistSelects) {
      sel.value = '__new__';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      expect(sel.value).toBe('');
      await new Promise((r) => setTimeout(r, 20));

      const setlistModal = container.querySelector('[data-testid="bulk-new-setlist-modal"]');
      expect(setlistModal).not.toBeNull();
      const sCancel = Array.from(setlistModal?.querySelectorAll('button') ?? []).find(
        (b) => b.textContent === 'Cancel',
      ) as HTMLButtonElement;
      sCancel.click();
      await new Promise((r) => setTimeout(r, 20));
      expect(sel.value).toBe('');
    }
  });

  it('auto-focuses bulk-new-project-input, guards against double-submit, and runs project creation in an atomic transaction', async () => {
    let resolveTx!: () => void;
    const txSpy = vi.spyOn(dbModule.db, 'transaction').mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as () => Promise<unknown>;
      return new Promise<void>((resolve) => {
        resolveTx = () => {
          void cb().then(() => resolve());
        };
      }) as unknown as ReturnType<typeof dbModule.db.transaction>;
    });
    const putProjectSpy = vi.spyOn(dbModule, 'putProject').mockResolvedValue('proj-atomic');
    vi.spyOn(dbModule.db.charts, 'bulkGet').mockResolvedValue([chartSingle]);
    vi.spyOn(dbModule.db.charts, 'bulkPut').mockResolvedValue('chart-single');

    render(<LibraryView />, container);

    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Sweet Georgia Brown"]',
    ) as HTMLInputElement;
    checkbox.click();
    await new Promise((r) => setTimeout(r, 20));

    const desktopProjectSelect = container.querySelector(
      '[data-testid="bulk-assign-project-select"]',
    ) as HTMLSelectElement;
    desktopProjectSelect.value = '__new__';
    desktopProjectSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    const nameInput = container.querySelector(
      '[data-testid="bulk-new-project-input"]',
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(nameInput);

    nameInput.value = 'Atomic Band';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    const createBtn = container.querySelector(
      '[data-testid="bulk-new-project-create-btn"]',
    ) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(false);

    // Click twice rapidly
    createBtn.click();
    createBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(createBtn.disabled).toBe(true);
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(txSpy).toHaveBeenCalledWith(
      'rw',
      dbModule.db.projects,
      dbModule.db.charts,
      expect.any(Function),
    );

    resolveTx();
    await vi.waitFor(() => {
      expect(putProjectSpy).toHaveBeenCalledTimes(1);
      const toast = container.querySelector('[data-testid="library-toast"]');
      expect(toast?.textContent).toBe('Created "Atomic Band" and assigned 1 chart');
    });
  });

  it('applies rowSelected class to selected single rows, multi-edition parent rows, and expanded child rows', async () => {
    render(<LibraryView />, container);

    // 1. Single-chart row selection
    const singleRowCheckbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Sweet Georgia Brown"]',
    ) as HTMLInputElement;
    const singleRow = singleRowCheckbox.closest('[data-testid="song-row"]') as HTMLElement;
    expect(singleRow.className).not.toContain('rowSelected');

    singleRowCheckbox.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(singleRow.className).toContain('rowSelected');

    // 2. Multi-edition parent row selection
    const multiCheckbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select all editions of Autumn Leaves"]',
    ) as HTMLInputElement;
    const parentRow = multiCheckbox.closest('[data-testid="song-row"]') as HTMLElement;
    expect(parentRow.className).not.toContain('rowSelected');

    multiCheckbox.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(parentRow.className).toContain('rowSelected');

    // 3. Expand multi-edition row and check child rows also have rowSelected
    const expandBtn = parentRow.querySelector(
      '[data-testid="song-expand-btn"]',
    ) as HTMLButtonElement;
    expandBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const childRows = Array.from(
      container.querySelectorAll('[data-parent-song-id="song-multi"]'),
    ) as HTMLElement[];
    expect(childRows).toHaveLength(2);
    expect(childRows[0].className).toContain('rowSelected');
    expect(childRows[1].className).toContain('rowSelected');
  });

  it('clears bulk selection on Escape only when no overlay/modal is open', async () => {
    render(<LibraryView />, container);

    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Sweet Georgia Brown"]',
    ) as HTMLInputElement;
    checkbox.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(checkbox.checked).toBe(true);

    // Open bulk-new-project-modal -> first Escape closes modal while keeping selection
    const desktopSelect = container.querySelector(
      '[data-testid="bulk-assign-project-select"]',
    ) as HTMLSelectElement;
    desktopSelect.value = '__new__';
    desktopSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('[data-testid="bulk-new-project-modal"]')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('[data-testid="bulk-new-project-modal"]')).toBeNull();
    expect(checkbox.checked).toBe(true);

    // Second Escape (no active overlay) clears bulk selection
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(checkbox.checked).toBe(false);
  });
});

describe('LibraryView - Context-Aware Reader Queue', () => {
  let container: HTMLDivElement;

  const bookA: Book = {
    id: 'book-a',
    title: 'Real Book Vol. 1',
    igbBookCode: 'realbk1',
    projectIds: ['proj-1'],
    updatedAt: 1000,
  };

  const bookB: Book = {
    id: 'book-b',
    title: 'New Real Book Vol. 1',
    igbBookCode: 'nrealbk1',
    projectIds: [],
    updatedAt: 1000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    isHydratedSignal.value = true;
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();

    projectsSignal.value = [{ id: 'proj-1', name: 'Jazz Combo', color: '#3b82f6', updatedAt: 1 }];
    booksSignal.value = [bookA, bookB];
    pdfFilesSignal.value = [];
    songsSignal.value = [
      {
        id: 'song-alpha',
        title: 'Alpha Blues',
        normalizedTitle: 'alpha blues',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'song-beta',
        title: 'Blue Bossa',
        normalizedTitle: 'blue bossa',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'song-gamma',
        title: 'Caravan',
        normalizedTitle: 'caravan',
        aliases: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    chartsSignal.value = [
      {
        id: 'chart-alpha-1',
        songId: 'song-alpha',
        bookId: 'book-a',
        bookPage: 10,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['proj-1'],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-alpha-2',
        songId: 'song-alpha',
        bookId: 'book-b',
        bookPage: 12,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-beta',
        songId: 'song-beta',
        bookId: 'book-a',
        bookPage: 20,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['proj-1'],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-gamma',
        songId: 'song-gamma',
        bookId: 'book-b',
        bookPage: 30,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
    ];
    settingsSignal.value = {
      ...settingsSignal.value,
      preferredBookIds: ['book-a', 'book-b'],
      multiEditionClickAction: 'open-preferred',
    };
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    settingsSignal.value = {
      ...settingsSignal.value,
      preferredBookIds: [],
      multiEditionClickAction: 'expand',
    };
    vi.restoreAllMocks();
  });

  it('populates queueChartIds, queueLabel, and fromBook when opening from Book/Project/Search context', async () => {
    selectedBookId.value = 'book-a';
    render(<LibraryView />, container);
    await new Promise((r) => setTimeout(r, 20));

    const rows = Array.from(
      container.querySelectorAll('[data-testid="song-row"]'),
    ) as HTMLElement[];
    expect(rows).toHaveLength(2);

    // Click second row (Blue Bossa)
    rows[1].click();
    expect(activeView.value).toBe('reader');
    expect(readerState.value.chartId).toBe('chart-beta');
    expect(readerState.value.itemIndex).toBe(1);
    expect(readerState.value.queueChartIds).toEqual(['chart-alpha-1', 'chart-beta']);
    expect(readerState.value.fromBook).toBe(true);
    expect(readerState.value.queueLabel).toBe('Real Book Vol. 1');
  });

  it('contributes 1 preferred chart per collapsed multi-edition song and all editions when expanded', async () => {
    render(<LibraryView />, container);
    await new Promise((r) => setTimeout(r, 20));

    // Collapsed: Alpha Blues contributes only chart-alpha-1
    const betaRow = Array.from(container.querySelectorAll('[data-testid="song-row"]')).find((el) =>
      el.textContent?.includes('Blue Bossa'),
    ) as HTMLElement;
    expect(betaRow).toBeTruthy();
    betaRow.click();

    expect(readerState.value.queueChartIds).toEqual(['chart-alpha-1', 'chart-beta', 'chart-gamma']);
    expect(readerState.value.itemIndex).toBe(1);
    expect(readerState.value.queueLabel).toBe('Library');

    // Expand Alpha Blues -> both editions included in queue
    resetNavigationState();
    const alphaRow = container.querySelector(
      '[data-testid="song-row"][data-song-id="song-alpha"]',
    ) as HTMLElement;
    const expandBtn = alphaRow.querySelector(
      '[data-testid="song-expand-btn"]',
    ) as HTMLButtonElement;
    expandBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const subRows = Array.from(
      container.querySelectorAll('[data-parent-song-id="song-alpha"]'),
    ) as HTMLElement[];
    expect(subRows).toHaveLength(2);
    subRows[1].click();

    expect(readerState.value.queueChartIds).toEqual([
      'chart-alpha-1',
      'chart-alpha-2',
      'chart-beta',
      'chart-gamma',
    ]);
    expect(readerState.value.itemIndex).toBe(1);
    expect(readerState.value.chartId).toBe('chart-alpha-2');
  });
});
