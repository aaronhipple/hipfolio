import { useCallback, useMemo, useState } from 'preact/hooks';
import { ImportModal } from '../components/ImportModal';
import type { Book, Chart, PdfFile, Project, Setlist, Song } from '../model/types';
import {
  activeView,
  booksSignal,
  chartsSignal,
  getChartEffectiveProjectIds,
  openChartInReader,
  pdfFilesSignal,
  projectsSignal,
  selectedProjectId,
  selectedSetlistId,
  setlistsSignal,
  songsSignal,
} from '../state/appState';
import { db, putProject, putSetlist } from '../storage/db';
import styles from './LibraryView.module.css';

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

function isPublicDomain(song: Song): boolean {
  if (song.copyrightStatus === 'public-domain') return true;
  if (song.year && song.year <= new Date().getFullYear() - 96) return true;
  return false;
}

interface SongGroup {
  song: Song;
  charts: Chart[];
}

export function LibraryView() {
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeMode, setScopeMode] = useState<'project' | 'all'>('project');
  const [selectedChartIds, setSelectedChartIds] = useState<Set<string>>(new Set());
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  // Inline project creator
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');

  // Inline setlist creator
  const [isCreatingSetlist, setIsCreatingSetlist] = useState(false);
  const [newSetlistName, setNewSetlistName] = useState('');

  // Signal values
  const projects = projectsSignal.value;
  const setlists = setlistsSignal.value;
  const songs = songsSignal.value;
  const charts = chartsSignal.value;
  const books = booksSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const currentProjectId = selectedProjectId.value;

  // Lookup maps
  const songMap = useMemo(() => {
    const map = new Map<string, Song>();
    for (const s of songs) map.set(s.id, s);
    return map;
  }, [songs]);

  const bookMap = useMemo(() => {
    const map = new Map<string, Book>();
    for (const b of books) map.set(b.id, b);
    return map;
  }, [books]);

  const pdfMap = useMemo(() => {
    const map = new Map<string, PdfFile>();
    for (const p of pdfFiles) map.set(p.id, p);
    return map;
  }, [pdfFiles]);

  const getChartSource = (chart: Chart): string => {
    if (chart.bookId) {
      const b = bookMap.get(chart.bookId);
      if (b) return b.title;
    }
    if (chart.pdfId) {
      const p = pdfMap.get(chart.pdfId);
      if (p) return p.filename;
    }
    return 'Scan';
  };

  // Filtered Setlists
  const visibleSetlists = useMemo(() => {
    if (!currentProjectId) return setlists;
    return setlists.filter((s) => s.projectId === currentProjectId);
  }, [setlists, currentProjectId]);

  // Query matcher
  const q = searchQuery.trim().toLowerCase();
  const matchesQuery = useCallback(
    (chart: Chart): boolean => {
      if (!q) return true;
      const song = songMap.get(chart.songId);
      if (song) {
        if (song.title.toLowerCase().includes(q)) return true;
        if (song.normalizedTitle.toLowerCase().includes(q)) return true;
        if (song.composer?.toLowerCase().includes(q)) return true;
        if (song.lyricist?.toLowerCase().includes(q)) return true;
        if (song.aliases.some((a) => a.toLowerCase().includes(q))) return true;
        if (song.tags.some((t) => t.toLowerCase().includes(q))) return true;
      }
      if (chart.label?.toLowerCase().includes(q)) return true;
      if (chart.tags.some((t) => t.toLowerCase().includes(q))) return true;
      if (chart.key?.display.toLowerCase().includes(q)) return true;
      return false;
    },
    [q, songMap],
  );

  // Classification into Main vs Other Projects
  const { mainGroups, otherGroups, totalMainChartCount } = useMemo(() => {
    const isProjectScoped = currentProjectId !== null && scopeMode === 'project';
    const mainList: Chart[] = [];
    const otherList: Chart[] = [];

    for (const chart of charts) {
      if (!matchesQuery(chart)) continue;

      const effectiveProjectIds = getChartEffectiveProjectIds(chart, pdfFiles, books);
      const inCurrentProject = currentProjectId
        ? effectiveProjectIds.includes(currentProjectId)
        : true;

      if (!isProjectScoped || inCurrentProject) {
        mainList.push(chart);
      } else if (isProjectScoped && q.length > 0) {
        otherList.push(chart);
      }
    }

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
      sorted.sort((a, b) =>
        a.song.title.localeCompare(b.song.title, undefined, {
          sensitivity: 'base',
        }),
      );
      return sorted;
    };

    return {
      mainGroups: groupCharts(mainList),
      otherGroups: groupCharts(otherList),
      totalMainChartCount: mainList.length,
    };
  }, [charts, currentProjectId, scopeMode, q, pdfFiles, books, matchesQuery, songMap]);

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
  };

  const handleAddToSetlist = async (setlistId: string) => {
    if (!setlistId || selectedChartIds.size === 0) return;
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
  };

  const handleAssignToProject = async (projId: string) => {
    if (!projId || selectedChartIds.size === 0) return;
    await db.transaction('rw', db.charts, async () => {
      const chartsToUpdate: Chart[] = [];
      for (const cid of selectedChartIds) {
        const chart = charts.find((c) => c.id === cid);
        if (chart && !chart.projectIds.includes(projId)) {
          chartsToUpdate.push({
            ...chart,
            projectIds: [...chart.projectIds, projId],
            updatedAt: Date.now(),
          });
        }
      }
      if (chartsToUpdate.length > 0) {
        await db.charts.bulkPut(chartsToUpdate);
      }
    });
    setSelectedChartIds(new Set());
  };

  const handleDeleteSelected = async () => {
    const count = selectedChartIds.size;
    if (count === 0) return;
    if (
      window.confirm(
        `Are you sure you want to delete ${count} selected chart${count === 1 ? '' : 's'}?`,
      )
    ) {
      await db.transaction('rw', db.charts, async () => {
        await db.charts.bulkDelete(Array.from(selectedChartIds));
      });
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
    selectedProjectId.value = newProj.id;
    setNewProjectName('');
    setIsCreatingProject(false);
  };

  const handleSaveNewSetlist = async () => {
    const name = newSetlistName.trim();
    if (!name) return;
    const newSetlist: Setlist = {
      id: crypto.randomUUID(),
      name,
      projectId: currentProjectId ?? undefined,
      items: [],
      updatedAt: Date.now(),
    };
    await putSetlist(newSetlist);
    selectedSetlistId.value = newSetlist.id;
    activeView.value = 'setlist';
    setNewSetlistName('');
    setIsCreatingSetlist(false);
  };

  const renderSongRow = (group: SongGroup) => (
    <div key={group.song.id} className={styles.songGroup} data-testid="song-row">
      <div className={styles.songHeader}>
        <div className={styles.songTitleRow}>
          <h3 className={styles.songTitle}>{group.song.title}</h3>
          {isPublicDomain(group.song) && (
            <span className={styles.pdBadge} title="Public Domain">
              PD
            </span>
          )}
        </div>
        {(group.song.composer || group.song.year) && (
          <div className={styles.songMeta}>
            {group.song.composer}
            {group.song.composer && group.song.year
              ? ` (${group.song.year})`
              : group.song.year
                ? `${group.song.year}`
                : ''}
          </div>
        )}
      </div>

      <div className={styles.chartList}>
        {group.charts.map((chart) => (
          <div key={chart.id} className={styles.chartRow}>
            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                className={styles.chartCheckbox}
                checked={selectedChartIds.has(chart.id)}
                onChange={() => handleToggleSelectChart(chart.id)}
                aria-label={`Select chart ${chart.label || 'standard'}`}
              />
            </label>
            <div className={styles.chartDetails}>
              <span className={styles.chartLabel}>{chart.label || 'Standard Edition'}</span>
              {chart.key && <span className={styles.keyBadge}>{chart.key.display}</span>}
              <span className={styles.chartPages}>
                {chart.pageCount} pg{chart.pageCount > 1 ? 's' : ''}
              </span>
              <span className={styles.chartSource}>{getChartSource(chart)}</span>
            </div>
            <button
              type="button"
              data-testid="chart-open-btn"
              className={styles.chartOpenBtn}
              onClick={() => openChartInReader(chart.id)}
              title="Open in Stage Reader"
            >
              Open
            </button>
          </div>
        ))}
      </div>
    </div>
  );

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
          <h2 className={styles.sidebarTitle}>StandBook</h2>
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
              <span className={styles.sectionLabel}>Projects</span>
              <button
                type="button"
                className={styles.addInlineBtn}
                onClick={() => setIsCreatingProject((v) => !v)}
              >
                + New Project
              </button>
            </div>

            {isCreatingProject && (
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
                className={`${styles.navItem} ${currentProjectId === null ? styles.navItemActive : ''}`}
                onClick={() => {
                  selectedProjectId.value = null;
                  setIsDrawerOpen(false);
                }}
              >
                <div className={styles.navItemLeft}>
                  <span>📚</span>
                  <span className={styles.navItemText}>All Projects</span>
                </div>
                <span className={styles.itemCountBadge}>{charts.length}</span>
              </button>

              {projects.map((proj) => {
                const count = charts.filter((c) =>
                  getChartEffectiveProjectIds(c, pdfFiles, books).includes(proj.id),
                ).length;
                return (
                  <button
                    key={proj.id}
                    type="button"
                    className={`${styles.navItem} ${currentProjectId === proj.id ? styles.navItemActive : ''}`}
                    onClick={() => {
                      selectedProjectId.value = proj.id;
                      setIsDrawerOpen(false);
                    }}
                  >
                    <div className={styles.navItemLeft}>
                      <span className={styles.projectDot} style={{ backgroundColor: proj.color }} />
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
              <span className={styles.sectionLabel}>Setlists</span>
              <button
                type="button"
                className={styles.addInlineBtn}
                onClick={() => setIsCreatingSetlist((v) => !v)}
              >
                + New Setlist
              </button>
            </div>

            {isCreatingSetlist && (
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

            <div className={styles.navList}>
              {visibleSetlists.map((setlist) => (
                <button
                  key={setlist.id}
                  type="button"
                  data-testid="setlist-nav-item"
                  className={styles.navItem}
                  onClick={() => {
                    selectedSetlistId.value = setlist.id;
                    activeView.value = 'setlist';
                    setIsDrawerOpen(false);
                  }}
                >
                  <div className={styles.navItemLeft}>
                    <span>📋</span>
                    <span className={styles.navItemText}>{setlist.name}</span>
                  </div>
                  <span className={styles.itemCountBadge}>{setlist.items.length}</span>
                </button>
              ))}
              {visibleSetlists.length === 0 && (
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
          </div>
        </div>

        {/* Bottom Nav */}
        <div className={styles.sidebarFooter}>
          <button
            type="button"
            data-testid="nav-transfer-btn"
            className={styles.sidebarNavBtn}
            onClick={() => {
              activeView.value = 'transfer';
              setIsDrawerOpen(false);
            }}
          >
            <span aria-hidden="true">🔄</span>
            <span>Transfer &amp; Backup</span>
          </button>
          <button
            type="button"
            data-testid="nav-settings-btn"
            className={styles.sidebarNavBtn}
            onClick={() => {
              activeView.value = 'settings';
              setIsDrawerOpen(false);
            }}
          >
            <span aria-hidden="true">⚙</span>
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
            ☰
          </button>

          <div className={styles.searchContainer}>
            <input
              type="search"
              data-testid="library-search-input"
              className={styles.searchInput}
              placeholder="Search songs, composers, tags, keys..."
              value={searchQuery}
              onInput={(e) => setSearchQuery(e.currentTarget.value)}
            />
          </div>

          {currentProjectId !== null && (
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
          )}

          <button
            type="button"
            data-testid="import-open-btn"
            className={styles.importBtn}
            onClick={() => setIsImportOpen(true)}
          >
            + Import
          </button>
        </div>

        {/* Bulk Action Bar */}
        {selectedChartIds.size > 0 && (
          <div className={styles.bulkActionBar}>
            <div className={styles.bulkInfo}>
              <span className={styles.bulkCount}>
                {selectedChartIds.size} chart
                {selectedChartIds.size === 1 ? '' : 's'} selected
              </span>
              <button type="button" className={styles.bulkTextBtn} onClick={handleSelectAll}>
                Select All
              </button>
              <button type="button" className={styles.bulkTextBtn} onClick={handleClearSelection}>
                Clear
              </button>
            </div>

            <div className={styles.bulkActions}>
              <select
                className={styles.bulkSelect}
                value=""
                onChange={(e) => {
                  handleAddToSetlist(e.currentTarget.value);
                }}
              >
                <option value="" disabled>
                  Add to Setlist...
                </option>
                {setlists.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>

              <select
                className={styles.bulkSelect}
                value=""
                onChange={(e) => {
                  handleAssignToProject(e.currentTarget.value);
                }}
              >
                <option value="" disabled>
                  Assign to Project...
                </option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              <button type="button" className={styles.deleteBtn} onClick={handleDeleteSelected}>
                Delete Selected
              </button>
            </div>
          </div>
        )}

        {/* Song-Grouped List Area */}
        <div className={styles.listContainer}>
          {totalMainChartCount === 0 && otherGroups.length === 0 ? (
            <div className={styles.emptyState}>
              <h3 className={styles.emptyStateTitle}>
                {q ? 'No songs found' : 'Your library is empty'}
              </h3>
              <p className={styles.emptyStateText}>
                {q
                  ? `No sheet music matching "${searchQuery}".`
                  : 'Import PDF charts or an iGigBook setlist (.igbset) to get started.'}
              </p>
              {!q && (
                <button
                  type="button"
                  className={styles.importBtn}
                  onClick={() => setIsImportOpen(true)}
                >
                  + Import Music
                </button>
              )}
            </div>
          ) : (
            <>
              {mainGroups.map(renderSongRow)}

              {/* Secondary Cross-Project Section */}
              {otherGroups.length > 0 && (
                <section className={styles.otherProjectsSection}>
                  <div className={styles.otherProjectsHeader}>
                    <h3 className={styles.otherProjectsTitle}>
                      Also in other projects (
                      {otherGroups.reduce((acc, g) => acc + g.charts.length, 0)})
                    </h3>
                  </div>
                  {otherGroups.map(renderSongRow)}
                </section>
              )}
            </>
          )}
        </div>
      </main>

      {/* Import Modal */}
      <ImportModal
        open={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        defaultProjectId={currentProjectId}
      />
    </div>
  );
}
