import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chart, Song } from '../../model/types';
import { songsSignal } from '../../state/appState';
import * as dbModule from '../../storage/db';
import { db } from '../../storage/db';
import * as libraryRepository from '../../storage/libraryRepository';
import { StageLabelDock, type StageLabelDockProps } from './StageLabelDock';

const chart: Chart = {
  id: 'chart-a',
  songId: 'song-a',
  bookId: 'book-a',
  bookPage: 1,
  pageCount: 1,
  key: { pitchClass: 0, display: 'C', quality: 'maj' },
  projectIds: [],
  tags: [],
  supersededPdfHashes: [],
  updatedAt: 1,
};

function makeSong(overrides: Partial<Song> = {}): Song {
  return {
    id: 'song-a',
    title: 'Autumn Leaves',
    normalizedTitle: 'autumn leaves',
    aliases: ['Autumn'],
    tags: [],
    composer: 'Joseph Kosma',
    lyricist: 'Jacques Prévert',
    year: 1945,
    updatedAt: 1,
    ...overrides,
  };
}

async function flushUi(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function inputByTestId(container: HTMLElement, testId: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  if (!input) throw new Error(`Missing input: ${testId}`);
  return input;
}

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await flushUi();
}

function delayFirstWithLibraryCall(): { release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let deferFirst = true;
  const originalWithLibrary = libraryRepository.withLibrary;
  vi.spyOn(libraryRepository, 'withLibrary').mockImplementation(
    async (targetDb, mode, names, callback, extras) => {
      if (deferFirst) {
        deferFirst = false;
        await gate;
      }
      return await originalWithLibrary(targetDb, mode, names, callback, extras);
    },
  );
  return { release };
}

