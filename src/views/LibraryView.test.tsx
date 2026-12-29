import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book, Chart, PdfFile, Project, Song } from '../model/types';
import type { BundleInspection } from '../services/bundleService';
import * as importService from '../services/importService';
import * as integrityService from '../services/integrityService';
import * as metadataService from '../services/metadataService';
import type { ExperimentalRestoreStatus } from '../services/restore/resumableRestore';
import {
  activeView,
  booksSignal,
  chartsSignal,
  enqueueSharedImport,
  isHydratedSignal,
  pdfFilesSignal,
  pendingShareImportsSignal,
  projectsSignal,
  readerState,
  resetNavigationState,
  selectedBookId,
  selectedProjectId,
  selectedSetlistId,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { productionRestoreView } from '../state/productionRestore';
import * as dbModule from '../storage/db';
import * as libraryRepository from '../storage/libraryRepository';
import { LibraryView } from './LibraryView';

const restoreEngine = vi.hoisted(() => ({
  status: vi.fn(),
  inspect: vi.fn(),
  start: vi.fn(),
  peek: vi.fn(),
}));
vi.mock('../services/restore/resumableRestore', () => ({ productionBundleRestore: restoreEngine }));

function mockLibraryTransaction() {
  return vi
    .spyOn(libraryRepository, 'withLibrary')
    .mockImplementation((db, _mode, _names, callback) =>
      callback(dbModule.libraryBank(db, 'A'), { id: 'library', bank: 'A', revision: 0 }),
    );
}

describe('LibraryView - shared import lifecycle', () => {
  let container: HTMLDivElement;
  const firstSet = () => new File(['<plist><array/></plist>'], 'first.igbset');
  const csv = (name: string) => new File(['title,page\nTune,1'], name);
  const result: importService.ImportIgbsetResult = {
    setlist: { id: 'saved-first', name: 'Saved First', items: [], updatedAt: 1 },
    importedPdfs: 0,
    reusedPdfs: 0,
    createdCharts: 0,
    createdSongs: 0,
    unmatchedEntries: [],
  };

  function RoutedLibrary() {
    return activeView.value === 'library' ? <LibraryView /> : null;
  }

  function click(selector: string) {
    const target = container.querySelector<HTMLButtonElement>(selector);
    if (!target) throw new Error(`Missing button: ${selector}`);
    target.click();
  }

  async function expectReview(text: string) {
    await vi.waitFor(() => expect(container.querySelector('dialog')?.textContent).toContain(text));
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    resetNavigationState();
    pendingShareImportsSignal.value = [];
    isHydratedSignal.value = true;
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    pendingShareImportsSignal.value = [];
    resetNavigationState();
    vi.restoreAllMocks();
  });

  it('queues rapid file and link deliveries behind an active draft, write and receipt', async () => {
    const write = Promise.withResolvers<importService.ImportIgbsetResult>();
    const save = vi.spyOn(importService, 'importIgbsetWithPdfs').mockReturnValue(write.promise);
    render(<RoutedLibrary />, container);
    enqueueSharedImport({ files: [firstSet()] });
    await expectReview('first.igbset');
    const name = container.querySelector<HTMLInputElement>('#setlist-name-input');
    if (!name) throw new Error('Missing setlist name input');
    name.value = 'Edited Draft';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    enqueueSharedImport({ files: [csv('second.csv')], irealLink: 'irealb://mixed-share-link' });
    await expectReview('first.igbset');
    expect(container.querySelector<HTMLInputElement>('#setlist-name-input')?.value).toBe(
      'Edited Draft',
    );
    click('[data-testid="import-submit-btn"]');
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ setlistName: 'Edited Draft' }));
    enqueueSharedImport({ files: [csv('third.csv')] });
    expect(container.querySelector('dialog')?.textContent).toContain('first.igbset');
    write.resolve(result);
    await expectReview('Setlist Imported Successfully');
    enqueueSharedImport({ files: [], irealLink: 'irealb://receipt-share-link' });
    await expectReview('Setlist Imported Successfully');

    const open = [...container.querySelectorAll('dialog button')].find(
      (button) => button.textContent === 'Open Setlist',
    );
    if (!(open instanceof HTMLButtonElement)) throw new Error('Missing Open Setlist');
    open.click();
    expect(selectedSetlistId.value).toBe('saved-first');
    await vi.waitFor(() => expect(container.querySelector('dialog')).toBeNull());
    expect(pendingShareImportsSignal.value).toHaveLength(4);

    activeView.value = 'library';
    await expectReview('second.csv');
    click('dialog [aria-label="Close"]');
    await vi.waitFor(() =>
      expect(container.querySelector<HTMLInputElement>('#ireal-link-input')?.value).toBe(
        'irealb://mixed-share-link',
      ),
    );
    click('dialog [aria-label="Close"]');
    await expectReview('third.csv');
    click('dialog [aria-label="Close"]');
    await vi.waitFor(() =>
      expect(container.querySelector<HTMLInputElement>('#ireal-link-input')?.value).toBe(
        'irealb://receipt-share-link',
      ),
    );
    expect(pendingShareImportsSignal.value).toEqual([]);
  });

  it('keeps the next backup queued until a closed production restore receipt is reopened and dismissed', async () => {
    const backup = (name: string) => new File([Uint8Array.of(0x50, 0x4b, 3, 4)], name);
    const first = backup('first.gigbundle');
    const second = backup('second.gigbundle');
    const restore = Promise.withResolvers<ExperimentalRestoreStatus>();
    const inspection: BundleInspection = {
      bundleKind: 'full-backup',
      isLegacyInferred: false,
      bundleLabel: 'First Backup',
      scope: 'full',
      exportedAt: 0,
      includesPdfBlobs: true,
      counts: {
        projects: 0,
        books: 0,
        songs: 0,
        charts: 0,
        chordCharts: 0,
        setlists: 0,
        pdfFiles: 0,
        audioTracks: 0,
        annotations: 0,
      },
      embeddedBlobCount: 0,
      embeddedBlobBytes: 0,
      matchedLocalPdfCount: 0,
      missingLocalPdfFilenames: [],
    };
    restoreEngine.status.mockResolvedValue(null);
    restoreEngine.inspect.mockImplementation(async (file: File) => ({
      filename: file.name,
      inspection,
    }));
    restoreEngine.start.mockReturnValue(restore.promise);
    render(<RoutedLibrary />, container);
    enqueueSharedImport({ files: [first] });
    await expectReview(first.name);
    click('[data-testid="bundle-preview-confirm-btn"]');
    await vi.waitFor(() => expect(restoreEngine.start).toHaveBeenCalledOnce());
    enqueueSharedImport({ files: [second] });
    await act(() => click('dialog [aria-label="Close"]'));
    expect(container.querySelector('dialog')).toBeNull();
    expect(pendingShareImportsSignal.peek()).toEqual([{ files: [second] }]);

    await act(async () => {
      restore.resolve({ phase: 'published', verified: 1, total: 1, written: 1, reused: 0 });
    });
    expect(productionRestoreView.peek().entry).toBe('library-import');
    expect(container.querySelector('dialog')).toBeNull();
    expect(pendingShareImportsSignal.peek()).toEqual([{ files: [second] }]);
    expect(restoreEngine.inspect).toHaveBeenCalledTimes(1);

    click('[data-testid="import-open-btn"]');
    await vi.waitFor(() =>
      expect(
        container.querySelector('[data-testid="bundle-import-summary"]')?.textContent,
      ).toContain('First Backup'),
    );
    expect(pendingShareImportsSignal.peek()).toEqual([{ files: [second] }]);
    click('[data-testid="bundle-import-done-btn"]');
    await expectReview(second.name);
    expect(restoreEngine.inspect).toHaveBeenCalledTimes(2);
    expect(pendingShareImportsSignal.peek()).toEqual([]);
  });

  it('does not publish an old write into a remounted Library import', async () => {
    const write = Promise.withResolvers<importService.ImportIgbsetResult>();
    vi.spyOn(importService, 'importIgbsetWithPdfs').mockReturnValue(write.promise);
    render(<RoutedLibrary />, container);
    enqueueSharedImport({ files: [firstSet()] });
    await expectReview('first.igbset');
    click('[data-testid="import-submit-btn"]');
    enqueueSharedImport({ files: [csv('after-remount.csv')] });
    activeView.value = 'settings';
    await vi.waitFor(() => expect(container.querySelector('dialog')).toBeNull());
    activeView.value = 'library';
    await expectReview('after-remount.csv');
    await act(async () => {
      write.resolve(result);
    });
    expect(container.querySelector('dialog')?.textContent).toContain('after-remount.csv');
    expect(container.querySelector('dialog')?.textContent).not.toContain('Open Setlist');
    expect(selectedSetlistId.value).toBeNull();
  });
});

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

