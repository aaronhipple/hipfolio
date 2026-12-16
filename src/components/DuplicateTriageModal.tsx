import { useEffect, useMemo, useState } from 'preact/hooks';
import {
  type DuplicateCluster,
  findDuplicateSongClusters,
  loadDismissedDuplicateKeys,
  saveDismissedDuplicateKeys,
} from '../engine/duplicateDetector';
import { mergeSongs } from '../services/metadataService';
import { booksSignal, chartsSignal, songsSignal } from '../state/appState';
import styles from './DuplicateTriageModal.module.css';
import { IconCheck, IconX } from './Icons';

export interface DuplicateTriageModalProps {
  open: boolean;
  onClose: () => void;
}

const PAGE_SIZE = 30;

export function DuplicateTriageModal({ open, onClose }: DuplicateTriageModalProps) {
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() =>
    loadDismissedDuplicateKeys(),
  );
  const [visibleCount, setVisibleCount] = useState<number>(PAGE_SIZE);
  const [uncheckedByCluster, setUncheckedByCluster] = useState<Record<string, Set<string>>>({});
  const [titleOverrides, setTitleOverrides] = useState<Record<string, string>>({});
  const [mergingClusterKey, setMergingClusterKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDismissedKeys(loadDismissedDuplicateKeys());
    setVisibleCount(PAGE_SIZE);
    setErrorMessage(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const songs = open ? songsSignal.value : [];
  const charts = open ? chartsSignal.value : [];
  const books = open ? booksSignal.value : [];

  const clusters = useMemo<DuplicateCluster[]>(() => {
    if (!open) return [];
    return findDuplicateSongClusters(songs, charts, books, dismissedKeys);
  }, [open, songs, charts, books, dismissedKeys]);

  if (!open) return null;

  const visibleClusters = clusters.slice(0, visibleCount);
  const remainingCount = clusters.length - visibleClusters.length;

  const toggleSongChecked = (dismissKey: string, songId: string) => {
    setUncheckedByCluster((prev) => {
      const nextSet = new Set(prev[dismissKey] ?? []);
      if (nextSet.has(songId)) {
        nextSet.delete(songId);
      } else {
        nextSet.add(songId);
      }
      return { ...prev, [dismissKey]: nextSet };
    });
  };

  const handleTitleChange = (dismissKey: string, value: string) => {
    setTitleOverrides((prev) => ({ ...prev, [dismissKey]: value }));
  };

  const handleMerge = async (cluster: DuplicateCluster) => {
    const unchecked = uncheckedByCluster[cluster.dismissKey];
    const checkedItems = cluster.items.filter((item) => !unchecked?.has(item.song.id));
    if (checkedItems.length < 2) return;

    const targetItem =
      checkedItems.find((item) => item.song.id === cluster.suggestedTargetSongId) ??
      checkedItems[0];
    const sourceSongIds = checkedItems
      .filter((item) => item.song.id !== targetItem.song.id)
      .map((item) => item.song.id);

    const rawTitle = titleOverrides[cluster.dismissKey] ?? cluster.suggestedTitle;
    const canonicalTitle = rawTitle.trim() || cluster.suggestedTitle;

    setErrorMessage(null);
    setMergingClusterKey(cluster.dismissKey);
    try {
      await mergeSongs(targetItem.song.id, sourceSongIds, { canonicalTitle });
      setUncheckedByCluster((prev) => {
        if (!(cluster.dismissKey in prev)) return prev;
        const next = { ...prev };
        delete next[cluster.dismissKey];
        return next;
      });
      setTitleOverrides((prev) => {
        if (!(cluster.dismissKey in prev)) return prev;
        const next = { ...prev };
        delete next[cluster.dismissKey];
        return next;
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to merge songs.');
    } finally {
      setMergingClusterKey(null);
    }
  };

  const handleKeepSeparate = (cluster: DuplicateCluster) => {
    const next = new Set(dismissedKeys);
    next.add(cluster.dismissKey);
    setDismissedKeys(next);
    saveDismissedDuplicateKeys(next);
  };

  const handleResetDismissed = () => {
    const empty = new Set<string>();
    setDismissedKeys(empty);
    saveDismissedDuplicateKeys(empty);
  };

  return (
    <div
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby="duplicate-triage-title"
      data-testid="duplicate-triage-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.dialog}>
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            <h2 id="duplicate-triage-title" className={styles.title}>
              Duplicate Triage
            </h2>
            <span className={styles.count} data-testid="duplicate-triage-count">
              {clusters.length} {clusters.length === 1 ? 'group' : 'groups'}
            </span>
          </div>

          <div className={styles.headerActions}>
            {dismissedKeys.size > 0 && (
              <button
                type="button"
                className={styles.resetButton}
                data-testid="reset-dismissed-btn"
                onClick={handleResetDismissed}
              >
                Reset Dismissed ({dismissedKeys.size})
              </button>
            )}
            <button
              type="button"
              className={styles.closeButton}
              data-testid="close-duplicate-triage-btn"
              onClick={onClose}
              aria-label="Close duplicate triage"
            >
              <IconX size={16} />
            </button>
          </div>
        </header>

        {errorMessage && (
          <div className={styles.errorBanner} role="alert">
            {errorMessage}
          </div>
        )}

        <div className={styles.body}>
          {clusters.length === 0 ? (
            <div className={styles.emptyState} data-testid="duplicate-triage-empty">
              No candidate duplicates found.
            </div>
          ) : (
            <>
              {visibleClusters.map((cluster) => {
                const unchecked = uncheckedByCluster[cluster.dismissKey];
                const checkedCount = cluster.items.reduce(
                  (acc, item) => acc + (unchecked?.has(item.song.id) ? 0 : 1),
                  0,
                );
                const canonicalTitleValue =
                  titleOverrides[cluster.dismissKey] ?? cluster.suggestedTitle;
                const isMerging = mergingClusterKey === cluster.dismissKey;
                const isBusy = mergingClusterKey !== null;

                return (
                  <section
                    key={cluster.dismissKey}
                    className={styles.cluster}
                    data-testid={`duplicate-cluster-${cluster.key}`}
                  >
                    {cluster.matchKind === 'similar' && (
                      <div className={styles.clusterMeta}>
                        <span
                          className={styles.similarBadge}
                          data-testid={`duplicate-similar-badge-${cluster.key}`}
                        >
                          Similar
                        </span>
                      </div>
                    )}
                    <div className={styles.songList}>
                      {cluster.items.map((item) => {
                        const isChecked = !unchecked?.has(item.song.id);
                        return (
                          <label
                            key={item.song.id}
                            className={`${styles.songRow} ${isChecked ? '' : styles.songRowUnchecked}`}
                          >
                            <input
                              type="checkbox"
                              className={styles.checkbox}
                              checked={isChecked}
                              disabled={isBusy}
                              onChange={() => toggleSongChecked(cluster.dismissKey, item.song.id)}
                            />
                            <div className={styles.songInfo}>
                              <div className={styles.songPrimaryLine}>
                                <span className={styles.songTitle}>{item.song.title}</span>
                                {item.song.composer?.trim() && (
                                  <span className={styles.songComposer}>
                                    {item.song.composer.trim()}
                                  </span>
                                )}
                              </div>
                              <div className={styles.songSource} title={item.sourceSummary}>
                                {item.sourceSummary}
                              </div>
                            </div>
                            <span className={styles.songChartCount}>
                              {item.chartCount} {item.chartCount === 1 ? 'chart' : 'charts'}
                            </span>
                          </label>
                        );
                      })}
                    </div>

                    <div className={styles.clusterControls}>
                      <label
                        className={styles.canonicalLabel}
                        htmlFor={`canonical-${cluster.dismissKey}`}
                      >
                        Canonical Title
                      </label>
                      <input
                        id={`canonical-${cluster.dismissKey}`}
                        type="text"
                        className={styles.canonicalInput}
                        value={canonicalTitleValue}
                        disabled={isBusy}
                        onInput={(e) =>
                          handleTitleChange(
                            cluster.dismissKey,
                            (e.currentTarget as HTMLInputElement).value,
                          )
                        }
                      />

                      <div className={styles.actionGroup}>
                        <button
                          type="button"
                          className={styles.mergeButton}
                          data-testid={`merge-cluster-${cluster.key}`}
                          disabled={checkedCount < 2 || isBusy}
                          onClick={() => void handleMerge(cluster)}
                        >
                          <IconCheck size={14} />
                          <span>{isMerging ? 'Merging…' : 'Merge'}</span>
                        </button>
                        <button
                          type="button"
                          className={styles.keepSeparateButton}
                          data-testid={`dismiss-cluster-${cluster.key}`}
                          disabled={isBusy}
                          onClick={() => handleKeepSeparate(cluster)}
                        >
                          Keep Separate
                        </button>
                      </div>
                    </div>
                  </section>
                );
              })}

              {remainingCount > 0 && (
                <div className={styles.showMoreBar}>
                  <button
                    type="button"
                    className={styles.showMoreButton}
                    data-testid="duplicate-triage-show-more"
                    onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                  >
                    Show 30 More ({remainingCount} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
