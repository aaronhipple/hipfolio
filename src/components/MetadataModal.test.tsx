import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chart, Song } from '../model/types';
import * as metadataService from '../services/metadataService';
import { chartsSignal, songsSignal } from '../state/appState';
import { MetadataModal } from './MetadataModal';

describe('MetadataModal', () => {
  let container: HTMLDivElement;

  const mockSong: Song = {
    id: 'song-1',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    composer: 'Joseph Kosma',
    lyricist: 'Johnny Mercer',
    year: 1945,
    copyrightStatus: 'public-domain',
    aliases: ['Les Feuilles Mortes'],
    tags: ['jazz', 'standard'],
    updatedAt: 1000,
  };

  const mockChart1: Chart = {
    id: 'chart-1',
    songId: 'song-1',
    label: 'Real Book 1 (C)',
    key: { pitchClass: 7, display: 'G', quality: 'min' },
    pageCount: 2,
    supersededPdfHashes: [],
    projectIds: [],
    tags: ['lead-sheet'],
    updatedAt: 1000,
  };

  const mockChart2: Chart = {
    id: 'chart-2',
    songId: 'song-1',
    label: 'Real Book 1 (Bb)',
    key: { pitchClass: 9, display: 'A', quality: 'min' },
    pageCount: 2,
    supersededPdfHashes: [],
    projectIds: [],
    tags: ['bb'],
    updatedAt: 1000,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    songsSignal.value = [mockSong];
    chartsSignal.value = [mockChart1, mockChart2];
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
  });

  it('does not render when open is false', () => {
    render(
      <MetadataModal open={false} songId="song-1" chartId="chart-1" onClose={() => {}} />,
      container,
    );
    expect(container.querySelector('[data-testid="metadata-modal"]')).toBeNull();
  });

  it('renders populated form fields when opened with song and chart', () => {
    render(
      <MetadataModal open={true} songId="song-1" chartId="chart-1" onClose={() => {}} />,
      container,
    );

    const titleInput = container.querySelector(
      '[data-testid="metadata-title-input"]',
    ) as HTMLInputElement;
    expect(titleInput.value).toBe('Autumn Leaves');

    const composerInput = container.querySelector(
      '[data-testid="metadata-composer-input"]',
    ) as HTMLInputElement;
    expect(composerInput.value).toBe('Joseph Kosma');

    const lyricistInput = container.querySelector(
      '[data-testid="metadata-lyricist-input"]',
    ) as HTMLInputElement;
    expect(lyricistInput.value).toBe('Johnny Mercer');

    const yearInput = container.querySelector(
      '[data-testid="metadata-year-input"]',
    ) as HTMLInputElement;
    expect(yearInput.value).toBe('1945');

    const copyrightSelect = container.querySelector(
      '[data-testid="metadata-copyright-select"]',
    ) as HTMLSelectElement;
    expect(copyrightSelect.value).toBe('public-domain');

    const tagsInput = container.querySelector(
      '[data-testid="metadata-tags-input"]',
    ) as HTMLInputElement;
    expect(tagsInput.value).toBe('jazz, standard');

    const chartLabelInput = container.querySelector(
      '[data-testid="metadata-chart-label-input"]',
    ) as HTMLInputElement;
    expect(chartLabelInput.value).toBe('Real Book 1 (C)');

    const chartKeyInput = container.querySelector(
      '[data-testid="metadata-chart-key-input"]',
    ) as HTMLInputElement;
    expect(chartKeyInput.value).toBe('G');

    const chartPagesInput = container.querySelector(
      '[data-testid="metadata-chart-pages-input"]',
    ) as HTMLInputElement;
    expect(chartPagesInput.value).toBe('2');

    // Split chart button should be visible because song has 2 charts
    expect(container.querySelector('[data-testid="split-chart-btn"]')).not.toBeNull();
  });

  it('saves updated song and chart metadata on submit', async () => {
    const updateSongSpy = vi
      .spyOn(metadataService, 'updateSongMetadata')
      .mockResolvedValue({} as Song);
    const updateChartSpy = vi
      .spyOn(metadataService, 'updateChartMetadata')
      .mockResolvedValue({} as Chart);
    const onClose = vi.fn();

    render(
      <MetadataModal open={true} songId="song-1" chartId="chart-1" onClose={onClose} />,
      container,
    );

    const titleInput = container.querySelector(
      '[data-testid="metadata-title-input"]',
    ) as HTMLInputElement;
    titleInput.value = 'Autumn Leaves (Revised)';
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));

    const keyInput = container.querySelector(
      '[data-testid="metadata-chart-key-input"]',
    ) as HTMLInputElement;
    keyInput.value = 'Eb';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));

    await new Promise((r) => setTimeout(r, 20));

    const form = container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(updateSongSpy).toHaveBeenCalledWith(
        'song-1',
        expect.objectContaining({
          title: 'Autumn Leaves (Revised)',
          composer: 'Joseph Kosma',
          lyricist: 'Johnny Mercer',
          year: 1945,
          copyrightStatus: 'public-domain',
          tags: ['jazz', 'standard'],
        }),
      );
      expect(updateChartSpy).toHaveBeenCalledWith(
        'chart-1',
        expect.objectContaining({
          label: 'Real Book 1 (C)',
          key: expect.objectContaining({ pitchClass: 3, display: 'Eb', quality: 'maj' }),
          pageCount: 2,
        }),
      );
      expect(onClose).toHaveBeenCalled();
    });
  });

  it('calls splitChartToNewSong when Split Chart is clicked and confirmed', async () => {
    const splitSpy = vi
      .spyOn(metadataService, 'splitChartToNewSong')
      .mockResolvedValue({ newSong: mockSong, updatedChart: mockChart1 });
    const onClose = vi.fn();

    render(
      <MetadataModal open={true} songId="song-1" chartId="chart-1" onClose={onClose} />,
      container,
    );

    const splitBtn = container.querySelector(
      '[data-testid="split-chart-btn"]',
    ) as HTMLButtonElement;
    splitBtn.click();

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="split-chart-title-input"]')).not.toBeNull();
    });

    const splitInput = container.querySelector(
      '[data-testid="split-chart-title-input"]',
    ) as HTMLInputElement;
    expect(splitInput.value).toBe('Real Book 1 (C)');

    splitInput.value = 'Autumn Leaves - Bb Edition';
    splitInput.dispatchEvent(new Event('input', { bubbles: true }));

    await new Promise((r) => setTimeout(r, 20));

    const confirmBtn = container.querySelector(
      '[data-testid="split-chart-confirm-btn"]',
    ) as HTMLButtonElement;
    confirmBtn.click();

    await vi.waitFor(() => {
      expect(splitSpy).toHaveBeenCalledWith('chart-1', 'Autumn Leaves - Bb Edition');
      expect(onClose).toHaveBeenCalled();
    });
  });

  it('does not show split button if song only has 1 chart', () => {
    chartsSignal.value = [mockChart1];

    render(
      <MetadataModal open={true} songId="song-1" chartId="chart-1" onClose={() => {}} />,
      container,
    );

    expect(container.querySelector('[data-testid="split-chart-btn"]')).toBeNull();
  });

  it('binds Default Key (Concert) to chordChart.preferredKey and preserves chart.key on save/clear', async () => {
    const chordChart: Chart = {
      id: 'chart-chord',
      songId: 'song-1',
      label: 'iReal',
      key: { pitchClass: 0, display: 'C', quality: 'maj' },
      pageCount: 1,
      chordChart: {
        sourceFormat: 'ireal',
        rawProgression: '{*AT44C^7 |D-7 G7 Z',
        preferredKey: { pitchClass: 5, display: 'F', quality: 'maj' },
      },
      supersededPdfHashes: [],
      projectIds: [],
      tags: [],
      updatedAt: 1000,
    };
    chartsSignal.value = [chordChart];

    const updateSongSpy = vi
      .spyOn(metadataService, 'updateSongMetadata')
      .mockResolvedValue({} as Song);
    const updateChartSpy = vi
      .spyOn(metadataService, 'updateChartMetadata')
      .mockResolvedValue({} as Chart);
    const onClose = vi.fn();

    render(
      <MetadataModal open={true} songId="song-1" chartId="chart-chord" onClose={onClose} />,
      container,
    );

    const keyLabel = container.querySelector('label[for="meta-chart-key"]');
    expect(keyLabel?.textContent).toBe('Default Key (Concert)');

    const keyInput = container.querySelector(
      '[data-testid="metadata-chart-key-input"]',
    ) as HTMLInputElement;
    expect(keyInput.value).toBe('F');
    expect(keyInput.placeholder).toBe('C');

    const originalHint = container.querySelector(
      '[data-testid="metadata-chord-original-key-hint"]',
    );
    expect(originalHint?.textContent).toContain('Original imported key: C');

    // Update to Eb
    keyInput.value = 'Eb';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));

    const form = container.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(updateSongSpy).toHaveBeenCalled();
      expect(updateChartSpy).toHaveBeenCalledWith(
        'chart-chord',
        expect.objectContaining({
          chordPreferredKey: expect.objectContaining({
            pitchClass: 3,
            display: 'Eb',
            quality: 'maj',
          }),
        }),
      );
      const patchArg = updateChartSpy.mock.calls[0][1];
      expect(patchArg).not.toHaveProperty('key');
      expect(onClose).toHaveBeenCalled();
    });

    // Clearing the field sends chordPreferredKey: null
    updateChartSpy.mockClear();
    keyInput.value = '';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(updateChartSpy).toHaveBeenCalledWith(
        'chart-chord',
        expect.objectContaining({
          chordPreferredKey: null,
        }),
      );
    });
  });
});
