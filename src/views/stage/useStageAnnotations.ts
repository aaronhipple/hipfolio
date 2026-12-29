import { liveQuery } from 'dexie';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  isSameSupportedAnnotation,
  SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION,
} from '../../model/annotationPayloads';
import type { PageAnnotation } from '../../model/types';
import {
  addStageAnnotation,
  db,
  deleteStageAnnotation,
  deleteStageAnnotations,
  readResetEpoch,
  replaceStageTextAnnotation,
  restoreStageAnnotations,
} from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import { type Point, pageToClient, type Segment } from './annotationGeometry';
import {
  type AnnotationTool,
  annotationFontSize,
  getDrawingSurface,
  hitAnnotation,
  type LineDraft,
  lineStyles,
  pageMarkKey,
  pointOnSurface,
  type SupportedMark,
  supportedMarks,
  surfaceCrop,
  sweptAnnotationIds,
  type TextDraft,
  type TextMark,
  type TextPreview,
  textFitsSurface,
  visibleSurfaceBounds,
} from './StageAnnotationLayer';
import {
  normalizeAnnotationColor,
  readAnnotationColor,
  saveAnnotationColor,
} from './stageAnnotationColors';

type MarkVersion = { epoch: number; revision: number };
type StageMarks = ReadonlyMap<string, readonly SupportedMark[]> & { version?: MarkVersion };

export function useStageMarks(chartIds: string[]) {
  const key = JSON.stringify(chartIds);
  const [marks, setMarks] = useState<StageMarks>(() => new Map());
  useEffect(() => {
    const ids: string[] = JSON.parse(key);
    if (!ids.length) return;
    const sub = liveQuery(() =>
      withLibrary(
        db,
        'r',
        ['annotations'],
        async ({ annotations }, { revision }) => ({
          rows: await annotations.where('chartId').anyOf(ids).toArray(),
          version: { revision, epoch: await readResetEpoch() },
        }),
        [db.control],
      ),
    ).subscribe({
      next({ rows, version }) {
        const grouped = new Map<string, SupportedMark[]>();
        for (const mark of supportedMarks(rows)) {
          const page = pageMarkKey(mark.chartId, mark.pageIndex);
          const group = grouped.get(page) ?? [];
          group.push(mark);
          grouped.set(page, group);
        }
        setMarks(Object.assign(grouped, { version }));
      },
      error: (error) => console.error('Unable to read Stage annotations', error),
    });
    return () => sub.unsubscribe();
  }, [key]);
  return marks;
}

type HistoryEntry =
  | { kind: 'create'; record: PageAnnotation }
  | { kind: 'delete-group'; records: PageAnnotation[] }
  | { kind: 'update'; before: PageAnnotation; after: PageAnnotation };
function rebaseTextUndo(
  history: HistoryEntry[],
  previous: PageAnnotation,
  restored: PageAnnotation,
) {
  // Only the latest earlier write for this id can expect the restored row.
  // Do not legitimize stale history if a different revision was edited in between.
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.kind === 'delete-group') {
      if (entry.records.some(({ id }) => id === restored.id)) break;
      continue;
    }
    const expected = entry.kind === 'create' ? entry.record : entry.after;
    if (expected.id !== restored.id) continue;
    if (isSameSupportedAnnotation(expected, previous)) {
      if (entry.kind === 'create') entry.record = restored;
      else entry.after = restored;
    }
    break;
  }
}

type AnnotationSession = {
  key: string;
  epoch: Promise<number | null>;
  history: HistoryEntry[];
  pending: number;
};
type ErasePreview = { snapshots: readonly SupportedMark[]; committed?: MarkVersion };

function needsErasePreview({ committed }: ErasePreview, observed: MarkVersion | undefined) {
  return (
    !committed ||
    !observed ||
    observed.epoch < committed.epoch ||
    (observed.epoch === committed.epoch && observed.revision < committed.revision)
  );
}

