import {
  IconChevronDown,
  IconChevronRight,
  IconCircleSlash,
  IconPencil,
} from '../../components/Icons';
import styles from '../LibraryView.module.css';
import type {
  LibraryGroupRowView,
  LibraryRowView,
  LibrarySingleRowView,
  LibrarySubchartRowView,
} from './libraryRowModel';

export type LibraryRowSourceKind = 'main' | 'other';

export interface LibraryRowProps {
  view: LibraryRowView;
  sourceKind: LibraryRowSourceKind;
  onOpenChart: (chartId: string, sourceKind: LibraryRowSourceKind) => void;
  onToggleSelectChart: (chartId: string) => void;
  onToggleSelectGroup: (songId: string) => void;
  onToggleExpand: (songId: string) => void;
  onEditMetadata: (target: { songId: string; chartId: string | null }) => void;
  onMarkPageMissing: (bookPage: number) => void | Promise<void>;
  onRestoreMissingPage: (bookPage: number) => void | Promise<void>;
  onRowPointerDown: (e: PointerEvent, onLongPress: () => void) => void;
  onRowPointerMove: (e: PointerEvent) => void;
  onRowPointerUp: () => void;
  onRowPointerCancel: () => void;
  consumeSuppressedClick: () => boolean;
}

interface LibrarySingleRowProps extends Omit<LibraryRowProps, 'view'> {
  view: LibrarySingleRowView;
}

interface LibraryGroupRowProps extends Omit<LibraryRowProps, 'view'> {
  view: LibraryGroupRowView;
}

interface LibrarySubchartRowProps extends Omit<LibraryRowProps, 'view'> {
  view: LibrarySubchartRowView;
}

function getSourceClass(sourceHint: LibraryRowView['sourceHint']): string {
  if (sourceHint === 'bookPage') return styles.bookPageText;
  if (sourceHint === 'multiSourceHint') return styles.multiSourceHint;
  return styles.sourceText;
}

