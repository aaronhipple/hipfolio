import { useState } from 'preact/hooks';
import { IconX } from '../../../components/Icons';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import type { Setlist } from '../../../model/types';
import { putSetlist } from '../../../storage/db';
import styles from '../../LibraryView.module.css';

export interface BulkNewSetlistDialogProps {
  selectedChartIds: Set<string>;
  currentProjectId: string | null;
  onClose: () => void;
  onCompleted: () => void;
  showToast: (message: string) => void;
}

export function BulkNewSetlistDialog({
  selectedChartIds,
  currentProjectId,
  onClose,
  onCompleted,
  showToast,
}: BulkNewSetlistDialogProps) {
  const [bulkNewSetlistName, setBulkNewSetlistName] = useState('');

  useEscapeKey(onClose);

  const handleCreateSetlistFromSelection = async () => {
    const name = bulkNewSetlistName.trim();
    if (!name || selectedChartIds.size === 0) return;
    const newItems = Array.from(selectedChartIds).map((cid) => ({
      id: crypto.randomUUID(),
      kind: 'chart' as const,
      chartId: cid,
    }));
    const newSetlist: Setlist = {
      id: crypto.randomUUID(),
      name,
      projectId: currentProjectId ?? undefined,
      items: newItems,
      updatedAt: Date.now(),
    };
    await putSetlist(newSetlist);
    onClose();
    onCompleted();
    showToast(
      `Created "${name}" with ${newItems.length} ${newItems.length === 1 ? 'chart' : 'charts'}`,
    );
  };

  return (
    <div
      className={styles.mergeBackdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby="bulk-new-setlist-title"
      data-testid="bulk-new-setlist-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.mergeDialog} onClick={(e) => e.stopPropagation()}>
        <div className={styles.mergeHeader}>
          <h2 id="bulk-new-setlist-title" className={styles.mergeTitle}>
            New Setlist ({selectedChartIds.size} {selectedChartIds.size === 1 ? 'chart' : 'charts'})
          </h2>
          <button
            type="button"
            className={styles.mergeCloseBtn}
            onClick={onClose}
            aria-label="Close modal"
          >
            <IconX size={16} />
          </button>
        </div>
        <div className={styles.mergeBody}>
          <label className={styles.modalFieldLabel}>
            <span>Setlist Name</span>
            <input
              type="text"
              className={styles.inlineInput}
              data-testid="bulk-new-setlist-input"
              placeholder="e.g. Friday Quartet"
              value={bulkNewSetlistName}
              onInput={(e) => setBulkNewSetlistName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && bulkNewSetlistName.trim()) {
                  void handleCreateSetlistFromSelection();
                }
              }}
            />
          </label>
        </div>
        <div className={styles.mergeFooter}>
          <button type="button" className={styles.mergeCancelBtn} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.mergeConfirmBtn}
            data-testid="bulk-new-setlist-create-btn"
            disabled={!bulkNewSetlistName.trim()}
            onClick={() => void handleCreateSetlistFromSelection()}
          >
            Create &amp; Add
          </button>
        </div>
      </div>
    </div>
  );
}
