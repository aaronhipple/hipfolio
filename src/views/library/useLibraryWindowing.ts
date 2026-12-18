import type { RefObject, TargetedEvent } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { FALLBACK_VIEWPORT_HEIGHT, OVERSCAN } from './libraryConstants';
import type { FlatRow } from './libraryModel';
import { libraryViewMemory } from './libraryViewMemory';

export interface UseLibraryWindowingOptions {
  flatRows: FlatRow[];
  rowHeight: number;
  hasMainTable: boolean;
  scrollResetKey: string;
}

export interface UseLibraryWindowingResult {
  listScrollRef: RefObject<HTMLDivElement | null>;
  onScroll: (e: TargetedEvent<HTMLDivElement, Event>) => void;
  visibleRows: FlatRow[];
  topSpacerHeight: number;
  bottomSpacerHeight: number;
}

export function useLibraryWindowing({
  flatRows,
  rowHeight,
  hasMainTable,
  scrollResetKey,
}: UseLibraryWindowingOptions): UseLibraryWindowingResult {
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const prevScrollResetKeyRef = useRef<string>(scrollResetKey);
  const hasRestoredScrollRef = useRef<boolean>(false);
  const [scrollTop, setScrollTop] = useState(
    libraryViewMemory.scrollKey === scrollResetKey ? libraryViewMemory.scrollTop : 0,
  );
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT);

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el) return;

    const measure = () => {
      const h = el.clientHeight;
      setViewportHeight(h > 0 ? h : FALLBACK_VIEWPORT_HEIGHT);
    };
    measure();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    }

    return () => {
      observer?.disconnect();
    };
  }, [hasMainTable]);

  // Restore saved scroll position once on mount when returning from Stage Reader
  useEffect(() => {
    if (hasRestoredScrollRef.current || !hasMainTable || !listScrollRef.current) return;
    hasRestoredScrollRef.current = true;
    if (libraryViewMemory.scrollKey === scrollResetKey && libraryViewMemory.scrollTop > 0) {
      listScrollRef.current.scrollTop = libraryViewMemory.scrollTop;
      setScrollTop(libraryViewMemory.scrollTop);
    } else {
      libraryViewMemory.scrollKey = scrollResetKey;
    }
  }, [hasMainTable, scrollResetKey]);

  // Reset scroll position to top when user actively changes project/book/search/sort
  useEffect(() => {
    if (prevScrollResetKeyRef.current === scrollResetKey) return;
    prevScrollResetKeyRef.current = scrollResetKey;
    libraryViewMemory.scrollKey = scrollResetKey;
    libraryViewMemory.scrollTop = 0;
    setScrollTop(0);
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  }, [scrollResetKey]);

  const onScroll = (e: TargetedEvent<HTMLDivElement, Event>) => {
    const nextTop = e.currentTarget.scrollTop;
    if (!hasRestoredScrollRef.current && nextTop === 0) return;
    libraryViewMemory.scrollTop = nextTop;
    if (
      (nextTop === 0 && scrollTop !== 0) ||
      Math.floor(nextTop / rowHeight) !== Math.floor(scrollTop / rowHeight)
    ) {
      setScrollTop(nextTop);
    }
  };

  const totalHeight = flatRows.length * rowHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const startIndex = Math.max(0, Math.floor(clampedScrollTop / rowHeight) - OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / rowHeight) + OVERSCAN * 2;
  const endIndex = Math.min(flatRows.length, startIndex + visibleCount);
  const topSpacerHeight = startIndex * rowHeight;
  const bottomSpacerHeight = Math.max(0, (flatRows.length - endIndex) * rowHeight);
  const visibleRows = flatRows.slice(startIndex, endIndex);

  return {
    listScrollRef,
    onScroll,
    visibleRows,
    topSpacerHeight,
    bottomSpacerHeight,
  };
}