describe('LibraryView - Chord Books Sidebar, Header Actions & Mixed Song Results', () => {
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

  it('keeps PDF and chord songs together without a chart-type filter', () => {
    render(<LibraryView />, container);

    expect(container.querySelector('[data-testid="chart-type-filter"]')).toBeNull();
    expect(container.querySelector('[data-testid="chart-type-pdf"]')).toBeNull();
    expect(container.querySelector('[data-testid="chart-type-chords"]')).toBeNull();
    const rows = container.querySelectorAll(
      '[data-testid="library-table-body"] [data-testid="song-row"]',
    );
    expect(rows).toHaveLength(2);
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
    mockLibraryTransaction();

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
    mockLibraryTransaction();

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
    const txSpy = vi
      .spyOn(libraryRepository, 'withLibrary')
      .mockImplementation(async (db, _mode, _names, callback) => {
        await new Promise<void>((resolve) => {
          resolveTx = resolve;
        });
        return callback(dbModule.libraryBank(db, 'A'), { id: 'library', bank: 'A', revision: 0 });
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
    const nameInput = await vi.waitFor(() => {
      const input = container.querySelector<HTMLInputElement>(
        '[data-testid="bulk-new-project-input"]',
      );
      if (!input) throw new Error('Bulk project input has not mounted');
      expect(document.activeElement).toBe(input);
      return input;
    });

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
      dbModule.db,
      'rw',
      ['projects', 'charts'],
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
    await act(() => {
      render(<LibraryView />, container);
    });

    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Sweet Georgia Brown"]',
    ) as HTMLInputElement;
    await act(() => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);

    // Open bulk-new-project-modal -> first Escape closes modal while keeping selection
    const desktopSelect = container.querySelector(
      '[data-testid="bulk-assign-project-select"]',
    ) as HTMLSelectElement;
    await act(() => {
      desktopSelect.value = '__new__';
      desktopSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="bulk-new-project-modal"]')).not.toBeNull();

    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="bulk-new-project-modal"]')).toBeNull();
    expect(checkbox.checked).toBe(true);

    // Second Escape (no active overlay) clears bulk selection
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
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

// ---------------------------------------------------------------------------
// Spec 10 characterization coverage (test-only, appended before decomposition)
// ---------------------------------------------------------------------------

const uiTick = (ms = 10) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function resetPersistedLibraryUiState(): Promise<void> {
  const host = document.createElement('div');
  document.body.appendChild(host);

  const resetBook: Book = {
    id: 'reset-persisted-book',
    title: 'Reset Book',
    projectIds: [],
    updatedAt: 1,
  };
  const resetSongs: Song[] = [
    {
      id: 'reset-persisted-multi-song',
      title: 'Reset Multi',
      normalizedTitle: 'reset multi',
      aliases: [],
      tags: ['reset-tag'],
      updatedAt: 1,
    },
    {
      id: 'reset-persisted-single-song',
      title: 'Reset Single',
      normalizedTitle: 'reset single',
      aliases: [],
      tags: [],
      updatedAt: 1,
    },
  ];
  const resetCharts: Chart[] = [
    {
      id: 'reset-persisted-chart-a',
      songId: 'reset-persisted-multi-song',
      label: 'Reset A',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1,
    },
    {
      id: 'reset-persisted-chart-b',
      songId: 'reset-persisted-multi-song',
      label: 'Reset B',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1,
    },
    {
      id: 'reset-persisted-chart-c',
      songId: 'reset-persisted-single-song',
      label: 'Reset Chord',
      pageCount: 1,
      chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44C^7 |A-7 |D-7 |G7 Z' },
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1,
    },
  ];

  try {
    projectsSignal.value = [];
    booksSignal.value = [resetBook];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    songsSignal.value = resetSongs;
    chartsSignal.value = resetCharts;
    selectedProjectId.value = null;
    selectedBookId.value = null;

    render(<LibraryView />, host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="library-search-input"]')).not.toBeNull();
    });

    const searchInput = host.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    if (searchInput.value !== '') {
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    }

    const tagClear = host.querySelector(
      '[data-testid="tag-filter-clear-btn"]',
    ) as HTMLButtonElement | null;
    if (tagClear) tagClear.click();

    await vi.waitFor(
      () => {
        expect(host.querySelector('[data-testid="toggle-expand-all-btn"]')).not.toBeNull();
        expect(host.textContent).toContain('Reset Multi');
      },
      { timeout: 2000 },
    );

    const expandAllBtn = host.querySelector(
      '[data-testid="toggle-expand-all-btn"]',
    ) as HTMLButtonElement;
    if (expandAllBtn.textContent === 'Collapse All') {
      expandAllBtn.click();
      await uiTick();
    } else {
      expandAllBtn.click();
      await vi.waitFor(() => {
        const btn = host.querySelector('[data-testid="toggle-expand-all-btn"]');
        expect(btn?.textContent).toBe('Collapse All');
      });
      (host.querySelector('[data-testid="toggle-expand-all-btn"]') as HTMLButtonElement).click();
      await uiTick();
    }

    await uiTick();
    const tableBody = host.querySelector(
      '[data-testid="library-table-body"]',
    ) as HTMLDivElement | null;
    if (tableBody) {
      tableBody.scrollTop = 0;
      tableBody.dispatchEvent(new Event('scroll'));
    }

    selectedBookId.value = resetBook.id;
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="book-sort-page-btn"]')).not.toBeNull();
    });
    const pageSortBtn = host.querySelector(
      '[data-testid="book-sort-page-btn"]',
    ) as HTMLButtonElement;
    if (pageSortBtn.getAttribute('aria-pressed') !== 'true') {
      pageSortBtn.click();
      await uiTick();
    }
  } finally {
    render(null, host);
    host.remove();
    selectedBookId.value = null;
    selectedProjectId.value = null;
  }
}

