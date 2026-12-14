import { type Unzipped, unzip } from 'fflate';
import type { TargetedDragEvent, TargetedEvent } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { InstrumentTransposition } from '../model/types';
import { pdfJsRenderer } from '../pdf/pdfJsRenderer';
import type { PdfOutlineItem } from '../pdf/types';
import {
  type ImportFakebookFromCsvResult,
  type ImportFakebookFromOutlineResult,
  importFakebookFromCsv,
  importFakebookFromOutline,
} from '../services/bookIndexService';
import type { ImportIgbsetResult, ProjectBookDiffPlan } from '../services/importService';
import {
  analyzeProjectBookImport,
  applyProjectBookImport,
  importIgbsetWithPdfs,
} from '../services/importService';
import { activeView, projectsSignal, selectedSetlistId } from '../state/appState';
import { putProject } from '../storage/db';
import styles from './ImportModal.module.css';

export interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  defaultProjectId: string | null;
}

interface LoadedFile {
  name: string;
  bytes: Uint8Array;
}

function asyncUnzip(data: Uint8Array): Promise<Unzipped> {
  return new Promise((resolve, reject) => {
    unzip(data, (err, unzipped) => {
      if (err) {
        reject(err);
      } else {
        resolve(unzipped);
      }
    });
  });
}

function hasValidBookmarks(items: PdfOutlineItem[]): boolean {
  for (const item of items) {
    if (item.pageNumber !== null && item.pageNumber >= 1 && (item.title?.trim().length ?? 0) > 0) {
      return true;
    }
    if (item.items && hasValidBookmarks(item.items)) {
      return true;
    }
  }
  return false;
}

