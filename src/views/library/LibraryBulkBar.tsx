import { ChartSchema } from '../../model/schemas';
import type { Chart, Setlist } from '../../model/types';
import { deleteChartsAtomically } from '../../services/integrityService';
import { projectsSignal, setlistsSignal } from '../../state/appState';
import { db, putSetlist } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import styles from '../LibraryView.module.css';

export interface LibraryBulkBarProps {
  selectedChartIds: Set<string>;
  selectedDistinctSongIds: readonly string[];
  isMoreOpen: boolean;
  onMoreOpenChange: (open: boolean) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onOpenBulkMetadata: () => void;
  onOpenQuickLabel: () => void;
  onOpenMerge: () => void;
  onOpenDialog: (kind: 'bulkNewSetlist' | 'bulkNewProject') => void;
  onCompleted: () => void;
  showToast: (message: string) => void;
}

export function LibraryBulkBar({
  selectedChartIds,
  selectedDistinctSongIds,
  isMoreOpen,
  onMoreOpenChange,
  onSelectAll,
  onClearSelection,
  onOpenBulkMetadata,
  onOpenQuickLabel,
  onOpenMerge,
  onOpenDialog,
  onCompleted,
  showToast,
}: LibraryBulkBarProps) {
  const projects = projectsSignal.value;
  const setlists = setlistsSignal.value;

  const handleAddToSetlist = async (setlistId: string) => {
    if (!setlistId || selectedChartIds.size === 0) return;
    if (setlistId === '__new__') {
      onOpenDialog('bulkNewSetlist');
      return;
    }
    const targetSetlist = setlists.find((s) => s.id === setlistId);
    if (!targetSetlist) return;

    const newItems = Array.from(selectedChartIds).map((cid) => ({
      id: crypto.randomUUID(),
      kind: 'chart' as const,
      chartId: cid,
    }));

    const updated: Setlist = {
      ...targetSetlist,
      items: [...targetSetlist.items, ...newItems],
      updatedAt: Date.now(),
    };

    await putSetlist(updated);
    onCompleted();
    showToast(
      `Added ${newItems.length} ${newItems.length === 1 ? 'chart' : 'charts'} to ${targetSetlist.name}`,
    );
  };

  const handleAssignToProject = async (projId: string) => {
    if (!projId || selectedChartIds.size === 0) return;
    if (projId === '__new__') {
      onOpenDialog('bulkNewProject');
      return;
    }
    const ids = Array.from(selectedChartIds);
    await withLibrary(db, 'rw', ['charts'], async (tables) => {
      const freshCharts = await tables.charts.bulkGet(ids);
      const now = Date.now();
      const chartsToUpdate: Chart[] = [];
      for (const chart of freshCharts) {
        if (chart && !chart.projectIds.includes(projId)) {
          chartsToUpdate.push(
            ChartSchema.parse({
              ...chart,
              projectIds: [...chart.projectIds, projId],
              updatedAt: now,
            }),
          );
        }
      }
      if (chartsToUpdate.length > 0) {
        await tables.charts.bulkPut(chartsToUpdate);
      }
    });
    onCompleted();
  };

  const handleDeleteSelected = async () => {
    const count = selectedChartIds.size;
    if (count === 0) return;
    if (
      window.confirm(
        `Are you sure you want to delete ${count} selected chart${count === 1 ? '' : 's'}?`,
      )
    ) {
      await deleteChartsAtomically(Array.from(selectedChartIds));
      onCompleted();
    }
  };

  return (
    <div className={styles.bulkActionBar}>
      <div className={styles.bulkInfo}>
        <span className={styles.bulkCount}>{selectedChartIds.size} selected</span>
        <button type="button" className={styles.bulkTextBtn} onClick={onSelectAll}>
          Select All
        </button>
        <button type="button" className={styles.bulkTextBtn} onClick={onClearSelection}>
          Clear
        </button>
      </div>

      {/* Desktop inline bulk actions (> 960px) */}
      <div className={`${styles.bulkActions} ${styles.bulkActionsDesktop}`}>
        <button
          type="button"
          data-testid="bulk-edit-metadata-btn"
          className={styles.mergeBtn}
          onClick={onOpenBulkMetadata}
        >
          Edit…
        </button>

        <button
          type="button"
          data-testid="bulk-quick-label-btn"
          className={styles.mergeBtn}
          onClick={onOpenQuickLabel}
        >
          Label
        </button>

        {selectedDistinctSongIds.length >= 2 && (
          <button
            type="button"
            data-testid="merge-songs-btn"
            className={styles.mergeBtn}
            onClick={onOpenMerge}
          >
            Merge
          </button>
        )}

        <select
          className={styles.bulkSelect}
          aria-label="Add selected to Setlist"
          value=""
          onChange={(e) => {
            const val = e.currentTarget.value;
            e.currentTarget.value = '';
            void handleAddToSetlist(val);
          }}
        >
          <option value="" disabled>
            + Setlist…
          </option>
          <option value="__new__">+ New Setlist…</option>
          {setlists.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>

        <select
          className={styles.bulkSelect}
          aria-label="Assign selected to Project"
          data-testid="bulk-assign-project-select"
          value=""
          onChange={(e) => {
            const val = e.currentTarget.value;
            e.currentTarget.value = '';
            void handleAssignToProject(val);
          }}
        >
          <option value="" disabled>
            Project…
          </option>
          <option value="__new__">+ New Project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>

        <button type="button" className={styles.deleteBtn} onClick={handleDeleteSelected}>
          Delete
        </button>
      </div>

      {/* Mobile/tablet 4-slot + More menu (<= 960px, zero horizontal scroll!) */}
      <div className={styles.bulkActionsMobile}>
        <select
          className={styles.bulkMobileSelect}
          aria-label="Add selected to Setlist"
          value=""
          onChange={(e) => {
            const val = e.currentTarget.value;
            e.currentTarget.value = '';
            onMoreOpenChange(false);
            void handleAddToSetlist(val);
          }}
        >
          <option value="" disabled>
            + Setlist
          </option>
          <option value="__new__">+ New Setlist…</option>
          {setlists.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>

        <select
          className={styles.bulkMobileSelect}
          aria-label="Assign selected to Project"
          data-testid="bulk-mobile-assign-project-select"
          value=""
          onChange={(e) => {
            const val = e.currentTarget.value;
            e.currentTarget.value = '';
            onMoreOpenChange(false);
            void handleAssignToProject(val);
          }}
        >
          <option value="" disabled>
            Project
          </option>
          <option value="__new__">+ New Project…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>

        <button
          type="button"
          className={styles.bulkMobileBtn}
          onClick={() => {
            onMoreOpenChange(false);
            onOpenBulkMetadata();
          }}
        >
          Edit
        </button>

        <div className={styles.bulkMoreWrap}>
          <button
            type="button"
            className={`${styles.bulkMobileBtn} ${isMoreOpen ? styles.bulkMobileBtnActive : ''}`}
            data-testid="bulk-more-btn"
            aria-haspopup="menu"
            aria-expanded={isMoreOpen}
            onClick={() => onMoreOpenChange(!isMoreOpen)}
          >
            More
          </button>
          {isMoreOpen && (
            <>
              <div className={styles.bulkMoreBackdrop} onClick={() => onMoreOpenChange(false)} />
              <div className={styles.bulkMorePopover} role="menu" data-testid="bulk-more-menu">
                <button
                  type="button"
                  role="menuitem"
                  className={styles.bulkMoreItem}
                  onClick={() => {
                    onMoreOpenChange(false);
                    onOpenQuickLabel();
                  }}
                >
                  Quick Label in Stage
                </button>
                {selectedDistinctSongIds.length >= 2 && (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.bulkMoreItem}
                    onClick={() => {
                      onMoreOpenChange(false);
                      onOpenMerge();
                    }}
                  >
                    Merge into 1 Song
                  </button>
                )}
                <div className={styles.bulkMoreDivider} />
                <button
                  type="button"
                  role="menuitem"
                  className={`${styles.bulkMoreItem} ${styles.bulkMoreItemDanger}`}
                  onClick={() => {
                    onMoreOpenChange(false);
                    void handleDeleteSelected();
                  }}
                >
                  Delete Selected ({selectedChartIds.size})
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
