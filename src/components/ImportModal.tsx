import type { TargetedDragEvent, TargetedEvent } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { startTransferTrace, type TransferTrace } from '../diagnostics/transferTrace';
import { parseIgbset } from '../engine/igbsetParser';
import { normalizeFilenameKey, normalizeTitle, stripFilenameNoise } from '../engine/titleMatch';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { InstrumentTransposition } from '../model/types';
import { pdfJsRenderer } from '../pdf/pdfJsRenderer';
import type { PdfOutlineItem } from '../pdf/types';
import {
  type ImportFakebookFromCsvResult,
  type ImportFakebookFromOutlineResult,
  importFakebookFromCsv,
  importFakebookFromOutline,
} from '../services/bookIndexService';
import {
  type BundleInspection,
  BundlePostCommitError,
  type ImportBundleResult,
  importBundle,
  inspectBundle,
} from '../services/bundleService';
import type {
  ImportIgbsetResult,
  ImportIrealResult,
  LoosePdfTranspositionChoice,
  ProjectBookDiffEntry,
  ProjectBookDiffPlan,
} from '../services/importService';
import {
  analyzeProjectBookImport,
  applyProjectBookImport,
  importIgbsetWithPdfs,
  importIrealPlaylist,
} from '../services/importService';
import { openSetlist, pdfFilesSignal, projectsSignal, songsSignal } from '../state/appState';
import {
  cancelRestoreSelection,
  productionRestoreView,
  selectRestoreBundle,
  USE_PRODUCTION_RESTORE,
} from '../state/productionRestore';
import { db, putProject } from '../storage/db';
import { withLibrary } from '../storage/libraryRepository';
import { extractFilesFromDataTransfer } from '../utils/droppedFiles';
import { isBundleCandidate, isZipBackup } from '../utils/isZipBackup';
import { createLazyComponent } from '../utils/lazyComponent';
import { isRestoreLabRequested } from '../utils/restoreLab';
import { BundleImportPreview, getBundleKindMeta } from './BundleImportPreview';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import { IconCheck, IconPencil, IconUpload, IconX } from './Icons';
import styles from './ImportModal.module.css';
import {
  asyncUnzip,
  formatDetectedBy,
  hasValidBookmarks,
  type LoadedFile,
} from './import/importUtils';
import { ProductionRestorePanel } from './ProductionRestorePanel';

const RestoreLab =
  import.meta.env.DEV ||
  import.meta.env.MODE === 'restore-qa' ||
  import.meta.env.MODE === 'restore-rollback'
    ? createLazyComponent(
        () => import('./ExperimentalRestorePanel').then((m) => m.ExperimentalRestorePanel),
        {
          registerForTestPreload: false,
          errorFallback: <p role="status">Experimental restore panel is unavailable.</p>,
        },
      )
    : null;

export interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  defaultProjectId: string | null;
  initialFiles?: File[];
  initialIrealLink?: string;
  onInitialConsumed?: () => void;
}

