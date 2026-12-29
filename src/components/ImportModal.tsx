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
  ProjectBookDecision,
  ProjectBookDiffEntry,
  ProjectBookDiffPlan,
} from '../services/importService';
import {
  analyzeProjectBookImport,
  applyProjectBookImport,
  importIgbsetWithPdfs,
  importIrealPlaylist,
} from '../services/importService';
import {
  openSetlist,
  pdfFilesSignal,
  projectsSignal,
  runWithLibraryImportWrite,
  songsSignal,
} from '../state/appState';
import {
  cancelRestoreSelection,
  productionRestoreView,
  selectRestoreBundle,
  USE_PRODUCTION_RESTORE,
} from '../state/productionRestore';
import { extractFilesFromDataTransfer } from '../utils/droppedFiles';
import { isBundleCandidate, isZipBackup } from '../utils/isZipBackup';
import { createLazyComponent } from '../utils/lazyComponent';
import { isRestoreLabRequested } from '../utils/restoreLab';
import { BundleImportPreview } from './BundleImportPreview';
import { BundleImportReceipt } from './BundleImportReceipt';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import { IconCheck, IconPencil, IconUpload, IconX } from './Icons';
import styles from './ImportModal.module.css';
import {
  asyncUnzip,
  formatDetectedBy,
  hasValidBookmarks,
  type LoadedFile,
} from './import/importUtils';
import {
  applyPdfPreviewOverrides,
  type PdfPreviewOverride,
  pdfDecisionKey,
  pdfPreviewEntryKey,
  retainPdfDecisions,
} from './import/pdfPreviewOverrides';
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

type ImportAction = 'igbset' | 'csv' | 'project-book' | 'bookmarks';
type DefaultTransposition = 'auto' | InstrumentTransposition;

interface PdfReview {
  projectId: string;
  defaultTransposition: DefaultTransposition;
  baseEntries: ProjectBookDiffEntry[];
  entries: ProjectBookDiffEntry[];
}

const noEntries: ProjectBookDiffEntry[] = [];

export interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  defaultProjectId: string | null;
  initialFiles?: File[];
  initialIrealLink?: string;
  /** Return false if the queued payload is no longer ready to hand off. */
  onInitialConsumed?: () => boolean | undefined;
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
  const [busyAction, setBusyAction] = useState<ImportAction | null>(null);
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
  const projects = projectsSignal.value;
  const [targetProjectId, setTargetProjectId] = useState('');
  const targetProject = projects.find((project) => project.id === targetProjectId);
  const selectedProjectId = targetProject?.id;
  const wasOpen = useRef(false);
  const fileRequest = useRef(0);
  const sessionOpen = useRef(false);
  const writeInFlight = useRef(false);
  const companionReadInFlight = useRef(false);
  const [readingCompanion, setReadingCompanion] = useState(false);
  const consumedInitialFiles = useRef<File[] | undefined>(undefined);
  const consumedInitialLink = useRef<string | undefined>(undefined);

  // iGigBook state
  const [igbsetFile, setIgbsetFile] = useState<LoadedFile | null>(null);
  const [companionPdfs, setCompanionPdfs] = useState<LoadedFile[]>([]);
  const [setlistName, setSetlistName] = useState('');
  const [igbsetResult, setIgbsetResult] = useState<ImportIgbsetResult | null>(null);
  const [igbsetProjectId, setIgbsetProjectId] = useState<string | null>(null);
  const setlistProjectId = igbsetProjectId ?? defaultProjectId ?? projects[0]?.id ?? '';

  // Project Book state
  const [projectBookPdfs, setProjectBookPdfs] = useState<LoadedFile[]>([]);
  const [review, setReview] = useState<PdfReview | null>(null);
  const [reviewPending, setReviewPending] = useState(false);
  const reviewRequest = useRef(0);
  const previewOverrides = useRef(new Map<string, PdfPreviewOverride>());
  const [defaultTransposition, setDefaultTransposition] = useState<DefaultTransposition>('auto');
  const [decisions, setDecisions] = useState<Record<string, ProjectBookDecision>>({});
  const currentReview =
    review?.projectId === selectedProjectId && review?.defaultTransposition === defaultTransposition
      ? review
      : null;
  const entries = currentReview?.entries ?? noEntries;
  const [applyResult, setApplyResult] = useState<{
    added: number;
    replaced: number;
    skipped: number;
    unresolved: number;
    projectName: string;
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

  const resetPdfPreview = useCallback(() => {
    reviewRequest.current++;
    previewOverrides.current = new Map();
    setProjectBookPdfs([]);
    setReview(null);
    setReviewPending(false);
    setDecisions({});
    setApplyResult(null);
    setOutlineResult(null);
    setEditingGroupNorm(null);
    setRenameGroupTitle('');
  }, []);

  useLayoutEffect(() => {
    if (open && !wasOpen.current) setTargetProjectId(defaultProjectId ?? '');
    wasOpen.current = open;
  }, [open, defaultProjectId]);

  const invalidateDraft = useCallback(() => {
    fileRequest.current++;
    reviewRequest.current++;
    companionReadInFlight.current = false;
  }, []);

  useLayoutEffect(() => {
    sessionOpen.current = open;
    if (open) {
      return () => {
        sessionOpen.current = false;
        writeInFlight.current = false;
        invalidateDraft();
        cancelRestoreSelection('library-import');
      };
    }
  }, [open, invalidateDraft]);

  // Reset state on close, before any pending preview can be shown on reopen.
  useLayoutEffect(() => {
    if (!open) {
      setIsDragging(false);
      setIsLoading(false);
      setBusyAction(null);
      setImportProgress(null);
      setError(null);
      setMode('idle');
      setReadingCompanion(false);
      setPendingBundle(null);
      setBundleResult(null);
      setIrealLinkInput('');
      setIrealResult(null);
      setIgbsetFile(null);
      setCompanionPdfs([]);
      setSetlistName('');
      setIgbsetResult(null);
      setIgbsetProjectId(null);
      setDefaultTransposition('auto');
      consumedInitialFiles.current = undefined;
      consumedInitialLink.current = undefined;
      resetPdfPreview();
      setCsvFile(null);
      setCsvCompanionPdf(null);
      setCsvBookTitle('');
      setCsvIgbBookCode('');
      setCsvWrittenFor('C');
      setCsvResult(null);
    }
  }, [open, resetPdfPreview]);

  useLayoutEffect(() => {
    setDecisions({});
  }, [selectedProjectId]);

  useLayoutEffect(() => {
    const request = ++reviewRequest.current;
    setReview(null);
    if (!open || !selectedProjectId || projectBookPdfs.length === 0) {
      setReviewPending(false);
      setEditingGroupNorm(null);
      return;
    }

    const projectId = selectedProjectId;
    setReviewPending(true);
    setError(null);
    void (async () => {
      try {
        const plan = await analyzeProjectBookImport({
          files: projectBookPdfs,
          projectId,
          defaultTransposition,
        });
        if (request !== reviewRequest.current) return;
        const entries = await applyPdfPreviewOverrides(
          plan.entries,
          previewOverrides.current,
          projectId,
          songsSignal.value,
        );
        if (request === reviewRequest.current) {
          setDecisions((previous) => retainPdfDecisions(previous, entries, projectId));
          setReview({ projectId, defaultTransposition, baseEntries: plan.entries, entries });
        }
      } catch (err) {
        if (request === reviewRequest.current) {
          console.error('Project book analysis error:', err);
          setError(err instanceof Error ? err.message : 'Analysis failed');
        }
      } finally {
        if (request === reviewRequest.current) setReviewPending(false);
      }
    })();
    return () => {
      reviewRequest.current++;
    };
  }, [open, selectedProjectId, projectBookPdfs, defaultTransposition]);

  const updatePreviewEntries = async (
    affectedEntries: ProjectBookDiffEntry[],
    override: PdfPreviewOverride,
  ) => {
    if (!currentReview || reviewPending || isLoading || writeInFlight.current) return;
    const request = ++reviewRequest.current;
    setReviewPending(true);
    setError(null);
    try {
      const overrides = new Map(previewOverrides.current);
      for (const entry of affectedEntries) {
        const key = pdfPreviewEntryKey(entry);
        overrides.set(key, { ...overrides.get(key), ...override });
      }
      const updatedEntries = await applyPdfPreviewOverrides(
        currentReview.baseEntries,
        overrides,
        currentReview.projectId,
        songsSignal.value,
      );
      if (request !== reviewRequest.current) return;
      previewOverrides.current = overrides;
      setReview({ ...currentReview, entries: updatedEntries });
      setDecisions((previous) =>
        retainPdfDecisions(previous, updatedEntries, currentReview.projectId),
      );
      if (override.title !== undefined) setEditingGroupNorm(null);
    } catch (err) {
      if (request === reviewRequest.current) {
        setError(err instanceof Error ? err.message : 'Could not update the PDF preview');
      }
    } finally {
      if (request === reviewRequest.current) setReviewPending(false);
    }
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
      items: ProjectBookDiffEntry[];
    }> = [];

    const map = new Map<string, (typeof groups)[0]>();

    for (const entry of entries) {
      const cleanTitle = entry.cleanTitle || stripFilenameNoise(entry.filename);
      const norm = normalizeTitle(cleanTitle);
      const explicitTitle = previewOverrides.current.get(pdfPreviewEntryKey(entry))?.title;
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
      if (explicitTitle !== undefined) group.displayTitle = explicitTitle;
      if (entry.matchedExistingSongId) {
        group.hasExistingMatch = true;
      }
      const transLabel =
        entry.transposition === 'edition' ? 'Edition' : (entry.transposition ?? 'C');
      if (!group.transpositions.includes(transLabel)) {
        group.transpositions.push(transLabel);
      }
      group.items.push(entry);
    }

    return groups;
  }, [entries]);

  const confirmDiscardTitle = () => {
    const hasRename =
      editingGroupNorm !== null ||
      Array.from(previewOverrides.current.values()).some(
        (override) => override.title !== undefined,
      );
    return (
      !hasRename ||
      applyResult !== null ||
      outlineResult !== null ||
      window.confirm('Discard the PDF title changes?')
    );
  };

  const requestClose = () => {
    if (!sessionOpen.current || writeInFlight.current || !confirmDiscardTitle()) return;
    sessionOpen.current = false;
    invalidateDraft();
    onClose();
  };
  useEscapeKey(requestClose, open);

  const returnToPicker = () => {
    if (!sessionOpen.current || writeInFlight.current || !confirmDiscardTitle()) return;
    invalidateDraft();
    resetPdfPreview();
    setReadingCompanion(false);
    setPendingBundle(null);
    setError(null);
    setMode('idle');
  };

  const runImportWrite = useCallback(
    async (
      action: ImportAction | null,
      operation: (isCurrent: () => boolean) => Promise<void>,
      onError: (err: unknown) => void,
      progress?: string,
    ) => {
      if (!sessionOpen.current || writeInFlight.current || companionReadInFlight.current) return;
      writeInFlight.current = true;
      const request = ++fileRequest.current;
      const isCurrent = () => request === fileRequest.current;
      setIsLoading(true);
      setBusyAction(action);
      setError(null);
      setImportProgress(progress ?? null);
      try {
        await runWithLibraryImportWrite(() => operation(isCurrent));
      } catch (err) {
        if (isCurrent()) onError(err);
      } finally {
        if (isCurrent()) {
          writeInFlight.current = false;
          setBusyAction(null);
          setIsLoading(false);
          setImportProgress(null);
        }
      }
    },
    [],
  );

  const importIreal = useCallback(
    (link: string) =>
      runImportWrite(
        null,
        async (isCurrent) => {
          const res = await importIrealPlaylist(link, { projectId: defaultProjectId ?? null });
          if (!isCurrent()) return;
          setIrealResult(res);
          setMode('ireal');
        },
        (err) => {
          setError(err instanceof Error ? err.message : 'Failed to import chord chart link');
        },
        'Importing chord charts...',
      ),
    [defaultProjectId, runImportWrite],
  );

  const processFileList = useCallback(
    async (fileList: FileList | File[], options?: { fromExternalLaunch?: boolean }) => {
      if (!sessionOpen.current || writeInFlight.current) return;
      const request = ++fileRequest.current;
      const isCurrent = () => request === fileRequest.current;
      companionReadInFlight.current = false;
      setReadingCompanion(false);
      resetPdfPreview();
      setPendingBundle(null);
      setBundleResult(null);
      setIrealResult(null);
      setCsvResult(null);
      setIgbsetResult(null);
      setIgbsetProjectId(null);
      setMode('idle');
      setIsLoading(true);
      setImportProgress(null);
      setError(null);
      try {
        // Fast-path manifest inspection for HipFolio .gigbundle / .json backups (never load blobs into RAM)
        const filesArr = Array.from(fileList);
        const bundleFile = filesArr.find((f) => isBundleCandidate(f));
        if (bundleFile && USE_PRODUCTION_RESTORE) {
          let isZip: boolean;
          try {
            isZip = await isZipBackup(bundleFile);
            if (!isCurrent()) return;
          } catch (err) {
            if (!isCurrent()) return;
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
        if (bundleFile) {
          const trace = startTransferTrace('import', 'library-import');
          setImportProgress('Inspecting HipFolio bundle...');
          const inspection = await inspectBundle(bundleFile, { trace });
          if (!isCurrent()) return;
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
          if (!isCurrent()) return;
          const bytes = new Uint8Array(buffer);

          if (file.name.toLowerCase().endsWith('.zip')) {
            const unzipped = await asyncUnzip(bytes);
            if (!isCurrent()) return;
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
            await importIreal(combinedText);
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
          setProjectBookPdfs(pdfs);
          setIsLoading(false);
        }
      } catch (err) {
        if (!isCurrent()) return;
        console.error('File parsing error:', err);
        setError(err instanceof Error ? err.message : 'Failed to read files');
        setImportProgress(null);
        setIsLoading(false);
      }
    },
    [importIreal, resetPdfPreview],
  );

  const handleImportIrealLink = () => {
    const trimmed = irealLinkInput.trim();
    if (trimmed && !isLoading) void importIreal(trimmed);
  };

  const handleDrop = useCallback(
    (e: TargetedDragEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (!sessionOpen.current || writeInFlight.current || isLoading) return;
      // Extract entries synchronously before the drop event completes
      const request = ++fileRequest.current;
      const filesPromise = extractFilesFromDataTransfer(e.dataTransfer);
      void filesPromise
        .then((droppedFiles) => {
          if (request === fileRequest.current && droppedFiles.length > 0) {
            void processFileList(droppedFiles);
          }
        })
        .catch((err: unknown) => {
          if (request === fileRequest.current) {
            setError(err instanceof Error ? err.message : 'Failed to read dropped files');
          }
        });
    },
    [processFileList, isLoading],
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
    if (files.length > 0 && !isLoading) {
      void processFileList(files);
    }
    e.currentTarget.value = '';
  };

  useEffect(() => {
    if (!open || !sessionOpen.current || writeInFlight.current) return;
    if (initialFiles?.length) {
      if (initialFiles === consumedInitialFiles.current || onInitialConsumed?.() === false) return;
      consumedInitialFiles.current = initialFiles;
      void processFileList(initialFiles, { fromExternalLaunch: true });
    } else if (initialIrealLink && initialIrealLink !== consumedInitialLink.current) {
      if (onInitialConsumed?.() === false) return;
      consumedInitialLink.current = initialIrealLink;
      invalidateDraft();
      setReadingCompanion(false);
      resetPdfPreview();
      cancelRestoreSelection('library-import');
      setMode('idle');
      setIsLoading(false);
      setError(null);
      setImportProgress(null);
      setIrealLinkInput(initialIrealLink);
    }
    if (!initialFiles?.length) consumedInitialFiles.current = undefined;
    if (!initialIrealLink) consumedInitialLink.current = undefined;
  }, [
    open,
    initialFiles,
    initialIrealLink,
    onInitialConsumed,
    processFileList,
    resetPdfPreview,
    invalidateDraft,
  ]);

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

  const readCompanionPdfs = async (e: TargetedEvent<HTMLInputElement>, multiple: boolean) => {
    const files = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = '';
    if (!sessionOpen.current || writeInFlight.current || companionReadInFlight.current) return;
    if (!files.length) return;
    const pdfs = (multiple ? files : files.slice(0, 1)).filter((file) => /\.pdf$/i.test(file.name));
    if (!pdfs.length) {
      setError('Select a PDF file to attach.');
      return;
    }
    const request = fileRequest.current;
    companionReadInFlight.current = true;
    setReadingCompanion(true);
    setError(null);
    try {
      const added: LoadedFile[] = [];
      for (const file of pdfs) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (request !== fileRequest.current) return;
        added.push({ name: file.name, bytes });
      }
      if (multiple) setCompanionPdfs((previous) => [...previous, ...added]);
      else setCsvCompanionPdf(added[0]);
    } catch {
      if (request === fileRequest.current)
        setError('Could not read the companion PDF. Try attaching it again.');
    } finally {
      if (request === fileRequest.current) {
        companionReadInFlight.current = false;
        setReadingCompanion(false);
      }
    }
  };

  const hasTitleDraft = editingGroupNorm !== null;
  const reviewSettingsLocked =
    isLoading || hasTitleDraft || Boolean(currentReview && reviewPending);
  const applyDecisions: Record<string, ProjectBookDecision> = {};
  let unresolved = 0;
  let hasReadyRows = summaryCounts.new > 0;
  if (currentReview) {
    for (const entry of entries) {
      if (entry.status !== 'updated') continue;
      const decision = decisions[pdfDecisionKey(entry, currentReview.projectId)];
      if (decision) {
        applyDecisions[entry.hash] = decision;
        if (decision !== 'skip') hasReadyRows = true;
      } else {
        unresolved++;
      }
    }
  }
  const canApplyProjectBook =
    Boolean(currentReview && targetProject) &&
    hasReadyRows &&
    !isLoading &&
    !reviewPending &&
    !hasTitleDraft;
  let reviewHint = '';
  if (hasTitleDraft) reviewHint = 'Save or cancel the title edit before applying.';
  else if (reviewPending && !currentReview)
    reviewHint = `Analyzing PDFs for ${targetProject?.name}…`;
  else if (currentReview) {
    reviewHint = `Destination: ${targetProject?.name}`;
    if (unresolved && hasReadyRows)
      reviewHint += ' · PDFs that need a decision will not be applied.';
    else if (unresolved) reviewHint += ' · Choose Replace or Keep Both to apply an update.';
    else if (!hasReadyRows) reviewHint += ' · No changes to apply.';
  } else if (!selectedProjectId && projects.length > 0) {
    reviewHint = 'Choose a destination project to review these PDFs.';
  }

  const handleImportIgbset = () => {
    if (!igbsetFile || igbsetResult || isLoading) return;
    void runImportWrite(
      'igbset',
      async (isCurrent) => {
        const igbsetText = new TextDecoder().decode(igbsetFile.bytes);
        const res = await importIgbsetWithPdfs({
          igbsetText,
          igbsetFilename: igbsetFile.name,
          pdfFiles: companionPdfs,
          projectId: setlistProjectId || undefined,
          setlistName: setlistName.trim() || undefined,
        });
        if (isCurrent()) setIgbsetResult(res);
      },
      (err) => {
        console.error('Import .igbset error:', err);
        setError(err instanceof Error ? err.message : 'Import failed');
      },
    );
  };

  const handleApplyProjectBook = () => {
    if (!canApplyProjectBook || !currentReview || !targetProject || applyResult || outlineResult)
      return;
    void runImportWrite(
      'project-book',
      async (isCurrent) => {
        const planToApply: ProjectBookDiffPlan = {
          entries: entries.filter(
            (entry) => entry.status !== 'updated' || applyDecisions[entry.hash],
          ),
          summary: { ...summaryCounts, updated: summaryCounts.updated - unresolved },
        };
        const res = await applyProjectBookImport({
          plan: planToApply,
          decisions: applyDecisions,
          projectId: currentReview.projectId,
        });
        if (isCurrent()) setApplyResult({ ...res, unresolved, projectName: targetProject.name });
      },
      (err) => {
        console.error('Apply project book error:', err);
        setError(err instanceof Error ? err.message : 'Import failed');
      },
    );
  };

  const handleImportFromBookmarks = () => {
    if (
      projectBookPdfs.length !== 1 ||
      isLoading ||
      reviewPending ||
      hasTitleDraft ||
      applyResult ||
      outlineResult
    )
      return;
    const singlePdf = projectBookPdfs[0];
    void runImportWrite(
      'bookmarks',
      async (isCurrent) => {
        const handle = await pdfJsRenderer.openDocument(singlePdf.bytes);
        let outline: PdfOutlineItem[] = [];
        try {
          outline = await handle.getOutline();
        } finally {
          await handle.dispose();
        }

        if (!isCurrent()) return;
        if (!outline || outline.length === 0 || !hasValidBookmarks(outline)) {
          setError(
            `"${singlePdf.name}" contains no document bookmarks with page destinations. You can import it as a standard project chart instead.`,
          );
          return;
        }

        const bookTitle = singlePdf.name.replace(/\.pdf$/i, '');
        const res = await importFakebookFromOutline({
          bookTitle,
          pdfBytes: singlePdf.bytes,
          pdfFilename: singlePdf.name,
          writtenFor: 'C',
        });
        if (isCurrent()) setOutlineResult(res);
      },
      (err) => {
        console.error('Import bookmarks fakebook error:', err);
        setError(err instanceof Error ? err.message : 'Bookmark import failed');
      },
    );
  };

  const handleImportCsv = () => {
    if (!csvFile || csvResult || isLoading) return;
    void runImportWrite(
      'csv',
      async (isCurrent) => {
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
        if (isCurrent()) setCsvResult(res);
      },
      (err) => {
        console.error('Import CSV fakebook error:', err);
        setError(err instanceof Error ? err.message : 'CSV import failed');
      },
    );
  };

  if (!open) return null;

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
      tabIndex={-1}
    >
      <dialog
        className={styles.dialog}
        open
        aria-labelledby="import-dialog-title"
        onCancel={(e) => {
          e.preventDefault();
          requestClose();
        }}
      >
        <header className={styles.header}>
          <h2 id="import-dialog-title" className={styles.title}>
            {mode === 'igbset'
              ? 'Import .igbset Setlist'
              : mode === 'csv-fakebook'
                ? 'Import CSV Fakebook Index'
                : mode === 'project-book'
                  ? outlineResult?.existingBook
                    ? 'Fakebook Already Imported'
                    : outlineResult
                      ? 'Fakebook Bookmarks Imported'
                      : 'Import Project Book PDFs'
                  : 'Import Music'}
          </h2>
          <button
            type="button"
            className={styles.closeButton}
            onClick={requestClose}
            disabled={writeInFlight.current}
            aria-label="Close"
          >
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

          {readingCompanion && (
            <p role="status" className={styles.diffItemDetail}>
              Reading companion PDF…
            </p>
          )}

          {showProductionRestore && (
            <ProductionRestorePanel
              entry="library-import"
              onCancelPreview={() => setMode('idle')}
              onDone={onClose}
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
              <h3 className={styles.dropzoneTitle}>Drop files here</h3>
              <p className={styles.dropzoneHint}>
                PDF, .gigbundle, .igbset, .csv, .html, .ireal, or .zip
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
              <p
                className={styles.dropzoneProgress}
                role="status"
                data-testid="import-modal-status"
              >
                {isLoading
                  ? `${importProgress ?? 'Reading selected files...'} Keep this tab open.`
                  : ''}
              </p>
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
                <button type="button" className={styles.primaryButton} onClick={requestClose}>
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
                if (writeInFlight.current) return;
                pendingBundle.trace?.event('preview', 'cancelled');
                returnToPicker();
              }}
              onConfirm={() =>
                void runImportWrite(
                  null,
                  async (isCurrent) => {
                    const res = await importBundle(pendingBundle.file, {
                      onProgress: (message) => {
                        if (isCurrent()) setImportProgress(message);
                      },
                      trace: pendingBundle.trace ?? startTransferTrace('import', 'library-import'),
                    });
                    if (!isCurrent()) return;
                    setBundleResult({ ...res, filename: pendingBundle.file.name });
                    setPendingBundle(null);
                    setMode('bundle');
                  },
                  (err) => {
                    if (err instanceof BundlePostCommitError) setPendingBundle(null);
                    else setPendingBundle({ ...pendingBundle, trace: undefined });
                    setError(
                      err instanceof BundlePostCommitError
                        ? 'The restore committed, but HipFolio could not finish checking the restored library. Review the library before attempting another restore.'
                        : err instanceof Error
                          ? err.message
                          : String(err),
                    );
                  },
                  'Importing bundle...',
                )
              }
            />
          )}

          {mode === 'bundle' && bundleResult && (
            <BundleImportReceipt
              result={bundleResult}
              testId="bundle-import-summary"
              className={styles.bundleReceipt}
              onDone={requestClose}
              doneTestId="bundle-import-done-btn"
              onOpenSetlist={(setlistId) => {
                openSetlist(setlistId);
                requestClose();
              }}
              openSetlistTestId="bundle-open-setlist-btn"
            />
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
                      disabled={isLoading || readingCompanion}
                      onChange={(e) => void readCompanionPdfs(e, true)}
                    />
                    <button
                      type="button"
                      className={styles.secondaryButton}
                      style={{ minHeight: '44px' }}
                      disabled={isLoading || readingCompanion}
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
                    disabled={isLoading}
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
                    value={setlistProjectId}
                    disabled={isLoading}
                    onChange={(e) => setIgbsetProjectId(e.currentTarget.value)}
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
                    disabled={isLoading}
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
                    disabled={isLoading}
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
                    disabled={isLoading}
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
                        disabled={isLoading || readingCompanion}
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
                        disabled={isLoading || readingCompanion}
                        onChange={(e) => void readCompanionPdfs(e, false)}
                      />
                      <button
                        type="button"
                        className={styles.secondaryButton}
                        style={{ minHeight: '44px' }}
                        disabled={isLoading || readingCompanion}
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
            (outlineResult?.existingBook ? (
              <div className={styles.summaryCard}>
                <h3 className={styles.summaryTitle}>No Changes Made</h3>
                <p className={styles.diffItemDetail}>
                  This PDF is already linked to "{outlineResult.book.title}". Find the existing Book
                  in Manage Books.
                </p>
              </div>
            ) : outlineResult ? (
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
                <p className={styles.previewHint}>Destination: {applyResult.projectName}</p>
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
                {applyResult.unresolved > 0 && (
                  <p className={styles.previewHint}>
                    Left unapplied (no decision): {applyResult.unresolved}. Select those PDFs again
                    to review them.
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className={`${styles.fieldGroup} ${styles.destination}`}>
                  <label htmlFor="projbook-target-project" className={styles.destinationLabel}>
                    Destination Project
                  </label>
                  <select
                    id="projbook-target-project"
                    className={styles.select}
                    value={selectedProjectId ?? ''}
                    onChange={(e) => {
                      setError(null);
                      setTargetProjectId(e.currentTarget.value);
                    }}
                    disabled={!projects.length || reviewSettingsLocked}
                    aria-describedby="projbook-project-hint"
                    required
                  >
                    <option value="">Choose a project</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <p id="projbook-project-hint" className={styles.previewHint}>
                    {projects.length === 0
                      ? 'No projects yet. Close this dialog, choose + New Project in the Library sidebar, then import the PDFs again.'
                      : projectBookPdfs.length === 1
                        ? projectBookPdfs[0].name
                        : `${projectBookPdfs.length} PDFs selected`}
                  </p>
                </div>

                {selectedProjectId && (
                  <div className={styles.fieldGroup}>
                    <span className={styles.fieldLabel}>Default transposition</span>
                    <div
                      className={styles.pillGroup}
                      role="radiogroup"
                      aria-label="Default transposition"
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
                          disabled={reviewSettingsLocked}
                          onClick={() => setDefaultTransposition(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {currentReview && (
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
                                  disabled={reviewPending}
                                  onInput={(e) => setRenameGroupTitle(e.currentTarget.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      if (renameGroupTitle.trim()) {
                                        void updatePreviewEntries(group.items, {
                                          title: renameGroupTitle.trim(),
                                        });
                                      }
                                    } else if (e.key === 'Escape') {
                                      e.stopPropagation();
                                      setEditingGroupNorm(null);
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  className={styles.groupRenameSaveBtn}
                                  disabled={reviewPending || !renameGroupTitle.trim()}
                                  onClick={() =>
                                    void updatePreviewEntries(group.items, {
                                      title: renameGroupTitle.trim(),
                                    })
                                  }
                                  title="Save song title"
                                  aria-label="Save song title"
                                >
                                  <IconCheck size={14} />
                                </button>
                                <button
                                  type="button"
                                  className={styles.groupRenameCancelBtn}
                                  disabled={reviewPending}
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
                                  disabled={reviewSettingsLocked}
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
                            {group.items.map((entry) => {
                              const transLabel =
                                entry.transposition === 'edition'
                                  ? 'Edition'
                                  : (entry.transposition ?? 'C');

                              const rowKey = pdfPreviewEntryKey(entry);
                              const decisionKey = pdfDecisionKey(entry, currentReview.projectId);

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
                                      disabled={
                                        reviewSettingsLocked ||
                                        entry.status === 'unchanged' ||
                                        entry.status === 'stale'
                                      }
                                      onChange={(e) =>
                                        void updatePreviewEntries([entry], {
                                          transposition: e.currentTarget
                                            .value as LoosePdfTranspositionChoice,
                                        })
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
                                          value={decisions[decisionKey] ?? ''}
                                          aria-label={`Action for ${entry.file.relativePath || entry.filename}`}
                                          disabled={reviewSettingsLocked}
                                          onChange={(e) => {
                                            const value = e.currentTarget.value as
                                              | ProjectBookDecision
                                              | '';
                                            setDecisions((prev) => {
                                              const next = { ...prev };
                                              if (value) next[decisionKey] = value;
                                              else delete next[decisionKey];
                                              return next;
                                            });
                                          }}
                                        >
                                          <option value="">Needs a decision</option>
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

                {projectBookPdfs.length === 1 && (
                  <div className={styles.bookmarkOptions}>
                    <p className={styles.previewHint} id="projbook-fakebook-hint">
                      Or create a standalone Fakebook in the Library. This does not use the project
                      destination or chart preview edits.
                    </p>
                    <button
                      type="button"
                      data-testid="import-fakebook-bookmarks-btn"
                      className={`${styles.secondaryButton} ${styles.importAction}`}
                      onClick={handleImportFromBookmarks}
                      disabled={isLoading || reviewPending || hasTitleDraft}
                      aria-busy={busyAction === 'bookmarks'}
                      aria-describedby="projbook-fakebook-hint"
                    >
                      Import as Fakebook (from PDF Bookmarks)
                    </button>
                  </div>
                )}
              </>
            ))}
        </div>

        <footer className={styles.footer}>
          {mode === 'idle' && (
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={requestClose}
              disabled={writeInFlight.current}
            >
              Cancel
            </button>
          )}

          {mode === 'igbset' &&
            (igbsetResult ? (
              <>
                <button type="button" className={styles.secondaryButton} onClick={requestClose}>
                  Close
                </button>
                <button
                  type="button"
                  className={styles.primaryButton}
                  style={{ minHeight: '52px' }}
                  onClick={() => {
                    openSetlist(igbsetResult.setlist.id);
                    requestClose();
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
                  onClick={returnToPicker}
                  disabled={isLoading}
                >
                  Back
                </button>
                <button
                  type="button"
                  data-testid="import-submit-btn"
                  className={`${styles.primaryButton} ${styles.importAction}`}
                  onClick={handleImportIgbset}
                  disabled={isLoading || readingCompanion}
                  aria-busy={busyAction === 'igbset'}
                >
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
                onClick={requestClose}
              >
                Done
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={returnToPicker}
                  disabled={isLoading}
                >
                  Back
                </button>
                <button
                  type="button"
                  data-testid="import-submit-btn"
                  className={`${styles.primaryButton} ${styles.importAction}`}
                  onClick={handleImportCsv}
                  disabled={isLoading || readingCompanion}
                  aria-busy={busyAction === 'csv'}
                >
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
                onClick={requestClose}
              >
                Done
              </button>
            ) : (
              <>
                <p id="projbook-apply-hint" role="status" className={styles.applyHint}>
                  {reviewHint}
                </p>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={returnToPicker}
                  disabled={isLoading}
                >
                  Back
                </button>
                <button
                  type="button"
                  data-testid="import-submit-btn"
                  className={`${styles.primaryButton} ${styles.importAction}`}
                  onClick={handleApplyProjectBook}
                  disabled={!canApplyProjectBook}
                  aria-describedby="projbook-apply-hint"
                  aria-busy={busyAction === 'project-book'}
                >
                  {unresolved ? 'Apply Ready' : 'Apply All'}
                </button>
              </>
            ))}
        </footer>
      </dialog>
    </div>
  );
}
