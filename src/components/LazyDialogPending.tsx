import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import styles from './LazyDialogPending.module.css';

/** Delay before showing the pending dialog status, avoiding flashes on fast loads. */
export const DIALOG_PENDING_DELAY_MS = 180;

export interface LazyDialogPendingProps {
  /** Accessible status text. */
  label?: string;
  /** Delay in milliseconds before the status becomes visible. */
  delayMs?: number;
}

/**
 * Unobtrusive, viewport-fixed pending status for lazily loaded dialogs.
 * The empty live region mounts immediately so assistive technology registers
 * it before content is inserted; the visible pill appears only after the delay.
 * It is not a dialog, has no focusable content, and does not block pointer input.
 */
export function LazyDialogPending({
  label = 'Loading…',
  delayMs = DIALOG_PENDING_DELAY_MS,
}: LazyDialogPendingProps): JSX.Element {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setVisible(true);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [delayMs]);

  return (
    <div
      className={visible ? `${styles.status} ${styles.visible}` : styles.status}
      role="status"
      aria-live="polite"
      data-testid="lazy-dialog-pending"
    >
      {visible ? label : ''}
    </div>
  );
}
