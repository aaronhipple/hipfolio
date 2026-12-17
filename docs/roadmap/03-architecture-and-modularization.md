# 03 — Architectural & Layer Modularization Plan

## Motivation
HipFolio's low-level primitives (`src/model/schemas.ts`, `src/storage/`, `src/engine/`, `src/pdf/`) are clean and well-tested, and the first `StageReader` split proved how much easier UI and gesture bugs become to fix once responsibilities are separated.

Today, **four UI monoliths**, **cross-view selector/mutation duplication**, and **two ~1.5k–2k LOC service modules** mix UI rendering directly with Dexie multi-table transactions, OPFS probing, ZIP extraction, and PDF document inspection. Cleaning these boundaries up directly accelerates upcoming feature work (context-aware swipe queues, `#s=` URL-hash setlist sharing, richer library workflows).

---

## Phase 1 — Shared Reactive Selectors & Domain Services (Low-Risk Foundation)

### 1.1 Shared `computed` Entity Maps (`src/state/selectors.ts`)
- **Problem:** `songsById`, `chartsById`, `booksById`, `pdfFilesById`, `bookPdfsByBookId`, and `bookProjectMap` are rebuilt via `useMemo` independently across 6+ views/modals—and even duplicated *twice within the same file* in `StageDrawer.tsx` (`72-73` & `227-228`), `SetlistView.tsx` (`252` & `323`), and `SetlistExportModal.tsx` (`103` & `138`).
- **Fix:** Export reactive `@preact/signals` `computed(...)` maps once from `src/state/selectors.ts` (`songsByIdSignal`, `chartsByIdSignal`, `booksByIdSignal`, `pdfFilesByIdSignal`, `bookPdfsByBookIdSignal`, `bookProjectMapSignal`), plus canonical constants (`CANONICAL_TRANSPOSITION_ORDER`, `TRANSPOSITION_LABELS`) and `useToast.ts`.

### 1.2 Shared Book Calibration & Missing-Page Service (`src/services/calibrationService.ts`)
- **Problem:** `LibraryView.tsx` (`858-956`) and `StageReaderV2.tsx` (`1225-1350`) duplicate the exact same book page-offset, anchor upsert/remove/reset, and missing-scan-page Dexie + optimistic signal mutation code.
- **Fix:** Extract `nudgeBookOffset`, `upsertBookAnchor`, `removeBookAnchor`, `resetBookAnchors`, `markBookPageMissing`, and `restoreMissingBookPage` into `src/services/calibrationService.ts`.

### 1.3 `docCache` Store Wrapper (`src/pdf/docCache.ts`)
- **Problem:** `StagePagedViewport.tsx` and `StageRibbonViewport.tsx` repeat `() => blobStore.getBlob(id), () => blobStore.get(id)` 7 times across both viewports.
- **Fix:** Add a convenience helper `getCachedPdfDoc(pdfId)` in `docCache.ts` backed by `blobStore` by default (keeping raw loader injection available for unit tests).

---

## Phase 2 — Decompose `LibraryView` (`4,299` LOC TSX + `3,199` LOC CSS)

- **Current friction (`src/views/LibraryView.tsx`):**
  - **56 `useState`**, **37 `useMemo`**, **13 `useEffect`** in one render scope—typing in an inline modal input re-evaluates the entire Library component body.
  - Runs raw `db.transaction('rw', ...)` + `ChartSchema.parse` / `SongSchema.parse` + manual signal patching directly in UI event handlers (`handleAssignToProject` at `1438-1466`, `handleCreateProjectFromSelection` at `1468-1515`, `handleSaveBulkMetadata` at `1579-1675`).
  - *Latent bug found during audit:* `LibraryView.tsx:1648` calls `setToastMessage(...)` directly instead of `showToast(...)`, leaving the bulk-edit toast permanently stuck without an auto-dismiss timer.
  - Embeds **6 modal dialogs inline** at the bottom of the file (`3737-4299`): Merge Songs, Edit Project, Bulk Edit Metadata, Bulk New Setlist, Bulk New Project, and Delete Packet.
