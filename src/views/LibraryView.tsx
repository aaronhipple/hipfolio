import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  dismissOnboarding,
  isOnboardingDismissed,
  OnboardingGuide,
} from '../components/OnboardingGuide';
import { isBookPageMissingInPdf } from '../engine/bookPageResolver';
import { buildBookPdfsByBookId, buildPreferredRankMap } from '../engine/chartPriority';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { usePwaUpdate } from '../hooks/usePwaUpdate';
import type { Book, Chart, PageAnchor, PdfFile, Project, Song } from '../model/types';
import { isPublicDomainUS } from '../services/metadataService';
import {
  activeView,
  booksSignal,
  buildBookProjectMap,
  chartsSignal,
  isHydratedSignal,
  openChartInReader,
  openQueueInReader,
  type PendingShareImport,
  pdfFilesSignal,
  pendingLibraryModalSignal,
  pendingShareImportsSignal,
  projectsSignal,
  searchIndexSignal,
  selectedBookId,
  selectedProjectId,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { productionRestoreView, USE_PRODUCTION_RESTORE } from '../state/productionRestore';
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
import { LibraryTopBar } from './library/LibraryTopBar';
import {
  FINE_POINTER_QUERY,
  MAX_OTHER_PROJECT_ROWS,
  ROW_HEIGHT_COARSE,
  ROW_HEIGHT_FINE,
} from './library/libraryConstants';
import {
  buildLibraryGrouping,
  getAvailableLibraryTags,
  tokenizeLibraryQuery,
} from './library/libraryGrouping';
import type { FlatRow } from './library/libraryModel';
import {
  buildLibraryBookModel,
  buildLibraryPacketModel,
  flattenSongGroups,
  makeLibraryScrollResetKey,
} from './library/libraryModel';
import { buildLibraryRowView } from './library/libraryRowModel';
import { libraryViewMemory } from './library/libraryViewMemory';
import { useLibraryFilters } from './library/useLibraryFilters';
import { useLibrarySelection } from './library/useLibrarySelection';
import { useLibraryWindowing } from './library/useLibraryWindowing';

const LazyImportModal = createLazyComponent(
  () => import('../components/ImportModal').then((m) => m.ImportModal),
  { dialogPending: true },
);
const LazyMetadataModal = createLazyComponent(
  () => import('../components/MetadataModal').then((m) => m.MetadataModal),
  { dialogPending: true },
);
const LazyBookManagerModal = createLazyComponent(
  () => import('../components/BookManagerModal').then((m) => m.BookManagerModal),
  { dialogPending: true },
);
const LazyDuplicateTriageModal = createLazyComponent(
  () => import('../components/DuplicateTriageModal').then((m) => m.DuplicateTriageModal),
  { dialogPending: true },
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

function deferSharedReview(restore: typeof productionRestoreView.value): boolean {
  // Work can outlive the modal. The Library owner can still present its receipt after
  // reopening; leave subsequent payloads in the FIFO until that receipt is dismissed.
  return (
    USE_PRODUCTION_RESTORE &&
    Boolean(
      restore.work || (restore.entry === 'library-import' && restore.status?.phase === 'published'),
    )
  );
}

export function LibraryView() {
  const rowHeight = usePointerRowHeight();
  const { offlineReady, cachingOffline } = usePwaUpdate();
  const {
    searchQuery,
    setSearchQuery,
    debouncedSearchQuery,
    selectedTag,
    setSelectedTag,
    bookSortMode,
    setBookSortMode,
  } = useLibraryFilters();
  const [isTagPopoverOpen, setIsTagPopoverOpen] = useState(false);
  const [showMissing, setShowMissing] = useState(false);
  const [isSavingOffset, setIsSavingOffset] = useState(false);
  const [selectedPacketPdfId, setSelectedPacketPdfId] = useState<string | null>(null);
  const [openDialog, setOpenDialog] = useState<LibraryDialog | null>(null);
  const closeDialog = useCallback((kind: LibraryDialog['kind']) => {
    setOpenDialog((current) => (current?.kind === kind ? null : current));
  }, []);
  const [bulkMoreOpen, setBulkMoreOpen] = useState(false);
  const [importSession, setImportSession] = useState<PendingShareImport | 'local' | null>(null);
  const sharedReviewDeferred = deferSharedReview(productionRestoreView.value);
  const sharedImportPayload =
    importSession === 'local' || sharedReviewDeferred ? null : importSession;
  const isImportOpen = importSession === 'local' || sharedImportPayload !== null;
  const openImport = useCallback(() => {
    setImportSession((current) =>
      deferSharedReview(productionRestoreView.peek()) ? 'local' : (current ?? 'local'),
    );
  }, []);
  const [isBookManagerOpen, setIsBookManagerOpen] = useState(false);
  const [isDuplicateTriageOpen, setIsDuplicateTriageOpen] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() =>
    isOnboardingDismissed(),
  );
  const pendingLibraryModal = pendingLibraryModalSignal.value;
  const nextSharedImport = pendingShareImportsSignal.value[0];

  useEffect(() => {
    if (pendingLibraryModal === 'import') {
      openImport();
      pendingLibraryModalSignal.value = null;
    } else if (pendingLibraryModal === 'bookManager') {
      setIsBookManagerOpen(true);
      pendingLibraryModalSignal.value = null;
    }
  }, [pendingLibraryModal, openImport]);
  const [editingTarget, setEditingTarget] = useState<{
    songId: string | null;
    chartId: string | null;
  } | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [expandedSongIds, setExpandedSongIds] = useState<Set<string>>(
    () => new Set(libraryViewMemory.expandedSongIds),
  );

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

  const {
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
  } = useLibrarySelection({ currentProjectId, currentBookId });

  const hasActiveOverlay =
    openDialog !== null ||
    bulkMoreOpen ||
    isTagPopoverOpen ||
    isImportOpen ||
    isBookManagerOpen ||
    isDuplicateTriageOpen ||
    editingTarget !== null ||
    isDrawerOpen;

  useEffect(() => {
    if (hasActiveOverlay || pendingLibraryModal || sharedReviewDeferred) return;
    if (activeView.peek() !== 'library' || deferSharedReview(productionRestoreView.peek())) return;
    if (!nextSharedImport || pendingShareImportsSignal.peek()[0] !== nextSharedImport) return;
    setImportSession((current) => current ?? nextSharedImport);
  }, [hasActiveOverlay, pendingLibraryModal, sharedReviewDeferred, nextSharedImport]);

  useEscapeKey(
    () => handleClearSelection(),
    (selectedChartIds.size > 0 || mobileSelectionMode) && !hasActiveOverlay,
  );

  const isMobileSelecting = mobileSelectionMode || selectedChartIds.size > 0;

  useEffect(() => {
    if (selectedChartIds.size === 0) {
      setBulkMoreOpen(false);
    }
  }, [selectedChartIds.size]);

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
  const bookProjectIds = selectedBook?.projectIds;
  const originProjectId =
    currentProjectId ?? (bookProjectIds?.length === 1 ? bookProjectIds[0] : undefined);

  const isSelectedBookChordBook = useMemo(() => {
    if (!selectedBook) return false;
    if (selectedBook.id.startsWith('book:ireal-')) return true;
    const stats = bookChartStatsMap.get(selectedBook.id);
    return stats !== undefined && stats.total > 0 && stats.chordCount === stats.total;
  }, [selectedBook, bookChartStatsMap]);

  useEffect(() => {
    setShowMissing(false);
  }, [currentBookId]);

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
  const availableTags = useMemo(
    () =>
      getAvailableLibraryTags({
        charts,
        songMap,
        selectedBook,
        currentProjectId,
        bookProjectMap,
      }),
    [charts, songMap, selectedBook, currentProjectId, bookProjectMap],
  );

  // Query & tag matcher (uses shared pre-normalized search index + debounced query + #tag tokens)
  const query = useMemo(() => tokenizeLibraryQuery(debouncedSearchQuery), [debouncedSearchQuery]);
  const { q } = query;

  // Classification into Main vs Other Projects
  const { mainGroups, otherGroups, totalMainChartCount } = useMemo(
    () =>
      buildLibraryGrouping({
        charts,
        songMap,
        searchIndex,
        query,
        selectedTag,
        bookSortMode,
        currentProjectId,
        selectedBook,
        activeBookPdf,
        selectedPacketPdfId,
        flattenedPacketIdSet,
        hasPermanentCharts,
        bookProjectMap,
        isChartMissingInBookPdf,
        isBookPageMissingInPdf,
        preferredBookIds,
        preferredRankMap,
        activeInstrument,
        bookTitlesById,
        pdfMap,
        bookPdfsByBookId,
        showMissing,
      }),
    [
      charts,
      selectedBook,
      activeBookPdf,
      showMissing,
      bookSortMode,
      currentProjectId,
      query,
      bookProjectMap,
      searchIndex,
      selectedTag,
      isChartMissingInBookPdf,
      isBookPageMissingInPdf,
      songMap,
      preferredBookIds,
      preferredRankMap,
      activeInstrument,
      bookTitlesById,
      pdfMap,
      bookPdfsByBookId,
      selectedPacketPdfId,
      hasPermanentCharts,
      flattenedPacketIdSet,
    ],
  );

  // Bulk actions handlers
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
    openQueueInReader(queueIds, {
      openLabelDock: true,
      queueLabel: 'Selected Charts',
      originProjectId,
    });
  };

  const handleOpenBulkMetadata = () => {
    if (selectedChartIds.size === 0) return;
    setOpenDialog({ kind: 'bulkMetadata' });
  };

  const handleOpenEditProject = (proj: Project) => {
    setOpenDialog({ kind: 'editProject', projectId: proj.id });
  };

  const activeProject =
    currentProjectId !== null
      ? (projects.find((project) => project.id === currentProjectId) ?? null)
      : null;
  const showEditProject = activeProject !== null && selectedBook === null;

  const flatRows = useMemo(
    () => flattenSongGroups(mainGroups, expandedSongIds),
    [mainGroups, expandedSongIds],
  );

  const otherFlatRows = useMemo(
    () => flattenSongGroups(otherGroups, expandedSongIds),
    [otherGroups, expandedSongIds],
  );

  const hasMainTable = totalMainChartCount > 0;
  const hasOnlyOtherProjectResults = !hasMainTable && otherGroups.length > 0;

  useLayoutEffect(() => {
    libraryViewMemory.expandedSongIds = new Set(expandedSongIds);
  }, [expandedSongIds]);

  const scrollResetKey = makeLibraryScrollResetKey(
    currentProjectId,
    currentBookId,
    searchQuery,
    selectedTag,
    bookSortMode,
  );

  const { listScrollRef, onScroll, visibleRows, topSpacerHeight, bottomSpacerHeight } =
    useLibraryWindowing({
      flatRows,
      rowHeight,
      hasMainTable,
      scrollResetKey,
    });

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
        originProjectId,
        queueLabel,
      });
    } else {
      openChartInReader(targetChartId, { fromBook: isBookFilterActive, originProjectId });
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
      <div inert={isImportOpen} style={{ display: 'contents' }}>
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
      </div>

      {/* Main Area */}
      <main className={styles.mainArea} inert={isImportOpen}>
        {/* Top Bar */}
        <LibraryTopBar
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          selectedTag={selectedTag}
          onSelectedTagChange={setSelectedTag}
          availableTags={availableTags}
          isTagPopoverOpen={isTagPopoverOpen}
          onTagPopoverOpenChange={setIsTagPopoverOpen}
          onToggleTagPopover={() => setIsTagPopoverOpen((open) => !open)}
          onOpenDrawer={() => setIsDrawerOpen(true)}
          activeProject={activeProject}
          showEditProject={showEditProject}
          onEditProject={handleOpenEditProject}
          onOpenImport={openImport}
          cachingOffline={cachingOffline}
        />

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
        <div
          className={`${styles.listContainer} ${hasOnlyOtherProjectResults ? styles.listContainerExternalOnly : ''}`}
        >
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
                onOpenImport={openImport}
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
                  <button type="button" className={styles.importBtn} onClick={openImport}>
                    + Import Music
                  </button>
                )}
              </div>
            )
          ) : (
            <>
              {hasMainTable && (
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
                    onScroll={onScroll}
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
              )}

              {hasOnlyOtherProjectResults && (
                <div
                  className={styles.noLocalMatches}
                  data-testid="no-local-project-matches"
                  role="status"
                >
                  No matches in this project
                </div>
              )}

              {/* Secondary Cross-Project Section */}
              {otherGroups.length > 0 && (
                <section
                  className={`${styles.otherProjectsSection} ${hasOnlyOtherProjectResults ? styles.otherProjectsSectionExpanded : ''}`}
                  data-testid="other-projects-section"
                >
                  <div className={styles.otherProjectsHeader}>
                    <h3 className={styles.otherProjectsTitle}>
                      Other projects ({otherGroups.length})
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
          open
          onClose={() => setImportSession(null)}
          defaultProjectId={currentProjectId}
          initialFiles={sharedImportPayload?.files}
          initialIrealLink={sharedImportPayload?.irealLink}
          onInitialConsumed={() => {
            // A lazy dialog can mount after a restore has taken the slot. Don't
            // hand off or dequeue the payload until the mounted dialog can use it.
            const pending = pendingShareImportsSignal.peek();
            if (
              !sharedImportPayload ||
              pending[0] !== sharedImportPayload ||
              activeView.peek() !== 'library' ||
              deferSharedReview(productionRestoreView.peek())
            )
              return false;
            pendingShareImportsSignal.value = pending.slice(1);
            setImportSession((current) => (current === sharedImportPayload ? 'local' : current));
            return true;
          }}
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
          onClose={() => closeDialog('merge')}
          onRemoveSong={handleRemoveSongFromMerge}
          onMerged={handleMerged}
          showToast={showToast}
        />
      )}

      {/* Edit Project Modal */}
      {openDialog?.kind === 'editProject' && (
        <EditProjectDialog
          projectId={openDialog.projectId}
          onClose={() => closeDialog('editProject')}
          showToast={showToast}
        />
      )}

      {/* Keep write owners mounted so dismissal does not reset their in-flight guards. */}
      <BulkMetadataDialog
        open={openDialog?.kind === 'bulkMetadata'}
        selectedChartIds={selectedChartIds}
        selectedDistinctSongIds={selectedDistinctSongIds}
        onClose={() => closeDialog('bulkMetadata')}
        onCompleted={() => setSelectedChartIds(new Set())}
        showToast={showToast}
      />

      {/* Inline New Setlist from Selection Modal */}
      {openDialog?.kind === 'bulkNewSetlist' && (
        <BulkNewSetlistDialog
          selectedChartIds={selectedChartIds}
          currentProjectId={currentProjectId}
          onClose={() => closeDialog('bulkNewSetlist')}
          onCompleted={() => setSelectedChartIds(new Set())}
          showToast={showToast}
        />
      )}

      {/* Inline New Project from Selection Modal */}
      <BulkNewProjectDialog
        open={openDialog?.kind === 'bulkNewProject'}
        selectedChartIds={selectedChartIds}
        onClose={() => closeDialog('bulkNewProject')}
        onCompleted={() => setSelectedChartIds(new Set())}
        showToast={showToast}
      />

      {/* Delete Setlist Packet Confirmation Modal */}
      <DeletePacketDialog
        pdfId={openDialog?.kind === 'deletePacket' ? openDialog.pdfId : null}
        onClose={() => closeDialog('deletePacket')}
        onDeleted={(pdfId) => {
          if (selectedPacketPdfId === pdfId) {
            setSelectedPacketPdfId(null);
          }
        }}
      />

      {/* Toast Notification */}
      {toastMessage && (
        <output className={styles.toastBanner} data-testid="library-toast" aria-live="polite">
          {toastMessage}
        </output>
      )}
    </div>
  );
}
