import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeView,
  availableTranspositionsSignal,
  chartsSignal,
  closeReader,
  closeSetlist,
  currentNavigationSnapshot,
  defaultReaderState,
  initHistorySync,
  type NavigationHistoryState,
  openAudibleInReader,
  openChartInReader,
  openLibrary,
  openQueueInReader,
  openSetlist,
  openSetlistInReader,
  openSettings,
  openTransfer,
  pdfFilesSignal,
  readerState,
  resetNavigationState,
  returnToSetlist,
  selectedSetlistId,
  setlistsSignal,
} from './appState';

describe('appState Browser History & Navigation', () => {
  let cleanupSync: () => void;

  beforeEach(() => {
    resetNavigationState();
    setlistsSignal.value = [];
    cleanupSync = initHistorySync();
  });

  afterEach(() => {
    cleanupSync();
    resetNavigationState();
    vi.restoreAllMocks();
  });

  it('openSetlist -> openSetlistInReader pushes history states, and popstate restores setlist then library', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');

    const mockSetlist = {
      id: 'setlist-test-1',
      name: 'Gig 1',
      items: [
        {
          id: 'item-1',
          kind: 'chart' as const,
          chartId: 'chart-1',
        },
      ],
      updatedAt: Date.now(),
    };
    setlistsSignal.value = [mockSetlist];

    // Library snapshot initially
    const librarySnapshot: NavigationHistoryState = {
      view: 'library',
      activeSetlistId: null,
      reader: { ...defaultReaderState },
    };

    // 1. Navigate forward to Setlist
    openSetlist('setlist-test-1');
    expect(activeView.value).toBe('setlist');
    expect(selectedSetlistId.value).toBe('setlist-test-1');
    expect(pushStateSpy).toHaveBeenCalledTimes(1);
    expect(pushStateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        view: 'setlist',
        activeSetlistId: 'setlist-test-1',
      }),
      '',
    );

    const setlistSnapshot = currentNavigationSnapshot();

    // 2. Navigate forward to Reader
    openSetlistInReader('setlist-test-1', 0);
    expect(activeView.value).toBe('reader');
    expect(readerState.value.setlistId).toBe('setlist-test-1');
    expect(readerState.value.chartId).toBe('chart-1');
    expect(pushStateSpy).toHaveBeenCalledTimes(2);
    expect(pushStateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        view: 'reader',
        activeSetlistId: 'setlist-test-1',
        reader: expect.objectContaining({
          setlistId: 'setlist-test-1',
          chartId: 'chart-1',
        }),
      }),
      '',
    );

    // 3. Android Back / Browser Back: dispatch PopStateEvent to Setlist
    window.dispatchEvent(
      new PopStateEvent('popstate', {
        state: setlistSnapshot,
      }),
    );
    expect(activeView.value).toBe('setlist');
    expect(selectedSetlistId.value).toBe('setlist-test-1');

    // 4. Android Back / Browser Back: dispatch PopStateEvent to Library
    window.dispatchEvent(
      new PopStateEvent('popstate', {
        state: librarySnapshot,
      }),
    );
    expect(activeView.value).toBe('library');
    expect(selectedSetlistId.value).toBeNull();
  });

  it('openSettings and openTransfer push history, and popstate returns to library', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');

    const librarySnapshot: NavigationHistoryState = {
      view: 'library',
      activeSetlistId: null,
      reader: { ...defaultReaderState },
    };

    // Navigate to Settings
    openSettings();
    expect(activeView.value).toBe('settings');
    expect(pushStateSpy).toHaveBeenCalledTimes(1);
    expect(pushStateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        view: 'settings',
        activeSetlistId: null,
      }),
      '',
    );

    // Back to Library via popstate
    window.dispatchEvent(new PopStateEvent('popstate', { state: librarySnapshot }));
    expect(activeView.value).toBe('library');

    // Navigate to Transfer
    openTransfer();
    expect(activeView.value).toBe('transfer');
    expect(pushStateSpy).toHaveBeenCalledTimes(2);
    expect(pushStateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        view: 'transfer',
        activeSetlistId: null,
      }),
      '',
    );

    // Back to Library via popstate
    window.dispatchEvent(new PopStateEvent('popstate', { state: librarySnapshot }));
    expect(activeView.value).toBe('library');
  });

  it('popstate never triggers a redundant pushState or replaceState', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    const stateToRestore: NavigationHistoryState = {
      view: 'setlist',
      activeSetlistId: 'target-setlist',
      reader: {
        setlistId: null,
        itemIndex: 0,
        chartId: null,
        audibleChartId: null,
      },
    };

    window.dispatchEvent(new PopStateEvent('popstate', { state: stateToRestore }));

    expect(activeView.value).toBe('setlist');
    expect(selectedSetlistId.value).toBe('target-setlist');
    expect(pushStateSpy).not.toHaveBeenCalled();
    expect(replaceStateSpy).not.toHaveBeenCalled();
  });

  it('in-app back transitions call replaceHistoryState instead of pushState', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    // Open setlist first (forward transition)
    openSetlist('setlist-123');
    expect(pushStateSpy).toHaveBeenCalledTimes(1);
    expect(replaceStateSpy).not.toHaveBeenCalled();

    // Close setlist via in-app button
    closeSetlist();
    expect(activeView.value).toBe('library');
    expect(selectedSetlistId.value).toBeNull();
    expect(pushStateSpy).toHaveBeenCalledTimes(1);
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
    expect(replaceStateSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        view: 'library',
        activeSetlistId: null,
      }),
      '',
    );

    // Open reader directly
    openChartInReader('chart-standalone');
    expect(pushStateSpy).toHaveBeenCalledTimes(2);

    // Close reader via in-app button (no setlist -> returns to library)
    closeReader();
    expect(activeView.value).toBe('library');
    expect(replaceStateSpy).toHaveBeenCalledTimes(2);

    // Open library via openLibrary
    openLibrary();
    expect(activeView.value).toBe('library');
    expect(replaceStateSpy).toHaveBeenCalledTimes(3);
  });

  it('openAudibleInReader pushes history and returnToSetlist replaces history state', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    openSetlistInReader('setlist-1', 0);
    expect(activeView.value).toBe('reader');
    expect(pushStateSpy).toHaveBeenCalledTimes(1);

    // Open audible chart in reader
    openAudibleInReader('audible-chart-99');
    expect(activeView.value).toBe('reader');
    expect(readerState.value.audibleChartId).toBe('audible-chart-99');
    expect(pushStateSpy).toHaveBeenCalledTimes(2);

    // Return to setlist chart
    returnToSetlist();
    expect(activeView.value).toBe('reader');
    expect(readerState.value.audibleChartId).toBeNull();
    expect(replaceStateSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to default library state if popstate event.state is null or invalid', () => {
    // Put app into non-library state
    openSettings();
    expect(activeView.value).toBe('settings');

    // Popstate with null state
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    expect(activeView.value).toBe('library');
    expect(selectedSetlistId.value).toBeNull();
    expect(readerState.value).toEqual(defaultReaderState);

    // Put app into reader state
    openChartInReader('c1');
    expect(activeView.value).toBe('reader');

    // Popstate with malformed/unknown view state
    window.dispatchEvent(
      new PopStateEvent('popstate', {
        state: { view: 'unknown_screen', randomProp: 42 },
      }),
    );
    expect(activeView.value).toBe('library');
    expect(selectedSetlistId.value).toBeNull();
    expect(readerState.value).toEqual(defaultReaderState);
  });
});

