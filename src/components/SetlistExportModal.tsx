import { useEffect, useMemo, useState } from 'preact/hooks';
import type { InstrumentTransposition, Setlist } from '../model/types';
import { exportBundle, exportCompactSetlistPacket } from '../services/bundleService';
import {
  exportSetlistPacket,
  previewSetlistExportPlan,
  type SetlistExportFormat,
  type SetlistExportResult,
  triggerBlobDownload,
} from '../services/setlistExportService';
import {
  booksSignal,
  chartsSignal,
  pdfFilesSignal,
  settingsSignal,
  songsSignal,
} from '../state/appState';
import { canShareFile, shareFile } from '../utils/fileShare';
import { IconCheck, IconDownload, IconX } from './Icons';
import styles from './SetlistExportModal.module.css';

interface SetlistExportModalProps {
  setlist: Setlist;
  onClose: () => void;
}

const INSTRUMENTS: readonly { value: InstrumentTransposition; label: string }[] = [
  { value: 'C', label: 'C' },
  { value: 'Bb', label: 'B♭' },
  { value: 'Eb', label: 'E♭' },
  { value: 'Bass', label: 'Bass' },
];

type ModalExportFormat = SetlistExportFormat | 'hipfolio-packet' | 'hipfolio-sync';

export function SetlistExportModal({ setlist, onClose }: SetlistExportModalProps) {
  const [format, setFormat] = useState<ModalExportFormat>('pdf');
  const [instrument, setInstrument] = useState<InstrumentTransposition>(
    () => settingsSignal.value.activeInstrument,
  );
  const [includeCoverToc, setIncludeCoverToc] = useState(false);
  const [includePlaceholders, setIncludePlaceholders] = useState(true);
  const [includeSectionDividers, setIncludeSectionDividers] = useState(false);
  const [respectSlotOverrides, setRespectSlotOverrides] = useState(true);

  const [isExporting, setIsExporting] = useState(false);
  const [progress, setProgress] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SetlistExportResult | null>(null);
  const [bundleExportFilename, setBundleExportFilename] = useState<string | null>(null);
  const [exportedFile, setExportedFile] = useState<{ blob: Blob; filename: string } | null>(null);
  const [copiedText, setCopiedText] = useState(false);
  const [showSourceList, setShowSourceList] = useState(false);

  const charts = chartsSignal.value;
  const songs = songsSignal.value;
  const books = booksSignal.value;
  const pdfFiles = pdfFilesSignal.value;

  const formatHornShort = (h?: InstrumentTransposition): string => {
    if (h === 'Bb') return 'B♭';
    if (h === 'Eb') return 'E♭';
    return h ?? 'C';
  };

  // Live per-horn availability counts + scannable source list for the selected horn
  const hornCounts = useMemo(() => {
    const counts: Record<InstrumentTransposition, number> = { C: 0, Bb: 0, Eb: 0, Bass: 0 };
    for (const inst of INSTRUMENTS) {
      const plan = previewSetlistExportPlan({
        setlist,
        instrument: inst.value,
        respectSlotOverrides,
        charts,
        songs,
        books,
        pdfFiles,
      });
      counts[inst.value] = plan.nativeCount;
    }
    return counts;
  }, [setlist, respectSlotOverrides, charts, songs, books, pdfFiles]);

  const activePreview = useMemo(
    () =>
      previewSetlistExportPlan({
        setlist,
        instrument,
        respectSlotOverrides,
        charts,
        songs,
        books,
        pdfFiles,
      }),
    [setlist, instrument, respectSlotOverrides, charts, songs, books, pdfFiles],
  );

  const handleCopyPlainText = async () => {
    const lines: string[] = [setlist.name, ''];
    const chartsById = new Map(charts.map((c) => [c.id, c]));
    const songsById = new Map(songsSignal.value.map((s) => [s.id, s]));
    let num = 0;

    for (const item of setlist.items) {
      if (item.kind === 'section') {
        if (lines.length > 2 && lines[lines.length - 1] !== '') lines.push('');
        lines.push(`--- ${item.title.toUpperCase()} ---`);
        continue;
      }
      num += 1;
      if (item.kind === 'placeholder') {
        const meta = [item.key?.display, item.tempo, item.note].filter(Boolean).join(' · ');
        lines.push(`${num}. ${item.title}${meta ? ` (${meta})` : ''}`);
      } else {
        const chart = chartsById.get(item.chartId);
        const song = chart ? songsById.get(chart.songId) : undefined;
        const title = song?.title ?? chart?.label ?? 'Untitled';
        const keyStr = item.targetKey?.display ?? chart?.key?.display;
        const meta = [keyStr, item.tempo, item.note].filter(Boolean).join(' · ');
        lines.push(`${num}. ${title}${meta ? ` (${meta})` : ''}`);
      }
    }

    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setError(null);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 2000);
    } catch {
      setError('Clipboard access was denied by the browser.');
    }
  };

  const stats = useMemo(() => {
    const chartMap = new Map(charts.map((c) => [c.id, c]));
    let chartCount = 0;
    let placeholderCount = 0;
    let sectionCount = 0;
    let slotOverrideCount = 0;
    let estimatedPages = 0;
    let tocLines = 0;

    for (const item of setlist.items) {
      if (item.kind === 'chart') {
        chartCount++;
        if (item.instrumentOverride) slotOverrideCount++;
        const chart = chartMap.get(item.chartId);
        const isIrealChordChart =
          chart?.chordChart?.sourceFormat === 'ireal' && Boolean(chart.chordChart.rawProgression);
        const pages = isIrealChordChart
          ? 1
          : chart?.pdfPages && chart.pdfPages.length > 0
            ? chart.pdfPages.length
            : Math.max(1, chart?.pageCount ?? 1);
        estimatedPages += pages;
        tocLines++;
      } else if (item.kind === 'placeholder') {
        placeholderCount++;
        if (includePlaceholders) {
          estimatedPages += 1;
          tocLines++;
        }
      } else if (item.kind === 'section') {
        sectionCount++;
        tocLines++;
        if (includeSectionDividers) {
          estimatedPages += 1;
        }
      }
    }

    if (includeCoverToc && estimatedPages > 0) {
      estimatedPages += Math.max(1, Math.ceil(tocLines / 32));
    }

    return {
      chartCount,
      placeholderCount,
      sectionCount,
      slotOverrideCount,
      estimatedPages,
    };
  }, [charts, setlist.items, includePlaceholders, includeSectionDividers, includeCoverToc]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isExporting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isExporting, onClose]);

  const summaryParts: string[] = [];
  if (stats.chartCount > 0) {
    summaryParts.push(`${stats.chartCount} ${stats.chartCount === 1 ? 'chart' : 'charts'}`);
  }
  if (stats.placeholderCount > 0 && includePlaceholders) {
    summaryParts.push(
      `${stats.placeholderCount} ${stats.placeholderCount === 1 ? 'placeholder' : 'placeholders'}`,
    );
  }
  if (stats.sectionCount > 0 && includeSectionDividers) {
    summaryParts.push(`${stats.sectionCount} ${stats.sectionCount === 1 ? 'divider' : 'dividers'}`);
  }
  summaryParts.push(`~${stats.estimatedPages} ${stats.estimatedPages === 1 ? 'page' : 'pages'}`);

  const handleExport = async () => {
    setError(null);
    setResult(null);
    setBundleExportFilename(null);
    setExportedFile(null);
    setIsExporting(true);
    setProgress({ current: 0, total: Math.max(1, setlist.items.length), label: 'Preparing...' });

    try {
      if (format === 'hipfolio-packet') {
        const res = await exportCompactSetlistPacket({
          setlistId: setlist.id,
          instrument,
          onProgress: (label) => setProgress({ current: 1, total: 2, label }),
        });
        const dlBlob = res.blob ?? new Blob([res.data as BlobPart], { type: res.mimeType });
        triggerBlobDownload(dlBlob, res.filename);
        setExportedFile({ blob: dlBlob, filename: res.filename });
        setBundleExportFilename(res.filename);
        return;
      }

      if (format === 'hipfolio-sync') {
        setProgress({ current: 1, total: 2, label: 'Packaging setlist sync bundle…' });
        const res = await exportBundle({
          scope: 'setlist',
          targetId: setlist.id,
          includeBlobs: false,
          asGigbundleZip: true,
        });
        const dlBlob = res.blob ?? new Blob([res.data as BlobPart], { type: res.mimeType });
        triggerBlobDownload(dlBlob, res.filename);
        setExportedFile({ blob: dlBlob, filename: res.filename });
        setBundleExportFilename(res.filename);
        return;
      }

      const exportResult = await exportSetlistPacket({
        setlist,
        format,
        instrument,
        respectSlotOverrides,
        includeCoverToc,
        includePlaceholders,
        includeSectionDividers,
        onProgress: (p) => setProgress(p),
      });

      triggerBlobDownload(exportResult.blob, exportResult.filename);
      setExportedFile({ blob: exportResult.blob, filename: exportResult.filename });
      setResult(exportResult);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to export setlist.');
    } finally {
      setIsExporting(false);
    }
  };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.current / progress.total) * 100))
      : 0;

  return (
    <div
      className={styles.backdrop}
      onClick={() => {
        if (!isExporting) onClose();
      }}
      data-testid="setlist-export-modal"
    >
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="setlist-export-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <div className={styles.headerTitleGroup}>
            <h2 id="setlist-export-title" className={styles.title}>
              Export Setlist
            </h2>
            <span className={styles.subtitle}>{setlist.name}</span>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            disabled={isExporting}
            aria-label="Close export modal"
          >
            <IconX size={16} />
          </button>
        </div>

        <div className={styles.body}>
          {/* HipFolio (.gigbundle) Formats */}
          <div className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>HipFolio (.gigbundle)</span>
            <div className={styles.segmented} role="radiogroup" aria-label="HipFolio bundle format">
              <button
                type="button"
                role="radio"
                aria-checked={format === 'hipfolio-packet'}
                className={`${styles.segmentBtn} ${format === 'hipfolio-packet' ? styles.segmentBtnActive : ''}`}
                data-testid="export-format-hipfolio-packet"
                disabled={isExporting}
                onClick={() => {
                  setFormat('hipfolio-packet');
                  setResult(null);
                  setBundleExportFilename(null);
                }}
              >
                Compact Gig Packet
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={format === 'hipfolio-sync'}
                className={`${styles.segmentBtn} ${format === 'hipfolio-sync' ? styles.segmentBtnActive : ''}`}
                data-testid="export-format-hipfolio-sync"
                disabled={isExporting}
                onClick={() => {
                  setFormat('hipfolio-sync');
                  setResult(null);
                  setBundleExportFilename(null);
                }}
              >
                Setlist Sync
              </button>
            </div>
          </div>

          {/* PDF / Other Apps Formats */}
          <div className={styles.fieldGroup}>
            <span className={styles.fieldLabel}>PDF / Other Apps</span>
            <div className={styles.segmented} role="radiogroup" aria-label="PDF export format">
              <button
                type="button"
                role="radio"
                aria-checked={format === 'pdf'}
                className={`${styles.segmentBtn} ${format === 'pdf' ? styles.segmentBtnActive : ''}`}
                data-testid="export-format-pdf"
                disabled={isExporting}
                onClick={() => {
                  setFormat('pdf');
                  setResult(null);
                  setBundleExportFilename(null);
                }}
              >
                Merged PDF
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={format === 'individual-zip'}
                className={`${styles.segmentBtn} ${format === 'individual-zip' ? styles.segmentBtnActive : ''}`}
                data-testid="export-format-individual-zip"
                disabled={isExporting}
                onClick={() => {
                  setFormat('individual-zip');
                  setResult(null);
                  setBundleExportFilename(null);
                }}
              >
                Individual PDFs (.zip)
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={format === 'floor-pdf'}
                className={`${styles.segmentBtn} ${format === 'floor-pdf' ? styles.segmentBtnActive : ''}`}
                data-testid="export-format-floor"
                disabled={isExporting}
                onClick={() => {
                  setFormat('floor-pdf');
                  setResult(null);
                  setBundleExportFilename(null);
                }}
              >
                Floor Setlist
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={format === 'igigbook-zip'}
                className={`${styles.segmentBtn} ${format === 'igigbook-zip' ? styles.segmentBtnActive : ''}`}
                data-testid="export-format-igigbook"
                disabled={isExporting}
                onClick={() => {
                  setFormat('igigbook-zip');
                  setResult(null);
                  setBundleExportFilename(null);
                }}
              >
                Merged PDF + .igbset (.zip)
              </button>
            </div>
          </div>

          {/* Instrument & Options */}
          {format === 'hipfolio-sync' ? (
            <div className={styles.summaryBar} data-testid="export-hipfolio-sync-note">
              <span>
                Lightweight metadata-only <code>.gigbundle</code> (~5 KB) for syncing this setlist
                to your other HipFolio devices that already have the books.
              </span>
            </div>
          ) : format !== 'floor-pdf' ? (
            <>
              <div className={styles.fieldGroup}>
                <span className={styles.fieldLabel}>Instrument</span>
                <div
                  className={styles.instrumentRow}
                  role="radiogroup"
                  aria-label="Export instrument"
                >
                  {INSTRUMENTS.map((opt) => {
                    const nativeCount = hornCounts[opt.value];
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={instrument === opt.value}
                        className={`${styles.instrumentBtn} ${instrument === opt.value ? styles.instrumentBtnActive : ''}`}
                        data-testid={`export-instrument-${opt.value}`}
                        disabled={isExporting}
                        onClick={() => {
                          setInstrument(opt.value);
                          setResult(null);
                        }}
                      >
                        <span>{opt.label}</span>
                        {activePreview.rows.length > 0 && (
                          <span className={styles.instrumentCount}>{nativeCount}</span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {activePreview.rows.length > 0 && (
                  <div className={styles.previewStatusRow} data-testid="export-horn-preview-status">
                    <span
                      className={
                        activePreview.fallbackCount > 0 || activePreview.missingCount > 0
                          ? styles.previewStatusWarn
                          : styles.previewStatusOk
                      }
                    >
                      {activePreview.fallbackCount === 0 && activePreview.missingCount === 0
                        ? `All ${activePreview.rows.length} charts available in ${formatHornShort(instrument)}`
                        : `${activePreview.nativeCount} of ${activePreview.rows.length} in ${formatHornShort(instrument)}${
                            activePreview.fallbackCount > 0
                              ? ` · ${activePreview.fallbackCount} fallback`
                              : ''
                          }${
                            activePreview.missingCount > 0
                              ? ` · ${activePreview.missingCount} missing`
                              : ''
                          }`}
                    </span>
                    <button
                      type="button"
                      className={styles.previewToggleBtn}
                      data-testid="export-preview-sources-toggle"
                      aria-expanded={showSourceList}
                      onClick={() => setShowSourceList((prev) => !prev)}
                    >
                      {showSourceList
                        ? 'Hide sources'
                        : `View sources (${activePreview.rows.length})`}
                    </button>
                  </div>
                )}

                {showSourceList && activePreview.rows.length > 0 && (
                  <div
                    className={styles.sourcePreviewList}
                    data-testid="export-source-preview-list"
                  >
                    {activePreview.rows.map((row) => (
                      <div key={row.itemId} className={styles.sourcePreviewRow}>
                        <span className={styles.sourcePreviewNum}>{row.orderNumber}.</span>
                        <span className={styles.sourcePreviewTitle}>{row.title}</span>
                        <span className={styles.sourcePreviewSource} title={row.sourceLabel}>
                          {row.sourceLabel}
                        </span>
                        <span
                          className={`${styles.sourcePreviewBadge} ${
                            row.status === 'fallback'
                              ? styles.sourceBadgeFallback
                              : row.status === 'missing'
                                ? styles.sourceBadgeMissing
                                : styles.sourceBadgeOk
                          }`}
                        >
                          {row.status === 'transposed-chord'
                            ? `Chords → ${formatHornShort(row.resolvedHorn)}`
                            : row.status === 'native'
                              ? formatHornShort(row.resolvedHorn)
                              : row.status === 'fallback'
                                ? `${formatHornShort(row.resolvedHorn)} fallback`
                                : 'Missing'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Options (PDF formats only; Compact Gig Packet keeps live HipFolio structure) */}
              {format !== 'hipfolio-packet' && (
                <div className={styles.fieldGroup}>
                  <span className={styles.fieldLabel}>Options</span>
                  <div className={styles.checkboxList}>
                    <label className={styles.checkboxRow}>
                      <input
                        type="checkbox"
                        className={styles.checkboxInput}
                        checked={includeCoverToc}
                        disabled={isExporting}
                        data-testid="export-opt-toc"
                        onChange={(e) => {
                          setIncludeCoverToc(e.currentTarget.checked);
                          setResult(null);
                        }}
                      />
                      <span>
                        {format === 'individual-zip'
                          ? 'Include Setlist sheet (00 - Setlist.pdf)'
                          : 'Include Table of Contents (Page 1)'}
                      </span>
                    </label>

                    {stats.placeholderCount > 0 && (
                      <label className={styles.checkboxRow}>
                        <input
                          type="checkbox"
                          className={styles.checkboxInput}
                          checked={includePlaceholders}
                          disabled={isExporting}
                          data-testid="export-opt-placeholders"
                          onChange={(e) => {
                            setIncludePlaceholders(e.currentTarget.checked);
                            setResult(null);
                          }}
                        />
                        <span>Include chartless tunes as stage cards</span>
                      </label>
                    )}

                    {format !== 'individual-zip' && stats.sectionCount > 0 && (
                      <label className={styles.checkboxRow}>
                        <input
                          type="checkbox"
                          className={styles.checkboxInput}
                          checked={includeSectionDividers}
                          disabled={isExporting}
                          data-testid="export-opt-dividers"
                          onChange={(e) => {
                            setIncludeSectionDividers(e.currentTarget.checked);
                            setResult(null);
                          }}
                        />
                        <span>Include section divider pages</span>
                      </label>
                    )}

                    {stats.slotOverrideCount > 0 && (
                      <label className={styles.checkboxRow}>
                        <input
                          type="checkbox"
                          className={styles.checkboxInput}
                          checked={respectSlotOverrides}
                          disabled={isExporting}
                          data-testid="export-opt-slot-overrides"
                          onChange={(e) => {
                            setRespectSlotOverrides(e.currentTarget.checked);
                            setResult(null);
                          }}
                        />
                        <span>Keep per-slot horn overrides</span>
                      </label>
                    )}
                  </div>
                </div>
              )}
            </>
          ) : null}

          {/* Summary Readout */}
          {format !== 'hipfolio-sync' && (
            <div className={styles.summaryBar} data-testid="export-summary">
              <span>
                {format === 'hipfolio-packet'
                  ? `Compact .gigbundle extracting only this gig's ${formatHornShort(instrument)} PDF pages + live transposable Chord Charts, sections & notes`
                  : format === 'floor-pdf'
                    ? `Bold 1-page wedge-monitor print sheet (${stats.chartCount + stats.placeholderCount} tunes, no sheet music)`
                    : format === 'igigbook-zip'
                      ? `ZIP containing merged PDF + .igbset · ${summaryParts.join(' · ')}`
                      : format === 'individual-zip'
                        ? `ZIP containing 1 numbered PDF per tune · ${summaryParts.join(' · ')}`
                        : summaryParts.join(' · ')}
              </span>
            </div>
          )}

          {/* Live Progress */}
          {isExporting && progress && (
            <div className={styles.progressBox} data-testid="export-progress">
              <div className={styles.progressHeader}>
                <span>
                  Exporting {progress.current} / {progress.total}…
                </span>
                <span className={styles.progressLabel}>{progress.label}</span>
              </div>
              <div className={styles.progressTrack}>
                <div className={styles.progressFill} style={{ width: `${progressPct}%` }} />
              </div>
            </div>
          )}

          {/* Error Banner */}
          {error && (
            <div className={styles.errorBanner} role="alert" data-testid="export-error">
              {error}
            </div>
          )}

          {/* Completion State */}
          {result && (
            <div className={styles.successBanner} data-testid="export-success">
              <IconCheck size={16} className={styles.successIcon} />
              <span>
                Downloaded {result.filename} ({result.totalPages}{' '}
                {result.totalPages === 1 ? 'page' : 'pages'})
              </span>
            </div>
          )}

          {/* Non-blocking Warnings */}
          {bundleExportFilename && (
            <div className={styles.successBox} data-testid="export-bundle-success">
              <IconCheck size={16} />
              <span>
                Downloaded <strong>{bundleExportFilename}</strong>. Drop this file onto any HipFolio
                device to preview and import.
              </span>
            </div>
          )}

          {result && result.warnings.length > 0 && (
            <div className={styles.warningBox} data-testid="export-warnings">
              <span className={styles.warningTitle}>
                Skipped or partial items ({result.warnings.length})
              </span>
              <ul className={styles.warningList}>
                {result.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className={styles.footer}>
          {result || bundleExportFilename ? (
            <>
              {exportedFile && canShareFile(exportedFile.blob, exportedFile.filename) && (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  data-testid="export-share-btn"
                  onClick={() =>
                    void shareFile(exportedFile.blob, exportedFile.filename, setlist.name)
                  }
                >
                  Share…
                </button>
              )}
              <button
                type="button"
                className={styles.primaryBtn}
                data-testid="export-done-btn"
                onClick={onClose}
              >
                Done
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={styles.secondaryBtn}
                data-testid="copy-plain-text-btn"
                onClick={() => void handleCopyPlainText()}
                disabled={isExporting || setlist.items.length === 0}
                title="Copy clean plain-text setlist for SMS, email, or chat"
              >
                {copiedText ? 'Copied Text!' : 'Copy Plain Text'}
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={onClose}
                disabled={isExporting}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                data-testid="export-confirm-btn"
                disabled={
                  isExporting ||
                  (format !== 'hipfolio-sync' &&
                    format !== 'hipfolio-packet' &&
                    stats.estimatedPages === 0)
                }
                onClick={() => void handleExport()}
              >
                <IconDownload size={15} />
                <span>
                  {isExporting
                    ? 'Exporting…'
                    : format === 'hipfolio-packet'
                      ? 'Export Gig Packet'
                      : format === 'hipfolio-sync'
                        ? 'Export Sync Bundle'
                        : format === 'igigbook-zip'
                          ? 'Export Packet'
                          : format === 'individual-zip'
                            ? 'Export ZIP'
                            : 'Export PDF'}
                </span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
