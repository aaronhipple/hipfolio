import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  IconEraser,
  IconHighlighter,
  IconPencil,
  IconType,
  IconUndo,
} from '../../components/Icons';
import styles from '../StageReaderView.module.css';
import type { AnnotationTool } from './StageAnnotationLayer';
import { annotationColorPresets, normalizeAnnotationColor } from './stageAnnotationColors';

const tools: readonly {
  id: AnnotationTool;
  label: string;
  Icon: typeof IconPencil;
  hint?: string;
}[] = [
  { id: 'stroke', label: 'Pen', Icon: IconPencil },
  { id: 'highlight', label: 'Highlighter', Icon: IconHighlighter },
  { id: 'text', label: 'Text', Icon: IconType },
  { id: 'eraser', label: 'Eraser', Icon: IconEraser, hint: 'Tap a mark to erase it' },
];

export interface StageAnnotationTrayProps {
  tool: AnnotationTool;
  chooseTool: (tool: AnnotationTool) => void;
  color: string;
  chooseColor: (color: string) => void;
  hasTextDraft: boolean;
  hasTextSelection?: boolean;
  editSelectedText?: () => void;
  canUndo: boolean;
  undo: () => void;
}

export function StageAnnotationTray({
  tool,
  chooseTool,
  color,
  chooseColor,
  hasTextDraft,
  hasTextSelection,
  editSelectedText,
  canUndo,
  undo,
}: StageAnnotationTrayProps) {
  return (
    <div className={styles.annotationTray} data-interactive="true">
      <div
        className={styles.annotationTools}
        role="group"
        aria-label="Annotation tools"
        onKeyDown={(event) => {
          if (event.key !== 'Escape') event.stopPropagation();
        }}
      >
        {tools.map(({ id, label, Icon, hint }) => (
          <button
            key={id}
            type="button"
            className={`${styles.hudButton} ${styles.annotationToolButton}`}
            aria-pressed={tool === id}
            aria-description={hint}
            title={hint}
            onClick={() => chooseTool(id)}
          >
            <Icon size={20} />
            {label}
          </button>
        ))}
        <StageAnnotationColorControl {...{ color, chooseColor, hasTextDraft }} />
      </div>
      <div className={styles.annotationHistory} role="group" aria-label="Annotation edits">
        <button
          type="button"
          className={`${styles.hudButton} ${styles.annotationToolButton}`}
          data-unavailable={!hasTextSelection ? '' : undefined}
          onClick={editSelectedText}
          disabled={!editSelectedText}
        >
          <IconPencil size={20} />
          Edit
        </button>
        <button
          type="button"
          className={`${styles.hudButton} ${styles.annotationToolButton}`}
          data-annotation-undo=""
          onPointerDown={(event) => {
            if (hasTextDraft) event.preventDefault();
          }}
          onMouseDown={(event) => {
            if (hasTextDraft) event.preventDefault();
          }}
          onClick={undo}
          disabled={!canUndo}
        >
          <IconUndo size={20} />
          Undo
        </button>
      </div>
    </div>
  );
}

function StageAnnotationColorControl({
  color,
  chooseColor,
  hasTextDraft,
}: Pick<StageAnnotationTrayProps, 'color' | 'chooseColor' | 'hasTextDraft'>) {
  const [open, setOpen] = useState(false);
  const paletteId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const palette = useRef<HTMLDivElement>(null);
  const hex = useRef<HTMLInputElement>(null);
  const current = annotationColorPresets.find((preset) => preset.color === color);

  useLayoutEffect(() => {
    if (!open) return;
    const initial = palette.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    (initial ?? palette.current?.querySelector('button'))?.focus({ preventScroll: true });
  }, [open]);

  const close = () => {
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  };
  const apply = (value: string) => {
    chooseColor(value);
    close();
  };

  return (
    <div
      data-annotation-color-control=""
      onFocusOut={(event) => {
        const next = event.relatedTarget;
        if (open && !(next instanceof Node && event.currentTarget.contains(next))) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      onMouseDown={(event) => {
        // Safari may blur a text draft (or the open palette) before a button's click.
        if (
          (open || hasTextDraft) &&
          event.target instanceof Element &&
          !event.target.closest('input')
        ) {
          event.preventDefault();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`${styles.hudButton} ${styles.annotationToolButton}`}
        aria-expanded={open}
        aria-controls={open ? paletteId : undefined}
        aria-description={`Current color: ${current?.name ?? color}`}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <span className={styles.annotationColorChip} style={{ backgroundColor: color }} />
        Color
      </button>
      {open && (
        <>
          <div className={styles.annotationPaletteBackdrop} role="presentation" onClick={close} />
          <div
            ref={palette}
            id={paletteId}
            className={styles.annotationPalette}
            role="group"
            aria-label="Annotation color palette"
          >
            <div className={styles.annotationSwatches}>
              {annotationColorPresets.map((preset) => (
                <button
                  key={preset.color}
                  type="button"
                  className={`${styles.hudButton} ${styles.annotationToolButton}`}
                  aria-pressed={preset.color === color}
                  onClick={() => apply(preset.color)}
                >
                  <span
                    className={styles.annotationColorChip}
                    style={{ backgroundColor: preset.color }}
                  />
                  {preset.name}
                </button>
              ))}
            </div>
            <form
              className={styles.annotationCustomColor}
              onSubmit={(event) => {
                event.preventDefault();
                const value = normalizeAnnotationColor(hex.current?.value);
                if (value) apply(value);
              }}
            >
              <label>
                Custom hex
                <input
                  ref={hex}
                  type="text"
                  defaultValue={color}
                  pattern="#[0-9a-fA-F]{6}"
                  title="Enter # followed by six hex digits, e.g. #3a71be"
                  autoComplete="off"
                  spellcheck={false}
                  required
                />
              </label>
              <button type="submit" className={styles.hudButton}>
                Apply
              </button>
            </form>
          </div>
        </>
      )}
    </div>
  );
}