describe('LibraryView - Spec 10 characterization: remount restore', () => {
  let container: HTMLDivElement;

  const songAutumn: Song = {
    id: 'remount-song-autumn',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: [],
    tags: ['swing'],
    updatedAt: 1000,
  };
  const songBlue: Song = {
    id: 'remount-song-blue',
    title: 'Blue Bossa',
    normalizedTitle: 'blue bossa',
    aliases: [],
    tags: ['bossa'],
    updatedAt: 1000,
  };
  const songChord: Song = {
    id: 'remount-song-chord',
    title: 'Chord Tune',
    normalizedTitle: 'chord tune',
    aliases: [],
    tags: ['swing'],
    updatedAt: 1000,
  };
  const remountCharts: Chart[] = [
    {
      id: 'remount-chart-a1',
      songId: 'remount-song-autumn',
      label: 'Edition A',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'remount-chart-a2',
      songId: 'remount-song-autumn',
      label: 'Edition B',
      pageCount: 2,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'remount-chart-b',
      songId: 'remount-song-blue',
      label: 'Lead Sheet',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'remount-chart-c',
      songId: 'remount-song-chord',
      label: 'iReal Chart',
      pageCount: 1,
      chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44C^7 |A-7 |D-7 |G7 Z' },
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
  ];

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    songsSignal.value = [songAutumn, songBlue, songChord];
    chartsSignal.value = remountCharts;
  });

  afterEach(() => {
    vi.useRealTimers();
    render(null, container);
    container.remove();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    vi.restoreAllMocks();
  });

  it('restores search query, tag filter, and expanded multi-edition group across remount', async () => {
    render(<LibraryView />, container);

    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    searchInput.value = 'autumn';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      const rows = container.querySelectorAll('[data-testid="song-row"]');
      expect(rows).toHaveLength(1);
      expect(container.textContent).toContain('Autumn Leaves');
    });

    (container.querySelector('[data-testid="tag-filter-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="tag-filter-popover"]')).not.toBeNull();
    });
    const swingOption = Array.from(
      container.querySelectorAll('[data-testid="tag-filter-popover"] button'),
    ).find((btn) => btn.textContent?.trim() === 'swing') as HTMLButtonElement;
    expect(swingOption).toBeTruthy();
    swingOption.click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="tag-filter-popover"]')).toBeNull();
      expect(container.querySelector('[data-testid="tag-filter-btn"]')?.textContent).toContain(
        '#swing',
      );
    });

    const parentRow = container.querySelector(
      '[data-testid="song-row"][data-song-id="remount-song-autumn"]',
    ) as HTMLElement;
    expect(parentRow).not.toBeNull();
    (parentRow.querySelector('[data-testid="song-expand-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('[data-parent-song-id="remount-song-autumn"]'),
      ).toHaveLength(2);
    });

    render(null, container);
    render(<LibraryView />, container);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="library-search-input"]')).not.toBeNull();
    });
    const restoredSearch = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    expect(restoredSearch.value).toBe('autumn');
    expect(container.querySelector('[data-testid="tag-filter-btn"]')?.textContent).toContain(
      '#swing',
    );
    expect(container.querySelectorAll('[data-parent-song-id="remount-song-autumn"]')).toHaveLength(
      2,
    );
  });

  it('restores Book A–Z sort mode across remount', async () => {
    const book: Book = {
      id: 'remount-book',
      title: 'Remount Book',
      projectIds: [],
      updatedAt: 1000,
    };
    const pdf: PdfFile = {
      id: 'remount-pdf',
      filename: 'remount.pdf',
      aliases: [],
      pageCount: 100,
      byteSize: 1024,
      bookId: 'remount-book',
      kind: 'fakebook',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1000,
    };
    const songZebra: Song = {
      id: 'remount-book-song-zebra',
      title: 'Zebra Book Tune',
      normalizedTitle: 'zebra book tune',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const songAlpha: Song = {
      id: 'remount-book-song-alpha',
      title: 'Alpha Book Tune',
      normalizedTitle: 'alpha book tune',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const bookCharts: Chart[] = [
      {
        id: 'remount-book-chart-z',
        songId: 'remount-book-song-zebra',
        bookId: 'remount-book',
        bookPage: 10,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
      {
        id: 'remount-book-chart-a',
        songId: 'remount-book-song-alpha',
        bookId: 'remount-book',
        bookPage: 50,
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1000,
      },
    ];
    booksSignal.value = [book];
    pdfFilesSignal.value = [pdf];
    songsSignal.value = [songZebra, songAlpha];
    chartsSignal.value = bookCharts;

    render(<LibraryView />, container);
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-testid="book-nav-item"]')).toHaveLength(1);
    });
    (container.querySelector('[data-testid="book-nav-item"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="book-sort-alpha-btn"]')).not.toBeNull();
    });

    (container.querySelector('[data-testid="book-sort-alpha-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(
        container
          .querySelector('[data-testid="book-sort-alpha-btn"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true');
      const rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('Alpha Book Tune');
      expect(rows[1].textContent).toContain('Zebra Book Tune');
    });

    render(null, container);
    render(<LibraryView />, container);

    await vi.waitFor(() => {
      expect(selectedBookId.value).toBe('remount-book');
      expect(
        container
          .querySelector('[data-testid="book-sort-alpha-btn"]')
          ?.getAttribute('aria-pressed'),
      ).toBe('true');
      const rows = Array.from(container.querySelectorAll('[data-testid="song-row"]'));
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('Alpha Book Tune');
      expect(rows[1].textContent).toContain('Zebra Book Tune');
    });
  });
});

describe('LibraryView - Spec 10 characterization: scroll reset on key change', () => {
  let container: HTMLDivElement;

  const scrollSongs: Song[] = [];
  const scrollCharts: Chart[] = [];
  for (let i = 1; i <= 60; i++) {
    const padded = String(i).padStart(3, '0');
    scrollSongs.push({
      id: `scroll-key-song-${padded}`,
      title: `Scroll Tune ${padded}`,
      normalizedTitle: `scroll tune ${padded}`,
      aliases: [],
      tags: [],
      updatedAt: 1000,
    });
    scrollCharts.push({
      id: `scroll-key-chart-${padded}`,
      songId: `scroll-key-song-${padded}`,
      label: 'Lead Sheet',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    });
  }
  scrollSongs.push({
    id: 'scroll-key-chord-song',
    title: 'Scroll Chord Tune',
    normalizedTitle: 'scroll chord tune',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  });
  scrollCharts.push({
    id: 'scroll-key-chord-chart',
    songId: 'scroll-key-chord-song',
    label: 'Chord Sheet',
    pageCount: 1,
    chordChart: { sourceFormat: 'ireal', rawProgression: '[*AT44C^7 |A-7 |D-7 |G7 Z' },
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  });

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    songsSignal.value = scrollSongs;
    chartsSignal.value = scrollCharts;
  });

  afterEach(() => {
    vi.useRealTimers();
    render(null, container);
    container.remove();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    vi.restoreAllMocks();
  });

  it('resets scrollTop on search and does not restore the old offset when clearing it', async () => {
    render(<LibraryView />, container);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="library-table-body"]')).not.toBeNull();
    });
    const body = container.querySelector('[data-testid="library-table-body"]') as HTMLDivElement;

    body.scrollTop = 420;
    body.dispatchEvent(new Event('scroll'));
    await uiTick();
    expect(body.scrollTop).toBe(420);

    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'scroll tune 01';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(body.scrollTop).toBe(0);
    });

    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Scroll Tune 001');
      expect(body.scrollTop).toBe(0);
    });
    await uiTick(120);
  });
});