export function ImportModal({ open, onClose, defaultProjectId }: ImportModalProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<'idle' | 'igbset' | 'project-book' | 'csv-fakebook'>('idle');
  const [targetProjectId, setTargetProjectId] = useState<string>(
    defaultProjectId ?? projectsSignal.value[0]?.id ?? '',
  );

  // iGigBook state
  const [igbsetFile, setIgbsetFile] = useState<LoadedFile | null>(null);
  const [companionPdfs, setCompanionPdfs] = useState<LoadedFile[]>([]);
  const [setlistName, setSetlistName] = useState('');
  const [igbsetResult, setIgbsetResult] = useState<ImportIgbsetResult | null>(null);

  // Project Book state
  const [projectBookPdfs, setProjectBookPdfs] = useState<LoadedFile[]>([]);
  const [diffPlan, setDiffPlan] = useState<ProjectBookDiffPlan | null>(null);
  const [decisions, setDecisions] = useState<
    Record<string, 'replace' | 'separate' | 'new' | 'skip'>
  >({});
  const [applyResult, setApplyResult] = useState<{
    added: number;
    replaced: number;
    skipped: number;
  } | null>(null);
  const [outlineResult, setOutlineResult] = useState<ImportFakebookFromOutlineResult | null>(null);

  // CSV Fakebook state
  const [csvFile, setCsvFile] = useState<LoadedFile | null>(null);
  const [csvCompanionPdf, setCsvCompanionPdf] = useState<LoadedFile | null>(null);
  const [csvBookTitle, setCsvBookTitle] = useState('');
  const [csvIgbBookCode, setCsvIgbBookCode] = useState('');
  const [csvWrittenFor, setCsvWrittenFor] = useState<InstrumentTransposition>('C');
  const [csvResult, setCsvResult] = useState<ImportFakebookFromCsvResult | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const companionPdfInputRef = useRef<HTMLInputElement>(null);

  // Synchronize targetProjectId if defaultProjectId changes
  useEffect(() => {
    if (defaultProjectId) {
      setTargetProjectId(defaultProjectId);
    } else if (!targetProjectId && projectsSignal.value.length > 0) {
      setTargetProjectId(projectsSignal.value[0].id);
    }
  }, [defaultProjectId, targetProjectId]);

  // Reset state on open / close
  useEffect(() => {
    if (!open) {
      setIsDragging(false);
      setIsLoading(false);
      setError(null);
      setMode('idle');
      setIgbsetFile(null);
      setCompanionPdfs([]);
      setSetlistName('');
      setIgbsetResult(null);
      setProjectBookPdfs([]);
      setDiffPlan(null);
      setDecisions({});
      setApplyResult(null);
      setOutlineResult(null);
      setCsvFile(null);
      setCsvCompanionPdf(null);
      setCsvBookTitle('');
      setCsvIgbBookCode('');
      setCsvWrittenFor('C');
      setCsvResult(null);
    }
  }, [open]);

  const analyzePdfsForProject = useCallback(async (pdfs: LoadedFile[], projId: string) => {
    if (!projId || pdfs.length === 0) return;
    setIsLoading(true);
    setError(null);
    try {
      const plan = await analyzeProjectBookImport({
        files: pdfs,
        projectId: projId,
      });
      setDiffPlan(plan);
      const initDecisions: Record<string, 'replace' | 'separate' | 'new' | 'skip'> = {};
      for (const entry of plan.entries) {
        if (entry.status === 'unchanged' || entry.status === 'stale') {
          initDecisions[entry.hash] = 'skip';
        } else if (entry.status === 'updated') {
          initDecisions[entry.hash] = 'replace';
        } else {
          initDecisions[entry.hash] = 'new';
        }
      }
      setDecisions(initDecisions);
    } catch (err) {
      console.error('Project book analysis error:', err);
      setError(err instanceof Error ? err.message : 'Analysis failed');
    } finally {
      setIsLoading(false);
    }
  }, []);

  const processFileList = useCallback(
    async (fileList: FileList | File[]) => {
      setIsLoading(true);
      setError(null);
      try {
        const extracted: LoadedFile[] = [];
        for (let i = 0; i < fileList.length; i++) {
          const file = fileList[i];
          const buffer = await file.arrayBuffer();
          const bytes = new Uint8Array(buffer);

          if (file.name.toLowerCase().endsWith('.zip')) {
            const unzipped = await asyncUnzip(bytes);
            for (const [path, ubytes] of Object.entries(unzipped)) {
              if (path.endsWith('/') || path.startsWith('__MACOSX') || path.includes('/.')) {
                continue;
              }
              const name = path.split('/').pop() || path;
              const lower = name.toLowerCase();
              if (lower.endsWith('.pdf') || lower.endsWith('.igbset') || lower.endsWith('.csv')) {
                extracted.push({ name, bytes: ubytes });
              }
            }
          } else {
            const lower = file.name.toLowerCase();
            if (lower.endsWith('.pdf') || lower.endsWith('.igbset') || lower.endsWith('.csv')) {
              extracted.push({ name: file.name, bytes });
            }
          }
        }

        if (extracted.length === 0) {
          setError('No valid .pdf, .igbset, or .csv files found in selection.');
          setIsLoading(false);
          return;
        }

        const csvs = extracted.filter((f) => f.name.toLowerCase().endsWith('.csv'));
        const igbsets = extracted.filter((f) => f.name.toLowerCase().endsWith('.igbset'));
        const pdfs = extracted.filter((f) => f.name.toLowerCase().endsWith('.pdf'));

        if (csvs.length > 0) {
          const mainCsv = csvs[0];
          const companion = pdfs.length > 0 ? pdfs[0] : null;
          setMode('csv-fakebook');
          setCsvFile(mainCsv);
          setCsvCompanionPdf(companion);
          const defaultTitle = companion
            ? companion.name.replace(/\.pdf$/i, '')
            : mainCsv.name.replace(/\.csv$/i, '');
          setCsvBookTitle(defaultTitle);
          setCsvIgbBookCode('');
          setCsvWrittenFor('C');
          setIsLoading(false);
        } else if (igbsets.length > 0) {
          const mainIgbset = igbsets[0];
          setMode('igbset');
          setIgbsetFile(mainIgbset);
          setCompanionPdfs(pdfs);
          setSetlistName(mainIgbset.name.replace(/\.igbset$/i, ''));
          setIsLoading(false);
        } else if (pdfs.length > 0) {
          setMode('project-book');
          setProjectBookPdfs(pdfs);

          let activeProjId = targetProjectId;
          if (!activeProjId) {
            if (projectsSignal.value.length > 0) {
              activeProjId = projectsSignal.value[0].id;
              setTargetProjectId(activeProjId);
            } else {
              const defaultProj = {
                id: crypto.randomUUID(),
                name: 'Default Project',
                color: '#38bdf8',
                updatedAt: Date.now(),
              };
              await putProject(defaultProj);
              activeProjId = defaultProj.id;
              setTargetProjectId(activeProjId);
            }
          }

          await analyzePdfsForProject(pdfs, activeProjId);
        }
      } catch (err) {
        console.error('File parsing error:', err);
        setError(err instanceof Error ? err.message : 'Failed to read files');
        setIsLoading(false);
      }
    },
    [targetProjectId, analyzePdfsForProject],
  );

  const handleDrop = useCallback(
    (e: TargetedDragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        processFileList(Array.from<File>(e.dataTransfer.files));
      }
    },
    [processFileList],
  );

  const handleDragOver = (e: TargetedDragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: TargetedDragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleFileInputChange = (e: TargetedEvent<HTMLInputElement>) => {
    const files = e.currentTarget.files ? Array.from<File>(e.currentTarget.files) : [];
    if (files.length > 0) {
      processFileList(files);
    }
    e.currentTarget.value = '';
  };

  const handleCompanionPdfChange = async (e: TargetedEvent<HTMLInputElement>) => {
    const files = e.currentTarget.files ? Array.from<File>(e.currentTarget.files) : [];
    if (files.length > 0 && files[0].name.toLowerCase().endsWith('.pdf')) {
      const buffer = await files[0].arrayBuffer();
      setCsvCompanionPdf({
        name: files[0].name,
        bytes: new Uint8Array(buffer),
      });
    }
    e.currentTarget.value = '';
  };

  const handleProjectChange = async (e: TargetedEvent<HTMLSelectElement>) => {
    const newProjId = e.currentTarget.value;
    setTargetProjectId(newProjId);
    if (mode === 'project-book' && projectBookPdfs.length > 0 && newProjId) {
      await analyzePdfsForProject(projectBookPdfs, newProjId);
    }
  };

  const handleImportIgbset = async () => {
    if (!igbsetFile) return;
    setIsLoading(true);
    setError(null);
    try {
      const igbsetText = new TextDecoder().decode(igbsetFile.bytes);
      const res = await importIgbsetWithPdfs({
        igbsetText,
        igbsetFilename: igbsetFile.name,
        pdfFiles: companionPdfs,
        projectId: targetProjectId || undefined,
        setlistName: setlistName.trim() || undefined,
      });
      setIgbsetResult(res);
    } catch (err) {
      console.error('Import .igbset error:', err);
      setError(err instanceof Error ? err.message : 'Import failed');
    } finally {
      setIsLoading(false);
    }
  };

  const handleApplyProjectBook = async () => {
    if (!diffPlan || !targetProjectId) return;
    setIsLoading(true);
    setError(null);
    try {
      const res = await applyProjectBookImport({
        plan: diffPlan,
        decisions,
        projectId: targetProjectId,
      });
      setApplyResult(res);
    } catch (err) {
      console.error('Apply project book error:', err);
      setError(err instanceof Error ? err.message : 'Import failed');
    } finally {
      setIsLoading(false);
    }
  };

  const handleImportFromBookmarks = async () => {
    if (projectBookPdfs.length !== 1) return;
    const singlePdf = projectBookPdfs[0];
    setIsLoading(true);
    setError(null);
    try {
      const handle = await pdfJsRenderer.openDocument(singlePdf.bytes);
      let outline: PdfOutlineItem[] = [];
      try {
        outline = await handle.getOutline();
      } finally {
        await handle.dispose();
      }

      if (!outline || outline.length === 0 || !hasValidBookmarks(outline)) {
        setError(
          `"${singlePdf.name}" contains no document bookmarks with page destinations. You can import it as a standard project chart instead.`,
        );
        setIsLoading(false);
        return;
      }

      const bookTitle = singlePdf.name.replace(/\.pdf$/i, '');
      const res = await importFakebookFromOutline({
        bookTitle,
        pdfBytes: singlePdf.bytes,
        pdfFilename: singlePdf.name,
        writtenFor: 'C',
        projectId: targetProjectId || undefined,
      });
      setOutlineResult(res);
    } catch (err) {
      console.error('Import bookmarks fakebook error:', err);
      setError(err instanceof Error ? err.message : 'Bookmark import failed');
    } finally {
      setIsLoading(false);
    }
  };

  const handleImportCsv = async () => {
    if (!csvFile) return;
    setIsLoading(true);
    setError(null);
    try {
      const csvText = new TextDecoder().decode(csvFile.bytes);
      const title = csvBookTitle.trim() || csvFile.name.replace(/\.csv$/i, '');
      const res = await importFakebookFromCsv({
        bookTitle: title,
        csvText,
        igbBookCode: csvIgbBookCode.trim() || undefined,
        pdfFile: csvCompanionPdf
          ? { name: csvCompanionPdf.name, bytes: csvCompanionPdf.bytes }
          : undefined,
        writtenFor: csvWrittenFor,
        projectId: targetProjectId || undefined,
      });
      setCsvResult(res);
    } catch (err) {
      console.error('Import CSV fakebook error:', err);
      setError(err instanceof Error ? err.message : 'CSV import failed');
    } finally {
      setIsLoading(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      tabIndex={-1}
    >
      <dialog className={styles.dialog} open aria-labelledby="import-dialog-title">
        <header className={styles.header}>
          <h2 id="import-dialog-title" className={styles.title}>
            {mode === 'igbset'
              ? 'Import iGigBook Setlist'
              : mode === 'csv-fakebook'
                ? 'Import CSV Fakebook Index'
                : mode === 'project-book'
                  ? outlineResult
                    ? 'Fakebook Bookmarks Imported'
                    : 'Import Project Book PDFs'
                  : 'Import Music'}
          </h2>
          <button type="button" className={styles.closeButton} onClick={onClose} aria-label="Close">
            &times;
          </button>
        </header>

        <div className={styles.body}>
          {error && <div className={styles.errorBanner}>{error}</div>}

          {mode === 'idle' && (
            <div
              className={`${styles.dropzone} ${isDragging ? styles.dropzoneDragging : ''}`}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.igbset,.zip,.csv"
                multiple
                data-testid="import-file-input"
                className={styles.fileInput}
                onChange={handleFileInputChange}
              />
              <div className={styles.dropzoneIcon}>📂</div>
              <h3 className={styles.dropzoneTitle}>
                Drop PDF files, .igbset, .csv, or .zip archive here
              </h3>
              <p className={styles.dropzoneHint}>
                HipFolio will automatically detect iGigBook setlists, CSV fakebook indexes, or batch
                sync PDFs to a Project Book.
              </p>
              <button
                type="button"
                className={styles.browseButton}
                onClick={() => fileInputRef.current?.click()}
              >
                Browse Files
              </button>
            </div>
          )}

          {mode === 'igbset' &&
            igbsetFile &&
            (igbsetResult ? (
              <div className={styles.summaryCard}>
                <h3 className={styles.summaryTitle}>✓ Setlist Imported Successfully</h3>
                <div className={styles.summaryStats}>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{igbsetResult.setlist.items.length}</div>
                    <div className={styles.statLabel}>Setlist Items</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{igbsetResult.importedPdfs}</div>
                    <div className={styles.statLabel}>PDFs Imported</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{igbsetResult.reusedPdfs}</div>
                    <div className={styles.statLabel}>PDFs Reused</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{igbsetResult.createdCharts}</div>
                    <div className={styles.statLabel}>Charts Created</div>
                  </div>
                </div>
                {igbsetResult.unmatchedEntries.length > 0 && (
                  <p className={styles.diffItemDetail}>
                    {igbsetResult.unmatchedEntries.length} unmatched entries converted to Stage
                    Placeholders.
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className={styles.fieldGroup}>
                  <label htmlFor="igbset-file-info" className={styles.fieldLabel}>
                    Selected Setlist File
                  </label>
                  <div id="igbset-file-info" className={styles.diffItemName}>
                    {igbsetFile.name} ({companionPdfs.length} companion PDF
                    {companionPdfs.length === 1 ? '' : 's'} found)
                  </div>
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor="setlist-name-input" className={styles.fieldLabel}>
                    Setlist Name
                  </label>
                  <input
                    id="setlist-name-input"
                    type="text"
                    className={styles.input}
                    value={setlistName}
                    onInput={(e) => setSetlistName(e.currentTarget.value)}
                  />
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor="target-project-select" className={styles.fieldLabel}>
                    Target Project (Optional)
                  </label>
                  <select
                    id="target-project-select"
                    className={styles.select}
                    value={targetProjectId}
                    onChange={(e) => setTargetProjectId(e.currentTarget.value)}
                  >
                    <option value="">No Project (Unassigned)</option>
                    {projectsSignal.value.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ))}

          {mode === 'csv-fakebook' &&
            csvFile &&
            (csvResult ? (
              <div className={styles.summaryCard}>
                <h3 className={styles.summaryTitle}>✓ Fakebook Index Imported</h3>
                <div className={styles.summaryStats}>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{csvResult.createdCharts}</div>
                    <div className={styles.statLabel}>Charts Created</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{csvResult.createdSongs}</div>
                    <div className={styles.statLabel}>Songs Created</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{csvResult.reusedSongs}</div>
                    <div className={styles.statLabel}>Songs Reused</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>
                      {csvResult.pdfFile ? `${csvResult.pdfFile.pageCount} pgs` : 'None'}
                    </div>
                    <div className={styles.statLabel}>PDF Scan Linked</div>
                  </div>
                </div>
                {csvResult.pdfFile ? (
                  <p className={styles.diffItemDetail}>
                    Physical scan linked: {csvResult.pdfFile.filename}
                  </p>
                ) : (
                  <p className={styles.diffItemDetail}>
                    No physical scan linked. You can link a PDF scan at any time in the Book
                    Manager.
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className={styles.fieldGroup}>
                  <label htmlFor="csv-file-info" className={styles.fieldLabel}>
                    Selected CSV Index File
                  </label>
                  <div id="csv-file-info" className={styles.diffItemName}>
                    {csvFile.name} ({Math.round(csvFile.bytes.byteLength / 1024)} KB)
                  </div>
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor="csv-book-title-input" className={styles.fieldLabel}>
                    Book Title
                  </label>
                  <input
                    id="csv-book-title-input"
                    type="text"
                    className={styles.input}
                    placeholder="e.g. The Real Book 6th Edition"
                    value={csvBookTitle}
                    onInput={(e) => setCsvBookTitle(e.currentTarget.value)}
                  />
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor="csv-igb-code-input" className={styles.fieldLabel}>
                    iGigBook Book Code (Optional)
                  </label>
                  <input
                    id="csv-igb-code-input"
                    type="text"
                    className={styles.input}
                    placeholder="e.g. rb1, jazzltd (enables index linking)"
                    value={csvIgbBookCode}
                    onInput={(e) => setCsvIgbBookCode(e.currentTarget.value)}
                  />
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor="csv-written-for-select" className={styles.fieldLabel}>
                    Instrument Transposition
                  </label>
                  <select
                    id="csv-written-for-select"
                    className={styles.select}
                    value={csvWrittenFor}
                    onChange={(e) =>
                      setCsvWrittenFor(e.currentTarget.value as InstrumentTransposition)
                    }
                  >
                    <option value="C">Concert Pitch (C)</option>
                    <option value="Bb">B♭ (Trumpet, Tenor/Soprano Sax)</option>
                    <option value="Eb">E♭ (Alto/Baritone Sax)</option>
                    <option value="Bass">Bass Clef (Trombone, Bass)</option>
                  </select>
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor="csv-target-project-select" className={styles.fieldLabel}>
                    Target Project (Optional)
                  </label>
                  <select
                    id="csv-target-project-select"
                    className={styles.select}
                    value={targetProjectId}
                    onChange={(e) => setTargetProjectId(e.currentTarget.value)}
                  >
                    <option value="">No Project (Unassigned)</option>
                    {projectsSignal.value.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className={styles.fieldGroup}>
                  <label className={styles.fieldLabel}>Physical PDF Scan (Optional)</label>
                  {csvCompanionPdf ? (
                    <div className={styles.diffItem}>
                      <div className={styles.diffItemInfo}>
                        <div className={styles.diffItemName}>{csvCompanionPdf.name}</div>
                        <div className={styles.diffItemDetail}>
                          {Math.round(csvCompanionPdf.bytes.byteLength / 1024)} KB · Linked as
                          physical scan
                        </div>
                      </div>
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        style={{ minHeight: '44px' }}
                        onClick={() => setCsvCompanionPdf(null)}
                      >
                        Remove PDF
                      </button>
                    </div>
                  ) : (
                    <div className={styles.companionPickerRow}>
                      <span className={styles.diffItemDetail}>
                        No companion PDF selected (index metadata only).
                      </span>
                      <input
                        ref={companionPdfInputRef}
                        type="file"
                        accept=".pdf"
                        className={styles.fileInput}
                        onChange={handleCompanionPdfChange}
                      />
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        style={{ minHeight: '44px' }}
                        onClick={() => companionPdfInputRef.current?.click()}
                      >
                        Attach PDF Scan
                      </button>
                    </div>
                  )}
                </div>
              </>
            ))}

          {mode === 'project-book' &&
            (outlineResult ? (
              <div className={styles.summaryCard}>
                <h3 className={styles.summaryTitle}>✓ Fakebook Created from PDF Bookmarks</h3>
                <div className={styles.summaryStats}>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{outlineResult.createdCharts}</div>
                    <div className={styles.statLabel}>Charts Created</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{outlineResult.createdSongs}</div>
                    <div className={styles.statLabel}>Songs Created</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{outlineResult.reusedSongs}</div>
                    <div className={styles.statLabel}>Songs Reused</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{outlineResult.pdfFile.pageCount}</div>
                    <div className={styles.statLabel}>Pages Indexed</div>
                  </div>
                </div>
                <p className={styles.diffItemDetail}>
                  Book "{outlineResult.book.title}" created with {outlineResult.createdCharts} chart
                  bookmarks from physical scan "{outlineResult.pdfFile.filename}".
                </p>
              </div>
            ) : applyResult ? (
              <div className={styles.summaryCard}>
                <h3 className={styles.summaryTitle}>✓ Batch Import Applied</h3>
                <div className={styles.summaryStats}>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{applyResult.added}</div>
                    <div className={styles.statLabel}>Added</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{applyResult.replaced}</div>
                    <div className={styles.statLabel}>Replaced</div>
                  </div>
                  <div className={styles.statBox}>
                    <div className={styles.statValue}>{applyResult.skipped}</div>
                    <div className={styles.statLabel}>Skipped</div>
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div className={styles.fieldGroup}>
                  <label htmlFor="projbook-target-project" className={styles.fieldLabel}>
                    Target Project
                  </label>
                  <select
                    id="projbook-target-project"
                    className={styles.select}
                    value={targetProjectId}
                    onChange={handleProjectChange}
                  >
                    {projectsSignal.value.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                {projectBookPdfs.length === 1 && (
                  <div className={styles.bookmarkHintBox}>
                    <span>
                      💡 <strong>Single PDF scan detected:</strong> Sync as a standard song chart,
                      or use <strong>Import as Fakebook (from PDF Bookmarks)</strong> below to index
                      every chapter/tune bookmark.
                    </span>
                  </div>
                )}

                {diffPlan && (
                  <>
                    <div className={styles.diffSummaryBar}>
                      <span className={`${styles.diffChip} ${styles.diffChipUnchanged}`}>
                        {diffPlan.summary.unchanged} Unchanged
                      </span>
                      <span className={`${styles.diffChip} ${styles.diffChipUpdated}`}>
                        {diffPlan.summary.updated} Updated
                      </span>
                      <span className={`${styles.diffChip} ${styles.diffChipNew}`}>
                        {diffPlan.summary.new} New
                      </span>
                      <span className={`${styles.diffChip} ${styles.diffChipStale}`}>
                        {diffPlan.summary.stale} Stale
                      </span>
                    </div>

                    <div className={styles.diffList}>
                      {diffPlan.entries.map((entry) => {
                        const currentDecision =
                          decisions[entry.hash] ??
                          (entry.status === 'unchanged' || entry.status === 'stale'
                            ? 'skip'
                            : entry.status === 'updated'
                              ? 'replace'
                              : 'new');

                        const statusBadgeClass =
                          entry.status === 'unchanged'
                            ? styles.diffChipUnchanged
                            : entry.status === 'updated'
                              ? styles.diffChipUpdated
                              : entry.status === 'new'
                                ? styles.diffChipNew
                                : styles.diffChipStale;

                        return (
                          <div key={entry.hash} className={styles.diffItem}>
                            <div className={styles.diffItemInfo}>
                              <div className={styles.diffItemName}>{entry.filename}</div>
                              <div className={styles.diffItemDetail}>
                                <span className={`${styles.diffChip} ${statusBadgeClass}`}>
                                  {entry.status}
                                </span>
                                {entry.candidate && (
                                  <span>
                                    {' '}
                                    Match: "{entry.candidate.existingTitle}" (
                                    {Math.round(entry.candidate.similarity * 100)}
                                    %)
                                  </span>
                                )}
                              </div>
                            </div>
                            <select
                              className={styles.actionSelect}
                              value={currentDecision}
                              onChange={(e) => {
                                const val = e.currentTarget.value as
                                  | 'replace'
                                  | 'separate'
                                  | 'new'
                                  | 'skip';
                                setDecisions((prev) => ({
                                  ...prev,
                                  [entry.hash]: val,
                                }));
                              }}
                            >
                              <option value="replace">Replace as newer version</option>
                              <option value="separate">Keep as separate chart</option>
                              <option value="new">Import as new Song</option>
                              <option value="skip">Skip</option>
                            </select>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </>
            ))}
        </div>

        <footer className={styles.footer}>
          {mode === 'idle' && (
            <button type="button" className={styles.secondaryButton} onClick={onClose}>
              Cancel
            </button>
          )}

          {mode === 'igbset' &&
            (igbsetResult ? (
              <>
                <button type="button" className={styles.secondaryButton} onClick={onClose}>
                  Close
                </button>
                <button
                  type="button"
                  className={styles.primaryButton}
                  style={{ minHeight: '52px' }}
                  onClick={() => {
                    selectedSetlistId.value = igbsetResult.setlist.id;
                    activeView.value = 'setlist';
                    onClose();
                  }}
                >
                  Open Setlist
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={() => setMode('idle')}
                  disabled={isLoading}
                >
                  Back
                </button>
                <button
                  type="button"
                  data-testid="import-submit-btn"
                  className={styles.primaryButton}
                  style={{ minHeight: '52px' }}
                  onClick={handleImportIgbset}
                  disabled={isLoading}
                >
                  {isLoading ? <span className={styles.spinner} /> : null}
                  Import Setlist
                </button>
              </>
            ))}

          {mode === 'csv-fakebook' &&
            (csvResult ? (
              <button
                type="button"
                className={styles.primaryButton}
                style={{ minHeight: '52px' }}
                onClick={onClose}
              >
                Done
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={() => setMode('idle')}
                  disabled={isLoading}
                >
                  Back
                </button>
                <button
                  type="button"
                  data-testid="import-submit-btn"
                  className={styles.primaryButton}
                  style={{ minHeight: '52px' }}
                  onClick={handleImportCsv}
                  disabled={isLoading}
                >
                  {isLoading ? <span className={styles.spinner} /> : null}
                  Import Fakebook Index
                </button>
              </>
            ))}

          {mode === 'project-book' &&
            (outlineResult || applyResult ? (
              <button
                type="button"
                className={styles.primaryButton}
                style={{ minHeight: '52px' }}
                onClick={onClose}
              >
                Done
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={() => setMode('idle')}
                  disabled={isLoading}
                >
                  Back
                </button>
                {projectBookPdfs.length === 1 && (
                  <button
                    type="button"
                    data-testid="import-fakebook-bookmarks-btn"
                    className={styles.secondaryButton}
                    style={{ minHeight: '52px' }}
                    onClick={handleImportFromBookmarks}
                    disabled={isLoading}
                  >
                    {isLoading ? <span className={styles.spinner} /> : null}
                    Import as Fakebook (from PDF Bookmarks)
                  </button>
                )}
                <button
                  type="button"
                  data-testid="import-submit-btn"
                  className={styles.primaryButton}
                  style={{ minHeight: '52px' }}
                  onClick={handleApplyProjectBook}
                  disabled={isLoading || !diffPlan}
                >
                  {isLoading ? <span className={styles.spinner} /> : null}
                  Apply All
                </button>
              </>
            ))}
        </footer>
      </dialog>
    </div>
  );
}
