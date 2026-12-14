import { useMemo, useState } from 'preact/hooks';
import { parseMusicalKey } from '../engine/transposition';
import type { Song } from '../model/types';
import {
  splitChartToNewSong,
  updateChartMetadata,
  updateSongMetadata,
} from '../services/metadataService';
import { chartsSignal, songsSignal } from '../state/appState';
import styles from './MetadataModal.module.css';

export interface MetadataModalProps {
  open: boolean;
  songId: string | null;
  chartId: string | null;
  onClose: () => void;
}

interface MetadataDialogProps {
  songId: string | null;
  chartId: string | null;
  onClose: () => void;
}

function MetadataDialog({ songId, chartId, onClose }: MetadataDialogProps) {
  const songs = songsSignal.value;
  const charts = chartsSignal.value;

  // Resolve target chart & song
  const currentChart = useMemo(() => {
    if (!chartId) return null;
    return charts.find((c) => c.id === chartId) ?? null;
  }, [chartId, charts]);

  const effectiveSongId = songId ?? currentChart?.songId ?? null;

  const currentSong = useMemo(() => {
    if (!effectiveSongId) return null;
    return songs.find((s) => s.id === effectiveSongId) ?? null;
  }, [effectiveSongId, songs]);

  const songCharts = useMemo(() => {
    if (!effectiveSongId) return [];
    return charts.filter((c) => c.songId === effectiveSongId);
  }, [effectiveSongId, charts]);

  // Song form state
  const [title, setTitle] = useState(currentSong?.title ?? '');
  const [composer, setComposer] = useState(currentSong?.composer ?? '');
  const [lyricist, setLyricist] = useState(currentSong?.lyricist ?? '');
  const [year, setYear] = useState(currentSong?.year !== undefined ? String(currentSong.year) : '');
  const [copyrightStatus, setCopyrightStatus] = useState<
    'auto' | 'public-domain' | 'copyrighted' | 'unknown'
  >(currentSong?.copyrightStatus ?? 'auto');
  const [tags, setTags] = useState((currentSong?.tags ?? []).join(', '));

  // Chart form state
  const [chartLabel, setChartLabel] = useState(currentChart?.label ?? '');
  const [chartKey, setChartKey] = useState(currentChart?.key?.display ?? '');
  const [chartPageCount, setChartPageCount] = useState(String(currentChart?.pageCount ?? 1));

  // UI state
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const parsedKey = chartKey.trim() ? parseMusicalKey(chartKey.trim()) : null;
  const hasKeyInput = chartKey.trim().length > 0;
  const canSplitChart = Boolean(chartId && currentChart && songCharts.length >= 2);

  const handleSplitChart = async () => {
    if (!chartId || !currentChart) return;
    const initialTitle = currentChart.label || currentSong?.title || 'Split Song';
    const promptFn = typeof window !== 'undefined' ? window.prompt : undefined;
    const newTitle = promptFn
      ? promptFn('Enter title for the new song created from this edition:', initialTitle)
      : null;
    if (!newTitle?.trim()) return;

    try {
      setIsSaving(true);
      setError(null);
      await splitChartToNewSong(chartId, newTitle.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to split chart to new song');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setError(null);

    const trimmedTitle = title.trim();
    if (effectiveSongId && !trimmedTitle) {
      setError('Song title cannot be empty');
      return;
    }

    try {
      setIsSaving(true);

      if (effectiveSongId) {
        const parsedYear = year.trim() ? parseInt(year.trim(), 10) : undefined;
        const parsedTags = tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);

        const status =
          copyrightStatus === 'auto'
            ? undefined
            : (copyrightStatus as NonNullable<Song['copyrightStatus']>);

        await updateSongMetadata(effectiveSongId, {
          title: trimmedTitle,
          composer: composer.trim() || undefined,
          lyricist: lyricist.trim() || undefined,
          year: Number.isNaN(parsedYear) ? undefined : parsedYear,
          copyrightStatus: status,
          tags: parsedTags,
        });
      }

      if (chartId && currentChart) {
        const pages = Math.max(1, parseInt(chartPageCount.trim(), 10) || 1);
        await updateChartMetadata(chartId, {
          label: chartLabel.trim() || undefined,
          key: parsedKey ?? undefined,
          pageCount: pages,
        });
      }

      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save metadata');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      tabIndex={-1}
      data-testid="metadata-modal"
    >
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <header className={styles.header}>
          <h2 id="modal-title" className={styles.title}>
            {chartId && currentChart ? 'Edit Song & Edition' : 'Edit Song Metadata'}
          </h2>
          <button
            type="button"
            className={styles.closeButton}
            onClick={onClose}
            aria-label="Close dialog"
          >
            &times;
          </button>
        </header>

        <form onSubmit={handleSubmit} className={styles.content}>
          {error && <div className={styles.errorMessage}>{error}</div>}

          {/* Song Metadata Section */}
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>Song Information</h3>

            <div className={styles.field}>
              <label htmlFor="meta-title" className={styles.label}>
                Title *
              </label>
              <input
                id="meta-title"
                data-testid="metadata-title-input"
                type="text"
                className={styles.input}
                value={title}
                onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
                onChange={(e) => setTitle((e.target as HTMLInputElement).value)}
                required
              />
            </div>

            <div className={styles.fieldRow}>
              <div className={styles.field}>
                <label htmlFor="meta-composer" className={styles.label}>
                  Composer
                </label>
                <input
                  id="meta-composer"
                  data-testid="metadata-composer-input"
                  type="text"
                  className={styles.input}
                  placeholder="e.g. Duke Ellington"
                  value={composer}
                  onInput={(e) => setComposer((e.target as HTMLInputElement).value)}
                />
              </div>

              <div className={styles.field}>
                <label htmlFor="meta-lyricist" className={styles.label}>
                  Lyricist
                </label>
                <input
                  id="meta-lyricist"
                  data-testid="metadata-lyricist-input"
                  type="text"
                  className={styles.input}
                  placeholder="e.g. Billy Strayhorn"
                  value={lyricist}
                  onInput={(e) => setLyricist((e.target as HTMLInputElement).value)}
                />
              </div>
            </div>

            <div className={styles.fieldRow}>
              <div className={styles.field}>
                <label htmlFor="meta-year" className={styles.label}>
                  Year Published
                </label>
                <input
                  id="meta-year"
                  data-testid="metadata-year-input"
                  type="number"
                  className={styles.input}
                  placeholder="e.g. 1930"
                  value={year}
                  onInput={(e) => setYear((e.target as HTMLInputElement).value)}
                />
              </div>

              <div className={styles.field}>
                <label htmlFor="meta-copyright" className={styles.label}>
                  Copyright Status
                </label>
                <select
                  id="meta-copyright"
                  data-testid="metadata-copyright-select"
                  className={styles.select}
                  value={copyrightStatus}
                  onChange={(e) =>
                    setCopyrightStatus(
                      (e.target as HTMLSelectElement).value as
                        | 'auto'
                        | 'public-domain'
                        | 'copyrighted'
                        | 'unknown',
                    )
                  }
                >
                  <option value="auto">Auto (Based on year &lt;= 95 yrs)</option>
                  <option value="public-domain">Public Domain</option>
                  <option value="copyrighted">Copyrighted</option>
                  <option value="unknown">Unknown</option>
                </select>
              </div>
            </div>

            <div className={styles.field}>
              <label htmlFor="meta-tags" className={styles.label}>
                Tags (comma separated)
              </label>
              <input
                id="meta-tags"
                data-testid="metadata-tags-input"
                type="text"
                className={styles.input}
                placeholder="ballad, jazz standard, broadway"
                value={tags}
                onInput={(e) => setTags((e.target as HTMLInputElement).value)}
              />
            </div>
          </section>

          {/* Chart Metadata Section (if chartId provided) */}
          {chartId && currentChart && (
            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>Edition / Chart</h3>

              <div className={styles.field}>
                <label htmlFor="meta-chart-label" className={styles.label}>
                  Edition Label / Source
                </label>
                <input
                  id="meta-chart-label"
                  data-testid="metadata-chart-label-input"
                  type="text"
                  className={styles.input}
                  placeholder="e.g. Real Book 1, Bb Lead Sheet, Vocal arrangement"
                  value={chartLabel}
                  onInput={(e) => setChartLabel((e.target as HTMLInputElement).value)}
                />
              </div>

              <div className={styles.fieldRow}>
                <div className={styles.field}>
                  <label htmlFor="meta-chart-key" className={styles.label}>
                    Musical Key
                  </label>
                  <input
                    id="meta-chart-key"
                    data-testid="metadata-chart-key-input"
                    type="text"
                    className={styles.input}
                    placeholder="e.g. Eb, C#m, F"
                    value={chartKey}
                    onInput={(e) => setChartKey((e.target as HTMLInputElement).value)}
                    onChange={(e) => setChartKey((e.target as HTMLInputElement).value)}
                  />
                  {hasKeyInput && (
                    <span
                      className={`${styles.hint} ${parsedKey ? styles.hintSuccess : styles.hintWarning}`}
                    >
                      {parsedKey
                        ? `Parsed: ${parsedKey.display} (${parsedKey.quality})`
                        : 'Key not recognized'}
                    </span>
                  )}
                </div>

                <div className={styles.field}>
                  <label htmlFor="meta-chart-pages" className={styles.label}>
                    Page Count
                  </label>
                  <input
                    id="meta-chart-pages"
                    data-testid="metadata-chart-pages-input"
                    type="number"
                    min="1"
                    className={styles.input}
                    value={chartPageCount}
                    onInput={(e) => setChartPageCount((e.target as HTMLInputElement).value)}
                  />
                </div>
              </div>

              {canSplitChart && (
                <div className={styles.splitActionContainer}>
                  <button
                    type="button"
                    data-testid="split-chart-btn"
                    className={styles.splitButton}
                    onClick={handleSplitChart}
                    disabled={isSaving}
                  >
                    ✂ Split Chart to Separate Song
                  </button>
                  <span className={styles.hint}>
                    This song has {songCharts.length} editions. You can move this edition into its
                    own standalone song.
                  </span>
                </div>
              )}
            </section>
          )}

          <div className={styles.footer}>
            <button
              type="button"
              data-testid="metadata-cancel-btn"
              className={styles.cancelBtn}
              onClick={onClose}
              disabled={isSaving}
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="metadata-save-btn"
              className={styles.saveBtn}
              disabled={isSaving}
            >
              {isSaving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function MetadataModal({ open, songId, chartId, onClose }: MetadataModalProps) {
  if (!open) {
    return null;
  }

  // Key the dialog by open-songId-chartId so it mounts fresh with exact props
  return (
    <MetadataDialog
      key={`${songId ?? ''}-${chartId ?? ''}`}
      songId={songId}
      chartId={chartId}
      onClose={onClose}
    />
  );
}