function maskErasedMarks(
  marks: StageMarks,
  sweep: ReadonlySet<SupportedMark> | null,
  previews: readonly ErasePreview[],
): ReadonlyMap<string, readonly SupportedMark[]> {
  if (!sweep?.size && !previews.length) return marks;
  const hidden = new Map<string, Map<string, SupportedMark>>();
  function hide(snapshot: SupportedMark) {
    const key = pageMarkKey(snapshot.chartId, snapshot.pageIndex);
    const page = hidden.get(key) ?? new Map();
    page.set(snapshot.id, snapshot);
    hidden.set(key, page);
  }
  for (const preview of previews) {
    if (needsErasePreview(preview, marks.version)) preview.snapshots.forEach(hide);
  }
  sweep?.forEach(hide);
  if (!hidden.size) return marks;
  const filtered = new Map(marks);
  for (const [key, snapshots] of hidden) {
    const page = marks.get(key);
    if (!page) continue;
    filtered.set(
      key,
      page.filter((mark) => {
        const snapshot = snapshots.get(mark.id);
        return !snapshot || (snapshot !== mark && !isSameSupportedAnnotation(snapshot, mark));
      }),
    );
  }
  return filtered;
}

const controlSelector = '[data-interactive="true"], button, a, input, select, textarea';
const textEditorSelector = '[data-annotation-text-editor]';
const colorControlSelector = '[data-annotation-color-control]';
const textControlSelector = `${textEditorSelector}, [data-annotation-undo], ${colorControlSelector}`;
const eraserTapMargin = (pointerType: string) => (pointerType === 'mouse' ? 10 : 24);
const eraserSweepMargin = (pointerType: string) => (pointerType === 'mouse' ? 5 : 10);
const isLineTool = (tool: AnnotationTool): tool is LineDraft['tool'] =>
  tool === 'stroke' || tool === 'highlight';

function makeMark(
  { chartId, pageIndex }: TextDraft['surface'],
  kind: SupportedMark['kind'],
  data: SupportedMark['data'],
): PageAnnotation {
  return {
    id: crypto.randomUUID(),
    chartId,
    pageIndex,
    kind,
    payloadVersion: SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION,
    updatedAt: Date.now(),
    data,
  };
}
const clientPoint = (e: PointerEvent): Point => ({ x: e.clientX, y: e.clientY });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function movedTextData(
  { surface, first }: { surface: TextDraft['surface']; first: Point },
  mark: TextMark,
  point: Point,
): TextMark['data'] | null {
  const crop = surfaceCrop(surface.svg);
  const rect = surface.svg.getBoundingClientRect();
  if (!crop || !rect.width || !rect.height) return null;
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  // Move by the rendered delta, not the contact position: grabbing the middle
  // of a label should never snap its baseline/start to the pointer.
  const data = {
    ...mark.data,
    x: clamp(mark.data.x + ((point.x - first.x) / rect.width) * crop.width),
    y: clamp(mark.data.y + ((point.y - first.y) / rect.height) * crop.height),
  };
  return textFitsSurface(surface.svg, mark.id, data) ? data : null;
}

function newTextAnchor(svg: SVGSVGElement, point: Point) {
  const crop = surfaceCrop(svg);
  const rect = svg.getBoundingClientRect();
  const visible = visibleSurfaceBounds(svg, rect);
  if (!crop || !visible) return null;
  const ascent = (annotationFontSize * rect.height) / crop.height;
  const advance = ascent / 2;
  if (visible.bottom - visible.top < ascent || visible.right - visible.left < advance * 2)
    return null;
  const anchor = pageToClient(point, rect, crop);
  // Leave room above the baseline and on either side of the start (including
  // right-to-left text) before opening the editor at an edge tap.
  return pointOnSurface(svg, {
    x: Math.max(visible.left + advance, Math.min(anchor.x, visible.right - advance)),
    y: Math.max(visible.top + ascent, Math.min(anchor.y, visible.bottom)),
  });
}