describe('StageLabelDock text-input drafts', () => {
  let container: HTMLDivElement;
  let onShowToast: StageLabelDockProps['onShowToast'];
  let putSongSpy: ReturnType<typeof vi.spyOn>;
  let putChartSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    await db.songs.clear();
    await db.charts.clear();
    await db.libraryControl.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    onShowToast = vi.fn();
    putSongSpy = vi.spyOn(dbModule, 'putSong');
    putChartSpy = vi.spyOn(dbModule, 'putChart').mockResolvedValue('chart-a');
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.restoreAllMocks();
    songsSignal.value = [];
  });

  function props(overrides: Partial<StageLabelDockProps> = {}): StageLabelDockProps {
    return {
      topBarTitle: 'Autumn Leaves',
      labelProgressText: null,
      currentChart: chart,
      currentSong: makeSong(),
      allSongs: [makeSong()],
      isChordChart: false,
      activeWrittenFor: 'C',
      canGoPrevTune: false,
      canGoNextTune: true,
      onStepTune: vi.fn(),
      onShowToast,
      onClose: vi.fn(),
      ...overrides,
    };
  }

  it('resets all drafts on song identity change but keeps the tag draft on same-song refreshes', async () => {
    const songA = makeSong();
    const songB = makeSong({
      id: 'song-b',
      title: 'Blue Bossa',
      normalizedTitle: 'blue bossa',
      composer: 'Kenny Dorham',
      lyricist: 'New Lyricist',
    });
    render(
      <StageLabelDock {...props({ currentSong: songA, allSongs: [songA, songB] })} />,
      container,
    );

    await setInputValue(inputByTestId(container, 'label-add-tag-input'), 'encore');
    await setInputValue(inputByTestId(container, 'label-composer-input'), 'Draft Composer');
    await setInputValue(inputByTestId(container, 'label-lyricist-input'), 'Draft Lyricist');

    const refreshedA = makeSong({ tags: ['swing'], title: 'Autumn Leaves (Live)' });
    render(
      <StageLabelDock
        {...props({ currentSong: refreshedA, allSongs: [refreshedA, songB], topBarTitle: 'Live' })}
      />,
      container,
    );
    await flushUi();

    expect(inputByTestId(container, 'label-add-tag-input').value).toBe('encore');
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Draft Composer');
    expect(inputByTestId(container, 'label-lyricist-input').value).toBe('Draft Lyricist');

    render(
      <StageLabelDock {...props({ currentSong: songB, allSongs: [songA, songB] })} />,
      container,
    );
    await flushUi();

    expect(inputByTestId(container, 'label-add-tag-input').value).toBe('');
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Kenny Dorham');
    expect(inputByTestId(container, 'label-lyricist-input').value).toBe('New Lyricist');
  });

  it('syncs pristine credit fields individually and protects dirty drafts on live credit changes', async () => {
    const initial = makeSong();
    render(<StageLabelDock {...props({ currentSong: initial, allSongs: [initial] })} />, container);

    const composerChanged = makeSong({ composer: 'Live Composer' });
    render(
      <StageLabelDock {...props({ currentSong: composerChanged, allSongs: [composerChanged] })} />,
      container,
    );
    await flushUi();
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Live Composer');
    expect(inputByTestId(container, 'label-lyricist-input').value).toBe('Jacques Prévert');

    const bothChanged = makeSong({
      composer: 'Live Composer',
      lyricist: 'Live Lyricist',
    });
    render(
      <StageLabelDock {...props({ currentSong: bothChanged, allSongs: [bothChanged] })} />,
      container,
    );
    await flushUi();
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Live Composer');
    expect(inputByTestId(container, 'label-lyricist-input').value).toBe('Live Lyricist');

    await setInputValue(inputByTestId(container, 'label-add-tag-input'), 'hold');
    await setInputValue(inputByTestId(container, 'label-composer-input'), 'Unsaved Composer');

    const externalUpdate = makeSong({
      composer: 'Another Live Composer',
      lyricist: 'Another Live Lyricist',
      tags: ['latin'],
    });
    render(
      <StageLabelDock {...props({ currentSong: externalUpdate, allSongs: [externalUpdate] })} />,
      container,
    );
    await flushUi();

    expect(inputByTestId(container, 'label-add-tag-input').value).toBe('hold');
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Unsaved Composer');
    expect(inputByTestId(container, 'label-lyricist-input').value).toBe('Another Live Lyricist');
  });

  it('keeps unsaved lyricist edits and saves them against the latest stored composer and song fields', async () => {
    const initial = makeSong({ tags: ['bossa'] });
    render(<StageLabelDock {...props({ currentSong: initial, allSongs: [initial] })} />, container);

    const lyricistInput = inputByTestId(container, 'label-lyricist-input');
    await setInputValue(lyricistInput, 'Unsaved Lyricist');

    const liveComposerUpdate = makeSong({
      composer: 'Live Composer',
      tags: ['bossa', 'swing'],
    });
    await db.songs.put(liveComposerUpdate);
    render(
      <StageLabelDock
        {...props({ currentSong: liveComposerUpdate, allSongs: [liveComposerUpdate] })}
      />,
      container,
    );
    await flushUi();

    expect(inputByTestId(container, 'label-composer-input').value).toBe('Live Composer');
    expect(inputByTestId(container, 'label-lyricist-input').value).toBe('Unsaved Lyricist');

    inputByTestId(container, 'label-lyricist-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    await vi.waitFor(() => expect(putSongSpy).toHaveBeenCalledTimes(1));

    expect(putSongSpy.mock.calls[0]?.[0]).toMatchObject({
      id: 'song-a',
      composer: 'Live Composer',
      lyricist: 'Unsaved Lyricist',
      tags: ['bossa', 'swing'],
      aliases: ['Autumn'],
      year: 1945,
    });
    expect(onShowToast).toHaveBeenCalledWith('Saved credits');
  });

  it('saves only the edited credit field without clobbering a concurrent stored credit update', async () => {
    const initial = makeSong({ tags: ['bossa'] });
    render(<StageLabelDock {...props({ currentSong: initial, allSongs: [initial] })} />, container);
    await flushUi();

    await setInputValue(inputByTestId(container, 'label-lyricist-input'), 'My Lyricist');

    const concurrentUpdate = makeSong({
      composer: 'Concurrent Composer',
      lyricist: 'Jacques Prévert',
      tags: ['bossa', 'swing'],
    });
    await db.songs.put(concurrentUpdate);
    // Simulate a storage echo / prop update arriving in the same turn as a save action.
    render(
      <StageLabelDock
        {...props({ currentSong: concurrentUpdate, allSongs: [concurrentUpdate] })}
      />,
      container,
    );
    inputByTestId(container, 'label-lyricist-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    await vi.waitFor(() => expect(putSongSpy).toHaveBeenCalledTimes(1));

    expect(putSongSpy.mock.calls[0]?.[0]).toMatchObject({
      id: 'song-a',
      composer: 'Concurrent Composer',
      lyricist: 'My Lyricist',
      tags: ['bossa', 'swing'],
      aliases: ['Autumn'],
      year: 1945,
    });
  });

  it('preserves newer credit typing when a delayed credit save completes', async () => {
    const initial = makeSong();
    await db.songs.put(initial);
    const { release } = delayFirstWithLibraryCall();
    render(<StageLabelDock {...props({ currentSong: initial, allSongs: [initial] })} />, container);

    const composerInput = inputByTestId(container, 'label-composer-input');
    await setInputValue(composerInput, 'First Draft');
    composerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await setInputValue(composerInput, 'Second Draft');
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Second Draft');

    release();
    await vi.waitFor(async () => {
      const saved = await db.songs.get('song-a');
      expect(saved?.composer).toBe('First Draft');
    });
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Second Draft');

    composerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(async () => {
      const saved = await db.songs.get('song-a');
      expect(saved?.composer).toBe('Second Draft');
    });
    expect(putSongSpy).toHaveBeenCalledTimes(2);
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Second Draft');
  });

  it.each(['by Next', 'while Next is waiting'] as const)(
    'commits an explicit revert submitted %s before navigating',
    async (submission) => {
      const initial = makeSong();
      await db.songs.put(initial);
      songsSignal.value = [initial];
      const { release } = delayFirstWithLibraryCall();
      const onStepTune = vi.fn(() => songsSignal.value[0]?.composer);
      render(
        <StageLabelDock {...props({ currentSong: initial, allSongs: [initial], onStepTune })} />,
        container,
      );

      const composerInput = inputByTestId(container, 'label-composer-input');
      const pressEnter = () =>
        composerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await setInputValue(composerInput, 'Abandoned Composer');
      pressEnter();
      if (submission === 'by Next') await setInputValue(composerInput, 'Joseph Kosma');
      (container.querySelector('[data-testid="label-next-btn"]') as HTMLButtonElement).click();
      if (submission === 'while Next is waiting') {
        await setInputValue(composerInput, 'Joseph Kosma');
        pressEnter();
      }
      await flushUi();

      release();
      expect(onStepTune).not.toHaveBeenCalled();
      expect(putSongSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(onStepTune).toHaveBeenCalledExactlyOnceWith(1, false));
      expect(putSongSpy).toHaveBeenCalledTimes(2);
      expect(putSongSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ composer: 'Abandoned Composer' }),
      );
      expect(putSongSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ composer: 'Joseph Kosma' }),
      );
      expect(onStepTune).toHaveReturnedWith('Joseph Kosma');
      expect(await db.songs.get('song-a')).toMatchObject({ composer: 'Joseph Kosma' });
    },
  );

  it('does not leak a completed credit save from song A into song B drafts', async () => {
    const songA = makeSong();
    const songB = makeSong({
      id: 'song-b',
      title: 'Blue Bossa',
      normalizedTitle: 'blue bossa',
      composer: 'Kenny Dorham',
      lyricist: 'B Lyricist',
    });
    await db.songs.bulkPut([songA, songB]);
    const { release } = delayFirstWithLibraryCall();

    render(
      <StageLabelDock {...props({ currentSong: songA, allSongs: [songA, songB] })} />,
      container,
    );
    const songAComposer = inputByTestId(container, 'label-composer-input');
    await setInputValue(songAComposer, 'A New Composer');
    songAComposer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    render(
      <StageLabelDock
        {...props({
          currentSong: songB,
          allSongs: [songA, songB],
          topBarTitle: 'Blue Bossa',
        })}
      />,
      container,
    );
    await flushUi();
    expect(inputByTestId(container, 'label-composer-input').value).toBe('Kenny Dorham');

    await setInputValue(inputByTestId(container, 'label-composer-input'), 'B Draft Composer');
    release();
    await vi.waitFor(async () => {
      const savedA = await db.songs.get('song-a');
      expect(savedA?.composer).toBe('A New Composer');
    });
    await flushUi();
    expect(inputByTestId(container, 'label-composer-input').value).toBe('B Draft Composer');
    expect(inputByTestId(container, 'label-lyricist-input').value).toBe('B Lyricist');

    inputByTestId(container, 'label-composer-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    await vi.waitFor(async () => {
      const savedB = await db.songs.get('song-b');
      expect(savedB?.composer).toBe('B Draft Composer');
      expect(savedB?.lyricist).toBe('B Lyricist');
    });
  });

  it('does not auto-advance or flush song B drafts from a delayed song A key save', async () => {
    const songA = makeSong();
    const songB = makeSong({
      id: 'song-b',
      title: 'Blue Bossa',
      normalizedTitle: 'blue bossa',
      composer: 'Kenny Dorham',
      lyricist: 'B Lyricist',
    });
    const chartB: Chart = { ...chart, id: 'chart-b', songId: 'song-b' };
    await db.songs.bulkPut([songA, songB]);

    let resolveChart!: (id: string) => void;
    putChartSpy.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveChart = resolve;
        }),
    );
    const onStepTune = vi.fn();
    render(
      <StageLabelDock {...props({ currentSong: songA, allSongs: [songA, songB], onStepTune })} />,
      container,
    );
    await flushUi();
    (
      container.querySelector('[data-testid="label-auto-advance-toggle"]') as HTMLInputElement
    ).click();
    await flushUi();
    (container.querySelector('[data-testid="label-key-btn-5"]') as HTMLButtonElement).click();

    render(
      <StageLabelDock
        {...props({
          currentChart: chartB,
          currentSong: songB,
          allSongs: [songA, songB],
          topBarTitle: 'Blue Bossa',
          onStepTune,
        })}
      />,
      container,
    );
    await flushUi();
    await setInputValue(inputByTestId(container, 'label-composer-input'), 'B Draft');
    resolveChart('chart-a');
    await flushUi();

    expect(putChartSpy).toHaveBeenCalledTimes(1);
    expect(onStepTune).not.toHaveBeenCalled();
    expect(putSongSpy).not.toHaveBeenCalled();
    expect(inputByTestId(container, 'label-composer-input').value).toBe('B Draft');
  });

  it('preserves both tag and credit updates when they race from a stale snapshot', async () => {
    const initial = makeSong({
      composer: 'Old Composer',
      lyricist: 'Old Lyricist',
      tags: [],
    });
    await db.songs.put(initial);
    songsSignal.value = [initial];
    render(<StageLabelDock {...props({ currentSong: initial, allSongs: [initial] })} />, container);

    const composerInput = inputByTestId(container, 'label-composer-input');
    await setInputValue(composerInput, 'New Composer');
    composerInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    (container.querySelector('[data-testid="label-tag-chip-swing"]') as HTMLButtonElement).click();

    await vi.waitFor(async () => {
      const saved = await db.songs.get('song-a');
      expect(saved?.composer).toBe('New Composer');
      expect(saved?.lyricist).toBe('Old Lyricist');
      expect(saved?.tags).toEqual(['swing']);
    });
    expect(putSongSpy).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => {
      const published = songsSignal.value.find((s) => s.id === 'song-a');
      expect(published?.composer).toBe('New Composer');
      expect(published?.tags).toEqual(['swing']);
    });
  });

  it('saves credits onto the latest stored row, preserving concurrent external tag changes', async () => {
    const initial = makeSong({ tags: ['bossa'] });
    await db.songs.put(initial);
    render(<StageLabelDock {...props({ currentSong: initial, allSongs: [initial] })} />, container);
    await flushUi();

    await setInputValue(inputByTestId(container, 'label-lyricist-input'), 'My Lyricist');
    await db.songs.put({ ...initial, tags: ['bossa', 'swing'] });
    inputByTestId(container, 'label-lyricist-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );

    await vi.waitFor(async () => {
      const saved = await db.songs.get('song-a');
      expect(saved?.composer).toBe('Joseph Kosma');
      expect(saved?.lyricist).toBe('My Lyricist');
      expect(saved?.tags).toEqual(['bossa', 'swing']);
    });
  });
});