function LibrarySingleRow(props: LibrarySingleRowProps) {
  const { view } = props;

  return (
    <div
      className={`${styles.row} ${styles.songRow} ${view.selection.selected ? styles.rowSelected : ''} ${view.badges.missing ? styles.missingRow : styles.clickableRow}`}
      data-testid="song-row"
      onPointerDown={(e) =>
        props.onRowPointerDown(e, () => props.onToggleSelectChart(view.chartId))
      }
      onPointerMove={props.onRowPointerMove}
      onPointerUp={props.onRowPointerUp}
      onPointerCancel={props.onRowPointerCancel}
      onClick={() => {
        if (props.consumeSuppressedClick()) return;
        if (view.selection.mobileMode) {
          props.onToggleSelectChart(view.chartId);
          return;
        }
        if (!view.badges.missing) props.onOpenChart(view.chartId, props.sourceKind);
      }}
    >
      <label className={styles.checkboxCell} onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          className={styles.rowCheckbox}
          checked={view.selection.selected}
          onChange={() => props.onToggleSelectChart(view.chartId)}
          aria-label={`Select chart ${view.title}`}
        />
      </label>
      <div className={styles.titleCell}>
        <div className={styles.titleMainLine}>
          <span className={styles.disclosureSpacer} aria-hidden="true" />
          <span className={styles.songTitleText}>{view.title}</span>
          {view.badges.missing && (
            <span className={styles.missingBadge} title="Missing in scan">
              ● Missing
            </span>
          )}
          {view.badges.publicDomain && (
            <span className={styles.pdBadge} title="Public Domain (US)">
              PD
            </span>
          )}
        </div>
        {view.metaText && <span className={styles.metaText}>{view.metaText}</span>}
        {view.mobileSubText && <span className={styles.mobileMetaLine}>{view.mobileSubText}</span>}
      </div>
      <div className={styles.keyCell}>
        {view.keyText ? (
          <span className={styles.keyBadge}>{view.keyText}</span>
        ) : (
          <span className={styles.emptyDash}>—</span>
        )}
      </div>
      <div className={styles.pagesCell}>
        {view.badges.chord ? (
          <span className={styles.chordBadge}>Chords</span>
        ) : (
          <span className={styles.pagesText}>{view.pagesText}</span>
        )}
      </div>
      <div className={styles.sourceCell}>
        <span className={getSourceClass(view.sourceHint)} title={view.sourceText}>
          {view.sourceText}
        </span>
      </div>
      <div className={styles.actionCell} onClick={(e) => e.stopPropagation()}>
        {view.actions.restoreMissing.visible ? (
          <button
            type="button"
            data-testid="restore-missing-page-btn"
            className={styles.restoreMissingBtn}
            onClick={(e) => {
              e.stopPropagation();
              if (view.bookPage !== null) void props.onRestoreMissingPage(view.bookPage);
            }}
            disabled={view.actions.restoreMissing.disabled}
            title="Restore page in this PDF scan"
          >
            Restore
          </button>
        ) : (
          <>
            {view.actions.markMissing.visible && (
              <button
                type="button"
                data-testid="mark-page-missing-btn"
                className={styles.markMissingBtn}
                onClick={(e) => {
                  e.stopPropagation();
                  if (view.bookPage !== null) void props.onMarkPageMissing(view.bookPage);
                }}
                disabled={view.actions.markMissing.disabled}
                title="Mark page missing in this PDF scan"
                aria-label={`Mark page ${view.bookPage} missing in this PDF scan`}
              >
                <IconCircleSlash size={14} />
              </button>
            )}
            {view.actions.edit.visible && (
              <button
                type="button"
                data-testid="song-edit-btn"
                className={`${styles.rowEditBtn} ${styles.editMetaBtn}`}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onEditMetadata({ songId: view.songId, chartId: view.chartId });
                }}
                disabled={view.actions.edit.disabled}
                title="Edit Song & Edition"
                aria-label={`Edit metadata for ${view.title}`}
              >
                <IconPencil size={14} />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function LibraryGroupRow(props: LibraryGroupRowProps) {
  const { view } = props;

  return (
    <div
      className={`${styles.row} ${styles.parentRow} ${view.selection.selected ? styles.rowSelected : ''} ${styles.clickableRow}`}
      data-testid="song-row"
      data-song-id={view.songId}
      aria-expanded={view.selection.expanded}
      onPointerDown={(e) => props.onRowPointerDown(e, () => props.onToggleSelectGroup(view.songId))}
      onPointerMove={props.onRowPointerMove}
      onPointerUp={props.onRowPointerUp}
      onPointerCancel={props.onRowPointerCancel}
      onClick={() => {
        if (props.consumeSuppressedClick()) return;
        if (view.selection.mobileMode) {
          props.onToggleSelectGroup(view.songId);
          return;
        }
        if (view.preferredChartId !== null) {
          props.onOpenChart(view.preferredChartId, props.sourceKind);
        } else {
          props.onToggleExpand(view.songId);
        }
      }}
    >
      <label className={styles.checkboxCell} onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          className={styles.rowCheckbox}
          checked={view.selection.selected}
          ref={(el) => {
            if (el) el.indeterminate = view.selection.partiallySelected;
          }}
          onChange={() => props.onToggleSelectGroup(view.songId)}
          aria-label={`Select all editions of ${view.title}`}
        />
      </label>
      <div className={styles.titleCell}>
        <div className={styles.titleMainLine}>
          <button
            type="button"
            data-testid="song-expand-btn"
            className={styles.expandBtn}
            aria-expanded={view.selection.expanded}
            aria-label={`${view.selection.expanded ? 'Collapse' : 'Expand'} editions of ${view.title}`}
            onClick={(e) => {
              e.stopPropagation();
              props.onToggleExpand(view.songId);
            }}
          >
            {view.selection.expanded ? (
              <IconChevronDown size={14} />
            ) : (
              <IconChevronRight size={14} />
            )}
          </button>
          <span className={styles.songTitleText}>{view.title}</span>
          <span className={styles.countBadge}>({view.badges.count})</span>
          {view.badges.publicDomain && (
            <span className={styles.pdBadge} title="Public Domain (US)">
              PD
            </span>
          )}
        </div>
        {view.metaText && <span className={styles.metaText}>{view.metaText}</span>}
        {view.mobileSubText && <span className={styles.mobileMetaLine}>{view.mobileSubText}</span>}
      </div>
      <div className={styles.keyCell}>
        <span className={styles.emptyDash}>—</span>
      </div>
      <div className={styles.pagesCell}>
        <span className={styles.emptyDash}>—</span>
      </div>
      <div className={styles.sourceCell}>
        <span className={getSourceClass(view.sourceHint)} title={view.sourceText}>
          {view.sourceText}
        </span>
      </div>
      <div className={styles.actionCell} onClick={(e) => e.stopPropagation()}>
        {view.actions.edit.visible && (
          <button
            type="button"
            data-testid="song-edit-btn"
            className={`${styles.rowEditBtn} ${styles.editMetaBtn}`}
            onClick={(e) => {
              e.stopPropagation();
              props.onEditMetadata({ songId: view.songId, chartId: null });
            }}
            disabled={view.actions.edit.disabled}
            title="Edit Song Metadata"
            aria-label={`Edit metadata for ${view.title}`}
          >
            <IconPencil size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

function LibrarySubchartRow(props: LibrarySubchartRowProps) {
  const { view } = props;

  return (
    <div
      className={`${styles.row} ${styles.subRow} ${styles.chartRow} ${view.selection.selected ? styles.rowSelected : ''} ${view.badges.missing ? styles.missingRow : styles.clickableRow}`}
      data-parent-song-id={view.songId}
      onClick={() => {
        if (!view.badges.missing) props.onOpenChart(view.chartId, props.sourceKind);
      }}
    >
      <label className={styles.checkboxCell} onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          className={styles.rowCheckbox}
          checked={view.selection.selected}
          onChange={() => props.onToggleSelectChart(view.chartId)}
          aria-label={`Select edition ${view.title}`}
        />
      </label>
      <div className={styles.titleCell}>
        <span className={styles.disclosureSpacer} aria-hidden="true" />
        <span className={styles.subRowIndent} aria-hidden="true">
          ↳
        </span>
        <span className={styles.editionTitleText}>{view.title}</span>
        {view.badges.missing && (
          <span className={styles.missingBadge} title="Missing in scan">
            ● Missing
          </span>
        )}
      </div>
      <div className={styles.keyCell}>
        {view.keyText ? (
          <span className={styles.keyBadge}>{view.keyText}</span>
        ) : (
          <span className={styles.emptyDash}>—</span>
        )}
      </div>
      <div className={styles.pagesCell}>
        {view.badges.chord ? (
          <span className={styles.chordBadge}>Chords</span>
        ) : (
          <span className={styles.pagesText}>{view.pagesText}</span>
        )}
      </div>
      <div className={styles.sourceCell}>
        <span className={styles.sourceText} title={view.sourceText}>
          {view.sourceText}
        </span>
      </div>
      <div className={styles.actionCell} onClick={(e) => e.stopPropagation()}>
        {view.actions.restoreMissing.visible ? (
          <button
            type="button"
            data-testid="restore-missing-page-btn"
            className={styles.restoreMissingBtn}
            onClick={(e) => {
              e.stopPropagation();
              if (view.bookPage !== null) void props.onRestoreMissingPage(view.bookPage);
            }}
            disabled={view.actions.restoreMissing.disabled}
            title="Restore page in this PDF scan"
          >
            Restore
          </button>
        ) : (
          <>
            {view.actions.markMissing.visible && (
              <button
                type="button"
                data-testid="mark-page-missing-btn"
                className={styles.markMissingBtn}
                onClick={(e) => {
                  e.stopPropagation();
                  if (view.bookPage !== null) void props.onMarkPageMissing(view.bookPage);
                }}
                disabled={view.actions.markMissing.disabled}
                title="Mark page missing in this PDF scan"
                aria-label={`Mark page ${view.bookPage} missing in this PDF scan`}
              >
                <IconCircleSlash size={14} />
              </button>
            )}
            {view.actions.edit.visible && (
              <button
                type="button"
                data-testid="chart-edit-btn"
                className={`${styles.rowEditBtn} ${styles.editMetaBtn}`}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onEditMetadata({ songId: view.songId, chartId: view.chartId });
                }}
                disabled={view.actions.edit.disabled}
                title="Edit Edition Metadata"
                aria-label={`Edit metadata for ${view.title}`}
              >
                <IconPencil size={14} />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function LibraryRow(props: LibraryRowProps) {
  const { view } = props;
  if (view.kind === 'single') return <LibrarySingleRow {...props} view={view} />;
  if (view.kind === 'group') return <LibraryGroupRow {...props} view={view} />;
  return <LibrarySubchartRow {...props} view={view} />;
}