describe('LibraryView - Spec 10 characterization: touch long press selection', () => {
  let container: HTMLDivElement;

  const longPressSong: Song = {
    id: 'longpress-song',
    title: 'Long Press Tune',
    normalizedTitle: 'long press tune',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };
  const longPressChart: Chart = {
    id: 'longpress-chart',
    songId: 'longpress-song',
    label: 'Long Press Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    songsSignal.value = [longPressSong];
    chartsSignal.value = [longPressChart];
  });

  afterEach(() => {
    vi.useRealTimers();
    render(null, container);
    container.remove();
    resetNavigationState();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();
  });

  it('enters mobile selection mode after 420 ms and suppresses exactly one following click', async () => {
    render(<LibraryView />, container);
    const row = container.querySelector('[data-testid="song-row"]') as HTMLElement;
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Long Press Tune"]',
    ) as HTMLInputElement;
    const mobileSelecting = () =>
      container.querySelector('[data-mobile-selecting]')?.getAttribute('data-mobile-selecting');
    expect(row).not.toBeNull();
    expect(checkbox).not.toBeNull();
    expect(mobileSelecting()).toBe('false');

    vi.useFakeTimers();
    row.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerType: 'touch',
        clientX: 100,
        clientY: 100,
        bubbles: true,
      }),
    );

    await vi.advanceTimersByTimeAsync(419);
    expect(checkbox.checked).toBe(false);
    expect(mobileSelecting()).toBe('false');

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(checkbox.checked).toBe(true);
    expect(mobileSelecting()).toBe('true');
    expect(readerState.value.chartId).toBeNull();
    expect(activeView.value).toBe('library');

    // Immediately following click is suppressed and does not toggle selection again.
    row.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(checkbox.checked).toBe(true);
    expect(readerState.value.chartId).toBeNull();
    expect(activeView.value).toBe('library');

    // Second click behaves normally (in mobile selection mode it toggles selection).
    row.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(checkbox.checked).toBe(false);
    expect(readerState.value.chartId).toBeNull();
    expect(activeView.value).toBe('library');
  });

  it('cancels the long press when pointermove exceeds 8px before 420 ms', async () => {
    render(<LibraryView />, container);
    const row = container.querySelector('[data-testid="song-row"]') as HTMLElement;
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Long Press Tune"]',
    ) as HTMLInputElement;
    const mobileSelecting = () =>
      container.querySelector('[data-mobile-selecting]')?.getAttribute('data-mobile-selecting');

    vi.useFakeTimers();
    row.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerType: 'touch',
        clientX: 100,
        clientY: 100,
        bubbles: true,
      }),
    );
    row.dispatchEvent(
      new PointerEvent('pointermove', {
        pointerType: 'touch',
        clientX: 100,
        clientY: 109,
        bubbles: true,
      }),
    );
    await vi.advanceTimersByTimeAsync(420);
    await vi.advanceTimersByTimeAsync(0);

    expect(checkbox.checked).toBe(false);
    expect(mobileSelecting()).toBe('false');

    // No click suppression was armed, so a regular click still opens the chart.
    row.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(activeView.value).toBe('reader');
    expect(readerState.value.chartId).toBe('longpress-chart');
  });

  it('cancels the long press on pointercancel', async () => {
    render(<LibraryView />, container);
    const row = container.querySelector('[data-testid="song-row"]') as HTMLElement;
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Long Press Tune"]',
    ) as HTMLInputElement;
    const mobileSelecting = () =>
      container.querySelector('[data-mobile-selecting]')?.getAttribute('data-mobile-selecting');

    vi.useFakeTimers();
    row.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerType: 'touch',
        clientX: 100,
        clientY: 100,
        bubbles: true,
      }),
    );
    row.dispatchEvent(
      new PointerEvent('pointercancel', {
        pointerType: 'touch',
        clientX: 100,
        clientY: 100,
        bubbles: true,
      }),
    );
    await vi.advanceTimersByTimeAsync(420);
    await vi.advanceTimersByTimeAsync(0);

    expect(checkbox.checked).toBe(false);
    expect(mobileSelecting()).toBe('false');

    row.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(activeView.value).toBe('reader');
    expect(readerState.value.chartId).toBe('longpress-chart');
  });
});

describe('LibraryView - Spec 10 characterization: row button propagation', () => {
  let container: HTMLDivElement;

  const singleSong: Song = {
    id: 'prop-single-song',
    title: 'Propagation Single',
    normalizedTitle: 'propagation single',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };
  const multiSong: Song = {
    id: 'prop-multi-song',
    title: 'Propagation Multi',
    normalizedTitle: 'propagation multi',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };
  const propCharts: Chart[] = [
    {
      id: 'prop-single-chart',
      songId: 'prop-single-song',
      label: 'Single Sheet',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'prop-multi-chart-a',
      songId: 'prop-multi-song',
      label: 'Multi A',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'prop-multi-chart-b',
      songId: 'prop-multi-song',
      label: 'Multi B',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    },
  ];

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    songsSignal.value = [singleSong, multiSong];
    chartsSignal.value = propCharts;
  });

  afterEach(() => {
    vi.useRealTimers();
    render(null, container);
    container.remove();
    resetNavigationState();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();
  });

  it('does not open the reader when clicking row edit, group expand, or row checkbox', async () => {
    render(<LibraryView />, container);
    await uiTick();
    const initialReaderState = { ...readerState.value };

    const groupRow = container.querySelector(
      '[data-testid="song-row"][data-song-id="prop-multi-song"]',
    ) as HTMLElement;
    expect(groupRow).not.toBeNull();
    (groupRow.querySelector('[data-testid="song-expand-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[data-parent-song-id="prop-multi-song"]')).toHaveLength(2);
    });
    expect(readerState.value).toEqual(initialReaderState);
    expect(activeView.value).toBe('library');

    const singleCheckbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Propagation Single"]',
    ) as HTMLInputElement;
    expect(singleCheckbox).not.toBeNull();
    singleCheckbox.click();
    await vi.waitFor(() => {
      expect(singleCheckbox.checked).toBe(true);
    });
    expect(readerState.value).toEqual(initialReaderState);
    expect(activeView.value).toBe('library');

    const singleRow = singleCheckbox.closest('[data-testid="song-row"]') as HTMLElement;
    const editBtn = singleRow.querySelector('[data-testid="song-edit-btn"]') as HTMLButtonElement;
    expect(editBtn).not.toBeNull();
    editBtn.click();
    await uiTick();
    expect(readerState.value).toEqual(initialReaderState);
    expect(activeView.value).toBe('library');
  });
});

