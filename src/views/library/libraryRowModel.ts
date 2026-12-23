import { isBookPageMissingInPdf } from '../../engine/bookPageResolver';
import { resolveChartWrittenFor } from '../../engine/chartWrittenFor';
import type { Book, Chart, PdfFile } from '../../model/types';
import type { FlatRow, SongGroup } from './libraryModel';

export interface LibraryChartSourceInput {
  bookMap: ReadonlyMap<string, Book>;
  pdfMap: ReadonlyMap<string, PdfFile>;
  projectNameMap: ReadonlyMap<string, string>;
}

export interface LibraryRowModelInput extends LibraryChartSourceInput {
  selectedBook: Book | null;
  activeBookPdf: PdfFile | null;
  selectedChartIds: ReadonlySet<string>;
  expandedSongIds: ReadonlySet<string>;
  publicDomainSongIds: ReadonlySet<string>;
  mobileSelectionMode: boolean;
  multiEditionClickAction: 'expand' | 'open-preferred';
  isSavingOffset: boolean;
}

export interface LibraryRowBadgeView {
  publicDomain: boolean;
  missing: boolean;
  chord: boolean;
  count: number | null;
}

export interface LibraryRowSelectionView {
  selected: boolean;
  partiallySelected: boolean;
  expanded: boolean;
  mobileMode: boolean;
}

export interface LibraryRowActionView {
  visible: boolean;
  disabled: boolean;
}

export interface LibraryRowActionsView {
  markMissing: LibraryRowActionView;
  restoreMissing: LibraryRowActionView;
  edit: LibraryRowActionView;
}

interface LibraryRowViewBase {
  songId: string;
  chartId: string | null;
  title: string;
  metaText: string;
  mobileSubText: string;
  keyText: string;
  pagesText: string;
  sourceText: string;
  sourceHint: 'bookPage' | 'source' | 'multiSourceHint';
  badges: LibraryRowBadgeView;
  selection: LibraryRowSelectionView;
  actions: LibraryRowActionsView;
  bookPage: number | null;
}

export interface LibrarySingleRowView extends LibraryRowViewBase {
  kind: 'single';
  chartId: string;
}

export interface LibraryGroupRowView extends LibraryRowViewBase {
  kind: 'group';
  chartId: null;
  preferredChartId: string | null;
}

export interface LibrarySubchartRowView extends LibraryRowViewBase {
  kind: 'subchart';
  chartId: string;
}

export type LibraryRowView = LibrarySingleRowView | LibraryGroupRowView | LibrarySubchartRowView;

export function getChartSource(chart: Chart, ctx: LibraryChartSourceInput): string {
  if (chart.chordChart) {
    if (chart.bookId) {
      const book = ctx.bookMap.get(chart.bookId);
      if (book?.title) return book.title;
    }
    if (chart.projectIds.length > 0) {
      const names = chart.projectIds
        .map((projectId) => ctx.projectNameMap.get(projectId))
        .filter((name): name is string => Boolean(name));
      if (names.length > 0) return names.join(', ');
    }
    return chart.label || 'Chord Chart';
  }
  if (chart.bookId) {
    const book = ctx.bookMap.get(chart.bookId);
    const bookTitle = book?.title ?? 'Book';
    if (chart.label && chart.label.trim() !== bookTitle.trim()) {
      return `${bookTitle} (${chart.label})`;
    }
    return bookTitle;
  }
  const projectNames = chart.projectIds
    .map((projectId) => ctx.projectNameMap.get(projectId))
    .filter((name): name is string => Boolean(name));
  if (projectNames.length > 0) {
    const projectLabel = projectNames.join(', ');
    if (chart.label && chart.label.trim() !== projectLabel.trim()) {
      return `${projectLabel} (${chart.label})`;
    }
    return projectLabel;
  }
  if (chart.label) {
    return chart.label;
  }
  if (chart.pdfId) {
    const pdf = ctx.pdfMap.get(chart.pdfId);
    if (pdf) return pdf.filename;
  }
  return '';
}

function getSongMetaText(group: SongGroup): { composerPart: string; metaText: string } {
  const composerPart = group.song.composer
    ? `${group.song.composer}${group.song.year ? ` (${group.song.year})` : ''}`
    : group.song.year
      ? `${group.song.year}`
      : '';
  const tagPart = group.song.tags.slice(0, 2).join(' · ');
  return {
    composerPart,
    metaText: [composerPart, tagPart].filter(Boolean).join(' · '),
  };
}

function getChartKeyDisplay(chart: Chart): string {
  return chart.chordChart?.preferredKey?.display ?? chart.key?.display ?? '';
}

function isMissingInSelectedBook(chart: Chart, ctx: LibraryRowModelInput): boolean {
  return Boolean(
    !chart.chordChart &&
      ctx.selectedBook &&
      isBookPageMissingInPdf(chart.bookPage, ctx.activeBookPdf ?? undefined),
  );
}

function buildChartActions(
  chart: Chart,
  ctx: LibraryRowModelInput,
  missing: boolean,
): LibraryRowActionsView {
  const showRestore = missing && chart.bookPage !== undefined;
  const showMark =
    !showRestore && Boolean(ctx.selectedBook && ctx.activeBookPdf && chart.bookPage !== undefined);
  return {
    markMissing: { visible: showMark, disabled: ctx.isSavingOffset },
    restoreMissing: { visible: showRestore, disabled: ctx.isSavingOffset },
    edit: { visible: !showRestore, disabled: false },
  };
}

