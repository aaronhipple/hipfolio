import { useState } from 'preact/hooks';
import { IconX } from '../../../components/Icons';
import type { Project } from '../../../model/types';
import { deleteProjectAtomically } from '../../../services/integrityService';
import { projectsSignal, selectedProjectId } from '../../../state/appState';
import { putProject } from '../../../storage/db';
import styles from '../../LibraryView.module.css';
import { PALETTE } from '../libraryConstants';

export interface EditProjectDialogProps {
  projectId: string;
  onClose: () => void;
  showToast: (message: string) => void;
}

export function EditProjectDialog({ projectId, onClose, showToast }: EditProjectDialogProps) {
  const [editingProject] = useState<Project | null>(
    () => projectsSignal.value.find((project) => project.id === projectId) ?? null,
  );
  const [editProjectName, setEditProjectName] = useState(editingProject?.name ?? '');
  const [editProjectColor, setEditProjectColor] = useState<string>(
    editingProject?.color ?? PALETTE[0],
  );

  const handleSaveEditProject = async () => {
    if (!editingProject) return;
    const trimmed = editProjectName.trim();
    if (!trimmed) return;
    const updated: Project = {
      ...editingProject,
      name: trimmed,
      color: editProjectColor,
      updatedAt: Date.now(),
    };
    await putProject(updated);
    onClose();
    showToast(`Updated project "${updated.name}"`);
  };

  const handleDeleteEditProject = async () => {
    if (!editingProject) return;
    if (
      !window.confirm(
        `Delete project "${editingProject.name}"? All charts, books, PDFs, and setlists will be kept in your library.`,
      )
    ) {
      return;
    }
    const deletedName = editingProject.name;
    const deletedId = editingProject.id;
    await deleteProjectAtomically(deletedId);
    if (selectedProjectId.value === deletedId) {
      selectedProjectId.value = null;
    }
    onClose();
    showToast(`Deleted project "${deletedName}"`);
  };

  if (!editingProject) return null;

  return (
    <div
      className={styles.modalBackdrop}
      data-testid="edit-project-modal"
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
          <h2 className={styles.mergeTitle}>Edit Project</h2>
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
          <label className={styles.modalFieldLabel}>
            <span>Project Name</span>
            <input
              type="text"
              className={styles.inlineInput}
              data-testid="edit-project-name-input"
              value={editProjectName}
              onInput={(e) => setEditProjectName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSaveEditProject();
              }}
            />
          </label>
          <div className={styles.modalFieldLabel}>
            <span>Color</span>
            <div className={styles.colorSwatchRow}>
              {PALETTE.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={`${styles.colorSwatch} ${editProjectColor === hex ? styles.colorSwatchActive : ''}`}
                  style={{ backgroundColor: hex }}
                  aria-label={`Select color ${hex}`}
                  aria-pressed={editProjectColor === hex}
                  onClick={() => setEditProjectColor(hex)}
                />
              ))}
            </div>
          </div>
        </div>
        <div className={styles.projectModalFooter}>
          <button
            type="button"
            className={styles.projectDeleteBtn}
            data-testid="delete-project-btn"
            onClick={() => void handleDeleteEditProject()}
          >
            Delete Project
          </button>
          <div className={styles.projectModalActions}>
            <button type="button" className={styles.mergeCancelBtn} onClick={() => onClose()}>
              Cancel
            </button>
            <button
              type="button"
              className={styles.mergeConfirmBtn}
              data-testid="save-project-btn"
              disabled={!editProjectName.trim()}
              onClick={() => void handleSaveEditProject()}
            >
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
