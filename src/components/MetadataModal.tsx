import { useMemo, useState } from 'preact/hooks';
import { parseMusicalKey } from '../engine/transposition';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { Song } from '../model/types';
import {
  splitChartToNewSong,
  updateChartMetadata,
  updateSongMetadata,
} from '../services/metadataService';
import { chartsSignal, songsSignal } from '../state/appState';
import { IconScissors, IconX } from './Icons';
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
  useEscapeKey(onClose, true);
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

  const isChordChart = Boolean(currentChart?.chordChart);

  // Chart form state
  const [chartLabel, setChartLabel] = useState(currentChart?.label ?? '');
  const [chartKey, setChartKey] = useState(
    isChordChart
      ? (currentChart?.chordChart?.preferredKey?.display ?? '')
      : (currentChart?.key?.display ?? ''),
  );
  const [chartPageCount, setChartPageCount] = useState(String(currentChart?.pageCount ?? 1));

  // UI state
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isSplitExpanded, setIsSplitExpanded] = useState(false);
  const [splitTitle, setSplitTitle] = useState(currentChart?.label ?? '');

  const parsedKey = chartKey.trim() ? parseMusicalKey(chartKey.trim()) : null;
  const hasKeyInput = chartKey.trim().length > 0;
  const canSplitChart = Boolean(chartId && currentChart && songCharts.length >= 2);

  const handleConfirmSplitChart = async () => {
    if (!chartId || !currentChart) return;
    const trimmed = splitTitle.trim();
    if (!trimmed) {
      setError('New song title cannot be empty');
      return;
    }

    try {
      setIsSaving(true);
      setError(null);
      await splitChartToNewSong(chartId, trimmed);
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

    if (isChordChart && hasKeyInput && !parsedKey) {
      setError('Key not recognized');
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
        if (isChordChart) {
          await updateChartMetadata(chartId, {
            label: chartLabel.trim() || undefined,
            chordPreferredKey: parsedKey ?? null,
            pageCount: pages,
          });
        } else {
          await updateChartMetadata(chartId, {
            label: chartLabel.trim() || undefined,
            key: parsedKey ?? undefined,
            pageCount: pages,
          });
        }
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
            <IconX size={18} />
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
                    {isChordChart ? 'Default Key (Concert)' : 'Musical Key'}
                  </label>
                  <input
                    id="meta-chart-key"
                    data-testid="metadata-chart-key-input"
                    type="text"
                    className={styles.input}
                    placeholder={
                      isChordChart ? (currentChart.key?.display ?? 'Original') : 'e.g. Eb, C#m, F'
                    }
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
                  {isChordChart && (
                    <span className={styles.hint} data-testid="metadata-chord-original-key-hint">
                      {currentChart.key?.display
                        ? `Original imported key: ${currentChart.key.display}. Leave blank to use original.`
                        : 'Leave blank to use original imported key.'}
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
            </section>
          )}

          {/* Split Out of This Song Section (when chart belongs to a multi-chart song) */}
          {canSplitChart && currentChart && (
            <section className={styles.splitSection} data-testid="split-chart-section">
              <h3 className={styles.sectionTitle}>Split Out of This Song</h3>
              <span className={styles.hint}>
                This song has {songCharts.length} editions. Move this edition into its own separate
                song.
              </span>

              {!isSplitExpanded ? (
                <button
                  type="button"
                  data-testid="split-chart-btn"
                  className={styles.splitButton}
                  onClick={() => {
                    setSplitTitle(currentChart.label || '');
                    setIsSplitExpanded(true);
                  }}
                  disabled={isSaving}
                >
                  <IconScissors size={14} />
                  Split into Separate Song
                </button>
              ) : (
                <div className={styles.splitInlineBox}>
                  <div className={styles.field}>
                    <label htmlFor="meta-split-title" className={styles.label}>
                      New Song Title
                    </label>
                    <input
                      id="meta-split-title"
                      data-testid="split-chart-title-input"
                      type="text"
                      className={styles.input}
                      placeholder="Enter new song title..."
                      value={splitTitle}
                      onInput={(e) => setSplitTitle((e.target as HTMLInputElement).value)}
                      onChange={(e) => setSplitTitle((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleConfirmSplitChart();
                        }
                      }}
                    />
                  </div>
                  <div className={styles.splitInlineActions}>
                    <button
                      type="button"
                      className={styles.splitCancelBtn}
                      onClick={() => setIsSplitExpanded(false)}
                      disabled={isSaving}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      data-testid="split-chart-confirm-btn"
                      className={styles.splitConfirmBtn}
                      onClick={() => void handleConfirmSplitChart()}
                      disabled={isSaving || !splitTitle.trim()}
                    >
                      Split Song
                    </button>
                  </div>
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
