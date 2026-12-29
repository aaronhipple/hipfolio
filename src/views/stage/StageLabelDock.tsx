import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconChevronLeft, IconChevronRight, IconX } from '../../components/Icons';
import { ChartSchema, SongSchema } from '../../model/schemas';
import type { Chart, InstrumentTransposition, MusicalKey, Song } from '../../model/types';
import { chartsSignal, songsSignal } from '../../state/appState';
import { db, putChart, putSong } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import styles from '../StageReaderView.module.css';
import {
  INSTRUMENT_LONG_LABELS,
  INSTRUMENT_OPTIONS,
  PITCH_CLASS_OPTIONS,
  QUICK_LABEL_TAGS,
  TRANSPOSITION_LABELS,
} from './stageTypes';

type CreditFieldPatch = {
  composer?: string;
  lyricist?: string;
};

type PendingCreditSave = {
  draftGeneration: number;
  patch: CreditFieldPatch;
  done: Promise<void>;
};

async function writeLatestSong(
  songId: string,
  fallbackSong: Song,
  build: (latest: Song) => Song | null,
): Promise<Song | null> {
  return await withLibrary(db, 'rw', ['songs'], async ({ songs }) => {
    const existing = await songs.get(songId);
    const latest = existing ?? (fallbackSong.id === songId ? fallbackSong : null);
    if (!latest) return null;
    const next = build(latest);
    if (!next) return null;
    const updated = SongSchema.parse(next);
    await putSong(updated);
    return updated;
  });
}

export interface StageLabelDockProps {
  topBarTitle: string;
  labelProgressText: string | null;
  currentChart: Chart;
  currentSong?: Song | null;
  allSongs: Song[];
  isChordChart: boolean;
  activeWrittenFor: InstrumentTransposition;
  canGoPrevTune: boolean;
  canGoNextTune: boolean;
  onStepTune: (dir: 1 | -1, skipWithKey: boolean) => void;
  onShowToast: (title: string, subtitle?: string) => void;
  onClose: () => void;
}

