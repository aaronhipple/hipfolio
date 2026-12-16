import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import {
  booksSignal,
  chartsSignal,
  pdfFilesSignal,
  projectsSignal,
  selectedSetlistId,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { renumberDefaultSections, SetlistView } from './SetlistView';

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

  afterEach(() => {
    render(null, container);
    container.remove();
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

  afterEach(() => {
    render(null, container);
    container.remove();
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

  afterEach(() => {
    settingsSignal.value = prevSettings;
    render(null, container);
    container.remove();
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
    const irealAddBtn = editionRows[2].querySelector('button') as HTMLButtonElement;
    irealAddBtn.click();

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
