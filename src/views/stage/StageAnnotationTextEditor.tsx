import type { JSX } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import styles from '../StageReaderView.module.css';
import { pageToClient } from './annotationGeometry';
import { surfaceCrop, type TextDraft } from './StageAnnotationLayer';
import { annotationTextBackground } from './stageAnnotationColors';

export function StageAnnotationTextEditor({
  draft,
  confirm,
  cancel,
}: {
  draft: TextDraft;
  confirm: (draft: TextDraft, text: string) => void;
  cancel: (draft: TextDraft) => void;
}): JSX.Element {
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const form = formRef.current;
    const viewport = form?.parentElement;
    const svg = draft.surface.svg;
    if (!form || !viewport) return;

    function place() {
      if (!form || !viewport || !svg.isConnected) return;
      const crop = surfaceCrop(svg);
      if (!crop) return;
      const bounds = viewport.getBoundingClientRect();
      const screen = window.visualViewport;
      // Keep the editor near its page anchor without clipping touch targets at a
      // pane edge, or under the virtual keyboard when the visual viewport shrinks.
      const left = Math.max(bounds.left, screen?.offsetLeft ?? 0);
      const top = Math.max(bounds.top, screen?.offsetTop ?? 0);
      const right = Math.min(
        bounds.right,
        screen ? screen.offsetLeft + screen.width : bounds.right,
      );
      const bottom = Math.min(
        bounds.bottom,
        screen ? screen.offsetTop + screen.height : bounds.bottom,
      );
      form.style.maxWidth = `${Math.max(0, right - left)}px`;
      const point = pageToClient(draft.point, svg.getBoundingClientRect(), crop);
      form.style.left = `${Math.max(left, Math.min(point.x, right - form.offsetWidth)) - bounds.left}px`;
      form.style.top = `${Math.max(top, Math.min(point.y, bottom - form.offsetHeight)) - bounds.top}px`;
    }

    // Done, Undo and the color controls can take focus without discarding the draft.
    function isEditControl(target: EventTarget | null) {
      return (
        target instanceof Element &&
        (form?.contains(target) ||
          target.closest('[data-annotation-undo], [data-annotation-color-control]'))
      );
    }
    function onFocusOut(event: FocusEvent) {
      if (isEditControl(event.target) && !isEditControl(event.relatedTarget)) cancel(draft);
    }

    place();
    inputRef.current?.focus({ preventScroll: true });
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : null;
    observer?.observe(viewport);
    observer?.observe(svg);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    window.addEventListener('scroll', place, true);
    window.addEventListener('focusout', onFocusOut, true);
    return () => {
      observer?.disconnect();
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('focusout', onFocusOut, true);
    };
  }, [draft, cancel]);

  return (
    <form
      ref={formRef}
      className={styles.annotationTextEditor}
      data-annotation-text-editor=""
      data-interactive="true"
      aria-label="Text annotation editor"
      onSubmit={(event) => {
        event.preventDefault();
        confirm(draft, inputRef.current?.value ?? '');
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') event.stopPropagation();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        aria-label="Annotation text"
        style={{ color: draft.color, backgroundColor: annotationTextBackground(draft.color) }}
      />
      <button
        type="submit"
        className={styles.hudButton}
        // Prevent focus loss before click even on browsers that don't report
        // the button in relatedTarget. Native click still submits the form.
        onPointerDown={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
      >
        Done
      </button>
    </form>
  );
}
