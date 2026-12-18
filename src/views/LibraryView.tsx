import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  IconArrowLeftRight,
  IconBookOpen,
  IconChevronDown,
  IconChevronRight,
  IconCircleSlash,
  IconLayers,
  IconListMusic,
  IconMenu,
  IconPencil,
  IconSettings,
  IconX,
} from '../components/Icons';
import {
  dismissOnboarding,
  isOnboardingDismissed,
  OnboardingGuide,
} from '../components/OnboardingGuide';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../engine/bookPageResolver';
import {
  buildBookPdfsByBookId,
  buildPreferredRankMap,
  sortChartsByPreference,
} from '../engine/chartPriority';
import { matchesQueryTokens, normalizeSearchText } from '../engine/searchIndex';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { usePwaUpdate } from '../hooks/usePwaUpdate';
import { ChartSchema, SongSchema } from '../model/schemas';
import type {
  Book,
  Chart,
  InstrumentTransposition,
  PageAnchor,
  PdfFile,
  Project,
  Setlist,
  Song,
} from '../model/types';
import {
  clearBookProjectAssignments,
  deleteChartsAtomically,
  deleteChordBook,
  deleteFlattenedPacketAtomically,
  deleteProjectAtomically,
} from '../services/integrityService';
import { isPublicDomainUS, mergeSongs } from '../services/metadataService';
import {
  booksSignal,
  buildBookProjectMap,
  chartBelongsToProject,
  chartsSignal,
  isHydratedSignal,
  openChartInReader,
  openQueueInReader,
  openSetlist,
  openSettings,
  openTransfer,
  pdfFilesSignal,
  pendingLibraryModalSignal,
  pendingShareImportSignal,
  projectsSignal,
  searchIndexSignal,
  selectedBookId,
  selectedProjectId,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { db, putPdfFile, putProject, putSetlist } from '../storage/db';
import { createLazyComponent } from '../utils/lazyComponent';
import styles from './LibraryView.module.css';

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

const PALETTE = [
  '#38bdf8',
  '#34d399',
  '#f472b6',
  '#fbbf24',
  '#a78bfa',
  '#fb923c',
  '#4ade80',
  '#e879f9',
];

const FINE_POINTER_QUERY = '(pointer: fine) and (hover: hover)';
const QUICK_BULK_TAGS = [
  'swing',
  'ballad',
  'bossa',
  'latin',
  'funk',
  'blues',
  'waltz',
  'bebop',
  'trad',
  'holiday',
] as const;
const ROW_HEIGHT_FINE = 38;
const ROW_HEIGHT_COARSE = 58;
const OVERSCAN = 12;
const FALLBACK_VIEWPORT_HEIGHT = 600;
const MAX_OTHER_PROJECT_ROWS = 100;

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

const titleCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

const SIDEBAR_COLLAPSE_STORAGE_KEY = 'hipfolio.sidebar.collapsed';

type SidebarSectionKey = 'projects' | 'books' | 'chordBooks' | 'setlists' | 'packets';

function loadCollapsedSections(): Record<SidebarSectionKey, boolean> {
  try {
    const raw = window.localStorage?.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Record<SidebarSectionKey, boolean>>;
      return {
        projects: Boolean(parsed.projects),
        books: Boolean(parsed.books),
        chordBooks: Boolean(parsed.chordBooks),
        setlists: Boolean(parsed.setlists),
        packets: Boolean(parsed.packets),
      };
    }
  } catch {
    // ignore storage errors
  }
  return { projects: false, books: false, chordBooks: false, setlists: false, packets: false };
}
const CANONICAL_TAG_ORDER = [
  'swing',
  'ballad',
  'bossa',
  'latin',
  'waltz',
  'blues',
  'funk',
  'bebop',
  'trad',
  'holiday',
];

