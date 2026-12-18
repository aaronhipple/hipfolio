# 04 — Stage Annotations (MVP)

## 1. Handoff summary

| Field | Value |
| :--- | :--- |
| Priority | Next feature (roadmap #4) |
| Status | Spec ready; schema/DB/bundle foundation exists, no Stage annotation UI yet |
| Dependencies | Spec 03 for committed synthetic fixtures and Chromium/WebKit CI E2E |
| Risk | Medium-high: gesture arbitration, crop/zoom/spread coordinate transforms, lossless bundle compatibility |
| Roadmap | [`docs/USE_CASES.md`](../USE_CASES.md) — “Stage annotation MVP” |

Deliver a finger-first annotation mode for PDF pages in the Stage Reader. Annotations are stored as chart-relative, normalized SVG data, survive reload and `.gigbundle` Full/Project/Setlist transfer, and never compromise existing zoom, pan, spreads, or page navigation.

## 2. Required outcomes (normative)

### 2.1 Explicit annotation mode and scope

- Add an explicit HUD toggle (`Annotate` / `Done`) that is available only when the active Stage slide is a PDF page. No annotation controls or annotation mode appear on chord charts, section cards, placeholders, or missing-PDF cards.
- Outside annotation mode, no drawing input is captured and existing tap zones, swipes, double-tap, and page turns remain unchanged.
- In annotation mode, only PDF pages are annotatable. If a non-PDF slide becomes active (navigation, tune/chart change, or mode switch), annotation mode controls/state close or reset and never autosave a draft across pages.
- Reset selection, draft, and the undo stack when annotation mode exits, the tune/chart changes, or a non-PDF slide becomes active. Never autosave a draft across pages.

### 2.2 MVP tools and annotation lifecycle

- Tools: Highlighter, Text, D.S. stamp, Coda stamp, and freehand Stroke. Every new annotation commits on pointer-up or text confirm as a separate record. There are no per-tool settings beyond fixed, legible defaults in MVP.
- Highlighter and freehand build a draft path while the pointer is down and commit once on pointer-up/cancel-safe completion. A tap with no meaningful movement does not create a record.
- Text creates an inline editable draft at the tapped point and remains editable before commit. Non-empty text commits **only** on Done or Enter; blur alone never commits. Blur, navigation, annotation-mode exit, a second contact, or Escape cancels the uncommitted draft without persisting. An explicit Done/Enter action wins over the resulting blur.
- Stamps commit immediately on a page tap.
- Tapping an existing supported annotation in annotation mode selects it. The toolbar Delete action removes only the selected record.
- Undo reverses the most recent annotation change in the current annotation-mode session (created → removed, deleted → restored). Exiting annotation mode clears the undo stack. A tool draft in progress is cancelled by Undo before touching history.
- While annotation mode is active, Escape cancels a text draft/selection first and then exits annotation mode; it must not close the Stage Reader while a draft is active.

### 2.3 Chart-relative page identity

- An annotation is keyed by `chartId + pageIndex`, where `pageIndex` is the 0-based index within the chart's resolved pages (`0..resolvedPageCount - 1`), not the absolute PDF page number. Ordinary multi-page charts must verify page identity in Paged and Ribbon modes and across charts that reuse the same absolute PDF page.
- Existing layout metadata may be preserved opaquely; MVP requires no key-specific behavior and no static 12-key workflow.
- Annotations keyed to a chart survive scan replacement/index updates because `Chart.id` is preserved. Deleting a chart deletes its annotations, integrity repair removes orphaned annotations with missing `chartId`, and local data reset clears annotations.

### 2.4 Coordinates and view transforms

- All stored points are normalized `0..1` relative to the **uncropped** PDF page, with a top-left origin. Shared points are numeric `{ x, y }` values clamped/validated to `0..1`.
- Auto-crop, zoom, pan, portrait/landscape spreads, and ribbon tiles are view transforms only and never change stored coordinates.
- Rendering must map normalized coordinates through the active crop bounds (`{ x, y, width, height }` or null when uncropped) and the page's current DOM rect, and hit-testing/selection must use the inverse mapping. Stroke widths and font sizes must remain proportional after crop, zoom, spread, and ribbon transforms.
- The editable/page-aligned annotation overlay covers the full uncropped page rect, is positioned from the active crop bounds and displayed page rect, and remains clipped to the page viewport.

### 2.5 Gesture coexistence and pointer ownership

- In annotation mode, one-finger input on the drawing surface draws/edits and must never trigger tap-zone page turns, swipes, HUD toggles, or double-tap zoom. Outside annotation mode, existing double-tap behavior is unchanged; inside annotation mode, use pinch, Reset Zoom, or Ctrl/wheel rather than double-tap on the drawing surface.
- Two-finger pinch and two-finger pan continue to zoom/pan the PDF, including when a finger starts over the annotation surface. Reset Zoom and Ctrl/wheel zoom remain available.
- An active stroke must continue when the contact moves outside its starting pane while remaining within Stage. Pointer capture is one optional way to achieve this, not a required API or implementation seam.
- **Second-contact ownership:** when a second contact arrives during a draft, the draft must immediately be discarded without committing and Stage must receive both contacts for real pinch/pan, even when the first contact started on the annotation overlay. No particular capture or listener API is mandated.
- Suppress every commit for the abandoned gesture until **all** contacts have lifted; only a fresh contact after all contacts lift can begin a new stroke. Do not require the first contact to lift before pinch starts, and do not let either release order save a partial mark or turn the page.
- A second contact need not hit the original pane. Track the gesture until final lift/cancel; do not re-arm one-finger Stage gestures or drawing on the remaining contact. Pan must continue across any zoom-triggered rendering or listener-mode transition without lifting.
- Cancellation behavior must be consistent regardless of how the browser reports the contacts. A real mid-stroke second contact must produce an actual zoom/translation change in the rendered page, not merely invoke a handler, with no saved abandoned mark and no page turn in either contact-release order.
- Interactions on annotation toolbar/dock controls and other interactive Stage controls never draw or turn pages. The drawing surface must not be classified as a toolbar/control in the Stage touch guard.

### 2.6 Controls, ergonomics, and accessibility

- All annotation toolbar/dock controls and touchable annotation controls have rendered width **and** height of at least `52px` on touch viewports (`--touch-min`), respect safe-area insets, and have accessible labels/roles.
- Annotation controls render within Stage safe-area layout without permanently covering page content. Existing HUD/drawer/reader Escape ordering is preserved.

### 2.7 Persisted annotation contract and payload versioning

- Bundle envelope remains `schemaVersion: 1`; annotation data is additive and optional.
- Canonical annotation record fields remain `id`, `chartId`, `pageIndex`, `kind`, `data: Record<string, unknown>`, `updatedAt`, and optional `payloadVersion?: number`. New records write `payloadVersion: 1`. Records without `payloadVersion` remain valid legacy records.
- Canonical v1 per-kind payload shapes are durable persisted contracts:
  - Shared point: `{ x: number, y: number }` validated/clamped to `0..1`.
  - `highlight`: `{ points: Point[], color: string, width: number }` (`width` normalized to page width).
  - `stroke`: `{ points: Point[], color: string, width: number }` (`width` normalized to page width).
  - `text`: `{ x: number, y: number, text: string, color: string, fontSize: number }` (`fontSize` normalized to page height).
  - `stamp`: `{ x: number, y: number, stamp: 'DS' | 'CODA', color: string }`.
- Strict validation applies to new writes: the service write boundary validates the per-kind v1 payload and rejects invalid payloads.
- Preserve unknown legacy annotation records without data loss: keep unknown top-level fields, unknown `kind`, and unknown payload versions through schema parse, Dexie storage, export, and import. Only supported records (`kind` in the four known values, `payloadVersion === 1`, valid per-kind payload) are rendered or editable by the Stage UI. Extra top-level fields do **not** by themselves make an otherwise valid v1 record unsupported; support is determined by `kind`, `payloadVersion`, and `data`, while all extra fields are preserved. A supported-record predicate/validator must apply those rules without stripping opaque records.
- The annotation record schema keeps `data` permissive for opaque records and accepts legacy/unknown fields/kinds. It must not reject or strip records that fail supported-record validation.

### 2.8 Storage, dependencies, and versioning constraints

- This spec introduces **no Dexie version bump**, no new Dexie indexes, and no new dependency. Continue using the existing `annotations` store/index (`id, chartId, pageIndex, [chartId+pageIndex], updatedAt`). Optional additive fields do not change indexes or required stored-record shape; a later spec may version the DB.
- Persist validated writes through the validated write boundary and keep live annotation state synchronized with changes so Stage rendering updates after create/delete/restore and reload.
- Use native SVG/CSS modules. Do not add `perfect-freehand` or another drawing dependency.
- Existing chart-delete/reset cleanup and orphan-repair behavior continues to apply to annotations.

### 2.9 Bundle transfer, merge, and exclusions

- **Full** bundles include all annotations (supported and opaque legacy). **Project** bundles include annotations for exported charts. **Setlist** bundles include annotations for directly referenced setlist charts. Preserve `payloadVersion`, unknown top-level fields, unknown kinds, and unknown payload versions through export, schema parse/unzip/migration, and import. Existing `books` exclusion behavior remains unchanged.
- Import merges annotations by `id` and `updatedAt` (existing newer/equal-win behavior remains), remaps `chartId` through existing chart-ID remapping, and stores opaque legacy records without stripping fields or dropping records that fail supported-record validation. Bundle inspection counts annotations, including legacy records.
- **Compact Gig Packet** excludes annotations (`annotations: []` in the packet manifest) and surfaces an explicit warning when any annotation exists for the exported chart IDs: `Annotations are not included in Compact Gig Packets.`
- **Flattened PDF exports** (Merged PDF, Individual PDFs ZIP, iGigBook ZIP, Floor Setlist) exclude annotations, must not render them into PDFs, and surface an explicit warning when annotations exist for charts included in the export: `Annotations are not included in exported PDFs.` No warning is shown when no affected annotations exist.
- The Compact/PDF export UI renders both compact and flattened-PDF annotation warnings; the Compact format note states annotations are excluded. Full/Project/Setlist bundles require no annotation scope warning.

### 2.10 Out of scope

- Move/resize/recolor/reorder of existing annotations after commit.
- Pressure-sensitive stylus width/velocity smoothing and Apple Pencil sub-frame prediction.
- Key-specific annotations (`chartId + pageIndex` only in MVP) and any static 12-key workflow.
- Annotation editing on chord charts, placeholders, section cards, or exported PDFs.
- Annotation import/export in Compact Gig Packet or flattened PDFs (warn and exclude).
- Cross-device real-time sync of annotations.
- Server-side or OCR-aware annotations.
- New drawing dependencies, new Dexie indexes, or a Dexie version bump.

## 3. Current-state evidence (informational; baseline `4266a44`; revalidate)

> Snapshot only. Revalidate paths, symbols, and behavior before implementation; nothing in this section is an implementation mandate.

- **Schema and types**
  - `src/model/schemas.ts`: `PageAnnotationKindSchema` (`stroke | highlight | text | stamp`), `PageAnnotationSchema` (`id`, `chartId`, `pageIndex`, `kind`, `data: Record<string, unknown>`, `updatedAt`), and `PortableBundleV1Schema.annotations` (default `[]`, `schemaVersion` literal `1`). No `payloadVersion`, per-kind payload schemas, or opaque catchall yet.
  - `src/model/types.ts`: `PageAnnotation`, `PageAnnotationKind` inferred from zod.
  - `src/model/schemas.test.ts` and `src/services/bundleCompatibility.test.ts` currently cover only construction/round-trip of a foundation annotation record.
- **Persistence**
  - `src/storage/db.ts`: Dexie `version(1)` has `annotations: 'id, chartId, pageIndex, [chartId+pageIndex], updatedAt'`; `putAnnotation` validates via `PageAnnotationSchema`.
  - `src/state/appState.ts`: no annotations signal; `hydrateAppState` / `startAppStateSync` load projects, books, PDFs, songs, charts, setlists, settings only.
  - `src/services/integrityService.ts`: deletes annotations tied to deleted charts and orphans missing `chartId`; `resetService.ts` clears the table.
  - `src/services/bookIndexService.ts` and chart replacement flows preserve `Chart.id`, so annotations keyed by `chartId` already survive scan replacement/index updates.
- **Bundle transfer**
  - `src/services/bundleService.ts`: `exportBundle` includes annotations for `full`, includes chart-matching annotations for `project`, includes annotations for directly referenced setlist charts for `setlist`, and emits none for `books`; `importBundle` merges annotations by `id` and `updatedAt` and remaps `chartId` through `chartIdRemap`; `inspectBundle` counts `annotations`.
  - `exportCompactSetlistPacket` already writes `annotations: []` but returns no exclusion warning.
  - `src/workers/setlistPacketCore.ts` / `src/services/setlistExportService.ts` render flattened PDFs with no annotation input or warning.
- **Stage**
  - `src/views/stage/StageReaderV2.tsx` owns PDF rendering mode selection, `zoom`/`pan`, tap zones, touch gestures (pinch, pan, double-tap), `chartPageIndex`, `resolvedPages`, and `handleViewportClick`. There is no annotation mode, overlay, toolbar, or annotation signal.
  - `src/views/stage/StagePagedViewport.tsx` renders one or two canvases inside `.zoomPanWrapper`, using `getOrDetectContentBounds` + `blitCroppedCanvas` from `src/views/stage/pdfCanvasHelpers.ts` / `src/pdf/marginCrop.ts` for auto-crop.
  - `src/views/stage/StageRibbonViewport.tsx` renders one `ReelPdfSlide` per resolved page, with the same auto-crop path and per-tile `zoomPanWrapper`.
  - `src/engine/stageReel.ts` emits `ReelSlidePdfPages` with `chartId`, `pdfId`, `pageOffset` (chart-relative page index), and `pdfPages`.
  - `src/styles/tokens.css` already defines `--touch-min: 52px` and `--z-pdf-annotation: 2`.
- **Existing tests:** `src/views/stage/StageReaderV2.test.tsx` covers Stage interactions; `src/storage/storage.test.ts` and `src/services/integrityService.test.ts` cover cleanup/reset behavior; no annotation rendering/gesture tests exist.

## 4. Implementation options (nonbinding)

> Ideas only. Any structure that satisfies §2 and §5 is valid. Spec 10 owns component/file movement; do not treat these filenames, helpers, test IDs, or event-wiring choices as prerequisites.

- **Payload/schema organization:** add a payload module (for example `src/model/annotationPayloads.ts`) exporting strict per-kind v1 zod schemas, a payload-version constant, and a supported-record predicate (`isSupportedPageAnnotation` is one possible name). Extend `PageAnnotationSchema` with optional `payloadVersion`, widen `kind` to allow unknown legacy strings, and use zod catchall passthrough for unknown top-level fields while keeping `data` permissive and `schemaVersion: 1` unchanged.
- **DB/state seam:** add an annotation service module (for example `src/services/annotationService.ts`) with create/delete/restore/list helpers and `annotationsSignal` hydration/live-query sync in `appState.ts`. Keep `putAnnotation` as the validated write boundary.
- **Geometry helpers:** add a pure geometry module (for example `annotationGeometry.ts`) with full-page bounds, client→normalized-page and inverse mappings, full-page overlay rect calculation, and pixel/font scaling helpers; unit-test no-crop, auto-crop, zoomed DOM rect, spread panes, and ribbon tiles.
- **Stage rendering/interaction:** add an SVG annotation layer component and toolbar (for example `StageAnnotationLayer.tsx`, `StageAnnotationToolbar.tsx`) styled through shared Stage CSS modules. Wire overlays into Paged and Ribbon viewports using the same crop bounds already used for blitting, and own mode/tool/selection/draft/undo state in `StageReaderV2.tsx` with HUD toggle props in `StageHud.tsx`. Existing `data-interactive="true"` guards and `.zoomPanWrapper` are current implementation details; choose the DOM/event seam that preserves the required behavior.
- **Gesture integration:** one possible implementation uses pointer events on the annotation overlay plus Stage's existing container touch handling, with an idempotent cancelled/abandoned-draft state machine. Keeping pointer and touch cancellation compatible is behaviorally required; the particular listener split is optional. For automation, stable `data-testid`/`data-annotation-id`/`data-annotation-kind` hooks are optional conveniences, not contracts.
- **Bundle/warning wiring:** extend bundle export/import and compact/flattened export result types with optional warnings (for example `warnings?: string[]`), pass annotations into flattened packet core, and render warnings in the existing export-warnings UI. Exact helper names and result plumbing are options.
- **Optional synthetic dual-event gesture harness:** if used for deterministic CI coverage, dispatch both pointer events and touch events to mounted Stage handlers with distinct pointer IDs, full active/changed touch sets, scoped pointer-capture shims, and assertions on rendered scale/translation (not just handler calls). This synthetic harness is optional; native WebKit/iPad QA remains required.

## 5. Acceptance criteria

All criteria are observable through public UI, browser interaction, persisted Dexie/blob state, or bundle/export boundaries—not internal file structure.

- **Mode and tools**
  - An `Annotate` control is visible on PDF slides and toggles an explicit annotation mode; no annotation controls appear on chord charts, placeholders, sections, or missing-PDF cards.
  - Highlighter, text, D.S. stamp, Coda stamp, and freehand stroke each create a committed annotation that persists after reload/reopening the chart.
  - Text is editable in-place before commit and commits only on Done or Enter. Empty text is not persisted; blur, navigation, mode exit, second contact, or Escape cancels without saving, while explicit Done/Enter wins over the resulting blur. Stamps commit immediately on tap; a no-movement highlighter/freehand tap does not create a record.
  - Selecting an annotation and using Delete removes only that record. Undo reverses the last create/delete in the current annotation-mode session; a draft in progress cancels before history; closing annotation mode clears undo. Escape cancels draft/selection before exiting mode and does not close the reader with an active draft.
- **Coordinates, transforms, and page identity**
  - Stored points are `0..1` relative to the uncropped PDF page (verified with auto-crop off and on, zoomed/panned, portrait, landscape 2-page spread, horizontal/vertical ribbon tiles). Auto-crop or zoom changes never mutate stored coordinates.
  - On an ordinary multi-page chart, an annotation appears only at its stored `chartId + pageIndex` in Paged and Ribbon modes—not on another chart-relative page or another chart using the same absolute PDF page.
  - New records persist `payloadVersion: 1`; invalid per-kind payloads are rejected at the service write boundary. A valid v1 record with extra top-level fields remains renderable/editable and retains those fields. Genuinely unsupported records—missing `payloadVersion`, unknown `kind`, unknown payload version, or invalid per-kind `data`—survive schema parse, Dexie storage, and bundle round-trips without losing data but are not rendered/editable by Stage.
- **Gestures**
  - In annotation mode, a one-finger drag on a PDF page draws/commits and never turns pages, switches tunes, opens/closes the HUD, or triggers double-tap zoom; tap zones and one-finger swipes are suspended on the annotation surface.
  - Two-finger pinch zoom and two-finger pan still work in annotation mode, including when the first contact starts on the annotation layer; Reset Zoom, Ctrl+wheel zoom, and existing non-annotation gestures remain intact.
  - **Stroke continuity and mid-stroke second contact:** a draft continues when the contact moves outside its starting pane. Adding a second contact immediately removes the draft and changes the rendered page scale **and** translation during real pinch/pan; no capture API is required. Lifting/cancelling in either contact order leaves no saved mark and no page turn; a remaining single contact must not re-arm drawing, and a fresh single-contact stroke afterward commits normally. A further two-contact midpoint move after a zoom-triggered rendering/listener transition still pans in ribbon mode.
  - Tapping toolbar/native controls does not draw or turn pages.
- **Touch targets**
  - All annotation toolbar buttons and interactive annotation controls have rendered `width >= 52px` and `height >= 52px` on touch viewports and accessible labels/roles.
- **Persistence and bundles**
  - Full, Project, and Setlist `.gigbundle`/`.json` round-trips preserve all supported annotations with `payloadVersion: 1`, preserve unknown legacy annotation fields/kinds/payload versions without loss (except `chartId` remapping), merge by `id` + `updatedAt`, and remap `chartId`. Bundle inspection counts legacy records too.
  - Compact Gig Packet excludes annotations from its manifest and surfaces the explicit annotation-exclusion warning when the setlist has annotations; no warning appears when none exist.
  - Merged PDF, Individual PDFs ZIP, iGigBook ZIP, and Floor Setlist export exclude annotations, do not print them into PDFs, and surface the explicit annotation-exclusion warning when affected annotations exist; no warning appears when none exist.
  - This spec introduces no Dexie bump or new dependency; existing annotation/index cleanup and chart-replacement preservation behavior still pass.

## 6. Test plan and verification

### Required behavior coverage

- **Payload/schema and persistence:** v1 payload shapes validate; invalid payloads fail the service write boundary; canonical annotation validation parses legacy/unknown fields and unknown kinds without stripping; create/commit writes `payloadVersion: 1`; delete/restore; live annotation state updates after writes/reload. Test both a valid v1 record with extra top-level fields (renderable/editable and preserved) and a genuinely unsupported record (preserved but not rendered).
- **Geometry/transforms:** coordinate mapping and inverse mapping for uncropped, auto-cropped, zoomed DOM rect, aspect scaling, second-page spread, and ribbon tiles; round-trip mapping; stored coordinates unchanged after crop/zoom changes.
- **Bundles/exports:** Full/Project/Setlist round-trip for multiple kinds and `payloadVersion`; legacy annotation without `payloadVersion` plus unknown kind/extra fields round-trips losslessly; import merge by `id` + `updatedAt` and `chartId` remap; inspection counts legacy records; Compact Gig Packet `annotations: []` + warning; flattened export formats emit warning when annotations exist and no warning when none; Compact and PDF warnings render in export UI.
- **Stage UI/component behavior:** explicit mode toggle; highlighter/freehand draft + commit; no-movement tap; text Done/Enter commit and blur/navigation/second-contact/Escape cancellation; D.S./Coda stamp; select/delete; undo create/delete/draft-first; ordinary multi-page chart-relative page identity; crop/zoom coordinate mapping with mocked `getBoundingClientRect` + crop bounds; one-finger drag does not call next/prev or HUD toggle; two-touch/pinch still zooms/pans; non-PDF slides hide annotation controls; annotation controls meet `>=52px`.
- **Gesture integration:** exercise a stroke that leaves its starting pane, then add a second contact and verify immediate draft discard, actual rendered scale/translation change, no commit/page turn in either release order, no re-arm on remaining contact, continued pan after a zoom/render transition, and fresh-stroke commit. If a synthetic dual-event harness is used (optional), drive both pointer and touch streams against mounted Stage handlers without mocking the Stage zoom/pan setters. Native multipoint QA below remains a separate required gate.
- **Storage/integrity regression:** annotation persistence and chart-delete/reset cleanup still pass; verify this spec requires no Dexie version bump (`version(2)`/upgrade added later is allowed only if it relies on the existing `annotations` store/index).

### Targeted E2E (Chromium + WebKit, committed synthetic fixtures from Spec 03)

- Open a setlist fixture in Stage, enable annotation mode, create highlighter, text, stamp, and freehand annotations; reload and verify annotations render.
- Exercise stroke continuity outside the starting pane and the mid-stroke second-contact regression in Paged and Ribbon modes in Chromium and WebKit: draft disappears, actual zoom/pan occurs, no page turn or abandoned saved mark remains (including after reopen), pan survives a zoom/render transition, and the next fresh stroke commits. Playwright touchscreen is not a native multipoint driver; these tests cover handler integration, not native browser capture.
- Edit text before commit; verify Done/Enter commits while blur, navigation, second contact, and Escape cancel without saving; delete a selected annotation and undo a create.
- Verify annotation controls meet `>=52px` width/height on `ipad-portrait` and `ipad-landscape`.
- Verify Compact/flattened export shows the annotation-exclusion warning.

### Required native gesture QA (separate from CI)

On a physical iPad running WebKit (Safari and installed PWA), in Paged and Ribbon modes, start a real finger stroke and drag outside its starting pane while still in Stage (the same draft must continue). Without lifting that finger, add a second finger; the draft must disappear immediately. Pinch to zoom and move both fingers to pan the page, including after crossing 1× in ribbon. Lift in both orders; neither may turn the page, re-arm drawing, or leave a mark after reload. Draw again with one finger and verify the fresh mark persists. Check portrait and landscape, including contacts that start on different panes in a spread. Record device, iPadOS version, browser/PWA mode, and results in the implementation PR; synthetic results cannot waive this gate.

### Verification commands

```bash
npm run typecheck
npm run lint
npm test
npm run build
git diff --check
```

Run the Stage annotation E2E suite added with this feature across Chromium and WebKit desktop/iPad viewport projects (using the Spec 03 CI E2E configuration), for example:

```bash
npm run test:e2e
```

## 7. Documentation updates and definition of done

### Documentation updates

When this work lands, update:

- `README.md`: feature list (Stage annotations, tools, persistence, bundle scope warning); Local Test Fixtures note if a new synthetic fixture is added.
- `docs/GETTING_STARTED.md`: Stage Reader Controls — annotation mode, tools, text editing/undo/delete, gesture coexistence, chart-relative page persistence; Export section — Compact/PDF annotation exclusion warnings.
- `PLAN.md`: tech stack annotation entry (no new dependency), data model `PageAnnotation` payload v1/versioning/opaque legacy handling, Core Views Stage annotation mode, bundle scope policy, Phase 2 status/known-limitation updates.
- `docs/USE_CASES.md`: roadmap #4 status and Stage workflow wording when shipped (do not edit as part of spec authoring).
- Spec 03 fixture provenance/README if a new synthetic annotation fixture is added.

### Definition of done

- [ ] Explicit annotation mode, five MVP tools, commit, text editing before commit, select/delete, and session Undo work in Paged and Ribbon reading modes.
- [ ] Coordinates are normalized to the uncropped page and verified with auto-crop, zoom/pan, spreads, and ribbon tiles.
- [ ] Chart-relative page identity is verified on ordinary multi-page charts; key-specific behavior is not required.
- [ ] One-finger annotation input cannot turn pages or double-tap zoom on the drawing surface; strokes continue outside their starting pane; two-finger pinch/pan and existing zoom controls continue to work; a mid-stroke second contact discards the draft, enables real pinch/pan, suppresses commit until all contacts lift, and leaves no saved mark; controls are `>=52px`.
- [ ] Additive bundle-v1 `payloadVersion` support and lossless unknown/legacy annotation preservation are implemented and tested.
- [ ] Full/Project/Setlist bundle round-trips annotations; Compact Gig Packet and flattened PDFs exclude annotations with explicit UI warnings.
- [ ] Unit/component/integration tests and behavior-focused Chromium+WebKit E2E pass, including text blur/cancellation and valid-extra-field versus unsupported-record cases; `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, and `git diff --check` pass. Native multipoint WebKit/iPad QA passes and is recorded separately.
- [ ] User/architecture docs are updated.