export function ImportModal({
  open,
  onClose,
  defaultProjectId,
  initialFiles,
  initialIrealLink,
  onInitialConsumed,
}: ImportModalProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  useEscapeKey(onClose, open && !isLoading);
  const [importProgress, setImportProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<
    | 'idle'
    | 'igbset'
    | 'project-book'
    | 'csv-fakebook'
    | 'bundle-preview'
    | 'bundle'
    | 'ireal'
    | 'production-bundle'
  >('idle');
  const [pendingBundle, setPendingBundle] = useState<{
    file: File;
    inspection: BundleInspection;
    trace?: TransferTrace;
  } | null>(null);
  const [bundleResult, setBundleResult] = useState<
    (ImportBundleResult & { filename: string }) | null
  >(null);
  const [irealLinkInput, setIrealLinkInput] = useState('');
  const [irealResult, setIrealResult] = useState<ImportIrealResult | null>(null);
  const [targetProjectId, setTargetProjectId] = useState<string>(
    defaultProjectId ?? projectsSignal.value[0]?.id ?? '',
  );

  // iGigBook state
  const [igbsetFile, setIgbsetFile] = useState<LoadedFile | null>(null);
  const [companionPdfs, setCompanionPdfs] = useState<LoadedFile[]>([]);
  const [setlistName, setSetlistName] = useState('');
  const [igbsetResult, setIgbsetResult] = useState<ImportIgbsetResult | null>(null);

  // Project Book state
  const projectBookFilesRef = useRef<LoadedFile[]>([]);
  const [projectBookPdfs, setProjectBookPdfs] = useState<LoadedFile[]>([]);
  const [diffPlan, setDiffPlan] = useState<ProjectBookDiffPlan | null>(null);
  const [entries, setEntries] = useState<ProjectBookDiffEntry[]>([]);
  const [defaultTransposition, setDefaultTransposition] = useState<
    'auto' | InstrumentTransposition
  >('auto');
  const [decisions, setDecisions] = useState<
    Record<string, 'replace' | 'separate' | 'new' | 'skip'>
  >({});
  const [applyResult, setApplyResult] = useState<{
    added: number;
    replaced: number;
    skipped: number;
  } | null>(null);
  const [outlineResult, setOutlineResult] = useState<ImportFakebookFromOutlineResult | null>(null);
  const [editingGroupNorm, setEditingGroupNorm] = useState<string | null>(null);
  const [renameGroupTitle, setRenameGroupTitle] = useState<string>('');

  // CSV Fakebook state
  const [csvFile, setCsvFile] = useState<LoadedFile | null>(null);
  const [csvCompanionPdf, setCsvCompanionPdf] = useState<LoadedFile | null>(null);
  const [csvBookTitle, setCsvBookTitle] = useState('');
  const [csvIgbBookCode, setCsvIgbBookCode] = useState('');
  const [csvWrittenFor, setCsvWrittenFor] = useState<InstrumentTransposition>('C');
  const [csvResult, setCsvResult] = useState<ImportFakebookFromCsvResult | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const companionPdfInputRef = useRef<HTMLInputElement>(null);
  const igbsetCompanionPdfInputRef = useRef<HTMLInputElement>(null);

  const activeTargetProjectId =
    targetProjectId ||
    defaultProjectId ||
    (projectsSignal.value.length > 0 ? projectsSignal.value[0].id : '');

  // Synchronize targetProjectId if defaultProjectId changes or projects signal loads
  useEffect(() => {
    if (defaultProjectId) {
      setTargetProjectId(defaultProjectId);
    } else if (!targetProjectId && projectsSignal.value.length > 0) {
      setTargetProjectId(projectsSignal.value[0].id);
    }
  }, [defaultProjectId, targetProjectId, projectsSignal.value]);

  useLayoutEffect(() => {
    if (open) return () => cancelRestoreSelection('library-import');
  }, [open]);

  // Reset state on open / close
  useEffect(() => {
    if (!open) {
      setIsDragging(false);
      setIsLoading(false);
      setImportProgress(null);
      setError(null);
      setMode('idle');
      setBundleResult(null);
      setIrealLinkInput('');
      setIrealResult(null);
      setIgbsetFile(null);
      setCompanionPdfs([]);
      setSetlistName('');
      setIgbsetResult(null);
      projectBookFilesRef.current = [];
      setProjectBookPdfs([]);
      setDiffPlan(null);
      setEntries([]);
      setDefaultTransposition('auto');
      setDecisions({});
      setApplyResult(null);
      setOutlineResult(null);
      setEditingGroupNorm(null);
      setRenameGroupTitle('');
      setCsvFile(null);
      setCsvCompanionPdf(null);
      setCsvBookTitle('');
      setCsvIgbBookCode('');
      setCsvWrittenFor('C');
      setCsvResult(null);
    }
  }, [open]);

  const analyzePdfsForProject = useCallback(
    async (
      pdfs: LoadedFile[],
      projId: string,
      defTrans: 'auto' | InstrumentTransposition = defaultTransposition,
    ) => {
      if (!projId || pdfs.length === 0) return;
      setIsLoading(true);
      setError(null);
      try {
        const plan = await analyzeProjectBookImport({
          files: pdfs,
          projectId: projId,
          defaultTransposition: defTrans,
        });
        setDiffPlan(plan);
        setEntries(plan.entries);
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
    },
    [defaultTransposition],
  );

  const handleTranspositionPillChange = async (trans: 'auto' | InstrumentTransposition) => {
    setDefaultTransposition(trans);
    const projId = activeTargetProjectId;
    if (!targetProjectId && projId) {
      setTargetProjectId(projId);
    }
    const rawFiles =
      projectBookFilesRef.current.length > 0 ? projectBookFilesRef.current : projectBookPdfs;
    if (rawFiles.length > 0 && projId) {
      await analyzePdfsForProject(rawFiles, projId, trans);
    }
  };

  const handleCommitGroupRename = (
    group: { items: Array<{ entry: ProjectBookDiffEntry; originalIndex: number }> },
    newTitle: string,
  ) => {
    const trimmed = newTitle.trim();
    if (!trimmed) {
      setEditingGroupNorm(null);
      return;
    }
    const norm = normalizeTitle(trimmed);
    const matched = songsSignal.value.find(
      (s) => s.normalizedTitle === norm || normalizeTitle(s.title) === norm,
    );
    setEntries((prev) => {
      const next = [...prev];
      for (const item of group.items) {
        next[item.originalIndex] = {
          ...next[item.originalIndex],
          cleanTitle: trimmed,
          matchedExistingSongId: matched?.id,
        };
      }
      return next;
    });
    setEditingGroupNorm(null);
  };

  const handleEntryTranspositionChange = async (
    index: number,
    newTrans: LoosePdfTranspositionChoice,
  ) => {
    const entry = entries[index];
    if (!entry) return;

    let newStatus: ProjectBookDiffEntry['status'] = entry.status;
    let matchedChartId = entry.existingChartId;

    if (newTrans === 'edition') {
      newStatus = 'new';
    } else {
      const songCharts = await withLibrary(db, 'r', ['charts'], async ({ charts }) => {
        const songId =
          entry.matchedExistingSongId ??
          (entry.existingChartId ? (await charts.get(entry.existingChartId))?.songId : undefined);
        return songId ? charts.where('songId').equals(songId).toArray() : undefined;
      });

      if (songCharts) {
        const sameTransChart = songCharts.find(
          (c) =>
            !c.bookId &&
            (!activeTargetProjectId || c.projectIds.includes(activeTargetProjectId)) &&
            (c.writtenFor ?? 'C') === newTrans &&
            c.pdfId &&
            c.pdfId !== entry.hash,
        );
        if (sameTransChart) {
          newStatus = 'updated';
          matchedChartId = sameTransChart.id;
        } else {
          newStatus = 'new';
        }
      }
    }

    setEntries((prev) => {
      const next = [...prev];
      if (next[index]) {
        next[index] = {
          ...next[index],
          transposition: newTrans,
          status: newStatus,
          existingChartId: matchedChartId,
          candidate:
            newStatus === 'updated' && matchedChartId
              ? {
                  existingChartId: matchedChartId,
                  existingTitle: next[index].existingTitle ?? next[index].cleanTitle ?? '',
                  similarity: next[index].similarity ?? 1.0,
                }
              : next[index].candidate,
        };
      }
      return next;
    });

    setDecisions((prev) => ({
      ...prev,
      [entry.hash]: newStatus === 'updated' ? 'replace' : 'new',
    }));
  };

  const summaryCounts = useMemo(() => {
    let unchanged = 0;
    let updated = 0;
    let newCount = 0;
    let stale = 0;
    for (const entry of entries) {
      if (entry.status === 'unchanged') unchanged++;
      else if (entry.status === 'stale') stale++;
      else if (entry.status === 'updated') updated++;
      else newCount++;
    }
    return { unchanged, updated, new: newCount, stale };
  }, [entries]);

  const groupedEntries = useMemo(() => {
    const groups: Array<{
      normTitle: string;
      displayTitle: string;
      hasExistingMatch: boolean;
      transpositions: string[];
      items: Array<{ entry: ProjectBookDiffEntry; originalIndex: number }>;
    }> = [];

    const map = new Map<string, (typeof groups)[0]>();

    entries.forEach((entry, idx) => {
      const cleanTitle = entry.cleanTitle || stripFilenameNoise(entry.filename);
      const norm = normalizeTitle(cleanTitle);
      let group = map.get(norm);
      if (!group) {
        group = {
          normTitle: norm,
          displayTitle: entry.existingTitle || cleanTitle,
          hasExistingMatch: Boolean(entry.matchedExistingSongId),
          transpositions: [],
          items: [],
        };
        map.set(norm, group);
        groups.push(group);
      }
      if (entry.matchedExistingSongId) {
        group.hasExistingMatch = true;
      }
      const transLabel =
        entry.transposition === 'edition' ? 'Edition' : (entry.transposition ?? 'C');
      if (!group.transpositions.includes(transLabel)) {
        group.transpositions.push(transLabel);
      }
      group.items.push({ entry, originalIndex: idx });
    });

    return groups;
  }, [entries]);

  const processFileList = useCallback(
    async (fileList: FileList | File[], options?: { fromExternalLaunch?: boolean }) => {
      setIsLoading(true);
      setError(null);
      try {
        // Fast-path manifest inspection for HipFolio .gigbundle / .json backups (never load blobs into RAM)
        const filesArr = Array.from(fileList);
        const bundleFile = filesArr.find((f) => isBundleCandidate(f));
        if (bundleFile && USE_PRODUCTION_RESTORE) {
          let isZip: boolean;
          try {
            isZip = await isZipBackup(bundleFile);
          } catch (err) {
            setError(
              err instanceof Error
                ? err.message
                : 'Could not read the selected file to verify whether it is a ZIP backup.',
            );
            setImportProgress(null);
            setIsLoading(false);
            return;
          }
          if (isZip) {
            setMode('production-bundle');
            setImportProgress(null);
            setIsLoading(false);
            await selectRestoreBundle(bundleFile, 'library-import', options?.fromExternalLaunch);
            return;
          }
        }
        cancelRestoreSelection('library-import');
        if (options?.fromExternalLaunch) setMode('idle');
        if (bundleFile) {
          const trace = startTransferTrace('import', 'library-import');
          setImportProgress('Inspecting HipFolio bundle...');
          const inspection = await inspectBundle(bundleFile, { trace });
          setPendingBundle({ file: bundleFile, inspection, trace });
          setMode('bundle-preview');
          setImportProgress(null);
          setIsLoading(false);
          return;
        }

        const extracted: LoadedFile[] = [];
        for (let i = 0; i < filesArr.length; i++) {
          const file = filesArr[i];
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
              if (
                lower.endsWith('.pdf') ||
                lower.endsWith('.igbset') ||
                lower.endsWith('.csv') ||
                lower.endsWith('.html') ||
                lower.endsWith('.htm') ||
                lower.endsWith('.ireal')
              ) {
                extracted.push({ name, bytes: ubytes, relativePath: path });
              }
            }
          } else {
            const lower = file.name.toLowerCase();
            if (
              lower.endsWith('.pdf') ||
              lower.endsWith('.igbset') ||
              lower.endsWith('.csv') ||
              lower.endsWith('.html') ||
              lower.endsWith('.htm') ||
              lower.endsWith('.ireal')
            ) {
              const relPath =
                (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
              extracted.push({ name: file.name, bytes, relativePath: relPath });
            }
          }
        }

        if (extracted.length === 0) {
          setError(
            'No valid .pdf, .gigbundle, .json, .igbset, .csv, .html, or .ireal files found in selection.',
          );
          setIsLoading(false);
          return;
        }

        const irealFiles = extracted.filter((f) => {
          const lower = f.name.toLowerCase();
          return lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.ireal');
        });
        if (irealFiles.length > 0) {
          const decoder = new TextDecoder();
          const combinedText = irealFiles.map((f) => decoder.decode(f.bytes)).join('\n');
          if (/irealb(?:ook)?:\/\//i.test(combinedText)) {
            if (options?.fromExternalLaunch) {
              setIrealLinkInput(combinedText);
              setImportProgress(null);
              setIsLoading(false);
              return;
            }
            setImportProgress('Importing chord charts...');
            const res = await importIrealPlaylist(combinedText, {
              projectId: defaultProjectId ?? null,
            });
            setIrealResult(res);
            setMode('ireal');
            setImportProgress(null);
            setIsLoading(false);
            return;
          }
          if (irealFiles.length === extracted.length) {
            setError(
              'No irealb:// or irealbook:// links found inside the selected HTML/iReal file.',
            );
            setIsLoading(false);
            return;
          }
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
          projectBookFilesRef.current = pdfs;
          setProjectBookPdfs(pdfs);

          let activeProjId = targetProjectId || activeTargetProjectId;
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

          await analyzePdfsForProject(pdfs, activeProjId, defaultTransposition);
        }
      } catch (err) {
        console.error('File parsing error:', err);
        setError(err instanceof Error ? err.message : 'Failed to read files');
        setImportProgress(null);
        setIsLoading(false);
      }
    },
    [targetProjectId, activeTargetProjectId, analyzePdfsForProject, defaultTransposition],
  );

  const handleImportIrealLink = useCallback(async () => {
    const trimmed = irealLinkInput.trim();
    if (!trimmed) return;
    setIsLoading(true);
    setError(null);
    setImportProgress('Importing chord charts...');
    try {
      const res = await importIrealPlaylist(trimmed, {
        projectId: defaultProjectId ?? null,
      });
      setIrealResult(res);
      setMode('ireal');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import chord chart link');
    } finally {
      setImportProgress(null);
      setIsLoading(false);
    }
  }, [irealLinkInput, defaultProjectId]);

  const handleDrop = useCallback(
    (e: TargetedDragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      // Extract entries synchronously before the drop event completes
      const filesPromise = extractFilesFromDataTransfer(e.dataTransfer);
      void filesPromise.then((droppedFiles) => {
        if (droppedFiles.length > 0) {
          void processFileList(droppedFiles);
        }
      });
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

  useEffect(() => {
    if (!open) return;
    if (initialFiles && initialFiles.length > 0) {
      void processFileList(initialFiles, { fromExternalLaunch: true });
      onInitialConsumed?.();
    } else if (initialIrealLink) {
      cancelRestoreSelection('library-import');
      setMode('idle');
      setIrealLinkInput(initialIrealLink);
      onInitialConsumed?.();
    }
  }, [open, initialFiles, initialIrealLink, onInitialConsumed, processFileList]);

  const existingPdfFiles = pdfFilesSignal.value;
  const productionRestore = productionRestoreView.value;
  const showProductionRestore =
    mode === 'production-bundle' ||
    (mode === 'idle' &&
      !initialFiles?.length &&
      !initialIrealLink &&
      !irealLinkInput &&
      !isLoading &&
      productionRestore.entry === 'library-import');

  const missingCompanionPdfs = useMemo(() => {
    if (mode !== 'igbset' || !igbsetFile || igbsetResult) return [];
    try {
      const igbsetText = new TextDecoder().decode(igbsetFile.bytes);
      const parsedEntries = parseIgbset(igbsetText);

      const availableKeys = new Set<string>();
      for (const pdf of companionPdfs) {
        const key = normalizeFilenameKey(pdf.name);
        if (key) availableKeys.add(key);
      }
      for (const pdf of existingPdfFiles) {
        const key = normalizeFilenameKey(pdf.filename);
        if (key) availableKeys.add(key);
        for (const alias of pdf.aliases) {
          const aliasKey = normalizeFilenameKey(alias);
          if (aliasKey) availableKeys.add(aliasKey);
        }
      }

      const missingByKey = new Map<string, string>();
      for (const entry of parsedEntries) {
        if (!entry.pdfFilename) continue;
        const key = normalizeFilenameKey(entry.pdfFilename);
        if (key && !availableKeys.has(key) && !missingByKey.has(key)) {
          missingByKey.set(key, entry.pdfFilename);
        }
      }
      return Array.from(missingByKey.values());
    } catch {
      return [];
    }
  }, [mode, igbsetFile, igbsetResult, companionPdfs, existingPdfFiles]);

  const handleIgbsetCompanionPdfChange = async (e: TargetedEvent<HTMLInputElement>) => {
    const files = e.currentTarget.files ? Array.from<File>(e.currentTarget.files) : [];
    const addedPdfs: LoadedFile[] = [];
    for (const file of files) {
      if (file.name.toLowerCase().endsWith('.pdf')) {
        const buffer = await file.arrayBuffer();
        addedPdfs.push({
          name: file.name,
          bytes: new Uint8Array(buffer),
        });
      }
    }
    if (addedPdfs.length > 0) {
      setCompanionPdfs((prev) => [...prev, ...addedPdfs]);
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
      await analyzePdfsForProject(projectBookPdfs, newProjId, defaultTransposition);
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
    const activeProjId = activeTargetProjectId;
    if (!diffPlan || !activeProjId) return;
    setIsLoading(true);
    setError(null);
    try {
      const planToApply: ProjectBookDiffPlan = {
        ...diffPlan,
        entries,
      };
      const res = await applyProjectBookImport({
        plan: planToApply,
        decisions,
        projectId: activeProjId,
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
              ? 'Import .igbset Setlist'
              : mode === 'csv-fakebook'
                ? 'Import CSV Fakebook Index'
                : mode === 'project-book'
                  ? outlineResult
                    ? 'Fakebook Bookmarks Imported'
                    : 'Import Project Book PDFs'
                  : 'Import Music'}
          </h2>
          <button type="button" className={styles.closeButton} onClick={onClose} aria-label="Close">
            <IconX size={18} />
          </button>
        </header>

        <div className={styles.body}>
          {error && (
            <div className={styles.errorBanner}>
              {error}
              <DiagnosticsPanel />
            </div>
          )}

          {showProductionRestore && (
            <ProductionRestorePanel
              entry="library-import"
              onCancelPreview={() => setMode('idle')}
              onOpenSetlist={onClose}
            />
          )}
          {mode === 'production-bundle' &&
            !productionRestore.preview &&
            !productionRestore.work && (
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => {
                  cancelRestoreSelection('library-import');
                  setMode('idle');
                }}
              >
                Browse Other Files
              </button>
            )}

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
                multiple
                data-testid="import-file-input"
                className={styles.fileInput}
                onChange={handleFileInputChange}
              />
              <input
                ref={(el) => {
                  folderInputRef.current = el;
                  if (el) {
                    el.webkitdirectory = true;
                    el.setAttribute('webkitdirectory', '');
                    el.setAttribute('directory', '');
                  }
                }}
                type="file"
                multiple
                data-testid="import-folder-input"
                className={styles.fileInput}
                onChange={handleFileInputChange}
              />
              <div className={styles.dropzoneIcon} aria-hidden="true">
                <IconUpload size={28} />
              </div>
              <h3 className={styles.dropzoneTitle} data-testid="import-modal-status">
                {isLoading && importProgress
                  ? importProgress
                  : 'Drop PDFs, .gigbundle, .igbset, .csv, .html, or .zip here'}
              </h3>
              <p className={styles.dropzoneHint}>
                {isLoading && importProgress
                  ? 'Please keep this tab open while importing...'
                  : 'Auto-detects HipFolio backups, chord-chart playlists (.html/.ireal), .igbset setlists, CSV indexes, and Project Book PDFs.'}
              </p>
              <div className={styles.dropzoneActions}>
                <button
                  type="button"
                  className={styles.browseButton}
                  disabled={isLoading}
                  onClick={() => fileInputRef.current?.click()}
                >
                  Browse Files
                </button>
                <button
                  type="button"
                  data-testid="import-folder-btn"
                  className={styles.secondaryButton}
                  disabled={isLoading}
                  onClick={() => folderInputRef.current?.click()}
                >
                  Select Folder
                </button>
              </div>
            </div>
          )}

          {mode === 'idle' && (
            <div className={styles.irealPasteBox}>
              <label htmlFor="ireal-link-input" className={styles.irealPasteLabel}>
                Paste Chord Chart Link (irealb://)
              </label>
              <div className={styles.irealPasteRow}>
                <input
                  id="ireal-link-input"
                  type="text"
                  className={styles.input}
                  data-testid="ireal-link-input"
                  placeholder="irealb://… (paste chord chart link)"
                  value={irealLinkInput}
                  disabled={isLoading}
                  onInput={(e) => setIrealLinkInput(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && irealLinkInput.trim() && !isLoading) {
                      e.preventDefault();
                      void handleImportIrealLink();
                    }
                  }}
                />
                <button
                  type="button"
                  className={styles.secondaryButton}
                  data-testid="ireal-import-btn"
                  disabled={isLoading || !irealLinkInput.trim()}
                  onClick={() => void handleImportIrealLink()}
                >
                  Import Link
                </button>
              </div>
              <p className={styles.irealPasteHint}>
                Imported as a top-level Chord Book in the sidebar
              </p>
            </div>
          )}

          {RestoreLab && mode === 'idle' && isRestoreLabRequested() && <RestoreLab />}

          {mode === 'ireal' && irealResult && (
            <div className={styles.summaryCard} data-testid="ireal-import-summary">
              <h3 className={styles.summaryTitle}>
                <IconCheck size={16} />
                Chord Charts Imported
              </h3>
              <p className={styles.irealSummaryText}>
                Imported {irealResult.songCount.toLocaleString()} chord chart
                {irealResult.songCount === 1 ? '' : 's'}
                {irealResult.bookTitles.length > 0
                  ? ` into "${irealResult.bookTitles.join(', ')}"`
                  : ''}{' '}
                ({irealResult.matchedExistingSongs.toLocaleString()} matched existing songs,{' '}
                {irealResult.newSongs.toLocaleString()} new)
              </p>
              <div className={styles.summaryStats}>
                <div className={styles.statBox}>
                  <div className={styles.statValue}>{irealResult.songCount.toLocaleString()}</div>
                  <div className={styles.statLabel}>Chord Charts</div>
                </div>
                <div className={styles.statBox}>
                  <div className={styles.statValue}>
                    {irealResult.matchedExistingSongs.toLocaleString()}
                  </div>
                  <div className={styles.statLabel}>Matched Existing</div>
                </div>
                <div className={styles.statBox}>
                  <div className={styles.statValue}>{irealResult.newSongs.toLocaleString()}</div>
                  <div className={styles.statLabel}>New Songs</div>
                </div>
              </div>
              <div className={styles.summaryActions}>
                <button type="button" className={styles.primaryButton} onClick={onClose}>
                  Done
                </button>
              </div>
            </div>
          )}

          {mode === 'bundle-preview' && pendingBundle && (
            <BundleImportPreview
              filename={pendingBundle.file.name}
              inspection={pendingBundle.inspection}
              isImporting={isLoading}
              progressMessage={importProgress ?? undefined}
              onCancel={() => {
                pendingBundle.trace?.event('preview', 'cancelled');
                setPendingBundle(null);
                setMode('idle');
                setError(null);
              }}
              onConfirm={async () => {
                setIsLoading(true);
                setError(null);
                setImportProgress('Importing bundle...');
                try {
                  const res = await importBundle(pendingBundle.file, {
                    onProgress: (message) => setImportProgress(message),
                    trace: pendingBundle.trace ?? startTransferTrace('import', 'library-import'),
                  });
                  setBundleResult({ ...res, filename: pendingBundle.file.name });
                  setPendingBundle(null);
                  setMode('bundle');
                } catch (err) {
                  if (err instanceof BundlePostCommitError) setPendingBundle(null);
                  else
                    setPendingBundle((current) =>
                      current === pendingBundle ? { ...current, trace: undefined } : current,
                    );
                  setError(
                    err instanceof BundlePostCommitError
                      ? 'The restore committed, but HipFolio could not finish checking the restored library. Review the library before attempting another restore.'
                      : err instanceof Error
                        ? err.message
                        : String(err),
                  );
                } finally {
                  setIsLoading(false);
                  setImportProgress(null);
                }
              }}
            />
          )}

          {mode === 'bundle' && bundleResult && (
            <div className={styles.summaryCard} data-testid="bundle-import-summary">
              <h3 className={styles.summaryTitle}>
                <IconCheck size={16} />
                {getBundleKindMeta(bundleResult.bundleKind).badge} Imported (
                {bundleResult.bundleLabel})
              </h3>
              <div className={styles.summaryStats}>
                <div className={styles.statBox}>
                  <div className={styles.statValue}>{bundleResult.mergedEntities}</div>
                  <div className={styles.statLabel}>Records Merged</div>
                </div>
                <div className={styles.statBox}>
                  <div className={styles.statValue}>{bundleResult.importedBlobs}</div>
                  <div className={styles.statLabel}>PDFs Imported</div>
                </div>
                <div className={styles.statBox}>
                  <div className={styles.statValue}>{bundleResult.skippedBlobs}</div>
                  <div className={styles.statLabel}>PDFs Reused</div>
                </div>
              </div>
              <div className={styles.summaryActions}>
                {bundleResult.primarySetlistId ? (
                  <>
                    <button type="button" className={styles.secondaryButton} onClick={onClose}>
                      Done
                    </button>
                    <button
                      type="button"
                      className={styles.primaryButton}
                      data-testid="bundle-open-setlist-btn"
                      onClick={() => {
                        const sid = bundleResult.primarySetlistId;
                        onClose();
                        if (sid) openSetlist(sid);
                      }}
                    >
                      Open Setlist →
                    </button>
                  </>
                ) : (
                  <button type="button" className={styles.primaryButton} onClick={onClose}>
                    Done
                  </button>
                )}
              </div>
            </div>
          )}

          {mode === 'igbset' &&
            igbsetFile &&
            (igbsetResult ? (
              <div className={styles.summaryCard}>
                <h3 className={styles.summaryTitle}>
                  <IconCheck size={16} />
                  Setlist Imported Successfully
                </h3>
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

                {missingCompanionPdfs.length > 0 && (
                  <div
                    className={styles.missingPdfCallout}
                    data-testid="igbset-missing-pdf-callout"
                  >
                    <div className={styles.missingPdfInfo}>
                      <div className={styles.missingPdfTitle}>
                        Missing companion PDF{missingCompanionPdfs.length === 1 ? '' : 's'}:{' '}
                        <strong>{missingCompanionPdfs.join(', ')}</strong>
                      </div>
                      <div className={styles.diffItemDetail}>
                        Add it now to link charts immediately, or import anyway — placeholders will
                        auto-link when you upload the PDF later.
                      </div>
                    </div>
                    <input
                      ref={igbsetCompanionPdfInputRef}
                      type="file"
                      accept=".pdf"
                      multiple
                      data-testid="igbset-companion-pdf-input"
                      className={styles.fileInput}
                      onChange={handleIgbsetCompanionPdfChange}
                    />
                    <button
                      type="button"
                      className={styles.secondaryButton}
                      style={{ minHeight: '44px' }}
                      onClick={() => igbsetCompanionPdfInputRef.current?.click()}
                    >
                      Add Companion PDF…
                    </button>
                  </div>
                )}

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
                <h3 className={styles.summaryTitle}>
                  <IconCheck size={16} />
                  Fakebook Index Imported
                </h3>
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
                    Book Code (Optional)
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
                <h3 className={styles.summaryTitle}>
                  <IconCheck size={16} />
                  Fakebook Created from PDF Bookmarks
                </h3>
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
                <h3 className={styles.summaryTitle}>
                  <IconCheck size={16} />
                  Batch Import Applied
                </h3>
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

                <div className={styles.fieldGroup}>
                  <label className={styles.fieldLabel}>Transposition</label>
                  <div
                    className={styles.pillGroup}
                    role="radiogroup"
                    aria-label="Transposition"
                    data-testid="transposition-pill-group"
                  >
                    {(
                      [
                        { id: 'auto', label: 'Auto-detect' },
                        { id: 'C', label: 'C' },
                        { id: 'Bb', label: 'Bb' },
                        { id: 'Eb', label: 'Eb' },
                        { id: 'Bass', label: 'Bass' },
                      ] as const
                    ).map(({ id, label }) => (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={defaultTransposition === id}
                        data-testid={`transposition-pill-${id}`}
                        className={`${styles.pill} ${
                          defaultTransposition === id ? styles.pillActive : ''
                        }`}
                        onClick={() => handleTranspositionPillChange(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {projectBookPdfs.length === 1 && (
                  <div className={styles.bookmarkHintBox}>
                    <span>
                      <strong>Single PDF:</strong> Sync as a chart, or use{' '}
                      <strong>Import as Fakebook (from PDF Bookmarks)</strong> below.
                    </span>
                  </div>
                )}

                {diffPlan && (
                  <>
                    <div className={styles.diffSummaryBar}>
                      <span className={`${styles.diffChip} ${styles.diffChipUnchanged}`}>
                        {summaryCounts.unchanged} Unchanged
                      </span>
                      <span className={`${styles.diffChip} ${styles.diffChipUpdated}`}>
                        {summaryCounts.updated} Updated
                      </span>
                      <span className={`${styles.diffChip} ${styles.diffChipNew}`}>
                        {summaryCounts.new} New
                      </span>
                      {summaryCounts.stale > 0 && (
                        <span className={`${styles.diffChip} ${styles.diffChipStale}`}>
                          {summaryCounts.stale} Stale
                        </span>
                      )}
                    </div>

                    <div className={styles.diffList}>
                      {groupedEntries.map((group) => (
                        <div key={group.normTitle} className={styles.stagingGroup}>
                          <div className={styles.stagingGroupHeader}>
                            {editingGroupNorm === group.normTitle ? (
                              <div className={styles.groupRenameContainer}>
                                <input
                                  type="text"
                                  className={styles.groupRenameInput}
                                  value={renameGroupTitle}
                                  aria-label="Rename song"
                                  autoFocus
                                  onInput={(e) => setRenameGroupTitle(e.currentTarget.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      handleCommitGroupRename(group, renameGroupTitle);
                                    } else if (e.key === 'Escape') {
                                      setEditingGroupNorm(null);
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  className={styles.groupRenameSaveBtn}
                                  onClick={() => handleCommitGroupRename(group, renameGroupTitle)}
                                  title="Save song title"
                                  aria-label="Save song title"
                                >
                                  <IconCheck size={14} />
                                </button>
                                <button
                                  type="button"
                                  className={styles.groupRenameCancelBtn}
                                  onClick={() => setEditingGroupNorm(null)}
                                  title="Cancel renaming"
                                  aria-label="Cancel renaming"
                                >
                                  <IconX size={14} />
                                </button>
                              </div>
                            ) : (
                              <div className={styles.stagingGroupTitleRow}>
                                <span className={styles.stagingGroupTitle}>
                                  {group.displayTitle}
                                </span>
                                <button
                                  type="button"
                                  className={styles.renameBtn}
                                  onClick={() => {
                                    setEditingGroupNorm(group.normTitle);
                                    setRenameGroupTitle(group.displayTitle);
                                  }}
                                  title="Rename song"
                                  aria-label={`Rename ${group.displayTitle}`}
                                >
                                  <IconPencil size={13} />
                                </button>
                                {group.hasExistingMatch && (
                                  <span className={styles.mergesBadge}>
                                    Merges into existing song
                                  </span>
                                )}
                              </div>
                            )}
                            <div className={styles.transChips}>
                              {group.transpositions.map((trans) => (
                                <span key={trans} className={styles.transChip}>
                                  {trans}
                                </span>
                              ))}
                            </div>
                          </div>

                          <div className={styles.stagingGroupItems}>
                            {group.items.map(({ entry, originalIndex }) => {
                              const transLabel =
                                entry.transposition === 'edition'
                                  ? 'Edition'
                                  : (entry.transposition ?? 'C');

                              const currentDecision =
                                decisions[entry.hash] ??
                                (entry.status === 'unchanged' || entry.status === 'stale'
                                  ? 'skip'
                                  : entry.status === 'updated'
                                    ? 'replace'
                                    : 'new');

                              const rowKey = `${entry.hash}-${entry.file.relativePath || entry.filename}`;

                              return (
                                <div key={rowKey} className={styles.stagingRow}>
                                  <div className={styles.stagingRowMain}>
                                    <div
                                      className={styles.stagingRowFilename}
                                      title={entry.file.relativePath || entry.filename}
                                    >
                                      {entry.file.relativePath || entry.filename}
                                    </div>
                                  </div>

                                  <div className={styles.stagingRowControls}>
                                    {(entry.detectedBy === 'folder' ||
                                      entry.detectedBy === 'filename' ||
                                      entry.detectedBy === 'pdf-text') && (
                                      <span
                                        className={styles.detectedByBadge}
                                        title={`Detected via ${formatDetectedBy(entry.detectedBy)}`}
                                      >
                                        {formatDetectedBy(entry.detectedBy)}
                                      </span>
                                    )}

                                    <select
                                      className={styles.transSelect}
                                      value={entry.transposition ?? 'C'}
                                      aria-label={`Transposition for ${entry.filename}`}
                                      onChange={(e) =>
                                        handleEntryTranspositionChange(
                                          originalIndex,
                                          e.currentTarget.value as LoosePdfTranspositionChoice,
                                        )
                                      }
                                    >
                                      <option value="C">C</option>
                                      <option value="Bb">Bb</option>
                                      <option value="Eb">Eb</option>
                                      <option value="Bass">Bass</option>
                                      <option value="edition">Separate Edition</option>
                                    </select>

                                    {entry.status === 'unchanged' ? (
                                      <span
                                        className={`${styles.diffChip} ${styles.diffChipUnchanged}`}
                                      >
                                        UNCHANGED
                                      </span>
                                    ) : entry.status === 'stale' ? (
                                      <span
                                        className={`${styles.diffChip} ${styles.diffChipStale}`}
                                      >
                                        STALE
                                      </span>
                                    ) : entry.status === 'updated' ? (
                                      <>
                                        <span
                                          className={`${styles.diffChip} ${styles.diffChipUpdated}`}
                                        >
                                          UPDATED
                                        </span>
                                        <select
                                          className={styles.actionSelect}
                                          value={currentDecision}
                                          aria-label={`Action for ${entry.filename}`}
                                          onChange={(e) => {
                                            const val = e.currentTarget.value as
                                              | 'replace'
                                              | 'separate'
                                              | 'skip';
                                            setDecisions((prev) => ({
                                              ...prev,
                                              [entry.hash]: val,
                                            }));
                                          }}
                                        >
                                          <option value="replace">Replace</option>
                                          <option value="separate">Keep Both</option>
                                          <option value="skip">Skip</option>
                                        </select>
                                      </>
                                    ) : entry.matchedExistingSongId ? (
                                      <span
                                        className={`${styles.diffChip} ${styles.diffChipMerge}`}
                                        title="Attaching new transposition to existing song"
                                      >
                                        + {transLabel}
                                      </span>
                                    ) : (
                                      <span className={`${styles.diffChip} ${styles.diffChipNew}`}>
                                        NEW
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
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
                    openSetlist(igbsetResult.setlist.id);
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
