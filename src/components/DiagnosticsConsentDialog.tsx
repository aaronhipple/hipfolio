import type { JSX } from 'preact';
import { useCallback, useEffect, useId, useRef } from 'preact/hooks';
import styles from './DiagnosticsConsentDialog.module.css';

export interface DiagnosticsConsentDialogProps {
  /** The control that opened the dialog, used to restore focus on every close path. */
  opener?: HTMLElement | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function focusOpener(opener: HTMLElement | null): void {
  if (opener?.isConnected) opener.focus();
}

/**
 * The single consent prompt used by every diagnostics enabling control.
 * A native modal dialog keeps this prompt above onboarding/import dialogs and
 * supplies the browser's focus trap and inert background behavior.
 */
export function DiagnosticsConsentDialog({
  opener = null,
  busy = false,
  onConfirm,
  onCancel,
}: DiagnosticsConsentDialogProps): JSX.Element {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const initialOpenerRef = useRef<HTMLElement | null>(opener);
  const onCancelRef = useRef(onCancel);
  const busyRef = useRef(busy);
  const nativeModalRef = useRef(false);
  const expectedCloseRef = useRef(false);
  onCancelRef.current = onCancel;
  busyRef.current = busy;

  const restoreOpenerFocus = useCallback(() => {
    focusOpener(openerRef.current);
  }, []);

  const closeDialog = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog) {
      // Closing because the parent accepted/cancelled is not a new cancel
      // request when the browser subsequently emits its close event.
      expectedCloseRef.current = true;
      if (dialog.open) {
        if (nativeModalRef.current && typeof dialog.close === 'function') dialog.close();
        else dialog.removeAttribute('open');
      }
    }
    restoreOpenerFocus();
  }, [restoreOpenerFocus]);

  const cancel = useCallback(() => {
    if (busyRef.current) return;
    closeDialog();
    onCancelRef.current();
  }, [closeDialog]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;

    openerRef.current =
      initialOpenerRef.current ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    expectedCloseRef.current = false;
    try {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
        nativeModalRef.current = true;
      } else {
        // Older/test DOMs may not implement showModal. Keep the prompt usable
        // there; current browsers take the native top-layer path above.
        dialog.setAttribute('open', '');
        nativeModalRef.current = false;
      }
    } catch {
      dialog.setAttribute('open', '');
      nativeModalRef.current = false;
    }
    confirmRef.current?.focus();

    // Onboarding and other parent dialogs also listen for Escape on window.
    // Capture and stop it here so only this consent prompt is dismissed.
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
      closeDialog();
    };
  }, [cancel, closeDialog]);

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      // Also handle DOMs which do not synthesize the native cancel event.
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (event.key !== 'Tab' || nativeModalRef.current) return;

    // Minimal focus trap for the non-native fallback. Native showModal()
    // handles this itself in supported browsers.
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled)'),
    ).filter((element) => element.tabIndex !== -1);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onKeyDown={handleKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (expectedCloseRef.current) {
          expectedCloseRef.current = false;
          return;
        }
        // A caller can close the native dialog directly. Treat that exactly
        // like cancellation and do not leave the parent thinking it is open.
        restoreOpenerFocus();
        onCancelRef.current();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        event.stopPropagation();
        cancel();
      }}
    >
      <div className={styles.content}>
        <h2 id={titleId} className={styles.title}>
          Enable diagnostic recording
        </h2>
        <div id={descriptionId} className={styles.description}>
          <p>
            Recording is off by default, applies to this tab only, and ends on reload; it never
            restarts automatically. Reports include app error and transfer phases and error codes,
            not song titles or PDF bytes.
          </p>
          <p>
            Reports may contain personally identifiable information (URLs, file paths). For an OPFS
            restore write failure, this same opt-in also captures a bounded original OPFS error
            message, input backup and manifest PDF filenames, write state, and associated stack
            frames. Those filenames, OPFS messages, and stacks can contain personally identifiable
            information. There is no secondary opt-in.
          </p>
          <p>
            Review the report before sharing it. Ordinary stack frames are memory-only. The specific
            OPFS failure details, including filenames, OPFS error messages, and associated stacks as
            space allows, are included in the manually reviewable report and can remain on this
            device in the bounded last-failure checkpoint when persistence is available.
          </p>
          <p>
            Nothing is uploaded. Use Review report to copy or save a report manually. When
            supported, a small checkpoint stays on this device after closing or reloading so you can
            review the last recorded failure or phase. Recording and retained reports expire within
            24 hours of enabling.
          </p>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.cancelButton} disabled={busy} onClick={cancel}>
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={styles.confirmButton}
            disabled={busy}
            onClick={onConfirm}
          >
            Enable recording
          </button>
        </div>
      </div>
    </dialog>
  );
}