describe('LibraryView - Spec 10 characterization: secondary other-projects rows', () => {
  let container: HTMLDivElement;

  const currentProject: Project = {
    id: 'other-proj-current',
    name: 'Current Project',
    color: '#38bdf8',
    updatedAt: 1000,
  };
  const otherProject: Project = {
    id: 'other-proj-other',
    name: 'Other Project',
    color: '#34d399',
    updatedAt: 1000,
  };
  const currentSong: Song = {
    id: 'other-song-current',
    title: 'Current Blues',
    normalizedTitle: 'current blues',
    aliases: [],
    tags: ['swing'],
    updatedAt: 1000,
  };
  const otherSong: Song = {
    id: 'other-song-other',
    title: 'Other Blues',
    normalizedTitle: 'other blues',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };
  const otherCharts: Chart[] = [
    {
      id: 'other-chart-current',
      songId: 'other-song-current',
      label: 'Current Chart',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: ['other-proj-current'],
      tags: [],
      updatedAt: 1000,
    },
    {
      id: 'other-chart-other',
      songId: 'other-song-other',
      label: 'Other Chart',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: ['other-proj-other'],
      tags: [],
      updatedAt: 1000,
    },
  ];

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [currentProject, otherProject];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = 'other-proj-current';
    selectedBookId.value = null;
    resetNavigationState();
    songsSignal.value = [currentSong, otherSong];
    chartsSignal.value = otherCharts;
  });

  afterEach(() => {
    vi.useRealTimers();
    render(null, container);
    container.remove();
    resetNavigationState();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();
  });

  it('shows local results before labelled other-project results and preserves the secondary queue', async () => {
    render(<LibraryView />, container);
    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'blues';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(
      () => {
        const otherSection = container.querySelector(
          '[data-testid="other-projects-section"]',
        ) as HTMLElement | null;
        expect(otherSection).not.toBeNull();
        expect(otherSection?.textContent).toContain('Other projects (1)');
        expect(otherSection?.className).not.toContain('otherProjectsSectionExpanded');
        const otherRows = otherSection?.querySelectorAll('[data-testid="song-row"]') ?? [];
        expect(otherRows).toHaveLength(1);
        expect(otherRows[0].textContent).toContain('Other Blues');
        expect(
          container.querySelector('[data-testid="library-table-body"]')?.textContent,
        ).toContain('Current Blues');
      },
      { timeout: 2000 },
    );

    const otherSection = container.querySelector(
      '[data-testid="other-projects-section"]',
    ) as HTMLElement;
    const otherRow = otherSection.querySelector('[data-testid="song-row"]') as HTMLElement;
    otherRow.click();

    expect(activeView.value).toBe('reader');
    expect(readerState.value.chartId).toBe('other-chart-other');
    expect(readerState.value.queueChartIds).toEqual(['other-chart-other']);
    expect(readerState.value.itemIndex).toBe(0);
    expect(readerState.value.queueLabel).toBe('Other Projects · "blues"');
    expect(readerState.value.fromBook).toBeUndefined();
  });

  it('shows only local results when no other project matches', async () => {
    render(<LibraryView />, container);
    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'current';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="library-table-body"]')?.textContent).toContain(
        'Current Blues',
      );
    });
    expect(container.querySelector('[data-testid="other-projects-section"]')).toBeNull();
    expect(container.querySelector('[data-testid="no-local-project-matches"]')).toBeNull();
  });

  it('uses the available list space for external-only results without a ghost main table', async () => {
    render(<LibraryView />, container);
    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'other';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(() => {
      const otherSection = container.querySelector(
        '[data-testid="other-projects-section"]',
      ) as HTMLElement | null;
      expect(otherSection?.textContent).toContain('Other Blues');
      expect(otherSection?.className).toContain('otherProjectsSectionExpanded');
    });
    expect(container.querySelector('[data-testid="library-table-body"]')).toBeNull();
    expect(container.querySelector('[data-testid="no-local-project-matches"]')?.textContent).toBe(
      'No matches in this project',
    );
    expect(container.textContent).not.toContain('No songs found');
  });

  it('clears only the query, keeps the tag filter, and restores input focus', async () => {
    render(<LibraryView />, container);
    (container.querySelector('[data-testid="tag-filter-btn"]') as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="tag-filter-popover"]')).not.toBeNull();
    });
    const swingOption = Array.from(
      container.querySelectorAll('[data-testid="tag-filter-popover"] button'),
    ).find((button) => button.textContent?.trim() === 'swing') as HTMLButtonElement;
    expect(swingOption).toBeTruthy();
    swingOption.click();

    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'blues';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="clear-search-btn"]')).not.toBeNull();
    });

    searchInput.focus();
    const clearButton = container.querySelector(
      '[data-testid="clear-search-btn"]',
    ) as HTMLButtonElement;
    expect(clearButton.getAttribute('aria-label')).toBe('Clear search');
    clearButton.click();

    await vi.waitFor(() => {
      expect(searchInput.value).toBe('');
      expect(container.querySelector('[data-testid="clear-search-btn"]')).toBeNull();
    });
    expect(document.activeElement).toBe(searchInput);
    expect(container.querySelector('[data-testid="tag-filter-btn"]')?.textContent).toContain(
      '#swing',
    );
    expect(container.querySelector('[data-testid="library-table-body"]')?.textContent).toContain(
      'Current Blues',
    );
  });

  it('retains the query across project switches and uses sidebar All Projects as the global view', async () => {
    render(<LibraryView />, container);
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'This Project',
      ),
    ).toBe(false);

    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'blues';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="other-projects-section"]')).not.toBeNull();
    });

    const otherProjectLabel = Array.from(container.querySelectorAll('span')).find(
      (span) => span.textContent === 'Other Project',
    );
    const otherProjectButton = otherProjectLabel?.closest('button');
    expect(otherProjectButton).not.toBeNull();
    (otherProjectButton as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(selectedProjectId.value).toBe('other-proj-other');
      expect(container.querySelector('[data-testid="library-table-body"]')?.textContent).toContain(
        'Other Blues',
      );
    });
    expect(searchInput.value).toBe('blues');
    expect(
      container.querySelector('[data-testid="other-projects-section"]')?.textContent,
    ).toContain('Current Blues');

    const allProjectsLabel = Array.from(container.querySelectorAll('span')).find(
      (span) => span.textContent === 'All Projects',
    );
    const allProjectsButton = allProjectsLabel?.closest('button');
    expect(allProjectsButton).not.toBeNull();
    (allProjectsButton as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(selectedProjectId.value).toBeNull();
      expect(
        container.querySelectorAll('[data-testid="library-table-body"] [data-testid="song-row"]'),
      ).toHaveLength(2);
    });
    expect(searchInput.value).toBe('blues');
    expect(container.querySelector('[data-testid="other-projects-section"]')).toBeNull();
    expect(container.querySelector('[data-testid="no-local-project-matches"]')).toBeNull();
  });

  it('caps secondary rows at 100 and shows the truncated notice when more match', async () => {
    const capSongs: Song[] = [currentSong];
    const capCharts: Chart[] = [
      {
        id: 'cap-current-chart',
        songId: 'other-song-current',
        label: 'Current Match',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['other-proj-current'],
        tags: [],
        updatedAt: 1000,
      },
    ];
    for (let i = 1; i <= 105; i++) {
      const padded = String(i).padStart(3, '0');
      capSongs.push({
        id: `cap-other-song-${padded}`,
        title: `Other Match ${padded}`,
        normalizedTitle: `other match ${padded}`,
        aliases: [],
        tags: [],
        updatedAt: 1000,
      });
      capCharts.push({
        id: `cap-other-chart-${padded}`,
        songId: `cap-other-song-${padded}`,
        label: 'Other Sheet',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: ['other-proj-other'],
        tags: [],
        updatedAt: 1000,
      });
    }
    songsSignal.value = capSongs;
    chartsSignal.value = capCharts;

    render(<LibraryView />, container);
    const searchInput = container.querySelector(
      '[data-testid="library-search-input"]',
    ) as HTMLInputElement;
    searchInput.value = 'match';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.waitFor(
      () => {
        const notice = container.querySelector('[data-testid="other-projects-truncated"]');
        expect(notice).not.toBeNull();
        expect(notice?.textContent).toContain('Showing first 100 matches from other projects');
      },
      { timeout: 2000 },
    );

    const otherSection = container.querySelector(
      '[data-testid="other-projects-section"]',
    ) as HTMLElement;
    expect(otherSection.textContent).toContain('Other projects (105)');
    const otherRows = otherSection.querySelectorAll('[data-testid="song-row"]');
    expect(otherRows).toHaveLength(100);
    expect(otherSection.textContent).toContain('Other Match 100');
    expect(otherSection.textContent).not.toContain('Other Match 101');
  });
});

