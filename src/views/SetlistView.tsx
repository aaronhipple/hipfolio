import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronUp,
  IconPlay,
  IconX,
} from '../components/Icons';
import { isBookPageMissingInPdf, resolveActiveBookPdf } from '../engine/bookPageResolver';
import { parseTextSetlist } from '../engine/textSetlistParser';
import { normalizeTitle, titleSimilarity } from '../engine/titleMatch';
import { parseMusicalKey } from '../engine/transposition';
import type {
  Chart,
  PdfFile,
  Setlist,
  SetlistChartItem,
  SetlistItem,
  SetlistPlaceholderItem,
  SetlistSectionItem,
  Song,
} from '../model/types';
import {
  booksSignal,
  buildBookProjectMap,
  chartBelongsToProject,
  chartsSignal,
  openLibrary,
  openSetlistInReader,
  pdfFilesSignal,
  projectsSignal,
  selectedSetlistId,
  setlistsSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { putSetlist } from '../storage/db';
import styles from './SetlistView.module.css';

const MAX_VISIBLE_PICKER_CHARTS = 100;

/**
 * Automatically renumbers default `Set N` sections sequentially (1-based)
 * while preserving custom section titles (e.g. "Encore", "Extras", "Dinner Set").
 */
export function renumberDefaultSections(items: SetlistItem[]): SetlistItem[] {
  let defaultSetIndex = 1;
  return items.map((item) => {
    if (item.kind !== 'section') {
      return item;
    }
    if (/^set\s+\d+$/i.test(item.title.trim())) {
      const newTitle = `Set ${defaultSetIndex++}`;
      if (item.title === newTitle) return item;
      return { ...item, title: newTitle };
    }
    return item;
  });
}

export function SetlistView() {
  const selectedId = selectedSetlistId.value;
  const setlists = setlistsSignal.value;
  const setlist = selectedId ? setlists.find((s) => s.id === selectedId) : undefined;

  const [mobileTab, setMobileTab] = useState<'setlist' | 'add-charts'>('setlist');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [prioritizedProjectId, setPrioritizedProjectId] = useState<string>('');
  const [showPlaceholderForm, setShowPlaceholderForm] = useState(false);
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [pasteText, setPasteText] = useState('');

  // Placeholder form fields
  const [placeholderTitle, setPlaceholderTitle] = useState('');
  const [placeholderKey, setPlaceholderKey] = useState('');
  const [placeholderTempo, setPlaceholderTempo] = useState('');
  const [placeholderNote, setPlaceholderNote] = useState('');

  // Drag and drop state
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [openMenuIndex, setOpenMenuIndex] = useState<number | null>(null);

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
  const [sectionDrafts, setSectionDrafts] = useState<Record<string, string>>({});
  const sectionCommitTimersRef = useRef<Map<string, number>>(new Map());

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
  const songsMap = useMemo(() => new Map<string, Song>(songs.map((s) => [s.id, s])), [songs]);
  const chartsMap = useMemo(() => new Map<string, Chart>(charts.map((c) => [c.id, c])), [charts]);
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

  if (!setlist) {
    return (
      <div className={styles.container}>
        <div className={styles.emptyState}>
          <h2 className={styles.emptyStateTitle}>No Setlist Selected</h2>
          <p className={styles.emptyStateText}>
            Select an existing setlist from the library or create a new setlist to begin.
          </p>
          <button
            type="button"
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

  const saveSetlist = async (updated: Setlist) => {
    setlistsSignal.value = setlistsSignal.value.map((s) => (s.id === updated.id ? updated : s));
    await putSetlist(updated);
  };

  const handleNameBlur = async () => {
    const trimmed = nameInput.trim();
    if (trimmed && trimmed !== setlist.name) {
      await saveSetlist({
        ...setlist,
        name: trimmed,
        updatedAt: Date.now(),
      });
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
    const items = renumberDefaultSections([...setlist.items, newSection]);
    await saveSetlist({
      ...setlist,
      items,
      updatedAt: Date.now(),
    });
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

    await saveSetlist({
      ...setlist,
      items: [...setlist.items, newPlaceholder],
      updatedAt: Date.now(),
    });

    setPlaceholderTitle('');
    setPlaceholderKey('');
    setPlaceholderTempo('');
    setPlaceholderNote('');
    setShowPlaceholderForm(false);
  };

  const handlePasteSubmit = async () => {
    if (!pasteText.trim()) {
      setShowPasteModal(false);
      return;
    }

    const parsedLines = parseTextSetlist(pasteText);
    const allCharts = chartsSignal.value;
    const allSongs = songsSignal.value;
    const localSongMap = new Map(allSongs.map((s) => [s.id, s]));

    const targetProjectId = prioritizedProjectId || setlist.projectId;
    const projectCharts = targetProjectId
      ? allCharts.filter((c) => chartBelongsToProject(c, targetProjectId, bookProjectMap))
      : allCharts;
    const otherCharts = targetProjectId
      ? allCharts.filter((c) => !chartBelongsToProject(c, targetProjectId, bookProjectMap))
      : [];

    interface ChartMatcher {
      exactByNormTitle: Map<string, Chart[]>;
      uniqueSongs: Array<{ song: Song; firstChart: Chart }>;
    }

    function buildMatcher(candidates: Chart[]): ChartMatcher {
      const exactByNormTitle = new Map<string, Chart[]>();
      const seenSongIds = new Set<string>();
      const uniqueSongs: Array<{ song: Song; firstChart: Chart }> = [];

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

        if (!seenSongIds.has(s.id)) {
          seenSongIds.add(s.id);
          uniqueSongs.push({ song: s, firstChart: c });
        }
      }

      return { exactByNormTitle, uniqueSongs };
    }

    function matchInCharts(tuneTitle: string, matcher: ChartMatcher): Chart | null {
      const norm = normalizeTitle(tuneTitle);
      const exactMatches = matcher.exactByNormTitle.get(norm);
      if (exactMatches && exactMatches.length > 0) {
        return exactMatches[0];
      }

      let bestChart: Chart | null = null;
      let bestSim = 0;
      for (const { song, firstChart } of matcher.uniqueSongs) {
        const sim = titleSimilarity(tuneTitle, song.title);
        if (sim >= 0.72 && sim > bestSim) {
          bestSim = sim;
          bestChart = firstChart;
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

    const items = renumberDefaultSections([...setlist.items, ...newItems]);
    await saveSetlist({
      ...setlist,
      items,
      updatedAt: Date.now(),
    });

    setPasteText('');
    setShowPasteModal(false);
  };

  const handleAddChartToSetlist = async (chartId: string) => {
    const newItem: SetlistChartItem = {
      id: crypto.randomUUID(),
      kind: 'chart',
      chartId,
    };
    await saveSetlist({
      ...setlist,
      items: [...setlist.items, newItem],
      updatedAt: Date.now(),
    });
  };

  const handleMove = async (fromIndex: number, toIndex: number) => {
    if (toIndex < 0 || toIndex >= setlist.items.length) return;
    const newItems = [...setlist.items];
    const [moved] = newItems.splice(fromIndex, 1);
    newItems.splice(toIndex, 0, moved);
    const items = renumberDefaultSections(newItems);
    await saveSetlist({
      ...setlist,
      items,
      updatedAt: Date.now(),
    });
  };

  const handleRemove = async (index: number) => {
    const newItems = setlist.items.filter((_, i) => i !== index);
    const items = renumberDefaultSections(newItems);
    await saveSetlist({
      ...setlist,
      items,
      updatedAt: Date.now(),
    });
  };

  const handleUpdateItem = async (index: number, patch: Partial<SetlistItem>) => {
    const newItems = [...setlist.items];
    newItems[index] = { ...newItems[index], ...patch } as SetlistItem;
    const items = renumberDefaultSections(newItems);
    await saveSetlist({
      ...setlist,
      items,
      updatedAt: Date.now(),
    });
  };

  const clearSectionDraft = (itemId: string) => {
    const existingTimer = sectionCommitTimersRef.current.get(itemId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      sectionCommitTimersRef.current.delete(itemId);
    }
    setSectionDrafts((prev) => {
      if (!(itemId in prev)) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  };

  const commitSectionTitle = async (itemId: string, index: number, value: string) => {
    clearSectionDraft(itemId);
    const currentItem = setlist.items[index];
    if (currentItem && currentItem.kind === 'section' && currentItem.title !== value) {
      await handleUpdateItem(index, { title: value });
    }
  };

  const handleSectionTitleInput = (itemId: string, index: number, value: string) => {
    setSectionDrafts((prev) => ({ ...prev, [itemId]: value }));
    const existingTimer = sectionCommitTimersRef.current.get(itemId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }
    const timerId = window.setTimeout(() => {
      sectionCommitTimersRef.current.delete(itemId);
      void commitSectionTitle(itemId, index, value);
    }, 200);
    sectionCommitTimersRef.current.set(itemId, timerId);
  };

  const handleSectionPreset = (itemId: string, index: number, title: string) => {
    clearSectionDraft(itemId);
    void handleUpdateItem(index, { title });
  };

  // Drag and drop handlers
  const handleDragStart = (e: DragEvent, idx: number) => {
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', String(idx));
      e.dataTransfer.effectAllowed = 'move';
    }
    setDraggedIndex(idx);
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
    if (draggedIndex === null || draggedIndex === targetIdx) return;
    handleMove(draggedIndex, targetIdx);
    setDraggedIndex(null);
  };

  const handleDragEnd = () => {
    setDraggedIndex(null);
    setDragOverIndex(null);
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

  // Filter library charts for chart picker
  const filteredCharts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return charts.filter((chart) => {
      if (chart.bookId) {
        const resolvedBookPdf = activeBookPdfByBookId.get(chart.bookId);
        if (isBookPageMissingInPdf(chart.bookPage, resolvedBookPdf)) {
          return false;
        }
      }
      const song = songsMap.get(chart.songId);
      if (!song) return false;
      if (selectedTag) {
        const hasTag =
          song.tags?.some((t) => t.trim().toLowerCase() === selectedTag) ||
          chart.tags?.some((t) => t.trim().toLowerCase() === selectedTag);
        if (!hasTag) return false;
      }
      if (!q) return true;
      const titleMatch = song.title.toLowerCase().includes(q);
      const composerMatch = song.composer?.toLowerCase().includes(q);
      const aliasMatch = song.aliases?.some((a) => a.toLowerCase().includes(q));
      const tagMatch =
        song.tags?.some((t) => t.toLowerCase().includes(q)) ||
        chart.tags?.some((t) => t.toLowerCase().includes(q));
      const labelMatch = chart.label?.toLowerCase().includes(q);
      return Boolean(titleMatch || composerMatch || aliasMatch || tagMatch || labelMatch);
    });
  }, [searchQuery, selectedTag, charts, songsMap, activeBookPdfByBookId]);

  // Partition charts if a project is prioritized
  const { visiblePrioritizedCharts, visibleOtherCharts, hasTruncatedPicker } = useMemo(() => {
    const isTruncated = filteredCharts.length > MAX_VISIBLE_PICKER_CHARTS;
    if (!prioritizedProjectId) {
      return {
        visiblePrioritizedCharts: filteredCharts.slice(0, MAX_VISIBLE_PICKER_CHARTS),
        visibleOtherCharts: [],
        hasTruncatedPicker: isTruncated,
      };
    }
    const prioritized: Chart[] = [];
    const other: Chart[] = [];
    for (const chart of filteredCharts) {
      if (chartBelongsToProject(chart, prioritizedProjectId, bookProjectMap)) {
        prioritized.push(chart);
      } else {
        other.push(chart);
      }
    }
    const slicedPrioritized = prioritized.slice(0, MAX_VISIBLE_PICKER_CHARTS);
    const remainingSlots = Math.max(0, MAX_VISIBLE_PICKER_CHARTS - slicedPrioritized.length);
    return {
      visiblePrioritizedCharts: slicedPrioritized,
      visibleOtherCharts: other.slice(0, remainingSlots),
      hasTruncatedPicker: isTruncated,
    };
  }, [filteredCharts, prioritizedProjectId, bookProjectMap]);

  const renderChartCard = (chart: Chart) => {
    const song = songsMap.get(chart.songId);
    const title = song?.title ?? 'Untitled Chart';
    const keyDisplay = chart.key?.display;
    return (
      <div key={chart.id} className={styles.chartCard}>
        <div className={styles.chartInfo}>
          <span className={styles.chartTitle}>{title}</span>
          <div className={styles.chartMeta}>
            {keyDisplay && <span className={styles.keyBadge}>{keyDisplay}</span>}
            {chart.writtenFor && <span>{chart.writtenFor}</span>}
            {chart.label && <span className={styles.editionLabel}>{chart.label}</span>}
          </div>
        </div>
        <button
          type="button"
          className={styles.addChartBtn}
          onClick={() => handleAddChartToSetlist(chart.id)}
          aria-label={`Add ${title} to setlist`}
          title="Add to setlist"
        >
          +
        </button>
      </div>
    );
  };

  return (
    <div className={styles.container}>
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
            <span>Library</span>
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
            className={styles.playGigBtn}
            data-testid="play-setlist-btn"
            onClick={() => openSetlistInReader(setlist.id, 0)}
          >
            <span>Play Gig</span>
            <IconPlay size={14} />
          </button>
        </div>
      </header>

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
          className={styles.toolbarBtn}
          data-testid="paste-setlist-btn"
          onClick={() => setShowPasteModal(true)}
        >
          Paste Setlist
        </button>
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
                className={styles.librarySearchInput}
                placeholder="Search title, composer, tags..."
                value={searchQuery}
                onInput={(e) => setSearchQuery(e.currentTarget.value)}
                aria-label="Search charts"
              />
              <select
                className={styles.prioritizeSelect}
                value={prioritizedProjectId}
                onChange={(e) => setPrioritizedProjectId(e.currentTarget.value)}
                aria-label="Prioritize project"
              >
                <option value="">All Projects</option>
                {projectsSignal.value.map((proj) => (
                  <option key={proj.id} value={proj.id}>
                    {proj.name}
                  </option>
                ))}
              </select>
            </div>
            {availableTags.length > 0 && (
              <div className={styles.tagFilterStrip}>
                <button
                  type="button"
                  className={`${styles.tagFilterPill} ${selectedTag === null ? styles.tagFilterPillActive : ''}`}
                  onClick={() => setSelectedTag(null)}
                >
                  All
                </button>
                {availableTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className={`${styles.tagFilterPill} ${selectedTag === tag ? styles.tagFilterPillActive : ''}`}
                    onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
                  >
                    {tag}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className={`${styles.libraryList} ${styles.searchResults}`}>
            {filteredCharts.length === 0 ? (
              <p className={styles.emptyList}>No charts found.</p>
            ) : prioritizedProjectId ? (
              <>
                {visiblePrioritizedCharts.map((chart) => renderChartCard(chart))}
                {visibleOtherCharts.length > 0 && (
                  <>
                    <div
                      className={styles.otherProjectsDivider}
                      data-testid="other-projects-divider"
                    >
                      Other Projects
                    </div>
                    {visibleOtherCharts.map((chart) => renderChartCard(chart))}
                  </>
                )}
              </>
            ) : (
              visiblePrioritizedCharts.map((chart) => renderChartCard(chart))
            )}
            {hasTruncatedPicker && (
              <div className={styles.pickerTruncatedHint} data-testid="picker-truncated-hint">
                Showing {MAX_VISIBLE_PICKER_CHARTS} of {filteredCharts.length} — type to filter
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
            {setlist.items.length === 0 ? (
              <div className={styles.emptyList}>
                <p>Setlist is empty. Tap + or paste text to add charts.</p>
              </div>
            ) : (
              (() => {
                let tuneCounter = 0;
                return setlist.items.map((item, idx) => {
                  const isSection = item.kind === 'section';
                  const isPlaceholder = item.kind === 'placeholder';
                  const isChart = item.kind === 'chart';
                  const itemNumber = isSection ? null : ++tuneCounter;

                  return (
                    <div
                      key={item.id}
                      className={`${styles.itemRow} ${isSection ? styles.sectionRow : isPlaceholder ? styles.placeholderRow : styles.chartRow} ${draggedIndex === idx ? styles.dragging : ''} ${dragOverIndex === idx ? styles.dragOver : ''} ${openMenuIndex === idx ? styles.activeRowMenu : ''}`}
                      data-testid="setlist-item-row"
                      draggable
                      onDragStart={(e) => handleDragStart(e, idx)}
                      onDragOver={(e) => handleDragOver(e, idx)}
                      onDrop={(e) => handleDrop(e, idx)}
                      onDragEnd={handleDragEnd}
                    >
                      <span
                        className={styles.dragHandle}
                        title="Drag to reorder"
                        aria-hidden="true"
                      >
                        ⋮⋮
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
                            value={sectionDrafts[item.id] ?? item.title}
                            onInput={(e) =>
                              handleSectionTitleInput(item.id, idx, e.currentTarget.value)
                            }
                            onBlur={(e) =>
                              void commitSectionTitle(item.id, idx, e.currentTarget.value)
                            }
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
                              onClick={() => handleSectionPreset(item.id, idx, 'Set 1')}
                              title="Convert to Set marker"
                            >
                              Set
                            </button>
                            <button
                              type="button"
                              className={styles.presetChip}
                              onClick={() => handleSectionPreset(item.id, idx, 'Encore')}
                              title="Convert to Encore"
                            >
                              Encore
                            </button>
                            <button
                              type="button"
                              className={styles.presetChip}
                              onClick={() => handleSectionPreset(item.id, idx, 'Extras')}
                              title="Convert to Extras"
                            >
                              Extras
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Chart Item */}
                      {isChart && (
                        <div className={styles.itemContent}>
                          <div className={styles.chartRowHeader}>
                            <span className={styles.chartRowTitle}>
                              {songsMap.get(chartsMap.get(item.chartId)?.songId ?? '')?.title ??
                                'Unknown Chart'}
                            </span>
                            {(item.targetKey?.display ||
                              chartsMap.get(item.chartId)?.key?.display) && (
                              <span className={styles.keyBadge}>
                                {item.targetKey?.display ||
                                  chartsMap.get(item.chartId)?.key?.display}
                              </span>
                            )}
                            {chartsMap.get(item.chartId)?.label && (
                              <span className={styles.editionLabel}>
                                {chartsMap.get(item.chartId)?.label}
                              </span>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Placeholder Item */}
                      {isPlaceholder && (
                        <div className={styles.itemContent}>
                          <div className={styles.placeholderHeader}>
                            <span className={styles.chartlessBadge}>Chartless</span>
                            <input
                              type="text"
                              className={styles.placeholderTitleInput}
                              value={item.title}
                              placeholder="Title"
                              onChange={(e) =>
                                handleUpdateItem(idx, { title: e.currentTarget.value })
                              }
                              aria-label="Placeholder title"
                            />
                          </div>
                          <div className={styles.placeholderDetails}>
                            <input
                              type="text"
                              className={styles.placeholderInput}
                              value={item.key?.display ?? ''}
                              placeholder="Key (e.g. Eb)"
                              onChange={(e) => {
                                const parsed = parseMusicalKey(e.currentTarget.value.trim());
                                handleUpdateItem(idx, { key: parsed ?? undefined });
                              }}
                              aria-label="Placeholder key"
                            />
                            <input
                              type="text"
                              className={styles.placeholderInput}
                              value={item.tempo ?? ''}
                              placeholder="Tempo"
                              onChange={(e) =>
                                handleUpdateItem(idx, {
                                  tempo: e.currentTarget.value || undefined,
                                })
                              }
                              aria-label="Placeholder tempo"
                            />
                          </div>
                        </div>
                      )}

                      {/* Action Buttons */}
                      <div className={styles.rowActions}>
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
                          onClick={() => handleRemove(idx)}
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
                            ⋮
                          </button>
                          {openMenuIndex === idx && (
                            <div className={styles.itemMenuPopover} role="menu">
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
                                onClick={() => {
                                  setOpenMenuIndex(null);
                                  handleRemove(idx);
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
                  );
                });
              })()
            )}
          </div>
        </section>
      </div>

      {/* Paste Setlist Modal */}
      {showPasteModal && (
        <div
          className={styles.modalBackdrop}
          onClick={() => setShowPasteModal(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setShowPasteModal(false);
          }}
        >
          <div
            className={styles.modalDialog}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <h2 className={styles.modalTitle}>Paste Setlist</h2>
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => setShowPasteModal(false)}
                aria-label="Close modal"
              >
                <IconX size={16} />
              </button>
            </div>
            <p className={styles.modalDesc}>
              Paste setlist text. Titles, keys (e.g. Eb), sections, and notes parse automatically.
            </p>
            <textarea
              className={styles.modalTextarea}
              placeholder={
                'Set 1:\n1. Autumn Leaves (Gm) - Med Swing\n2. Blue Bossa (Cm)\n\nSet 2:\n1. All of Me (C)\n2. Cantaloupe Island'
              }
              value={pasteText}
              onInput={(e) => setPasteText(e.currentTarget.value)}
              aria-label="Plain-text setlist content"
            />
            <div className={styles.modalFooter}>
              <button
                type="button"
                className={styles.cancelBtn}
                onClick={() => setShowPasteModal(false)}
              >
                Cancel
              </button>
              <button type="button" className={styles.submitBtn} onClick={handlePasteSubmit}>
                Add to Setlist
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
