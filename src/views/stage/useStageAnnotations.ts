import { liveQuery } from 'dexie';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION } from '../../model/annotationPayloads';
import type { PageAnnotation } from '../../model/types';
import { addStageAnnotation, db, deleteStageAnnotation, readResetEpoch } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import type { Point } from './annotationGeometry';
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
  type TextDraft,
} from './StageAnnotationLayer';
import {
  normalizeAnnotationColor,
  readAnnotationColor,
  saveAnnotationColor,
} from './stageAnnotationColors';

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
  erasing: Set<string>;
  pending: number;
  tail: Promise<void>;
};

const controlSelector = '[data-interactive="true"], button, a, input, select, textarea';
const textEditorSelector = '[data-annotation-text-editor]';
const colorControlSelector = '[data-annotation-color-control]';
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
  const editingText = useRef<(TextDraft & { session: AnnotationSession }) | null>(null);
  const gesture = useRef<{
    surface: TextDraft['surface'];
    tool: AnnotationTool;
    color: string;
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
      erasing: new Set(),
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
          color: active.color,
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
  const canUndo = Boolean(
    session && !blocked && (textDraft || draft || (!session.pending && session.history.length)),
  );
  const erase = useCallback(
    (owner: AnnotationSession, mark: SupportedMark) => {
      if (sessionRef.current !== owner || owner.erasing.has(mark.id)) return;
      owner.erasing.add(mark.id);
      enqueueEdit(owner, 'Annotation not erased', async (epoch) => {
        const record = await deleteStageAnnotation(mark, epoch);
        owner.history.push({ kind: 'delete', record });
      });
      // A repeat tap on the same still-painted mark must not queue a duplicate delete.
      void owner.tail.then(() => owner.erasing.delete(mark.id));
    },
    [enqueueEdit],
  );
  const undo = () => {
    if (!session || blocked || cancelDraft() || session.pending) return;
    const last = session.history.at(-1);
    if (!last) return;
    enqueueEdit(session, 'Annotation change not undone', async (epoch) => {
      if (last.kind === 'create') await deleteStageAnnotation(last.record, epoch);
      else await addStageAnnotation(last.record, epoch);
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

    function start(e: PointerEvent) {
      const el = e.target instanceof Element ? e.target : null;
      if (!contacts.size) suppressClick.current = false;
      const { session, drawingChartId, blocked, startPinch, tool, color } = options.current;
      if (!stage?.contains(el) || e.button !== 0 || el?.closest(colorControlSelector)) return;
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
            color,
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

    function append(point: Point, pointerType: string) {
      const active = gesture.current;
      if (!active) return;
      // Give a finger a little tap slop, but never erase on a drag/sweep.
      const slop = active.tool === 'eraser' && pointerType !== 'mouse' ? 8 : 4;
      if (distance(active.first, point) >= slop) active.moved = true;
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
        append(point, e.pointerType);
      }
    }

    function end(e: PointerEvent) {
      if (!contacts.has(e.pointerId)) return;
      const active = gesture.current;
      if (active) {
        if (e.type === 'pointerup' && contacts.size === 1 && active.surface.svg.isConnected) {
          const point = clientPoint(e);
          append(point, e.pointerType);
          const { surface, tool, color, session, points, moved } = active;
          const [first, ...rest] = points;
          if (moved && isLineTool(tool) && rest.some((p) => distance(first, p) > 0)) {
            const { width } = lineStyles[tool];
            commit(session, makeMark(surface, tool, { points, color, width }));
          } else if (
            !moved &&
            !isLineTool(tool) &&
            getDrawingSurface(document.elementFromPoint(point.x, point.y))?.svg === surface.svg
          ) {
            if (tool === 'eraser') {
              const id = hitAnnotation(surface.svg, point, e.pointerType === 'mouse' ? 10 : 24);
              const pageMarks = options.current.marks.get(
                pageMarkKey(surface.chartId, surface.pageIndex),
              );
              const mark = pageMarks?.find((mark) => mark.id === id);
              if (mark) erase(session, mark);
            } else {
              const draft = { surface, point: first, color, session };
              editingText.current = draft;
              setTextDraft(draft);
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
  }, [stageRef, cancelDraft, commit, erase]);

  return {
    drawingChartId,
    draft,
    textDraft,
    confirmText,
    cancelText,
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
