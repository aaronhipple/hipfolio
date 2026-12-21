import { useRef } from 'preact/hooks';
import { IconChevronDown, IconMenu, IconPencil, IconX } from '../../components/Icons';
import type { Project } from '../../model/types';
import styles from '../LibraryView.module.css';

export interface LibraryTopBarProps {
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  selectedTag: string | null;
  onSelectedTagChange: (tag: string | null) => void;
  availableTags: readonly string[];
  isTagPopoverOpen: boolean;
  onTagPopoverOpenChange: (open: boolean) => void;
  onToggleTagPopover: () => void;
  onOpenDrawer: () => void;
  activeProject: Project | null;
  showEditProject: boolean;
  onEditProject: (project: Project) => void;
  onOpenImport: () => void;
  cachingOffline: boolean;
}

export function LibraryTopBar({
  searchQuery,
  onSearchQueryChange,
  selectedTag,
  onSelectedTagChange,
  availableTags,
  isTagPopoverOpen,
  onTagPopoverOpenChange,
  onToggleTagPopover,
  onOpenDrawer,
  activeProject,
  showEditProject,
  onEditProject,
  onOpenImport,
  cachingOffline,
}: LibraryTopBarProps) {
  const searchInputRef = useRef<HTMLInputElement>(null);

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
          ref={searchInputRef}
          type="search"
          data-testid="library-search-input"
          className={
            searchQuery.length > 0
              ? `${styles.searchInput} ${styles.searchInputWithClear}`
              : styles.searchInput
          }
          placeholder="Search songs, composers, #tags, keys..."
          value={searchQuery}
          onInput={(e) => onSearchQueryChange(e.currentTarget.value)}
        />
        {searchQuery.length > 0 && (
          <button
            type="button"
            data-testid="clear-search-btn"
            className={styles.searchClearBtn}
            aria-label="Clear search"
            title="Clear search"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              onSearchQueryChange('');
              searchInputRef.current?.focus({ preventScroll: true });
            }}
          >
            <IconX size={16} />
          </button>
        )}
      </div>

      {showEditProject && activeProject && (
        <button
          type="button"
          className={styles.editProjectIconBtn}
          data-testid="edit-project-btn"
          onClick={() => onEditProject(activeProject)}
          title={`Edit project "${activeProject.name}"`}
          aria-label={`Edit project ${activeProject.name}`}
        >
          <IconPencil size={14} />
        </button>
      )}

      {(availableTags.length > 0 || selectedTag !== null) && (
        <div className={styles.topBarFilters}>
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
        <span aria-hidden="true" className={styles.importBtnIcon}>
          +
        </span>
        <span className={styles.importBtnLabel}>Import</span>
      </button>
    </div>
  );
}
