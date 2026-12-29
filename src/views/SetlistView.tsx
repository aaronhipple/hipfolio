import { useSignal } from '@preact/signals';
import type { TargetedEvent } from 'preact';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import {
  IconArrowLeftRight,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconDownload,
  IconEye,
  IconGripVertical,
  IconMoreVertical,
  IconPencil,
  IconPlay,
  IconX,
} from '../components/Icons';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../engine/bookPageResolver';
import {
  buildBookPdfsByBookId,
  buildPreferredRankMap,
  type ChartPriorityOptions,
  pickPreferredChart,
  sortChartsByPreference,
} from '../engine/chartPriority';
import { matchesQueryTokens, normalizeSearchText, searchIndexedSongs } from '../engine/searchIndex';
import { parseTextSetlist } from '../engine/textSetlistParser';
import { normalizeTitle, titleSimilarity } from '../engine/titleMatch';
import { parseMusicalKey } from '../engine/transposition';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type {
  Chart,
  InstrumentTransposition,
  PdfFile,
  Setlist,
  SetlistChartItem,
  SetlistItem,
  SetlistPlaceholderItem,
  SetlistSectionItem,
  Song,
} from '../model/types';
import { deleteSetlistAtomically } from '../services/integrityService';
import { appendChartToSetlist, SetlistAppendError } from '../services/setlistService';
import {
  booksSignal,
  buildBookProjectMap,
  chartBelongsToProject,
  chartsSignal,
  openLibrary,
  openSetlistInReader,
  pdfFilesSignal,
  projectsSignal,
  searchIndexSignal,
  selectedSetlistId,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { blobStore } from '../storage/blobStore';
import { putSetlist } from '../storage/db';
import { createLazyComponent } from '../utils/lazyComponent';
import styles from './SetlistView.module.css';
import { ChartPreviewDialog, type ChartPreviewTarget } from './setlist/ChartPreviewDialog';
import { type SetlistEdit, SetlistEditError, saveSetlistEdit } from './setlist/saveSetlistEdit';
import {
  CANONICAL_TRANSPOSITION_ORDER,
  countSetlistSongs,
  MAX_VISIBLE_PICKER_CHARTS,
  matchTagToken,
  type PickerSongGroup,
  renumberDefaultSections,
  summarizePastePreview,
  TRANSPOSITION_LABELS,
  titleCollator,
} from './setlist/setlistModel';

export { renumberDefaultSections };

const LazySetlistExportModal = createLazyComponent(
  () => import('../components/SetlistExportModal').then((m) => m.SetlistExportModal),
  { dialogPending: true },
);

type TuneItem = SetlistChartItem | SetlistPlaceholderItem;
type EditSurface = 'editor' | 'details' | 'paste' | 'link';
type SectionDraft = {
  setlistId: string;
  itemId: string;
  value: string;
  revision: number;
  action: 'patch' | 'sectionPreset';
  acknowledged?: { revision: number; value: string };
};
const sectionDraftKey = (setlistId: string, itemId: string) => `${setlistId}\u0000${itemId}`;

export function SetlistView() {
  const selectedId = selectedSetlistId.value;
  const previousSelectedId = useRef(selectedId);
  const pickerId = useId();
  const setlists = setlistsSignal.value;
  const liveSetlist = selectedId ? setlists.find((s) => s.id === selectedId) : undefined;
  const lastSetlist = useRef<Setlist | undefined>(undefined);
  if (liveSetlist) lastSetlist.current = liveSetlist;

  const [mobileTab, setMobileTab] = useState<'setlist' | 'add-charts'>('setlist');
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 90);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [isTagPopoverOpen, setIsTagPopoverOpen] = useState(false);
  const [prioritizedProjectId, setPrioritizedProjectId] = useState<string>(
    () => liveSetlist?.projectId ?? '',
  );
  const prioritySetlistIdRef = useRef(liveSetlist?.id);
  const [expandedPickerSongIds, setExpandedPickerSongIds] = useState<Set<string>>(() => new Set());
  const [showPlaceholderForm, setShowPlaceholderForm] = useState(false);
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [missingPdfItemIds, setMissingPdfItemIds] = useState<Set<string>>(() => new Set());
  const [showExportModal, setShowExportModal] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // Placeholder form fields
  const [placeholderTitle, setPlaceholderTitle] = useState('');
  const [placeholderKey, setPlaceholderKey] = useState('');
  const [placeholderTempo, setPlaceholderTempo] = useState('');
  const [placeholderNote, setPlaceholderNote] = useState('');

  // Drag and drop state
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [dragArmedItemId, setDragArmedItemId] = useState<string | null>(null);
  const [openMenuIndex, setOpenMenuIndex] = useState<number | null>(null);

  // On-demand inline details editor state
  const [editingItem, setEditingItem] = useState<TuneItem | null>(null);
  const [editDraftTitle, setEditDraftTitle] = useState('');
  const [editDraftKey, setEditDraftKey] = useState('');
  const [editDraftInstrumentOverride, setEditDraftInstrumentOverride] = useState<
    InstrumentTransposition | ''
  >('');
  const [editDraftTempo, setEditDraftTempo] = useState('');
  const [editDraftNote, setEditDraftNote] = useState('');

  // Manual 1-tap placeholder linking / chart swap modal & auto-match status
  const [linkTarget, setLinkTarget] = useState<{ item: TuneItem; title: string } | null>(null);
  // Keep an open draft visible if a concurrent delete removes the setlist.
  const setlist =
    liveSetlist ??
    ((showPasteModal || linkTarget || editingItem) && lastSetlist.current?.id === selectedId
      ? lastSetlist.current
      : undefined);
  const [recentlyAddedChartId, setRecentlyAddedChartId] = useState<string | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const [preview, setPreview] = useState<ChartPreviewTarget | null>(null);
  const [savingChart, setSavingChart] = useState(false);
  const savingChartRef = useRef(false);
  const [pickerFeedback, setPickerFeedback] = useState<{
    setlistId: string;
    message: string;
    error?: boolean;
  } | null>(null);
  const [editErrors, setEditErrors] = useState<Partial<Record<EditSurface, string>>>({});
  const pendingDraftSaves = useSignal(new Set<EditSurface>());
  const isDraftSaving = (surface: EditSurface) => pendingDraftSaves.value.has(surface);
  const savingDetails = isDraftSaving('details');
  const savingPaste = isDraftSaving('paste');
  const onDraftChange =
    (surface: 'details' | 'paste', draftValue: string, update: (value: string) => void) =>
    (e: TargetedEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
      // An event can arrive before the disabled state has rendered.
      if (isDraftSaving(surface)) {
        e.currentTarget.value = draftValue;
        return;
      }
      update(e.currentTarget.value);
    };
  const showEditError = (surface: EditSurface) =>
    editErrors[surface] && (
      <p className={styles.pickerFeedbackError} role="alert">
        {editErrors[surface]}
      </p>
    );
  const clearEditError = (surface: EditSurface) =>
    setEditErrors((previous) => ({ ...previous, [surface]: undefined }));
  const pickerSearchRef = useRef<HTMLInputElement>(null);
  const emptyBackRef = useRef<HTMLButtonElement>(null);
  const restorePickerFocus = useCallback(() => {
    (pickerSearchRef.current ?? emptyBackRef.current)?.focus({ preventScroll: true });
  }, []);
  const [linkModalSearch, setLinkModalSearch] = useState('');
  const debouncedLinkModalSearch = useDebouncedValue(linkModalSearch, 90);
  const linkSearchInputRef = useRef<HTMLInputElement | null>(null);
  const [matchStatus, setMatchStatus] = useState<string | null>(null);
  const matchStatusTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (linkTarget) {
      // Auto-focus modal search input on open
      window.requestAnimationFrame(() => {
        linkSearchInputRef.current?.focus();
      });
    }
  }, [linkTarget]);

  useEffect(() => {
    if (previousSelectedId.current === selectedId) return;
    previousSelectedId.current = selectedId;
    setPreview((previous) => (previous?.setlistId === selectedId ? previous : null));
    setEditErrors({});
    setEditingItem(null);
    setLinkTarget(null);
    setShowPasteModal(false);
  }, [selectedId]);

  useEffect(() => {
    return () => {
      window.clearTimeout(flashTimerRef.current);
      if (matchStatusTimerRef.current !== null) {
        window.clearTimeout(matchStatusTimerRef.current);
      }
    };
  }, []);

  // Close anchored item menu on outside click or Escape
  useEffect(() => {
    if (openMenuIndex === null) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(`.${styles.itemMenuContainer}`)) {
        return;
      }
      setOpenMenuIndex(null);
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenuIndex(null);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenuIndex]);

  // Local state for setlist name editing
  const [nameInput, setNameInput] = useState(setlist?.name ?? '');
  const setlistName = setlist?.name;

  // Local draft state & debounce timers for inline section title editing
  const [sectionDrafts, setSectionDrafts] = useState<Record<string, SectionDraft>>({});
  const sectionCommitTimersRef = useRef<Map<string, number>>(new Map());
  const sectionDraftEntriesRef = useRef<Map<string, SectionDraft>>(new Map());
  const sectionSaveRunsRef = useRef<Map<string, { rerun: boolean }>>(new Map());
  const sectionRevisionRef = useRef(0);

  useEffect(() => {
    const timers = sectionCommitTimersRef.current;
    return () => {
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId);
      }
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (!dragArmedItemId) return;
    const clearArmed = () => setDragArmedItemId(null);
    window.addEventListener('pointerup', clearArmed);
    window.addEventListener('pointercancel', clearArmed);
    window.addEventListener('mouseup', clearArmed);
    return () => {
      window.removeEventListener('pointerup', clearArmed);
      window.removeEventListener('pointercancel', clearArmed);
      window.removeEventListener('mouseup', clearArmed);
    };
  }, [dragArmedItemId]);

  useEffect(() => {
    if (!liveSetlist) return;
    const confirmedKeys: string[] = [];
    for (const [key, draft] of sectionDraftEntriesRef.current) {
      if (draft.setlistId !== liveSetlist.id) continue;
      const item = liveSetlist.items.find((candidate) => candidate.id === draft.itemId);
      if (
        item?.kind !== 'section' ||
        (draft.acknowledged?.revision === draft.revision && draft.acknowledged.value === item.title)
      ) {
        confirmedKeys.push(key);
      }
    }
    if (!confirmedKeys.length) return;
    for (const key of confirmedKeys) {
      const timerId = sectionCommitTimersRef.current.get(key);
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
        sectionCommitTimersRef.current.delete(key);
      }
      sectionDraftEntriesRef.current.delete(key);
    }
    setSectionDrafts(Object.fromEntries(sectionDraftEntriesRef.current));
  }, [liveSetlist, sectionDrafts]);

  useEffect(() => {
    if (setlistName) {
      setNameInput(setlistName);
    }
  }, [setlistName]);

  // Lookup maps for songs and charts
  const songs = songsSignal.value;
  const charts = chartsSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const books = booksSignal.value;
  const activeInstrument = settingsSignal.value.activeInstrument;
  const preferredBookIds = settingsSignal.value.preferredBookIds;
  const songsMap = useMemo(() => new Map<string, Song>(songs.map((s) => [s.id, s])), [songs]);
  const chartsMap = useMemo(() => new Map<string, Chart>(charts.map((c) => [c.id, c])), [charts]);
  const bookProjectMap = useMemo(() => buildBookProjectMap(books), [books]);
  const bookTitlesById = useMemo(
    () => new Map<string, string>(books.map((b) => [b.id, b.title])),
    [books],
  );
  const pdfFilesById = useMemo(
    () => new Map<string, PdfFile>(pdfFiles.map((p) => [p.id, p])),
    [pdfFiles],
  );
  const bookPdfsByBookId = useMemo(() => buildBookPdfsByBookId(pdfFiles), [pdfFiles]);
  const preferredRankMap = useMemo(
    () => buildPreferredRankMap(preferredBookIds),
    [preferredBookIds],
  );
  const chartPriorityOptions = useMemo<ChartPriorityOptions>(
    () => ({
      preferredBookIds,
      preferredRankMap,
      activeInstrument,
      bookTitlesById,
      pdfFilesById,
      bookPdfsByBookId,
    }),
    [
      preferredBookIds,
      preferredRankMap,
      activeInstrument,
      bookTitlesById,
      pdfFilesById,
      bookPdfsByBookId,
    ],
  );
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

  const exclusiveStandalonePdfs = useMemo(() => {
    if (!setlist) return [];
    const setlistChartIds = new Set<string>();
    for (const item of setlist.items) {
      if (item.kind === 'chart') setlistChartIds.add(item.chartId);
    }
    if (setlistChartIds.size === 0) return [];

    // Find standalone (non-book) PDFs referenced by charts in this setlist
    const candidatePdfIds = new Set<string>();
    for (const chart of charts) {
      if (setlistChartIds.has(chart.id) && !chart.bookId && chart.pdfId) {
        candidatePdfIds.add(chart.pdfId);
      }
    }
    for (const pdf of pdfFiles) {
      if (pdf.kind === 'flattened-setlist' && pdf.ownerSetlistId === setlist.id && !pdf.bookId) {
        candidatePdfIds.add(pdf.id);
      }
    }
    if (candidatePdfIds.size === 0) return [];

    // Exclude any PDF referenced by another setlist
    const chartById = new Map(charts.map((c) => [c.id, c]));
    for (const other of setlists) {
      if (other.id === setlist.id) continue;
      for (const item of other.items) {
        if (item.kind === 'chart') {
          const ch = chartById.get(item.chartId);
          if (ch?.pdfId) candidatePdfIds.delete(ch.pdfId);
        }
      }
    }

    return pdfFiles.filter((p) => {
      if (p.bookId || !candidatePdfIds.has(p.id)) return false;
      const pdfCharts = charts.filter((c) => c.pdfId === p.id);
      if (pdfCharts.some((c) => Boolean(c.bookId))) return false;
      if (p.kind === 'flattened-setlist') return true;
      return (
        p.kind === 'standalone' &&
        p.projectIds.length === 0 &&
        pdfCharts.every((c) => c.projectIds.length === 0)
      );
    });
  }, [setlist, charts, setlists, pdfFiles]);

  const handleDuplicateSetlist = async () => {
    if (!setlist) return;
    const now = Date.now();
    const cloned: Setlist = {
      ...setlist,
      id: crypto.randomUUID(),
      name: `${setlist.name} (Copy)`,
      items: setlist.items.map((item) => ({
        ...item,
        id: crypto.randomUUID(),
      })),
      updatedAt: now,
    };
    await putSetlist(cloned);
    if (!setlistsSignal.value.some((s) => s.id === cloned.id)) {
      setlistsSignal.value = [...setlistsSignal.value, cloned];
    }
    selectedSetlistId.value = cloned.id;
  };

  const handleDeleteSetlist = async (includeExclusivePdfs: boolean) => {
    if (!setlist) return;
    const idToDelete = setlist.id;
    setConfirmingDelete(false);

    await deleteSetlistAtomically(idToDelete, {
      deleteExclusiveFlattenedPdfs: includeExclusivePdfs,
    });

    openLibrary();
  };

  const handleAddChartToSetlist = async (
    setlistId: string,
    chartId: string,
    title: string,
    fromPreview?: ChartPreviewTarget,
  ): Promise<string | null> => {
    if (savingChartRef.current) return null;
    savingChartRef.current = true;
    setSavingChart(true);
    setPickerFeedback(null);
    try {
      const saved = await appendChartToSetlist(setlistId, chartId);
      setPickerFeedback({ setlistId, message: `Added ${title} to ${saved.name}.` });
      setRecentlyAddedChartId(chartId);
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setRecentlyAddedChartId(null), 950);
      if (fromPreview) setPreview((current) => (current === fromPreview ? null : current));
      return null;
    } catch (error) {
      const message =
        error instanceof SetlistAppendError
          ? error.code === 'setlist-missing'
            ? 'This setlist no longer exists.'
            : error.message
          : 'Could not add the chart. Try again.';
      if (!fromPreview) setPickerFeedback({ setlistId, message, error: true });
      return message;
    } finally {
      savingChartRef.current = false;
      setSavingChart(false);
    }
  };

  const previewDialog = preview && preview.setlistId === selectedId && (
    <ChartPreviewDialog
      target={preview}
      saving={savingChart}
      focusFallback={restorePickerFocus}
      onClose={() => {
        if (!savingChartRef.current) setPreview(null);
      }}
      onAdd={() =>
        handleAddChartToSetlist(preview.setlistId, preview.chartId, preview.title, preview)
      }
    />
  );

  if (!setlist) {
    return (
      <div className={styles.container}>
        {previewDialog}
        <div className={styles.emptyState}>
          <h2 className={styles.emptyStateTitle}>No Setlist Selected</h2>
          <p className={styles.emptyStateText}>
            Select an existing setlist from the library or create a new setlist to begin.
          </p>
          {showEditError('editor')}
          {pickerFeedback?.setlistId === selectedId && pickerFeedback.error && (
            <p className={styles.pickerFeedbackError} role="alert">
              {pickerFeedback.message}
            </p>
          )}
          <button
            type="button"
            ref={emptyBackRef}
            className={styles.backBtn}
            onClick={() => {
              openLibrary();
            }}
          >
            <IconChevronLeft size={16} />
            <span>Return to Library</span>
          </button>
        </div>
      </div>
    );
  }

  const saveSetlist = async (
    edit: SetlistEdit,
    surface: EditSurface = 'editor',
    setlistId = setlist.id,
  ) => {
    // Keep draft submissions single-flight, but enqueue every explicit project change.
    const guardDraft = surface !== 'editor' && edit.type !== 'project';
    if (guardDraft && isDraftSaving(surface)) return false;
    if (guardDraft) pendingDraftSaves.value = new Set(pendingDraftSaves.value).add(surface);
    clearEditError(surface);
    try {
      return await saveSetlistEdit(setlistId, edit);
    } catch (error) {
      if (selectedSetlistId.value === setlistId) {
        const message =
          surface === 'editor'
            ? 'Could not save the setlist edit. Reopen the setlist and try again.'
            : error instanceof SetlistEditError
              ? error.message
              : 'Could not save the setlist edit. Try again.';
        setEditErrors((previous) => ({ ...previous, [surface]: message }));
      }
      return false;
    } finally {
      if (guardDraft) {
        const pending = new Set(pendingDraftSaves.value);
        pending.delete(surface);
        pendingDraftSaves.value = pending;
      }
    }
  };

  const handleNameBlur = async () => {
    const trimmed = nameInput.trim();
    if (trimmed && trimmed !== setlist.name) {
      await saveSetlist({ type: 'rename', name: trimmed });
    } else {
      setNameInput(setlist.name);
    }
  };

  const handleAddSection = async (customTitle?: string) => {
    const newSection: SetlistSectionItem = {
      id: crypto.randomUUID(),
      kind: 'section',
      title: customTitle ?? 'Set 1',
    };
    await saveSetlist({ type: 'append', items: [newSection] });
  };

  const handleAddPlaceholder = async (e: Event) => {
    e.preventDefault();
    if (!placeholderTitle.trim()) return;

    const parsedKey = placeholderKey.trim() ? parseMusicalKey(placeholderKey.trim()) : null;
    const newPlaceholder: SetlistPlaceholderItem = {
      id: crypto.randomUUID(),
      kind: 'placeholder',
      title: placeholderTitle.trim(),
      key: parsedKey ?? undefined,
      tempo: placeholderTempo.trim() || undefined,
      note: placeholderNote.trim() || undefined,
    };

    const saved = await saveSetlist({ type: 'append', items: [newPlaceholder] });
    if (!saved) return;

    setPlaceholderTitle('');
    setPlaceholderKey('');
    setPlaceholderTempo('');
    setPlaceholderNote('');
    setShowPlaceholderForm(false);
  };

  const closePasteModal = () => {
    if (!isDraftSaving('paste')) setShowPasteModal(false);
  };

  const handlePasteSubmit = async () => {
    if (isDraftSaving('paste')) return;
    if (!pasteText.trim()) {
      closePasteModal();
      return;
    }

    const parsedLines = parseTextSetlist(pasteText);
    const allCharts = chartsSignal.value;
    const allSongs = songsSignal.value;
    const localSongMap = new Map(allSongs.map((s) => [s.id, s]));

    const targetProjectId = prioritizedProjectId;
    const projectCharts = targetProjectId
      ? allCharts.filter((c) => chartBelongsToProject(c, targetProjectId, bookProjectMap))
      : allCharts;
    const otherCharts = targetProjectId
      ? allCharts.filter((c) => !chartBelongsToProject(c, targetProjectId, bookProjectMap))
      : [];

    interface ChartMatcher {
      exactByNormTitle: Map<string, Chart[]>;
      uniqueSongs: Array<{ song: Song; preferredChart: Chart }>;
    }

    function buildMatcher(candidates: Chart[]): ChartMatcher {
      const exactByNormTitle = new Map<string, Chart[]>();
      const chartsBySongId = new Map<string, { song: Song; charts: Chart[] }>();

      for (const c of candidates) {
        const s = localSongMap.get(c.songId);
        if (!s) continue;

        const normFromTitle = normalizeTitle(s.title);
        const primaryKey = s.normalizedTitle;
        const primaryBucket = exactByNormTitle.get(primaryKey);
        if (primaryBucket) {
          primaryBucket.push(c);
        } else {
          exactByNormTitle.set(primaryKey, [c]);
        }

        if (normFromTitle !== primaryKey) {
          const altBucket = exactByNormTitle.get(normFromTitle);
          if (altBucket) {
            altBucket.push(c);
          } else {
            exactByNormTitle.set(normFromTitle, [c]);
          }
        }

        const songEntry = chartsBySongId.get(s.id);
        if (songEntry) {
          songEntry.charts.push(c);
        } else {
          chartsBySongId.set(s.id, { song: s, charts: [c] });
        }
      }

      const uniqueSongs: Array<{ song: Song; preferredChart: Chart }> = [];
      for (const { song, charts: songCharts } of chartsBySongId.values()) {
        const preferred = pickPreferredChart(songCharts, chartPriorityOptions);
        if (preferred) {
          uniqueSongs.push({ song, preferredChart: preferred });
        }
      }

      return { exactByNormTitle, uniqueSongs };
    }

    function matchInCharts(tuneTitle: string, matcher: ChartMatcher): Chart | null {
      const norm = normalizeTitle(tuneTitle);
      const exactMatches = matcher.exactByNormTitle.get(norm);
      if (exactMatches && exactMatches.length > 0) {
        return pickPreferredChart(exactMatches, chartPriorityOptions) ?? exactMatches[0];
      }

      // Normalize common dialect/g-dropping variants (e.g. "lookin" <-> "looking")
      const dialectNorm = norm.replace(/\bin\b/g, 'ing');

      let bestChart: Chart | null = null;
      let bestSim = 0;
      for (const { song, preferredChart } of matcher.uniqueSongs) {
        const songNorm = normalizeTitle(song.title);
        const songDialectNorm = songNorm.replace(/\bin\b/g, 'ing');
        if (dialectNorm.length >= 4 && dialectNorm === songDialectNorm) {
          return preferredChart;
        }
        // Prefix match only when the library song adds a parenthetical subtitle
        // (e.g. pasted "Don't Fit In" -> library "Don't Fit In (No Matter How I Try)")
        const prefixMatch = norm.length >= 6 && songNorm.startsWith(`${norm} `);
        const sim = prefixMatch ? 0.88 : titleSimilarity(tuneTitle, song.title);
        if (sim >= 0.72 && sim > bestSim) {
          bestSim = sim;
          bestChart = preferredChart;
        }
      }
      return bestChart;
    }

    const projectMatcher = buildMatcher(projectCharts);
    const otherMatcher = otherCharts.length > 0 ? buildMatcher(otherCharts) : null;

    const newItems: SetlistItem[] = parsedLines.map((line) => {
      if (line.type === 'section') {
        return {
          id: crypto.randomUUID(),
          kind: 'section',
          title: line.title,
        };
      }

      let matched = matchInCharts(line.title, projectMatcher);
      if (!matched && otherMatcher) {
        matched = matchInCharts(line.title, otherMatcher);
      }

      if (matched) {
        return {
          id: crypto.randomUUID(),
          kind: 'chart',
          chartId: matched.id,
          ...(line.key ? { targetKey: line.key } : {}),
          ...(line.note ? { note: line.note } : {}),
        };
      }

      return {
        id: crypto.randomUUID(),
        kind: 'placeholder',
        title: line.title,
        ...(line.key ? { key: line.key } : {}),
        ...(line.note ? { note: line.note } : {}),
      };
    });

    const saved = await saveSetlist({ type: 'append', items: newItems }, 'paste');
    if (!saved) return;

    setPasteText('');
    setShowPasteModal(false);
  };

  const handleSelectLibraryChart = async (chartId: string) => {
    if (linkTarget) {
      const { id: itemId, kind } = linkTarget.item;
      const saved = await saveSetlist({ type: 'link', links: [{ itemId, kind, chartId }] }, 'link');
      if (saved) {
        setLinkTarget((current) => (current === linkTarget ? null : current));
        setSearchQuery('');
        setMobileTab('setlist');
      }
      return;
    }
    const chart = chartsMap.get(chartId);
    await handleAddChartToSetlist(
      setlist.id,
      chartId,
      (chart && songsMap.get(chart.songId)?.title) || 'chart',
    );
  };

  const handleUnlinkChartToPlaceholder = async (
    item: SetlistChartItem,
    title: string,
    surface: 'details' | 'link',
  ) => {
    const saved = await saveSetlist(
      { type: 'unlink', itemId: item.id, expectedChartId: item.chartId, title },
      surface,
    );
    if (!saved) return;
    if (surface === 'details') {
      setEditingItem((current) => (current === editingItem ? null : current));
    } else {
      setLinkTarget((current) => (current === linkTarget ? null : current));
    }
  };

  const handleStartLinking = (item: TuneItem, title: string) => {
    if (isDraftSaving('details')) return;
    setEditingItem(null);
    setLinkTarget({ item, title });
    setLinkModalSearch('');
    clearEditError('link');
  };

  const handleCancelLinking = () => {
    setLinkTarget(null);
    setLinkModalSearch('');
  };

  const openPasteModal = () => {
    if (isDraftSaving('paste')) return;
    clearEditError('paste');
    setShowPasteModal(true);
  };

  useEscapeKey(closePasteModal, showPasteModal);
  useEscapeKey(() => setHeaderMenuOpen(false), headerMenuOpen);
  useEscapeKey(() => setConfirmingDelete(false), confirmingDelete);
  useEscapeKey(() => setIsTagPopoverOpen(false), isTagPopoverOpen);
  useEscapeKey(handleCancelLinking, linkTarget !== null);

  useEffect(() => {
    if (!headerMenuOpen) return;
    const handleDocClick = () => setHeaderMenuOpen(false);
    document.addEventListener('click', handleDocClick);
    return () => document.removeEventListener('click', handleDocClick);
  }, [headerMenuOpen]);

  // Passive missing-PDF check: runs quietly in the background and only surfaces UI if a chart's PDF is absent locally
  useEffect(() => {
    let cancelled = false;
    const verifyBlobs = async () => {
      const pdfsByBookId = new Map<string, string[]>();
      for (const pdf of pdfFilesSignal.value) {
        if (pdf.bookId) {
          const list = pdfsByBookId.get(pdf.bookId);
          if (list) list.push(pdf.id);
          else pdfsByBookId.set(pdf.bookId, [pdf.id]);
        }
      }

      const hasCache = new Map<string, boolean>();
      const checkBlob = async (pdfId: string): Promise<boolean> => {
        const cached = hasCache.get(pdfId);
        if (cached !== undefined) return cached;
        try {
          const present = await blobStore.has(pdfId);
          hasCache.set(pdfId, present);
          return present;
        } catch {
          hasCache.set(pdfId, false);
          return false;
        }
      };

      const missing = new Set<string>();
      for (const item of setlist.items) {
        if (item.kind !== 'chart') continue;
        const chart = chartsMap.get(item.chartId);
        if (!chart || chart.chordChart) continue;

        if (chart.bookId) {
          const linkedPdfIds = pdfsByBookId.get(chart.bookId) ?? [];
          if (linkedPdfIds.length === 0) {
            missing.add(item.id);
          } else {
            let anyPresent = false;
            for (const pid of linkedPdfIds) {
              if (await checkBlob(pid)) {
                anyPresent = true;
                break;
              }
            }
            if (!anyPresent) missing.add(item.id);
          }
        } else if (chart.pdfId) {
          const present = await checkBlob(chart.pdfId);
          if (!present) missing.add(item.id);
        } else {
          missing.add(item.id);
        }
      }

      if (!cancelled) {
        setMissingPdfItemIds(missing);
      }
    };

    void verifyBlobs();
    return () => {
      cancelled = true;
    };
  }, [setlist.items, chartsMap, pdfFilesSignal.value]);

  const handleAutoMatchPlaceholders = async () => {
    const totalPlaceholders = setlist.items.filter((it) => it.kind === 'placeholder').length;
    if (totalPlaceholders === 0) return;

    const prioritizedByNorm = new Map<string, Chart[]>();
    const allByNorm = new Map<string, Chart[]>();

    const pushToBucket = (map: Map<string, Chart[]>, key: string, chart: Chart) => {
      const bucket = map.get(key);
      if (bucket) {
        bucket.push(chart);
      } else {
        map.set(key, [chart]);
      }
    };

    for (const c of charts) {
      const s = songsMap.get(c.songId);
      if (!s) continue;
      const primaryKey = s.normalizedTitle;
      const altKey = normalizeTitle(s.title);
      const isPrioritized =
        Boolean(prioritizedProjectId) &&
        chartBelongsToProject(c, prioritizedProjectId, bookProjectMap);

      if (isPrioritized) {
        pushToBucket(prioritizedByNorm, primaryKey, c);
        if (altKey !== primaryKey) {
          pushToBucket(prioritizedByNorm, altKey, c);
        }
      }

      pushToBucket(allByNorm, primaryKey, c);
      if (altKey !== primaryKey) {
        pushToBucket(allByNorm, altKey, c);
      }
    }

    const links = setlist.items.flatMap((item) => {
      if (item.kind !== 'placeholder') return [];
      const norm = normalizeTitle(item.title);
      const prioritizedCandidates = prioritizedByNorm.get(norm);
      const allCandidates = allByNorm.get(norm);
      const matched =
        (prioritizedCandidates
          ? pickPreferredChart(prioritizedCandidates, chartPriorityOptions)
          : undefined) ??
        (allCandidates ? pickPreferredChart(allCandidates, chartPriorityOptions) : undefined);
      return matched
        ? [{ itemId: item.id, kind: item.kind, chartId: matched.id, matchTitle: item.title }]
        : [];
    });

    const matchedCount = links.length;
    if (matchedCount && !(await saveSetlist({ type: 'link', links }))) return;

    if (matchStatusTimerRef.current !== null) {
      window.clearTimeout(matchStatusTimerRef.current);
    }
    setMatchStatus(`Matched ${matchedCount} of ${totalPlaceholders}`);
    matchStatusTimerRef.current = window.setTimeout(() => {
      setMatchStatus(null);
      matchStatusTimerRef.current = null;
    }, 4000);
  };

  const openDetailsEditor = (item: TuneItem) => {
    if (isDraftSaving('details')) return;
    if (editingItem?.id === item.id) {
      void commitDetailsEditor();
      return;
    }
    clearEditError('details');
    if (item.kind === 'placeholder') {
      setEditDraftTitle(item.title);
      setEditDraftKey(item.key?.display ?? '');
      setEditDraftInstrumentOverride('');
      setEditDraftTempo(item.tempo ?? '');
      setEditDraftNote(item.note ?? '');
    } else {
      setEditDraftTitle('');
      setEditDraftKey(item.targetKey?.display ?? '');
      setEditDraftInstrumentOverride(item.instrumentOverride ?? '');
      setEditDraftTempo(item.tempo ?? '');
      setEditDraftNote(item.note ?? '');
    }
    setEditingItem(item);
  };

  const commitDetailsEditor = async () => {
    const item = editingItem;
    if (!item || isDraftSaving('details')) return;

    // Compare with the draft's starting values, never with a refreshed live row.
    const initialKey = (item.kind === 'chart' ? item.targetKey : item.key)?.display ?? '';
    const parsedKey = parseMusicalKey(editDraftKey.trim()) ?? undefined;
    const common = {
      ...(editDraftTempo !== (item.tempo ?? '')
        ? { tempo: editDraftTempo.trim() || undefined }
        : {}),
      ...(editDraftNote !== (item.note ?? '') ? { note: editDraftNote.trim() || undefined } : {}),
    };
    const patch =
      item.kind === 'placeholder'
        ? {
            kind: item.kind,
            fields: {
              ...common,
              ...(editDraftTitle.trim() && editDraftTitle !== item.title
                ? { title: editDraftTitle.trim() }
                : {}),
              ...(editDraftKey !== initialKey ? { key: parsedKey } : {}),
            },
          }
        : {
            kind: item.kind,
            fields: {
              ...common,
              ...(editDraftKey !== initialKey ? { targetKey: parsedKey } : {}),
              ...(editDraftInstrumentOverride !== (item.instrumentOverride ?? '')
                ? { instrumentOverride: editDraftInstrumentOverride || undefined }
                : {}),
            },
          };
    if (
      Object.keys(patch.fields).length &&
      !(await saveSetlist({ type: 'patch', itemId: item.id, patch }, 'details'))
    )
      return;
    setEditingItem((current) => (current === item ? null : current));
  };

  const handleMove = (fromIndex: number, toIndex: number) => {
    const item = setlist.items[fromIndex];
    const anchor = setlist.items[toIndex];
    if (!item || !anchor || item.id === anchor.id) return;
    void saveSetlist({
      type: 'move',
      itemId: item.id,
      anchorId: anchor.id,
      position: fromIndex < toIndex ? 'after' : 'before',
    });
  };

  const handleRemove = async (itemId: string) => {
    if (editingItem?.id === itemId && isDraftSaving('details')) return;
    if (await saveSetlist({ type: 'remove', itemId })) {
      setEditingItem((current) =>
        current?.id === itemId && !isDraftSaving('details') ? null : current,
      );
    }
  };

  const clearSectionTimer = (key: string) => {
    const existingTimer = sectionCommitTimersRef.current.get(key);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      sectionCommitTimersRef.current.delete(key);
    }
  };

  const setSectionDraft = (
    setlistId: string,
    itemId: string,
    value: string,
    action: SectionDraft['action'],
  ) => {
    const key = sectionDraftKey(setlistId, itemId);
    sectionDraftEntriesRef.current.set(key, {
      setlistId,
      itemId,
      value,
      revision: ++sectionRevisionRef.current,
      action,
    });
    setSectionDrafts(Object.fromEntries(sectionDraftEntriesRef.current));
  };

  const saveSectionTitleNow = async (setlistId: string, itemId: string) => {
    const key = sectionDraftKey(setlistId, itemId);
    const running = sectionSaveRunsRef.current.get(key);
    if (running) {
      running.rerun = true;
      return;
    }
    const run = { rerun: true };
    sectionSaveRunsRef.current.set(key, run);
    try {
      while (run.rerun) {
        run.rerun = false;
        const draft = sectionDraftEntriesRef.current.get(key);
        if (!draft) break;
        if (draft.acknowledged?.revision === draft.revision) break;
        const { value, revision, action } = draft;
        const edit: SetlistEdit =
          action === 'sectionPreset'
            ? { type: 'sectionPreset', itemId, title: value }
            : { type: 'patch', itemId, patch: { kind: 'section', fields: { title: value } } };
        const saved = await saveSetlist(edit, 'editor', setlistId);
        const current = sectionDraftEntriesRef.current.get(key);
        if (!current) break;
        if (current.revision !== revision) {
          run.rerun = true;
          continue;
        }
        if (!saved) break;
        const savedSection = saved.items.find((item) => item.id === itemId);
        if (savedSection?.kind !== 'section') break;
        current.acknowledged = { revision, value: savedSection.title };
        setSectionDrafts(Object.fromEntries(sectionDraftEntriesRef.current));
        break;
      }
    } finally {
      if (sectionSaveRunsRef.current.get(key) === run) {
        sectionSaveRunsRef.current.delete(key);
      }
    }
  };

  const commitSectionTitle = (setlistId: string, itemId: string) => {
    const key = sectionDraftKey(setlistId, itemId);
    clearSectionTimer(key);
    const draft = sectionDraftEntriesRef.current.get(key);
    if (!draft || draft.acknowledged?.revision === draft.revision) return;
    void saveSectionTitleNow(setlistId, itemId);
  };

  const handleSectionTitleInput = (setlistId: string, itemId: string, value: string) => {
    const key = sectionDraftKey(setlistId, itemId);
    clearEditError('editor');
    setSectionDraft(setlistId, itemId, value, 'patch');
    const running = sectionSaveRunsRef.current.get(key);
    if (running) running.rerun = true;
    clearSectionTimer(key);
    const timerId = window.setTimeout(() => {
      sectionCommitTimersRef.current.delete(key);
      void saveSectionTitleNow(setlistId, itemId);
    }, 200);
    sectionCommitTimersRef.current.set(key, timerId);
  };

  const handleSectionPreset = (setlistId: string, itemId: string, title: string) => {
    const key = sectionDraftKey(setlistId, itemId);
    clearSectionTimer(key);
    setSectionDraft(setlistId, itemId, title, 'sectionPreset');
    void saveSectionTitleNow(setlistId, itemId);
  };

  // Drag and drop handlers
  const handleDragStart = (e: DragEvent, itemId: string) => {
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', itemId);
      e.dataTransfer.effectAllowed = 'move';
    }
    setDraggedItemId(itemId);
  };

  const handleDragOver = (e: DragEvent, idx: number) => {
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'move';
    }
    setDragOverIndex(idx);
  };

  const handleDrop = (e: DragEvent, targetIdx: number) => {
    e.preventDefault();
    setDragOverIndex(null);
    if (draggedItemId === null) return;
    const fromIndex = setlist.items.findIndex(({ id }) => id === draggedItemId);
    if (fromIndex !== -1) handleMove(fromIndex, targetIdx);
    setDraggedItemId(null);
    setDragArmedItemId(null);
  };

  const handleDragEnd = () => {
    setDraggedItemId(null);
    setDragOverIndex(null);
    setDragArmedItemId(null);
  };

  const availableTags = useMemo(() => {
    const order = [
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
    const rank = new Map(order.map((t, i) => [t, i]));
    const set = new Set<string>();
    for (const s of songs) {
      for (const t of s.tags) {
        if (t.trim()) set.add(t.trim().toLowerCase());
      }
    }
    for (const c of charts) {
      for (const t of c.tags) {
        if (t.trim()) set.add(t.trim().toLowerCase());
      }
    }
    return Array.from(set).sort((a, b) => {
      const ra = rank.get(a) ?? 999;
      const rb = rank.get(b) ?? 999;
      return ra !== rb ? ra - rb : a.localeCompare(b);
    });
  }, [songs, charts]);

  // Use the saved project when entering a setlist, not on every live-query refresh of it.
  useEffect(() => {
    if (prioritySetlistIdRef.current === setlist.id) return;
    prioritySetlistIdRef.current = setlist.id;
    setPrioritizedProjectId(setlist.projectId ?? '');
  }, [setlist.id, setlist.projectId]);

  const handleSelectPrioritizedProject = (
    nextProjectId: string,
    surface: 'editor' | 'paste' = 'editor',
  ) => {
    setPrioritizedProjectId(nextProjectId);
    void saveSetlist({ type: 'project', projectId: nextProjectId || undefined }, surface);
  };

  // Pre-group & pre-sort all playable charts by song once (prioritizing active project charts first)
  const activePriorityProjectId = prioritizedProjectId;
  const sortedSongGroups = useMemo<PickerSongGroup[]>(() => {
    const bySongId = new Map<string, PickerSongGroup>();
    for (const chart of charts) {
      if (chart.bookId && !chart.chordChart) {
        const resolvedBookPdf = activeBookPdfByBookId.get(chart.bookId);
        if (isBookPageMissingInPdf(chart.bookPage, resolvedBookPdf)) {
          continue;
        }
      }
      const song = songsMap.get(chart.songId);
      if (!song) continue;
      let group = bySongId.get(song.id);
      if (!group) {
        group = { song, charts: [] };
        bySongId.set(song.id, group);
      }
      group.charts.push(chart);
    }

    const groups = Array.from(bySongId.values());
    for (const group of groups) {
      if (group.charts.length > 1) {
        const prefSorted = sortChartsByPreference(group.charts, chartPriorityOptions);
        if (activePriorityProjectId) {
          const inProject: Chart[] = [];
          const outsideProject: Chart[] = [];
          for (const c of prefSorted) {
            if (chartBelongsToProject(c, activePriorityProjectId, bookProjectMap)) {
              inProject.push(c);
            } else {
              outsideProject.push(c);
            }
          }
          group.charts = [...inProject, ...outsideProject];
        } else {
          group.charts = prefSorted;
        }
      }
    }
    groups.sort((a, b) => titleCollator.compare(a.song.title, b.song.title));
    return groups;
  }, [
    charts,
    songsMap,
    activeBookPdfByBookId,
    chartPriorityOptions,
    activePriorityProjectId,
    bookProjectMap,
  ]);

  const projectNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projectsSignal.value) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projectsSignal.value]);

  const searchIndex = searchIndexSignal.value;

  // Filter pre-sorted song groups using the shared pre-normalized search index + debounced query + #tag tokens
  const filteredSongGroups = useMemo(() => {
    const rawTokens = debouncedSearchQuery.trim().split(/\s+/).filter(Boolean);
    const tagQueryTokens: string[] = [];
    const textParts: string[] = [];
    for (const token of rawTokens) {
      if (token.startsWith('#')) {
        const stripped = token.slice(1).toLowerCase();
        if (stripped.length > 0) {
          tagQueryTokens.push(stripped);
        }
      } else {
        textParts.push(token);
      }
    }
    const textQuery = textParts.join(' ');
    const normQuery = normalizeSearchText(textQuery);
    if (!selectedTag && tagQueryTokens.length === 0 && !normQuery) return sortedSongGroups;

    const queryTokens = normQuery ? normQuery.split(' ').filter(Boolean) : [];
    const matchedSongOrder =
      queryTokens.length > 0
        ? new Map(searchIndexedSongs(searchIndex, textQuery).map((m, idx) => [m.songId, idx]))
        : null;

    const filtered = sortedSongGroups.filter((group) => {
      const { song, charts: groupCharts } = group;
      if (selectedTag) {
        const hasTag =
          song.tags?.some((t) => t.trim().toLowerCase() === selectedTag) ||
          groupCharts.some((c) => c.tags?.some((t) => t.trim().toLowerCase() === selectedTag));
        if (!hasTag) return false;
      }
      if (tagQueryTokens.length > 0) {
        for (const token of tagQueryTokens) {
          const hasTag =
            song.tags?.some((t) => matchTagToken(t, token)) ||
            groupCharts.some((c) => c.tags?.some((t) => matchTagToken(t, token)));
          if (!hasTag) return false;
        }
      }
      if (!matchedSongOrder) return true;
      return matchedSongOrder.has(song.id);
    });

    if (matchedSongOrder) {
      filtered.sort(
        (a, b) =>
          (matchedSongOrder.get(a.song.id) ?? Number.MAX_SAFE_INTEGER) -
          (matchedSongOrder.get(b.song.id) ?? Number.MAX_SAFE_INTEGER),
      );
    }

    return filtered;
  }, [sortedSongGroups, debouncedSearchQuery, selectedTag, searchIndex]);

  // Partition song groups if a project is prioritized
  const { visiblePrioritizedGroups, visibleOtherGroups, hasTruncatedPicker } = useMemo(() => {
    const isTruncated = filteredSongGroups.length > MAX_VISIBLE_PICKER_CHARTS;
    if (!prioritizedProjectId) {
      return {
        visiblePrioritizedGroups: filteredSongGroups.slice(0, MAX_VISIBLE_PICKER_CHARTS),
        visibleOtherGroups: [],
        hasTruncatedPicker: isTruncated,
      };
    }
    const prioritized: PickerSongGroup[] = [];
    const other: PickerSongGroup[] = [];
    for (const group of filteredSongGroups) {
      if (
        group.charts.some((c) => chartBelongsToProject(c, prioritizedProjectId, bookProjectMap))
      ) {
        prioritized.push(group);
      } else {
        other.push(group);
      }
    }
    const slicedPrioritized = prioritized.slice(0, MAX_VISIBLE_PICKER_CHARTS);
    const remainingSlots = Math.max(0, MAX_VISIBLE_PICKER_CHARTS - slicedPrioritized.length);
    return {
      visiblePrioritizedGroups: slicedPrioritized,
      visibleOtherGroups: other.slice(0, remainingSlots),
      hasTruncatedPicker: isTruncated,
    };
  }, [filteredSongGroups, prioritizedProjectId, bookProjectMap]);

  const togglePickerSongExpand = (songId: string) => {
    setExpandedPickerSongIds((prev) => {
      const next = new Set(prev);
      if (next.has(songId)) {
        next.delete(songId);
      } else {
        next.add(songId);
      }
      return next;
    });
  };

  const getChartSourceTitle = (chart: Chart): string => {
    if (chart.bookId) {
      return bookTitlesById.get(chart.bookId) ?? chart.label ?? 'Book';
    }
    if (chart.projectIds.length > 0) {
      const names = chart.projectIds
        .map((pid) => projectNamesById.get(pid))
        .filter((n): n is string => Boolean(n));
      if (names.length > 0) return names.join(', ');
    }
    return chart.label ?? 'Standalone';
  };

  const getChartEditionTitle = (chart: Chart, source = getChartSourceTitle(chart)) => {
    const label = chart.label?.trim();
    return label && label.toLowerCase() !== source.trim().toLowerCase()
      ? `${label} · ${source}`
      : source;
  };

  const placeholderCount = setlist.items.filter((it) => it.kind === 'placeholder').length;

  const linkingIndex = linkTarget
    ? setlist.items.findIndex(({ id }) => id === linkTarget.item.id)
    : -1;
  const linkingTuneNumber =
    linkingIndex < 0
      ? null
      : setlist.items.slice(0, linkingIndex + 1).filter(({ kind }) => kind !== 'section').length;
  const linkedSlot = setlist.items[linkingIndex];
  const currentLinkedChartId = linkedSlot?.kind === 'chart' ? linkedSlot.chartId : undefined;
  const currentLinkedChart = currentLinkedChartId ? chartsMap.get(currentLinkedChartId) : undefined;
  const currentLinkedSource = currentLinkedChart
    ? getChartEditionTitle(currentLinkedChart)
    : undefined;

  // Flat individual-chart list for the focused Choose Chart modal (shows every edition side-by-side)
  const linkModalCandidates = useMemo<
    Array<{ chart: Chart; song: Song; sourceTitle: string }>
  >(() => {
    if (!linkTarget) return [];
    const activeProjId = prioritizedProjectId;
    const normLinkQuery = normalizeSearchText(debouncedLinkModalSearch);

    if (normLinkQuery) {
      const tokens = normLinkQuery.split(' ').filter(Boolean);
      const boostSet = activeProjId ? new Set([activeProjId]) : undefined;
      const rankedSongs = searchIndexedSongs(searchIndex, debouncedLinkModalSearch, {
        boostProjectIds: boostSet,
        limit: 40,
      });
      const groupBySongId = new Map(sortedSongGroups.map((g) => [g.song.id, g]));
      const results: Array<{ chart: Chart; song: Song; sourceTitle: string }> = [];

      for (const match of rankedSongs) {
        const group = groupBySongId.get(match.songId);
        if (!group) continue;
        const matchingCharts = group.charts.filter((c) => {
          const h = searchIndex.chartHaystackById.get(c.id);
          return h ? matchesQueryTokens(h, tokens) : true;
        });
        const chartsToShow = matchingCharts.length > 0 ? matchingCharts : group.charts;
        for (const chart of chartsToShow) {
          results.push({
            chart,
            song: group.song,
            sourceTitle: getChartSourceTitle(chart),
          });
          if (results.length >= 60) return results;
        }
      }
      return results;
    }

    // Empty search -> surface fuzzy Best Matches (including ALL sibling editions of matching songs)
    const targetTitle = linkTarget.title;
    const targetNorm = normalizeTitle(targetTitle);
    if (!targetNorm) return [];
    const targetTokens = new Set(targetNorm.split(' ').filter((t) => t.length >= 2));
    const targetDialect = targetNorm.replace(/\bin\b/g, 'ing');

    const scored: Array<{ chart: Chart; song: Song; sourceTitle: string; score: number }> = [];
    for (const group of sortedSongGroups) {
      const songNorm = normalizeTitle(group.song.title);
      if (!songNorm) continue;
      let score = titleSimilarity(targetTitle, group.song.title);

      if (songNorm === targetNorm || songNorm.replace(/\bin\b/g, 'ing') === targetDialect) {
        score = Math.max(score, 1.0);
      } else if (
        targetNorm.length >= 4 &&
        (songNorm.includes(targetNorm) || targetNorm.includes(songNorm))
      ) {
        score = Math.max(score, 0.85);
      } else if (targetTokens.size > 0) {
        const songTokens = songNorm.split(' ').filter((t) => t.length >= 2);
        let shared = 0;
        for (const tok of songTokens) {
          if (targetTokens.has(tok)) shared += 1;
        }
        if (shared > 0) {
          const overlap = shared / Math.max(targetTokens.size, songTokens.length);
          score = Math.max(score, overlap * 0.8);
        }
      }

      if (score >= 0.35) {
        for (const chart of group.charts) {
          const inActiveProj =
            activeProjId !== undefined &&
            activeProjId.length > 0 &&
            chartBelongsToProject(chart, activeProjId, bookProjectMap);
          scored.push({
            chart,
            song: group.song,
            sourceTitle: getChartSourceTitle(chart),
            score: score + (inActiveProj ? 0.08 : 0),
          });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 16).map(({ chart, song, sourceTitle }) => ({
      chart,
      song,
      sourceTitle,
    }));
  }, [
    linkTarget,
    debouncedLinkModalSearch,
    searchIndex,
    sortedSongGroups,
    prioritizedProjectId,
    bookProjectMap,
    bookTitlesById,
    projectNamesById,
  ]);

  // Live lightweight summary for the Paste Setlist modal
  const pastePreviewSummary = useMemo(() => {
    if (!showPasteModal) return null;
    return summarizePastePreview(pasteText);
  }, [showPasteModal, pasteText]);

  // Count how many times each songId is currently in the setlist (persists across sessions)
  const songCountInSetlist = useMemo(
    () => countSetlistSongs(setlist.items, chartsMap),
    [setlist.items, chartsMap],
  );

  const renderPreviewButton = (chart: Chart, title: string, source: string) => (
    <button
      type="button"
      className={styles.previewChartBtn}
      title="Preview chart"
      aria-haspopup="dialog"
      aria-disabled={savingChart}
      aria-label={`Preview ${title} (${chart.label && chart.label !== source ? `${chart.label} · ` : ''}${source})`}
      onClick={(event) => {
        event.stopPropagation();
        if (savingChartRef.current) return;
        setPickerFeedback(null);
        setPreview({
          chartId: chart.id,
          title,
          source,
          setlistId: setlist.id,
          setlistName: setlist.name,
          trigger: event.currentTarget,
        });
      }}
    >
      <IconEye />
    </button>
  );

  const renderSongGroup = (group: PickerSongGroup) => {
    const { song, charts: groupCharts } = group;
    const title = song.title || 'Untitled Chart';
    const preferredChart = groupCharts[0];
    const isLinking = linkTarget !== null;
    const inSetCount = songCountInSetlist.get(song.id) ?? 0;
    const editionNames = groupCharts.map((chart) => {
      const pdf = chart.pdfId ? pdfFilesById.get(chart.pdfId) : undefined;
      const part = chart.writtenFor ?? pdf?.writtenFor;
      const key = chart.chordChart?.preferredKey ?? chart.key;
      return [
        ...new Set([
          getChartEditionTitle(chart),
          pdf?.filename,
          chart.bookPage ? `page ${chart.bookPage}` : undefined,
          part && TRANSPOSITION_LABELS[part],
          key?.display,
        ]),
      ]
        .filter(Boolean)
        .join(' · ');
    });
    const editionName = (index: number) => {
      const edition = editionNames[index];
      const ordinal =
        editionNames.indexOf(edition) !== editionNames.lastIndexOf(edition)
          ? ` · edition ${index + 1}`
          : '';
      return `${edition}${ordinal}`;
    };
    const addName = (index: number) => `Add ${title} (${editionName(index)}) to setlist`;

    if (groupCharts.length === 1) {
      const keyDisplay =
        preferredChart.chordChart?.preferredKey?.display ?? preferredChart.key?.display;
      const sourceTitle = getChartSourceTitle(preferredChart);
      return (
        <div
          key={song.id}
          data-testid="picker-song-row"
          className={`${styles.chartCard} ${isLinking ? styles.chartCardLinking : ''}`}
          onClick={isLinking ? () => void handleSelectLibraryChart(preferredChart.id) : undefined}
          onKeyDown={
            isLinking
              ? (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void handleSelectLibraryChart(preferredChart.id);
                  }
                }
              : undefined
          }
          role={isLinking ? 'button' : undefined}
          tabIndex={isLinking ? 0 : undefined}
        >
          <div className={styles.chartInfo}>
            <span className={styles.chartTitle}>{title}</span>
            <div className={styles.chartMeta}>
              {inSetCount > 0 && (
                <span className={styles.inSetBadge} data-testid="picker-in-set-badge">
                  {inSetCount > 1 ? `In set ×${inSetCount}` : 'In set'}
                </span>
              )}
              {keyDisplay && <span className={styles.keyBadge}>{keyDisplay}</span>}
              {preferredChart.chordChart && <span className={styles.chordBadge}>Chords</span>}
              <span
                className={styles.pickerSourceLabel}
                title={getChartEditionTitle(preferredChart, sourceTitle)}
              >
                {getChartEditionTitle(preferredChart, sourceTitle)}
              </span>
            </div>
          </div>
          {!isLinking && renderPreviewButton(preferredChart, title, sourceTitle)}
          <button
            type="button"
            className={`${styles.addChartBtn} ${recentlyAddedChartId === preferredChart.id ? styles.addChartBtnAdded : ''}`}
            aria-disabled={!isLinking && savingChart}
            onClick={(e) => {
              e.stopPropagation();
              void handleSelectLibraryChart(preferredChart.id);
            }}
            aria-label={isLinking ? `Link ${title} to placeholder` : addName(0)}
            title={isLinking ? 'Link chart' : 'Add to setlist'}
          >
            {recentlyAddedChartId === preferredChart.id ? '✓' : '+'}
          </button>
        </div>
      );
    }

    const isExpanded = expandedPickerSongIds.has(song.id);
    const preferredKeyDisplay =
      preferredChart.chordChart?.preferredKey?.display ?? preferredChart.key?.display;
    const preferredSourceTitle = getChartSourceTitle(preferredChart);
    const preferredEditionTitle = getChartEditionTitle(preferredChart, preferredSourceTitle);
    const preferredAddId = `${pickerId}-add-${encodeURIComponent(song.id)}`;
    const preferredEditionId = `${preferredAddId}-edition`;
    const GroupInfo = isLinking ? 'div' : 'button';

    return (
      <div key={song.id} className={styles.songGroupContainer}>
        <div
          data-testid="picker-song-row"
          className={`${styles.chartCard} ${styles.chartCardExpandable} ${isLinking ? styles.chartCardLinking : ''}`}
          aria-expanded={isLinking ? isExpanded : undefined}
          onClick={() => togglePickerSongExpand(song.id)}
          onKeyDown={
            isLinking
              ? (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    togglePickerSongExpand(song.id);
                  }
                }
              : undefined
          }
          role={isLinking ? 'button' : undefined}
          tabIndex={isLinking ? 0 : undefined}
        >
          <GroupInfo
            className={`${styles.chartInfo} ${!isLinking ? styles.expandPickerBtn : ''}`}
            {...(!isLinking ? { type: 'button' as const, 'aria-expanded': isExpanded } : {})}
          >
            <span className={styles.pickerTitleRow}>
              <span className={styles.pickerChevron} aria-hidden="true">
                {isExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              </span>
              <span className={styles.chartTitle}>{title}</span>
              <span className={styles.pickerEditionCount}>({groupCharts.length})</span>
            </span>
            <span className={styles.chartMeta}>
              {inSetCount > 0 && (
                <span className={styles.inSetBadge} data-testid="picker-in-set-badge">
                  {inSetCount > 1 ? `In set ×${inSetCount}` : 'In set'}
                </span>
              )}
              {preferredKeyDisplay && (
                <span className={styles.keyBadge}>{preferredKeyDisplay}</span>
              )}
              {preferredChart.chordChart && <span className={styles.chordBadge}>Chords</span>}
              <span className={styles.pickerSourceLabel} title={preferredEditionTitle}>
                {preferredEditionTitle}
              </span>
            </span>
          </GroupInfo>
          {!isLinking && renderPreviewButton(preferredChart, title, preferredSourceTitle)}
          <button
            type="button"
            className={`${styles.addChartBtn} ${recentlyAddedChartId === preferredChart.id ? styles.addChartBtnAdded : ''}`}
            aria-disabled={!isLinking && savingChart}
            onClick={(e) => {
              e.stopPropagation();
              void handleSelectLibraryChart(preferredChart.id);
            }}
            id={preferredAddId}
            aria-label={isLinking ? `Link ${title} to placeholder` : `Add ${title} to setlist`}
            aria-labelledby={isLinking ? undefined : `${preferredAddId} ${preferredEditionId}`}
            title={
              isLinking
                ? `Link preferred edition (${preferredEditionTitle})`
                : `Add preferred edition (${preferredEditionTitle})`
            }
          >
            {recentlyAddedChartId === preferredChart.id ? '✓' : '+'}
          </button>
          {!isLinking && (
            <span id={preferredEditionId} hidden>
              {editionName(0)}
            </span>
          )}
        </div>
        {isExpanded &&
          groupCharts.map((chart, index) => {
            const editionSource = getChartSourceTitle(chart);
            const editionTitle = getChartEditionTitle(chart, editionSource);
            const editionKey = chart.chordChart?.preferredKey?.display ?? chart.key?.display;
            return (
              <div
                key={chart.id}
                data-testid="picker-edition-row"
                className={`${styles.editionSubRow} ${isLinking ? styles.chartCardLinking : ''}`}
                onClick={isLinking ? () => void handleSelectLibraryChart(chart.id) : undefined}
                onKeyDown={
                  isLinking
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void handleSelectLibraryChart(chart.id);
                        }
                      }
                    : undefined
                }
                role={isLinking ? 'button' : undefined}
                tabIndex={isLinking ? 0 : undefined}
              >
                <div className={styles.editionSubRowInfo}>
                  <span className={styles.editionSubRowTitle} title={editionTitle}>
                    {editionTitle}
                  </span>
                  {editionKey && <span className={styles.keyBadge}>{editionKey}</span>}
                  {chart.chordChart && <span className={styles.chordBadge}>Chords</span>}
                </div>
                {!isLinking && renderPreviewButton(chart, title, editionSource)}
                <button
                  type="button"
                  className={`${styles.addChartBtn} ${recentlyAddedChartId === chart.id ? styles.addChartBtnAdded : ''}`}
                  aria-disabled={!isLinking && savingChart}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleSelectLibraryChart(chart.id);
                  }}
                  aria-label={
                    isLinking ? `Link ${title} (${editionTitle}) to placeholder` : addName(index)
                  }
                  title={isLinking ? `Link ${editionTitle}` : `Add ${editionTitle}`}
                >
                  {recentlyAddedChartId === chart.id ? '✓' : '+'}
                </button>
              </div>
            );
          })}
      </div>
    );
  };

  return (
    <div className={styles.container}>
      {previewDialog}
      {/* Header */}
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <button
            type="button"
            className={styles.backBtn}
            onClick={() => {
              openLibrary();
            }}
            aria-label="Back to Library"
          >
            <IconChevronLeft size={16} />
            <span className={styles.backBtnLabel}>Library</span>
          </button>
          <input
            type="text"
            className={styles.nameInput}
            value={nameInput}
            onInput={(e) => setNameInput(e.currentTarget.value)}
            onBlur={handleNameBlur}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            aria-label="Setlist Name"
            placeholder="Setlist Name"
          />
        </div>

        <div className={styles.headerRight}>
          <button
            type="button"
            className={`${styles.deleteSetlistBtn} ${styles.headerDesktopOnly}`}
            data-testid="delete-setlist-btn"
            onClick={() => setConfirmingDelete(true)}
            title="Delete this setlist"
          >
            Delete
          </button>
          <button
            type="button"
            className={`${styles.exportSetlistBtn} ${styles.headerDesktopOnly}`}
            data-testid="duplicate-setlist-btn"
            onClick={() => void handleDuplicateSetlist()}
            title="Duplicate this setlist as a starting point for another gig"
          >
            <span>Duplicate</span>
          </button>
          <button
            type="button"
            className={`${styles.exportSetlistBtn} ${styles.headerDesktopOnly}`}
            data-testid="export-setlist-btn"
            disabled={setlist.items.length === 0}
            onClick={() => setShowExportModal(true)}
            title="Export setlist as merged PDF or portable .igbset packet"
          >
            <IconDownload size={14} />
            <span>Export</span>
          </button>
          <div className={styles.headerOverflowContainer}>
            <button
              type="button"
              className={styles.itemMenuBtn}
              data-testid="setlist-header-overflow-btn"
              onClick={(e) => {
                e.stopPropagation();
                setHeaderMenuOpen((prev) => !prev);
              }}
              aria-label="Setlist actions"
              aria-haspopup="true"
              aria-expanded={headerMenuOpen}
              title="Setlist actions"
            >
              <IconMoreVertical size={18} />
            </button>
            {headerMenuOpen && (
              <div className={styles.itemMenuPopover} role="menu">
                <button
                  type="button"
                  className={`${styles.itemMenuItem} ${styles.headerMobileOnly}`}
                  role="menuitem"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    openPasteModal();
                  }}
                >
                  <span>Paste Setlist…</span>
                </button>
                <button
                  type="button"
                  className={styles.itemMenuItem}
                  role="menuitem"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    void handleDuplicateSetlist();
                  }}
                >
                  <span>Duplicate Setlist</span>
                </button>
                <button
                  type="button"
                  className={styles.itemMenuItem}
                  role="menuitem"
                  disabled={setlist.items.length === 0}
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    setShowExportModal(true);
                  }}
                >
                  <span>Export Setlist…</span>
                </button>
                <button
                  type="button"
                  className={`${styles.itemMenuItem} ${styles.itemMenuDanger}`}
                  role="menuitem"
                  onClick={() => {
                    setHeaderMenuOpen(false);
                    setConfirmingDelete(true);
                  }}
                >
                  <span>Delete Setlist</span>
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className={styles.playGigBtn}
            data-testid="play-setlist-btn"
            onClick={() => openSetlistInReader(setlist.id, 0)}
          >
            <span>Play Gig</span>
            <IconPlay size={14} />
          </button>
        </div>
      </header>
      {showEditError('editor')}

      {/* Action Toolbar */}
      <div className={styles.toolbar}>
        <button
          type="button"
          className={styles.toolbarBtn}
          data-testid="add-section-btn"
          onClick={() => handleAddSection()}
        >
          + Section
        </button>
        <button
          type="button"
          className={styles.toolbarBtn}
          data-testid="add-placeholder-btn"
          onClick={() => setShowPlaceholderForm(!showPlaceholderForm)}
        >
          + Placeholder
        </button>
        <button
          type="button"
          className={`${styles.toolbarBtn} ${styles.toolbarDesktopOnly}`}
          data-testid="paste-setlist-btn"
          onClick={openPasteModal}
        >
          Paste Setlist
        </button>
        {placeholderCount > 0 && (
          <button
            type="button"
            className={`${styles.toolbarBtn} ${styles.matchLibraryBtn}`}
            data-testid="auto-match-placeholders-btn"
            onClick={() => void handleAutoMatchPlaceholders()}
          >
            Match Library
          </button>
        )}
        {matchStatus && (
          <span className={styles.matchStatus} role="status" data-testid="auto-match-status">
            {matchStatus}
          </span>
        )}
      </div>

      {/* Mobile Tab Toggle */}
      <nav className={styles.mobileTabBar} aria-label="View Switcher">
        <button
          type="button"
          className={`${styles.mobileTabBtn} ${mobileTab === 'setlist' ? styles.mobileTabActive : ''}`}
          onClick={() => setMobileTab('setlist')}
        >
          Setlist ({setlist.items.length})
        </button>
        <button
          type="button"
          className={`${styles.mobileTabBtn} ${mobileTab === 'add-charts' ? styles.mobileTabActive : ''}`}
          onClick={() => setMobileTab('add-charts')}
        >
          + Add Charts
        </button>
      </nav>

      {/* Inline Placeholder Form */}
      {showPlaceholderForm && (
        <form className={styles.inlineForm} onSubmit={handleAddPlaceholder}>
          <span className={styles.formTitle}>Add Chartless Placeholder</span>
          <div className={styles.formGrid}>
            <input
              type="text"
              className={styles.formInput}
              placeholder="Title (e.g. Autumn Leaves)"
              value={placeholderTitle}
              onInput={(e) => setPlaceholderTitle(e.currentTarget.value)}
              required
              aria-label="Placeholder Title"
            />
            <input
              type="text"
              className={styles.formInput}
              placeholder="Key (e.g. Gm or Bb)"
              value={placeholderKey}
              onInput={(e) => setPlaceholderKey(e.currentTarget.value)}
              aria-label="Placeholder Key"
            />
            <input
              type="text"
              className={styles.formInput}
              placeholder="Tempo (e.g. 140 / Med Swing)"
              value={placeholderTempo}
              onInput={(e) => setPlaceholderTempo(e.currentTarget.value)}
              aria-label="Placeholder Tempo"
            />
            <input
              type="text"
              className={styles.formInput}
              placeholder="Stage Note (e.g. Drum intro)"
              value={placeholderNote}
              onInput={(e) => setPlaceholderNote(e.currentTarget.value)}
              aria-label="Placeholder Stage Note"
            />
          </div>
          <div className={styles.formActions}>
            <button
              type="button"
              className={styles.cancelBtn}
              onClick={() => setShowPlaceholderForm(false)}
            >
              Cancel
            </button>
            <button type="submit" className={styles.submitBtn}>
              Add to Setlist
            </button>
          </div>
        </form>
      )}

      {/* Responsive Split-Pane */}
      <div className={styles.splitPane}>
        {/* Left Pane: Library Chart Picker */}
        <section
          className={`${styles.libraryPane} ${mobileTab !== 'add-charts' ? styles.libraryPaneMobileHidden : ''}`}
          aria-label="Library Charts"
        >
          <div className={styles.libraryHeader}>
            <span className={styles.libraryTitle}>Library Charts</span>
            <div className={styles.librarySearchControls}>
              <input
                type="search"
                ref={pickerSearchRef}
                className={styles.librarySearchInput}
                placeholder="Search title, composer, #tag..."
                value={searchQuery}
                onInput={(e) => setSearchQuery(e.currentTarget.value)}
                aria-label="Search charts"
              />
              <div className={styles.libraryFilterRow}>
                <select
                  className={styles.prioritizeSelect}
                  value={prioritizedProjectId}
                  disabled={savingPaste}
                  onChange={onDraftChange('paste', prioritizedProjectId, (value) =>
                    handleSelectPrioritizedProject(value),
                  )}
                  aria-label="Prioritize project"
                >
                  <option value="">All Projects</option>
                  {projectsSignal.value.map((proj) => (
                    <option key={proj.id} value={proj.id}>
                      {proj.name}
                    </option>
                  ))}
                </select>
                {(availableTags.length > 0 || selectedTag !== null) && (
                  <div className={styles.tagFilterWrap}>
                    <div
                      className={`${styles.tagFilterTriggerGroup} ${selectedTag ? styles.tagFilterTriggerGroupActive : ''}`}
                    >
                      <button
                        type="button"
                        data-testid="setlist-tag-filter-btn"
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
                          data-testid="setlist-tag-filter-clear-btn"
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
                          data-testid="setlist-tag-filter-popover"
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
              </div>
            </div>
          </div>
          <div className={styles.pickerFeedback} role="status">
            {savingChart && !preview
              ? 'Adding chart…'
              : pickerFeedback?.setlistId === setlist.id && !pickerFeedback.error
                ? pickerFeedback.message
                : null}
          </div>
          {pickerFeedback?.setlistId === setlist.id && pickerFeedback.error && (
            <p className={styles.pickerFeedbackError} role="alert">
              {pickerFeedback.message}
            </p>
          )}
          <div className={`${styles.libraryList} ${styles.searchResults}`}>
            {filteredSongGroups.length === 0 ? (
              <p className={styles.emptyList}>No charts found.</p>
            ) : prioritizedProjectId ? (
              <>
                {visiblePrioritizedGroups.map((group) => renderSongGroup(group))}
                {visibleOtherGroups.length > 0 && (
                  <>
                    <div
                      className={styles.otherProjectsDivider}
                      data-testid="other-projects-divider"
                    >
                      Other Projects
                    </div>
                    {visibleOtherGroups.map((group) => renderSongGroup(group))}
                  </>
                )}
              </>
            ) : (
              visiblePrioritizedGroups.map((group) => renderSongGroup(group))
            )}
            {hasTruncatedPicker && (
              <div className={styles.pickerTruncatedHint} data-testid="picker-truncated-hint">
                Showing {MAX_VISIBLE_PICKER_CHARTS} of {filteredSongGroups.length} — type to filter
              </div>
            )}
          </div>
        </section>

        {/* Right Pane: Ordered Setlist Items */}
        <section
          className={`${styles.setlistPane} ${mobileTab !== 'setlist' ? styles.setlistPaneMobileHidden : ''}`}
          aria-label="Ordered Setlist Items"
        >
          <div className={styles.itemsList}>
            {missingPdfItemIds.size > 0 && (
              <div
                className={styles.missingPdfBanner}
                role="status"
                data-testid="setlist-missing-pdf-warning"
              >
                <span>
                  {missingPdfItemIds.size === 1
                    ? '1 chart in this setlist is missing its local PDF — link the book PDF or re-import with files before the gig.'
                    : `${missingPdfItemIds.size} charts in this setlist are missing local PDFs — link the book PDFs or re-import with files before the gig.`}
                </span>
              </div>
            )}
            {setlist.items.length === 0 && !editingItem ? (
              <div className={styles.emptyList}>
                <p>Setlist is empty. Tap + or paste text to add charts.</p>
              </div>
            ) : (
              <div className={styles.binderSheet}>
                {(() => {
                  let tuneCounter = 0;
                  const draftOnly =
                    editingItem && !setlist.items.some(({ id }) => id === editingItem.id);
                  const rows = draftOnly ? [...setlist.items, editingItem] : setlist.items;
                  return rows.map((item, idx) => {
                    const isSection = item.kind === 'section';
                    const isPlaceholder = item.kind === 'placeholder';
                    const isChart = item.kind === 'chart';
                    const sectionKey = isSection ? sectionDraftKey(setlist.id, item.id) : '';
                    const sectionTitleValue = isSection
                      ? (sectionDrafts[sectionKey]?.value ?? item.title)
                      : '';
                    const canDragItem = !isSection || dragArmedItemId === item.id;
                    const isSectionEmpty = isSection && sectionTitleValue.trim() === '';
                    const itemNumber = isSection ? null : ++tuneCounter;
                    const draft = editingItem?.id === item.id ? editingItem : null;
                    const isEditing = draft !== null;
                    const isLinkingThisRow = linkTarget?.item.id === item.id;

                    const chartObj = isChart ? chartsMap.get(item.chartId) : undefined;
                    const chartTitle = isChart
                      ? (songsMap.get(chartObj?.songId ?? '')?.title ?? 'Unknown Chart')
                      : '';
                    const chartKeyDisplay = isChart
                      ? item.targetKey?.display ||
                        chartObj?.chordChart?.preferredKey?.display ||
                        chartObj?.key?.display
                      : undefined;
                    const summaryParts = isChart
                      ? [
                          chartKeyDisplay,
                          item.instrumentOverride
                            ? TRANSPOSITION_LABELS[item.instrumentOverride]
                            : undefined,
                          item.tempo,
                          item.note,
                        ].filter(Boolean)
                      : isPlaceholder
                        ? [item.key?.display, item.tempo, item.note].filter(Boolean)
                        : [];
                    const inlineSummary = summaryParts.join(' · ');

                    return (
                      <div key={item.id} className={styles.itemWrapper}>
                        <div
                          className={`${styles.itemRow} ${isSection ? styles.sectionRow : isPlaceholder ? styles.placeholderRow : styles.chartRow} ${isSectionEmpty ? styles.sectionRowEmpty : ''} ${draggedItemId === item.id ? styles.dragging : ''} ${dragOverIndex === idx ? styles.dragOver : ''} ${openMenuIndex === idx ? styles.activeRowMenu : ''} ${isLinkingThisRow ? styles.linkingRow : ''} ${isEditing ? styles.editingRow : ''}`}
                          data-testid={idx < setlist.items.length ? 'setlist-item-row' : undefined}
                          style={idx >= setlist.items.length ? { display: 'none' } : undefined}
                          draggable={canDragItem}
                          onDragStart={(e) => {
                            if (isSection && dragArmedItemId !== item.id) {
                              e.preventDefault();
                              return;
                            }
                            handleDragStart(e, item.id);
                          }}
                          onDragOver={(e) => handleDragOver(e, idx)}
                          onDrop={(e) => handleDrop(e, idx)}
                          onDragEnd={handleDragEnd}
                        >
                          <span
                            className={styles.dragHandle}
                            title="Drag to reorder"
                            aria-hidden="true"
                            onPointerDown={() => {
                              if (isSection) setDragArmedItemId(item.id);
                            }}
                            onMouseDown={() => {
                              if (isSection) setDragArmedItemId(item.id);
                            }}
                          >
                            <IconGripVertical size={14} />
                          </span>
                          {itemNumber !== null && (
                            <span className={styles.itemNumber}>{itemNumber}</span>
                          )}

                          {/* Section Item */}
                          {isSection && (
                            <div className={styles.itemContent}>
                              <input
                                type="text"
                                className={styles.sectionTitleInput}
                                value={sectionTitleValue}
                                onInput={(e) =>
                                  handleSectionTitleInput(
                                    setlist.id,
                                    item.id,
                                    e.currentTarget.value,
                                  )
                                }
                                onBlur={() => commitSectionTitle(setlist.id, item.id)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') e.currentTarget.blur();
                                }}
                                aria-label="Section title"
                                placeholder="Section Title"
                              />
                              <div className={styles.sectionPresets}>
                                <button
                                  type="button"
                                  className={styles.presetChip}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => handleSectionPreset(setlist.id, item.id, 'Set 1')}
                                  title="Convert to Set marker"
                                >
                                  Set
                                </button>
                                <button
                                  type="button"
                                  className={styles.presetChip}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => handleSectionPreset(setlist.id, item.id, 'Encore')}
                                  title="Convert to Encore"
                                >
                                  Encore
                                </button>
                                <button
                                  type="button"
                                  className={styles.presetChip}
                                  onMouseDown={(e) => e.preventDefault()}
                                  onClick={() => handleSectionPreset(setlist.id, item.id, 'Extras')}
                                  title="Convert to Extras"
                                >
                                  Extras
                                </button>
                              </div>
                            </div>
                          )}

                          {/* Chart Item — Single Line (wraps to 2 lines on <= 640px mobile) */}
                          {isChart && (
                            <div className={styles.singleLineContent}>
                              <span className={styles.rowTitle}>{chartTitle}</span>
                              {chartObj?.chordChart && (
                                <span className={styles.chordBadge}>Chords</span>
                              )}
                              {chartObj?.label &&
                                chartObj.label.trim().toLowerCase() !==
                                  getChartSourceTitle(chartObj).trim().toLowerCase() && (
                                  <span className={styles.editionLabel}>{chartObj.label}</span>
                                )}
                              {inlineSummary && (
                                <span className={styles.rowMetaSummary}>{inlineSummary}</span>
                              )}
                              {chartObj && missingPdfItemIds.has(item.id) && (
                                <span
                                  className={styles.missingPdfPill}
                                  data-testid="row-missing-pdf-pill"
                                  title="PDF file is not stored on this device"
                                >
                                  PDF missing
                                </span>
                              )}
                            </div>
                          )}
                          {isChart && chartObj && (
                            <button
                              type="button"
                              className={styles.rowSourceBtn}
                              data-testid="row-source-btn"
                              disabled={savingDetails}
                              title={`Linked to ${getChartSourceTitle(chartObj)} — click to swap chart`}
                              onClick={() => handleStartLinking(item, chartTitle)}
                            >
                              {getChartSourceTitle(chartObj)}
                            </button>
                          )}

                          {/* Placeholder Item — Single Line */}
                          {isPlaceholder && (
                            <div className={styles.singleLineContent}>
                              <span className={styles.rowTitle}>{item.title}</span>
                              {inlineSummary && (
                                <span className={styles.rowMetaSummary}>{inlineSummary}</span>
                              )}
                            </div>
                          )}
                          {isPlaceholder && (
                            <button
                              type="button"
                              className={styles.chartlessBadgeBtn}
                              data-testid="link-placeholder-btn"
                              disabled={savingDetails}
                              title="Click to bind a chart from your library"
                              onClick={() => handleStartLinking(item, item.title)}
                            >
                              Chartless
                            </button>
                          )}

                          {/* Action Buttons */}
                          <div className={styles.rowActions}>
                            {!isSection && (
                              <button
                                type="button"
                                className={`${styles.actionBtn} ${styles.inlineActionBtn} ${isEditing ? styles.actionBtnActive : ''}`}
                                data-testid="edit-item-details-btn"
                                disabled={savingDetails}
                                onClick={() => openDetailsEditor(item)}
                                aria-label="Edit item details"
                                aria-expanded={isEditing}
                                title="Edit details"
                              >
                                <IconPencil size={14} />
                              </button>
                            )}
                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.moveBtn}`}
                              disabled={idx === 0}
                              onClick={() => handleMove(idx, idx - 1)}
                              aria-label="Move item up"
                              title="Move item up"
                            >
                              <IconChevronUp size={14} />
                            </button>
                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.moveBtn}`}
                              disabled={idx === setlist.items.length - 1}
                              onClick={() => handleMove(idx, idx + 1)}
                              aria-label="Move item down"
                              title="Move item down"
                            >
                              <IconChevronDown size={14} />
                            </button>
                            <button
                              type="button"
                              className={`${styles.readerBtn} ${styles.inlineActionBtn}`}
                              onClick={() => openSetlistInReader(setlist.id, idx)}
                              aria-label="Open in Stage Reader"
                              title="Open in Stage Reader"
                            >
                              <IconPlay size={14} />
                            </button>
                            <button
                              type="button"
                              className={`${styles.removeBtn} ${styles.inlineActionBtn}`}
                              disabled={savingDetails && isEditing}
                              onClick={() => handleRemove(item.id)}
                              aria-label="Remove item"
                              title="Remove item"
                            >
                              <IconX size={14} />
                            </button>

                            {/* Mobile Compact Menu (<= 540px) */}
                            <div className={styles.itemMenuContainer}>
                              <button
                                type="button"
                                className={styles.itemMenuBtn}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setOpenMenuIndex(openMenuIndex === idx ? null : idx);
                                }}
                                aria-label="Item options"
                                aria-haspopup="true"
                                aria-expanded={openMenuIndex === idx}
                                title="Item options"
                              >
                                <IconMoreVertical size={16} />
                              </button>
                              {openMenuIndex === idx && (
                                <div className={styles.itemMenuPopover} role="menu">
                                  {!isSection && (
                                    <button
                                      type="button"
                                      className={styles.itemMenuItem}
                                      role="menuitem"
                                      disabled={savingDetails}
                                      onClick={() => {
                                        setOpenMenuIndex(null);
                                        openDetailsEditor(item);
                                      }}
                                      aria-label="Edit details"
                                      title="Edit details"
                                    >
                                      <span className={styles.itemMenuIcon} aria-hidden="true">
                                        <IconPencil size={14} />
                                      </span>
                                      <span>Edit details</span>
                                    </button>
                                  )}
                                  {isChart && (
                                    <button
                                      type="button"
                                      className={styles.itemMenuItem}
                                      role="menuitem"
                                      disabled={savingDetails}
                                      onClick={() => {
                                        setOpenMenuIndex(null);
                                        handleStartLinking(item, chartTitle);
                                      }}
                                      aria-label="Swap chart"
                                      title="Swap linked chart"
                                    >
                                      <span className={styles.itemMenuIcon} aria-hidden="true">
                                        <IconArrowLeftRight size={14} />
                                      </span>
                                      <span>Swap chart</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className={styles.itemMenuItem}
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenMenuIndex(null);
                                      openSetlistInReader(setlist.id, idx);
                                    }}
                                    aria-label="Play from here"
                                    title="Open in Stage Reader"
                                  >
                                    <span className={styles.itemMenuIcon} aria-hidden="true">
                                      <IconPlay size={14} />
                                    </span>
                                    <span>Play from here</span>
                                  </button>
                                  <button
                                    type="button"
                                    className={`${styles.itemMenuItem} ${styles.itemMenuDanger}`}
                                    role="menuitem"
                                    disabled={savingDetails && isEditing}
                                    onClick={() => {
                                      setOpenMenuIndex(null);
                                      handleRemove(item.id);
                                    }}
                                    aria-label="Remove from setlist"
                                    title="Remove from setlist"
                                  >
                                    <span className={styles.itemMenuIcon} aria-hidden="true">
                                      <IconX size={14} />
                                    </span>
                                    <span>Remove from setlist</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* On-Demand Inline Details Editor Drawer */}
                        {draft && (
                          <form
                            className={styles.detailsDrawer}
                            data-testid="item-details-drawer"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void commitDetailsEditor();
                            }}
                          >
                            {showEditError('details')}
                            <div className={styles.detailsDrawerFields}>
                              {draft.kind === 'placeholder' && (
                                <label className={styles.detailsField}>
                                  <span className={styles.detailsLabel}>Title</span>
                                  <input
                                    type="text"
                                    className={styles.detailsInput}
                                    value={editDraftTitle}
                                    placeholder="Title"
                                    disabled={savingDetails}
                                    onInput={onDraftChange(
                                      'details',
                                      editDraftTitle,
                                      setEditDraftTitle,
                                    )}
                                    aria-label="Edit title"
                                  />
                                </label>
                              )}
                              <label className={styles.detailsField}>
                                <span className={styles.detailsLabel}>Key</span>
                                <input
                                  type="text"
                                  className={styles.detailsInput}
                                  value={editDraftKey}
                                  placeholder="e.g. Eb or Gm"
                                  disabled={savingDetails}
                                  onInput={onDraftChange('details', editDraftKey, setEditDraftKey)}
                                  aria-label="Edit key"
                                />
                              </label>
                              {draft.kind === 'chart' &&
                                chartObj &&
                                (() => {
                                  const transpositionSet = new Set<InstrumentTransposition>();
                                  if (chartObj.chordChart) {
                                    for (const t of CANONICAL_TRANSPOSITION_ORDER) {
                                      transpositionSet.add(t);
                                    }
                                  } else if (chartObj.bookId) {
                                    for (const p of pdfFiles) {
                                      if (p.bookId === chartObj.bookId && p.writtenFor) {
                                        transpositionSet.add(p.writtenFor);
                                      }
                                    }
                                  } else {
                                    // Standalone chart: check sibling charts for this song
                                    for (const sibling of charts) {
                                      if (sibling.songId === chartObj.songId) {
                                        const siblingPdf = sibling.pdfId
                                          ? pdfFiles.find((p) => p.id === sibling.pdfId)
                                          : undefined;
                                        const horn = sibling.writtenFor ?? siblingPdf?.writtenFor;
                                        if (horn) transpositionSet.add(horn);
                                      }
                                    }
                                  }
                                  if (transpositionSet.size < 2) return null;
                                  const hornOptions = CANONICAL_TRANSPOSITION_ORDER.filter((t) =>
                                    transpositionSet.has(t),
                                  );
                                  return (
                                    <label className={styles.detailsField}>
                                      <span className={styles.detailsLabel}>Horn</span>
                                      <select
                                        className={styles.detailsInput}
                                        data-testid="setlist-item-instrument-override"
                                        value={editDraftInstrumentOverride}
                                        disabled={savingDetails}
                                        onChange={onDraftChange(
                                          'details',
                                          editDraftInstrumentOverride,
                                          (value) =>
                                            setEditDraftInstrumentOverride(
                                              value as InstrumentTransposition | '',
                                            ),
                                        )}
                                        aria-label="Edit horn override"
                                      >
                                        <option value="">
                                          Default ({TRANSPOSITION_LABELS[activeInstrument]})
                                        </option>
                                        {hornOptions.map((inst) => (
                                          <option key={inst} value={inst}>
                                            {TRANSPOSITION_LABELS[inst]}
                                          </option>
                                        ))}
                                      </select>
                                    </label>
                                  );
                                })()}
                              <label className={styles.detailsField}>
                                <span className={styles.detailsLabel}>Tempo</span>
                                <input
                                  type="text"
                                  className={styles.detailsInput}
                                  value={editDraftTempo}
                                  placeholder="e.g. 140 / Med Swing"
                                  disabled={savingDetails}
                                  onInput={onDraftChange(
                                    'details',
                                    editDraftTempo,
                                    setEditDraftTempo,
                                  )}
                                  aria-label="Edit tempo"
                                />
                              </label>
                              <label
                                className={`${styles.detailsField} ${styles.detailsFieldWide}`}
                              >
                                <span className={styles.detailsLabel}>Note</span>
                                <input
                                  type="text"
                                  className={styles.detailsInput}
                                  value={editDraftNote}
                                  placeholder="e.g. Drum intro"
                                  disabled={savingDetails}
                                  onInput={onDraftChange(
                                    'details',
                                    editDraftNote,
                                    setEditDraftNote,
                                  )}
                                  aria-label="Edit note"
                                />
                              </label>
                            </div>
                            <div className={styles.detailsDrawerActions}>
                              {draft.kind === 'chart' &&
                                item.kind === 'chart' &&
                                idx < setlist.items.length && (
                                  <>
                                    <button
                                      type="button"
                                      className={styles.detailsSecondaryBtn}
                                      data-testid="swap-chart-btn"
                                      disabled={savingDetails}
                                      onClick={() => handleStartLinking(item, chartTitle)}
                                    >
                                      Swap Chart
                                    </button>
                                    <button
                                      type="button"
                                      className={styles.detailsSecondaryBtn}
                                      data-testid="unlink-chart-btn"
                                      disabled={savingDetails}
                                      onClick={() =>
                                        void handleUnlinkChartToPlaceholder(
                                          item,
                                          chartTitle,
                                          'details',
                                        )
                                      }
                                    >
                                      Make Chartless
                                    </button>
                                  </>
                                )}
                              {(editErrors.details || idx >= setlist.items.length) && (
                                <button
                                  type="button"
                                  className={styles.detailsSecondaryBtn}
                                  disabled={savingDetails}
                                  onClick={() => {
                                    if (!isDraftSaving('details')) setEditingItem(null);
                                  }}
                                >
                                  Cancel
                                </button>
                              )}
                              <button
                                type="submit"
                                className={styles.detailsDoneBtn}
                                data-testid="edit-details-done-btn"
                                disabled={savingDetails}
                              >
                                {savingDetails ? 'Saving…' : 'Done'}
                              </button>
                            </div>
                          </form>
                        )}
                      </div>
                    );
                  });
                })()}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Paste Setlist Modal */}
      {showPasteModal && (
        <div className={styles.modalBackdrop} onClick={closePasteModal}>
          <div className={styles.modalDialog} onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHeader}>
              <h2 className={styles.modalTitle}>Paste Setlist</h2>
              <button
                type="button"
                className={styles.actionBtn}
                disabled={savingPaste}
                onClick={closePasteModal}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>
            <p className={styles.modalDesc}>
              Paste setlist text. Titles, keys (e.g. Eb), sections, and notes parse automatically.
            </p>
            {projectsSignal.value.length > 0 && (
              <div className={styles.pasteProjectRow}>
                <label className={styles.pasteProjectLabel} htmlFor="paste-prioritize-project">
                  Prioritize project
                </label>
                <select
                  id="paste-prioritize-project"
                  className={styles.prioritizeSelect}
                  value={prioritizedProjectId}
                  disabled={savingPaste}
                  onChange={onDraftChange('paste', prioritizedProjectId, (value) =>
                    handleSelectPrioritizedProject(value, 'paste'),
                  )}
                  data-testid="paste-prioritize-project"
                >
                  <option value="">All Projects</option>
                  {projectsSignal.value.map((proj) => (
                    <option key={proj.id} value={proj.id}>
                      {proj.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <textarea
              className={styles.modalTextarea}
              placeholder={
                'Set 1:\n1. Autumn Leaves (Gm) - Med Swing\n2. Blue Bossa (Cm)\n\nSet 2:\n1. All of Me (C)\n2. Cantaloupe Island'
              }
              value={pasteText}
              disabled={savingPaste}
              onInput={onDraftChange('paste', pasteText, setPasteText)}
              aria-label="Plain-text setlist content"
            />
            {pastePreviewSummary && (
              <div className={styles.pasteSummary} data-testid="paste-preview-summary">
                Detected {pastePreviewSummary.tunes} tune
                {pastePreviewSummary.tunes === 1 ? '' : 's'}
                {pastePreviewSummary.keyed > 0 ? ` (${pastePreviewSummary.keyed} with keys)` : ''}
                {pastePreviewSummary.sections > 0
                  ? ` · ${pastePreviewSummary.sections} section${pastePreviewSummary.sections === 1 ? '' : 's'}`
                  : ''}
              </div>
            )}
            {showEditError('paste')}
            <div className={styles.modalFooter}>
              <button
                type="button"
                className={styles.cancelBtn}
                disabled={savingPaste}
                onClick={closePasteModal}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.submitBtn}
                disabled={savingPaste}
                onClick={handlePasteSubmit}
              >
                {savingPaste ? 'Adding…' : 'Add to Setlist'}
              </button>
            </div>
          </div>
        </div>
      )}
      {linkTarget && (
        <div
          className={styles.modalBackdrop}
          data-testid="choose-chart-modal"
          onClick={handleCancelLinking}
          onKeyDown={(e) => {
            if (e.key === 'Escape') handleCancelLinking();
          }}
        >
          <div
            className={`${styles.modalDialog} ${styles.chooseChartModal}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <h2 className={styles.modalTitle}>
                {linkTarget.item.kind === 'chart' ? 'Swap Chart' : 'Link Chart'} ·{' '}
                {linkingTuneNumber !== null && `#${linkingTuneNumber} `}
                {linkTarget.title}
              </h2>
              <button
                type="button"
                className={styles.actionBtn}
                data-testid="cancel-linking-btn"
                onClick={handleCancelLinking}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>

            {linkTarget.item.kind === 'chart' && currentLinkedSource && (
              <div className={styles.currentLinkBar}>
                <span className={styles.currentLinkText}>
                  Current: <strong>{linkTarget.title}</strong> · {currentLinkedSource}
                </span>
                <button
                  type="button"
                  className={styles.detailsSecondaryBtn}
                  data-testid="modal-unlink-chart-btn"
                  onClick={() => {
                    if (linkTarget.item.kind === 'chart') {
                      void handleUnlinkChartToPlaceholder(
                        linkTarget.item,
                        linkTarget.title,
                        'link',
                      );
                    }
                  }}
                >
                  Make Chartless
                </button>
              </div>
            )}

            <input
              ref={linkSearchInputRef}
              type="search"
              className={styles.librarySearchInput}
              placeholder="Search any song, project, book, or composer..."
              value={linkModalSearch}
              onInput={(e) => setLinkModalSearch(e.currentTarget.value)}
              aria-label="Search charts to link"
            />

            {showEditError('link')}
            <div className={styles.chooseChartList} data-testid="choose-chart-list">
              {!linkModalSearch.trim() && linkModalCandidates.length > 0 && (
                <div className={styles.otherProjectsDivider}>Best Matches</div>
              )}
              {linkModalCandidates.length === 0 ? (
                <p className={styles.emptyList}>
                  {linkModalSearch.trim()
                    ? 'No matching charts found.'
                    : 'No close matches — type above to search your library.'}
                </p>
              ) : (
                linkModalCandidates.map(({ chart, song, sourceTitle }) => {
                  const isCurrent = currentLinkedChartId === chart.id;
                  const keyDisplay = chart.chordChart?.preferredKey?.display ?? chart.key?.display;
                  return (
                    <button
                      key={chart.id}
                      type="button"
                      className={`${styles.chooseChartRow} ${isCurrent ? styles.chooseChartRowCurrent : ''}`}
                      data-testid="choose-chart-option"
                      aria-label={`Link ${song.title} to placeholder`}
                      onClick={() => void handleSelectLibraryChart(chart.id)}
                    >
                      <div className={styles.chooseChartRowInfo}>
                        <span className={styles.chooseChartRowTitle}>{song.title}</span>
                        <span className={styles.chooseChartRowMeta}>
                          {sourceTitle}
                          {chart.bookPage ? ` · p. ${chart.bookPage}` : ''}
                          {chart.label && chart.label !== sourceTitle ? ` · ${chart.label}` : ''}
                          {keyDisplay ? ` · ${keyDisplay}` : ''}
                          {chart.chordChart ? ' · Chords' : ''}
                        </span>
                      </div>
                      {isCurrent ? (
                        <span className={styles.currentTag}>Current</span>
                      ) : (
                        <span className={styles.chooseChartSelectHint}>Select</span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
      {confirmingDelete && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-setlist-modal-title"
          data-testid="delete-setlist-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmingDelete(false);
          }}
        >
          <div className={styles.confirmModal}>
            <div className={styles.modalHeader}>
              <h2 id="delete-setlist-modal-title" className={styles.modalTitle}>
                Delete Setlist
              </h2>
              <button
                type="button"
                className={styles.modalCloseBtn}
                onClick={() => setConfirmingDelete(false)}
                aria-label="Close"
              >
                <IconX size={16} />
              </button>
            </div>
            <div className={styles.confirmModalBody}>
              <p className={styles.confirmModalLead}>
                Delete <strong>{setlist.name}</strong>?
              </p>
              {exclusiveStandalonePdfs.length > 0 ? (
                <p className={styles.confirmModalText}>
                  This setlist owns{' '}
                  <strong>
                    {exclusiveStandalonePdfs.length} exclusive PDF
                    {exclusiveStandalonePdfs.length === 1 ? '' : 's'}
                  </strong>{' '}
                  ({exclusiveStandalonePdfs.map((p) => p.filename).join(', ')}). Remove the PDF
                  {exclusiveStandalonePdfs.length === 1 ? '' : 's'} from your library as well, or
                  delete the setlist only and keep the charts?
                </p>
              ) : (
                <p className={styles.confirmModalText}>
                  Your underlying books and library charts will not be affected.
                </p>
              )}
            </div>
            <div className={styles.confirmModalActions}>
              <button
                type="button"
                className={styles.confirmCancelBtn}
                data-testid="cancel-delete-setlist-btn"
                onClick={() => setConfirmingDelete(false)}
              >
                Cancel
              </button>
              {exclusiveStandalonePdfs.length > 0 ? (
                <>
                  <button
                    type="button"
                    className={styles.confirmSecondaryDangerBtn}
                    data-testid="confirm-delete-setlist-btn"
                    onClick={() => void handleDeleteSetlist(false)}
                  >
                    Delete Setlist Only
                  </button>
                  <button
                    type="button"
                    className={styles.confirmDangerBtn}
                    data-testid="confirm-delete-setlist-with-pdfs-btn"
                    onClick={() => void handleDeleteSetlist(true)}
                  >
                    Delete Setlist &amp; {exclusiveStandalonePdfs.length} PDF
                    {exclusiveStandalonePdfs.length === 1 ? '' : 's'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.confirmDangerBtn}
                  data-testid="confirm-delete-setlist-btn"
                  onClick={() => void handleDeleteSetlist(false)}
                >
                  Delete Setlist
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {showExportModal && (
        <LazySetlistExportModal setlist={setlist} onClose={() => setShowExportModal(false)} />
      )}
    </div>
  );
}