function sortTagsCanonical(tags: Iterable<string>): string[] {
  const rank = new Map(CANONICAL_TAG_ORDER.map((t, i) => [t, i]));
  return Array.from(tags).sort((a, b) => {
    const ra = rank.get(a.toLowerCase()) ?? 999;
    const rb = rank.get(b.toLowerCase()) ?? 999;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

type LibraryBookSortMode = 'page' | 'alpha';
type LibraryChartTypeFilter = 'all' | 'pdf' | 'chords';

let persistedLibraryScrollTop = 0;
let persistedLibraryScrollKey: string | null = null;
let persistedLibrarySearchQuery = '';
let persistedLibrarySelectedTag: string | null = null;
let persistedLibraryBookSortMode: LibraryBookSortMode = 'page';
let persistedLibraryChartTypeFilter: LibraryChartTypeFilter = 'all';
let persistedExpandedSongIds: Set<string> = new Set();

function makeLibraryScrollResetKey(
  projectId: string | null,
  bookId: string | null,
  search: string,
  tag: string | null,
  sortMode: LibraryBookSortMode,
  chartType: LibraryChartTypeFilter,
): string {
  return `${projectId ?? ''}|${bookId ?? ''}|${search}|${tag ?? ''}|${sortMode}|${chartType}`;
}

interface SongGroup {
  song: Song;
  charts: Chart[];
}

type FlatRow =
  | { kind: 'single'; key: string; group: SongGroup; chart: Chart }
  | { kind: 'group'; key: string; group: SongGroup; isExpanded: boolean }
  | { kind: 'subchart'; key: string; group: SongGroup; chart: Chart; idx: number };

function flattenSongGroups(groups: SongGroup[], expandedIds: Set<string>): FlatRow[] {
  const rows: FlatRow[] = [];
  for (const group of groups) {
    if (group.charts.length === 1) {
      rows.push({
        kind: 'single',
        key: `single:${group.song.id}`,
        group,
        chart: group.charts[0],
      });
    } else {
      const isExpanded = expandedIds.has(group.song.id);
      rows.push({
        kind: 'group',
        key: `group:${group.song.id}`,
        group,
        isExpanded,
      });
      if (isExpanded) {
        group.charts.forEach((chart, idx) => {
          rows.push({
            kind: 'subchart',
            key: `sub:${group.song.id}:${chart.id}`,
            group,
            chart,
            idx,
          });
        });
      }
    }
  }
  return rows;
}

function scoreSongMetadata(song: Song): number {
  let score = 0;
  if (song.composer?.trim()) score += 3;
  if (song.lyricist?.trim()) score += 2;
  if (song.year !== undefined) score += 2;
  if (song.copyrightStatus && song.copyrightStatus !== 'unknown') score += 2;
  if (song.tags.length > 0) score += 1;
  if (song.aliases.length > 0) score += 1;
  if (!/\([^)]*\)/.test(song.title)) score += 1;
  return score;
}

function pickBestTargetSong(selectedSongs: Song[]): Song {
  const sorted = [...selectedSongs].sort((a, b) => {
    const scoreDiff = scoreSongMetadata(b) - scoreSongMetadata(a);
    if (scoreDiff !== 0) return scoreDiff;
    const lenDiff = a.title.trim().length - b.title.trim().length;
    if (lenDiff !== 0) return lenDiff;
    return titleCollator.compare(a.title, b.title);
  });
  return sorted[0];
}

function getPdfGlobalOffset(pdfFile: PdfFile): number {
  const anchors = pdfFile.pageAnchors;
  if (!anchors || anchors.length === 0) return 0;
  const firstAnchor = [...anchors].sort((a, b) => a.bookPage - b.bookPage)[0];
  return firstAnchor.pdfPage - firstAnchor.bookPage;
}

function formatPageOffset(offset: number): string {
  if (offset > 0) return `+${offset}`;
  return String(offset);
}

const matchTagToken = (rawTag: string, token: string): boolean => {
  const norm = rawTag.trim().toLowerCase();
  if (!norm) return false;
  if (norm === token || norm.startsWith(token)) return true;
  const hyphenated = norm.replace(/\s+/g, '-');
  return hyphenated === token || hyphenated.startsWith(token);
};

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
  const [isClearingBookProjects, setIsClearingBookProjects] = useState(false);
  const [isConfirmingDeleteChordBook, setIsConfirmingDeleteChordBook] = useState(false);
  const [isDeletingChordBook, setIsDeletingChordBook] = useState(false);
  const [selectedPacketPdfId, setSelectedPacketPdfId] = useState<string | null>(null);
  const [confirmDeletePacketId, setConfirmDeletePacketId] = useState<string | null>(null);
  const [isDeletingPacket, setIsDeletingPacket] = useState(false);
  const [bulkMoreOpen, setBulkMoreOpen] = useState(false);
  const [mobileSelectionMode, setMobileSelectionMode] = useState(false);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressNextRowClickRef = useRef(false);
  const [isBulkNewSetlistOpen, setIsBulkNewSetlistOpen] = useState(false);
  const [bulkNewSetlistName, setBulkNewSetlistName] = useState('');
  const [isBulkNewProjectOpen, setIsBulkNewProjectOpen] = useState(false);
  const [bulkNewProjectName, setBulkNewProjectName] = useState('');
  const [isCreatingBulkProject, setIsCreatingBulkProject] = useState(false);
  const isCreatingBulkProjectRef = useRef(false);
  const bulkNewProjectInputRef = useRef<HTMLInputElement | null>(null);
  const [isAnchorsOpen, setIsAnchorsOpen] = useState(false);
  const [anchorBookPageInput, setAnchorBookPageInput] = useState('');
  const [anchorPdfPageInput, setAnchorPdfPageInput] = useState('');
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
  const [collapsedSections, setCollapsedSections] = useState(loadCollapsedSections);
  const toggleSidebarSection = (section: SidebarSectionKey) => {
    setCollapsedSections((prev) => {
      const next = { ...prev, [section]: !prev[section] };
      try {
        window.localStorage?.setItem(SIDEBAR_COLLAPSE_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };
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

  // Merge Songs modal state
  const [isMergeModalOpen, setIsMergeModalOpen] = useState(false);
  const [mergeTargetSongId, setMergeTargetSongId] = useState<string | null>(null);
  const [mergeCanonicalTitle, setMergeCanonicalTitle] = useState('');
  const [isMerging, setIsMerging] = useState(false);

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

  // Inline project creator
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [editProjectName, setEditProjectName] = useState('');
  const [editProjectColor, setEditProjectColor] = useState<string>(PALETTE[0]);

  // Inline setlist creator
  const [isCreatingSetlist, setIsCreatingSetlist] = useState(false);
  const [newSetlistName, setNewSetlistName] = useState('');

  // Bulk Edit Metadata modal state
  const [isBulkMetadataOpen, setIsBulkMetadataOpen] = useState(false);
  const [bulkComposer, setBulkComposer] = useState('');
  const [bulkLyricist, setBulkLyricist] = useState('');
  const [bulkAddTagsText, setBulkAddTagsText] = useState('');
  const [bulkSelectedTags, setBulkSelectedTags] = useState<Set<string>>(new Set());
  const [bulkWrittenFor, setBulkWrittenFor] = useState<'' | InstrumentTransposition>('');
  const [isSavingBulkMetadata, setIsSavingBulkMetadata] = useState(false);

  // Signal values
  const projects = projectsSignal.value;
  const setlists = setlistsSignal.value;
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

  const flattenedPackets = useMemo(() => {
    return pdfFiles
      .filter((p) => p.kind === 'flattened-setlist' && !p.bookId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [pdfFiles]);

  const flattenedPacketIdSet = useMemo(
    () => new Set(flattenedPackets.map((p) => p.id)),
    [flattenedPackets],
  );

  const packetChartCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of charts) {
      if (!c.bookId && c.pdfId && flattenedPacketIdSet.has(c.pdfId)) {
        counts.set(c.pdfId, (counts.get(c.pdfId) ?? 0) + 1);
      }
    }
    return counts;
  }, [charts, flattenedPacketIdSet]);

  const hasPermanentCharts = useMemo(
    () =>
      charts.some((c) => {
        if (c.bookId || c.chordChart || c.projectIds.length > 0) return true;
        return !(c.pdfId && flattenedPacketIdSet.has(c.pdfId));
      }),
    [charts, flattenedPacketIdSet],
  );

  const selectedPacketPdf = useMemo(
    () =>
      selectedPacketPdfId
        ? (flattenedPackets.find((p) => p.id === selectedPacketPdfId) ?? null)
        : null,
    [flattenedPackets, selectedPacketPdfId],
  );

  const confirmDeletePacketPdf = useMemo(
    () =>
      confirmDeletePacketId
        ? (flattenedPackets.find((p) => p.id === confirmDeletePacketId) ?? null)
        : null,
    [flattenedPackets, confirmDeletePacketId],
  );

  useEscapeKey(() => setConfirmDeletePacketId(null), confirmDeletePacketId !== null);
  useEscapeKey(() => setBulkMoreOpen(false), bulkMoreOpen);
  useEscapeKey(() => setIsBulkNewSetlistOpen(false), isBulkNewSetlistOpen);
  useEscapeKey(() => setIsBulkNewProjectOpen(false), isBulkNewProjectOpen);
  useEscapeKey(() => setIsTagPopoverOpen(false), isTagPopoverOpen);

  const hasActiveOverlay =
    confirmDeletePacketId !== null ||
    bulkMoreOpen ||
    isBulkNewSetlistOpen ||
    isBulkNewProjectOpen ||
    isTagPopoverOpen ||
    isImportOpen ||
    isBookManagerOpen ||
    isDuplicateTriageOpen ||
    editingTarget !== null ||
    isDrawerOpen ||
    isMergeModalOpen ||
    editingProject !== null ||
    isBulkMetadataOpen;

  useEscapeKey(
    () => handleClearSelection(),
    (selectedChartIds.size > 0 || mobileSelectionMode) && !hasActiveOverlay,
  );

  useEffect(() => {
    if (isBulkNewProjectOpen) {
      bulkNewProjectInputRef.current?.focus();
    }
  }, [isBulkNewProjectOpen]);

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

  useEffect(() => {
    if (selectedChartIds.size === 0) {
      setBulkMoreOpen(false);
    }
  }, [selectedChartIds.size]);

  useEffect(() => cancelLongPress, [cancelLongPress]);

  const handleConfirmDeletePacket = async (pdfId: string) => {
    if (isDeletingPacket) return;
    setIsDeletingPacket(true);
    try {
      await deleteFlattenedPacketAtomically(pdfId);
      if (selectedPacketPdfId === pdfId) {
        setSelectedPacketPdfId(null);
      }
      setConfirmDeletePacketId(null);
    } finally {
      setIsDeletingPacket(false);
    }
  };
  const preferredBookIds = settingsSignal.value.preferredBookIds;
  const multiEditionClickAction = settingsSignal.value.multiEditionClickAction;

  // Lookup maps
  const searchIndex = searchIndexSignal.value;

  const songMap = useMemo(() => {
    const map = new Map<string, Song>();
    for (const s of songs) map.set(s.id, s);
    return map;
  }, [songs]);

  const chartMap = useMemo(() => new Map<string, Chart>(charts.map((c) => [c.id, c])), [charts]);

  const bookMap = useMemo(() => {
    const map = new Map<string, Book>();
    for (const b of books) map.set(b.id, b);
    return map;
  }, [books]);

  const bookChartStatsMap = useMemo(() => {
    const map = new Map<string, { total: number; chordCount: number }>();
    for (const c of charts) {
      if (!c.bookId) continue;
      let stats = map.get(c.bookId);
      if (!stats) {
        stats = { total: 0, chordCount: 0 };
        map.set(c.bookId, stats);
      }
      stats.total++;
      if (c.chordChart) {
        stats.chordCount++;
      }
    }
    return map;
  }, [charts]);

  const { pdfBooks, chordBooks } = useMemo(() => {
    const pdf: Book[] = [];
    const chord: Book[] = [];
    for (const b of books) {
      const stats = bookChartStatsMap.get(b.id);
      const isChord =
        b.id.startsWith('book:ireal-') ||
        (stats !== undefined && stats.total > 0 && stats.chordCount === stats.total);
      if (isChord) {
        chord.push(b);
      } else {
        pdf.push(b);
      }
    }
    return { pdfBooks: pdf, chordBooks: chord };
  }, [books, bookChartStatsMap]);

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

  const activeBookPdfByBookId = useMemo(() => {
    const map = new Map<string, PdfFile>();
    for (const b of books) {
      const pdf = resolveActiveBookPdf(b.id, pdfFiles, activeInstrument);
      if (pdf) map.set(b.id, pdf);
    }
    for (const p of pdfFiles) {
      if (p.bookId && !map.has(p.bookId)) {
        const pdf = resolveActiveBookPdf(p.bookId, pdfFiles, activeInstrument);
        if (pdf) map.set(p.bookId, pdf);
      }
    }
    return map;
  }, [books, pdfFiles, activeInstrument]);

  const isChartMissingInBookPdf = useCallback(
    (chart: Chart): boolean => {
      if (chart.chordChart || chart.musicXmlChart || !chart.bookId) return false;
      const resolvedPdf = activeBookPdfByBookId.get(chart.bookId);
      return isBookPageMissingInPdf(chart.bookPage, resolvedPdf);
    },
    [activeBookPdfByBookId],
  );

  const visibleLibraryCharts = useMemo(
    () => charts.filter((c) => !isChartMissingInBookPdf(c)),
    [charts, isChartMissingInBookPdf],
  );

  const allProjectsBadgeCount = useMemo(() => {
    if (!hasPermanentCharts) return visibleLibraryCharts.length;
    return visibleLibraryCharts.filter(
      (c) =>
        !(!c.bookId && c.projectIds.length === 0 && c.pdfId && flattenedPacketIdSet.has(c.pdfId)),
    ).length;
  }, [visibleLibraryCharts, hasPermanentCharts, flattenedPacketIdSet]);

  const bookChartCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of visibleLibraryCharts) {
      if (c.bookId) {
        counts.set(c.bookId, (counts.get(c.bookId) ?? 0) + 1);
      }
    }
    return counts;
  }, [visibleLibraryCharts]);

  const projectChartCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of visibleLibraryCharts) {
      const bookPids = c.bookId ? bookProjectMap.get(c.bookId) : undefined;
      if (!bookPids) {
        for (const pid of c.projectIds) {
          counts.set(pid, (counts.get(pid) ?? 0) + 1);
        }
      } else if (c.projectIds.length === 0) {
        for (const pid of bookPids) {
          counts.set(pid, (counts.get(pid) ?? 0) + 1);
        }
      } else {
        for (const pid of c.projectIds) {
          counts.set(pid, (counts.get(pid) ?? 0) + 1);
        }
        for (const pid of bookPids) {
          if (!c.projectIds.includes(pid)) {
            counts.set(pid, (counts.get(pid) ?? 0) + 1);
          }
        }
      }
    }
    return counts;
  }, [visibleLibraryCharts, bookProjectMap]);

  const selectedBook = currentBookId ? (bookMap.get(currentBookId) ?? null) : null;

  const isSelectedBookChordBook = useMemo(() => {
    if (!selectedBook) return false;
    if (selectedBook.id.startsWith('book:ireal-')) return true;
    const stats = bookChartStatsMap.get(selectedBook.id);
    return stats !== undefined && stats.total > 0 && stats.chordCount === stats.total;
  }, [selectedBook, bookChartStatsMap]);

  const selectedBookHasProjectAssignments = useMemo(() => {
    if (!selectedBook) return false;
    if (selectedBook.projectIds.length > 0) return true;
    return charts.some((c) => c.bookId === selectedBook.id && c.projectIds.length > 0);
  }, [selectedBook, charts]);

  useEffect(() => {
    setShowMissing(false);
    setIsConfirmingDeleteChordBook(false);
  }, [currentBookId]);

  const handleClearBookProjectAssignments = async () => {
    if (!selectedBook || isClearingBookProjects) return;
    setIsClearingBookProjects(true);
    try {
      await clearBookProjectAssignments(selectedBook.id);
      showToast(`Removed "${selectedBook.title}" from project`);
    } finally {
      setIsClearingBookProjects(false);
    }
  };

  const handleConfirmDeleteChordBook = async () => {
    if (!selectedBook || isDeletingChordBook) return;
    const title = selectedBook.title;
    setIsDeletingChordBook(true);
    try {
      await deleteChordBook(selectedBook.id);
      setIsConfirmingDeleteChordBook(false);
      selectedBookId.value = null;
      selectedProjectId.value = null;
      showToast(`Deleted "${title}"`);
    } finally {
      setIsDeletingChordBook(false);
    }
  };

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

  const activeBookMissingPages = useMemo(() => {
    if (!activeBookPdf?.missingBookPages || activeBookPdf.missingBookPages.length === 0) {
      return [];
    }
    return Array.from(new Set(activeBookPdf.missingBookPages)).sort((a, b) => a - b);
  }, [activeBookPdf]);

  const activeBookPdfOffset = activeBookPdf ? getPdfGlobalOffset(activeBookPdf) : 0;

  const sortedBookAnchors = useMemo(() => {
    if (!activeBookPdf?.pageAnchors) return [];
    return [...activeBookPdf.pageAnchors].sort((a, b) => a.bookPage - b.bookPage);
  }, [activeBookPdf]);

  const saveBookAnchors = async (nextAnchors: PageAnchor[]) => {
    if (!activeBookPdf || isSavingOffset) return;
    const sorted = [...nextAnchors].sort((a, b) => a.bookPage - b.bookPage);
    const updatedPdf: PdfFile = {
      ...activeBookPdf,
      pageAnchors: sorted,
      updatedAt: Date.now(),
    };
    setIsSavingOffset(true);
    try {
      await putPdfFile(updatedPdf);
      pdfFilesSignal.value = pdfFilesSignal.value.map((p) =>
        p.id === updatedPdf.id ? updatedPdf : p,
      );
    } finally {
      setIsSavingOffset(false);
    }
  };

  const handleNudgeBookOffset = async (delta: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    const existing = activeBookPdf.pageAnchors ?? [];
    let nextAnchors: PageAnchor[];
    if (existing.length > 1) {
      nextAnchors = existing.map((a) => ({
        ...a,
        pdfPage: Math.max(1, a.pdfPage + delta),
      }));
    } else {
      const nextOffset = activeBookPdfOffset + delta;
      nextAnchors = [
        {
          bookPage: Math.max(1, 1 - nextOffset),
          pdfPage: Math.max(1, 1 + nextOffset),
        },
      ];
    }
    await saveBookAnchors(nextAnchors);
  };

  const handleAddBookAnchor = async (e?: Event) => {
    e?.preventDefault();
    if (!activeBookPdf || isSavingOffset) return;
    const bookPage = Number.parseInt(anchorBookPageInput.trim(), 10);
    const pdfPage = Number.parseInt(anchorPdfPageInput.trim(), 10);
    if (!Number.isFinite(bookPage) || !Number.isFinite(pdfPage) || pdfPage < 1) return;

    const remaining = (activeBookPdf.pageAnchors ?? []).filter((a) => a.bookPage !== bookPage);
    await saveBookAnchors([...remaining, { bookPage, pdfPage }]);
    setAnchorBookPageInput('');
    setAnchorPdfPageInput('');
  };

  const handleRemoveBookAnchor = async (bookPage: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    const remaining = (activeBookPdf.pageAnchors ?? []).filter((a) => a.bookPage !== bookPage);
    await saveBookAnchors(remaining);
  };

  const handleResetBookAnchors = async () => {
    if (!activeBookPdf || isSavingOffset) return;
    await saveBookAnchors([]);
  };

  const saveMissingBookPages = async (nextPages: number[]) => {
    if (!activeBookPdf || isSavingOffset) return;
    const normalized = Array.from(new Set(nextPages)).sort((a, b) => a - b);
    const updatedPdf: PdfFile = {
      ...activeBookPdf,
      missingBookPages: normalized.length > 0 ? normalized : undefined,
      updatedAt: Date.now(),
    };
    setIsSavingOffset(true);
    try {
      await putPdfFile(updatedPdf);
      pdfFilesSignal.value = pdfFilesSignal.value.map((p) =>
        p.id === updatedPdf.id ? updatedPdf : p,
      );
      if (normalized.length === 0) {
        setShowMissing(false);
      }
    } finally {
      setIsSavingOffset(false);
    }
  };

  const handleMarkPageMissing = async (bookPage: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    const existing = activeBookPdf.missingBookPages ?? [];
    await saveMissingBookPages([...existing, bookPage]);
    showToast(`Marked book p. ${bookPage} missing in ${activeBookPdf.filename}`);
  };

  const handleRestoreMissingPage = async (bookPage: number) => {
    if (!activeBookPdf || isSavingOffset) return;
    const remaining = (activeBookPdf.missingBookPages ?? []).filter((p) => p !== bookPage);
    await saveMissingBookPages(remaining);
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

  const getChartSource = (chart: Chart): string => {
    if (chart.chordChart || chart.musicXmlChart) {
      if (chart.bookId) {
        const b = bookMap.get(chart.bookId);
        if (b?.title) return b.title;
      }
      if (chart.projectIds.length > 0) {
        const names = chart.projectIds
          .map((pid) => projectNameMap.get(pid))
          .filter((n): n is string => Boolean(n));
        if (names.length > 0) return names.join(', ');
      }
      return chart.label || (chart.musicXmlChart ? 'Lead Sheet' : 'Chord Chart');
    }
    if (chart.bookId) {
      const b = bookMap.get(chart.bookId);
      const bookTitle = b?.title ?? 'Book';
      if (chart.label && chart.label.trim() !== bookTitle.trim()) {
        return `${bookTitle} (${chart.label})`;
      }
      return bookTitle;
    }
    const projNames = chart.projectIds
      .map((pid) => projectNameMap.get(pid))
      .filter((n): n is string => Boolean(n));
    if (projNames.length > 0) {
      const projLabel = projNames.join(', ');
      if (chart.label && chart.label.trim() !== projLabel.trim()) {
        return `${projLabel} (${chart.label})`;
      }
      return projLabel;
    }
    if (chart.label) {
      return chart.label;
    }
    if (chart.pdfId) {
      const p = pdfMap.get(chart.pdfId);
      if (p) return p.filename;
    }
    return '';
  };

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

  const handleToggleSelectGroup = (groupCharts: Chart[]) => {
    const ids = groupCharts.map((c) => c.id);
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

  const selectedSongsForMerge = useMemo(() => {
    const result: Song[] = [];
    for (const id of selectedDistinctSongIds) {
      const song = songMap.get(id);
      if (song) result.push(song);
    }
    return result;
  }, [selectedDistinctSongIds, songMap]);

  const handleOpenMergeModal = () => {
    if (selectedSongsForMerge.length < 2) return;
    const best = pickBestTargetSong(selectedSongsForMerge);
    setMergeTargetSongId(best.id);
    setMergeCanonicalTitle(best.title);
    setIsMergeModalOpen(true);
  };

  const handleCloseMergeModal = () => {
    if (isMerging) return;
    setIsMergeModalOpen(false);
  };

  const handleRemoveSongFromMerge = (songIdToRemove: string) => {
    if (isMerging) return;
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

    const remainingSongs = selectedSongsForMerge.filter((s) => s.id !== songIdToRemove);
    if (remainingSongs.length < 2) {
      setIsMergeModalOpen(false);
    } else if (mergeTargetSongId === songIdToRemove) {
      const nextTarget = pickBestTargetSong(remainingSongs);
      setMergeTargetSongId(nextTarget.id);
      setMergeCanonicalTitle(nextTarget.title);
    }
  };

  const handleConfirmMerge = async () => {
    if (isMerging || selectedSongsForMerge.length < 2) return;
    const trimmedTitle = mergeCanonicalTitle.trim();
    if (!trimmedTitle) return;

    const targetId =
      mergeTargetSongId && selectedDistinctSongIds.includes(mergeTargetSongId)
        ? mergeTargetSongId
        : selectedSongsForMerge[0].id;
    const sourceIds = selectedDistinctSongIds.filter((id) => id !== targetId);
    const totalCount = selectedDistinctSongIds.length;

    setIsMerging(true);
    try {
      const result = await mergeSongs(targetId, sourceIds, { canonicalTitle: trimmedTitle });
      setIsMergeModalOpen(false);
      setSelectedChartIds(new Set());
      setExpandedSongIds((prev) => {
        if (prev.has(result.survivingSong.id)) return prev;
        const next = new Set(prev);
        next.add(result.survivingSong.id);
        return next;
      });
      showToast(`Merged ${totalCount} songs into "${result.survivingSong.title}"`);
    } finally {
      setIsMerging(false);
    }
  };

  const handleAddToSetlist = async (setlistId: string) => {
    if (!setlistId || selectedChartIds.size === 0) return;
    if (setlistId === '__new__') {
      setBulkNewSetlistName('');
      setIsBulkNewSetlistOpen(true);
      return;
    }
    const targetSetlist = setlists.find((s) => s.id === setlistId);
    if (!targetSetlist) return;

    const newItems = Array.from(selectedChartIds).map((cid) => ({
      id: crypto.randomUUID(),
      kind: 'chart' as const,
      chartId: cid,
    }));

    const updated: Setlist = {
      ...targetSetlist,
      items: [...targetSetlist.items, ...newItems],
      updatedAt: Date.now(),
    };

    await putSetlist(updated);
    setSelectedChartIds(new Set());
    showToast(
      `Added ${newItems.length} ${newItems.length === 1 ? 'chart' : 'charts'} to ${targetSetlist.name}`,
    );
  };

  const handleCreateSetlistFromSelection = async () => {
    const name = bulkNewSetlistName.trim();
    if (!name || selectedChartIds.size === 0) return;
    const newItems = Array.from(selectedChartIds).map((cid) => ({
      id: crypto.randomUUID(),
      kind: 'chart' as const,
      chartId: cid,
    }));
    const newSetlist: Setlist = {
      id: crypto.randomUUID(),
      name,
      projectId: currentProjectId ?? undefined,
      items: newItems,
      updatedAt: Date.now(),
    };
    await putSetlist(newSetlist);
    setIsBulkNewSetlistOpen(false);
    setBulkNewSetlistName('');
    setSelectedChartIds(new Set());
    showToast(
      `Created "${name}" with ${newItems.length} ${newItems.length === 1 ? 'chart' : 'charts'}`,
    );
  };

  const handleAssignToProject = async (projId: string) => {
    if (!projId || selectedChartIds.size === 0) return;
    if (projId === '__new__') {
      setBulkNewProjectName('');
      setIsBulkNewProjectOpen(true);
      return;
    }
    const ids = Array.from(selectedChartIds);
    await db.transaction('rw', db.charts, async () => {
      const freshCharts = await db.charts.bulkGet(ids);
      const now = Date.now();
      const chartsToUpdate: Chart[] = [];
      for (const chart of freshCharts) {
        if (chart && !chart.projectIds.includes(projId)) {
          chartsToUpdate.push(
            ChartSchema.parse({
              ...chart,
              projectIds: [...chart.projectIds, projId],
              updatedAt: now,
            }),
          );
        }
      }
      if (chartsToUpdate.length > 0) {
        await db.charts.bulkPut(chartsToUpdate);
      }
    });
    setSelectedChartIds(new Set());
  };

  const handleCreateProjectFromSelection = async () => {
    if (isCreatingBulkProjectRef.current || isCreatingBulkProject) return;
    const name = bulkNewProjectName.trim();
    if (!name || selectedChartIds.size === 0) return;
    isCreatingBulkProjectRef.current = true;
    setIsCreatingBulkProject(true);
    try {
      const color = PALETTE[projects.length % PALETTE.length];
      const newProj: Project = {
        id: crypto.randomUUID(),
        name,
        color,
        updatedAt: Date.now(),
      };
      const ids = Array.from(selectedChartIds);
      let updatedCount = 0;
      await db.transaction('rw', db.projects, db.charts, async () => {
        await putProject(newProj);
        const freshCharts = await db.charts.bulkGet(ids);
        const now = Date.now();
        const chartsToUpdate: Chart[] = [];
        for (const chart of freshCharts) {
          if (chart && !chart.projectIds.includes(newProj.id)) {
            chartsToUpdate.push(
              ChartSchema.parse({
                ...chart,
                projectIds: [...chart.projectIds, newProj.id],
                updatedAt: now,
              }),
            );
          }
        }
        if (chartsToUpdate.length > 0) {
          await db.charts.bulkPut(chartsToUpdate);
        }
        updatedCount = chartsToUpdate.length;
      });
      setIsBulkNewProjectOpen(false);
      setBulkNewProjectName('');
      setSelectedChartIds(new Set());
      showToast(
        `Created "${name}" and assigned ${updatedCount} ${updatedCount === 1 ? 'chart' : 'charts'}`,
      );
    } finally {
      isCreatingBulkProjectRef.current = false;
      setIsCreatingBulkProject(false);
    }
  };

  const existingComposers = useMemo(() => {
    const set = new Set<string>();
    for (const s of songs) {
      const c = s.composer?.trim();
      if (c) set.add(c);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [songs]);

  const existingLyricists = useMemo(() => {
    const set = new Set<string>();
    for (const s of songs) {
      const l = s.lyricist?.trim();
      if (l) set.add(l);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [songs]);

  const handleOpenQuickLabel = () => {
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const row of visibleRows) {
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
    setBulkComposer('');
    setBulkLyricist('');
    setBulkAddTagsText('');
    setBulkSelectedTags(new Set());
    setBulkWrittenFor('');
    setIsBulkMetadataOpen(true);
  };

  const handleToggleBulkTag = (tag: string) => {
    setBulkSelectedTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) {
        next.delete(tag);
      } else {
        next.add(tag);
      }
      return next;
    });
  };

  const handleSaveBulkMetadata = async () => {
    if (selectedChartIds.size === 0 || isSavingBulkMetadata) return;
    const composerVal = bulkComposer.trim();
    const lyricistVal = bulkLyricist.trim();
    const extraTags = bulkAddTagsText
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const tagsToAdd = Array.from(new Set([...bulkSelectedTags, ...extraTags]));
    const hasSongEdits = Boolean(composerVal || lyricistVal || tagsToAdd.length > 0);
    const hasChartEdits = bulkWrittenFor !== '';

    if (!hasSongEdits && !hasChartEdits) {
      setIsBulkMetadataOpen(false);
      return;
    }

    setIsSavingBulkMetadata(true);
    try {
      const chartIds = Array.from(selectedChartIds);
      const songIds = Array.from(new Set(selectedDistinctSongIds));
      const now = Date.now();
      const updatedSongs: Song[] = [];
      const updatedCharts: Chart[] = [];

      await db.transaction('rw', [db.songs, db.charts], async () => {
        if (hasSongEdits && songIds.length > 0) {
          const freshSongs = await db.songs.bulkGet(songIds);
          for (const song of freshSongs) {
            if (!song) continue;
            const mergedTags =
              tagsToAdd.length > 0 ? Array.from(new Set([...song.tags, ...tagsToAdd])) : song.tags;
            const nextSong = SongSchema.parse({
              ...song,
              ...(composerVal ? { composer: composerVal } : {}),
              ...(lyricistVal ? { lyricist: lyricistVal } : {}),
              tags: mergedTags,
              updatedAt: now,
            });
            updatedSongs.push(nextSong);
          }
          if (updatedSongs.length > 0) {
            await db.songs.bulkPut(updatedSongs);
          }
        }

        if (hasChartEdits) {
          const freshCharts = await db.charts.bulkGet(chartIds);
          for (const chart of freshCharts) {
            if (!chart || chart.chordChart) continue;
            const nextChart = ChartSchema.parse({
              ...chart,
              writtenFor: bulkWrittenFor,
              updatedAt: now,
            });
            updatedCharts.push(nextChart);
          }
          if (updatedCharts.length > 0) {
            await db.charts.bulkPut(updatedCharts);
          }
        }
      });

      if (updatedSongs.length > 0) {
        const songUpdatesMap = new Map(updatedSongs.map((s) => [s.id, s]));
        songsSignal.value = songsSignal.value.map((s) => songUpdatesMap.get(s.id) ?? s);
      }
      if (updatedCharts.length > 0) {
        const chartUpdatesMap = new Map(updatedCharts.map((c) => [c.id, c]));
        chartsSignal.value = chartsSignal.value.map((c) => chartUpdatesMap.get(c.id) ?? c);
      }

      if (updatedSongs.length === 0 && updatedCharts.length === 0) {
        setToastMessage('No eligible items to update');
      } else if (updatedSongs.length > 0 && updatedCharts.length > 0) {
        setToastMessage(
          `Updated ${updatedSongs.length} ${updatedSongs.length === 1 ? 'song' : 'songs'} and ${updatedCharts.length} ${updatedCharts.length === 1 ? 'chart' : 'charts'}`,
        );
      } else if (updatedSongs.length > 0) {
        setToastMessage(
          `Updated metadata for ${updatedSongs.length} ${updatedSongs.length === 1 ? 'song' : 'songs'}`,
        );
      } else {
        setToastMessage(
          `Updated metadata for ${updatedCharts.length} ${updatedCharts.length === 1 ? 'chart' : 'charts'}`,
        );
      }
      setIsBulkMetadataOpen(false);
      setSelectedChartIds(new Set());
    } catch (err) {
      console.error('Bulk metadata save failed:', err);
      setToastMessage('Failed to save metadata changes');
    } finally {
      setIsSavingBulkMetadata(false);
    }
  };

  const handleDeleteSelected = async () => {
    const count = selectedChartIds.size;
    if (count === 0) return;
    if (
      window.confirm(
        `Are you sure you want to delete ${count} selected chart${count === 1 ? '' : 's'}?`,
      )
    ) {
      await deleteChartsAtomically(Array.from(selectedChartIds));
      setSelectedChartIds(new Set());
    }
  };

  // Inline creators
  const handleSaveNewProject = async () => {
    const name = newProjectName.trim();
    if (!name) return;
    const color = PALETTE[projects.length % PALETTE.length];
    const newProj: Project = {
      id: crypto.randomUUID(),
      name,
      color,
      updatedAt: Date.now(),
    };
    await putProject(newProj);
    selectedBookId.value = null;
    selectedProjectId.value = newProj.id;
    setNewProjectName('');
    setIsCreatingProject(false);
  };

  const handleOpenEditProject = (proj: Project) => {
    setEditingProject(proj);
    setEditProjectName(proj.name);
    setEditProjectColor(proj.color);
  };

  const handleSaveEditProject = async () => {
    if (!editingProject) return;
    const trimmed = editProjectName.trim();
    if (!trimmed) return;
    const updated: Project = {
      ...editingProject,
      name: trimmed,
      color: editProjectColor,
      updatedAt: Date.now(),
    };
    await putProject(updated);
    setEditingProject(null);
    showToast(`Updated project "${updated.name}"`);
  };

  const handleDeleteEditProject = async () => {
    if (!editingProject) return;
    if (
      !window.confirm(
        `Delete project "${editingProject.name}"? All charts, books, PDFs, and setlists will be kept in your library.`,
      )
    ) {
      return;
    }
    const deletedName = editingProject.name;
    const deletedId = editingProject.id;
    await deleteProjectAtomically(deletedId);
    if (selectedProjectId.value === deletedId) {
      selectedProjectId.value = null;
    }
    setEditingProject(null);
    showToast(`Deleted project "${deletedName}"`);
  };

  const handleSaveNewSetlist = async () => {
    const name = newSetlistName.trim();
    if (!name) return;
    const newSetlist: Setlist = {
      id: crypto.randomUUID(),
      name,
      items: [],
      updatedAt: Date.now(),
    };
    await putSetlist(newSetlist);
    openSetlist(newSetlist.id);
    setNewSetlistName('');
    setIsCreatingSetlist(false);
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

  const openChartFromLibraryContext = (targetChartId: string, groupsSource: typeof mainGroups) => {
    const isChartPlayable = (c: Chart) =>
      !(
        !c.chordChart &&
        !c.musicXmlChart &&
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
      : groupsSource === otherGroups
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

  const renderFlatRow = (row: FlatRow, groupsSource: typeof mainGroups = mainGroups) => {
    const { group } = row;
    const composerPart = group.song.composer
      ? `${group.song.composer}${group.song.year ? ` (${group.song.year})` : ''}`
      : group.song.year
        ? `${group.song.year}`
        : '';
    const tagPart = group.song.tags.slice(0, 2).join(' · ');
    const metaText = [composerPart, tagPart].filter(Boolean).join(' · ');

    if (row.kind === 'single') {
      const { chart } = row;
      const bookPageLabel =
        chart.bookPage !== undefined
          ? `p. ${chart.bookPage}`
          : chart.pdfStartPage !== undefined
            ? `p. ${chart.pdfStartPage}`
            : '';
      const source = selectedBook
        ? bookPageLabel || (chart.chordChart ? 'iReal' : chart.musicXmlChart ? 'MusicXML' : '—')
        : getChartSource(chart);
      const isSelected = selectedChartIds.has(chart.id);
      const isMissingInScan = Boolean(
        !chart.chordChart &&
          !chart.musicXmlChart &&
          selectedBook &&
          isBookPageMissingInPdf(chart.bookPage, activeBookPdf ?? undefined),
      );

      const chartKeyDisplay =
        chart.chordChart?.preferredKey?.display ??
        chart.musicXmlChart?.preferredKey?.display ??
        chart.key?.display;
      const mobileSubText = [
        composerPart,
        chartKeyDisplay,
        chart.chordChart
          ? 'Chords'
          : chart.musicXmlChart
            ? 'Lead Sheet'
            : source && source !== '—'
              ? source
              : '',
      ]
        .filter(Boolean)
        .join(' · ');

      return (
        <div
          key={row.key}
          className={`${styles.row} ${styles.songRow} ${isSelected ? styles.rowSelected : ''} ${isMissingInScan ? styles.missingRow : styles.clickableRow}`}
          data-testid="song-row"
          onPointerDown={(e) => handleRowPointerDown(e, () => handleToggleSelectChart(chart.id))}
          onPointerMove={handleRowPointerMove}
          onPointerUp={cancelLongPress}
          onPointerCancel={cancelLongPress}
          onClick={() => {
            if (suppressNextRowClickRef.current) {
              suppressNextRowClickRef.current = false;
              return;
            }
            if (mobileSelectionMode) {
              handleToggleSelectChart(chart.id);
              return;
            }
            if (!isMissingInScan) openChartFromLibraryContext(chart.id, groupsSource);
          }}
        >
          <label className={styles.checkboxCell} onClick={(e) => e.stopPropagation()}>
            <input
              type="checkbox"
              className={styles.rowCheckbox}
              checked={isSelected}
              onChange={() => handleToggleSelectChart(chart.id)}
              aria-label={`Select chart ${group.song.title}`}
            />
          </label>
          <div className={styles.titleCell}>
            <div className={styles.titleMainLine}>
              <span className={styles.disclosureSpacer} aria-hidden="true" />
              <span className={styles.songTitleText}>{group.song.title}</span>
              {isMissingInScan && (
                <span className={styles.missingBadge} title="Missing in scan">
                  ● Missing
                </span>
              )}
              {isPublicDomainUS(group.song) && (
                <span className={styles.pdBadge} title="Public Domain (US)">
                  PD
                </span>
              )}
            </div>
            {metaText && <span className={styles.metaText}>{metaText}</span>}
            {mobileSubText && <span className={styles.mobileMetaLine}>{mobileSubText}</span>}
          </div>
          <div className={styles.keyCell}>
            {chartKeyDisplay ? (
              <span className={styles.keyBadge}>{chartKeyDisplay}</span>
            ) : (
              <span className={styles.emptyDash}>—</span>
            )}
          </div>
          <div className={styles.pagesCell}>
            {chart.chordChart ? (
              <span className={styles.chordBadge}>Chords</span>
            ) : chart.musicXmlChart ? (
              <span className={styles.chordBadge}>Score</span>
            ) : (
              <span className={styles.pagesText}>{chart.pageCount}p</span>
            )}
          </div>
          <div className={styles.sourceCell}>
            <span className={selectedBook ? styles.bookPageText : styles.sourceText} title={source}>
              {source}
            </span>
          </div>
          <div className={styles.actionCell} onClick={(e) => e.stopPropagation()}>
            {isMissingInScan && chart.bookPage !== undefined ? (
              <button
                type="button"
                data-testid="restore-missing-page-btn"
                className={styles.restoreMissingBtn}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleRestoreMissingPage(chart.bookPage as number);
                }}
                disabled={isSavingOffset}
                title="Restore page in this PDF scan"
              >
                Restore
              </button>
            ) : (
              <>
                {selectedBook && activeBookPdf && chart.bookPage !== undefined && (
                  <button
                    type="button"
                    data-testid="mark-page-missing-btn"
                    className={styles.markMissingBtn}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleMarkPageMissing(chart.bookPage as number);
                    }}
                    disabled={isSavingOffset}
                    title="Mark page missing in this PDF scan"
                    aria-label={`Mark page ${chart.bookPage} missing in this PDF scan`}
                  >
                    <IconCircleSlash size={14} />
                  </button>
                )}
                <button
                  type="button"
                  data-testid="song-edit-btn"
                  className={`${styles.rowEditBtn} ${styles.editMetaBtn}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    openMetadataModal({ songId: group.song.id, chartId: chart.id });
                  }}
                  title="Edit Song & Edition"
                  aria-label={`Edit metadata for ${group.song.title}`}
                >
                  <IconPencil size={14} />
                </button>
              </>
            )}
          </div>
        </div>
      );
    }

    if (row.kind === 'group') {
      const { isExpanded } = row;
      const allGroupSelected = group.charts.every((c) => selectedChartIds.has(c.id));
      const someGroupSelected = group.charts.some((c) => selectedChartIds.has(c.id));
      const preferredChart = group.charts[0];
      const preferredSourceLabel =
        multiEditionClickAction === 'open-preferred' && preferredChart
          ? `${getChartSource(preferredChart) || preferredChart.label || 'Edition'} · +${group.charts.length - 1}`
          : `${group.charts.length} editions`;

      const mobileGroupSubText = [composerPart, preferredSourceLabel].filter(Boolean).join(' · ');

      return (
        <div
          key={row.key}
          className={`${styles.row} ${styles.parentRow} ${allGroupSelected ? styles.rowSelected : ''} ${styles.clickableRow}`}
          data-testid="song-row"
          data-song-id={group.song.id}
          aria-expanded={isExpanded}
          onPointerDown={(e) =>
            handleRowPointerDown(e, () => handleToggleSelectGroup(group.charts))
          }
          onPointerMove={handleRowPointerMove}
          onPointerUp={cancelLongPress}
          onPointerCancel={cancelLongPress}
          onClick={() => {
            if (suppressNextRowClickRef.current) {
              suppressNextRowClickRef.current = false;
              return;
            }
            if (mobileSelectionMode) {
              handleToggleSelectGroup(group.charts);
              return;
            }
            if (multiEditionClickAction === 'open-preferred' && preferredChart) {
              openChartFromLibraryContext(preferredChart.id, groupsSource);
            } else {
              toggleSongExpand(group.song.id);
            }
          }}
        >
          <label className={styles.checkboxCell} onClick={(e) => e.stopPropagation()}>
            <input
              type="checkbox"
              className={styles.rowCheckbox}
              checked={allGroupSelected}
              ref={(el) => {
                if (el) el.indeterminate = someGroupSelected && !allGroupSelected;
              }}
              onChange={() => handleToggleSelectGroup(group.charts)}
              aria-label={`Select all editions of ${group.song.title}`}
            />
          </label>
          <div className={styles.titleCell}>
            <div className={styles.titleMainLine}>
              <button
                type="button"
                data-testid="song-expand-btn"
                className={styles.expandBtn}
                aria-expanded={isExpanded}
                aria-label={`${isExpanded ? 'Collapse' : 'Expand'} editions of ${group.song.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleSongExpand(group.song.id);
                }}
              >
                {isExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              </button>
              <span className={styles.songTitleText}>{group.song.title}</span>
              <span className={styles.countBadge}>({group.charts.length})</span>
              {isPublicDomainUS(group.song) && (
                <span className={styles.pdBadge} title="Public Domain (US)">
                  PD
                </span>
              )}
            </div>
            {metaText && <span className={styles.metaText}>{metaText}</span>}
            {mobileGroupSubText && (
              <span className={styles.mobileMetaLine}>{mobileGroupSubText}</span>
            )}
          </div>
          <div className={styles.keyCell}>
            <span className={styles.emptyDash}>—</span>
          </div>
          <div className={styles.pagesCell}>
            <span className={styles.emptyDash}>—</span>
          </div>
          <div className={styles.sourceCell}>
            <span
              className={
                multiEditionClickAction === 'open-preferred'
                  ? styles.sourceText
                  : styles.multiSourceHint
              }
              title={preferredSourceLabel}
            >
              {preferredSourceLabel}
            </span>
          </div>
          <div className={styles.actionCell} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              data-testid="song-edit-btn"
              className={`${styles.rowEditBtn} ${styles.editMetaBtn}`}
              onClick={(e) => {
                e.stopPropagation();
                openMetadataModal({ songId: group.song.id, chartId: null });
              }}
              title="Edit Song Metadata"
              aria-label={`Edit metadata for ${group.song.title}`}
            >
              <IconPencil size={14} />
            </button>
          </div>
        </div>
      );
    }

    // subchart row
    const { chart, idx } = row;
    const chartSource = getChartSource(chart);
    const book = chart.bookId ? bookMap.get(chart.bookId) : undefined;
    const editionTitle =
      chart.label ||
      book?.title ||
      (chartSource && chartSource !== 'Standalone' ? chartSource : undefined) ||
      (chart.bookPage
        ? `Page ${chart.bookPage}`
        : chart.pdfStartPage
          ? `Page ${chart.pdfStartPage}`
          : `Edition ${idx + 1}`);
    const standaloneWrittenFor =
      !chart.bookId && !chart.chordChart && !chart.musicXmlChart
        ? (chart.writtenFor ??
          (chart.pdfId ? pdfMap.get(chart.pdfId)?.writtenFor : undefined) ??
          'C')
        : undefined;
    const detailParts: string[] = [];
    if (chart.bookPage !== undefined) detailParts.push(`p. ${chart.bookPage}`);
    else if (selectedBook && chart.pdfStartPage !== undefined)
      detailParts.push(`p. ${chart.pdfStartPage}`);
    if (standaloneWrittenFor) detailParts.push(standaloneWrittenFor);
    if (chart.chordChart && detailParts.length === 0) detailParts.push('iReal');
    if (chart.musicXmlChart && detailParts.length === 0) detailParts.push('MusicXML');
    const subRowSource =
      selectedBook || editionTitle === chartSource
        ? detailParts.join(' · ') || '—'
        : standaloneWrittenFor
          ? `${chartSource} · ${standaloneWrittenFor}`
          : chartSource;
    const isSelected = selectedChartIds.has(chart.id);
    const isMissingInScan = Boolean(
      !chart.chordChart &&
        !chart.musicXmlChart &&
        selectedBook &&
        isBookPageMissingInPdf(chart.bookPage, activeBookPdf ?? undefined),
    );

    return (
      <div
        key={row.key}
        className={`${styles.row} ${styles.subRow} ${styles.chartRow} ${isSelected ? styles.rowSelected : ''} ${isMissingInScan ? styles.missingRow : styles.clickableRow}`}
        data-parent-song-id={group.song.id}
        onClick={() => {
          if (!isMissingInScan) openChartFromLibraryContext(chart.id, groupsSource);
        }}
      >
        <label className={styles.checkboxCell} onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            className={styles.rowCheckbox}
            checked={isSelected}
            onChange={() => handleToggleSelectChart(chart.id)}
            aria-label={`Select edition ${editionTitle}`}
          />
        </label>
        <div className={styles.titleCell}>
          <span className={styles.disclosureSpacer} aria-hidden="true" />
          <span className={styles.subRowIndent} aria-hidden="true">
            ↳
          </span>
          <span className={styles.editionTitleText}>{editionTitle}</span>
          {isMissingInScan && (
            <span className={styles.missingBadge} title="Missing in scan">
              ● Missing
            </span>
          )}
        </div>
        <div className={styles.keyCell}>
          {(chart.chordChart?.preferredKey?.display ??
          chart.musicXmlChart?.preferredKey?.display ??
          chart.key?.display) ? (
            <span className={styles.keyBadge}>
              {chart.chordChart?.preferredKey?.display ??
                chart.musicXmlChart?.preferredKey?.display ??
                chart.key?.display}
            </span>
          ) : (
            <span className={styles.emptyDash}>—</span>
          )}
        </div>
        <div className={styles.pagesCell}>
          {chart.chordChart ? (
            <span className={styles.chordBadge}>Chords</span>
          ) : chart.musicXmlChart ? (
            <span className={styles.chordBadge}>Score</span>
          ) : (
            <span className={styles.pagesText}>{chart.pageCount}p</span>
          )}
        </div>
        <div className={styles.sourceCell}>
          <span className={styles.sourceText} title={subRowSource}>
            {subRowSource}
          </span>
        </div>
        <div className={styles.actionCell} onClick={(e) => e.stopPropagation()}>
          {isMissingInScan && chart.bookPage !== undefined ? (
            <button
              type="button"
              data-testid="restore-missing-page-btn"
              className={styles.restoreMissingBtn}
              onClick={(e) => {
                e.stopPropagation();
                void handleRestoreMissingPage(chart.bookPage as number);
              }}
              disabled={isSavingOffset}
              title="Restore page in this PDF scan"
            >
              Restore
            </button>
          ) : (
            <>
              {selectedBook && activeBookPdf && chart.bookPage !== undefined && (
                <button
                  type="button"
                  data-testid="mark-page-missing-btn"
                  className={styles.markMissingBtn}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleMarkPageMissing(chart.bookPage as number);
                  }}
                  disabled={isSavingOffset}
                  title="Mark page missing in this PDF scan"
                  aria-label={`Mark page ${chart.bookPage} missing in this PDF scan`}
                >
                  <IconCircleSlash size={14} />
                </button>
              )}
              <button
                type="button"
                data-testid="chart-edit-btn"
                className={`${styles.rowEditBtn} ${styles.editMetaBtn}`}
                onClick={(e) => {
                  e.stopPropagation();
                  openMetadataModal({ songId: group.song.id, chartId: chart.id });
                }}
                title="Edit Edition Metadata"
                aria-label={`Edit metadata for ${editionTitle}`}
              >
                <IconPencil size={14} />
              </button>
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className={styles.container}>
      {/* Mobile Drawer Overlay */}
      <div
        className={`${styles.drawerOverlay} ${isDrawerOpen ? styles.drawerOverlayOpen : ''}`}
        onClick={() => setIsDrawerOpen(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setIsDrawerOpen(false);
        }}
        tabIndex={-1}
      />

      {/* Sidebar */}
      <aside className={`${styles.sidebar} ${isDrawerOpen ? styles.sidebarOpen : ''}`}>
        <header className={styles.sidebarHeader}>
          <h2 className={styles.sidebarTitle}>
            <svg
              className={styles.brandMark}
              viewBox="0 0 32 32"
              width="22"
              height="22"
              fill="none"
              aria-hidden="true"
            >
              <rect width="32" height="32" rx="7" fill="#0c0d0f" />
              <rect x="4" y="4" width="11" height="24" rx="2" fill="#1a56db" />
              <path
                d="M4 6C4 4.89543 4.89543 4 6 4H13C14.1046 4 15 4.89543 15 6V11H4V6Z"
                fill="#4c8dff"
              />
              <rect x="7" y="15" width="5" height="2" rx="1" fill="#f5f2eb" />
              <rect x="17" y="4" width="11" height="24" rx="2" fill="#f5f2eb" />
              <rect x="19.5" y="8" width="6" height="2.2" rx="0.8" fill="#1a56db" />
              <rect x="19.5" y="12.5" width="6" height="1.5" rx="0.75" fill="#0c0d0f" />
              <rect x="19.5" y="16" width="6" height="1.5" rx="0.75" fill="#0c0d0f" />
              <rect x="19.5" y="19.5" width="4.2" height="1.5" rx="0.75" fill="#0c0d0f" />
            </svg>
            <span className={styles.brandWordmark}>HipFolio</span>
          </h2>
          <button
            type="button"
            className={styles.closeDrawerBtn}
            onClick={() => setIsDrawerOpen(false)}
            aria-label="Close sidebar"
          >
            &times;
          </button>
        </header>

        <div className={styles.sidebarContent}>
          {/* Projects Section */}
          <div className={styles.sidebarSection}>
            <div className={styles.sectionHeaderRow}>
              <button
                type="button"
                className={styles.sectionToggleBtn}
                onClick={() => toggleSidebarSection('projects')}
                aria-expanded={!collapsedSections.projects}
                data-testid="sidebar-toggle-projects"
              >
                <span className={styles.sectionChevron} aria-hidden="true">
                  {collapsedSections.projects ? (
                    <IconChevronRight size={14} />
                  ) : (
                    <IconChevronDown size={14} />
                  )}
                </span>
                <span className={styles.sectionLabel}>Projects</span>
                <span className={styles.sectionCount}>({projects.length})</span>
              </button>
              <button
                type="button"
                className={styles.addInlineBtn}
                onClick={() => {
                  if (collapsedSections.projects) toggleSidebarSection('projects');
                  setIsCreatingProject((v) => !v);
                }}
              >
                + New Project
              </button>
            </div>

            {!collapsedSections.projects && isCreatingProject && (
              <div className={styles.inlineCreator}>
                <input
                  type="text"
                  className={styles.inlineInput}
                  placeholder="Project name..."
                  value={newProjectName}
                  onInput={(e) => setNewProjectName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveNewProject();
                    if (e.key === 'Escape') setIsCreatingProject(false);
                  }}
                />
                <div className={styles.inlineActions}>
                  <button
                    type="button"
                    className={styles.inlineCancelBtn}
                    onClick={() => setIsCreatingProject(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className={styles.inlineSubmitBtn}
                    onClick={handleSaveNewProject}
                  >
                    Create
                  </button>
                </div>
              </div>
            )}

            <div className={styles.navList}>
              <button
                type="button"
                className={`${styles.navItem} ${currentProjectId === null && currentBookId === null && selectedPacketPdfId === null ? styles.navItemActive : ''}`}
                onClick={() => {
                  selectedProjectId.value = null;
                  selectedBookId.value = null;
                  setSelectedPacketPdfId(null);
                  setIsDrawerOpen(false);
                }}
              >
                <div className={styles.navItemLeft}>
                  <IconLayers size={15} className={styles.navIcon} />
                  <span className={styles.navItemText}>All Projects</span>
                </div>
                <span className={styles.itemCountBadge}>{allProjectsBadgeCount}</span>
              </button>

              {!collapsedSections.projects &&
                projects.map((proj) => {
                  const count = projectChartCounts.get(proj.id) ?? 0;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      className={`${styles.navItem} ${currentProjectId === proj.id && currentBookId === null ? styles.navItemActive : ''}`}
                      onClick={() => {
                        selectedProjectId.value = proj.id;
                        selectedBookId.value = null;
                        setIsDrawerOpen(false);
                      }}
                    >
                      <div className={styles.navItemLeft}>
                        <span
                          className={styles.projectDot}
                          style={{ backgroundColor: proj.color }}
                        />
                        <span className={styles.navItemText}>{proj.name}</span>
                      </div>
                      <span className={styles.itemCountBadge}>{count}</span>
                    </button>
                  );
                })}
            </div>
          </div>

          {/* Setlists Section */}
          <div className={styles.sidebarSection}>
            <div className={styles.sectionHeaderRow}>
              <button
                type="button"
                className={styles.sectionToggleBtn}
                onClick={() => toggleSidebarSection('setlists')}
                aria-expanded={!collapsedSections.setlists}
                data-testid="sidebar-toggle-setlists"
              >
                <span className={styles.sectionChevron} aria-hidden="true">
                  {collapsedSections.setlists ? (
                    <IconChevronRight size={14} />
                  ) : (
                    <IconChevronDown size={14} />
                  )}
                </span>
                <span className={styles.sectionLabel}>Setlists</span>
                <span className={styles.sectionCount}>({setlists.length})</span>
              </button>
              <button
                type="button"
                className={styles.addInlineBtn}
                onClick={() => {
                  if (collapsedSections.setlists) toggleSidebarSection('setlists');
                  setIsCreatingSetlist((v) => !v);
                }}
              >
                + New Setlist
              </button>
            </div>

            {!collapsedSections.setlists && isCreatingSetlist && (
              <div className={styles.inlineCreator}>
                <input
                  type="text"
                  className={styles.inlineInput}
                  placeholder="Setlist name..."
                  value={newSetlistName}
                  onInput={(e) => setNewSetlistName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSaveNewSetlist();
                    if (e.key === 'Escape') setIsCreatingSetlist(false);
                  }}
                />
                <div className={styles.inlineActions}>
                  <button
                    type="button"
                    className={styles.inlineCancelBtn}
                    onClick={() => setIsCreatingSetlist(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className={styles.inlineSubmitBtn}
                    onClick={handleSaveNewSetlist}
                  >
                    Create
                  </button>
                </div>
              </div>
            )}

            {!collapsedSections.setlists && (
              <div className={styles.navList}>
                {setlists.map((setlist) => (
                  <button
                    key={setlist.id}
                    type="button"
                    data-testid="setlist-nav-item"
                    className={styles.navItem}
                    onClick={() => {
                      openSetlist(setlist.id);
                      setIsDrawerOpen(false);
                    }}
                  >
                    <div className={styles.navItemLeft}>
                      <IconListMusic size={15} className={styles.navIcon} />
                      <span className={styles.navItemText}>{setlist.name}</span>
                    </div>
                    <span className={styles.itemCountBadge}>{setlist.items.length}</span>
                  </button>
                ))}
                {isHydrated && setlists.length === 0 && (
                  <div
                    style={{
                      padding: 'var(--space-2) var(--space-3)',
                      color: 'var(--text-muted)',
                      fontSize: 'var(--font-size-xs)',
                    }}
                  >
                    No setlists yet
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Books Section */}
          <div className={styles.sidebarSection} data-testid="sidebar-books-section">
            <div className={styles.sectionHeaderRow}>
              <button
                type="button"
                className={styles.sectionToggleBtn}
                onClick={() => toggleSidebarSection('books')}
                aria-expanded={!collapsedSections.books}
                data-testid="sidebar-toggle-books"
              >
                <span className={styles.sectionChevron} aria-hidden="true">
                  {collapsedSections.books ? (
                    <IconChevronRight size={14} />
                  ) : (
                    <IconChevronDown size={14} />
                  )}
                </span>
                <span className={styles.sectionLabel}>Books</span>
                <span className={styles.sectionCount}>({pdfBooks.length})</span>
              </button>
              <button
                type="button"
                data-testid="books-manager-btn"
                className={styles.addInlineBtn}
                onClick={() => {
                  setIsBookManagerOpen(true);
                  setIsDrawerOpen(false);
                }}
              >
                Manage Books
              </button>
            </div>

            {!collapsedSections.books && (
              <div className={styles.navList}>
                {pdfBooks.map((book) => {
                  const count = bookChartCounts.get(book.id) ?? 0;
                  return (
                    <button
                      key={book.id}
                      type="button"
                      data-testid="book-nav-item"
                      className={`${styles.navItem} ${currentBookId === book.id ? styles.navItemActive : ''}`}
                      onClick={() => {
                        selectedBookId.value = book.id;
                        selectedProjectId.value = null;
                        setBookSortMode('page');
                        setIsDrawerOpen(false);
                      }}
                    >
                      <div className={styles.navItemLeft}>
                        <IconBookOpen size={15} className={styles.navIcon} />
                        <span className={styles.navItemText}>{book.title}</span>
                      </div>
                      <span className={styles.itemCountBadge}>{count}</span>
                    </button>
                  );
                })}
                {isHydrated && pdfBooks.length === 0 && (
                  <div className={styles.sidebarEmptyHint}>No books installed</div>
                )}
              </div>
            )}
          </div>

          {/* Chord Books Section */}
          {chordBooks.length > 0 && (
            <div className={styles.sidebarSection} data-testid="sidebar-chord-books-section">
              <div className={styles.sectionHeaderRow}>
                <button
                  type="button"
                  className={styles.sectionToggleBtn}
                  onClick={() => toggleSidebarSection('chordBooks')}
                  aria-expanded={!collapsedSections.chordBooks}
                  data-testid="sidebar-toggle-chord-books"
                >
                  <span className={styles.sectionChevron} aria-hidden="true">
                    {collapsedSections.chordBooks ? (
                      <IconChevronRight size={14} />
                    ) : (
                      <IconChevronDown size={14} />
                    )}
                  </span>
                  <span className={styles.sectionLabel}>Chord Books</span>
                  <span className={styles.sectionCount}>({chordBooks.length})</span>
                </button>
              </div>

              {!collapsedSections.chordBooks && (
                <div className={styles.navList}>
                  {chordBooks.map((book) => {
                    const count = bookChartCounts.get(book.id) ?? 0;
                    return (
                      <button
                        key={book.id}
                        type="button"
                        data-testid="sidebar-chord-book-item"
                        className={`${styles.navItem} ${currentBookId === book.id ? styles.navItemActive : ''}`}
                        onClick={() => {
                          selectedBookId.value = book.id;
                          selectedProjectId.value = null;
                          setSelectedPacketPdfId(null);
                          setBookSortMode('alpha');
                          setIsDrawerOpen(false);
                        }}
                      >
                        <div className={styles.navItemLeft}>
                          <IconBookOpen size={15} className={styles.navIcon} />
                          <span className={styles.navItemText}>{book.title}</span>
                        </div>
                        <span className={styles.itemCountBadge}>{count.toLocaleString()}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Setlist Packets Section (imported flattened-setlist PDFs — hidden when empty) */}
          {flattenedPackets.length > 0 && (
            <div className={styles.sidebarSection} data-testid="sidebar-packets-section">
              <div className={styles.sectionHeaderRow}>
                <button
                  type="button"
                  className={styles.sectionToggleBtn}
                  onClick={() => toggleSidebarSection('packets')}
                  aria-expanded={!collapsedSections.packets}
                  data-testid="sidebar-toggle-packets"
                >
                  <span className={styles.sectionChevron} aria-hidden="true">
                    {collapsedSections.packets ? (
                      <IconChevronRight size={14} />
                    ) : (
                      <IconChevronDown size={14} />
                    )}
                  </span>
                  <span className={styles.sectionLabel}>Setlist Packets</span>
                  <span className={styles.sectionCount}>({flattenedPackets.length})</span>
                </button>
              </div>

              {!collapsedSections.packets && (
                <div className={styles.navList}>
                  {flattenedPackets.map((pdf) => {
                    const count = packetChartCounts.get(pdf.id) ?? 0;
                    return (
                      <div key={pdf.id} className={styles.navItemRow}>
                        <button
                          type="button"
                          data-testid="sidebar-packet-item"
                          className={`${styles.navItem} ${selectedPacketPdfId === pdf.id ? styles.navItemActive : ''}`}
                          onClick={() => {
                            selectedBookId.value = null;
                            selectedProjectId.value = null;
                            setSelectedPacketPdfId(pdf.id);
                            setIsDrawerOpen(false);
                          }}
                          title={`${pdf.filename} (${count} charts)`}
                        >
                          <div className={styles.navItemLeft}>
                            <IconLayers size={15} className={styles.navIcon} />
                            <span className={styles.navItemText}>{pdf.filename}</span>
                          </div>
                          <span className={styles.itemCountBadge}>{count}</span>
                        </button>
                        <button
                          type="button"
                          className={styles.navItemActionBtn}
                          data-testid="delete-packet-btn"
                          aria-label={`Delete packet ${pdf.filename}`}
                          title={`Delete ${pdf.filename} and its exclusive charts`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeletePacketId(pdf.id);
                          }}
                        >
                          <IconX size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Bottom Nav */}
        <div className={styles.sidebarFooter}>
          {(cachingOffline || offlineReady) && (
            <div
              className={styles.offlineStatusRow}
              data-testid="library-offline-status"
              aria-live="polite"
            >
              <span
                className={`${styles.offlineStatusDot} ${
                  cachingOffline ? styles.offlineStatusDotCaching : styles.offlineStatusDotReady
                }`}
                aria-hidden="true"
              />
              <span>{cachingOffline ? 'Caching for offline use…' : 'Offline ready'}</span>
            </div>
          )}
          <button
            type="button"
            data-testid="open-duplicate-triage-btn"
            className={styles.sidebarNavBtn}
            onClick={() => {
              setIsDuplicateTriageOpen(true);
              setIsDrawerOpen(false);
            }}
          >
            <IconLayers size={16} className={styles.navIcon} />
            <span>Duplicates</span>
          </button>
          <button
            type="button"
            data-testid="nav-transfer-btn"
            className={styles.sidebarNavBtn}
            onClick={() => {
              openTransfer();
              setIsDrawerOpen(false);
            }}
          >
            <IconArrowLeftRight size={16} className={styles.navIcon} />
            <span>Transfer &amp; Backup</span>
          </button>
          <button
            type="button"
            data-testid="nav-settings-btn"
            className={styles.sidebarNavBtn}
            onClick={() => {
              openSettings();
              setIsDrawerOpen(false);
            }}
          >
            <IconSettings size={16} className={styles.navIcon} />
            <span>Settings</span>
          </button>
        </div>
      </aside>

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
          <div className={styles.bulkActionBar}>
            <div className={styles.bulkInfo}>
              <span className={styles.bulkCount}>{selectedChartIds.size} selected</span>
              <button type="button" className={styles.bulkTextBtn} onClick={handleSelectAll}>
                Select All
              </button>
              <button type="button" className={styles.bulkTextBtn} onClick={handleClearSelection}>
                Clear
              </button>
            </div>

            {/* Desktop inline bulk actions (> 960px) */}
            <div className={`${styles.bulkActions} ${styles.bulkActionsDesktop}`}>
              <button
                type="button"
                data-testid="bulk-edit-metadata-btn"
                className={styles.mergeBtn}
                onClick={handleOpenBulkMetadata}
              >
                Edit…
              </button>

              <button
                type="button"
                data-testid="bulk-quick-label-btn"
                className={styles.mergeBtn}
                onClick={handleOpenQuickLabel}
              >
                Label
              </button>

              {selectedDistinctSongIds.length >= 2 && (
                <button
                  type="button"
                  data-testid="merge-songs-btn"
                  className={styles.mergeBtn}
                  onClick={handleOpenMergeModal}
                >
                  Merge
                </button>
              )}

              <select
                className={styles.bulkSelect}
                aria-label="Add selected to Setlist"
                value=""
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  e.currentTarget.value = '';
                  void handleAddToSetlist(val);
                }}
              >
                <option value="" disabled>
                  + Setlist…
                </option>
                <option value="__new__">+ New Setlist…</option>
                {setlists.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>

              <select
                className={styles.bulkSelect}
                aria-label="Assign selected to Project"
                data-testid="bulk-assign-project-select"
                value=""
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  e.currentTarget.value = '';
                  void handleAssignToProject(val);
                }}
              >
                <option value="" disabled>
                  Project…
                </option>
                <option value="__new__">+ New Project…</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              <button type="button" className={styles.deleteBtn} onClick={handleDeleteSelected}>
                Delete
              </button>
            </div>

            {/* Mobile/tablet 4-slot + More menu (<= 960px, zero horizontal scroll!) */}
            <div className={styles.bulkActionsMobile}>
              <select
                className={styles.bulkMobileSelect}
                aria-label="Add selected to Setlist"
                value=""
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  e.currentTarget.value = '';
                  setBulkMoreOpen(false);
                  void handleAddToSetlist(val);
                }}
              >
                <option value="" disabled>
                  + Setlist
                </option>
                <option value="__new__">+ New Setlist…</option>
                {setlists.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>

              <select
                className={styles.bulkMobileSelect}
                aria-label="Assign selected to Project"
                data-testid="bulk-mobile-assign-project-select"
                value=""
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  e.currentTarget.value = '';
                  setBulkMoreOpen(false);
                  void handleAssignToProject(val);
                }}
              >
                <option value="" disabled>
                  Project
                </option>
                <option value="__new__">+ New Project…</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className={styles.bulkMobileBtn}
                onClick={() => {
                  setBulkMoreOpen(false);
                  handleOpenBulkMetadata();
                }}
              >
                Edit
              </button>

              <div className={styles.bulkMoreWrap}>
                <button
                  type="button"
                  className={`${styles.bulkMobileBtn} ${bulkMoreOpen ? styles.bulkMobileBtnActive : ''}`}
                  data-testid="bulk-more-btn"
                  aria-haspopup="menu"
                  aria-expanded={bulkMoreOpen}
                  onClick={() => setBulkMoreOpen((prev) => !prev)}
                >
                  More
                </button>
                {bulkMoreOpen && (
                  <>
                    <div
                      className={styles.bulkMoreBackdrop}
                      onClick={() => setBulkMoreOpen(false)}
                    />
                    <div
                      className={styles.bulkMorePopover}
                      role="menu"
                      data-testid="bulk-more-menu"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.bulkMoreItem}
                        onClick={() => {
                          setBulkMoreOpen(false);
                          handleOpenQuickLabel();
                        }}
                      >
                        Quick Label in Stage
                      </button>
                      {selectedDistinctSongIds.length >= 2 && (
                        <button
                          type="button"
                          role="menuitem"
                          className={styles.bulkMoreItem}
                          onClick={() => {
                            setBulkMoreOpen(false);
                            handleOpenMergeModal();
                          }}
                        >
                          Merge into 1 Song
                        </button>
                      )}
                      <div className={styles.bulkMoreDivider} />
                      <button
                        type="button"
                        role="menuitem"
                        className={`${styles.bulkMoreItem} ${styles.bulkMoreItemDanger}`}
                        onClick={() => {
                          setBulkMoreOpen(false);
                          void handleDeleteSelected();
                        }}
                      >
                        Delete Selected ({selectedChartIds.size})
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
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
                    onClick={() => setConfirmDeletePacketId(selectedPacketPdf.id)}
                  >
                    Delete Packet
                  </button>
                </div>
              </div>
            </section>
          )}
          {selectedBook && (
            <section className={styles.bookBanner} data-testid="book-view-banner">
              {isSelectedBookChordBook ? (
                <div className={styles.bookBannerTop}>
                  <div className={styles.chordBookHeaderInfo}>
                    <h2 className={styles.bookBannerTitle}>{selectedBook.title}</h2>
                    <span className={styles.chordBookSubtitle}>
                      Chord Book · {(bookChartCounts.get(selectedBook.id) ?? 0).toLocaleString()}{' '}
                      {(bookChartCounts.get(selectedBook.id) ?? 0) === 1 ? 'chart' : 'charts'}
                    </span>
                  </div>

                  <div className={styles.chordBookActions}>
                    {selectedBookHasProjectAssignments && (
                      <button
                        type="button"
                        data-testid="clear-book-project-btn"
                        className={styles.chordBookActionBtn}
                        disabled={isClearingBookProjects}
                        onClick={() => void handleClearBookProjectAssignments()}
                      >
                        {isClearingBookProjects ? 'Removing...' : 'Remove from Project'}
                      </button>
                    )}

                    {isConfirmingDeleteChordBook ? (
                      <div className={styles.chordBookDeleteConfirm}>
                        <button
                          type="button"
                          data-testid="confirm-delete-chord-book-btn"
                          className={styles.deleteBtn}
                          disabled={isDeletingChordBook}
                          onClick={() => void handleConfirmDeleteChordBook()}
                        >
                          {isDeletingChordBook ? 'Deleting...' : 'Confirm Delete'}
                        </button>
                        <button
                          type="button"
                          data-testid="cancel-delete-chord-book-btn"
                          className={styles.chordBookActionBtn}
                          disabled={isDeletingChordBook}
                          onClick={() => setIsConfirmingDeleteChordBook(false)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-testid="delete-chord-book-btn"
                        className={styles.deleteBtn}
                        onClick={() => setIsConfirmingDeleteChordBook(true)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className={styles.bookBannerTop}>
                    <div className={styles.bookBannerTitleGroup}>
                      <h2 className={styles.bookBannerTitle}>{selectedBook.title}</h2>
                      {selectedBook.igbBookCode && (
                        <span className={styles.bookCodePill}>{selectedBook.igbBookCode}</span>
                      )}
                      <span className={styles.bookChartCountBadge}>
                        {bookChartCounts.get(selectedBook.id) ?? 0} charts
                      </span>
                    </div>

                    <div
                      className={styles.bookSortToggle}
                      data-testid="book-sort-toggle"
                      role="group"
                      aria-label="Sort book charts"
                    >
                      <button
                        type="button"
                        data-testid="book-sort-page-btn"
                        className={`${styles.bookSortBtn} ${bookSortMode === 'page' ? styles.bookSortBtnActive : ''}`}
                        aria-pressed={bookSortMode === 'page'}
                        onClick={() => setBookSortMode('page')}
                      >
                        Sort: Page Order
                      </button>
                      <button
                        type="button"
                        data-testid="book-sort-alpha-btn"
                        className={`${styles.bookSortBtn} ${bookSortMode === 'alpha' ? styles.bookSortBtnActive : ''}`}
                        aria-pressed={bookSortMode === 'alpha'}
                        onClick={() => setBookSortMode('alpha')}
                      >
                        A–Z
                      </button>
                    </div>
                  </div>

                  <div className={styles.bookBannerBottom}>
                    {activeBookPdf ? (
                      <>
                        <div className={styles.bookPdfStatus}>
                          <span className={styles.bookPdfBadge}>{activeBookPdf.writtenFor}</span>
                          <span className={styles.bookPdfFilename} title={activeBookPdf.filename}>
                            {activeBookPdf.filename}
                          </span>
                          <span className={styles.bookPdfPages}>
                            ({activeBookPdf.pageCount} pgs)
                          </span>
                        </div>

                        <div className={styles.bookOffsetControl}>
                          <span className={styles.bookOffsetLabel} data-testid="book-offset-value">
                            Offset: {formatPageOffset(activeBookPdfOffset)}
                          </span>
                          <div className={styles.bookOffsetBtns}>
                            <button
                              type="button"
                              data-testid="book-offset-minus"
                              className={styles.bookOffsetBtn}
                              onClick={() => handleNudgeBookOffset(-1)}
                              disabled={isSavingOffset}
                              aria-label="Decrease page offset by 1"
                            >
                              -1
                            </button>
                            <button
                              type="button"
                              data-testid="book-offset-plus"
                              className={styles.bookOffsetBtn}
                              onClick={() => handleNudgeBookOffset(1)}
                              disabled={isSavingOffset}
                              aria-label="Increase page offset by 1"
                            >
                              +1
                            </button>
                          </div>
                          <button
                            type="button"
                            data-testid="book-anchors-toggle"
                            className={`${styles.bookAnchorsToggleBtn} ${isAnchorsOpen ? styles.bookAnchorsToggleBtnActive : ''}`}
                            aria-expanded={isAnchorsOpen}
                            onClick={() => setIsAnchorsOpen((prev) => !prev)}
                          >
                            Anchors ({sortedBookAnchors.length})
                          </button>
                          {activeBookMissingPages.length > 0 && (
                            <button
                              type="button"
                              data-testid="book-show-missing-toggle"
                              className={`${styles.bookShowMissingBtn} ${showMissing ? styles.bookShowMissingBtnActive : ''}`}
                              aria-pressed={showMissing}
                              onClick={() => setShowMissing((prev) => !prev)}
                            >
                              {showMissing
                                ? `Hide ${activeBookMissingPages.length} missing`
                                : `Show ${activeBookMissingPages.length} missing`}
                            </button>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className={styles.bookNoPdfRow}>
                        <span className={styles.bookNoPdfText}>No PDF scan linked yet</span>
                        <button
                          type="button"
                          data-testid="book-link-pdf-btn"
                          className={styles.bookLinkPdfBtn}
                          onClick={() => setIsBookManagerOpen(true)}
                        >
                          Link PDF
                        </button>
                      </div>
                    )}
                  </div>

                  {activeBookPdf && isAnchorsOpen && (
                    <div className={styles.bookAnchorsPanel} data-testid="book-anchors-panel">
                      <div className={styles.bookAnchorsHeader}>
                        <span className={styles.bookAnchorsTitle}>Page Anchors</span>
                        <button
                          type="button"
                          data-testid="reset-anchors-btn"
                          className={styles.bookAnchorsResetBtn}
                          onClick={handleResetBookAnchors}
                          disabled={isSavingOffset || sortedBookAnchors.length === 0}
                        >
                          Reset
                        </button>
                      </div>

                      {sortedBookAnchors.length === 0 ? (
                        <div className={styles.bookAnchorsEmpty}>
                          Default (offset 0 — no custom anchors)
                        </div>
                      ) : (
                        <ul className={styles.bookAnchorsList}>
                          {sortedBookAnchors.map((anchor) => {
                            const offset = anchor.pdfPage - anchor.bookPage;
                            return (
                              <li key={anchor.bookPage} className={styles.bookAnchorRow}>
                                <span className={styles.bookAnchorText}>
                                  From book p. {anchor.bookPage} → PDF p. {anchor.pdfPage} (offset{' '}
                                  {formatPageOffset(offset)})
                                </span>
                                <button
                                  type="button"
                                  data-testid="remove-anchor-btn"
                                  className={styles.bookAnchorRemoveBtn}
                                  onClick={() => handleRemoveBookAnchor(anchor.bookPage)}
                                  disabled={isSavingOffset}
                                  aria-label={`Remove anchor at book page ${anchor.bookPage}`}
                                >
                                  <IconX size={12} />
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}

                      <form className={styles.bookAnchorForm} onSubmit={handleAddBookAnchor}>
                        <label className={styles.bookAnchorField}>
                          <span className={styles.bookAnchorFieldLabel}>Book p.</span>
                          <input
                            type="number"
                            data-testid="anchor-book-page-input"
                            className={styles.bookAnchorInput}
                            value={anchorBookPageInput}
                            onInput={(e) => setAnchorBookPageInput(e.currentTarget.value)}
                            placeholder="e.g. 200"
                            step="1"
                          />
                        </label>
                        <label className={styles.bookAnchorField}>
                          <span className={styles.bookAnchorFieldLabel}>PDF p.</span>
                          <input
                            type="number"
                            data-testid="anchor-pdf-page-input"
                            className={styles.bookAnchorInput}
                            value={anchorPdfPageInput}
                            onInput={(e) => setAnchorPdfPageInput(e.currentTarget.value)}
                            placeholder="e.g. 213"
                            min="1"
                            step="1"
                          />
                        </label>
                        <button
                          type="submit"
                          data-testid="add-anchor-btn"
                          className={styles.bookAnchorAddBtn}
                          disabled={
                            isSavingOffset ||
                            !anchorBookPageInput.trim() ||
                            !anchorPdfPageInput.trim() ||
                            Number.parseInt(anchorPdfPageInput.trim(), 10) < 1
                          }
                        >
                          + Add
                        </button>
                      </form>

                      {activeBookMissingPages.length > 0 && (
                        <div
                          className={styles.bookMissingPagesSection}
                          data-testid="book-missing-pages-row"
                        >
                          <span className={styles.bookAnchorsTitle}>Missing Pages</span>
                          <div className={styles.bookMissingPills}>
                            {activeBookMissingPages.map((page) => (
                              <button
                                key={page}
                                type="button"
                                data-testid="panel-restore-missing-page-btn"
                                className={styles.bookMissingPill}
                                onClick={() => void handleRestoreMissingPage(page)}
                                disabled={isSavingOffset}
                                title={`Restore book page ${page}`}
                                aria-label={`Restore missing book page ${page}`}
                              >
                                p. {page} <IconX size={12} />
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </section>
          )}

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
                  {visibleRows.map((row) => renderFlatRow(row, mainGroups))}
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
                        .map((row) => renderFlatRow(row, otherGroups))}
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
      {isMergeModalOpen && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby="merge-songs-modal-title"
          data-testid="merge-songs-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleCloseMergeModal();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') handleCloseMergeModal();
          }}
        >
          <div className={styles.mergeDialog}>
            <header className={styles.mergeHeader}>
              <h2 id="merge-songs-modal-title" className={styles.mergeTitle}>
                Merge {selectedSongsForMerge.length} Songs
              </h2>
              <button
                type="button"
                className={styles.mergeCloseBtn}
                onClick={handleCloseMergeModal}
                aria-label="Close merge dialog"
              >
                &times;
              </button>
            </header>

            <div className={styles.mergeBody}>
              <p className={styles.mergeDescription}>
                Merging {selectedSongsForMerge.length} songs into one canonical song. All editions
                and setlist references will be preserved.
              </p>

              <div className={styles.mergeSongList} role="radiogroup" aria-label="Songs to merge">
                {selectedSongsForMerge.map((song) => {
                  const isTarget = song.id === mergeTargetSongId;
                  const editionCount = charts.filter((c) => c.songId === song.id).length;
                  const details = [
                    song.composer,
                    song.year ? String(song.year) : undefined,
                    `${editionCount} ${editionCount === 1 ? 'edition' : 'editions'}`,
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  return (
                    <div key={song.id} className={styles.mergeSongRow}>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={isTarget}
                        className={`${styles.mergeSongOption} ${
                          isTarget ? styles.mergeSongOptionSelected : ''
                        }`}
                        onClick={() => {
                          setMergeTargetSongId(song.id);
                          setMergeCanonicalTitle(song.title);
                        }}
                      >
                        <span className={styles.mergeSongOptionTitle}>{song.title}</span>
                        {details && <span className={styles.mergeSongOptionMeta}>{details}</span>}
                      </button>
                      <button
                        type="button"
                        data-testid="merge-remove-song-btn"
                        className={styles.mergeRemoveBtn}
                        onClick={() => handleRemoveSongFromMerge(song.id)}
                        disabled={isMerging}
                        aria-label={`Remove ${song.title} from merge`}
                        title={`Remove ${song.title} from merge`}
                      >
                        <IconX size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>

              <label className={styles.mergeField}>
                <span className={styles.mergeFieldLabel}>Canonical Song Title</span>
                <input
                  type="text"
                  data-testid="merge-canonical-title-input"
                  className={styles.mergeTitleInput}
                  value={mergeCanonicalTitle}
                  onInput={(e) => setMergeCanonicalTitle(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleConfirmMerge();
                    if (e.key === 'Escape') handleCloseMergeModal();
                  }}
                  placeholder="Enter canonical song title..."
                />
              </label>
            </div>

            <footer className={styles.mergeFooter}>
              <button
                type="button"
                data-testid="merge-cancel-btn"
                className={styles.mergeCancelBtn}
                onClick={handleCloseMergeModal}
                disabled={isMerging}
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="merge-confirm-btn"
                className={styles.mergeConfirmBtn}
                onClick={handleConfirmMerge}
                disabled={isMerging || !mergeCanonicalTitle.trim()}
              >
                {isMerging ? 'Merging...' : 'Merge Songs'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {/* Edit Project Modal */}
      {editingProject && (
        <div
          className={styles.modalBackdrop}
          data-testid="edit-project-modal"
          onClick={() => setEditingProject(null)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setEditingProject(null);
          }}
        >
          <div
            className={styles.mergeDialog}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditingProject(null);
            }}
          >
            <div className={styles.mergeHeader}>
              <h2 className={styles.mergeTitle}>Edit Project</h2>
              <button
                type="button"
                className={styles.mergeCloseBtn}
                onClick={() => setEditingProject(null)}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>
            <div className={styles.mergeBody}>
              <label className={styles.modalFieldLabel}>
                <span>Project Name</span>
                <input
                  type="text"
                  className={styles.inlineInput}
                  data-testid="edit-project-name-input"
                  value={editProjectName}
                  onInput={(e) => setEditProjectName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleSaveEditProject();
                  }}
                />
              </label>
              <div className={styles.modalFieldLabel}>
                <span>Color</span>
                <div className={styles.colorSwatchRow}>
                  {PALETTE.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      className={`${styles.colorSwatch} ${editProjectColor === hex ? styles.colorSwatchActive : ''}`}
                      style={{ backgroundColor: hex }}
                      aria-label={`Select color ${hex}`}
                      aria-pressed={editProjectColor === hex}
                      onClick={() => setEditProjectColor(hex)}
                    />
                  ))}
                </div>
              </div>
            </div>
            <div className={styles.projectModalFooter}>
              <button
                type="button"
                className={styles.projectDeleteBtn}
                data-testid="delete-project-btn"
                onClick={() => void handleDeleteEditProject()}
              >
                Delete Project
              </button>
              <div className={styles.projectModalActions}>
                <button
                  type="button"
                  className={styles.mergeCancelBtn}
                  onClick={() => setEditingProject(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className={styles.mergeConfirmBtn}
                  data-testid="save-project-btn"
                  disabled={!editProjectName.trim()}
                  onClick={() => void handleSaveEditProject()}
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Edit Metadata Modal */}
      {isBulkMetadataOpen && (
        <div
          className={styles.modalBackdrop}
          data-testid="bulk-metadata-modal"
          onClick={() => setIsBulkMetadataOpen(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setIsBulkMetadataOpen(false);
          }}
        >
          <div
            className={styles.mergeDialog}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setIsBulkMetadataOpen(false);
            }}
          >
            <div className={styles.mergeHeader}>
              <h2 className={styles.mergeTitle}>
                Edit Metadata ({selectedDistinctSongIds.length}{' '}
                {selectedDistinctSongIds.length === 1 ? 'song' : 'songs'})
              </h2>
              <button
                type="button"
                className={styles.mergeCloseBtn}
                onClick={() => setIsBulkMetadataOpen(false)}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>
            <div className={styles.mergeBody}>
              <p className={styles.bulkMetaHint}>
                Only filled fields are applied. Blank fields leave existing values untouched.
              </p>

              <label className={styles.modalFieldLabel}>
                <span>Composer</span>
                <input
                  type="text"
                  list="bulk-composer-suggestions"
                  className={styles.inlineInput}
                  data-testid="bulk-composer-input"
                  placeholder="Leave unchanged"
                  value={bulkComposer}
                  onInput={(e) => setBulkComposer(e.currentTarget.value)}
                />
                <datalist id="bulk-composer-suggestions">
                  {existingComposers.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </label>

              <label className={styles.modalFieldLabel}>
                <span>Lyricist</span>
                <input
                  type="text"
                  list="bulk-lyricist-suggestions"
                  className={styles.inlineInput}
                  data-testid="bulk-lyricist-input"
                  placeholder="Leave unchanged"
                  value={bulkLyricist}
                  onInput={(e) => setBulkLyricist(e.currentTarget.value)}
                />
                <datalist id="bulk-lyricist-suggestions">
                  {existingLyricists.map((l) => (
                    <option key={l} value={l} />
                  ))}
                </datalist>
              </label>

              <div className={styles.modalFieldLabel}>
                <span>Add Tags (appends to existing)</span>
                <div className={styles.bulkTagChipRow}>
                  {QUICK_BULK_TAGS.map((tag) => {
                    const active = bulkSelectedTags.has(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        data-testid={`bulk-tag-chip-${tag}`}
                        aria-pressed={active}
                        className={`${styles.bulkTagChip} ${active ? styles.bulkTagChipActive : ''}`}
                        onClick={() => handleToggleBulkTag(tag)}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
                <input
                  type="text"
                  className={styles.inlineInput}
                  data-testid="bulk-tags-input"
                  placeholder="Extra tags (comma-separated, e.g. uptempo, horn-line)"
                  value={bulkAddTagsText}
                  onInput={(e) => setBulkAddTagsText(e.currentTarget.value)}
                />
              </div>

              <label className={styles.modalFieldLabel}>
                <span>Written For (PDF charts)</span>
                <select
                  className={styles.bulkSelect}
                  data-testid="bulk-written-for-select"
                  value={bulkWrittenFor}
                  onChange={(e) =>
                    setBulkWrittenFor(e.currentTarget.value as '' | InstrumentTransposition)
                  }
                >
                  <option value="">Leave unchanged</option>
                  <option value="C">C instruments</option>
                  <option value="Bb">B♭ instruments</option>
                  <option value="Eb">E♭ instruments</option>
                  <option value="Bass">Bass clef</option>
                </select>
              </label>
            </div>
            <div className={styles.mergeFooter}>
              <button
                type="button"
                className={styles.mergeCancelBtn}
                onClick={() => setIsBulkMetadataOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.mergeConfirmBtn}
                data-testid="bulk-metadata-save-btn"
                disabled={
                  isSavingBulkMetadata ||
                  (!bulkComposer.trim() &&
                    !bulkLyricist.trim() &&
                    bulkSelectedTags.size === 0 &&
                    !bulkAddTagsText.trim() &&
                    bulkWrittenFor === '')
                }
                onClick={() => void handleSaveBulkMetadata()}
              >
                {isSavingBulkMetadata ? 'Saving…' : 'Apply to Selected'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Inline New Setlist from Selection Modal */}
      {isBulkNewSetlistOpen && (
        <div
          className={styles.mergeBackdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby="bulk-new-setlist-title"
          data-testid="bulk-new-setlist-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsBulkNewSetlistOpen(false);
          }}
        >
          <div className={styles.mergeDialog} onClick={(e) => e.stopPropagation()}>
            <div className={styles.mergeHeader}>
              <h2 id="bulk-new-setlist-title" className={styles.mergeTitle}>
                New Setlist ({selectedChartIds.size}{' '}
                {selectedChartIds.size === 1 ? 'chart' : 'charts'})
              </h2>
              <button
                type="button"
                className={styles.mergeCloseBtn}
                onClick={() => setIsBulkNewSetlistOpen(false)}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>
            <div className={styles.mergeBody}>
              <label className={styles.modalFieldLabel}>
                <span>Setlist Name</span>
                <input
                  type="text"
                  className={styles.inlineInput}
                  data-testid="bulk-new-setlist-input"
                  placeholder="e.g. Friday Quartet"
                  value={bulkNewSetlistName}
                  onInput={(e) => setBulkNewSetlistName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && bulkNewSetlistName.trim()) {
                      void handleCreateSetlistFromSelection();
                    }
                  }}
                />
              </label>
            </div>
            <div className={styles.mergeFooter}>
              <button
                type="button"
                className={styles.mergeCancelBtn}
                onClick={() => setIsBulkNewSetlistOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.mergeConfirmBtn}
                data-testid="bulk-new-setlist-create-btn"
                disabled={!bulkNewSetlistName.trim()}
                onClick={() => void handleCreateSetlistFromSelection()}
              >
                Create &amp; Add
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Inline New Project from Selection Modal */}
      {isBulkNewProjectOpen && (
        <div
          className={styles.mergeBackdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby="bulk-new-project-title"
          data-testid="bulk-new-project-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsBulkNewProjectOpen(false);
          }}
        >
          <div className={styles.mergeDialog} onClick={(e) => e.stopPropagation()}>
            <div className={styles.mergeHeader}>
              <h2 id="bulk-new-project-title" className={styles.mergeTitle}>
                New Project ({selectedChartIds.size}{' '}
                {selectedChartIds.size === 1 ? 'chart' : 'charts'})
              </h2>
              <button
                type="button"
                className={styles.mergeCloseBtn}
                onClick={() => setIsBulkNewProjectOpen(false)}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>
            <div className={styles.mergeBody}>
              <label className={styles.modalFieldLabel}>
                <span>Project Name</span>
                <input
                  ref={bulkNewProjectInputRef}
                  type="text"
                  className={styles.inlineInput}
                  data-testid="bulk-new-project-input"
                  placeholder="e.g. Quartet Standards"
                  value={bulkNewProjectName}
                  onInput={(e) => setBulkNewProjectName(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && bulkNewProjectName.trim() && !isCreatingBulkProject) {
                      void handleCreateProjectFromSelection();
                    }
                  }}
                />
              </label>
            </div>
            <div className={styles.mergeFooter}>
              <button
                type="button"
                className={styles.mergeCancelBtn}
                onClick={() => setIsBulkNewProjectOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.mergeConfirmBtn}
                data-testid="bulk-new-project-create-btn"
                disabled={isCreatingBulkProject || !bulkNewProjectName.trim()}
                onClick={() => void handleCreateProjectFromSelection()}
              >
                {isCreatingBulkProject ? 'Creating…' : 'Create & Assign'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Setlist Packet Confirmation Modal */}
      {confirmDeletePacketPdf && (
        <div
          className={styles.mergeBackdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-packet-modal-title"
          data-testid="delete-packet-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmDeletePacketId(null);
          }}
        >
          <div className={styles.mergeDialog} onClick={(e) => e.stopPropagation()}>
            <div className={styles.mergeHeader}>
              <h2 id="delete-packet-modal-title" className={styles.mergeTitle}>
                Delete Setlist Packet
              </h2>
              <button
                type="button"
                className={styles.mergeCloseBtn}
                onClick={() => setConfirmDeletePacketId(null)}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>
            <div className={styles.mergeBody}>
              <p className={styles.packetDeleteLead}>
                Permanently delete <strong>{confirmDeletePacketPdf.filename}</strong> and its{' '}
                <strong>{packetChartCounts.get(confirmDeletePacketPdf.id) ?? 0}</strong> exclusive{' '}
                {(packetChartCounts.get(confirmDeletePacketPdf.id) ?? 0) === 1 ? 'chart' : 'charts'}
                ?
              </p>
              <p className={styles.bulkMetaHint}>
                The PDF file will be removed from local storage. Any songs that also appear in your
                books or other PDFs will remain untouched.
              </p>
            </div>
            <div className={styles.mergeFooter}>
              <button
                type="button"
                className={styles.mergeCancelBtn}
                data-testid="cancel-delete-packet-btn"
                onClick={() => setConfirmDeletePacketId(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.packetDeleteModalBtn}
                data-testid="confirm-delete-packet-btn"
                disabled={isDeletingPacket}
                onClick={() => void handleConfirmDeletePacket(confirmDeletePacketPdf.id)}
              >
                {isDeletingPacket ? 'Deleting…' : 'Delete Packet'}
              </button>
            </div>
          </div>
        </div>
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
