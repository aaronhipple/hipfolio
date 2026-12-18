import { IconChevronDown, IconMenu, IconPencil, IconX } from '../../components/Icons';
import type { Project } from '../../model/types';
import styles from '../LibraryView.module.css';
import type { LibraryChartTypeFilter } from './libraryConstants';
import type { LibraryScopeMode } from './libraryGrouping';

export interface LibraryTopBarProps {
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  selectedTag: string | null;
  onSelectedTagChange: (tag: string | null) => void;
  scopeMode: LibraryScopeMode;
  onScopeModeChange: (mode: LibraryScopeMode) => void;
  chartTypeFilter: LibraryChartTypeFilter;
  onChartTypeFilterChange: (filter: LibraryChartTypeFilter) => void;
  availableTags: readonly string[];
  isTagPopoverOpen: boolean;
  onTagPopoverOpenChange: (open: boolean) => void;
  onToggleTagPopover: () => void;
  onOpenDrawer: () => void;
  activeProject: Project | null;
  showScopeToggle: boolean;
  onEditProject: (project: Project) => void;
  showChartTypeFilter: boolean;
  onOpenImport: () => void;
  cachingOffline: boolean;
}

export function LibraryTopBar({
  searchQuery,
  onSearchQueryChange,
  selectedTag,
  onSelectedTagChange,
  scopeMode,
  onScopeModeChange,
  chartTypeFilter,
  onChartTypeFilterChange,
  availableTags,
  isTagPopoverOpen,
  onTagPopoverOpenChange,
  onToggleTagPopover,
  onOpenDrawer,
  activeProject,
  showScopeToggle,
  onEditProject,
  showChartTypeFilter,
  onOpenImport,
  cachingOffline,
}: LibraryTopBarProps) {
  return (
    <div className={styles.topBar}>
      <button
        type="button"
        className={styles.menuBtn}
        onClick={onOpenDrawer}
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
          onInput={(e) => onSearchQueryChange(e.currentTarget.value)}
        />
      </div>

      {showScopeToggle && (
        <div className={styles.scopeToggleGroup}>
          <div className={styles.scopeToggle}>
            <button
              type="button"
              className={`${styles.scopeBtn} ${scopeMode === 'project' ? styles.scopeBtnActive : ''}`}
              onClick={() => onScopeModeChange('project')}
            >
              This Project
            </button>
            <button
              type="button"
              className={`${styles.scopeBtn} ${scopeMode === 'all' ? styles.scopeBtnActive : ''}`}
              onClick={() => onScopeModeChange('all')}
            >
              All Projects
            </button>
          </div>
          {(() => {
            const activeProj = activeProject;
            if (!activeProj) return null;
            return (
              <button
                type="button"
                className={styles.editProjectIconBtn}
                data-testid="edit-project-btn"
                onClick={() => onEditProject(activeProj)}
                title={`Edit project "${activeProj.name}"`}
                aria-label={`Edit project ${activeProj.name}`}
              >
                <IconPencil size={14} />
              </button>
            );
          })()}
        </div>
      )}

      {(availableTags.length > 0 || selectedTag !== null || showChartTypeFilter) && (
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
                  onClick={onToggleTagPopover}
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
                      onSelectedTagChange(null);
                      onTagPopoverOpenChange(false);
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
                    onClick={() => onTagPopoverOpenChange(false)}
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
                        onSelectedTagChange(null);
                        onTagPopoverOpenChange(false);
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
                          onSelectedTagChange(selectedTag === tag ? null : tag);
                          onTagPopoverOpenChange(false);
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

          {showChartTypeFilter && (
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
                    onClick={() => onChartTypeFilterChange(id)}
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
        onClick={onOpenImport}
        aria-label="Import"
        title="Import PDFs, Chord Charts, or Bundles"
      >
        <span aria-hidden="true">+</span>
        <span className={styles.importBtnLabel}> Import</span>
      </button>
    </div>
  );
}
