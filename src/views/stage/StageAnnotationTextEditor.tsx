import type { JSX } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import styles from '../StageReaderView.module.css';
import { intersectInkBounds, pageToClient } from './annotationGeometry';
import {
  annotationFontSize,
  surfaceCrop,
  type TextDraft,
  visibleSurfaceBounds,
} from './StageAnnotationLayer';

const textSizes = [
  { label: 'Small', value: 0.02 },
  { label: 'Medium', value: annotationFontSize },
  { label: 'Large', value: 0.04 },
  { label: 'Extra large', value: 0.056 },
];

const pageShift = '--annotation-editor-shift';
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(n, high));

export function StageAnnotationTextEditor({
  draft,
  preview,
  confirm,
  cancel,
}: {
  draft: TextDraft;
  preview?: (draft: TextDraft, text: string, fontSize: number) => void;
  confirm: (draft: TextDraft, text: string, fontSize: number) => void;
  cancel: (draft: TextDraft) => void;
}): JSX.Element {
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const sizeRef = useRef<HTMLSelectElement>(null);
  const getSize = () => Number(sizeRef.current?.value) || draft.data.fontSize;
  const updatePreview = () => {
    preview?.(draft, inputRef.current?.value ?? '', getSize());
    schedulePlace.current?.();
  };
  const schedulePlace = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const form = formRef.current;
    const viewport = form?.parentElement;
    const svg = draft.surface.svg;
    const page = svg.closest<HTMLElement>(`.${styles.zoomPanWrapper}`);
    if (!form || !viewport || !page) return;

    let dx = 0;
    let dy = 0;
    let frame = 0;
    const screen = window.visualViewport;
    function place() {
      if (!form || !viewport || !page || !svg.isConnected) return;
      const crop = surfaceCrop(svg);
      if (!crop) return;
      const bounds = viewport.getBoundingClientRect();
      const screenBounds = {
        left: screen?.offsetLeft ?? 0,
        top: screen?.offsetTop ?? 0,
        right: screen ? screen.offsetLeft + screen.width : window.innerWidth,
        bottom: screen ? screen.offsetTop + screen.height : window.innerHeight,
      };
      const available = intersectInkBounds(bounds, screenBounds);
      // Exclude the moving page itself when measuring the pane's clip window.
      const pane = available && (visibleSurfaceBounds(svg, available, true) ?? available);
      const rect = svg.getBoundingClientRect();
      const anchor = pageToClient(draft.data, rect, crop);
      const ink = svg.querySelector('[data-annotation-text-preview] text');
      const label = ink?.getBoundingClientRect();
      const fontHeight =
        ((Number(sizeRef.current?.value) || draft.data.fontSize) * rect.height) / crop.height;
      // Subtract our previous translation; never accumulate displacement or
      // use the shifted position as a new saved anchor.
      const labelTop = (label?.height ? label.top : anchor.y - fontHeight) - dy;
      const labelBottom = (label?.height ? label.bottom : anchor.y) - dy;
      const x = anchor.x - dx;
      const gap = 8;
      const height = labelBottom - labelTop;
      const left = Math.max(bounds.left, screenBounds.left);
      const right = Math.min(bounds.right, screenBounds.right);
      form.style.maxWidth = `${Math.max(0, right - left)}px`;
      const paneHeight = pane ? pane.bottom - pane.top : 0;
      form.removeAttribute('data-editor-compact');
      if (paneHeight < form.offsetHeight + height + gap) form.dataset.editorCompact = '';
      const editorHeight = form.offsetHeight;
      if (!available || !pane || paneHeight < editorHeight + height + gap) {
        // The keyboard can leave only a sliver of score below the HUD. In
        // that case pin the whole row to the visual screen over Stage chrome
        // instead of translating the page into a gap that doesn't exist.
        form.dataset.editorDocked = '';
        dx = dy = 0;
        page.style.removeProperty(pageShift);
        const top = clamp(bounds.top, screenBounds.top, screenBounds.bottom - editorHeight);
        form.style.top = `${top - bounds.top}px`;
        form.style.left = `${clamp(x, left, right - form.offsetWidth) - bounds.left}px`;
        return;
      }
      form.removeAttribute('data-editor-docked');
      const above = labelTop - gap - editorHeight;
      const below = labelBottom + gap;
      const lastTop = available.bottom - editorHeight;
      // Prefer the unshifted page. If the keyboard leaves no gap on either
      // side, move the canvas and the SVG together, never just the ink.
      const minAbove = Math.max(pane.top, available.top + editorHeight + gap);
      const maxAbove = pane.bottom - height;
      const maxBelow = Math.min(pane.bottom - height, lastTop - gap - height);
      const aboveShift = clamp(labelTop, minAbove, maxAbove) - labelTop;
      const belowShift = clamp(labelTop, pane.top, maxBelow) - labelTop;
      const preferAbove =
        minAbove <= maxAbove &&
        (pane.top > maxBelow || Math.abs(aboveShift) < Math.abs(belowShift));
      const nextY = preferAbove ? aboveShift : belowShift;
      const nextX =
        x < pane.left || x >= pane.right ? clamp(x, pane.left + gap, pane.right - gap) - x : 0;
      if (nextX !== dx || nextY !== dy) {
        dx = nextX;
        dy = nextY;
        if (dx || dy) page.style.setProperty(pageShift, `${dx}px ${dy}px`);
        else page.style.removeProperty(pageShift);
      }
      form.style.left = `${clamp(x + dx, available.left, available.right - form.offsetWidth) - bounds.left}px`;
      form.style.top = `${clamp((preferAbove ? above : below) + dy, available.top, lastTop) - bounds.top}px`;
    }
    function schedule() {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          place();
        });
    }
    schedulePlace.current = schedule;

    // Preserve the draft when its own actions or the tray's draft-aware
    // controls take focus, but not when focus otherwise leaves the editor.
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
    const input = inputRef.current;
    if (sizeRef.current) sizeRef.current.value = String(draft.data.fontSize);
    if (input) {
      input.value = draft.data.text;
      input.focus({ preventScroll: true });
    }
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    observer?.observe(viewport);
    observer?.observe(svg);
    let transform = page.style.transform;
    const zoomObserver = new MutationObserver(() => {
      if (page.style.transform === transform) return;
      transform = page.style.transform;
      schedule();
    });
    zoomObserver.observe(page, { attributes: true, attributeFilter: ['style'] });
    screen?.addEventListener('resize', schedule);
    screen?.addEventListener('scroll', schedule);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('focusout', onFocusOut, true);
    return () => {
      schedulePlace.current = null;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      zoomObserver.disconnect();
      page.style.removeProperty(pageShift);
      screen?.removeEventListener('resize', schedule);
      screen?.removeEventListener('scroll', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('focusout', onFocusOut, true);
    };
  }, [draft, cancel]);

  const retainFocus = (event: Event) => event.preventDefault();
  return (
    <form
      ref={formRef}
      className={styles.annotationTextEditor}
      data-annotation-text-editor=""
      data-interactive="true"
      aria-label="Text annotation editor"
      onSubmit={(event) => {
        event.preventDefault();
        confirm(draft, inputRef.current?.value ?? '', getSize());
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') event.stopPropagation();
      }}
    >
      <input
        ref={inputRef}
        type="text"
        aria-label="Annotation text"
        defaultValue={draft.data.text}
        onInput={updatePreview}
      />
      <select ref={sizeRef} aria-label="Text size" onChange={updatePreview}>
        {!textSizes.some(({ value }) => value === draft.data.fontSize) && (
          <option value={draft.data.fontSize}>Original</option>
        )}
        {textSizes.map(({ label, value }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <button
        type="submit"
        className={styles.hudButton}
        // Safari may not report a button in relatedTarget before the click.
        onPointerDown={retainFocus}
        onMouseDown={retainFocus}
      >
        Done
      </button>
      <button
        type="button"
        className={styles.hudButton}
        onPointerDown={retainFocus}
        onMouseDown={retainFocus}
        onClick={() => cancel(draft)}
      >
        Cancel
      </button>
    </form>
  );
}