describe('LibraryView - Spec 10 characterization: bulk actions', () => {
  let container: HTMLDivElement;

  const songAlpha: Song = {
    id: 'spec-bulk-song-alpha',
    title: 'Bulk Alpha',
    normalizedTitle: 'bulk alpha',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };
  const songBeta: Song = {
    id: 'spec-bulk-song-beta',
    title: 'Bulk Beta',
    normalizedTitle: 'bulk beta',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };
  const chartAlpha: Chart = {
    id: 'spec-bulk-chart-alpha',
    songId: 'spec-bulk-song-alpha',
    label: 'Alpha Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };
  const chartBeta: Chart = {
    id: 'spec-bulk-chart-beta',
    songId: 'spec-bulk-song-beta',
    label: 'Beta Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };
  const existingProject: Project = {
    id: 'spec-bulk-project-existing',
    name: 'Existing Project',
    color: '#38bdf8',
    updatedAt: 1000,
  };
  const existingSetlist = {
    id: 'spec-bulk-setlist-existing',
    name: 'Existing Setlist',
    items: [
      {
        id: 'spec-bulk-setlist-item-existing',
        kind: 'placeholder' as const,
        title: 'Existing Slot',
      },
    ],
    updatedAt: 1000,
  };

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [existingProject];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    songsSignal.value = [songAlpha, songBeta];
    chartsSignal.value = [chartAlpha, chartBeta];
    setlistsSignal.value = [existingSetlist];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();

    await dbModule.db.songs.bulkPut([songAlpha, songBeta]);
    await dbModule.db.charts.bulkPut([chartAlpha, chartBeta]);
    await dbModule.db.projects.put(existingProject);
    await dbModule.db.setlists.put(existingSetlist);
  });

  afterEach(async () => {
    vi.useRealTimers();
    render(null, container);
    container.remove();
    resetNavigationState();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();

    await dbModule.db.songs.bulkDelete([songAlpha.id, songBeta.id]);
    await dbModule.db.charts.bulkDelete([chartAlpha.id, chartBeta.id]);
    await dbModule.db.projects.delete(existingProject.id);
    const createdSetlists = await dbModule.db.setlists
      .filter((s) => s.name.startsWith('Bulk Char'))
      .toArray();
    await dbModule.db.setlists.bulkDelete([
      existingSetlist.id,
      ...createdSetlists.map((s) => s.id),
    ]);
  });

  it('appends selected charts to an existing setlist and clears selection', async () => {
    render(<LibraryView />, container);
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Bulk Alpha"]',
    ) as HTMLInputElement;
    checkbox.click();
    await uiTick();

    const setlistSelects = Array.from(
      container.querySelectorAll('select[aria-label="Add selected to Setlist"]'),
    ) as HTMLSelectElement[];
    expect(setlistSelects).toHaveLength(2);
    const desktopSelect = setlistSelects[0];
    desktopSelect.value = existingSetlist.id;
    desktopSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(async () => {
      const saved = await dbModule.db.setlists.get(existingSetlist.id);
      expect(saved?.items).toHaveLength(2);
    });
    const saved = await dbModule.db.setlists.get(existingSetlist.id);
    expect(saved?.items[0]).toEqual(existingSetlist.items[0]);
    expect(saved?.items[1]).toMatchObject({ kind: 'chart', chartId: chartAlpha.id });

    await vi.waitFor(() => {
      expect(checkbox.checked).toBe(false);
      expect(container.querySelector('[data-testid="bulk-more-btn"]')).toBeNull();
      expect(container.querySelector('[data-testid="library-toast"]')?.textContent).toBe(
        'Added 1 chart to Existing Setlist',
      );
    });
  });

  it('creates a new setlist from selected charts and clears selection', async () => {
    render(<LibraryView />, container);
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Bulk Alpha"]',
    ) as HTMLInputElement;
    checkbox.click();
    await uiTick();

    const setlistSelect = container.querySelectorAll(
      'select[aria-label="Add selected to Setlist"]',
    )[0] as HTMLSelectElement;
    setlistSelect.value = '__new__';
    setlistSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bulk-new-setlist-modal"]')).not.toBeNull();
    });
    const nameInput = container.querySelector(
      '[data-testid="bulk-new-setlist-input"]',
    ) as HTMLInputElement;
    nameInput.value = 'Bulk Char New Setlist';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => {
      expect(
        (
          container.querySelector(
            '[data-testid="bulk-new-setlist-create-btn"]',
          ) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    });
    (
      container.querySelector('[data-testid="bulk-new-setlist-create-btn"]') as HTMLButtonElement
    ).click();

    await vi.waitFor(async () => {
      const all = await dbModule.db.setlists.toArray();
      const created = all.find((s) => s.name === 'Bulk Char New Setlist');
      expect(created).toBeTruthy();
      expect(created?.items).toHaveLength(1);
      expect(created?.items[0]).toMatchObject({ kind: 'chart', chartId: chartAlpha.id });
      expect(created?.projectId).toBeUndefined();
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bulk-new-setlist-modal"]')).toBeNull();
      expect(checkbox.checked).toBe(false);
      expect(container.querySelector('[data-testid="bulk-more-btn"]')).toBeNull();
      expect(container.querySelector('[data-testid="library-toast"]')?.textContent).toBe(
        'Created "Bulk Char New Setlist" with 1 chart',
      );
    });
  });

  it('assigns selected charts to an existing project and clears selection', async () => {
    render(<LibraryView />, container);
    const alphaCheckbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Bulk Alpha"]',
    ) as HTMLInputElement;
    const betaCheckbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Bulk Beta"]',
    ) as HTMLInputElement;
    alphaCheckbox.click();
    betaCheckbox.click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bulk-assign-project-select"]')).not.toBeNull();
    });

    const projectSelect = container.querySelector(
      '[data-testid="bulk-assign-project-select"]',
    ) as HTMLSelectElement;
    const projectOption = Array.from(projectSelect.options).find(
      (option) => option.value === existingProject.id,
    );
    expect(projectOption?.textContent).toBe('Existing Project');
    projectSelect.value = existingProject.id;
    projectSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(async () => {
      const freshAlpha = await dbModule.db.charts.get(chartAlpha.id);
      const freshBeta = await dbModule.db.charts.get(chartBeta.id);
      expect(freshAlpha?.projectIds).toContain(existingProject.id);
      expect(freshBeta?.projectIds).toContain(existingProject.id);
    });

    await vi.waitFor(() => {
      expect(alphaCheckbox.checked).toBe(false);
      expect(betaCheckbox.checked).toBe(false);
      expect(container.querySelector('[data-testid="bulk-more-btn"]')).toBeNull();
    });
  });

  it('deletes selected charts only after confirmation and clears selection on accept', async () => {
    const confirmMock = vi.fn().mockReturnValue(false);
    const windowWithConfirm = window as unknown as {
      confirm?: (message?: string) => boolean;
    };
    const originalConfirm = windowWithConfirm.confirm;
    windowWithConfirm.confirm = confirmMock;
    try {
      render(<LibraryView />, container);
      const checkbox = container.querySelector(
        'input[type="checkbox"][aria-label="Select chart Bulk Alpha"]',
      ) as HTMLInputElement;
      checkbox.click();
      await uiTick();

      const deleteButton = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Delete',
      ) as HTMLButtonElement;
      expect(deleteButton).toBeTruthy();
      deleteButton.click();
      await uiTick();

      expect(confirmMock).toHaveBeenCalledWith('Are you sure you want to delete 1 selected chart?');
      expect(await dbModule.db.charts.get(chartAlpha.id)).toBeDefined();
      expect(checkbox.checked).toBe(true);
      expect(container.querySelector('[data-testid="bulk-more-btn"]')).not.toBeNull();

      confirmMock.mockReturnValue(true);
      deleteButton.click();
      await vi.waitFor(async () => {
        expect(await dbModule.db.charts.get(chartAlpha.id)).toBeUndefined();
      });
      expect(await dbModule.db.charts.get(chartBeta.id)).toBeDefined();
      expect(await dbModule.db.songs.get(songAlpha.id)).toBeUndefined();
      expect(await dbModule.db.songs.get(songBeta.id)).toBeDefined();
      await vi.waitFor(() => {
        expect(checkbox.checked).toBe(false);
        expect(container.querySelector('[data-testid="bulk-more-btn"]')).toBeNull();
      });
    } finally {
      if (originalConfirm === undefined) {
        delete windowWithConfirm.confirm;
      } else {
        windowWithConfirm.confirm = originalConfirm;
      }
    }
  });
});

