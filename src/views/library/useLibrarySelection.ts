import type { Dispatch, StateUpdater } from 'preact/hooks';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

export interface UseLibrarySelectionOptions {
  currentProjectId: string | null;
  currentBookId: string | null;
}

export interface UseLibrarySelectionResult {
  selectedChartIds: Set<string>;
  setSelectedChartIds: Dispatch<StateUpdater<Set<string>>>;
  mobileSelectionMode: boolean;
  setMobileSelectionMode: Dispatch<StateUpdater<boolean>>;
  cancelLongPress: () => void;
  handleRowPointerDown: (e: PointerEvent, onLongPress: () => void) => void;
  handleRowPointerMove: (e: PointerEvent) => void;
  consumeSuppressedRowClick: () => boolean;
  handleToggleSelectChart: (chartId: string) => void;
  handleClearSelection: () => void;
}

export function useLibrarySelection({
  currentProjectId,
  currentBookId,
}: UseLibrarySelectionOptions): UseLibrarySelectionResult {
  const [mobileSelectionMode, setMobileSelectionMode] = useState(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextRowClickRef = useRef(false);
  const [selectedChartIds, setSelectedChartIds] = useState<Set<string>>(new Set());
  const prevSelectionScopeRef = useRef<{ projectId: string | null; bookId: string | null } | null>(
    null,
  );

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  const handleRowPointerDown = useCallback(
    (e: PointerEvent, onLongPress: () => void) => {
      if (e.pointerType !== 'touch') return;
      cancelLongPress();
      longPressStartRef.current = { x: e.clientX, y: e.clientY };
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        longPressStartRef.current = null;
        suppressNextRowClickRef.current = true;
        try {
          navigator.vibrate?.(15);
        } catch {
          // ignore vibration errors
        }
        setMobileSelectionMode(true);
        onLongPress();
      }, 420);
    },
    [cancelLongPress],
  );

  const handleRowPointerMove = useCallback(
    (e: PointerEvent) => {
      const start = longPressStartRef.current;
      if (!start) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) {
        cancelLongPress();
      }
    },
    [cancelLongPress],
  );

  const consumeSuppressedRowClick = useCallback(() => {
    if (!suppressNextRowClickRef.current) return false;
    suppressNextRowClickRef.current = false;
    return true;
  }, []);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  useEffect(() => {
    const prev = prevSelectionScopeRef.current;
    prevSelectionScopeRef.current = { projectId: currentProjectId, bookId: currentBookId };
    if (prev === null) return;
    if (prev.projectId !== currentProjectId || prev.bookId !== currentBookId) {
      setSelectedChartIds(new Set());
    }
  }, [currentProjectId, currentBookId]);

  const handleToggleSelectChart = (chartId: string) => {
    setSelectedChartIds((prev) => {
      const next = new Set(prev);
      if (next.has(chartId)) {
        next.delete(chartId);
      } else {
        next.add(chartId);
      }
      return next;
    });
  };

  const handleClearSelection = () => {
    setSelectedChartIds(new Set());
    setMobileSelectionMode(false);
  };

  return {
    selectedChartIds,
    setSelectedChartIds,
    mobileSelectionMode,
    setMobileSelectionMode,
    cancelLongPress,
    handleRowPointerDown,
    handleRowPointerMove,
    consumeSuppressedRowClick,
    handleToggleSelectChart,
    handleClearSelection,
  };
}
