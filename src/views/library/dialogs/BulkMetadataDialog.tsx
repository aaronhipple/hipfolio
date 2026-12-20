import { useLayoutEffect, useMemo, useState } from 'preact/hooks';
import { IconX } from '../../../components/Icons';
import { ChartSchema, SongSchema } from '../../../model/schemas';
import type { Chart, InstrumentTransposition, Song } from '../../../model/types';
import { chartsSignal, songsSignal } from '../../../state/appState';
import { db } from '../../../storage/db';
import { withLibrary } from '../../../storage/libraryRepository';
import styles from '../../LibraryView.module.css';
import { QUICK_BULK_TAGS } from '../libraryConstants';

export interface BulkMetadataDialogProps {
  open: boolean;
  selectedChartIds: Set<string>;
  selectedDistinctSongIds: readonly string[];
  onClose: () => void;
  onCompleted: () => void;
  showToast: (message: string) => void;
}

export function BulkMetadataDialog({
  open,
  selectedChartIds,
  selectedDistinctSongIds,
  onClose,
  onCompleted,
  showToast,
}: BulkMetadataDialogProps) {
  const songs = songsSignal.value;
  const [bulkComposer, setBulkComposer] = useState('');
  const [bulkLyricist, setBulkLyricist] = useState('');
  const [bulkAddTagsText, setBulkAddTagsText] = useState('');
  const [bulkSelectedTags, setBulkSelectedTags] = useState<Set<string>>(new Set());
  const [bulkWrittenFor, setBulkWrittenFor] = useState<'' | InstrumentTransposition>('');
  const [isSavingBulkMetadata, setIsSavingBulkMetadata] = useState(false);

  useLayoutEffect(() => {
    if (!open) return;
    setBulkComposer('');
    setBulkLyricist('');
    setBulkAddTagsText('');
    setBulkSelectedTags(new Set());
    setBulkWrittenFor('');
  }, [open]);

  const existingComposers = useMemo(() => {
    const set = new Set<string>();
    for (const song of songs) {
      const composer = song.composer?.trim();
      if (composer) set.add(composer);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [songs]);

  const existingLyricists = useMemo(() => {
    const set = new Set<string>();
    for (const song of songs) {
      const lyricist = song.lyricist?.trim();
      if (lyricist) set.add(lyricist);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [songs]);

  const handleToggleBulkTag = (tag: string) => {
    setBulkSelectedTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) {
        next.delete(tag);
      } else {
        next.add(tag);
      }
      return next;
    });
  };

  const handleSaveBulkMetadata = async () => {
    if (selectedChartIds.size === 0 || isSavingBulkMetadata) return;
    const composerVal = bulkComposer.trim();
    const lyricistVal = bulkLyricist.trim();
    const extraTags = bulkAddTagsText
      .split(',')
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean);
    const tagsToAdd = Array.from(new Set([...bulkSelectedTags, ...extraTags]));
    const hasSongEdits = Boolean(composerVal || lyricistVal || tagsToAdd.length > 0);
    const hasChartEdits = bulkWrittenFor !== '';

    if (!hasSongEdits && !hasChartEdits) {
      onClose();
      return;
    }

    setIsSavingBulkMetadata(true);
    try {
      const chartIds = Array.from(selectedChartIds);
      const songIds = Array.from(new Set(selectedDistinctSongIds));
      const now = Date.now();
      const updatedSongs: Song[] = [];
      const updatedCharts: Chart[] = [];

      await withLibrary(db, 'rw', ['songs', 'charts'], async (tables) => {
        if (hasSongEdits && songIds.length > 0) {
          const freshSongs = await tables.songs.bulkGet(songIds);
          for (const song of freshSongs) {
            if (!song) continue;
            const mergedTags =
              tagsToAdd.length > 0 ? Array.from(new Set([...song.tags, ...tagsToAdd])) : song.tags;
            const nextSong = SongSchema.parse({
              ...song,
              ...(composerVal ? { composer: composerVal } : {}),
              ...(lyricistVal ? { lyricist: lyricistVal } : {}),
              tags: mergedTags,
              updatedAt: now,
            });
            updatedSongs.push(nextSong);
          }
          if (updatedSongs.length > 0) {
            await tables.songs.bulkPut(updatedSongs);
          }
        }

        if (hasChartEdits) {
          const freshCharts = await tables.charts.bulkGet(chartIds);
          for (const chart of freshCharts) {
            if (!chart || chart.chordChart) continue;
            const nextChart = ChartSchema.parse({
              ...chart,
              writtenFor: bulkWrittenFor,
              updatedAt: now,
            });
            updatedCharts.push(nextChart);
          }
          if (updatedCharts.length > 0) {
            await tables.charts.bulkPut(updatedCharts);
          }
        }
      });

      if (updatedSongs.length > 0) {
        const songUpdatesMap = new Map(updatedSongs.map((song) => [song.id, song]));
        songsSignal.value = songsSignal.value.map((song) => songUpdatesMap.get(song.id) ?? song);
      }
      if (updatedCharts.length > 0) {
        const chartUpdatesMap = new Map(updatedCharts.map((chart) => [chart.id, chart]));
        chartsSignal.value = chartsSignal.value.map(
          (chart) => chartUpdatesMap.get(chart.id) ?? chart,
        );
      }

      if (updatedSongs.length === 0 && updatedCharts.length === 0) {
        showToast('No eligible items to update');
      } else if (updatedSongs.length > 0 && updatedCharts.length > 0) {
        showToast(
          `Updated ${updatedSongs.length} ${updatedSongs.length === 1 ? 'song' : 'songs'} and ${updatedCharts.length} ${updatedCharts.length === 1 ? 'chart' : 'charts'}`,
        );
      } else if (updatedSongs.length > 0) {
        showToast(
          `Updated metadata for ${updatedSongs.length} ${updatedSongs.length === 1 ? 'song' : 'songs'}`,
        );
      } else {
        showToast(
          `Updated metadata for ${updatedCharts.length} ${updatedCharts.length === 1 ? 'chart' : 'charts'}`,
        );
      }
      onClose();
      onCompleted();
    } catch (err) {
      console.error('Bulk metadata save failed:', err);
      showToast('Failed to save metadata changes');
    } finally {
      setIsSavingBulkMetadata(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className={styles.modalBackdrop}
      data-testid="bulk-metadata-modal"
      onClick={() => onClose()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <div
        className={styles.mergeDialog}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
      >
        <div className={styles.mergeHeader}>
          <h2 className={styles.mergeTitle}>
            Edit Metadata ({selectedDistinctSongIds.length}{' '}
            {selectedDistinctSongIds.length === 1 ? 'song' : 'songs'})
          </h2>
          <button
            type="button"
            className={styles.mergeCloseBtn}
            onClick={() => onClose()}
            aria-label="Close modal"
          >
            <IconX size={16} />
          </button>
        </div>
        <div className={styles.mergeBody}>
          <p className={styles.bulkMetaHint}>
            Only filled fields are applied. Blank fields leave existing values untouched.
          </p>

          <label className={styles.modalFieldLabel}>
            <span>Composer</span>
            <input
              type="text"
              list="bulk-composer-suggestions"
              className={styles.inlineInput}
              data-testid="bulk-composer-input"
              placeholder="Leave unchanged"
              value={bulkComposer}
              onInput={(e) => setBulkComposer(e.currentTarget.value)}
            />
            <datalist id="bulk-composer-suggestions">
              {existingComposers.map((composer) => (
                <option key={composer} value={composer} />
              ))}
            </datalist>
          </label>

          <label className={styles.modalFieldLabel}>
            <span>Lyricist</span>
            <input
              type="text"
              list="bulk-lyricist-suggestions"
              className={styles.inlineInput}
              data-testid="bulk-lyricist-input"
              placeholder="Leave unchanged"
              value={bulkLyricist}
              onInput={(e) => setBulkLyricist(e.currentTarget.value)}
            />
            <datalist id="bulk-lyricist-suggestions">
              {existingLyricists.map((lyricist) => (
                <option key={lyricist} value={lyricist} />
              ))}
            </datalist>
          </label>

          <div className={styles.modalFieldLabel}>
            <span>Add Tags (appends to existing)</span>
            <div className={styles.bulkTagChipRow}>
              {QUICK_BULK_TAGS.map((tag) => {
                const active = bulkSelectedTags.has(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    data-testid={`bulk-tag-chip-${tag}`}
                    aria-pressed={active}
                    className={`${styles.bulkTagChip} ${active ? styles.bulkTagChipActive : ''}`}
                    onClick={() => handleToggleBulkTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
            <input
              type="text"
              className={styles.inlineInput}
              data-testid="bulk-tags-input"
              placeholder="Extra tags (comma-separated, e.g. uptempo, horn-line)"
              value={bulkAddTagsText}
              onInput={(e) => setBulkAddTagsText(e.currentTarget.value)}
            />
          </div>

          <label className={styles.modalFieldLabel}>
            <span>Written For (PDF charts)</span>
            <select
              className={styles.bulkSelect}
              data-testid="bulk-written-for-select"
              value={bulkWrittenFor}
              onChange={(e) =>
                setBulkWrittenFor(e.currentTarget.value as '' | InstrumentTransposition)
              }
            >
              <option value="">Leave unchanged</option>
              <option value="C">C instruments</option>
              <option value="Bb">B♭ instruments</option>
              <option value="Eb">E♭ instruments</option>
              <option value="Bass">Bass clef</option>
            </select>
          </label>
        </div>
        <div className={styles.mergeFooter}>
          <button type="button" className={styles.mergeCancelBtn} onClick={() => onClose()}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.mergeConfirmBtn}
            data-testid="bulk-metadata-save-btn"
            disabled={
              isSavingBulkMetadata ||
              (!bulkComposer.trim() &&
                !bulkLyricist.trim() &&
                bulkSelectedTags.size === 0 &&
                !bulkAddTagsText.trim() &&
                bulkWrittenFor === '')
            }
            onClick={() => void handleSaveBulkMetadata()}
          >
            {isSavingBulkMetadata ? 'Saving…' : 'Apply to Selected'}
          </button>
        </div>
      </div>
    </div>
  );
}