// A single PointerEvent stream owns annotation-mode input. Keep it mounted
// through zoom, page changes, and Done, so an abandoned contact cannot re-arm.
export function useStageAnnotationGestures({
  stageRef,
  chartId,
  tuneScope,
  pageScope,
  marks,
  blocked,
  startPinch,
  onEditError,
}: {
  stageRef: { current: HTMLElement | null };
  chartId: string | null;
  tuneScope: string;
  pageScope: string;
  marks: StageMarks;
  blocked: boolean;
  startPinch: () => (ratio: number, delta: Point) => void;
  onEditError: (message: string) => void;
}) {
  const sessionKey = chartId ? JSON.stringify([chartId, tuneScope]) : null;
  const [activeSession, setActiveSession] = useState<AnnotationSession | null>(null);
  const sessionRef = useRef<AnnotationSession | null>(null);
  const editTail = useRef(Promise.resolve());
  const erasing = useRef(new Set<string>());
  const [sweepPreview, setSweepPreview] = useState<ReadonlySet<SupportedMark> | null>(null);
  const [erasePreviews, setErasePreviews] = useState<readonly ErasePreview[]>([]);
  const visibleMarks = useMemo(
    () => maskErasedMarks(marks, sweepPreview, erasePreviews),
    [marks, sweepPreview, erasePreviews],
  );
  const observedVersion = marks.version;
  useEffect(() => {
    if (!observedVersion) return;
    setErasePreviews((previews) => {
      const retained = previews.filter((preview) => needsErasePreview(preview, observedVersion));
      return retained.length === previews.length ? previews : retained;
    });
  }, [observedVersion, erasePreviews]);
  const session = activeSession?.key === sessionKey ? activeSession : null;
  const drawingChartId = session ? chartId : null;
  const [, refreshHistory] = useState(0);
  const [tool, setTool] = useState<AnnotationTool>('stroke');
  const [color, setColor] = useState(readAnnotationColor);
  const chooseColor = (value: string) => {
    const next = normalizeAnnotationColor(value);
    if (!next) return;
    setColor(next);
    saveAnnotationColor(next);
  };
  const [draft, setDraft] = useState<LineDraft | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const [textPreview, setTextPreview] = useState<TextPreview | null>(null);
  const editingText = useRef<(TextDraft & { session: AnnotationSession }) | null>(null);
  const [selection, setSelection] = useState<{
    mark: TextMark;
    surface: TextDraft['surface'];
  } | null>(null);
  const selectedText = useRef(selection);
  const selectText = useCallback((next: typeof selection) => {
    selectedText.current = next;
    setSelection(next);
  }, []);
  const clearTextSelection = useCallback(() => {
    if (!selectedText.current) return false;
    selectText(null);
    return true;
  }, [selectText]);
  const gesture = useRef<{
    surface: TextDraft['surface'];
    tool: AnnotationTool;
    color: string;
    first: Point;
    last: Point;
    moved: boolean;
    points: Point[];
    eraser: { reached: Set<SupportedMark>; buffered: Point[] } | null;
    movingText: TextMark | null;
    session: AnnotationSession;
  } | null>(null);
  const pinch = useRef<((a: Point, b: Point) => void) | null>(null);
  const ownsContacts = useRef(false);
  const canStartPinch = useRef(false);
  const suppressClick = useRef(false);
  const options = useRef({
    session,
    drawingChartId,
    marks,
    blocked,
    startPinch,
    onEditError,
    tool,
    color,
  });
  options.current = {
    session,
    drawingChartId,
    marks,
    blocked,
    startPinch,
    onEditError,
    tool,
    color,
  };

  const cancelText = useCallback((draft: TextDraft) => {
    if (editingText.current !== draft) return;
    editingText.current = null;
    setTextDraft(null);
    setTextPreview(null);
  }, []);

  const cancelDraft = useCallback(() => {
    const text = editingText.current;
    if (text) cancelText(text);
    if (!gesture.current) return Boolean(text);
    gesture.current = null;
    setDraft(null);
    setSweepPreview(null);
    setTextPreview(null);
    return true;
  }, [cancelText]);

  const enter = useCallback(() => {
    if (!sessionKey || sessionRef.current) return;
    const next: AnnotationSession = {
      key: sessionKey,
      epoch: readResetEpoch().catch(() => null),
      history: [],
      pending: 0,
    };
    sessionRef.current = next;
    setTool('stroke');
    setActiveSession(next);
  }, [sessionKey]);

  const exit = useCallback(() => {
    sessionRef.current = null;
    cancelDraft();
    clearTextSelection();
    canStartPinch.current = false;
    pinch.current = null;
    setActiveSession(null);
  }, [cancelDraft, clearTextSelection]);

  useLayoutEffect(() => {
    if (activeSession && !session) exit();
  }, [activeSession, session, exit]);
  useLayoutEffect(
    () => () => {
      sessionRef.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    void pageScope;
    void session;
    cancelDraft();
    clearTextSelection();
    canStartPinch.current = false;
    pinch.current = null;
  }, [pageScope, session, cancelDraft, clearTextSelection]);

  useLayoutEffect(() => {
    if (!blocked) return;
    cancelDraft();
    clearTextSelection();
    canStartPinch.current = false;
    pinch.current = null;
  }, [blocked, cancelDraft, clearTextSelection]);

  const enqueueEdit = useCallback(
    (owner: AnnotationSession, message: string, edit: (epoch: number) => Promise<void>) => {
      if (sessionRef.current !== owner) return;
      owner.pending++;
      refreshHistory((n) => n + 1);
      // Serialize commits in input order. An already-confirmed edit can finish after
      // Done/navigation, but completion never updates a different session's history UI.
      editTail.current = editTail.current.then(async () => {
        try {
          const epoch = await owner.epoch;
          if (epoch === null) throw new Error('Unable to read the library reset epoch');
          await edit(epoch);
        } catch {
          if (sessionRef.current === owner) options.current.onEditError(message);
        } finally {
          owner.pending--;
          if (sessionRef.current === owner) refreshHistory((n) => n + 1);
        }
      });
      return editTail.current;
    },
    [],
  );

  const commit = useCallback(
    (owner: AnnotationSession, record: PageAnnotation) => {
      enqueueEdit(owner, 'Annotation not saved', async (epoch) => {
        await addStageAnnotation(record, epoch);
        owner.history.push({ kind: 'create', record });
      });
    },
    [enqueueEdit],
  );

  const updateText = useCallback(
    (owner: AnnotationSession, before: TextMark, data: TextMark['data']) => {
      if (
        data.x === before.data.x &&
        data.y === before.data.y &&
        data.text === before.data.text &&
        data.fontSize === before.data.fontSize
      )
        return;
      enqueueEdit(owner, 'Text annotation not updated', async (epoch) => {
        const snapshots = await replaceStageTextAnnotation(
          { before, after: { ...before, data } },
          epoch,
        );
        owner.history.push({ kind: 'update', ...snapshots });
      });
    },
    [enqueueEdit],
  );
  const previewText = useCallback(
    (draft: TextDraft, value: string, fontSize = draft.data.fontSize) => {
      if (editingText.current !== draft) return;
      setTextPreview({
        pageKey: pageMarkKey(draft.surface.chartId, draft.surface.pageIndex),
        replaces: draft.original?.id,
        data: { ...draft.data, fontSize, text: value === draft.data.text ? value : value.trim() },
      });
    },
    [],
  );
  const beginText = useCallback(
    (owner: AnnotationSession, draft: TextDraft) => {
      const active = { ...draft, session: owner };
      editingText.current = active;
      setTextDraft(active);
      previewText(active, active.data.text);
    },
    [previewText],
  );
  const confirmText = useCallback(
    (draft: TextDraft, value: string, fontSize = draft.data.fontSize) => {
      const active = editingText.current;
      if (!value.trim() || !active || active !== draft || !active.surface.svg.isConnected) return;
      const text = value === active.data.text ? value : value.trim();
      cancelText(draft);
      const data = { ...active.data, text, fontSize };
      if (active.original) updateText(active.session, active.original, data);
      else commit(active.session, makeMark(active.surface, 'text', data));
    },
    [cancelText, commit, updateText],
  );
  const selectedMark =
    selection &&
    marks
      .get(pageMarkKey(selection.surface.chartId, selection.surface.pageIndex))
      ?.find((mark): mark is TextMark => mark.id === selection.mark.id && mark.kind === 'text');
  const editSelectedText =
    session && !blocked && !session.pending && !textDraft && selection && selectedMark
      ? () => {
          if (!selection.surface.svg.isConnected || selectedText.current !== selection) return;
          beginText(session, {
            surface: selection.surface,
            data: selectedMark.data,
            original: selectedMark,
          });
        }
      : undefined;
  const chooseTool = (next: AnnotationTool) => {
    cancelDraft();
    clearTextSelection();
    setTool(next);
  };
  const canUndo = Boolean(
    session &&
      !blocked &&
      (textPreview || draft || sweepPreview || (!session.pending && session.history.length)),
  );
  const erase = useCallback(
    (owner: AnnotationSession, snapshots: readonly SupportedMark[]) => {
      if (
        sessionRef.current !== owner ||
        !snapshots.length ||
        snapshots.some(({ id }) => erasing.current.has(id))
      )
        return;
      const preview: ErasePreview = { snapshots };
      for (const { id } of snapshots) erasing.current.add(id);
      setErasePreviews((previews) => [...previews, preview]);
      let committed = false;
      const settled = enqueueEdit(owner, 'Annotation not erased', async (epoch) => {
        const { records, revision } = await deleteStageAnnotations(snapshots, epoch);
        owner.history.push({ kind: 'delete-group', records });
        committed = true;
        // Retire the mask only once the overlay observes this commit or a later
        // transaction, even if Undo/reinsert coalesces the live-query updates.
        setErasePreviews((previews) =>
          previews.map((entry) =>
            entry === preview ? { snapshots, committed: { epoch, revision } } : entry,
          ),
        );
      });
      void settled?.then(() => {
        for (const { id } of snapshots) erasing.current.delete(id);
        if (!committed)
          setErasePreviews((previews) => previews.filter((entry) => entry !== preview));
      });
    },
    [enqueueEdit],
  );
  const undo = () => {
    if (!session || blocked || cancelDraft() || session.pending) return;
    const last = session.history.at(-1);
    if (!last) return;
    clearTextSelection();
    enqueueEdit(session, 'Annotation change not undone', async (epoch) => {
      if (last.kind === 'create') await deleteStageAnnotation(last.record, epoch);
      else if (last.kind === 'update') {
        const restored = await replaceStageTextAnnotation(
          { before: last.after, after: last.before },
          epoch,
        );
        session.history.pop();
        rebaseTextUndo(session.history, last.before, restored.after);
        return;
      } else await restoreStageAnnotations(last.records, epoch);
      session.history.pop();
    });
  };

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const contacts = new Map<number, Point>();

    function captureContact(id: number) {
      // Capture on the stable Stage root, not a page or editor that may be removed.
      if (stage?.hasPointerCapture?.(id) !== false) return;
      try {
        stage.setPointerCapture(id);
      } catch {
        // Synthetic pointer streams may have no native pointer to capture.
      }
    }

    function textAt(surface: TextDraft['surface'], point: Point, pointerType: string) {
      const id = hitAnnotation(
        surface.svg,
        point,
        eraserTapMargin(pointerType),
        erasing.current,
        'text',
      );
      if (id === null) return undefined;
      return options.current.marks
        .get(pageMarkKey(surface.chartId, surface.pageIndex))
        ?.find((mark): mark is TextMark => mark.id === id && mark.kind === 'text');
    }

    function start(e: PointerEvent) {
      const el = e.target instanceof Element ? e.target : null;
      if (!contacts.size) suppressClick.current = false;
      const { session, drawingChartId, blocked, startPinch, tool, color } = options.current;
      if (e.button !== 0 || contacts.has(e.pointerId)) return;
      if (!contacts.size && (!stage?.contains(el) || !drawingChartId || blocked)) return;

      const point = clientPoint(e);
      contacts.set(e.pointerId, point);
      if (contacts.size === 1) {
        if (editingText.current && !el?.closest(textControlSelector)) cancelDraft();
        if (el?.closest(`${controlSelector}, ${colorControlSelector}`)) {
          // Keep a single contact native for text editing, but let a second
          // contact over the page take over rather than strand the first one.
          canStartPinch.current = Boolean(editingText.current);
          return;
        }
        ownsContacts.current = true;
        canStartPinch.current = true;
        const surface = getDrawingSurface(el);
        const startPoint = surface && pointOnSurface(surface.svg, point);
        if (session && surface && startPoint && surface.chartId === drawingChartId) {
          const selected = selectedText.current;
          const hit =
            tool === 'text' && selected?.surface.svg === surface.svg
              ? textAt(surface, point, e.pointerType)
              : undefined;
          gesture.current = {
            surface,
            tool,
            color,
            first: point,
            last: point,
            moved: false,
            points: [startPoint],
            eraser: tool === 'eraser' ? { reached: new Set(), buffered: [] } : null,
            movingText: hit && hit.id === selected?.mark.id && !session.pending ? hit : null,
            session,
          };
          if (tool === 'eraser') setSweepPreview(new Set());
        }
      } else {
        if (editingText.current && !ownsContacts.current) {
          ownsContacts.current = true;
          for (const id of contacts.keys()) captureContact(id);
        }
        cancelDraft();
        pinch.current = null;
        if (contacts.size === 2 && canStartPinch.current && drawingChartId && !blocked) {
          const [a, b] = contacts.values();
          const startDist = distance(a, b);
          const origin = midpoint(a, b);
          const apply = startPinch();
          if (startDist > 0) {
            pinch.current = (first, second) => {
              const mid = midpoint(first, second);
              apply(distance(first, second) / startDist, {
                x: mid.x - origin.x,
                y: mid.y - origin.y,
              });
            };
          }
        }
        canStartPinch.current = false;
      }
      if (ownsContacts.current) {
        e.preventDefault();
        suppressClick.current = true;
        captureContact(e.pointerId);
      }
    }

    function appendSweep(samples: readonly Point[], pointerType: string) {
      const active = gesture.current;
      const eraser = active?.eraser;
      if (!active || !eraser || !active.surface.svg.isConnected) return;
      const path: Segment[] = [];
      for (const point of samples) {
        if (!active.moved) {
          const slop = pointerType === 'mouse' ? 4 : 8;
          if (distance(active.first, point) < slop) {
            const previous = eraser.buffered.at(-1) ?? active.first;
            if (distance(previous, point) >= 1) eraser.buffered.push(point);
            continue;
          }
          active.moved = true;
          // Include the start of the actual path once it is known to be a sweep.
          for (const buffered of eraser.buffered) {
            path.push([active.last, buffered]);
            active.last = buffered;
          }
          eraser.buffered.length = 0;
        }
        if (distance(active.last, point) > 0) {
          path.push([active.last, point]);
          active.last = point;
        }
      }
      if (!path.length) return;

      const excluded = new Set(erasing.current);
      for (const mark of eraser.reached) excluded.add(mark.id);
      const previousSize = eraser.reached.size;
      const covers = Array.from(stage?.querySelectorAll(controlSelector) ?? []).flatMap(
        (control) => {
          const bounds = control.getBoundingClientRect();
          if (!bounds.width || !bounds.height) return [];
          const style = getComputedStyle(control);
          return style.visibility === 'hidden' ||
            style.pointerEvents === 'none' ||
            style.opacity === '0'
            ? []
            : [bounds];
        },
      );
      for (const svg of stage?.querySelectorAll<SVGSVGElement>('[data-annotation-surface]') ?? []) {
        const surface = getDrawingSurface(svg);
        if (!surface || surface.chartId !== active.surface.chartId) continue;
        const page = options.current.marks.get(pageMarkKey(surface.chartId, surface.pageIndex));
        if (!page?.length) continue;
        for (const id of sweptAnnotationIds(
          svg,
          path,
          eraserSweepMargin(pointerType),
          excluded,
          covers,
        )) {
          const mark = page.find((mark) => mark.id === id);
          if (!mark) continue;
          eraser.reached.add(mark);
          excluded.add(id);
        }
      }
      if (previousSize !== eraser.reached.size) setSweepPreview(new Set(eraser.reached));
    }

    function append(point: Point, pointerType: string) {
      const active = gesture.current;
      if (!active) return;
      if (
        distance(active.first, point) >= (active.tool === 'text' && pointerType !== 'mouse' ? 8 : 4)
      ) {
        active.moved = true;
      }
      if (active.movingText && active.moved) {
        const data = movedTextData(active, active.movingText, point);
        setTextPreview(
          data
            ? {
                pageKey: pageMarkKey(active.surface.chartId, active.surface.pageIndex),
                replaces: active.movingText.id,
                data,
              }
            : null,
        );
        return;
      }
      if (!isLineTool(active.tool) || distance(active.last, point) < 1) return;
      const normalized = pointOnSurface(active.surface.svg, point);
      if (!normalized) return;
      active.last = point;
      active.points.push(normalized);
      if (active.moved) {
        setDraft({
          pageKey: pageMarkKey(active.surface.chartId, active.surface.pageIndex),
          tool: active.tool,
          color: active.color,
          points: active.points.slice(),
        });
      }
    }

    function move(e: PointerEvent) {
      if (!contacts.has(e.pointerId) || !ownsContacts.current) return;
      const point = clientPoint(e);
      contacts.set(e.pointerId, point);
      if (contacts.size === 2 && pinch.current) {
        const [a, b] = contacts.values();
        pinch.current(a, b);
      } else if (contacts.size === 1) {
        if (gesture.current?.eraser) {
          appendSweep([...(e.getCoalescedEvents?.() ?? []).map(clientPoint), point], e.pointerType);
        } else {
          append(point, e.pointerType);
        }
      }
    }

    function end(e: PointerEvent) {
      if (!contacts.has(e.pointerId)) return;
      const active = gesture.current;
      if (e.type === 'pointercancel') {
        cancelDraft();
      } else if (active) {
        if (contacts.size === 1 && active.surface.svg.isConnected) {
          const point = clientPoint(e);
          const { surface, tool, color, session, points, eraser, movingText } = active;
          const [first] = points;
          if (eraser) appendSweep([point], e.pointerType);
          else append(point, e.pointerType);
          if (active.moved) {
            if (eraser) erase(session, [...eraser.reached]);
            else if (movingText) {
              const data = movedTextData(active, movingText, point);
              if (data) updateText(session, movingText, data);
            } else if (isLineTool(tool) && points.some((p) => distance(first, p) > 0)) {
              const { width } = lineStyles[tool];
              commit(session, makeMark(surface, tool, { points, color, width }));
            }
          } else if (
            !isLineTool(tool) &&
            getDrawingSurface(document.elementFromPoint(point.x, point.y))?.svg === surface.svg
          ) {
            if (eraser) {
              const id = hitAnnotation(
                surface.svg,
                point,
                eraserTapMargin(e.pointerType),
                erasing.current,
              );
              const pageMarks = options.current.marks.get(
                pageMarkKey(surface.chartId, surface.pageIndex),
              );
              const mark = pageMarks?.find((mark) => mark.id === id);
              if (mark) erase(session, [mark]);
            } else {
              const mark = textAt(surface, point, e.pointerType);
              selectText(mark ? { mark, surface } : null);
              if (!mark) {
                const anchor = newTextAnchor(surface.svg, first);
                if (anchor)
                  beginText(session, {
                    surface,
                    data: { ...anchor, color, text: '', fontSize: annotationFontSize },
                  });
              }
            }
          }
        }
        gesture.current = null;
        setDraft(null);
        setSweepPreview(null);
        if (active.movingText && active.moved) setTextPreview(null);
      }
      pinch.current = null;
      canStartPinch.current = false;
      contacts.delete(e.pointerId);
      if (!contacts.size) ownsContacts.current = false;
    }

    function clear() {
      contacts.clear();
      canStartPinch.current = false;
      suppressClick.current = false;
      ownsContacts.current = false;
      pinch.current = null;
      cancelDraft();
    }

    window.addEventListener('pointerdown', start, true);
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('pointerdown', start, true);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      window.removeEventListener('blur', clear);
    };
  }, [stageRef, beginText, cancelDraft, commit, erase, selectText, updateText]);

  return {
    // Forward these marks to the overlay instead of the unfiltered live-query map.
    marks: visibleMarks,
    drawingChartId,
    draft,
    textDraft,
    textPreview,
    previewText,
    confirmText,
    cancelText,
    selectedTextId: selectedMark?.id,
    editSelectedText,
    clearTextSelection,
    tool,
    chooseTool,
    color,
    chooseColor,
    cancelDraft,
    ownsContacts,
    suppressClick,
    exit,
    enter,
    canUndo,
    undo,
  };
}