describe('LibraryView - Spec 10 dialog async lifecycle regressions', () => {
  let container: HTMLDivElement;

  const song: Song = {
    id: 'dialog-lifecycle-song',
    title: 'Dialog Tune',
    normalizedTitle: 'dialog tune',
    aliases: [],
    tags: [],
    updatedAt: 1000,
  };
  const chart: Chart = {
    id: 'dialog-lifecycle-chart',
    songId: song.id,
    pdfId: 'dialog-lifecycle-packet',
    label: 'Dialog Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };
  const packetPdf: PdfFile = {
    id: 'dialog-lifecycle-packet',
    filename: 'dialog-packet.pdf',
    aliases: [],
    pageCount: 1,
    byteSize: 100,
    kind: 'flattened-setlist',
    writtenFor: 'C',
    projectIds: [],
    pageAnchors: [],
    createdAt: 1000,
  };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function byTestId<T extends HTMLElement = HTMLElement>(testId: string): T {
    const element = container.querySelector<T>(`[data-testid="${testId}"]`);
    if (!element) throw new Error(`Missing data-testid: ${testId}`);
    return element;
  }

  async function clickElement(element: HTMLElement) {
    await act(() => {
      element.click();
    });
  }

  async function setInputValue(input: HTMLInputElement, value: string) {
    await act(() => {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function renderLibrary() {
    await act(() => {
      render(<LibraryView />, container);
    });
  }

  async function selectOnlyChart() {
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Dialog Tune"]',
    ) as HTMLInputElement;
    await clickElement(checkbox);
    expect(checkbox.checked).toBe(true);
    return checkbox;
  }

  async function openProjectDialog() {
    const select = byTestId<HTMLSelectElement>('bulk-assign-project-select');
    await act(() => {
      select.value = '__new__';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="bulk-new-project-modal"]')).not.toBeNull();
  }

  async function openMetadataDialog() {
    await clickElement(byTestId('bulk-edit-metadata-btn'));
    expect(container.querySelector('[data-testid="bulk-metadata-modal"]')).not.toBeNull();
  }

  async function openPacketDialog() {
    await clickElement(byTestId('delete-packet-btn'));
    expect(container.querySelector('[data-testid="delete-packet-modal"]')).not.toBeNull();
  }

  async function dismissDialog(testId: string) {
    const dialog = byTestId(testId);
    const closeButton = dialog.querySelector(
      'button[aria-label="Close modal"]',
    ) as HTMLButtonElement;
    await clickElement(closeButton);
    expect(container.querySelector(`[data-testid="${testId}"]`)).toBeNull();
  }

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    isHydratedSignal.value = true;
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [packetPdf];
    setlistsSignal.value = [];
    songsSignal.value = [song];
    chartsSignal.value = [chart];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    resetNavigationState();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();
  });

  it('keeps the bulk project pending guard across dismiss/reopen and resets the draft on open', async () => {
    const projectWrite = deferred<string>();
    const putProjectSpy = vi.spyOn(dbModule, 'putProject').mockReturnValue(projectWrite.promise);
    const bulkGetSpy = vi.spyOn(dbModule.db.charts, 'bulkGet').mockResolvedValue([chart]);
    const bulkPutSpy = vi.spyOn(dbModule.db.charts, 'bulkPut').mockResolvedValue(chart.id);
    mockLibraryTransaction();

    await renderLibrary();
    const checkbox = await selectOnlyChart();
    await openProjectDialog();
    await setInputValue(byTestId<HTMLInputElement>('bulk-new-project-input'), 'Original Band');
    await clickElement(byTestId('bulk-new-project-create-btn'));
    await vi.waitFor(() => {
      expect(putProjectSpy).toHaveBeenCalledTimes(1);
    });

    await dismissDialog('bulk-new-project-modal');
    expect(putProjectSpy).toHaveBeenCalledTimes(1);
    expect(bulkGetSpy).not.toHaveBeenCalled();
    expect(checkbox.checked).toBe(true);

    await openProjectDialog();
    const reopenedInput = byTestId<HTMLInputElement>('bulk-new-project-input');
    expect(reopenedInput.value).toBe('');
    expect(document.activeElement).toBe(reopenedInput);
    await setInputValue(reopenedInput, 'Second Band');
    const createButton = byTestId<HTMLButtonElement>('bulk-new-project-create-btn');
    expect(createButton.disabled).toBe(true);
    expect(createButton.textContent).toBe('Creating…');
    await clickElement(createButton);
    expect(putProjectSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      projectWrite.resolve('project-write-id');
      await projectWrite.promise;
      await uiTick();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bulk-new-project-modal"]')).toBeNull();
      expect(container.querySelector('[data-testid="library-toast"]')?.textContent).toBe(
        'Created "Original Band" and assigned 1 chart',
      );
    });
    expect(putProjectSpy).toHaveBeenCalledTimes(1);
    expect(putProjectSpy.mock.calls[0][0].name).toBe('Original Band');
    expect(bulkGetSpy).toHaveBeenCalledTimes(1);
    expect(bulkPutSpy).toHaveBeenCalledTimes(1);
    expect(checkbox.checked).toBe(false);
  });

  it('keeps the bulk metadata pending guard across dismiss/reopen and resets drafts on open', async () => {
    const songsRead = deferred<(Song | undefined)[]>();
    const bulkGetSpy = vi
      .spyOn(dbModule.db.songs, 'bulkGet')
      .mockReturnValue(
        songsRead.promise as unknown as ReturnType<typeof dbModule.db.songs.bulkGet>,
      );
    const bulkPutSpy = vi.spyOn(dbModule.db.songs, 'bulkPut').mockResolvedValue(song.id);
    mockLibraryTransaction();

    await renderLibrary();
    const checkbox = await selectOnlyChart();
    await openMetadataDialog();
    await setInputValue(byTestId<HTMLInputElement>('bulk-composer-input'), 'Original Composer');
    await clickElement(byTestId('bulk-metadata-save-btn'));
    await vi.waitFor(() => {
      expect(bulkGetSpy).toHaveBeenCalledTimes(1);
    });

    await dismissDialog('bulk-metadata-modal');
    expect(bulkGetSpy).toHaveBeenCalledTimes(1);
    expect(bulkPutSpy).not.toHaveBeenCalled();
    expect(checkbox.checked).toBe(true);

    await openMetadataDialog();
    const reopenedInput = byTestId<HTMLInputElement>('bulk-composer-input');
    expect(reopenedInput.value).toBe('');
    await setInputValue(reopenedInput, 'Second Composer');
    const saveButton = byTestId<HTMLButtonElement>('bulk-metadata-save-btn');
    expect(saveButton.disabled).toBe(true);
    expect(saveButton.textContent).toBe('Saving…');
    await clickElement(saveButton);
    expect(bulkGetSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      songsRead.resolve([song]);
      await songsRead.promise;
      await uiTick();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bulk-metadata-modal"]')).toBeNull();
      expect(container.querySelector('[data-testid="library-toast"]')?.textContent).toBe(
        'Updated metadata for 1 song',
      );
    });
    expect(bulkGetSpy).toHaveBeenCalledTimes(1);
    expect(bulkPutSpy).toHaveBeenCalledTimes(1);
    expect(bulkPutSpy.mock.calls[0][0][0].composer).toBe('Original Composer');
    expect(checkbox.checked).toBe(false);
  });

  it('guards packet reopen and leaves a different dialog open when deletion completes', async () => {
    const deletion = deferred<{
      deletedCharts: number;
      deletedSongs: number;
      deletedPdf: boolean;
    }>();
    const deleteSpy = vi
      .spyOn(integrityService, 'deleteFlattenedPacketAtomically')
      .mockReturnValue(deletion.promise);

    await renderLibrary();
    const checkbox = await selectOnlyChart();
    await openPacketDialog();
    await clickElement(byTestId('confirm-delete-packet-btn'));
    await vi.waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    });

    await dismissDialog('delete-packet-modal');
    await openPacketDialog();
    const confirmButton = byTestId<HTMLButtonElement>('confirm-delete-packet-btn');
    expect(confirmButton.disabled).toBe(true);
    expect(confirmButton.textContent).toBe('Deleting…');
    await clickElement(confirmButton);
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    await dismissDialog('delete-packet-modal');
    await openMetadataDialog();
    const composerInput = byTestId<HTMLInputElement>('bulk-composer-input');
    await setInputValue(composerInput, 'Keep this draft');
    composerInput.focus();

    await act(async () => {
      deletion.resolve({ deletedCharts: 1, deletedSongs: 1, deletedPdf: true });
      await deletion.promise;
      await uiTick();
    });

    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="delete-packet-modal"]')).toBeNull();
    expect(container.querySelector('[data-testid="bulk-metadata-modal"]')).not.toBeNull();
    expect(composerInput.value).toBe('Keep this draft');
    expect(document.activeElement).toBe(composerInput);
    expect(checkbox.checked).toBe(true);
  });
});

