# 06 — Static 12-Key PDF Stage Support

> **WON'T DO FOR NOW — DO NOT IMPLEMENT**
>
> Encrypted sources raise circumvention and other IP concerns, and the MusicXML spike is larger than desired. Do not add active requirements for a static key picker, layout editor, Book-level Stage wiring, 12-key fixtures, Fix Page offset changes, or Compact Gig Packet parity. Preserve existing Book/PdfFile `twelveKeyLayout` metadata opaquely and leave current resolver and export behavior intact.
>
> The sections below are retained as historical design only. Their acceptance criteria, handoff instructions, and proposed ties to other specs are not active.

## 1. Handoff summary

| Field | Value |
| :--- | :--- |
| Priority | Deferred (roadmap #6) |
| Status | Won't do for now; layout schema/page-offset math and partial PDF-level Stage/export plumbing already exist |
| Dependencies | None active; no active dependents or fixture requirements |
| Risk | Medium-high: resolver must stay identical across Stage, prefetch, reel, all exports, and `Fix Page`; out-of-range behavior must never silently clamp; Fix Page must persist corrected block base under non-base keys; Compact must honor `respectSlotOverrides` |
| Roadmap | [`docs/USE_CASES.md`](../USE_CASES.md) — “Static 12-key PDF Stage support” |

Deliver a complete static 12-key PDF workflow: Book Manager layout editing (Book-level and per-PDF inherit/override), Stage concert-key picker with active/per-slot instrument conversion and session-only changes, Book fallback passed through every Stage resolver/prefetch/reel path, identical page resolution in Merged/Individual/iGigBook and Compact Gig Packet exports (including `respectSlotOverrides` parity in Compact), one shared export-range policy with explicit ok/partial/invalid warnings, Fix Page persistence of the corrected block base under non-base keys, and committed synthetic fixtures/tests.

## 2. Current state / evidence

- **Schema**
  - `src/model/schemas.ts`: `TwelveKeyLayoutSchema` already exists (`order: PitchClass[]`, `pagesPerKey` positive int, `baseKey: PitchClass`); `BookSchema.twelveKeyLayout` and `PdfFileSchema.twelveKeyLayout` are optional. No schema change is required for layout persistence.
  - `src/model/types.ts`: `TwelveKeyLayout`, `Book`, `PdfFile` inferred.
- **Resolver/math**
  - `src/engine/pageResolver.ts`: `resolveChartPdfPages(chart, pdfFile, options)` uses `options.twelveKeyLayout ?? pdfFile.twelveKeyLayout`; when a layout and target key/instrument exist it computes base page (`pdfPages[0]` → `pdfStartPage` → calibrated `bookPage` → `1`) + `twelveKeyPageOffset(layout, targetPc)` for `pagesPerKey` pages. It never clamps to `pageCount`.
  - `src/engine/transposition.ts`: `PITCH_CLASS_LABELS`, `concertToWrittenPitchClass`, `twelveKeyPageOffset` already exist.
  - `src/engine/types.ts`: `ResolvablePdfFile.twelveKeyLayout` exists; resolver options have no Book fallback field.
- **Stage integration gaps**
  - `src/views/stage/StageReaderV2.tsx`:
    - `baseResolvedPages` calls `resolveChartPdfPages(currentChart, currentPdfFile, { targetKey: activeKey, activeInstrument: activeWrittenFor })` with **PDF-level layout only**; no Book fallback.
    - `Fix Page` handlers persist `previewStartPage` directly. The anchor saves clear only the current chart's `pdfStartPage`; Song Only sets `pdfStartPage` without removing `pdfPages`. A non-base key needs offset subtraction, and both existing pin fields outrank the anchors.
    - `nextChartPrefetch` calls `resolveChartPdfPages(c, pdf, ...)` with **PDF-level layout only** and no Book.
    - No static 12-key picker; only chord-chart `StageChordKeyPopover` exists; no session override for static 12-key keys; no out-of-range warning.
    - `activeWrittenFor` uses `currentPdfFile?.writtenFor ?? currentChart?.writtenFor ?? settings.activeInstrument`; static 12-key conversion must use active/per-slot instrument semantics consistently with exports.
  - `src/engine/stageReel.ts`: `buildStageReel` resolves pages with `resolveChartPdfPages` using **PDF-level layout only**; no `books` input; no static 12-key session key override input.
  - `src/views/stage/StagePagedViewport.tsx` / `StageRibbonViewport.tsx` render resolved pages without an out-of-range guard/warning.
  - `src/views/stage/StageHud.tsx` has chord key button (`chord-key-btn`) and editions button; no static 12-key button.
- **Book Manager**
  - `src/components/BookManagerModal.tsx` shows book rows, linked PDF slots (`slotStrip`), auto-match/unmatched flows; no layout editor for Book or PDF `twelveKeyLayout`.
  - `src/storage/db.ts` has `putBook` / `putPdfFile`; `src/services/bookIndexService.ts` writes books/PDFs but has no layout update helper; `booksSignal`/`pdfFilesSignal` drive UI.
- **Exports**
  - `src/workers/setlistPacketCore.ts` (`buildSetlistPacketCore` individual-zip branch ~line 871 and merged/igigbook branch ~line 1355) passes `twelveKeyLayout: pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout` — Book fallback already exists but should use the shared helper. Its two branches duplicate ad-hoc `validPages` filtering and partial-range warning logic rather than using one shared range policy.
  - `src/services/setlistExportService.ts` `previewSetlistExportPlan` checks `Boolean(pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout)` for `isTwelveKey`; `exportSetlistPacket` supplies `books` to worker input. Preview/core/prefetch honor `respectSlotOverrides`, but Compact does not.
  - `src/components/SetlistExportModal.tsx` uses `respectSlotOverrides` for its shared preview but hides the checkbox for `hipfolio-packet` and does not pass it on the Compact export call.
  - `src/services/bundleService.ts` `exportCompactSetlistPacket` resolves pages with `resolveChartPdfPages(resolvedChart, sourcePdf, { targetKey, activeInstrument: instrument })` — **no Book fallback**, no `respectSlotOverrides` option or per-slot instrument conversion for preview/PDF selection/page resolution, and no page-count validation before pushing extraction requests. It outputs a flattened packet PDF with no layout/charts carrying no layout.
- **Tests/fixtures**
  - `src/engine/pageResolver.test.ts` covers basic 12-key offset/instrument mapping; `src/services/bundleCompatibility.test.ts` includes a layout in round-trip data; `src/views/stage/StageReaderV2.test.tsx` and `src/engine/stageReel.test.ts` cover general Stage behavior but not Book fallback/static picker.
  - `src/fixtures/` currently contains chord-chart torture fixtures only; no committed synthetic 12-key Book-level/PDF-override PDFs.

## 3. Locked scope and decisions

1. **Effective layout precedence (single rule everywhere).**
   - `effectiveLayout = PdfFile.twelveKeyLayout ?? Book.twelveKeyLayout` (PDF override wins; otherwise Book fallback; none means non-12-key).
   - Add a shared helper `resolveEffectiveTwelveKeyLayout(pdfFile, book)` and pass the effective layout / book through **every** Stage resolver, prefetch, reel, and export call.
2. **Book Manager layout editor.**
   - Add editing UI in `BookManagerModal` for:
     - Book-level layout: enable/save/clear; preset `Chromatic` or `Circle of Fourths`; `baseKey` (pitch class); `pagesPerKey` (positive integer).
     - Per-PDF override: each linked PDF slot shows whether it **Inherits Book Layout** (no `PdfFile.twelveKeyLayout`) or has a **PDF Override**; the user can save/clear an override using the same presets/baseKey/pagesPerKey controls.
   - Persist Book layout via `putBook` (updating `Book.updatedAt`) and PDF override via `putPdfFile` (updating `PdfFile.updatedAt`), refresh `booksSignal`/`pdfFilesSignal`.
   - Preset order generation is deterministic and rotated so the first entry is `baseKey`:
     - Chromatic semitone steps `[0,1,2,3,4,5,6,7,8,9,10,11]`.
     - Circle of fourths steps `[0,5,10,3,8,1,6,11,4,9,2,7]` (C, F, B♭, E♭, A♭, D♭, G♭, B, E, A, D, G when baseKey=C).
   - Validate order is 12 unique pitch classes, `pagesPerKey >= 1` integer, and `baseKey` is a pitch class; reject invalid saves with inline error. Clearing a PDF override restores inheritance immediately.
3. **Static 12-key Stage picker.**
   - Show a static 12-key picker button/popover only for non-chord static PDF charts whose effective layout exists. Non-12-key static PDFs do not show the picker. Chord-chart `StageChordKeyPopover` behavior and visibility remain unchanged.
   - Picker displays **CONCERT key labels** (12 pitch-class labels from `PITCH_CLASS_LABELS`; preserve current quality/suffix presentation like the chord picker, but the labels are concert keys, not written keys). All picker buttons are touch-safe (`>=52px` on touch, using `--touch-min`) and marked `data-interactive="true"`.
   - Initial selected concert key honors an existing setlist-slot `targetKey` first; otherwise the chart's existing key, else `{ pitchClass: layout.baseKey, quality: 'maj' }`.
   - Selecting a key sets a **session-only** per-item concert-key override. For setlists use `{ setlistId, itemId, key }`, where `itemId` is the stable `SetlistItem.id` (not chart ID or slot index). Stage, prefetch, and reel read the same override by ID. Keep it attached to that ID across reorder/rebase and Audible return; clear it when the item is removed or its session ends. Non-setlist sources can keep a separate, source-scoped identity. This contract applies whether or not [Spec 08](./08-live-setlist-tracking.md#33-upcoming-reordering-rules) has landed. It must not write `Setlist.targetKey`, `Chart.key`, chart preferred key, or any DB record. The picker shows effective layout source (`PDF override` / `Book layout`) and a clear “session only” note; no save/default buttons in this spec.
   - Resolution conversion uses the active player instrument with per-slot override: `effectiveInstrument = session instrument override ?? slot.instrumentOverride ?? settings.activeInstrument` in Stage, and `respectSlotOverrides && slot.instrumentOverride ? slot.instrumentOverride : exportInstrument` in exports (default `respectSlotOverrides = true`). Concert key → written pitch via `concertToWrittenPitchClass`; resolver selects the layout page block for that written pitch. This conversion is shared by Stage, prefetch, reel, preview, and all exports, including Compact Gig Packet preview/PDF selection/page resolution/extraction. Tests must exercise **both** `respectSlotOverrides` settings with distinct horn scans (e.g. different Bb and Eb PDFs with distinct pages) to prove the option actually changes PDF selection and resolved pages everywhere.
   - Show the effective selected concert key in the HUD static key button (e.g., `Concert F`) and keep the existing called-key mismatch/called-key guidance behavior unchanged unless explicitly stated; session override affects displayed pages/picker state, not saved slot data.
4. **All Stage paths resolve with effective layout.**
   - `StageReaderV2.tsx`: `baseResolvedPages` and `nextChartPrefetch` must pass the Book fallback/effective layout and the active/per-slot instrument/target key.
   - `buildStageReel` (`stageReel.ts`): accept `books` and the static session concert-key override; resolve PDF per chart item (including slot instrument override), effective layout via `resolveEffectiveTwelveKeyLayout(pdfFile, book)`, target key = session static override for that item ?? `item.targetKey` ?? `chart.key`. Every ribbon slide must show the same pages as Paged mode. Export resolves the same pages given the same inputs, but uses the persisted slot key, not the live session override.
   - Any other resolver call in Stage (prefetch, Fix Page preview basis, called-key/page metadata) uses the same effective layout; no PDF-only resolver call remains for an item that can belong to a Book.
5. **Out-of-range pages: warn, never clamp; shared export-range policy.**
   - `resolveChartPdfPages` continues to return exact target pages (no clamping to `pageCount`).
   - Validate resolved pages against `pdfFile.pageCount`: any page `< 1` or `> pageCount` produces an explicit Stage warning (persistent warning pill/banner, e.g. `data-testid="twelve-key-range-warning"`) naming the resolved page(s) and scan page count. Do not silently shift pages into range; render only valid pages and show a non-crashing out-of-range page state/card for invalid page numbers. Keep this Stage behavior separate from export range policy—Stage still shows valid pages plus warning/cards and never clamps.
   - **One shared export-range policy for all formats.** Add one pure helper (e.g. `evaluateExportPageRange(resolvedPages, pageCount, context)` in `pageResolver.ts`/a shared export util) returning `{ status: 'ok' | 'partial' | 'invalid'; validPages: number[]; warnings: string[] }` plus display title/filename context:
     - `ok`: every resolved page is within `1..pageCount`; `validPages` equals `resolvedPages`; no range warning.
     - `partial`: at least one valid and at least one out-of-range page; `validPages` contains only the in-range pages in original order; warnings name the skipped/out-of-range resolved page(s) and scan page count; formats export only valid pages with the warning.
     - `invalid`: zero valid pages (empty range or all out of range); `validPages` is `[]`; warnings name the out-of-range resolved page(s) and scan page count; all formats exclude the chart with warning, and Compact Gig Packet uses its missing-chart placeholder with the warning. No invalid page index is ever passed to PDF extraction.
   - Apply this same policy in Merged PDF, Individual PDFs ZIP, iGigBook ZIP, and Compact Gig Packet instead of per-format filters; no format silently clamps/shifts pages into range. Surface all policy warnings in each format's warnings/preview UI (including Compact and `SetlistExportModal`).
6. **Fix Page persists corrected block base (preview UX unchanged).**
   - Keep the existing `Fix Page` dock preview UX: nudge still previews using the existing displayed-page clamp to `[1, maxPdfPage]` and delta interaction with resolved pages. That clamp is preview-only and must never be persisted as the block base.
   - For a static 12-key chart, compute the active key offset with the same helper/resolver math (`twelveKeyPageOffset(effectiveLayout, targetWrittenPitchClass)`; `0` when no layout/target key). The **corrected block base** is `previewStartPage - activeKeyOffset`.
   - Centralize the calculation in `resolveFixPageBaseStartPage({ previewStartPage, layout, targetKey, activeInstrument })` using the resolver's key-offset helper. All three saves use this result. If `baseStartPage < 1`, show a visible error, perform **no** writes, and never clamp it to `1`. `handleMarkCurrentPageMissing` is unchanged.
   - **Fix Song Only:** remove `chart.pdfPages` and set `chart.pdfStartPage = baseStartPage` in the same validated Chart write, preserving unrelated fields. Otherwise `pdfPages[0]` continues to win over the new `pdfStartPage`.
   - **Fix Entire Book:** replace the selected scan's anchor list with the existing global-offset anchor constructed from `offset = baseStartPage - bookPage` (`{ bookPage: Math.max(1, 1 - offset), pdfPage: Math.max(1, 1 + offset) }`). **Fix From Here:** upsert `{ bookPage, pdfPage: baseStartPage }`, retaining all other anchors; its effective interval ends just before the next retained `bookPage` anchor, or at the end of the Book. Require a logical `bookPage` and Book context for both anchor saves; if absent, don't offer an anchor save that the resolver cannot use.
   - For either anchor save, explicitly remove **both** `pdfPages` and `pdfStartPage` from every affected indexed Chart, not just the current chart. Affected means a Chart with a logical `bookPage` in the anchor scope (whole book or the from-here interval) that uses or can resolve against this Book's selected scan under the normal Book/PDF linkage, including charts whose pins currently mask calibration. Exclude chord charts, standalone charts, and charts outside the interval or exclusively bound to another PDF. Determine scan eligibility using the same Book-first association as Stage; a fallback `chart.pdfId` does not exclude a Book chart that can use the selected linked scan. If a negative whole-book offset would put a chart in scope before the first representable anchor, reject that save with guidance to use From Here rather than silently falling back to the printed page. The anchor is scan-specific but Chart pins are not; explain that clearing a shared Chart's pins can also change its resolution on other scans. Before committing, show a confirmation with the scope and counts of pinned charts and pin fields to clear (count both fields if both are present); cancel changes nothing. Re-read the confirmed scope, pins, relevant Chart/PDF resolution inputs, and anchors in one Dexie `rw` transaction over the relevant tables. If they changed, abort and require a fresh preview/confirmation. Write the anchor and all pin clears with updated timestamps in that transaction; publish UI state only after commit.
   - In all three flows the resolved key page must equal the last preview immediately after save and after reopen **with the same non-base concert key and instrument reselected**. The picker remains session-only; this is a calibration guarantee, not persistence of the key choice.
7. **Export parity.**
   - Merged PDF, Individual PDFs, iGigBook ZIP, and Compact Gig Packet all resolve the same expected pages for a given chart + slot `targetKey` + effective instrument using `PdfFile override ?? Book fallback`, and all apply the shared export-range policy from §3.5 (ok/partial/invalid + warnings; partial exports valid pages with warning; invalid excludes chart with warning/Compact missing-chart placeholder; no silent clamping).
   - In `SetlistExportModal.tsx`, show the existing **Keep per-slot horn overrides** toggle (`export-opt-slot-overrides`, default `true`) for Compact (`hipfolio-packet`) whenever there are slot overrides, as for the other PDF-page formats. Keep the PDF-only TOC/divider/placeholder controls hidden for Compact. On toggle, clear stale output and recompute the preview; pass the same current `respectSlotOverrides` value explicitly to `exportCompactSetlistPacket` when exporting. Thread it through `previewSetlistExportPlan`, source/PDF selection, key/instrument resolution, and extraction. Compact preview shows the chosen source and resolved page numbers (and range warnings via §3.5), not just the horn label. Turning the toggle off must ignore the per-slot horn in both preview and extraction.
   - Compact Gig Packet extracts/flattens resolved pages into its packet PDF; it need not retain `twelveKeyLayout` on the packet `PdfFile`/packet `Chart` and does not need a live picker afterward.
   - Non-12-key PDFs and chord charts keep existing export behavior unchanged (aside from using the shared range policy).
8. **Fixtures.**
   - Add committed, original synthetic 12-key fixtures with provenance per Spec 03:
     - Book-level fixture (Book has `twelveKeyLayout`, linked PDF has no override).
     - PDF-override fixture (Book layout and PDF override differ to prove PDF precedence).
   - Each fixture must cover enough pages for 12 keys × `pagesPerKey` and include a deterministic way to verify selected page output (visible page/key marker and/or fixture metadata expected page arrays). Fixture metadata is shared with unit/component/export tests and E2E.
   - Include distinct horn-scan fixtures/metadata (e.g. different written-for Bb and Eb PDFs with distinct page markers/counts) for the same book/chart/slots so `respectSlotOverrides` on/off tests prove different PDF selection and resolved pages across all export formats, including Compact Gig Packet.

## 4. Out of scope

- Persisting static 12-key key selections to setlist slots or chart defaults (session-only this spec; existing explicit key-saving for chord charts remains unchanged).
- Automatic detection of 12-key layout from PDF text/OCR.
- Key-specific annotations or transposition of PDF notation itself.
- Changing chord-chart transposition/picker/save/default behavior.
- Changing standard non-12-key resolver precedence or anchor math (the explicit Fix Page pin-clearing rules still apply; the key offset is zero).
- Adding a live 12-key picker to an imported Compact Gig Packet (flattened pages only).
- Layout editing for standalone/unlinked PDFs outside Book Manager linked book slots (unless already reachable; MVP targets Book Manager Book/PDF slots).

## 5. Implementation plan (ordered)

1. **Shared effective-layout helper and resolver hook**
   - In `src/engine/pageResolver.ts`:
     - Export `resolveEffectiveTwelveKeyLayout(pdfFile: Pick<PdfFile,'twelveKeyLayout'> | undefined, book?: Pick<Book,'twelveKeyLayout'> | undefined): TwelveKeyLayout | undefined` returning `pdfFile?.twelveKeyLayout ?? book?.twelveKeyLayout`.
     - Extend `ResolveChartPdfPagesOptions` with optional `book?: { twelveKeyLayout?: TwelveKeyLayout }` (or accept `book` and compute layout with helper) while preserving `options.twelveKeyLayout` override precedence: `options.twelveKeyLayout ?? pdfFile.twelveKeyLayout ?? options.book?.twelveKeyLayout`.
     - Add a pure Stage validation helper `findOutOfRangePdfPages(pages, pageCount): number[]` (or equivalent) in `pageResolver.ts`; do not clamp inside resolver.
     - Add shared export-range helper `evaluateExportPageRange(resolvedPages, pageCount, context): { status: 'ok' | 'partial' | 'invalid'; validPages: number[]; warnings: string[] }` implementing §3.5 partial/invalid rules (never clamps). All export code paths import this helper.
     - Add shared static-12-key offset/base helpers (e.g. `resolveTwelveKeyKeyOffset` / `resolveFixPageBaseStartPage`) used by both `resolveChartPdfPages` and Fix Page write handlers so subtraction matches resolver math exactly and `<1` base returns an error object rather than clamping.
     - Keep `ResolveChartPdfPagesOptions.targetKey`/`activeInstrument` semantics documented: targetKey is concert; activeInstrument is the player's instrument for concert→written conversion.
   - Update imports/tests types (`src/engine/types.ts` if needed).

2. **Book Manager layout service + editor**
   - Add layout service functions (in `src/services/bookIndexService.ts` or new `src/services/twelveKeyLayoutService.ts`):
     - `TWELVE_KEY_PRESETS = { chromatic: [...], fourths: [...] }`.
     - `buildTwelveKeyOrder(preset, baseKey): PitchClass[]` rotated to baseKey.
     - `createTwelveKeyLayout({ preset, baseKey, pagesPerKey }): TwelveKeyLayout` validating 12 unique pitch classes/pagesPerKey.
     - `updateBookTwelveKeyLayout(bookId, layout | undefined, db=db)` validates `BookSchema`, updates `updatedAt`, writes via `putBook`, updates `booksSignal`.
     - `updatePdfTwelveKeyLayout(pdfId, layout | undefined, db=db)` validates `PdfFileSchema`, updates `updatedAt`, writes via `putPdfFile`, updates `pdfFilesSignal`.
   - Add reusable `src/components/TwelveKeyLayoutEditor.tsx` (+ CSS module or BookManager CSS) with props for current layout/effective inherited layout/source, preset selector (Chromatic / Circle of Fourths), `baseKey` select (`PITCH_CLASS_LABELS`), `pagesPerKey` numeric input, order preview, Save/Cancel/Clear actions; validation errors; test ids.
   - Update `src/components/BookManagerModal.tsx`:
     - Each book row shows layout summary/source and Edit/Clear Book Layout action.
     - Each linked PDF slot shows `Inherits Book Layout` by default or `PDF Override`; Edit PDF Override opens the editor with Inherit/Override behavior; clearing returns to inheritance.
     - Add error feedback per book/PDF; keep existing slot linking/unlinking/auto-match behavior. Use native CSS Modules/tokens.
     - Ensure modal re-renders from updated `booksSignal`/`pdfFilesSignal`.

3. **Stage resolver wiring, picker, warning, Fix Page block-base persistence**
   - `src/views/stage/StageReaderV2.tsx`:
     - Derive current Book via `currentChart?.bookId ?? currentPdfFile?.bookId` from `books`.
     - Add `isStaticTwelveKey` = `!isChordChart && !!currentPdfFile && !!resolveEffectiveTwelveKeyLayout(currentPdfFile, currentBook)`.
     - Compute `effectiveInstrument` for static 12-key conversion from active/per-slot override (`sessionInstrumentOverride`/`activeInstrumentOverride`/`item.instrumentOverride`/`settings.activeInstrument` as applicable); keep existing `activeWrittenFor` display semantics for non-12-key/editions.
     - Use the stable `{ setlistId, itemId, key }` override from §3.3; resolve against the item in the current Stage projection, not its index. Initial key: matching session override ?? slot `item.targetKey` ?? `currentChart.key` ?? layout base key.
     - Update `activeKey`/page resolution for static 12-key so selected concert key drives `resolveChartPdfPages` with `book: currentBook` / effective layout and effective instrument. Pass target key to resolver for both Paged and Ribbon.
     - Update `nextChartPrefetch` to resolve next PDF/book (respecting next slot's `instrumentOverride`/active instrument) and pass effective layout via Book fallback.
     - Compute out-of-range warning from `baseResolvedPages` vs `currentPdfFile.pageCount`; render warning via `StageHud` persistent alert bar (`data-testid="twelve-key-range-warning"`). Do not clamp `resolvedPages`.
     - Keep the `handleOpenFixPage`/`handleNudgeFixPage` preview clamp. Wire `handleFixEntireBook`, `handleFixFromHere`, and `handleFixSongOnly` to the corrected-base helper, confirmation and transactional anchor/pin writes in §3.6. Add confirmation counts/error feedback in `StageFixPageDock.tsx`; don't clear the preview until the save succeeds. `handleMarkCurrentPageMissing` and annotation props are unchanged.
     - Add `StageHud` props/button for static key picker only when `isStaticTwelveKey`; `data-testid="static-key-btn"`; open `StageStaticKeyPopover`.
     - Add `StageStaticKeyPopover.tsx` (new) with concert key grid, selected state, instrument/written hint, layout source, session-only note, close; buttons `>=52px`; no save/default actions. Keep `StageChordKeyPopover` untouched.
   - `src/views/stage/StagePagedViewport.tsx` and `src/views/stage/StageRibbonViewport.tsx`:
     - Guard each requested page against `currentPdfFile.pageCount` / PDF page count; invalid page numbers render an explicit out-of-range card/message instead of calling PDF.js with invalid page or clamping.
     - Expose deterministic test attributes for resolved pages (`data-resolved-pages` on the stage/viewport or `data-pdf-page` on page panes/canvases) without changing visual layout.
   - `src/engine/stageReel.ts`:
     - Add `books?: readonly Book[]` and a stable-ID static concert-key override input to `BuildStageReelParams`; Stage passes the override only for the matching source setlist and reel matches against `item.id`.
     - For each non-chord chart: resolve Book from `chart.bookId` or selected `pdfFile.bookId`; compute target key = session override for matching item ?? `item.targetKey` ?? `chart.key` ?? effective layout base key (when a layout exists); compute effective instrument = session instrument override ?? `item.instrumentOverride` ?? `activeInstrument`; call `resolveChartPdfPages` with effective layout/book (and preserve Fix Page delta application unchanged). Add `pdfPageCount` to `ReelSlidePdfPages` if needed for out-of-range rendering guards.
     - Existing direct `buildStageReel` test callers can default `books` to `[]` for compatibility, while Stage always passes `books`.

4. **Exports parity, Compact `respectSlotOverrides`, and shared range policy**
   - `src/workers/setlistPacketCore.ts`:
     - In both individual-zip and merged/igigbook branches, compute `effectiveBook = effectiveChart.bookId ? booksMap.get(effectiveChart.bookId) : pdfFile.bookId ? booksMap.get(pdfFile.bookId) : undefined`; pass `book: effectiveBook` / `twelveKeyLayout: resolveEffectiveTwelveKeyLayout(pdfFile, effectiveBook)` to `resolveChartPdfPages`.
     - Replace both branches' ad-hoc `validPages` filtering/warnings with `evaluateExportPageRange(resolvedPages, sourcePageCount, context)`: `partial` exports only `validPages` with policy warnings; `invalid` excludes/skips the chart with policy warnings; `ok` proceeds. Never clamp page numbers and never pass invalid indexes to PDF copy/extract. Preserve preview/export instrument resolution (`effectiveInstrument` uses `respectSlotOverrides`).
   - `src/services/setlistExportService.ts`: `previewSetlistExportPlan` uses `resolveEffectiveTwelveKeyLayout(pdfFile, book)` for `isTwelveKey`. For PDF rows expose the source, resolved pages, valid subset and warnings using the same resolver and range policy as extraction. Keep chord behavior unchanged and the existing `respectSlotOverrides` flow consistent with the worker.
   - `src/services/bundleService.ts` (`exportCompactSetlistPacket`):
     - Add/accept `respectSlotOverrides?: boolean` (default `true`) and thread it through `previewSetlistExportPlan({ ..., respectSlotOverrides })`, source PDF selection (`row.resolvedPdfId`), effective instrument (`respectSlotOverrides && item.instrumentOverride ? item.instrumentOverride : instrument`), and key/page resolution—matching Merged/Individual/iGigBook behavior. Do not hard-code `item.instrumentOverride ?? instrument`.
     - Look up the Book for `resolvedChart.bookId` / `sourcePdf.bookId` from `allBooks`.
     - Resolve pages with `resolveChartPdfPages(resolvedChart, sourcePdf, { targetKey: item.targetKey ?? resolvedChart.key, activeInstrument: respectSlotOverrides && item.instrumentOverride ? item.instrumentOverride : instrument, book: effectiveBook })` (or effective layout helper).
     - Apply shared `evaluateExportPageRange(pages, sourcePdf.pageCount, context)` before building extract requests: `partial` uses only `validPages` and adds warnings; `invalid` converts the item to the missing-chart placeholder and adds warnings, never sending invalid indexes to extraction; `ok` proceeds. Add all warnings to `ExportBundleResult.warnings` and surface them in `SetlistExportModal.tsx` (same warning box as PDF formats, even when placeholder used). Keep packet PDF/chart layout fields absent (flattened).
   - `src/components/SetlistExportModal.tsx`: expose and pass the Compact checkbox per §3.7. Use the same preview-plan resolution and range policy to present source scan and selected page numbers; test the modal wiring in addition to service/worker parity.
   - Verify `exportSetlistPacket` blob prefetch loop chooses the same PDF/book for each chart and honors `respectSlotOverrides`; no page resolution there but PDF selection must match worker resolution.

5. **Synthetic fixtures and shared fixture metadata**
   - Add committed fixture assets under `e2e/fixtures/` (names may align with Spec 03 fixture manifest):
     - `e2e/fixtures/twelve-key-book-level.pdf`: original synthetic 24-page PDF (12 keys × 2 pages), each page visibly labeled with its key/pitch class and page number; Book has layout (e.g. circle-of-fourths, `pagesPerKey: 2`, `baseKey: 0`), PDF has no override.
     - `e2e/fixtures/twelve-key-pdf-override.pdf`: original synthetic 24-page PDF with distinct page markers; Book layout and PDF override differ (e.g. Book circle-of-fourths vs PDF chromatic override, or different `pagesPerKey`/`baseKey`) to prove PDF override precedence.
     - Provenance note/manifest entry per Spec 03 (original synthetic generation script/method, SHA-256s, license/original statement); include the deterministic fixture-generation script if used.
   - Add `src/fixtures/twelveKeyFixtures.ts` exporting typed deterministic fixture definitions: Books, PdfFiles with/without overrides, Songs, Charts with `bookPage`/`pageCount`, a Setlist with a slot `targetKey` and per-slot `instrumentOverride`, and expected resolved page arrays for representative keys/instruments. Unit/component/export tests import this metadata; export tests load/construct the committed synthetic PDF bytes (or a tiny valid synthetic PDF helper with the same page count/labels).
   - Add a committed fixture manifest/JSON or helper consumed by E2E to create/import the Book-level and PDF-override scenarios (via `.gigbundle`/fixture seeder from Spec 03 or UI import), with expected page arrays, distinct Bb/Eb horn scans (`writtenFor` and differing page markers) for `respectSlotOverrides` toggle coverage, a slot with `instrumentOverride`, and a deliberately out-of-range/partial-range chart case.

6. **Tests** — see §7.

7. **Docs** — see §8.

## 6. Acceptance criteria

- **Effective layout**
  - For a Book-linked PDF, `PdfFile.twelveKeyLayout` overrides `Book.twelveKeyLayout`; when the PDF has no layout, Book layout is honored. When neither exists, standard page resolution and no static picker apply.
  - Book Manager saves/clears Book layouts and per-PDF overrides; PDF override/inherit live-updates effective Stage/export behavior without reloading.
  - Presets produce the expected chromatic/circle-of-fourths order for any `baseKey`; `pagesPerKey` and `baseKey` persist and validate.
- **Stage**
  - Static 12-key PDFs show the static key picker button/popover; non-12-key static PDFs do not; chord-chart picker behavior/visibility is unchanged.
  - Picker shows CONCERT labels, initial state honors slot `targetKey` (then chart key/base), and uses active instrument + per-slot `instrumentOverride` conversion.
  - Changing key updates Paged and Ribbon/reel resolved pages and prefetch; it does not modify setlist/chart records and resets/session-scopes correctly.
  - Book-level fallback and PDF override produce identical pages in Stage Paged, Stage Ribbon/reel, and next-tune prefetch.
  - Out-of-range target pages show an explicit warning and never silently clamp; invalid pages render a non-crashing out-of-range state.
  - A static key override follows a stable setlist item ID across reorder/rebase/Audible, including repeated slots of the same chart; it never follows the old index.
  - Fix Page under a non-base key persists `previewStartPage - activeKeyOffset`: Song Only removes `pdfPages` and sets `pdfStartPage`; Entire Book/From Here confirm counts and atomically clear both higher-priority pins on all charts in scope so the anchor wins. Charts outside scope stay untouched. All three flows preserve the previewed key page after save and after reopening with the same key and instrument. Cancel, stale confirmation, and base `< 1` perform no writes.
- **Exports**
  - Merged PDF, Individual PDFs, iGigBook ZIP, and Compact Gig Packet resolve the same expected pages for Book-level and PDF-override fixtures (including slot `targetKey` and per-slot instrument override).
  - Compact shows the existing horn-override toggle in `SetlistExportModal` and passes its current value to `exportCompactSetlistPacket`. Switching it with distinct horn scans changes both the visible preview source/page numbers and the actual flattened page output; both states match other formats.
  - Compact Gig Packet flattens the resolved pages, contains no layout requirement on packet PDF/chart, and does not need a live picker afterward.
  - All export formats use one shared range policy returning `ok`/`partial`/`invalid` plus warnings: partial ranges export only valid pages with a warning, wholly invalid ranges exclude the chart with a warning (Compact uses its missing-chart placeholder), and no format silently clamps. Stage retains its separate no-silent-clamp warning/card behavior.
- **Fixtures/tests**
  - Committed synthetic Book-level and PDF-override fixtures exist with provenance; resolver/Stage/export/component/E2E coverage passes on Chromium + WebKit.

## 7. Test plan and verification

### Targeted unit/integration/component tests

- `src/engine/pageResolver.test.ts` + new `src/engine/twelveKeyLayout.test.ts`:
  - `resolveEffectiveTwelveKeyLayout` PDF override precedence + Book fallback + undefined; preset order/baseKey/pagesPerKey; chromatic/circle-of-fourths offsets; concert→written conversion for C/B♭/E♭/Bass; out-of-range no-clamp validation; non-layout path unchanged.
  - Shared Fix Page base helper: base key offset 0, non-base key subtraction (`base = preview - keyOffset`), `<1` returns error/no clamp; matches resolver offset.
  - Shared export range policy `evaluateExportPageRange`: `ok` (all valid), `partial` (valid subset in order + warning naming skipped pages/count), `invalid` (empty valid pages + warning, including wholly out-of-range and empty range); never clamps/shifts.
- `src/engine/stageReel.test.ts`:
  - `buildStageReel` with `books` resolves Book fallback and PDF override; session static key override changes slides for matching item; slot targetKey initial; per-slot instrument conversion; non-12-key PDF unaffected; out-of-range slide page retained and marked.
- `src/components/BookManagerModal.test.tsx` (+ new `TwelveKeyLayoutEditor.test.tsx`):
  - Edit/save/clear Book layout with both presets, baseKey rotation, pagesPerKey validation; linked PDF inherits by default; set/clear PDF override; `updatedAt`/signals/DB persistence; invalid layout errors; PDF override source shown.
- `src/views/stage/StageReaderV2.test.tsx` (+ new `StageStaticKeyPopover.test.tsx`):
  - Picker visible only for static 12-key PDF; hidden for non-12-key PDF and unchanged for chord charts.
  - Concert labels, initial slot `targetKey`, active/per-slot instrument conversion, session-only no writes to `putSetlist`/`putChart`, session reset behavior.
  - Resolved pages update in Paged and Ribbon paths, next-tune prefetch uses Book fallback/override; out-of-range warning shown without clamping; invalid page doesn't crash; picker controls `>=52px`.
  - Fix Page non-base key tests for all three handlers start with conflicting `pdfPages[0]` and `pdfStartPage` pins. Verify preview → save → resolve → reopen/reselect the same key and instrument; assert the corrected base and precedence on freshly read rows. Anchor tests include other charts pinned by either/both fields, charts on a different scan or outside the interval (including the next retained anchor), accurate confirmation counts, cancel and stale-scope abort with no writes. Add a negative-offset Entire Book case with a chart before the first representable anchor (reject rather than fall back). For all three test base `<1` errors/no writes and preview-only clamping.
  - Landing-order regression: with 06 alone, permute reel/Stage item input with two slots sharing the same chart ID and verify the selected key stays with the original item ID, not the index or sibling slot. With 08 present (regardless of landing order), repeat through a working-order swap, external rebase, and Audible return; verify Paged, Ribbon and prefetch agree, and removal/session end clears the override.
- `src/services/setlistExportService.test.ts` + `src/services/bundleService.test.ts` + `src/workers/pdfPackerCore.test.ts` / new `setlistPacketCore.test.ts`:
  - Merged/Individual/iGigBook/Compact packet produce expected page arrays/pages for Book-level and PDF-override fixtures with slot targetKey/instrument override; Compact flattened PDF page count/order matches and no live layout retained; non-12-key unchanged.
  - Shared export-range policy coverage across all four formats: `ok` exports all; `partial` exports only valid pages with warning; `invalid` excludes chart with warning and Compact uses missing-chart placeholder; assertions confirm no clamp/shift and no invalid page passed to extraction.
  - Compact `respectSlotOverrides` parity: test BOTH `true` and `false` with distinct Bb/Eb horn scans; assert preview plan/source PDF selection, `resolveChartPdfPages` result (slot `instrumentOverride` applied only when true), and final flattened packet pages match Merged/Individual/iGigBook behavior for each setting.
- `src/components/SetlistExportModal.test.tsx`: choose Compact, verify the existing toggle is visible, compare shown source and page numbers after toggling in each direction with distinct horn scans, and assert the actual `exportCompactSetlistPacket` call gets the current value. Keep service/worker extraction tests separate.
- `src/services/bookIndexService.test.ts` / `src/storage/storage.test.ts`: layout save helpers validate and persist without changing unrelated book/PDF fields; bundle round-trip preserves layouts.

### Targeted E2E (Chromium + WebKit)

Add `e2e/static-twelve-key.spec.ts` using the committed fixtures:

- Import/open the Book-level fixture, edit its Book layout in Book Manager, choose keys in Stage picker on desktop + iPad landscape/portrait, verify resolved page markers/attributes change, reload/reopen session-only behavior, and verify no setlist/chart key mutation.
- Import/open the PDF-override fixture, verify the PDF override takes precedence over the Book layout; clear override and verify Book fallback takes effect.
- Verify picker is absent for a non-12-key static PDF and chord-chart picker still works.
- Configure an out-of-range key/target and verify the warning is visible and pages are not clamped.
- On separate fixture resets, exercise all three Fix Page saves with a non-base key and pre-existing pins. For anchor saves verify the confirmation, then reload/reopen, reselect the same key and instrument, and assert the displayed page equals the pre-save preview.
- Export Merged PDF / Individual PDFs / iGigBook / Compact Gig Packet and verify shared partial/invalid warnings without clamping (Compact uses a placeholder for wholly invalid). In the real modal select Compact and export with the horn toggle both on and off: assert distinct horn scans and page ranges in the visible preview, then inspect the downloaded packet PDF for the corresponding distinct page markers in order, not just PDF page counts.

Run:

```bash
npx vitest run src/engine/pageResolver.test.ts src/engine/twelveKeyLayout.test.ts \
  src/engine/stageReel.test.ts src/components/TwelveKeyLayoutEditor.test.tsx \
  src/components/BookManagerModal.test.tsx src/views/stage/StageStaticKeyPopover.test.tsx \
  src/views/stage/StageReaderV2.test.tsx src/services/setlistExportService.test.ts \
  src/services/bundleService.test.ts src/services/bundleCompatibility.test.ts \
  src/components/SetlistExportModal.test.tsx src/workers/setlistPacketCore.test.ts
npm run typecheck
npm run lint
npm test
npm run build
npx playwright test e2e/static-twelve-key.spec.ts \
  --project=desktop-chromium --project=ipad-portrait --project=ipad-landscape
```

## 8. Documentation updates

When this work lands, update:

- `README.md`: feature list (Book Manager 12-key layouts, static PDF Stage key picker/session behavior, export parity), Local Test Fixtures/synthetic fixture provenance note.
- `docs/GETTING_STARTED.md`:
  - Fakebook Indexes & Scans — add Book Manager 12-key layout editor instructions (presets, baseKey, pagesPerKey, PDF inherit/override).
  - Stage Reader Controls — replace “no general static-PDF Stage key picker”/“Book-level layouts not wired” notes with picker behavior, concert labels, instrument conversion, session-only changes, out-of-range warnings, Fix Page persisting corrected block base with non-base key/base<1 error behavior, and unchanged chord behavior.
  - Export section — state Merged/Individual/iGigBook and Compact Gig Packet resolve the same 12-key pages using Book fallback/PDF override and shared ok/partial/invalid range policy (partial valid pages + warning; wholly invalid excluded/Compact placeholder; no clamping); Compact honors `respectSlotOverrides` and contains flattened pages and no live picker.
- `PLAN.md`: data model layout notes, page-resolution algorithm active 12-key path (effective PDF override → Book fallback; all Stage/prefetch/reel/export calls), Transposition & 12-Key Resolution status, Book Manager/Stage core views, Compact Gig Packet policy (now honors Book fallback and `respectSlotOverrides`), shared export-range policy, Fix Page block-base persistence, Phase 2 status/known limitations.
- `docs/USE_CASES.md`: roadmap #6 status and workflow notes when shipped (do not edit as part of this spec authoring).
- Spec 03 fixture provenance manifest/README with the new synthetic Book-level and PDF-override fixture entries.

## 9. Definition of done

- [ ] `resolveEffectiveTwelveKeyLayout` is used by every Stage resolver, prefetch, reel, preview, and export path; PDF override beats Book fallback everywhere.
- [ ] Book Manager supports Book-level layout presets/baseKey/pagesPerKey and per-PDF inherit/override save/clear with validation and persistence.
- [ ] Static 12-key Stage picker uses concert labels, honors slot `targetKey` initial state, applies active/per-slot instrument conversion, and changes are session-only; non-12-key PDFs hide picker and chord behavior is unchanged.
- [ ] Out-of-range target pages show explicit Stage/export warnings and are never silently clamped; all export formats use one shared ok/partial/invalid policy (partial = valid pages + warning; wholly invalid = exclude chart + warning, Compact missing-chart placeholder); Stage keeps its separate no-clamp warning/card behavior.
- [ ] All three Fix Page saves persist corrected block bases, remove pins as specified (with confirmed counts and atomic clears for anchor saves), reject base `<1`, and pass non-base-key preview/save/reopen tests.
- [ ] The static override is keyed by stable setlist item ID; standalone and combined Spec 06/08 landing-order regressions pass.
- [ ] Compact shows and passes the existing `respectSlotOverrides` toggle; modal, service/worker, and real downloaded-packet tests prove both settings change preview/source pages and flattened output with distinct horn scans.
- [ ] Committed synthetic Book-level and PDF-override fixtures exist with provenance; resolver/Stage/export/component/E2E tests pass on Chromium + WebKit; `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` pass.
- [ ] User/architecture docs are updated.
