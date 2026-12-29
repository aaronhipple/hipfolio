import { liveQuery } from 'dexie';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION } from '../../model/annotationPayloads';
import type { PageAnnotation } from '../../model/types';
import { addStageAnnotation, db, deleteStageAnnotation, readResetEpoch } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import type { Point } from './annotationGeometry';
import {
  type AnnotationTool,
  annotationColor,
  annotationFontSize,
  getDrawingSurface,
  hitAnnotation,
  type LineDraft,
  lineStyles,
  pageMarkKey,
  pointOnSurface,
  type SupportedMark,
  supportedMarks,
  type TextDraft,
} from './StageAnnotationLayer';

export function useStageMarks(chartIds: string[]) {
  const key = JSON.stringify(chartIds);
  const [marks, setMarks] = useState<ReadonlyMap<string, readonly SupportedMark[]>>(
    () => new Map(),
  );
  useEffect(() => {
    const ids: string[] = JSON.parse(key);
    if (!ids.length) return;
    const sub = liveQuery(() =>
      withLibrary(db, 'r', ['annotations'], ({ annotations }) =>
        annotations.where('chartId').anyOf(ids).toArray(),
      ),
    ).subscribe({
      next(rows) {
        const grouped = new Map<string, SupportedMark[]>();
        for (const mark of supportedMarks(rows)) {
          const page = pageMarkKey(mark.chartId, mark.pageIndex);
          const group = grouped.get(page) ?? [];
          group.push(mark);
          grouped.set(page, group);
        }
        setMarks(grouped);
      },
      error: (error) => console.error('Unable to read Stage annotations', error),
    });
    return () => sub.unsubscribe();
  }, [key]);
  return marks;
}

type HistoryEntry = { kind: 'create' | 'delete'; record: PageAnnotation };
type AnnotationSession = {
  key: string;
  epoch: Promise<number | null>;
  history: HistoryEntry[];
  pending: number;
  tail: Promise<void>;
};

