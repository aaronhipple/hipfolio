import { useMemo, useState } from 'preact/hooks';
import { IconX } from '../../../components/Icons';
import type { Song } from '../../../model/types';
import { mergeSongs } from '../../../services/metadataService';
import { chartsSignal, songsSignal } from '../../../state/appState';
import styles from '../../LibraryView.module.css';
import { pickBestTargetSong } from '../libraryModel';

export interface MergeSongsDialogProps {
  selectedDistinctSongIds: readonly string[];
  onClose: () => void;
  onRemoveSong: (songId: string) => void;
  onMerged: (survivingSongId: string) => void;
  showToast: (message: string) => void;
}

export function MergeSongsDialog({
  selectedDistinctSongIds,
  onClose,
  onRemoveSong,
  onMerged,
  showToast,
}: MergeSongsDialogProps) {
  const songs = songsSignal.value;
  const charts = chartsSignal.value;
  const selectedSongsForMerge = useMemo(() => {
    const songMap = new Map<string, Song>();
    for (const song of songs) songMap.set(song.id, song);
    const result: Song[] = [];
    for (const id of selectedDistinctSongIds) {
      const song = songMap.get(id);
      if (song) result.push(song);
    }
    return result;
  }, [selectedDistinctSongIds, songs]);
  const [mergeTargetSongId, setMergeTargetSongId] = useState<string | null>(
    () => pickBestTargetSong(selectedSongsForMerge)?.id ?? null,
  );
  const [mergeCanonicalTitle, setMergeCanonicalTitle] = useState(
    () => selectedSongsForMerge.find((song) => song.id === mergeTargetSongId)?.title ?? '',
  );
  const [isMerging, setIsMerging] = useState(false);

  const handleCloseMergeModal = () => {
    if (isMerging) return;
    onClose();
  };

  const handleRemoveSongFromMerge = (songIdToRemove: string) => {
    if (isMerging) return;
    onRemoveSong(songIdToRemove);

    const remainingSongs = selectedSongsForMerge.filter((s) => s.id !== songIdToRemove);
    if (remainingSongs.length < 2) {
      onClose();
    } else if (mergeTargetSongId === songIdToRemove) {
      const nextTarget = pickBestTargetSong(remainingSongs);
      setMergeTargetSongId(nextTarget.id);
      setMergeCanonicalTitle(nextTarget.title);
    }
  };

  const handleConfirmMerge = async () => {
    if (isMerging || selectedSongsForMerge.length < 2) return;
    const trimmedTitle = mergeCanonicalTitle.trim();
    if (!trimmedTitle) return;

    const targetId =
      mergeTargetSongId && selectedDistinctSongIds.includes(mergeTargetSongId)
        ? mergeTargetSongId
        : selectedSongsForMerge[0].id;
    const sourceIds = selectedDistinctSongIds.filter((id) => id !== targetId);
    const totalCount = selectedDistinctSongIds.length;

    setIsMerging(true);
    try {
      const result = await mergeSongs(targetId, sourceIds, { canonicalTitle: trimmedTitle });
      onClose();
      onMerged(result.survivingSong.id);
      showToast(`Merged ${totalCount} songs into "${result.survivingSong.title}"`);
    } finally {
      setIsMerging(false);
    }
  };

  return (
    <div
      className={styles.modalBackdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby="merge-songs-modal-title"
      data-testid="merge-songs-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleCloseMergeModal();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') handleCloseMergeModal();
      }}
    >
      <div className={styles.mergeDialog}>
        <header className={styles.mergeHeader}>
          <h2 id="merge-songs-modal-title" className={styles.mergeTitle}>
            Merge {selectedSongsForMerge.length} Songs
          </h2>
          <button
            type="button"
            className={styles.mergeCloseBtn}
            onClick={handleCloseMergeModal}
            aria-label="Close merge dialog"
          >
            &times;
          </button>
        </header>

        <div className={styles.mergeBody}>
          <p className={styles.mergeDescription}>
            Merging {selectedSongsForMerge.length} songs into one canonical song. All editions and
            setlist references will be preserved.
          </p>

          <div className={styles.mergeSongList} role="radiogroup" aria-label="Songs to merge">
            {selectedSongsForMerge.map((song) => {
              const isTarget = song.id === mergeTargetSongId;
              const editionCount = charts.filter((c) => c.songId === song.id).length;
              const details = [
                song.composer,
                song.year ? String(song.year) : undefined,
                `${editionCount} ${editionCount === 1 ? 'edition' : 'editions'}`,
              ]
                .filter(Boolean)
                .join(' · ');

              return (
                <div key={song.id} className={styles.mergeSongRow}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={isTarget}
                    className={`${styles.mergeSongOption} ${
                      isTarget ? styles.mergeSongOptionSelected : ''
                    }`}
                    onClick={() => {
                      setMergeTargetSongId(song.id);
                      setMergeCanonicalTitle(song.title);
                    }}
                  >
                    <span className={styles.mergeSongOptionTitle}>{song.title}</span>
                    {details && <span className={styles.mergeSongOptionMeta}>{details}</span>}
                  </button>
                  <button
                    type="button"
                    data-testid="merge-remove-song-btn"
                    className={styles.mergeRemoveBtn}
                    onClick={() => handleRemoveSongFromMerge(song.id)}
                    disabled={isMerging}
                    aria-label={`Remove ${song.title} from merge`}
                    title={`Remove ${song.title} from merge`}
                  >
                    <IconX size={12} />
                  </button>
                </div>
              );
            })}
          </div>

          <label className={styles.mergeField}>
            <span className={styles.mergeFieldLabel}>Canonical Song Title</span>
            <input
              type="text"
              data-testid="merge-canonical-title-input"
              className={styles.mergeTitleInput}
              value={mergeCanonicalTitle}
              onInput={(e) => setMergeCanonicalTitle(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleConfirmMerge();
                if (e.key === 'Escape') handleCloseMergeModal();
              }}
              placeholder="Enter canonical song title..."
            />
          </label>
        </div>

        <footer className={styles.mergeFooter}>
          <button
            type="button"
            data-testid="merge-cancel-btn"
            className={styles.mergeCancelBtn}
            onClick={handleCloseMergeModal}
            disabled={isMerging}
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="merge-confirm-btn"
            className={styles.mergeConfirmBtn}
            onClick={handleConfirmMerge}
            disabled={isMerging || !mergeCanonicalTitle.trim()}
          >
            {isMerging ? 'Merging...' : 'Merge Songs'}
          </button>
        </footer>
      </div>
    </div>
  );
}
