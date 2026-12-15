import { useEffect } from 'preact/hooks';

/**
 * Invokes `onEscape` when the user presses the Escape key anywhere in the window
 * while `enabled` is true. Ensures modal dialogs dismiss reliably even when focus
 * is inside an <input>, <textarea>, or non-backdrop child element.
 */
export function useEscapeKey(onEscape: () => void, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onEscape();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onEscape, enabled]);
}