export function StageLabelDock({
  topBarTitle,
  labelProgressText,
  currentChart,
  currentSong,
  allSongs,
  isChordChart,
  activeWrittenFor,
  canGoPrevTune,
  canGoNextTune,
  onStepTune,
  onShowToast,
  onClose,
}: StageLabelDockProps): JSX.Element {
  const [labelKeyQuality, setLabelKeyQuality] = useState<'maj' | 'min'>(
    () => currentChart.key?.quality ?? 'maj',
  );
  const [labelSkipWithKey, setLabelSkipWithKey] = useState(false);
  const [labelAutoAdvance, setLabelAutoAdvance] = useState(false);
  const [labelNewTag, setLabelNewTag] = useState('');
  const [labelComposer, setLabelComposer] = useState(() => currentSong?.composer ?? '');
  const [labelLyricist, setLabelLyricist] = useState(() => currentSong?.lyricist ?? '');
  const labelComposerRef = useRef(currentSong?.composer ?? '');
  const labelLyricistRef = useRef(currentSong?.lyricist ?? '');
  const draftSongIdRef = useRef<string | null>(currentSong?.id ?? null);
  const activeSongIdRef = useRef<string | null>(currentSong?.id ?? null);
  const activeChartIdRef = useRef<string>(currentChart.id);
  const syncedComposerRef = useRef(currentSong?.composer ?? '');
  const syncedLyricistRef = useRef(currentSong?.lyricist ?? '');
  const composerRevisionRef = useRef(0);
  const lyricistRevisionRef = useRef(0);
  const newTagRevisionRef = useRef(0);
  const draftGenerationRef = useRef(0);
  const creditSavesRef = useRef(new Map<string, PendingCreditSave>());

  activeSongIdRef.current = currentSong?.id ?? null;
  activeChartIdRef.current = currentChart.id;

  const updateLabelComposer = useCallback((value: string) => {
    composerRevisionRef.current += 1;
    labelComposerRef.current = value;
    setLabelComposer(value);
  }, []);

  const updateLabelLyricist = useCallback((value: string) => {
    lyricistRevisionRef.current += 1;
    labelLyricistRef.current = value;
    setLabelLyricist(value);
  }, []);

  const updateLabelNewTag = useCallback((value: string) => {
    newTagRevisionRef.current += 1;
    setLabelNewTag(value);
  }, []);

  const prevLabelChartIdRef = useRef<string>(currentChart.id);
  useEffect(() => {
    if (prevLabelChartIdRef.current !== currentChart.id) {
      prevLabelChartIdRef.current = currentChart.id;
      setLabelKeyQuality(currentChart.key?.quality ?? 'maj');
    } else if (currentChart.key?.quality) {
      setLabelKeyQuality(currentChart.key.quality);
    }
  }, [currentChart.id, currentChart.key?.quality]);

  useEffect(() => {
    const songId = currentSong?.id ?? null;
    const storedComposer = currentSong?.composer ?? '';
    const storedLyricist = currentSong?.lyricist ?? '';

    if (draftSongIdRef.current !== songId) {
      draftSongIdRef.current = songId;
      draftGenerationRef.current += 1;
      syncedComposerRef.current = storedComposer;
      syncedLyricistRef.current = storedLyricist;
      updateLabelComposer(storedComposer);
      updateLabelLyricist(storedLyricist);
      updateLabelNewTag('');
      return;
    }

    const pending = songId ? creditSavesRef.current.get(songId) : undefined;
    const pendingPatch =
      pending?.draftGeneration === draftGenerationRef.current ? pending.patch : undefined;
    if (storedComposer !== syncedComposerRef.current) {
      const wasPristine =
        pendingPatch?.composer === undefined &&
        labelComposerRef.current === syncedComposerRef.current;
      syncedComposerRef.current = storedComposer;
      if (wasPristine) updateLabelComposer(storedComposer);
    }

    if (storedLyricist !== syncedLyricistRef.current) {
      const wasPristine =
        pendingPatch?.lyricist === undefined &&
        labelLyricistRef.current === syncedLyricistRef.current;
      syncedLyricistRef.current = storedLyricist;
      if (wasPristine) updateLabelLyricist(storedLyricist);
    }
  }, [
    currentSong?.id,
    currentSong?.composer,
    currentSong?.lyricist,
    updateLabelComposer,
    updateLabelLyricist,
    updateLabelNewTag,
  ]);

  const libraryComposers = useMemo(() => {
    const set = new Set<string>();
    for (const s of allSongs) {
      const c = s.composer?.trim();
      if (c) set.add(c);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [allSongs]);

  const libraryLyricists = useMemo(() => {
    const set = new Set<string>();
    for (const s of allSongs) {
      const l = s.lyricist?.trim();
      if (l) set.add(l);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [allSongs]);

  const handleQuickSaveCredits = useCallback(() => {
    const song = currentSong;
    if (!song) return;
    const songId = song.id;
    if (activeSongIdRef.current !== songId || draftSongIdRef.current !== songId) {
      return;
    }
    const previous = creditSavesRef.current.get(songId);
    const draftGeneration = draftGenerationRef.current;
    const pendingPatch = previous?.draftGeneration === draftGeneration ? previous.patch : undefined;
    const patch: CreditFieldPatch = {};
    // An input equal to the last synced value can still be a revert of a pending save.
    if (
      pendingPatch?.composer !== undefined ||
      labelComposerRef.current !== syncedComposerRef.current
    ) {
      patch.composer = labelComposerRef.current.trim();
    }
    if (
      pendingPatch?.lyricist !== undefined ||
      labelLyricistRef.current !== syncedLyricistRef.current
    ) {
      patch.lyricist = labelLyricistRef.current.trim();
    }
    if (patch.composer === undefined && patch.lyricist === undefined) return previous?.done;

    const composerRevision = composerRevisionRef.current;
    const lyricistRevision = lyricistRevisionRef.current;
    const save = async () => {
      const updated = await writeLatestSong(songId, song, (latest) => {
        const { composer, lyricist, ...rest } = latest;
        const nextComposer = patch.composer ?? composer ?? '';
        const nextLyricist = patch.lyricist ?? lyricist ?? '';
        if (nextComposer === (composer ?? '') && nextLyricist === (lyricist ?? '')) return null;
        return {
          ...rest,
          ...(nextComposer ? { composer: nextComposer } : {}),
          ...(nextLyricist ? { lyricist: nextLyricist } : {}),
          updatedAt: Date.now(),
        };
      });
      if (!updated) return;

      if (activeSongIdRef.current === songId && draftGenerationRef.current === draftGeneration) {
        const committedComposer = updated.composer ?? '';
        const committedLyricist = updated.lyricist ?? '';
        syncedComposerRef.current = committedComposer;
        syncedLyricistRef.current = committedLyricist;
        if (
          composerRevisionRef.current === composerRevision &&
          labelComposerRef.current !== committedComposer
        ) {
          updateLabelComposer(committedComposer);
        }
        if (
          lyricistRevisionRef.current === lyricistRevision &&
          labelLyricistRef.current !== committedLyricist
        ) {
          updateLabelLyricist(committedLyricist);
        }
      }
      songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
      onShowToast('Saved credits');
    };
    // Preserve submission order for this song, even if an earlier save fails.
    const done = (previous ? previous.done.then(save, save) : save()).finally(() => {
      if (creditSavesRef.current.get(songId)?.done === done) creditSavesRef.current.delete(songId);
    });
    creditSavesRef.current.set(songId, { draftGeneration, patch, done });
    return done;
  }, [currentSong, onShowToast, updateLabelComposer, updateLabelLyricist]);

  const stepLabelTune = useCallback(
    async (dir: 1 | -1) => {
      const songId = currentSong?.id ?? null;
      const chartId = currentChart.id;
      // Flush unsaved Composer/Lyricist edits before navigating (iPadOS Safari tap doesn't blur inputs).
      await handleQuickSaveCredits();
      // Another blur or Enter may have submitted a newer snapshot while Next was waiting.
      if (songId) {
        let pending = creditSavesRef.current.get(songId);
        while (
          pending &&
          activeSongIdRef.current === songId &&
          activeChartIdRef.current === chartId
        ) {
          await pending.done;
          pending = creditSavesRef.current.get(songId);
        }
      }
      if (activeSongIdRef.current !== songId || activeChartIdRef.current !== chartId) {
        return;
      }
      onStepTune(dir, labelSkipWithKey);
    },
    [currentChart.id, currentSong?.id, handleQuickSaveCredits, onStepTune, labelSkipWithKey],
  );

  const handleQuickSetKey = useCallback(
    async (pc: MusicalKey['pitchClass'], quality: 'maj' | 'min', skipAutoAdvance = false) => {
      const chartId = currentChart.id;
      const songId = currentSong?.id ?? null;
      const rootLabel = PITCH_CLASS_OPTIONS.find((p) => p.pc === pc)?.label ?? 'C';
      const display = quality === 'min' ? `${rootLabel}m` : rootLabel;
      const nextKey: MusicalKey = { pitchClass: pc, quality, display };
      const updated = ChartSchema.parse({
        ...currentChart,
        key: nextKey,
        updatedAt: Date.now(),
      });
      await putChart(updated);
      chartsSignal.value = chartsSignal.value.map((c) => (c.id === updated.id ? updated : c));
      onShowToast(`Key set to ${display}`);
      if (
        labelAutoAdvance &&
        !skipAutoAdvance &&
        activeSongIdRef.current === songId &&
        activeChartIdRef.current === chartId
      ) {
        await stepLabelTune(1);
      }
    },
    [currentChart, currentSong?.id, onShowToast, labelAutoAdvance, stepLabelTune],
  );

  const handleQuickClearKey = useCallback(async () => {
    if (!currentChart.key) return;
    const { key: _removed, ...rest } = currentChart;
    const updated = ChartSchema.parse({
      ...rest,
      updatedAt: Date.now(),
    });
    await putChart(updated);
    chartsSignal.value = chartsSignal.value.map((c) => (c.id === updated.id ? updated : c));
    onShowToast('Key cleared');
  }, [currentChart, onShowToast]);

  const handleQuickToggleTag = useCallback(
    async (tag: string) => {
      const song = currentSong;
      if (!song) return;
      const normalized = tag.trim().toLowerCase();
      if (!normalized) return;
      const updated = await writeLatestSong(song.id, song, (latest) => {
        const currentTags = latest.tags ?? [];
        const exists = currentTags.includes(normalized);
        const nextTags = exists
          ? currentTags.filter((t) => t !== normalized)
          : [...currentTags, normalized];
        return {
          ...latest,
          tags: nextTags,
          updatedAt: Date.now(),
        };
      });
      if (!updated) return;
      songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    },
    [currentSong],
  );

  const handleQuickAddTag = useCallback(async () => {
    const raw = labelNewTag.trim().toLowerCase();
    const song = currentSong;
    if (!raw || !song) return;
    const additions = raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (additions.length === 0) return;
    const songId = song.id;
    const tagRevision = newTagRevisionRef.current;
    const updated = await writeLatestSong(songId, song, (latest) => ({
      ...latest,
      tags: Array.from(new Set([...(latest.tags ?? []), ...additions])),
      updatedAt: Date.now(),
    }));
    if (!updated) return;
    songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    if (
      activeSongIdRef.current === songId &&
      draftSongIdRef.current === songId &&
      newTagRevisionRef.current === tagRevision
    ) {
      updateLabelNewTag('');
    }
  }, [labelNewTag, currentSong, updateLabelNewTag]);

  const handleQuickSetWrittenFor = useCallback(
    async (inst: InstrumentTransposition) => {
      if (currentChart.chordChart) return;
      if (currentChart.writtenFor === inst) return;
      const updated = ChartSchema.parse({
        ...currentChart,
        writtenFor: inst,
        updatedAt: Date.now(),
      });
      await putChart(updated);
      chartsSignal.value = chartsSignal.value.map((c) => (c.id === updated.id ? updated : c));
      onShowToast(`Set to ${INSTRUMENT_LONG_LABELS[inst]}`);
    },
    [currentChart, onShowToast],
  );

  return (
    <aside
      className={styles.labelDock}
      data-testid="quick-label-dock"
      data-interactive="true"
      aria-label="Quick Label Dock"
      onClick={(e) => e.stopPropagation()}
    >
      <div className={styles.labelDockHeader}>
        <div className={styles.labelDockTitleGroup}>
          <span className={styles.labelDockTitle}>{topBarTitle}</span>
          {labelProgressText && (
            <span className={styles.labelDockProgress} data-testid="label-dock-progress">
              {labelProgressText}
            </span>
          )}
        </div>
        <button
          type="button"
          className={styles.labelDockCloseBtn}
          onClick={onClose}
          aria-label="Close Quick Label dock"
        >
          <IconX size={16} />
        </button>
      </div>

      <div className={styles.labelDockBody}>
        {/* 1. 1-Tap Key Signature Picker */}
        <div className={styles.labelSection}>
          <div className={styles.labelSectionHeader}>
            <span>Key Signature</span>
            <div className={styles.labelQualityGroup}>
              <button
                type="button"
                data-testid="label-quality-maj"
                aria-pressed={labelKeyQuality === 'maj'}
                className={`${styles.labelQualityBtn} ${labelKeyQuality === 'maj' ? styles.labelQualityBtnActive : ''}`}
                onClick={() => {
                  setLabelKeyQuality('maj');
                  if (currentChart.key && currentChart.key.quality !== 'maj') {
                    void handleQuickSetKey(currentChart.key.pitchClass, 'maj', true);
                  }
                }}
              >
                Maj
              </button>
              <button
                type="button"
                data-testid="label-quality-min"
                aria-pressed={labelKeyQuality === 'min'}
                className={`${styles.labelQualityBtn} ${labelKeyQuality === 'min' ? styles.labelQualityBtnActive : ''}`}
                onClick={() => {
                  setLabelKeyQuality('min');
                  if (currentChart.key && currentChart.key.quality !== 'min') {
                    void handleQuickSetKey(currentChart.key.pitchClass, 'min', true);
                  }
                }}
              >
                Min
              </button>
              {currentChart.key && (
                <button
                  type="button"
                  data-testid="label-clear-key-btn"
                  className={styles.labelClearBtn}
                  onClick={() => void handleQuickClearKey()}
                >
                  Clear
                </button>
              )}
            </div>
          </div>
          <div className={styles.labelKeyGrid}>
            {PITCH_CLASS_OPTIONS.map(({ pc, label }) => {
              const isActive =
                currentChart.key?.pitchClass === pc &&
                currentChart.key?.quality === labelKeyQuality;
              return (
                <button
                  key={pc}
                  type="button"
                  data-testid={`label-key-btn-${pc}`}
                  aria-pressed={isActive}
                  className={`${styles.labelKeyBtn} ${isActive ? styles.labelKeyBtnActive : ''}`}
                  onClick={() => void handleQuickSetKey(pc, labelKeyQuality)}
                >
                  {labelKeyQuality === 'min' ? `${label}m` : label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. 1-Tap Style & Custom Tags */}
        {currentSong && (
          <div className={styles.labelSection}>
            <div className={styles.labelSectionHeader}>
              <span>Tags</span>
            </div>
            <div className={styles.labelTagChips}>
              {Array.from(new Set([...QUICK_LABEL_TAGS, ...currentSong.tags])).map((tag) => {
                const active = currentSong.tags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    data-testid={`label-tag-chip-${tag}`}
                    aria-pressed={active}
                    className={`${styles.labelTagChip} ${active ? styles.labelTagChipActive : ''}`}
                    onClick={() => void handleQuickToggleTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
            <div className={styles.labelTagInputRow}>
              <input
                type="text"
                className={styles.labelInput}
                data-testid="label-add-tag-input"
                placeholder="+ Add tag (Enter)"
                value={labelNewTag}
                onInput={(e) => updateLabelNewTag(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleQuickAddTag();
                  }
                }}
              />
              <button
                type="button"
                className={styles.labelSmallBtn}
                disabled={!labelNewTag.trim()}
                onClick={() => void handleQuickAddTag()}
              >
                Add
              </button>
            </div>
          </div>
        )}

        {/* 3. Composer, Lyricist & Written For */}
        {currentSong && (
          <div className={styles.labelSection}>
            <div className={styles.labelSectionHeader}>
              <span>Credits</span>
            </div>
            <input
              type="text"
              list="label-composer-list"
              className={styles.labelInput}
              data-testid="label-composer-input"
              placeholder="Composer"
              value={labelComposer}
              onInput={(e) => updateLabelComposer(e.currentTarget.value)}
              onBlur={() => void handleQuickSaveCredits()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleQuickSaveCredits();
                }
              }}
            />
            <datalist id="label-composer-list">
              {libraryComposers.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>

            <input
              type="text"
              list="label-lyricist-list"
              className={styles.labelInput}
              data-testid="label-lyricist-input"
              placeholder="Lyricist"
              value={labelLyricist}
              onInput={(e) => updateLabelLyricist(e.currentTarget.value)}
              onBlur={() => void handleQuickSaveCredits()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleQuickSaveCredits();
                }
              }}
            />
            <datalist id="label-lyricist-list">
              {libraryLyricists.map((l) => (
                <option key={l} value={l} />
              ))}
            </datalist>
          </div>
        )}

        {!isChordChart && (
          <div className={styles.labelSection}>
            <div className={styles.labelSectionHeader}>
              <span>Written For</span>
            </div>
            <div className={styles.labelInstRow}>
              {INSTRUMENT_OPTIONS.map((inst) => {
                const active = activeWrittenFor === inst;
                return (
                  <button
                    key={inst}
                    type="button"
                    data-testid={`label-inst-btn-${inst}`}
                    aria-pressed={active}
                    className={`${styles.labelInstBtn} ${active ? styles.labelInstBtnActive : ''}`}
                    onClick={() => void handleQuickSetWrittenFor(inst)}
                  >
                    {TRANSPOSITION_LABELS[inst]}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 4. Speedrun Footer */}
      <div className={styles.labelDockFooter}>
        <div className={styles.labelSpeedToggles}>
          <label className={styles.labelToggleCheck}>
            <input
              type="checkbox"
              data-testid="label-skip-with-key-toggle"
              checked={labelSkipWithKey}
              onChange={(e) => setLabelSkipWithKey(e.currentTarget.checked)}
            />
            <span>Skip w/ key</span>
          </label>
          <label className={styles.labelToggleCheck}>
            <input
              type="checkbox"
              data-testid="label-auto-advance-toggle"
              checked={labelAutoAdvance}
              onChange={(e) => setLabelAutoAdvance(e.currentTarget.checked)}
            />
            <span>Auto-next</span>
          </label>
        </div>
        <div className={styles.labelNavRow}>
          <button
            type="button"
            className={styles.labelNavBtn}
            data-testid="label-prev-btn"
            disabled={!canGoPrevTune}
            onClick={() => void stepLabelTune(-1)}
          >
            <IconChevronLeft size={16} />
            Prev
          </button>
          <button
            type="button"
            className={`${styles.labelNavBtn} ${styles.labelNavBtnPrimary}`}
            data-testid="label-next-btn"
            disabled={!canGoNextTune}
            onClick={() => void stepLabelTune(1)}
          >
            Next
            <IconChevronRight size={16} />
          </button>
        </div>
      </div>
    </aside>
  );
}