- **Target structure (`src/views/library/`):**
  1. Move bulk mutations into `src/services/metadataService.ts` (`bulkAssignChartsToProject`, `createProjectFromCharts`, `bulkUpdateSongAndChartMetadata`) and fix the stuck toast via `useToast`.
  2. Extract `useLibraryFiltering.ts` (search/tag tokenizing, song grouping, sorting, visible flat chart queue) and `useLibrarySelection.ts` (multi-select, touch long-press, group selection).
  3. Split UI + CSS Modules into `LibrarySidebar.tsx`, `LibraryBookBanner.tsx`, `LibraryBulkBar.tsx`, `LibrarySongTable.tsx`, and `LibraryModals/*`.

---

## Phase 3 — Decompose `SetlistView` (`2,759` LOC TSX + `2,225` LOC CSS)

- **Current friction (`src/views/SetlistView.tsx`):**
  - **Duplicated matching logic & dead service code:** `handlePasteSubmit` (`461-606`) and `handleAutoMatchPlaceholders` (`779-870`) re-implement normalized-title bucketing, project-priority chart picking, and fuzzy title matching directly inside the view—leaving `createSetlistFromText` in `src/services/importService.ts:1052-1173` **completely unused in production** (only called by unit tests!).
  - **Direct OPFS probing in `useEffect`:** Lines `720-778` loop over charts calling `blobStore.has(pdfId)` inside the view.
  - Bundles two full workspaces (Setlist Editor + searchable Library Picker) and 3 modals in one file.
- **Target structure (`src/views/setlist/`):**
  1. Unify text-paste matching, placeholder auto-linking, and future `#s=` URL-share recipient matching (per `docs/URL_SHARE_SPEC.md`!) in `src/engine/setlistMatcher.ts` + `src/services/setlistService.ts`.
  2. Split UI + CSS into `SetlistHeader.tsx`, `SetlistItemRow.tsx`, `SetlistLibraryPicker.tsx`, `SetlistPasteModal.tsx`, and `SetlistLinkModal.tsx`.

---

## Phase 4 — Decompose `ImportModal` (`1,794` LOC) & `BookManagerModal` (`1,089` LOC)

- **Current friction:**
  - `ImportModal.tsx` runs `fflate` unzipping, file-type classification, default `Project` auto-creation (`putProject` at `549`), `pdfJsRenderer.openDocument` bookmark extraction (`754-790`), and `db.charts` duplicate re-checks (`291-355`) directly inside the modal component across 6 unrelated import pipelines.
  - `BookManagerModal.tsx` (`136-427`) embeds ~290 lines of curated manifest fetching, PDF page-count probing, bookmark indexing, and `putPdfFile` mutations.
- **Target structure:**
  1. Move file intake/classification and duplicate re-checks into `src/services/import/` (`importIntake.ts`, `igbsetImport.ts`, `projectBookImport.ts`, `irealImport.ts`), and move book linking/auto-matching into `src/services/bookIndexService.ts`.
  2. Keep `ImportModal.tsx` as a ~150-line step router rendering `ImportDropZone`, `ImportProjectBookStep`, `ImportIgbsetStep`, `ImportCsvFakebookStep`, `ImportIrealStep`, and `BundleImportPreview`.

---

## Phase 5 — Finish `StageReaderV2` Hook Extraction & Service Splits

- **`src/views/stage/StageReaderV2.tsx` (`2,213` LOC) & `StageReaderView.module.css` (`2,431` LOC):**
  - Extract `useStageGestures.ts` (~420 LOC of zoom/pan/pinch/wheel/double-tap/edge-tap physics) and `useStageNavigation.ts` (setlist/queue/book/audible page & tune stepping).
  - Split `StageReaderView.module.css` into co-located `StageHud.module.css`, `StageDrawer.module.css`, `StageLabelDock.module.css`, `StageFixPageDock.module.css`, and `StageViewport.module.css`.
- **`src/services/bundleService.ts` (`1,959` LOC) & `src/workers/setlistPacketCore.ts` (`1,479` LOC):**
  - Split `bundleService.ts` into `src/services/bundle/{bundleStreamUtils,bundleMigration,bundleExport,bundleImport}.ts` behind a barrel `bundleService.ts` re-export so existing callers and tests stay untouched.
  - Extract PDF divider/placeholder/TOC page renderers (`126-542`) from `setlistPacketCore.ts` into `src/workers/setlistPacketPages.ts`.
