import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconChevronDown, IconMenu, IconPencil, IconX } from '../components/Icons';
import {
  dismissOnboarding,
  isOnboardingDismissed,
  OnboardingGuide,
} from '../components/OnboardingGuide';
import { isBookPageMissingInPdf } from '../engine/bookPageResolver';
import {
  buildBookPdfsByBookId,
  buildPreferredRankMap,
  sortChartsByPreference,
} from '../engine/chartPriority';
import { matchesQueryTokens, normalizeSearchText } from '../engine/searchIndex';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { usePwaUpdate } from '../hooks/usePwaUpdate';
import type { Book, Chart, PageAnchor, PdfFile, Project, Song } from '../model/types';
import { isPublicDomainUS } from '../services/metadataService';
import {
  booksSignal,
  buildBookProjectMap,
  chartBelongsToProject,
  chartsSignal,
  isHydratedSignal,
  openChartInReader,
  openQueueInReader,
  pdfFilesSignal,
  pendingLibraryModalSignal,
  pendingShareImportSignal,
  projectsSignal,
  searchIndexSignal,
  selectedBookId,
  selectedProjectId,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { createLazyComponent } from '../utils/lazyComponent';
import styles from './LibraryView.module.css';
import { BookViewBanner } from './library/BookViewBanner';
import {
  saveBookAnchors as persistBookAnchors,
  markBookPageMissing as persistMarkBookPageMissing,
  restoreMissingBookPage as persistRestoreMissingBookPage,
} from './library/bookCalibrationActions';
import { BulkMetadataDialog } from './library/dialogs/BulkMetadataDialog';
import { BulkNewProjectDialog } from './library/dialogs/BulkNewProjectDialog';
import { BulkNewSetlistDialog } from './library/dialogs/BulkNewSetlistDialog';
import { DeletePacketDialog } from './library/dialogs/DeletePacketDialog';
import { EditProjectDialog } from './library/dialogs/EditProjectDialog';
import { MergeSongsDialog } from './library/dialogs/MergeSongsDialog';
import type { LibraryDialog } from './library/dialogs/types';
import { LibraryBulkBar } from './library/LibraryBulkBar';
import { LibraryRow, type LibraryRowSourceKind } from './library/LibraryRow';
import { LibrarySidebar } from './library/LibrarySidebar';
import type { LibraryBookSortMode, LibraryChartTypeFilter } from './library/libraryConstants';
import {
  FALLBACK_VIEWPORT_HEIGHT,
  FINE_POINTER_QUERY,
  MAX_OTHER_PROJECT_ROWS,
  OVERSCAN,
  ROW_HEIGHT_COARSE,
  ROW_HEIGHT_FINE,
  titleCollator,
} from './library/libraryConstants';
import type { FlatRow, SongGroup } from './library/libraryModel';
import {
  buildLibraryBookModel,
  buildLibraryPacketModel,
  flattenSongGroups,
  makeLibraryScrollResetKey,
  matchTagToken,
  sortTagsCanonical,
} from './library/libraryModel';
import { buildLibraryRowView } from './library/libraryRowModel';

const LazyImportModal = createLazyComponent(() =>
  import('../components/ImportModal').then((m) => m.ImportModal),
);
const LazyMetadataModal = createLazyComponent(() =>
  import('../components/MetadataModal').then((m) => m.MetadataModal),
);
const LazyBookManagerModal = createLazyComponent(() =>
  import('../components/BookManagerModal').then((m) => m.BookManagerModal),
);
const LazyDuplicateTriageModal = createLazyComponent(() =>
  import('../components/DuplicateTriageModal').then((m) => m.DuplicateTriageModal),
);

function usePointerRowHeight(): number {
  const [isFinePointer, setIsFinePointer] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(FINE_POINTER_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia(FINE_POINTER_QUERY);
    setIsFinePointer(mql.matches);
    const onChange = (e: MediaQueryListEvent) => setIsFinePointer(e.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    }
    return undefined;
  }, []);

  return isFinePointer ? ROW_HEIGHT_FINE : ROW_HEIGHT_COARSE;
}

let persistedLibraryScrollTop = 0;
let persistedLibraryScrollKey: string | null = null;
let persistedLibrarySearchQuery = '';
let persistedLibrarySelectedTag: string | null = null;
let persistedLibraryBookSortMode: LibraryBookSortMode = 'page';
let persistedLibraryChartTypeFilter: LibraryChartTypeFilter = 'all';
let persistedExpandedSongIds: Set<string> = new Set();

