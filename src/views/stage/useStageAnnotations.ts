import { liveQuery } from 'dexie';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { db, putAnnotation, readResetEpoch } from '../../storage/db';
import { withLibrary } from '../../storage/libraryRepository';
import type { Point } from './annotationGeometry';
import {
  type AnnotationDraft,
  getDrawingSurface,
  pageMarkKey,
  pointOnSurface,
  type SupportedMark,
  strokeColor,
  strokeWidth,
  supportedMarks,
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

const controlSelector = '[data-interactive="true"], button, a, input, select, textarea';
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
  blocked,
  startPinch,
  onSaveError,
}: {
  stageRef: { current: HTMLElement | null };
  chartId: string | null;
  tuneScope: string;
  pageScope: string;
  blocked: boolean;
  startPinch: () => (ratio: number, delta: Point) => void;
  onSaveError: () => void;
}) {
  const sessionKey = chartId ? JSON.stringify([chartId, tuneScope]) : null;
  const [activeSession, setActiveSession] = useState<string | null>(null);
  const enter = useCallback(() => setActiveSession(sessionKey), [sessionKey]);
  const exit = useCallback(() => setActiveSession(null), []);
  const drawingChartId = sessionKey === activeSession ? chartId : null;
  const [draft, setDraft] = useState<AnnotationDraft | null>(null);
  const stroke = useRef<{
    surface: NonNullable<ReturnType<typeof getDrawingSurface>>;
    first: Point;
    last: Point;
    moved: boolean;
    points: Point[];
    epoch: Promise<number | null>;
  } | null>(null);
  const pinch = useRef<((a: Point, b: Point) => void) | null>(null);
  const ownsContacts = useRef(false);
  const canStartPinch = useRef(false);
  const suppressClick = useRef(false);
  const options = useRef({ drawingChartId, blocked, startPinch, onSaveError });
  options.current = { drawingChartId, blocked, startPinch, onSaveError };

  const cancelDraft = useCallback(() => {
    if (!stroke.current) return false;
    stroke.current = null;
    setDraft(null);
    return true;
  }, []);

  useLayoutEffect(() => {
    if (activeSession !== null && sessionKey !== activeSession) setActiveSession(null);
  }, [sessionKey, activeSession]);

  useLayoutEffect(() => {
    void pageScope;
    cancelDraft();
    canStartPinch.current = false;
    pinch.current = null;
  }, [pageScope, drawingChartId, blocked, cancelDraft]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const contacts = new Map<number, Point>();

    function start(e: PointerEvent) {
      const el = e.target instanceof Element ? e.target : null;
      if (!contacts.size) suppressClick.current = false;
      const { drawingChartId, blocked, startPinch } = options.current;
      if (!stage?.contains(el) || e.button !== 0) return;
      if ((!drawingChartId || blocked) && !contacts.size) return;

      const point = clientPoint(e);
      contacts.set(e.pointerId, point);
      if (contacts.size === 1) {
        if (el?.closest(controlSelector)) return;
        ownsContacts.current = true;
        canStartPinch.current = true;
        const surface = getDrawingSurface(el);
        const startPoint = surface && pointOnSurface(surface.svg, point);
        if (surface && startPoint && surface.chartId === drawingChartId) {
          stroke.current = {
            surface,
            first: point,
            last: point,
            moved: false,
            points: [startPoint],
            epoch: readResetEpoch().catch(() => null),
          };
        }
      } else {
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
        // Capture on the stable Stage root, not a page that can re-render or scroll away.
        if (stage.hasPointerCapture?.(e.pointerId) === false) {
          try {
            stage.setPointerCapture(e.pointerId);
          } catch {
            // Synthetic pointer streams may have no native pointer to capture.
          }
        }
      }
    }

    function append(point: Point) {
      const active = stroke.current;
      if (!active || distance(active.last, point) < 1) return;
      const normalized = pointOnSurface(active.surface.svg, point);
      if (!normalized) return;
      active.last = point;
      active.points.push(normalized);
      active.moved ||= distance(active.first, point) >= 4;
      if (active.moved) {
        setDraft({
          pageKey: pageMarkKey(active.surface.chartId, active.surface.pageIndex),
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
      const active = stroke.current;
      if (e.type === 'pointerup' && contacts.size === 1 && active) {
        append(clientPoint(e));
        const [first, ...rest] = active.points;
        if (active.moved && rest.some((p) => distance(first, p) > 0)) {
          const { chartId, pageIndex } = active.surface;
          void active.epoch
            .then(async (epoch) => {
              if (epoch === null) throw new Error('Unable to read the library reset epoch');
              await putAnnotation(
                {
                  id: crypto.randomUUID(),
                  chartId,
                  pageIndex,
                  kind: 'stroke',
                  payloadVersion: 1,
                  updatedAt: Date.now(),
                  data: { points: active.points, color: strokeColor, width: strokeWidth },
                },
                db,
                epoch,
              );
            })
            .catch(() => options.current.onSaveError());
        }
      }
      cancelDraft();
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
  }, [stageRef, cancelDraft]);

  return { drawingChartId, draft, cancelDraft, ownsContacts, suppressClick, exit, enter };
}