function buildSingleRow(
  row: Extract<FlatRow, { kind: 'single' }>,
  ctx: LibraryRowModelInput,
): LibrarySingleRowView {
  const { group, chart } = row;
  const { composerPart, metaText } = getSongMetaText(group);
  const bookPageLabel =
    chart.bookPage !== undefined
      ? `p. ${chart.bookPage}`
      : chart.pdfStartPage !== undefined
        ? `p. ${chart.pdfStartPage}`
        : '';
  const source = ctx.selectedBook
    ? bookPageLabel || (chart.chordChart ? 'iReal' : '—')
    : getChartSource(chart, ctx);
  const chartKeyDisplay = getChartKeyDisplay(chart);
  const mobileSubText = [
    composerPart,
    chartKeyDisplay,
    chart.chordChart ? 'Chords' : source && source !== '—' ? source : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const missing = isMissingInSelectedBook(chart, ctx);

  return {
    kind: 'single',
    songId: group.song.id,
    chartId: chart.id,
    title: group.song.title,
    metaText,
    mobileSubText,
    keyText: chartKeyDisplay,
    pagesText: chart.chordChart ? 'Chords' : `${chart.pageCount}p`,
    sourceText: source,
    sourceHint: ctx.selectedBook ? 'bookPage' : 'source',
    badges: {
      publicDomain: ctx.publicDomainSongIds.has(group.song.id),
      missing,
      chord: Boolean(chart.chordChart),
      count: null,
    },
    selection: {
      selected: ctx.selectedChartIds.has(chart.id),
      partiallySelected: false,
      expanded: false,
      mobileMode: ctx.mobileSelectionMode,
    },
    actions: buildChartActions(chart, ctx, missing),
    bookPage: chart.bookPage ?? null,
  };
}

function buildGroupRow(
  row: Extract<FlatRow, { kind: 'group' }>,
  ctx: LibraryRowModelInput,
): LibraryGroupRowView {
  const { group } = row;
  const { composerPart, metaText } = getSongMetaText(group);
  const allGroupSelected = group.charts.every((chart) => ctx.selectedChartIds.has(chart.id));
  const someGroupSelected = group.charts.some((chart) => ctx.selectedChartIds.has(chart.id));
  const preferredChart = group.charts[0];
  const openPreferred = ctx.multiEditionClickAction === 'open-preferred' && Boolean(preferredChart);
  const preferredSourceLabel = openPreferred
    ? `${getChartSource(preferredChart, ctx) || preferredChart.label || 'Edition'} · +${group.charts.length - 1}`
    : `${group.charts.length} editions`;
  const mobileSubText = [composerPart, preferredSourceLabel].filter(Boolean).join(' · ');

  return {
    kind: 'group',
    songId: group.song.id,
    chartId: null,
    preferredChartId: openPreferred ? preferredChart.id : null,
    title: group.song.title,
    metaText,
    mobileSubText,
    keyText: '',
    pagesText: '',
    sourceText: preferredSourceLabel,
    sourceHint: openPreferred ? 'source' : 'multiSourceHint',
    badges: {
      publicDomain: ctx.publicDomainSongIds.has(group.song.id),
      missing: false,
      chord: false,
      count: group.charts.length,
    },
    selection: {
      selected: allGroupSelected,
      partiallySelected: someGroupSelected && !allGroupSelected,
      expanded: ctx.expandedSongIds.has(group.song.id),
      mobileMode: ctx.mobileSelectionMode,
    },
    actions: {
      markMissing: { visible: false, disabled: ctx.isSavingOffset },
      restoreMissing: { visible: false, disabled: ctx.isSavingOffset },
      edit: { visible: true, disabled: false },
    },
    bookPage: null,
  };
}

function buildSubchartRow(
  row: Extract<FlatRow, { kind: 'subchart' }>,
  ctx: LibraryRowModelInput,
): LibrarySubchartRowView {
  const { group, chart, idx } = row;
  const chartSource = getChartSource(chart, ctx);
  const book = chart.bookId ? ctx.bookMap.get(chart.bookId) : undefined;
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
    !chart.bookId && !chart.chordChart
      ? (resolveChartWrittenFor(chart, chart.pdfId ? ctx.pdfMap.get(chart.pdfId) : undefined) ??
        'C')
      : undefined;
  const detailParts: string[] = [];
  if (chart.bookPage !== undefined) detailParts.push(`p. ${chart.bookPage}`);
  else if (ctx.selectedBook && chart.pdfStartPage !== undefined) {
    detailParts.push(`p. ${chart.pdfStartPage}`);
  }
  if (standaloneWrittenFor) detailParts.push(standaloneWrittenFor);
  if (chart.chordChart && detailParts.length === 0) detailParts.push('iReal');
  const source =
    ctx.selectedBook || editionTitle === chartSource
      ? detailParts.join(' · ') || '—'
      : standaloneWrittenFor
        ? `${chartSource} · ${standaloneWrittenFor}`
        : chartSource;
  const missing = isMissingInSelectedBook(chart, ctx);

  return {
    kind: 'subchart',
    songId: group.song.id,
    chartId: chart.id,
    title: editionTitle,
    metaText: '',
    mobileSubText: '',
    keyText: getChartKeyDisplay(chart),
    pagesText: chart.chordChart ? 'Chords' : `${chart.pageCount}p`,
    sourceText: source,
    sourceHint: 'source',
    badges: {
      publicDomain: false,
      missing,
      chord: Boolean(chart.chordChart),
      count: null,
    },
    selection: {
      selected: ctx.selectedChartIds.has(chart.id),
      partiallySelected: false,
      expanded: false,
      mobileMode: false,
    },
    actions: buildChartActions(chart, ctx, missing),
    bookPage: chart.bookPage ?? null,
  };
}

export function buildLibraryRowView(row: FlatRow, ctx: LibraryRowModelInput): LibraryRowView {
  if (row.kind === 'single') return buildSingleRow(row, ctx);
  if (row.kind === 'group') return buildGroupRow(row, ctx);
  return buildSubchartRow(row, ctx);
}
