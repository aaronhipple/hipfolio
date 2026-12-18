import { useMemo, useState } from 'preact/hooks';
import {
  IconArrowLeftRight,
  IconBookOpen,
  IconChevronDown,
  IconChevronRight,
  IconLayers,
  IconListMusic,
  IconSettings,
  IconX,
} from '../../components/Icons';
import type { Project, Setlist } from '../../model/types';
import {
  booksSignal,
  buildBookProjectMap,
  chartsSignal,
  isHydratedSignal,
  openSetlist,
  openSettings,
  openTransfer,
  pdfFilesSignal,
  projectsSignal,
  selectedBookId,
  selectedProjectId,
  setlistsSignal,
  settingsSignal,
} from '../../state/appState';
import { putProject, putSetlist } from '../../storage/db';
import styles from '../LibraryView.module.css';
import type { LibraryBookSortMode, SidebarSectionKey } from './libraryConstants';
import { PALETTE, SIDEBAR_COLLAPSE_STORAGE_KEY } from './libraryConstants';
import {
  buildLibraryBookModel,
  buildLibraryPacketModel,
  getAllProjectsBadgeCount,
  getProjectChartCounts,
} from './libraryModel';

export interface LibrarySidebarProps {
  isDrawerOpen: boolean;
  onCloseDrawer: () => void;
  selectedPacketPdfId: string | null;
  onSelectPacket: (pdfId: string | null) => void;
  onBookSortModeChange: (mode: LibraryBookSortMode) => void;
  onOpenBookManager: () => void;
  onOpenDuplicateTriage: () => void;
  onRequestDeletePacket: (pdfId: string) => void;
  offlineReady: boolean;
  cachingOffline: boolean;
}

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

export function LibrarySidebar({
  isDrawerOpen,
  onCloseDrawer,
  selectedPacketPdfId,
  onSelectPacket,
  onBookSortModeChange,
  onOpenBookManager,
  onOpenDuplicateTriage,
  onRequestDeletePacket,
  offlineReady,
  cachingOffline,
}: LibrarySidebarProps) {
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

  // Inline project creator
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');

  // Inline setlist creator
  const [isCreatingSetlist, setIsCreatingSetlist] = useState(false);
  const [newSetlistName, setNewSetlistName] = useState('');

  // Signal values
  const projects = projectsSignal.value;
  const setlists = setlistsSignal.value;
  const charts = chartsSignal.value;
  const books = booksSignal.value;
  const pdfFiles = pdfFilesSignal.value;
  const isHydrated = isHydratedSignal.value;
  const currentProjectId = selectedProjectId.value;
  const currentBookId = selectedBookId.value;
  const activeInstrument = settingsSignal.value.activeInstrument;

  const { flattenedPackets, flattenedPacketIdSet, packetChartCounts, hasPermanentCharts } = useMemo(
    () => buildLibraryPacketModel(pdfFiles, charts),
    [pdfFiles, charts],
  );

  const { pdfBooks, chordBooks, visibleLibraryCharts, bookChartCounts } = useMemo(
    () => buildLibraryBookModel(books, charts, pdfFiles, activeInstrument),
    [books, charts, pdfFiles, activeInstrument],
  );

  const bookProjectMap = useMemo(() => buildBookProjectMap(books), [books]);

  const allProjectsBadgeCount = useMemo(
    () => getAllProjectsBadgeCount(visibleLibraryCharts, hasPermanentCharts, flattenedPacketIdSet),
    [visibleLibraryCharts, hasPermanentCharts, flattenedPacketIdSet],
  );

  const projectChartCounts = useMemo(
    () => getProjectChartCounts(visibleLibraryCharts, bookProjectMap),
    [visibleLibraryCharts, bookProjectMap],
  );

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

  return (
    <>
      {/* Mobile Drawer Overlay */}
      <div
        className={`${styles.drawerOverlay} ${isDrawerOpen ? styles.drawerOverlayOpen : ''}`}
        onClick={onCloseDrawer}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCloseDrawer();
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
            onClick={onCloseDrawer}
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
                  onSelectPacket(null);
                  onCloseDrawer();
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
                        onCloseDrawer();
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
                      onCloseDrawer();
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
                  onOpenBookManager();
                  onCloseDrawer();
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
                        onBookSortModeChange('page');
                        onCloseDrawer();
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
                          onSelectPacket(null);
                          onBookSortModeChange('alpha');
                          onCloseDrawer();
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
                            onSelectPacket(pdf.id);
                            onCloseDrawer();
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
                            onRequestDeletePacket(pdf.id);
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
              onOpenDuplicateTriage();
              onCloseDrawer();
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
              onCloseDrawer();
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
              onCloseDrawer();
            }}
          >
            <IconSettings size={16} className={styles.navIcon} />
            <span>Settings</span>
          </button>
        </div>
      </aside>
    </>
  );
}