export function LibraryView() {
  const rowHeight = usePointerRowHeight();
  const { offlineReady, cachingOffline } = usePwaUpdate();
  const [searchQuery, setSearchQuery] = useState(persistedLibrarySearchQuery);
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 90);
  const [selectedTag, setSelectedTag] = useState<string | null>(persistedLibrarySelectedTag);
  const [isTagPopoverOpen, setIsTagPopoverOpen] = useState(false);
  const [chartTypeFilter, setChartTypeFilter] = useState<LibraryChartTypeFilter>(
    persistedLibraryChartTypeFilter,
  );
  const [scopeMode, setScopeMode] = useState<'project' | 'all'>('project');
  const [bookSortMode, setBookSortMode] = useState<LibraryBookSortMode>(
    persistedLibraryBookSortMode,
  );
  const [showMissing, setShowMissing] = useState(false);
  const [isSavingOffset, setIsSavingOffset] = useState(false);
  const [selectedPacketPdfId, setSelectedPacketPdfId] = useState<string | null>(null);
  const [openDialog, setOpenDialog] = useState<LibraryDialog | null>(null);
  const [bulkMoreOpen, setBulkMoreOpen] = useState(false);
  const [mobileSelectionMode, setMobileSelectionMode] = useState(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextRowClickRef = useRef(false);
  const [selectedChartIds, setSelectedChartIds] = useState<Set<string>>(new Set());
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [sharedImportPayload, setSharedImportPayload] = useState<{
    files: File[];
    irealLink?: string;
  } | null>(null);
  const [isBookManagerOpen, setIsBookManagerOpen] = useState(false);
  const [isDuplicateTriageOpen, setIsDuplicateTriageOpen] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() =>
    isOnboardingDismissed(),
  );
  const pendingLibraryModal = pendingLibraryModalSignal.value;
  const pendingShareImport = pendingShareImportSignal.value;

  useEffect(() => {
    if (pendingShareImport) {
      setSharedImportPayload(pendingShareImport);
      pendingShareImportSignal.value = null;
      setIsImportOpen(true);
    }
  }, [pendingShareImport]);

  useEffect(() => {
    if (pendingLibraryModal === 'import') {
      setIsImportOpen(true);
      pendingLibraryModalSignal.value = null;
    } else if (pendingLibraryModal === 'bookManager') {
      setIsBookManagerOpen(true);
      pendingLibraryModalSignal.value = null;
    }
  }, [pendingLibraryModal]);
  const [editingTarget, setEditingTarget] = useState<{
    songId: string | null;
    chartId: string | null;
  } | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [expandedSongIds, setExpandedSongIds] = useState<Set<string>>(
    () => new Set(persistedExpandedSongIds),
  );

  // Virtual windowing state
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const initialScrollResetKey = makeLibraryScrollResetKey(
    selectedProjectId.value,
    selectedBookId.value,
    persistedLibrarySearchQuery,
    persistedLibrarySelectedTag,
    persistedLibraryBookSortMode,
    persistedLibraryChartTypeFilter,
  );
  const prevScrollResetKeyRef = useRef<string>(initialScrollResetKey);
  const hasRestoredScrollRef = useRef<boolean>(false);
  const [scrollTop, setScrollTop] = useState(
    persistedLibraryScrollKey === initialScrollResetKey ? persistedLibraryScrollTop : 0,
  );
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT);

  // Toast notification state
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Signal values
  const projects = projectsSignal.value;
  const songs = songsSignal.value;
  const charts = chartsSignal.value;
  const books = booksSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const isHydrated = isHydratedSignal.value;
  const currentProjectId = selectedProjectId.value;
  const currentBookId = selectedBookId.value;
  const isBookFilterActive = currentBookId !== null;
  const activeInstrument = settingsSignal.value.activeInstrument;

  useEffect(() => {
    if (currentBookId !== null || currentProjectId !== null) {
      setSelectedPacketPdfId(null);
    }
  }, [currentBookId, currentProjectId]);

  const { flattenedPackets, flattenedPacketIdSet, packetChartCounts, hasPermanentCharts } = useMemo(
    () => buildLibraryPacketModel(pdfFiles, charts),
    [pdfFiles, charts],
  );

  const selectedPacketPdf = useMemo(
    () =>
      selectedPacketPdfId
        ? (flattenedPackets.find((p) => p.id === selectedPacketPdfId) ?? null)
        : null,
    [flattenedPackets, selectedPacketPdfId],
  );

  useEscapeKey(() => setBulkMoreOpen(false), bulkMoreOpen);
  useEscapeKey(() => setIsTagPopoverOpen(false), isTagPopoverOpen);

  const hasActiveOverlay =
    openDialog !== null ||
    bulkMoreOpen ||
    isTagPopoverOpen ||
    isImportOpen ||
    isBookManagerOpen ||
    isDuplicateTriageOpen ||
    editingTarget !== null ||
    isDrawerOpen;

  useEscapeKey(
    () => handleClearSelection(),
    (selectedChartIds.size > 0 || mobileSelectionMode) && !hasActiveOverlay,
  );

  const isMobileSelecting = mobileSelectionMode || selectedChartIds.size > 0;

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

  useEffect(() => {
    if (selectedChartIds.size === 0) {
      setBulkMoreOpen(false);
    }
  }, [selectedChartIds.size]);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  const preferredBookIds = settingsSignal.value.preferredBookIds;
  const multiEditionClickAction = settingsSignal.value.multiEditionClickAction;

  // Lookup maps
  const searchIndex = searchIndexSignal.value;

  const songMap = useMemo(() => {
    const map = new Map<string, Song>();
    for (const s of songs) map.set(s.id, s);
    return map;
  }, [songs]);

  const currentYear = new Date().getFullYear();
  const publicDomainSongIds = useMemo(
    () =>
      new Set(songs.filter((song) => isPublicDomainUS(song, currentYear)).map((song) => song.id)),
    [songs, currentYear],
  );

  const chartMap = useMemo(() => new Map<string, Chart>(charts.map((c) => [c.id, c])), [charts]);

  const bookMap = useMemo(() => {
    const map = new Map<string, Book>();
    for (const b of books) map.set(b.id, b);
    return map;
  }, [books]);

  const { hasPdfCharts, hasChordCharts } = useMemo(() => {
    let pdf = false;
    let chord = false;
    for (const c of charts) {
      if (c.chordChart) chord = true;
      else pdf = true;
      if (pdf && chord) break;
    }
    return { hasPdfCharts: pdf, hasChordCharts: chord };
  }, [charts]);

  const bookTitlesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of books) map.set(b.id, b.title);
    return map;
  }, [books]);

  const bookPdfsByBookId = useMemo(() => buildBookPdfsByBookId(pdfFiles), [pdfFiles]);

  const preferredRankMap = useMemo(
    () => buildPreferredRankMap(preferredBookIds),
    [preferredBookIds],
  );

  const bookProjectMap = useMemo(() => buildBookProjectMap(books), [books]);

  const { bookChartStatsMap, activeBookPdfByBookId, bookChartCounts } = useMemo(
    () => buildLibraryBookModel(books, charts, pdfFiles, activeInstrument),
    [books, charts, pdfFiles, activeInstrument],
  );

  const isChartMissingInBookPdf = useCallback(
    (chart: Chart): boolean => {
      if (chart.chordChart || !chart.bookId) return false;
      const resolvedPdf = activeBookPdfByBookId.get(chart.bookId);
      return isBookPageMissingInPdf(chart.bookPage, resolvedPdf);
    },
    [activeBookPdfByBookId],
  );

  const selectedBook = currentBookId ? (bookMap.get(currentBookId) ?? null) : null;

  const isSelectedBookChordBook = useMemo(() => {
    if (!selectedBook) return false;
    if (selectedBook.id.startsWith('book:ireal-')) return true;
    const stats = bookChartStatsMap.get(selectedBook.id);
    return stats !== undefined && stats.total > 0 && stats.chordCount === stats.total;
  }, [selectedBook, bookChartStatsMap]);

  useEffect(() => {
    setShowMissing(false);
  }, [currentBookId]);

  const prevSelectionScopeRef = useRef<{ projectId: string | null; bookId: string | null } | null>(
    null,
  );
  useEffect(() => {
    const prev = prevSelectionScopeRef.current;
    prevSelectionScopeRef.current = { projectId: currentProjectId, bookId: currentBookId };
    if (prev === null) return;
    if (prev.projectId !== currentProjectId || prev.bookId !== currentBookId) {
      setSelectedChartIds(new Set());
    }
  }, [currentProjectId, currentBookId]);

  const openMetadataModal = useCallback(
    (target: { songId: string | null; chartId: string | null }) => {
      setSelectedChartIds(new Set());
      setEditingTarget(target);
    },
    [],
  );

  const closeMetadataModal = useCallback(() => {
    setSelectedChartIds(new Set());
    setEditingTarget(null);
  }, []);

  const activeBookPdf = selectedBook ? (activeBookPdfByBookId.get(selectedBook.id) ?? null) : null;

  const handleSaveBookAnchors = async (nextAnchors: PageAnchor[]) => {
    if (!activeBookPdf || isSavingOffset) return;
    setIsSavingOffset(true);
    try {
      await persistBookAnchors(activeBookPdf, nextAnchors);
    } finally {
      setIsSavingOffset(false);
    }
  };

  const handleMarkPageMissing = async (bookPage: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    setIsSavingOffset(true);
    try {
      await persistMarkBookPageMissing(activeBookPdf, bookPage);
    } finally {
      setIsSavingOffset(false);
    }
    showToast(`Marked book p. ${bookPage} missing in ${activeBookPdf.filename}`);
  };

  const handleRestoreMissingPage = async (bookPage: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    setIsSavingOffset(true);
    try {
      const updatedPdf = await persistRestoreMissingBookPage(activeBookPdf, bookPage);
      if (!updatedPdf.missingBookPages || updatedPdf.missingBookPages.length === 0) {
        setShowMissing(false);
      }
    } finally {
      setIsSavingOffset(false);
    }
    showToast(`Restored book p. ${bookPage} in ${activeBookPdf.filename}`);
  };

  const pdfMap = useMemo(() => {
    const map = new Map<string, PdfFile>();
    for (const p of pdfFiles) map.set(p.id, p);
    return map;
  }, [pdfFiles]);

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  // Available tags in current scope (for sleek filter pills)
  const availableTags = useMemo(() => {
    const tagSet = new Set<string>();
    const isBookScoped = selectedBook !== null;
    const isProjectScoped = !isBookScoped && currentProjectId !== null && scopeMode === 'project';
    for (const chart of charts) {
      if (isBookScoped && chart.bookId !== selectedBook.id) continue;
      if (isProjectScoped && !chartBelongsToProject(chart, currentProjectId, bookProjectMap)) {
        continue;
      }
      const song = songMap.get(chart.songId);
      if (song) {
        for (const t of song.tags) {
          if (t.trim()) tagSet.add(t.trim().toLowerCase());
        }
      }
      for (const t of chart.tags) {
        if (t.trim()) tagSet.add(t.trim().toLowerCase());
      }
    }
    return sortTagsCanonical(tagSet);
  }, [charts, songMap, selectedBook, currentProjectId, scopeMode, bookProjectMap]);

  // Query & tag matcher (uses shared pre-normalized search index + debounced query + #tag tokens)
  const q = debouncedSearchQuery.trim().toLowerCase();
  const { tagQueryTokens, textQueryTokens } = useMemo(() => {
    const rawTokens = debouncedSearchQuery.trim().split(/\s+/).filter(Boolean);
    const tagTokens: string[] = [];
    const textParts: string[] = [];
    for (const token of rawTokens) {
      if (token.startsWith('#')) {
        const stripped = token.slice(1).toLowerCase();
        if (stripped.length > 0) {
          tagTokens.push(stripped);
        }
      } else {
        textParts.push(token);
      }
    }
    const normText = normalizeSearchText(textParts.join(' '));
    return {
      tagQueryTokens: tagTokens,
      textQueryTokens: normText ? normText.split(' ').filter(Boolean) : [],
    };
  }, [debouncedSearchQuery]);

  const matchesQuery = useCallback(
    (chart: Chart): boolean => {
      const song = selectedTag || tagQueryTokens.length > 0 ? songMap.get(chart.songId) : undefined;
      if (selectedTag) {
        const hasSongTag = song?.tags.some((t) => t.trim().toLowerCase() === selectedTag) ?? false;
        const hasChartTag = chart.tags.some((t) => t.trim().toLowerCase() === selectedTag);
        if (!hasSongTag && !hasChartTag) return false;
      }
      if (tagQueryTokens.length > 0) {
        for (const token of tagQueryTokens) {
          const hasSongTag = song?.tags.some((t) => matchTagToken(t, token)) ?? false;
          const hasChartTag = chart.tags.some((t) => matchTagToken(t, token));
          if (!hasSongTag && !hasChartTag) return false;
        }
      }
      if (textQueryTokens.length === 0) return true;
      const chartHaystack = searchIndex.chartHaystackById.get(chart.id);
      if (chartHaystack) {
        return matchesQueryTokens(chartHaystack, textQueryTokens);
      }
      const songEntry = searchIndex.bySongId.get(chart.songId);
      return songEntry ? matchesQueryTokens(songEntry.fullHaystack, textQueryTokens) : false;
    },
    [textQueryTokens, tagQueryTokens, selectedTag, songMap, searchIndex],
  );

  // Classification into Main vs Other Projects
  const { mainGroups, otherGroups, totalMainChartCount } = useMemo(() => {
    const isBookScoped = selectedBook !== null;
    const isPacketScoped = !isBookScoped && selectedPacketPdfId !== null;
    const isProjectScoped =
      !isBookScoped && !isPacketScoped && currentProjectId !== null && scopeMode === 'project';
    const isAllProjectsDefault = !isBookScoped && !isPacketScoped && !isProjectScoped;
    const mainList: Chart[] = [];
    const otherList: Chart[] = [];

    for (const chart of charts) {
      if (!matchesQuery(chart)) continue;

      if (isBookScoped) {
        if (chart.bookId === selectedBook.id) {
          if (!showMissing && isBookPageMissingInPdf(chart.bookPage, activeBookPdf ?? undefined)) {
            continue;
          }
          mainList.push(chart);
        }
        continue;
      }

      if (isPacketScoped) {
        if (!chart.bookId && chart.pdfId === selectedPacketPdfId) {
          mainList.push(chart);
        }
        continue;
      }

      if (isChartMissingInBookPdf(chart)) continue;

      // Keep un-promoted flattened-setlist charts out of default "All Projects" browse when permanent
      // charts exist (still findable via search or under the Setlist Packets sidebar section).
      if (
        isAllProjectsDefault &&
        hasPermanentCharts &&
        q.length === 0 &&
        !chart.bookId &&
        chart.projectIds.length === 0 &&
        chart.pdfId &&
        flattenedPacketIdSet.has(chart.pdfId)
      ) {
        continue;
      }

      if (hasPdfCharts && hasChordCharts) {
        if (chartTypeFilter === 'pdf' && chart.chordChart) continue;
        if (chartTypeFilter === 'chords' && !chart.chordChart) continue;
      }

      const inCurrentProject = currentProjectId
        ? chartBelongsToProject(chart, currentProjectId, bookProjectMap)
        : true;

      if (!isProjectScoped || inCurrentProject) {
        mainList.push(chart);
      } else if (isProjectScoped && q.length > 0) {
        otherList.push(chart);
      }
    }

    const getChartOrderPage = (c: Chart): number =>
      c.bookPage ?? c.pdfStartPage ?? Number.MAX_SAFE_INTEGER;

    const groupCharts = (chartList: Chart[]): SongGroup[] => {
      const map = new Map<string, { song: Song; charts: Chart[] }>();
      for (const c of chartList) {
        let entry = map.get(c.songId);
        if (!entry) {
          const s = songMap.get(c.songId) ?? {
            id: c.songId,
            title: c.label || 'Untitled',
            normalizedTitle: (c.label || 'untitled').toLowerCase(),
            aliases: [],
            tags: [],
            updatedAt: c.updatedAt,
          };
          entry = { song: s, charts: [] };
          map.set(c.songId, entry);
        }
        entry.charts.push(c);
      }
      const sorted = Array.from(map.values());
      const priorityOptions = {
        preferredBookIds,
        preferredRankMap,
        activeInstrument,
        bookTitlesById,
        pdfFilesById: pdfMap,
        bookPdfsByBookId,
      };
      if (isBookScoped && bookSortMode === 'page') {
        for (const group of sorted) {
          group.charts.sort((a, b) => getChartOrderPage(a) - getChartOrderPage(b));
        }
        sorted.sort((a, b) => {
          const pageDiff =
            Math.min(...a.charts.map(getChartOrderPage)) -
            Math.min(...b.charts.map(getChartOrderPage));
          if (pageDiff !== 0) return pageDiff;
          return titleCollator.compare(a.song.title, b.song.title);
        });
      } else {
        for (const group of sorted) {
          if (group.charts.length > 1) {
            group.charts = sortChartsByPreference(group.charts, priorityOptions);
          }
        }
        sorted.sort((a, b) => titleCollator.compare(a.song.title, b.song.title));
      }
      return sorted;
    };

    return {
      mainGroups: groupCharts(mainList),
      otherGroups: groupCharts(otherList),
      totalMainChartCount: mainList.length,
    };
  }, [
    charts,
    selectedBook,
    activeBookPdf,
    showMissing,
    bookSortMode,
    currentProjectId,
    scopeMode,
    q,
    bookProjectMap,
    matchesQuery,
    isChartMissingInBookPdf,
    songMap,
    preferredBookIds,
    preferredRankMap,
    activeInstrument,
    bookTitlesById,
    pdfMap,
    bookPdfsByBookId,
    chartTypeFilter,
    hasPdfCharts,
    hasChordCharts,
    selectedPacketPdfId,
    hasPermanentCharts,
    flattenedPacketIdSet,
  ]);

  // Bulk actions handlers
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

  const handleToggleSelectGroup = (songId: string, sourceKind: LibraryRowSourceKind) => {
    const groupsSource = sourceKind === 'other' ? otherGroups : mainGroups;
    const group = groupsSource.find((candidate) => candidate.song.id === songId);
    if (!group) return;
    const ids = group.charts.map((c) => c.id);
    const allSelected = ids.every((id) => selectedChartIds.has(id));
    setSelectedChartIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const id of ids) next.delete(id);
      } else {
        for (const id of ids) next.add(id);
      }
      return next;
    });
  };

  const toggleSongExpand = (songId: string) => {
    setExpandedSongIds((prev) => {
      const next = new Set(prev);
      if (next.has(songId)) {
        next.delete(songId);
      } else {
        next.add(songId);
      }
      return next;
    });
  };

  const multiEditionSongIds = useMemo(
    () => mainGroups.filter((g) => g.charts.length > 1).map((g) => g.song.id),
    [mainGroups],
  );

  const allExpanded =
    multiEditionSongIds.length > 0 && multiEditionSongIds.every((id) => expandedSongIds.has(id));

  const handleToggleExpandAll = () => {
    if (allExpanded) {
      setExpandedSongIds(new Set());
    } else {
      setExpandedSongIds(new Set(multiEditionSongIds));
    }
  };

  const handleSelectAll = () => {
    const allIds = new Set<string>();
    for (const g of mainGroups) {
      for (const c of g.charts) {
        allIds.add(c.id);
      }
    }
    setSelectedChartIds(allIds);
  };

  const handleClearSelection = () => {
    setSelectedChartIds(new Set());
    setMobileSelectionMode(false);
  };

  const selectedDistinctSongIds = useMemo(() => {
    const ids = new Set<string>();
    for (const cid of selectedChartIds) {
      const chart = chartMap.get(cid);
      if (chart?.songId) {
        ids.add(chart.songId);
      }
    }
    return Array.from(ids);
  }, [selectedChartIds, chartMap]);

  const handleOpenMergeModal = () => {
    let selectedSongCount = 0;
    for (const id of selectedDistinctSongIds) {
      if (songMap.has(id)) selectedSongCount++;
    }
    if (selectedSongCount < 2) return;
    setOpenDialog({ kind: 'merge' });
  };

  const handleRemoveSongFromMerge = (songIdToRemove: string) => {
    const chartIdsToRemove = new Set(
      charts.filter((c) => c.songId === songIdToRemove).map((c) => c.id),
    );
    setSelectedChartIds((prev) => {
      const next = new Set(prev);
      for (const cid of chartIdsToRemove) {
        next.delete(cid);
      }
      return next;
    });
  };

  const handleMerged = (survivingSongId: string) => {
    setSelectedChartIds(new Set());
    setExpandedSongIds((prev) => {
      if (prev.has(survivingSongId)) return prev;
      const next = new Set(prev);
      next.add(survivingSongId);
      return next;
    });
  };

  const handleOpenQuickLabel = () => {
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const row of flatRows) {
      if (row.kind === 'single' || row.kind === 'subchart') {
        if (selectedChartIds.has(row.chart.id) && !seen.has(row.chart.id)) {
          seen.add(row.chart.id);
          orderedIds.push(row.chart.id);
        }
      } else if (row.kind === 'group') {
        for (const c of row.group.charts) {
          if (selectedChartIds.has(c.id) && !seen.has(c.id)) {
            seen.add(c.id);
            orderedIds.push(c.id);
          }
        }
      }
    }
    const queueIds = orderedIds.length > 0 ? orderedIds : Array.from(selectedChartIds);
    openQueueInReader(queueIds, { openLabelDock: true, queueLabel: 'Selected Charts' });
  };

  const handleOpenBulkMetadata = () => {
    if (selectedChartIds.size === 0) return;
    setOpenDialog({ kind: 'bulkMetadata' });
  };

  const handleOpenEditProject = (proj: Project) => {
    setOpenDialog({ kind: 'editProject', projectId: proj.id });
  };

  const flatRows = useMemo(
    () => flattenSongGroups(mainGroups, expandedSongIds),
    [mainGroups, expandedSongIds],
  );

  const otherFlatRows = useMemo(
    () => flattenSongGroups(otherGroups, expandedSongIds),
    [otherGroups, expandedSongIds],
  );

  const hasMainTable = totalMainChartCount > 0 || otherGroups.length > 0;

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

  useLayoutEffect(() => {
    persistedLibrarySearchQuery = searchQuery;
    persistedLibrarySelectedTag = selectedTag;
    persistedLibraryBookSortMode = bookSortMode;
    persistedLibraryChartTypeFilter = chartTypeFilter;
  }, [searchQuery, selectedTag, bookSortMode, chartTypeFilter]);

  useLayoutEffect(() => {
    persistedExpandedSongIds = new Set(expandedSongIds);
  }, [expandedSongIds]);

  const scrollResetKey = makeLibraryScrollResetKey(
    currentProjectId,
    currentBookId,
    searchQuery,
    selectedTag,
    bookSortMode,
    chartTypeFilter,
  );

  // Restore saved scroll position once on mount when returning from Stage Reader
  useEffect(() => {
    if (hasRestoredScrollRef.current || !hasMainTable || !listScrollRef.current) return;
    hasRestoredScrollRef.current = true;
    if (persistedLibraryScrollKey === scrollResetKey && persistedLibraryScrollTop > 0) {
      listScrollRef.current.scrollTop = persistedLibraryScrollTop;
      setScrollTop(persistedLibraryScrollTop);
    } else {
      persistedLibraryScrollKey = scrollResetKey;
    }
  }, [hasMainTable, scrollResetKey]);

  // Reset scroll position to top when user actively changes project/book/search/sort
  useEffect(() => {
    if (prevScrollResetKeyRef.current === scrollResetKey) return;
    prevScrollResetKeyRef.current = scrollResetKey;
    persistedLibraryScrollKey = scrollResetKey;
    persistedLibraryScrollTop = 0;
    setScrollTop(0);
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  }, [scrollResetKey]);

  const totalHeight = flatRows.length * rowHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const startIndex = Math.max(0, Math.floor(clampedScrollTop / rowHeight) - OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / rowHeight) + OVERSCAN * 2;
  const endIndex = Math.min(flatRows.length, startIndex + visibleCount);
  const topSpacerHeight = startIndex * rowHeight;
  const bottomSpacerHeight = Math.max(0, (flatRows.length - endIndex) * rowHeight);
  const visibleRows = flatRows.slice(startIndex, endIndex);

  const openChartFromLibraryContext = (targetChartId: string, sourceKind: LibraryRowSourceKind) => {
    const groupsSource = sourceKind === 'other' ? otherGroups : mainGroups;
    const isChartPlayable = (c: Chart) =>
      !(
        !c.chordChart &&
        selectedBook &&
        isBookPageMissingInPdf(c.bookPage, activeBookPdf ?? undefined)
      );

    const queueIds: string[] = [];
    for (const group of groupsSource) {
      const playable = group.charts.filter(isChartPlayable);
      if (playable.length === 0) continue;
      if (
        expandedSongIds.has(group.song.id) ||
        playable.some((c) => c.id === targetChartId && c.id !== playable[0].id)
      ) {
        for (const c of playable) {
          queueIds.push(c.id);
        }
      } else {
        queueIds.push(playable[0].id);
      }
    }

    const startIndex = queueIds.indexOf(targetChartId);
    const activeProject = currentProjectId
      ? projects.find((p) => p.id === currentProjectId)
      : undefined;
    const scopeName = selectedBook
      ? selectedBook.title
      : sourceKind === 'other'
        ? 'Other Projects'
        : activeProject
          ? activeProject.name
          : 'Library';
    const filterSuffix = [
      searchQuery.trim() ? `"${searchQuery.trim()}"` : '',
      selectedTag ? `#${selectedTag}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const queueLabel = filterSuffix ? `${scopeName} · ${filterSuffix}` : scopeName;

    if (startIndex >= 0 && queueIds.length > 0) {
      openQueueInReader(queueIds, {
        startIndex,
        fromBook: isBookFilterActive,
        queueLabel,
      });
    } else {
      openChartInReader(targetChartId, { fromBook: isBookFilterActive });
    }
  };

  const renderFlatRow = (row: FlatRow, sourceKind: LibraryRowSourceKind) => (
    <LibraryRow
      key={row.key}
      view={buildLibraryRowView(row, {
        bookMap,
        pdfMap,
        projectNameMap,
        selectedBook,
        activeBookPdf,
        selectedChartIds,
        expandedSongIds,
        publicDomainSongIds,
        mobileSelectionMode,
        multiEditionClickAction,
        isSavingOffset,
      })}
      sourceKind={sourceKind}
      onOpenChart={openChartFromLibraryContext}
      onToggleSelectChart={handleToggleSelectChart}
      onToggleSelectGroup={(songId) => handleToggleSelectGroup(songId, sourceKind)}
      onToggleExpand={toggleSongExpand}
      onEditMetadata={openMetadataModal}
      onMarkPageMissing={handleMarkPageMissing}
      onRestoreMissingPage={handleRestoreMissingPage}
      onRowPointerDown={handleRowPointerDown}
      onRowPointerMove={handleRowPointerMove}
      onRowPointerUp={cancelLongPress}
      onRowPointerCancel={cancelLongPress}
      consumeSuppressedClick={consumeSuppressedRowClick}
    />
  );

  return (
    <div className={styles.container}>
      <LibrarySidebar
        isDrawerOpen={isDrawerOpen}
        onCloseDrawer={() => setIsDrawerOpen(false)}
        selectedPacketPdfId={selectedPacketPdfId}
        onSelectPacket={setSelectedPacketPdfId}
        onBookSortModeChange={setBookSortMode}
        onOpenBookManager={() => setIsBookManagerOpen(true)}
        onOpenDuplicateTriage={() => setIsDuplicateTriageOpen(true)}
        onRequestDeletePacket={(pdfId) => setOpenDialog({ kind: 'deletePacket', pdfId })}
        offlineReady={offlineReady}
        cachingOffline={cachingOffline}
      />

      {/* Main Area */}
      <main className={styles.mainArea}>
        {/* Top Bar */}
        <div className={styles.topBar}>
          <button
            type="button"
            className={styles.menuBtn}
            onClick={() => setIsDrawerOpen(true)}
            aria-label="Open sidebar menu"
          >
            <IconMenu size={18} />
          </button>

          <div className={styles.searchContainer}>
            <input
              type="search"
              data-testid="library-search-input"
              className={styles.searchInput}
              placeholder="Search songs, composers, #tags, keys..."
              value={searchQuery}
              onInput={(e) => setSearchQuery(e.currentTarget.value)}
            />
          </div>

          {currentProjectId !== null && selectedBook === null && (
            <div className={styles.scopeToggleGroup}>
              <div className={styles.scopeToggle}>
                <button
                  type="button"
                  className={`${styles.scopeBtn} ${scopeMode === 'project' ? styles.scopeBtnActive : ''}`}
                  onClick={() => setScopeMode('project')}
                >
                  This Project
                </button>
                <button
                  type="button"
                  className={`${styles.scopeBtn} ${scopeMode === 'all' ? styles.scopeBtnActive : ''}`}
                  onClick={() => setScopeMode('all')}
                >
                  All Projects
                </button>
              </div>
              {(() => {
                const activeProj = projects.find((p) => p.id === currentProjectId);
                if (!activeProj) return null;
                return (
                  <button
                    type="button"
                    className={styles.editProjectIconBtn}
                    data-testid="edit-project-btn"
                    onClick={() => handleOpenEditProject(activeProj)}
                    title={`Edit project "${activeProj.name}"`}
                    aria-label={`Edit project ${activeProj.name}`}
                  >
                    <IconPencil size={14} />
                  </button>
                );
              })()}
            </div>
          )}

          {(availableTags.length > 0 ||
            selectedTag !== null ||
            (hasPdfCharts && hasChordCharts && selectedBook === null)) && (
            <div className={styles.topBarFilters}>
              {(availableTags.length > 0 || selectedTag !== null) && (
                <div className={styles.tagFilterWrap}>
                  <div
                    className={`${styles.tagFilterTriggerGroup} ${selectedTag ? styles.tagFilterTriggerGroupActive : ''}`}
                  >
                    <button
                      type="button"
                      data-testid="tag-filter-btn"
                      className={`${styles.tagFilterBtn} ${selectedTag ? styles.tagFilterBtnActive : ''}`}
                      aria-haspopup="listbox"
                      aria-expanded={isTagPopoverOpen}
                      onClick={() => setIsTagPopoverOpen((v) => !v)}
                    >
                      {selectedTag ? (
                        <span className={styles.tagFilterActiveLabel}>#{selectedTag}</span>
                      ) : (
                        <>
                          <span>Tags</span>
                          <IconChevronDown size={13} className={styles.tagFilterChevron} />
                        </>
                      )}
                    </button>
                    {selectedTag && (
                      <button
                        type="button"
                        data-testid="tag-filter-clear-btn"
                        className={styles.tagFilterClearBtn}
                        aria-label="Clear tag filter"
                        title="Clear tag filter"
                        onClick={() => {
                          setSelectedTag(null);
                          setIsTagPopoverOpen(false);
                        }}
                      >
                        <IconX size={12} />
                      </button>
                    )}
                  </div>

                  {isTagPopoverOpen && (
                    <>
                      <div
                        className={styles.tagPopoverBackdrop}
                        onClick={() => setIsTagPopoverOpen(false)}
                      />
                      <div
                        className={styles.tagFilterPopover}
                        data-testid="tag-filter-popover"
                        role="listbox"
                        aria-label="Filter by tag"
                      >
                        <button
                          type="button"
                          role="option"
                          aria-selected={selectedTag === null}
                          className={`${styles.tagFilterPill} ${selectedTag === null ? styles.tagFilterPillActive : ''}`}
                          onClick={() => {
                            setSelectedTag(null);
                            setIsTagPopoverOpen(false);
                          }}
                        >
                          All
                        </button>
                        {availableTags.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            role="option"
                            aria-selected={selectedTag === tag}
                            className={`${styles.tagFilterPill} ${selectedTag === tag ? styles.tagFilterPillActive : ''}`}
                            onClick={() => {
                              setSelectedTag(selectedTag === tag ? null : tag);
                              setIsTagPopoverOpen(false);
                            }}
                          >
                            {tag}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}

              {hasPdfCharts && hasChordCharts && selectedBook === null && (
                <div
                  className={styles.chartTypeFilter}
                  data-testid="chart-type-filter"
                  role="group"
                  aria-label="Filter by chart type"
                >
                  {(
                    [
                      { id: 'all', label: 'All' },
                      { id: 'pdf', label: 'PDFs' },
                      { id: 'chords', label: 'Chords' },
                    ] as const
                  ).map(({ id, label }) => {
                    const isActive = chartTypeFilter === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        className={`${styles.chartTypeBtn} ${isActive ? styles.chartTypeBtnActive : ''}`}
                        aria-pressed={isActive}
                        data-testid={`chart-type-${id}`}
                        onClick={() => setChartTypeFilter(id)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {cachingOffline && (
            <div className={styles.topBarCachingIndicator} data-testid="topbar-caching-indicator">
              <span
                className={`${styles.offlineStatusDot} ${styles.offlineStatusDotCaching}`}
                aria-hidden="true"
              />
              <span>Caching offline…</span>
            </div>
          )}

          <button
            type="button"
            data-testid="import-open-btn"
            className={styles.importBtn}
            onClick={() => setIsImportOpen(true)}
            aria-label="Import"
            title="Import PDFs, Chord Charts, or Bundles"
          >
            <span aria-hidden="true">+</span>
            <span className={styles.importBtnLabel}> Import</span>
          </button>
        </div>

        {/* Bulk Action Bar */}
        {selectedChartIds.size > 0 && (
          <LibraryBulkBar
            selectedChartIds={selectedChartIds}
            selectedDistinctSongIds={selectedDistinctSongIds}
            isMoreOpen={bulkMoreOpen}
            onMoreOpenChange={setBulkMoreOpen}
            onSelectAll={handleSelectAll}
            onClearSelection={handleClearSelection}
            onOpenBulkMetadata={handleOpenBulkMetadata}
            onOpenQuickLabel={handleOpenQuickLabel}
            onOpenMerge={handleOpenMergeModal}
            onOpenDialog={(kind) => setOpenDialog({ kind })}
            onCompleted={() => setSelectedChartIds(new Set())}
            showToast={showToast}
          />
        )}

        {/* Song-Grouped List Area */}
        <div className={styles.listContainer}>
          {selectedPacketPdf && !selectedBook && (
            <section className={styles.bookBanner} data-testid="packet-view-banner">
              <div className={styles.bookBannerTop}>
                <div className={styles.chordBookHeaderInfo}>
                  <h2 className={styles.bookBannerTitle}>{selectedPacketPdf.filename}</h2>
                  <span className={styles.chordBookSubtitle}>
                    Setlist Packet ·{' '}
                    {(packetChartCounts.get(selectedPacketPdf.id) ?? 0).toLocaleString()}{' '}
                    {(packetChartCounts.get(selectedPacketPdf.id) ?? 0) === 1 ? 'chart' : 'charts'}
                  </span>
                </div>
                <div className={styles.chordBookActions}>
                  <button
                    type="button"
                    className={styles.chordBookActionBtn}
                    data-testid="packet-view-all-btn"
                    onClick={() => setSelectedPacketPdfId(null)}
                  >
                    View All
                  </button>
                  <button
                    type="button"
                    className={`${styles.chordBookActionBtn} ${styles.chordBookDeleteBtn}`}
                    data-testid="packet-banner-delete-btn"
                    onClick={() =>
                      setOpenDialog({ kind: 'deletePacket', pdfId: selectedPacketPdf.id })
                    }
                  >
                    Delete Packet
                  </button>
                </div>
              </div>
            </section>
          )}
          <BookViewBanner
            selectedBook={selectedBook}
            activeBookPdf={activeBookPdf}
            isSelectedBookChordBook={isSelectedBookChordBook}
            bookChartCount={selectedBook ? (bookChartCounts.get(selectedBook.id) ?? 0) : 0}
            bookSortMode={bookSortMode}
            onBookSortModeChange={setBookSortMode}
            showMissing={showMissing}
            onShowMissingChange={setShowMissing}
            isSavingOffset={isSavingOffset}
            onSaveBookAnchors={handleSaveBookAnchors}
            onRestoreMissingPage={handleRestoreMissingPage}
            onOpenBookManager={() => setIsBookManagerOpen(true)}
            showToast={showToast}
          />

          {totalMainChartCount === 0 && otherGroups.length === 0 ? (
            !isHydrated ? null : songs.length === 0 &&
              books.length === 0 &&
              !onboardingDismissed &&
              !selectedBook &&
              !searchQuery ? (
              <OnboardingGuide
                variant="inline"
                onDismiss={() => {
                  dismissOnboarding();
                  setOnboardingDismissed(true);
                }}
                onOpenBookManager={() => setIsBookManagerOpen(true)}
                onOpenImport={() => setIsImportOpen(true)}
              />
            ) : (
              <div className={styles.emptyState}>
                <h3 className={styles.emptyStateTitle}>
                  {q
                    ? 'No songs found'
                    : selectedBook
                      ? 'No charts indexed in this book'
                      : 'Your library is empty'}
                </h3>
                <p className={styles.emptyStateText}>
                  {q
                    ? `No sheet music matching "${searchQuery}".`
                    : selectedBook
                      ? `No charts are currently linked to "${selectedBook.title}".`
                      : 'Import PDF charts, chord charts, or a .igbset setlist to get started.'}
                </p>
                {!q && !selectedBook && (
                  <button
                    type="button"
                    className={styles.importBtn}
                    onClick={() => setIsImportOpen(true)}
                  >
                    + Import Music
                  </button>
                )}
              </div>
            )
          ) : (
            <>
              <div
                className={styles.tableWrapper}
                data-mobile-selecting={isMobileSelecting ? 'true' : 'false'}
              >
                <div className={styles.tableHeader}>
                  <label className={styles.checkboxCell}>
                    <input
                      type="checkbox"
                      className={styles.rowCheckbox}
                      checked={
                        totalMainChartCount > 0 && selectedChartIds.size === totalMainChartCount
                      }
                      ref={(el) => {
                        if (el) {
                          el.indeterminate =
                            selectedChartIds.size > 0 &&
                            selectedChartIds.size < totalMainChartCount;
                        }
                      }}
                      onChange={() => {
                        if (selectedChartIds.size === totalMainChartCount) {
                          handleClearSelection();
                        } else {
                          handleSelectAll();
                        }
                      }}
                      aria-label="Select all charts"
                    />
                  </label>
                  <div className={styles.headerTitle}>
                    <span>Title</span>
                    {multiEditionSongIds.length > 0 && (
                      <button
                        type="button"
                        data-testid="toggle-expand-all-btn"
                        className={styles.expandAllBtn}
                        onClick={handleToggleExpandAll}
                      >
                        {allExpanded ? 'Collapse All' : 'Expand All'}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="mobile-select-mode-btn"
                      className={`${styles.expandAllBtn} ${styles.mobileSelectToggleBtn} ${isMobileSelecting ? styles.mobileSelectToggleBtnActive : ''}`}
                      onClick={() => {
                        if (isMobileSelecting) {
                          handleClearSelection();
                        } else {
                          setMobileSelectionMode(true);
                        }
                      }}
                    >
                      {isMobileSelecting ? 'Done' : 'Select'}
                    </button>
                  </div>
                  <div className={styles.headerKey}>Key</div>
                  <div className={styles.headerPages}>Pages</div>
                  <div className={styles.headerSource}>
                    {selectedBook && !isSelectedBookChordBook ? 'Book Page' : 'Source'}
                  </div>
                  <div className={styles.headerAction}></div>
                </div>
                <div
                  ref={listScrollRef}
                  className={styles.tableBody}
                  data-testid="library-table-body"
                  onScroll={(e) => {
                    const nextTop = e.currentTarget.scrollTop;
                    if (!hasRestoredScrollRef.current && nextTop === 0) return;
                    persistedLibraryScrollTop = nextTop;
                    if (
                      (nextTop === 0 && scrollTop !== 0) ||
                      Math.floor(nextTop / rowHeight) !== Math.floor(scrollTop / rowHeight)
                    ) {
                      setScrollTop(nextTop);
                    }
                  }}
                >
                  {topSpacerHeight > 0 && (
                    <div
                      className={styles.virtualFlowSpacer}
                      style={{ height: `${topSpacerHeight}px` }}
                      aria-hidden="true"
                    />
                  )}
                  {visibleRows.map((row) => renderFlatRow(row, 'main'))}
                  {bottomSpacerHeight > 0 && (
                    <div
                      className={styles.virtualFlowSpacer}
                      style={{ height: `${bottomSpacerHeight}px` }}
                      aria-hidden="true"
                    />
                  )}
                </div>
              </div>

              {/* Secondary Cross-Project Section */}
              {otherGroups.length > 0 && (
                <section className={styles.otherProjectsSection}>
                  <div className={styles.otherProjectsHeader}>
                    <h3 className={styles.otherProjectsTitle}>
                      Also in other projects (
                      {otherGroups.reduce((acc, g) => acc + g.charts.length, 0)})
                    </h3>
                  </div>
                  <div className={styles.otherTableWrapper}>
                    <div className={styles.otherTableBody}>
                      {otherFlatRows
                        .slice(0, MAX_OTHER_PROJECT_ROWS)
                        .map((row) => renderFlatRow(row, 'other'))}
                      {otherFlatRows.length > MAX_OTHER_PROJECT_ROWS && (
                        <div
                          data-testid="other-projects-truncated"
                          style={{
                            padding: 'var(--space-2) var(--space-3)',
                            color: 'var(--text-muted)',
                            fontSize: 'var(--font-size-xs)',
                            textAlign: 'center',
                          }}
                        >
                          Showing first {MAX_OTHER_PROJECT_ROWS} matches from other projects —
                          narrow your search to see more
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </main>

      {/* Import Modal */}
      {isImportOpen && (
        <LazyImportModal
          open={isImportOpen}
          onClose={() => {
            setIsImportOpen(false);
            setSharedImportPayload(null);
          }}
          defaultProjectId={currentProjectId}
          initialFiles={sharedImportPayload?.files}
          initialIrealLink={sharedImportPayload?.irealLink}
          onInitialConsumed={() => setSharedImportPayload(null)}
        />
      )}

      {/* Metadata Modal */}
      {editingTarget !== null && (
        <LazyMetadataModal
          open
          songId={editingTarget.songId}
          chartId={editingTarget.chartId}
          onClose={closeMetadataModal}
        />
      )}

      {/* Book Manager Modal */}
      {isBookManagerOpen && (
        <LazyBookManagerModal
          open={isBookManagerOpen}
          onClose={() => setIsBookManagerOpen(false)}
        />
      )}

      {/* Duplicate Triage Modal */}
      {isDuplicateTriageOpen && (
        <LazyDuplicateTriageModal
          open={isDuplicateTriageOpen}
          onClose={() => setIsDuplicateTriageOpen(false)}
        />
      )}

      {/* Merge Songs Confirmation Modal */}
      {openDialog?.kind === 'merge' && (
        <MergeSongsDialog
          selectedDistinctSongIds={selectedDistinctSongIds}
          onClose={() => setOpenDialog(null)}
          onRemoveSong={handleRemoveSongFromMerge}
          onMerged={handleMerged}
          showToast={showToast}
        />
      )}

      {/* Edit Project Modal */}
      {openDialog?.kind === 'editProject' && (
        <EditProjectDialog
          projectId={openDialog.projectId}
          onClose={() => setOpenDialog(null)}
          showToast={showToast}
        />
      )}

      {/* Bulk Edit Metadata Modal */}
      {openDialog?.kind === 'bulkMetadata' && (
        <BulkMetadataDialog
          selectedChartIds={selectedChartIds}
          selectedDistinctSongIds={selectedDistinctSongIds}
          onClose={() => setOpenDialog(null)}
          onCompleted={() => setSelectedChartIds(new Set())}
          showToast={showToast}
        />
      )}

      {/* Inline New Setlist from Selection Modal */}
      {openDialog?.kind === 'bulkNewSetlist' && (
        <BulkNewSetlistDialog
          selectedChartIds={selectedChartIds}
          currentProjectId={currentProjectId}
          onClose={() => setOpenDialog(null)}
          onCompleted={() => setSelectedChartIds(new Set())}
          showToast={showToast}
        />
      )}

      {/* Inline New Project from Selection Modal */}
      {openDialog?.kind === 'bulkNewProject' && (
        <BulkNewProjectDialog
          selectedChartIds={selectedChartIds}
          onClose={() => setOpenDialog(null)}
          onCompleted={() => setSelectedChartIds(new Set())}
          showToast={showToast}
        />
      )}

      {/* Delete Setlist Packet Confirmation Modal */}
      {openDialog?.kind === 'deletePacket' && (
        <DeletePacketDialog
          pdfId={openDialog.pdfId}
          onClose={() => setOpenDialog(null)}
          onDeleted={(pdfId) => {
            if (selectedPacketPdfId === pdfId) {
              setSelectedPacketPdfId(null);
            }
          }}
        />
      )}

      {/* Toast Notification */}
      {toastMessage && (
        <output className={styles.toastBanner} data-testid="library-toast" aria-live="polite">
          {toastMessage}
        </output>
      )}
    </div>
  );
}