const controlSelector = '[data-interactive="true"], button, a, input, select, textarea';
const textEditorSelector = '[data-annotation-text-editor]';
const textControlSelector = `${textEditorSelector}, [data-annotation-undo]`;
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
  marks: ReadonlyMap<string, readonly SupportedMark[]>;
  blocked: boolean;
  startPinch: () => (ratio: number, delta: Point) => void;
  onEditError: (message: string) => void;
}) {
  const sessionKey = chartId ? JSON.stringify([chartId, tuneScope]) : null;
  const [activeSession, setActiveSession] = useState<AnnotationSession | null>(null);
  const sessionRef = useRef<AnnotationSession | null>(null);
  const session = activeSession?.key === sessionKey ? activeSession : null;
  const drawingChartId = session ? chartId : null;
  const [, refreshHistory] = useState(0);
  const [selected, setSelected] = useState<SupportedMark | null>(null);
  const [tool, setTool] = useState<AnnotationTool>('stroke');
  const [draft, setDraft] = useState<LineDraft | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const editingText = useRef<(TextDraft & { session: AnnotationSession }) | null>(null);
  const gesture = useRef<{
    surface: TextDraft['surface'];
    tool: AnnotationTool;
    first: Point;
    last: Point;
    moved: boolean;
    points: Point[];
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
  });
  options.current = { session, drawingChartId, marks, blocked, startPinch, onEditError, tool };

  const cancelText = useCallback((draft: TextDraft) => {
    if (editingText.current !== draft) return;
    editingText.current = null;
    setTextDraft(null);
  }, []);

  const cancelDraft = useCallback(() => {
    const text = editingText.current;
    if (text) cancelText(text);
    if (!gesture.current) return Boolean(text);
    gesture.current = null;
    setDraft(null);
    return true;
  }, [cancelText]);

  const enter = useCallback(() => {
    if (!sessionKey || sessionRef.current) return;
    const next: AnnotationSession = {
      key: sessionKey,
      epoch: readResetEpoch().catch(() => null),
      history: [],
      pending: 0,
      tail: Promise.resolve(),
    };
    sessionRef.current = next;
    setTool('stroke');
    setActiveSession(next);
  }, [sessionKey]);

  const exit = useCallback(() => {
    sessionRef.current = null;
    cancelDraft();
    setActiveSession(null);
  }, [cancelDraft]);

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
    setSelected(null);
    canStartPinch.current = false;
    pinch.current = null;
  }, [pageScope, session, cancelDraft]);

  useLayoutEffect(() => {
    if (!blocked) return;
    cancelDraft();
    canStartPinch.current = false;
    pinch.current = null;
  }, [blocked, cancelDraft]);

  const enqueueEdit = useCallback(
    (owner: AnnotationSession, message: string, edit: (epoch: number) => Promise<void>) => {
      if (sessionRef.current !== owner) return;
      owner.pending++;
      refreshHistory((n) => n + 1);
      // Serialize commits in input order. An already-confirmed edit can finish after
      // Done/navigation, but completion never updates a different session's UI.
      owner.tail = owner.tail.then(async () => {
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

  const confirmText = useCallback(
    (draft: TextDraft, value: string) => {
      const active = editingText.current;
      const text = value.trim();
      if (!text || !active || active !== draft || !active.surface.svg.isConnected) return;
      cancelText(draft);
      commit(
        active.session,
        makeMark(active.surface, 'text', {
          ...active.point,
          text,
          color: annotationColor,
          fontSize: annotationFontSize,
        }),
      );
    },
    [cancelText, commit],
  );
  const chooseTool = (next: AnnotationTool) => {
    cancelDraft();
    setTool(next);
  };
  const canDelete = Boolean(session && !session.pending && selected && !blocked);
  const canUndo = Boolean(
    session && !blocked && (textDraft || draft || (!session.pending && session.history.length)),
  );
  const deleteSelection = () => {
    if (!canDelete || !session || session.pending || !selected) return;
    setSelected(null);
    enqueueEdit(session, 'Annotation not deleted', async (epoch) => {
      const record = await deleteStageAnnotation(selected, epoch);
      session.history.push({ kind: 'delete', record });
    });
  };
  const undo = () => {
    if (!session || blocked || cancelDraft() || session.pending) return;
    const last = session.history.at(-1);
    if (!last) return;
    if (selected?.id === last.record.id) setSelected(null);
    enqueueEdit(session, 'Annotation change not undone', async (epoch) => {
      if (last.kind === 'create') await deleteStageAnnotation(last.record, epoch);
      else await addStageAnnotation(last.record, epoch);
      session.history.pop();
    });
  };
  const cancelEdit = () => {
    if (cancelDraft()) return true;
    if (!selected) return false;
    setSelected(null);
    return true;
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

    function start(e: PointerEvent) {
      const el = e.target instanceof Element ? e.target : null;
      if (!contacts.size) suppressClick.current = false;
      const { session, drawingChartId, blocked, startPinch, tool } = options.current;
      if (!stage?.contains(el) || e.button !== 0) return;
      if ((!drawingChartId || blocked) && !contacts.size) return;

      const point = clientPoint(e);
      contacts.set(e.pointerId, point);
      if (contacts.size === 1) {
        if (editingText.current && !el?.closest(textControlSelector)) cancelDraft();
        if (el?.closest(controlSelector)) {
          // Keep a single contact native for text editing, but let a second
          // contact over the page take over rather than strand the first one.
          canStartPinch.current = Boolean(editingText.current && el.closest(textEditorSelector));
          return;
        }
        ownsContacts.current = true;
        canStartPinch.current = true;
        const surface = getDrawingSurface(el);
        const startPoint = surface && pointOnSurface(surface.svg, point);
        if (session && surface && startPoint && surface.chartId === drawingChartId) {
          gesture.current = {
            surface,
            tool,
            first: point,
            last: point,
            moved: false,
            points: [startPoint],
            session,
          };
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

    function append(point: Point) {
      const active = gesture.current;
      if (!active) return;
      if (!active.moved && distance(active.first, point) >= 4) {
        active.moved = true;
        setSelected(null);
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
        append(point);
      }
    }

    function end(e: PointerEvent) {
      if (!contacts.has(e.pointerId)) return;
      const active = gesture.current;
      if (active) {
        if (e.type === 'pointerup' && contacts.size === 1 && active.surface.svg.isConnected) {
          append(clientPoint(e));
          const { surface, tool, session, points, moved } = active;
          const [first, ...rest] = points;
          if (moved && isLineTool(tool) && rest.some((p) => distance(first, p) > 0)) {
            const { color, width } = lineStyles[tool];
            commit(session, makeMark(surface, tool, { points, color, width }));
          } else if (!moved) {
            const id = hitAnnotation(surface.svg, clientPoint(e));
            const pageMarks = options.current.marks.get(
              pageMarkKey(surface.chartId, surface.pageIndex),
            );
            const mark = pageMarks?.find((mark) => mark.id === id) ?? null;
            setSelected(mark);
            if (!mark && tool === 'text') {
              const draft = { surface, point: first, session };
              editingText.current = draft;
              setTextDraft(draft);
            } else if (!mark && (tool === 'DS' || tool === 'CODA')) {
              commit(
                session,
                makeMark(surface, 'stamp', { ...first, stamp: tool, color: annotationColor }),
              );
            }
          }
        }
        gesture.current = null;
        setDraft(null);
      } else if (e.type === 'pointercancel') {
        cancelDraft();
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
  }, [stageRef, cancelDraft, commit]);

  return {
    drawingChartId,
    draft,
    textDraft,
    confirmText,
    cancelText,
    tool,
    chooseTool,
    selected,
    cancelDraft,
    cancelEdit,
    ownsContacts,
    suppressClick,
    exit,
    enter,
    canDelete,
    canUndo,
    deleteSelection,
    undo,
  };
}