describe('availableTranspositionsSignal', () => {
  beforeEach(() => {
    pdfFilesSignal.value = [];
    chartsSignal.value = [];
  });

  afterEach(() => {
    pdfFilesSignal.value = [];
    chartsSignal.value = [];
  });

  it('returns empty array when no PDFs or charts exist and single horn when only C exists', () => {
    expect(availableTranspositionsSignal.value).toEqual([]);

    pdfFilesSignal.value = [
      {
        id: 'pdf-c',
        filename: 'RealBook-C.pdf',
        aliases: [],
        pageCount: 400,
        byteSize: 1000,
        kind: 'fakebook',
        writtenFor: 'C',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
    ];
    expect(availableTranspositionsSignal.value).toEqual(['C']);
  });

  it('collects unique transpositions from both pdfFiles and charts in canonical C, Bb, Eb, Bass order', () => {
    pdfFilesSignal.value = [
      {
        id: 'pdf-bass',
        filename: 'RealBook-Bass.pdf',
        aliases: [],
        pageCount: 400,
        byteSize: 1000,
        kind: 'fakebook',
        writtenFor: 'Bass',
        projectIds: [],
        pageAnchors: [],
        createdAt: 1,
      },
      {
        id: 'pdf-bb',
        filename: 'RealBook-Bb.pdf',
        aliases: [],
        pageCount: 400,
        byteSize: 1000,
        kind: 'fakebook',
        writtenFor: 'Bb',
        projectIds: [],
        pageAnchors: [],
        createdAt: 2,
      },
    ];
    chartsSignal.value = [
      {
        id: 'chart-eb',
        songId: 'song-1',
        writtenFor: 'Eb',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 1,
      },
      {
        id: 'chart-c',
        songId: 'song-2',
        writtenFor: 'C',
        pageCount: 1,
        supersededPdfHashes: [],
        projectIds: [],
        tags: [],
        updatedAt: 2,
      },
    ];

    expect(availableTranspositionsSignal.value).toEqual(['C', 'Bb', 'Eb', 'Bass']);
  });
});

describe('appState Context-Aware Queue & Large-Queue History', () => {
  let cleanupSync: () => void;

  beforeEach(() => {
    resetNavigationState();
    cleanupSync = initHistorySync();
  });

  afterEach(() => {
    cleanupSync();
    resetNavigationState();
    vi.restoreAllMocks();
  });

  it('preserves queueLabel, fromBook, and queueId in openQueueInReader', () => {
    const pushSpy = vi.spyOn(window.history, 'pushState');
    openQueueInReader(['c1', 'c2', 'c3'], {
      startIndex: 1,
      fromBook: true,
      queueLabel: 'Real Book · "Blue"',
    });

    expect(activeView.value).toBe('reader');
    expect(readerState.value.chartId).toBe('c2');
    expect(readerState.value.itemIndex).toBe(1);
    expect(readerState.value.queueChartIds).toEqual(['c1', 'c2', 'c3']);
    expect(readerState.value.fromBook).toBe(true);
    expect(readerState.value.queueLabel).toBe('Real Book · "Blue"');
    expect(readerState.value.queueId).toBeTruthy();

    const pushed = pushSpy.mock.calls.at(-1)?.[0] as NavigationHistoryState;
    expect(pushed.reader.queueChartIds).toEqual(['c1', 'c2', 'c3']);
    expect(pushed.reader.queueLabel).toBe('Real Book · "Blue"');
  });

  it('omits >100-item queueChartIds from history snapshot while restoring them on popstate', () => {
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const largeIds = Array.from({ length: 250 }, (_, i) => `chart-${i}`);

    openQueueInReader(largeIds, {
      startIndex: 10,
      fromBook: false,
      queueLabel: 'All Charts',
    });

    const snapshot = currentNavigationSnapshot();
    expect(snapshot.reader.queueChartIds).toBeUndefined();
    expect(snapshot.reader.queueId).toBeTruthy();
    expect(snapshot.reader.itemIndex).toBe(10);
    expect(snapshot.reader.chartId).toBe('chart-10');
    expect(snapshot.reader.queueLabel).toBe('All Charts');

    const pushed = pushSpy.mock.calls.at(-1)?.[0] as NavigationHistoryState;
    expect(pushed.reader.queueChartIds).toBeUndefined();

    // Navigate away then popstate back to the large queue snapshot
    openLibrary();
    expect(activeView.value).toBe('library');

    window.dispatchEvent(new PopStateEvent('popstate', { state: pushed }));
    expect(activeView.value).toBe('reader');
    expect(readerState.value.chartId).toBe('chart-10');
    expect(readerState.value.itemIndex).toBe(10);
    expect(readerState.value.queueLabel).toBe('All Charts');
    expect(readerState.value.queueChartIds).toEqual(largeIds);
  });
});
