import type { JSX } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconChevronLeft, IconChevronRight, IconX } from '../../components/Icons';
import { ChartSchema, SongSchema } from '../../model/schemas';
import type { Chart, InstrumentTransposition, MusicalKey, Song } from '../../model/types';
import { chartsSignal, songsSignal } from '../../state/appState';
import { putChart, putSong } from '../../storage/db';
import styles from '../StageReaderView.module.css';
import {
  INSTRUMENT_LONG_LABELS,
  INSTRUMENT_OPTIONS,
  PITCH_CLASS_OPTIONS,
  QUICK_LABEL_TAGS,
  TRANSPOSITION_LABELS,
} from './stageTypes';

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
    setLabelComposer(currentSong?.composer ?? '');
    setLabelLyricist(currentSong?.lyricist ?? '');
    setLabelNewTag('');
  }, [currentSong?.id, currentSong?.composer, currentSong?.lyricist]);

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

  const handleQuickSaveCredits = useCallback(async () => {
    if (!currentSong) return;
    const nextComposer = labelComposer.trim();
    const nextLyricist = labelLyricist.trim();
    if (
      nextComposer === (currentSong.composer ?? '') &&
      nextLyricist === (currentSong.lyricist ?? '')
    ) {
      return;
    }
    const { composer: _oldC, lyricist: _oldL, ...rest } = currentSong;
    const updated = SongSchema.parse({
      ...rest,
      ...(nextComposer ? { composer: nextComposer } : {}),
      ...(nextLyricist ? { lyricist: nextLyricist } : {}),
      updatedAt: Date.now(),
    });
    await putSong(updated);
    songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    onShowToast('Saved credits');
  }, [currentSong, labelComposer, labelLyricist, onShowToast]);

  const stepLabelTune = useCallback(
    async (dir: 1 | -1) => {
      // Flush unsaved Composer/Lyricist edits before navigating (iPadOS Safari tap doesn't blur inputs)
      await handleQuickSaveCredits();
      onStepTune(dir, labelSkipWithKey);
    },
    [handleQuickSaveCredits, onStepTune, labelSkipWithKey],
  );

  const handleQuickSetKey = useCallback(
    async (pc: MusicalKey['pitchClass'], quality: 'maj' | 'min', skipAutoAdvance = false) => {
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
      if (labelAutoAdvance && !skipAutoAdvance) {
        await stepLabelTune(1);
      }
    },
    [currentChart, onShowToast, labelAutoAdvance, stepLabelTune],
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
      if (!currentSong) return;
      const normalized = tag.trim().toLowerCase();
      if (!normalized) return;
      const exists = currentSong.tags.includes(normalized);
      const nextTags = exists
        ? currentSong.tags.filter((t) => t !== normalized)
        : [...currentSong.tags, normalized];
      const updated = SongSchema.parse({
        ...currentSong,
        tags: nextTags,
        updatedAt: Date.now(),
      });
      await putSong(updated);
      songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    },
    [currentSong],
  );

  const handleQuickAddTag = useCallback(async () => {
    const raw = labelNewTag.trim().toLowerCase();
    if (!raw || !currentSong) return;
    const additions = raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (additions.length === 0) return;
    const nextTags = Array.from(new Set([...currentSong.tags, ...additions]));
    const updated = SongSchema.parse({
      ...currentSong,
      tags: nextTags,
      updatedAt: Date.now(),
    });
    await putSong(updated);
    songsSignal.value = songsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    setLabelNewTag('');
  }, [labelNewTag, currentSong]);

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
                onInput={(e) => setLabelNewTag(e.currentTarget.value)}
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
              onInput={(e) => setLabelComposer(e.currentTarget.value)}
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
              onInput={(e) => setLabelLyricist(e.currentTarget.value)}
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
