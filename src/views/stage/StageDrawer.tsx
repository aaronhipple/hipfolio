import type { JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { IconChevronDown, IconX } from '../../components/Icons';
import {
  matchesQueryTokens,
  normalizeSearchText,
  searchIndexedSongs,
} from '../../engine/searchIndex';
import { useDebouncedValue } from '../../hooks/useDebouncedValue';
import type { Book, Chart, InstrumentTransposition, Setlist, Song } from '../../model/types';
import { projectsSignal, searchIndexSignal } from '../../state/appState';
import styles from '../StageReaderView.module.css';

export interface StageDrawerProps {
  currentSetlist?: Setlist;
  isQueueMode?: boolean;
  itemIndex: number;
  isAudible: boolean;
  charts: Chart[];
  songs: Song[];
  books: Book[];
  activeInstrument: InstrumentTransposition;
  isChartMissingInBookPdf: (chart: Chart) => boolean;
  onJumpToSetlistItem: (targetIdx: number, chartId: string | null) => void;
  onOpenAudible: (chartId: string) => void;
  onClose: () => void;
}

export function StageDrawer({
  currentSetlist,
  isQueueMode = false,
  itemIndex,
  isAudible,
  charts,
  songs,
  books,
  activeInstrument,
  isChartMissingInBookPdf,
  onJumpToSetlistItem,
  onOpenAudible,
  onClose,
}: StageDrawerProps): JSX.Element {
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 120);
  const [showAllLibraryMatches, setShowAllLibraryMatches] = useState(false);
  const [showAllQueueItems, setShowAllQueueItems] = useState(false);
  const drawerSearchInputRef = useRef<HTMLInputElement | null>(null);

  const searchIndex = searchIndexSignal.value;
  const projects = projectsSignal.value;

  useEffect(() => {
    const timer = window.setTimeout(() => {
      drawerSearchInputRef.current?.focus();
    }, 50);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (searchQuery) {
      setShowAllLibraryMatches(false);
    }
  }, [searchQuery]);

  const { setlistMatches, libraryMatches } = useMemo(() => {
    const normQuery = normalizeSearchText(debouncedSearchQuery);
    if (!normQuery) {
      return { setlistMatches: [], libraryMatches: [] };
    }
    const queryTokens = normQuery.split(' ').filter(Boolean);
    if (queryTokens.length === 0) {
      return { setlistMatches: [], libraryMatches: [] };
    }

    const chartsById = new Map<string, Chart>(charts.map((c) => [c.id, c]));
    const songsById = new Map<string, Song>(songs.map((s) => [s.id, s]));
    const booksById = new Map(books.map((b) => [b.id, b]));
    const projectsById = new Map(projects.map((p) => [p.id, p.name]));

    const setlistResults: Array<{
      itemIndex: number;
      chart?: Chart;
      song?: Song;
      bookTitle?: string;
      title: string;
      subtitle: string;
    }> = [];

    const matchedChartIds = new Set<string>();

    if (currentSetlist) {
      currentSetlist.items.forEach((item, idx) => {
        if (item.kind === 'placeholder') {
          const itemHaystack = normalizeSearchText(`${item.title} ${item.note ?? ''}`);
          if (matchesQueryTokens(itemHaystack, queryTokens)) {
            const sub = [item.key ? `Key: ${item.key.display}` : '', item.tempo]
              .filter(Boolean)
              .join(' · ');
            setlistResults.push({
              itemIndex: idx,
              title: item.title,
              subtitle: sub,
            });
          }
        } else if (item.kind === 'chart') {
          const chart = chartsById.get(item.chartId);
          const song = chart ? songsById.get(chart.songId) : undefined;
          const book = chart?.bookId ? booksById.get(chart.bookId) : undefined;
          const baseHaystack = searchIndex.chartHaystackById.get(item.chartId) ?? '';
          const noteNorm = item.note ? normalizeSearchText(item.note) : '';
          const fullHaystack = noteNorm ? `${baseHaystack} ${noteNorm}` : baseHaystack;

          if (matchesQueryTokens(fullHaystack, queryTokens)) {
            matchedChartIds.add(item.chartId);
            const chartKey = item.targetKey ?? chart?.chordChart?.preferredKey ?? chart?.key;
            const sub = [
              chartKey ? `Key: ${chartKey.display}` : '',
              book?.title ?? chart?.label ?? '',
              item.note ?? '',
            ]
              .filter(Boolean)
              .join(' · ');
            setlistResults.push({
              itemIndex: idx,
              chart,
              song,
              bookTitle: book?.title,
              title: song?.title ?? chart?.label ?? 'Chart',
              subtitle: sub,
            });
          }
        }
      });
    }

    const activeProjectId = currentSetlist?.projectId;
    const boostProjectIds = activeProjectId ? new Set([activeProjectId]) : undefined;
    const rankedSongs = searchIndexedSongs(searchIndex, debouncedSearchQuery, {
      boostProjectIds,
      limit: 40,
    });

    const libResults: Array<{
      chart: Chart;
      song?: Song;
      bookTitle?: string;
      title: string;
      subtitle: string;
    }> = [];

    for (const match of rankedSongs) {
      const entry = searchIndex.bySongId.get(match.songId);
      if (!entry) continue;
      const song = songsById.get(match.songId);

      const eligibleCharts: Chart[] = [];
      for (const cid of entry.chartIds) {
        if (matchedChartIds.has(cid)) continue;
        const c = chartsById.get(cid);
        if (!c || isChartMissingInBookPdf(c)) continue;
        eligibleCharts.push(c);
      }
      if (eligibleCharts.length === 0) continue;

      let bestChart = eligibleCharts[0];
      let bestInProj = Boolean(
        activeProjectId &&
          (bestChart.projectIds.includes(activeProjectId) ||
            (bestChart.bookId
              ? (booksById.get(bestChart.bookId)?.projectIds.includes(activeProjectId) ?? false)
              : false)),
      );
      for (let i = 1; i < eligibleCharts.length; i++) {
        const candidate = eligibleCharts[i];
        const candInProj = Boolean(
          activeProjectId &&
            (candidate.projectIds.includes(activeProjectId) ||
              (candidate.bookId
                ? (booksById.get(candidate.bookId)?.projectIds.includes(activeProjectId) ?? false)
                : false)),
        );
        const prefersCandidate =
          (candInProj && !bestInProj) ||
          (candInProj === bestInProj &&
            candidate.writtenFor === activeInstrument &&
            bestChart.writtenFor !== activeInstrument);
        if (prefersCandidate) {
          bestChart = candidate;
          bestInProj = candInProj;
        }
      }

      const book = bestChart.bookId ? booksById.get(bestChart.bookId) : undefined;
      const projectNames = bestChart.projectIds
        .map((pid) => projectsById.get(pid))
        .filter((n): n is string => Boolean(n));
      const sourceLabel =
        book?.title ??
        (projectNames.length > 0 ? projectNames.join(', ') : (bestChart.label ?? ''));
      const bestChartKey = bestChart.chordChart?.preferredKey ?? bestChart.key;
      const baseSub = [bestChartKey ? `Key: ${bestChartKey.display}` : '', sourceLabel]
        .filter(Boolean)
        .join(' · ');

      libResults.push({
        chart: bestChart,
        song,
        bookTitle: book?.title,
        title: song?.title ?? bestChart.label ?? 'Chart',
        subtitle:
          eligibleCharts.length > 1 ? `${baseSub} · ${eligibleCharts.length} editions` : baseSub,
      });

      if (libResults.length >= 25) break;
    }

    return { setlistMatches: setlistResults, libraryMatches: libResults };
  }, [
    debouncedSearchQuery,
    searchIndex,
    currentSetlist,
    charts,
    songs,
    books,
    projects,
    isChartMissingInBookPdf,
    activeInstrument,
  ]);

  const chartsById = useMemo(() => new Map(charts.map((c) => [c.id, c])), [charts]);
  const songsById = useMemo(() => new Map(songs.map((s) => [s.id, s])), [songs]);

  return (
    <div
      className={styles.drawerOverlay}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      data-testid="setlist-drawer-backdrop"
    >
      <aside className={styles.drawer} data-testid="setlist-drawer" data-interactive="true">
        <div className={styles.drawerHeader}>
          <h2 className={styles.drawerTitle}>
            {searchQuery.trim().length > 0
              ? 'Search Setlist & Library'
              : (currentSetlist?.name ?? 'Search Setlist & Library')}
          </h2>
          <button
            type="button"
            className={styles.popoverCloseBtn}
            onClick={onClose}
            data-testid="stage-drawer-close-btn"
            aria-label="Close setlist drawer"
          >
            <IconX size={18} />
          </button>
        </div>

        {/* Quick search input across all charts and setlist */}
        <div className={styles.drawerSearchContainer}>
          <input
            ref={drawerSearchInputRef}
            type="search"
            className={styles.drawerSearchInput}
            data-testid="stage-drawer-search"
            placeholder="Search setlist or full library..."
            value={searchQuery}
            onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
          />
        </div>

        <div className={styles.drawerList}>
          {searchQuery.trim().length > 0 ? (
            <>
              {/* Matches in current setlist / queue */}
              {setlistMatches.length > 0 && (
                <>
                  <div className={styles.drawerSectionHeader}>
                    {isQueueMode ? 'In This Queue' : 'In This Setlist'}
                  </div>
                  {setlistMatches.map((match) => (
                    <button
                      key={`setlist-${match.itemIndex}`}
                      type="button"
                      className={`${styles.drawerItem} ${styles.drawerItemSetlist}`}
                      onClick={() => {
                        onJumpToSetlistItem(match.itemIndex, match.chart ? match.chart.id : null);
                        onClose();
                      }}
                    >
                      <div className={styles.drawerItemContent}>
                        <div className={styles.drawerItemTitle}>{match.title}</div>
                        {match.subtitle && (
                          <div className={styles.drawerItemSubtitle}>{match.subtitle}</div>
                        )}
                      </div>
                      <span className={styles.badgeSetlist}>
                        {isQueueMode ? 'Queue' : 'Setlist'}
                      </span>
                    </button>
                  ))}

                  {/* If there are also Full Library matches */}
                  {libraryMatches.length > 0 &&
                    (!showAllLibraryMatches ? (
                      <button
                        type="button"
                        className={styles.showMoreButton}
                        onClick={() => setShowAllLibraryMatches(true)}
                      >
                        Show {libraryMatches.length} more in Full Library
                        <IconChevronDown size={15} />
                      </button>
                    ) : (
                      <>
                        <div className={styles.drawerSectionHeader}>Full Library</div>
                        {libraryMatches.map(({ chart, title, subtitle }) => (
                          <button
                            key={`lib-${chart.id}`}
                            type="button"
                            className={`${styles.drawerItem} ${styles.drawerItemLibrary}`}
                            onClick={() => {
                              onOpenAudible(chart.id);
                              onClose();
                            }}
                          >
                            <div className={styles.drawerItemContent}>
                              <div className={styles.drawerItemTitle}>{title}</div>
                              {subtitle && (
                                <div className={styles.drawerItemSubtitle}>{subtitle}</div>
                              )}
                            </div>
                            <span className={styles.badgeLibrary}>Library</span>
                          </button>
                        ))}
                      </>
                    ))}
                </>
              )}

              {/* No matches in current setlist */}
              {setlistMatches.length === 0 && (
                <>
                  <div className={styles.drawerSectionHeader}>Full Library</div>
                  {currentSetlist && (
                    <div className={styles.searchSubNote}>
                      No matches in current {isQueueMode ? 'queue' : 'setlist'}
                    </div>
                  )}
                  {libraryMatches.length === 0 ? (
                    <div className={styles.emptyStateMessage}>No matches found</div>
                  ) : (
                    libraryMatches.map(({ chart, title, subtitle }) => (
                      <button
                        key={`lib-${chart.id}`}
                        type="button"
                        className={`${styles.drawerItem} ${styles.drawerItemLibrary}`}
                        onClick={() => {
                          onOpenAudible(chart.id);
                          onClose();
                        }}
                      >
                        <div className={styles.drawerItemContent}>
                          <div className={styles.drawerItemTitle}>{title}</div>
                          {subtitle && <div className={styles.drawerItemSubtitle}>{subtitle}</div>}
                        </div>
                        <span className={styles.badgeLibrary}>Library</span>
                      </button>
                    ))
                  )}
                </>
              )}
            </>
          ) : currentSetlist ? (
            (() => {
              const items = currentSetlist.items;
              const isWindowed = !showAllQueueItems && items.length > 150;
              const sliceStart = isWindowed
                ? Math.max(0, Math.min(items.length - 150, itemIndex - 50))
                : 0;
              const sliceEnd = isWindowed ? Math.min(items.length, sliceStart + 150) : items.length;
              const visibleItems = items.slice(sliceStart, sliceEnd);

              return (
                <>
                  {isQueueMode && <div className={styles.drawerSectionHeader}>Current Queue</div>}
                  {visibleItems.map((item, offset) => {
                    const idx = sliceStart + offset;
                    if (item.kind === 'section') {
                      return (
                        <div key={item.id} className={styles.drawerSectionHeader}>
                          — {item.title} —
                        </div>
                      );
                    }

                    const isCurrent = !isAudible && itemIndex === idx;

                    if (item.kind === 'placeholder') {
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`${styles.drawerItem} ${isCurrent ? styles.drawerItemActive : ''}`}
                          onClick={() => {
                            onJumpToSetlistItem(idx, null);
                            onClose();
                          }}
                        >
                          <div className={styles.drawerItemContent}>
                            <div className={styles.drawerItemTitle}>{item.title}</div>
                            <div className={styles.drawerItemSubtitle}>
                              {item.key ? `Key: ${item.key.display}` : ''}
                              {item.tempo ? ` · ${item.tempo}` : ''}
                            </div>
                          </div>
                          <span className={styles.badgePlaceholder}>Card</span>
                        </button>
                      );
                    }

                    const c = chartsById.get(item.chartId);
                    const s = c ? songsById.get(c.songId) : undefined;
                    const chartKey = item.targetKey ?? c?.chordChart?.preferredKey ?? c?.key;

                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`${styles.drawerItem} ${isCurrent ? styles.drawerItemActive : ''}`}
                        onClick={() => {
                          onJumpToSetlistItem(idx, item.chartId);
                          onClose();
                        }}
                      >
                        <div className={styles.drawerItemContent}>
                          <div className={styles.drawerItemTitle}>
                            {s?.title ?? c?.label ?? 'Chart'}
                          </div>
                          <div className={styles.drawerItemSubtitle}>
                            {chartKey ? `Key: ${chartKey.display}` : ''}
                            {item.note ? ` · ${item.note}` : ''}
                          </div>
                        </div>
                        {isCurrent && <span className={styles.placeholderBadge}>Now</span>}
                      </button>
                    );
                  })}
                  {isWindowed && (
                    <button
                      type="button"
                      className={styles.showMoreButton}
                      onClick={() => setShowAllQueueItems(true)}
                    >
                      Show all {items.length} items
                      <IconChevronDown size={15} />
                    </button>
                  )}
                </>
              );
            })()
          ) : (
            <div className={styles.emptyStateMessage}>
              Standalone chart mode. Search library above to jump to any tune.
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
