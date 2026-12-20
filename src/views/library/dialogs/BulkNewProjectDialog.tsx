import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { IconX } from '../../../components/Icons';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { ChartSchema } from '../../../model/schemas';
import type { Chart, Project } from '../../../model/types';
import { projectsSignal } from '../../../state/appState';
import { db, putProject } from '../../../storage/db';
import { withLibrary } from '../../../storage/libraryRepository';
import styles from '../../LibraryView.module.css';
import { PALETTE } from '../libraryConstants';

export interface BulkNewProjectDialogProps {
  open: boolean;
  selectedChartIds: Set<string>;
  onClose: () => void;
  onCompleted: () => void;
  showToast: (message: string) => void;
}

export function BulkNewProjectDialog({
  open,
  selectedChartIds,
  onClose,
  onCompleted,
  showToast,
}: BulkNewProjectDialogProps) {
  const projects = projectsSignal.value;
  const [bulkNewProjectName, setBulkNewProjectName] = useState('');
  const [isCreatingBulkProject, setIsCreatingBulkProject] = useState(false);
  const isCreatingBulkProjectRef = useRef(false);
  const bulkNewProjectInputRef = useRef<HTMLInputElement | null>(null);

  useEscapeKey(onClose, open);

  useLayoutEffect(() => {
    if (open) setBulkNewProjectName('');
  }, [open]);

  useEffect(() => {
    if (open) bulkNewProjectInputRef.current?.focus();
  }, [open]);

  const handleCreateProjectFromSelection = async () => {
    if (isCreatingBulkProjectRef.current || isCreatingBulkProject) return;
    const name = bulkNewProjectName.trim();
    if (!name || selectedChartIds.size === 0) return;
    isCreatingBulkProjectRef.current = true;
    setIsCreatingBulkProject(true);
    try {
      const color = PALETTE[projects.length % PALETTE.length];
      const newProj: Project = {
        id: crypto.randomUUID(),
        name,
        color,
        updatedAt: Date.now(),
      };
      const ids = Array.from(selectedChartIds);
      let updatedCount = 0;
      await withLibrary(db, 'rw', ['projects', 'charts'], async (tables) => {
        await putProject(newProj);
        const freshCharts = await tables.charts.bulkGet(ids);
        const now = Date.now();
        const chartsToUpdate: Chart[] = [];
        for (const chart of freshCharts) {
          if (chart && !chart.projectIds.includes(newProj.id)) {
            chartsToUpdate.push(
              ChartSchema.parse({
                ...chart,
                projectIds: [...chart.projectIds, newProj.id],
                updatedAt: now,
              }),
            );
          }
        }
        if (chartsToUpdate.length > 0) {
          await tables.charts.bulkPut(chartsToUpdate);
        }
        updatedCount = chartsToUpdate.length;
      });
      onClose();
      onCompleted();
      showToast(
        `Created "${name}" and assigned ${updatedCount} ${updatedCount === 1 ? 'chart' : 'charts'}`,
      );
    } finally {
      isCreatingBulkProjectRef.current = false;
      setIsCreatingBulkProject(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className={styles.mergeBackdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby="bulk-new-project-title"
      data-testid="bulk-new-project-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.mergeDialog} onClick={(e) => e.stopPropagation()}>
        <div className={styles.mergeHeader}>
          <h2 id="bulk-new-project-title" className={styles.mergeTitle}>
            New Project ({selectedChartIds.size} {selectedChartIds.size === 1 ? 'chart' : 'charts'})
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
            <span>Project Name</span>
            <input
              ref={bulkNewProjectInputRef}
              type="text"
              className={styles.inlineInput}
              data-testid="bulk-new-project-input"
              placeholder="e.g. Quartet Standards"
              value={bulkNewProjectName}
              onInput={(e) => setBulkNewProjectName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && bulkNewProjectName.trim() && !isCreatingBulkProject) {
                  void handleCreateProjectFromSelection();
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
            data-testid="bulk-new-project-create-btn"
            disabled={isCreatingBulkProject || !bulkNewProjectName.trim()}
            onClick={() => void handleCreateProjectFromSelection()}
          >
            {isCreatingBulkProject ? 'Creating…' : 'Create & Assign'}
          </button>
        </div>
      </div>
    </div>
  );
}
