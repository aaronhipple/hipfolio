import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chart, Project, Setlist, Song } from '../model/types';
import {
  booksSignal,
  chartsSignal,
  pdfFilesSignal,
  projectsSignal,
  selectedSetlistId,
  setlistsSignal,
  songsSignal,
} from '../state/appState';
import { SetlistView } from './SetlistView';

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
});
