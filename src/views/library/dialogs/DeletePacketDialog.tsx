import { useState } from 'preact/hooks';
import { IconX } from '../../../components/Icons';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { deleteFlattenedPacketAtomically } from '../../../services/integrityService';
import { chartsSignal, pdfFilesSignal } from '../../../state/appState';
import styles from '../../LibraryView.module.css';

export interface DeletePacketDialogProps {
  pdfId: string | null;
  onClose: () => void;
  onDeleted: (pdfId: string) => void;
}

export function DeletePacketDialog({ pdfId, onClose, onDeleted }: DeletePacketDialogProps) {
  const pdfFiles = pdfFilesSignal.value;
  const charts = chartsSignal.value;
  const [isDeletingPacket, setIsDeletingPacket] = useState(false);
  const confirmDeletePacketPdf =
    pdfFiles.find((pdf) => pdf.id === pdfId && pdf.kind === 'flattened-setlist' && !pdf.bookId) ??
    null;
  const packetChartCount = confirmDeletePacketPdf
    ? charts.filter((chart) => !chart.bookId && chart.pdfId === pdfId).length
    : 0;

  useEscapeKey(onClose, pdfId !== null);

  const handleConfirmDeletePacket = async (id: string) => {
    if (isDeletingPacket) return;
    setIsDeletingPacket(true);
    try {
      await deleteFlattenedPacketAtomically(id);
      onDeleted(id);
      onClose();
    } finally {
      setIsDeletingPacket(false);
    }
  };

  if (!confirmDeletePacketPdf) return null;

  return (
    <div
      className={styles.mergeBackdrop}
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-packet-modal-title"
      data-testid="delete-packet-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.mergeDialog} onClick={(e) => e.stopPropagation()}>
        <div className={styles.mergeHeader}>
          <h2 id="delete-packet-modal-title" className={styles.mergeTitle}>
            Delete Setlist Packet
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
          <p className={styles.packetDeleteLead}>
            Permanently delete <strong>{confirmDeletePacketPdf.filename}</strong> and its{' '}
            <strong>{packetChartCount}</strong> exclusive{' '}
            {packetChartCount === 1 ? 'chart' : 'charts'}?
          </p>
          <p className={styles.bulkMetaHint}>
            The PDF file will be removed from local storage. Any songs that also appear in your
            books or other PDFs will remain untouched.
          </p>
        </div>
        <div className={styles.mergeFooter}>
          <button
            type="button"
            className={styles.mergeCancelBtn}
            data-testid="cancel-delete-packet-btn"
            onClick={() => onClose()}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.packetDeleteModalBtn}
            data-testid="confirm-delete-packet-btn"
            disabled={isDeletingPacket}
            onClick={() => void handleConfirmDeletePacket(confirmDeletePacketPdf.id)}
          >
            {isDeletingPacket ? 'Deleting…' : 'Delete Packet'}
          </button>
        </div>
      </div>
    </div>
  );
}