describe('LibraryView - Spec 10 characterization: Escape gating', () => {
  let container: HTMLDivElement;

  const escapeSong: Song = {
    id: 'escape-song',
    title: 'Escape Tune',
    normalizedTitle: 'escape tune',
    aliases: [],
    tags: ['swing'],
    updatedAt: 1000,
  };
  const escapeChart: Chart = {
    id: 'escape-chart',
    songId: 'escape-song',
    label: 'Escape Sheet',
    pageCount: 1,
    supersededPdfHashes: [],
    projectIds: [],
    tags: [],
    updatedAt: 1000,
  };

  beforeEach(async () => {
    await resetPersistedLibraryUiState();
    container = document.createElement('div');
    document.body.appendChild(container);
    projectsSignal.value = [];
    booksSignal.value = [];
    pdfFilesSignal.value = [];
    setlistsSignal.value = [];
    selectedProjectId.value = null;
    selectedBookId.value = null;
    resetNavigationState();
    songsSignal.value = [escapeSong];
    chartsSignal.value = [escapeChart];
  });

  afterEach(() => {
    vi.useRealTimers();
    render(null, container);
    container.remove();
    resetNavigationState();
    selectedProjectId.value = null;
    selectedBookId.value = null;
    vi.restoreAllMocks();
  });

  async function renderLibrary() {
    await act(() => {
      render(<LibraryView />, container);
    });
  }

  async function clickElement(element: HTMLElement) {
    await act(() => {
      element.click();
    });
  }

  // Flush the opening interaction before Escape so useEscapeKey has installed its
  // listener; flush Escape separately so the resulting render is observable.
  const pressEscape = () =>
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

  it('closes the tag popover while keeping the active selection', async () => {
    await renderLibrary();
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Escape Tune"]',
    ) as HTMLInputElement;
    await clickElement(checkbox);
    expect(checkbox.checked).toBe(true);

    await clickElement(
      container.querySelector('[data-testid="tag-filter-btn"]') as HTMLButtonElement,
    );
    expect(container.querySelector('[data-testid="tag-filter-popover"]')).not.toBeNull();

    await pressEscape();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="tag-filter-popover"]')).toBeNull();
    });
    expect(checkbox.checked).toBe(true);
    expect(container.querySelector('[data-testid="bulk-more-btn"]')).not.toBeNull();
  });

  it('closes the bulk More menu while keeping the active selection', async () => {
    await renderLibrary();
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Escape Tune"]',
    ) as HTMLInputElement;
    await clickElement(checkbox);
    expect(checkbox.checked).toBe(true);

    await clickElement(
      container.querySelector('[data-testid="bulk-more-btn"]') as HTMLButtonElement,
    );
    expect(container.querySelector('[data-testid="bulk-more-menu"]')).not.toBeNull();

    await pressEscape();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="bulk-more-menu"]')).toBeNull();
    });
    expect(checkbox.checked).toBe(true);
    expect(container.querySelector('[data-testid="bulk-more-btn"]')).not.toBeNull();
  });

  it('closes the packet delete confirmation while keeping the active selection', async () => {
    const packetPdf: PdfFile = {
      id: 'escape-packet-pdf',
      filename: 'escape-packet.pdf',
      aliases: [],
      pageCount: 1,
      byteSize: 100,
      kind: 'flattened-setlist',
      writtenFor: 'C',
      projectIds: [],
      pageAnchors: [],
      createdAt: 1000,
    };
    const packetSong: Song = {
      id: 'escape-packet-song',
      title: 'Packet Tune',
      normalizedTitle: 'packet tune',
      aliases: [],
      tags: [],
      updatedAt: 1000,
    };
    const packetChart: Chart = {
      id: 'escape-packet-chart',
      songId: 'escape-packet-song',
      pdfId: 'escape-packet-pdf',
      label: 'Packet Sheet',
      pageCount: 1,
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    };
    pdfFilesSignal.value = [packetPdf];
    songsSignal.value = [packetSong];
    chartsSignal.value = [packetChart];

    await renderLibrary();
    expect(container.querySelector('[data-testid="delete-packet-btn"]')).not.toBeNull();
    const checkbox = container.querySelector(
      'input[type="checkbox"][aria-label="Select chart Packet Tune"]',
    ) as HTMLInputElement;
    await clickElement(checkbox);
    expect(checkbox.checked).toBe(true);

    await clickElement(
      container.querySelector('[data-testid="delete-packet-btn"]') as HTMLButtonElement,
    );
    expect(container.querySelector('[data-testid="delete-packet-modal"]')).not.toBeNull();

    await pressEscape();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="delete-packet-modal"]')).toBeNull();
    });
    expect(checkbox.checked).toBe(true);
    expect(container.querySelector('[data-testid="bulk-more-btn"]')).not.toBeNull();
  });
});
