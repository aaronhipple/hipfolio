# 07 — Chart Arrangement Notes and Reference Links

## 1. Handoff summary

- **Priority:** Next feature (Use Cases roadmap item 7).
- **Status:** Ready for implementation after Spec 04 lands.
- **Dependencies:** **Spec 04 is the only hard prerequisite for the bundle v2 cutover.** Spec 03 is separately required for Chromium/WebKit browser verification, not for the v2 cutover itself. Spec 09 consumes this spec's Chart arrangement field-merge semantics and bundle v2 envelope.
- **Risk:** Medium — additive schema change plus the first real `.gigbundle` schema migration and field-level conflict reporting. No Dexie version bump is required.
- **Roadmap link:** [`docs/USE_CASES.md`](../USE_CASES.md) → *Persistent chart-level arrangement notes and reference links*.

## 2. Required outcomes (normative)

### 2.1 Canonical Chart fields and validation limits

Add to `Chart`:

```ts
// Each reference link record has this shape:
{
  id: string;      // non-empty, unique within the Chart
  label: string;   // trimmed, 1–120 chars
  url: string;     // trimmed absolute http:// or https:// URL, max 2048 chars
}
```

- `Chart.arrangementNotes?: string` — optional, max 5000 characters. Preserve newlines and internal whitespace; trim only leading/trailing whitespace at write time. Whitespace-only notes normalize to present `''` without deleting the property.
- `Chart.referenceLinks?: Array<{ id: string; label: string; url: string }>` — optional, ordered array of the link records above, max 20 entries. Order is meaningful and must round-trip.
- **Lightweight alternative to [deferred local reference audio](./05-reference-audio.md):** `Chart.referenceLinks` accepts arbitrary valid absolute HTTP(S) URLs with a hostname, including YouTube Music (`https://music.youtube.com/...`) and Spotify (`https://open.spotify.com/...`) links, without a service allowlist. Music links use the same external-open confirmation as other links (§2.8). No embedding, fetching, in-app playback, or bundled audio is added for links.
- Reject `javascript:`, `data:`, `file:`, relative paths, malformed URLs, and URLs over 2048 characters.
- Labels must be non-empty after trimming. Link IDs must be non-empty and unique within the array. New links receive a new unique ID; existing IDs are preserved across edits.
- **Explicit empty vs absent:** Canonical UI/save/storage must preserve **explicit empty** values (`arrangementNotes: ''`, `referenceLinks: []`) rather than deleting the optional properties. Absent means legacy data or *no incoming change*; present empty means an explicit *clear when newer*. Chart validation accepts both absent and present-empty input without defaulting or coercing them together; write normalization trims leading/trailing whitespace and normalizes whitespace-only notes to present `''` while keeping the property present. Do not delete the property or turn `[]`/`''` into `undefined` anywhere in the UI, service, storage, export, or import pipeline.
- Export/import/merge treats “property absent” separately from “property present but empty”: absent means *no incoming change*; present empty means *clear when newer*. JSON/bundle serialization must round-trip present-empty fields (do not omit them via truthiness checks or defaults).
- No printed/PDF layout work: these fields are metadata only.

### 2.2 Dexie/legacy compatibility

- Do **not** bump Dexie version and do **not** add indexes. Existing Chart rows without the fields remain valid; reads/UI treat them as empty. No forward-only Dexie migration is needed.
- Legacy rows and legacy v1 bundles without the fields must continue to open, display, export, and merge cleanly.

### 2.3 Chart metadata editor and write boundary

- Extend the chart metadata editor (the **Edition / Chart** metadata surface shown only when editing a Chart, not song-only metadata):
  - **Arrangement Notes** textarea bound to `Chart.arrangementNotes`, `maxLength={5000}`, with a character counter and helper text explaining these are chart-level notes for every setlist/stage view.
  - **Reference Links** ordered editor: each row has a Label input (max 120), URL input (max 2048, `type="url"`), move up/down buttons, and remove button; an **Add Link** button is disabled at 20 links. New rows receive a new unique ID; existing IDs are preserved across edits.
  - Validate before saving: reject missing label, invalid/non-http(s) URL, over-limit values, and rows with only one of label/URL filled. Display an inline error and do not call the service on invalid input. Completely blank new rows are ignored on save.
  - Clearing the notes textarea and/or removing every link writes the corresponding explicit empty value (`arrangementNotes: ''` / `referenceLinks: []`) on save rather than deleting the property, so clears survive export/import/merge.
- The Chart metadata update service boundary keeps its existing patch/validation/`updatedAt` behavior and adds optional `arrangementNotes` and `referenceLinks` patches:
  - Only mutate a field when the patch property is present; a property omitted (or `undefined`) means no change, while explicit `''` / `[]` is stored as a present empty value on the Chart (normalize whitespace-only notes to present `''`) rather than deleting the property.
  - Clear operations use explicit `''`/`[]`, never property deletion.
  - Keep bumping `updatedAt`, validating through the Chart schema, and preserving all other Chart fields. Existing callers that do not pass the new keys must leave existing values untouched.
- Chart maintenance/merge operations—song merge/split, bulk metadata updates, integrity repairs, and book-index updates—must preserve both fields and their property presence through their Chart updates, with regression coverage.

### 2.4 Bundle schema v2 and v1 → v2 migration

- **Prerequisite gate:** Only Spec 04 must land before the v2 cutover. Use a valid, frozen post-04 v1 fixture for successful migration. Include unknown non-annotation extras, versioned and opaque legacy `PageAnnotation` records with extra fields on the opaque records, existing legacy `audioTracks` (including optional `songId`/`chartId`), and existing `Book.twelveKeyLayout` / `PdfFile.twelveKeyLayout`. Verify that v1 → v2 migration ignores the unknown non-annotation extras and that annotations (including opaque extras) and legacy audio/layout metadata survive both migration and Full bundle import/export. Existing import ID remapping is unchanged.
- Add a bundle v2 schema (`schemaVersion: 2`) with the same bundle fields as v1 (including the new optional Chart fields).
- Retain the v1 bundle schema (`schemaVersion: 1`) as the v1 validator; do not replace or silently discard it.
- Bundle migration must:
  1. Parse JSON strings / reject non-objects as today.
  2. Treat an absent `schemaVersion` as 1.
  3. Validate known v1 fields through the v1 schema and reject malformed known fields. Ignore unknown non-annotation root/entity extras as existing forward compatibility requires, but preserve opaque annotation records and their extra fields exactly as Spec 04 requires. Then upgrade the validated v1 envelope to `schemaVersion: 2` and validate against the v2 schema.
  4. Validate `schemaVersion: 2` payloads through the v2 schema, applying the same known-field versus unknown-extra distinction.
  5. Reject unsupported **envelope versions** with a clear unsupported-version error; an unknown extra field is not an unsupported version.
  6. Preserve optional Chart fields by property presence as well as value through v1 → v2: absent stays absent, present empty stays present empty. Preserve annotations and existing legacy audio/layout fields as above. Unknown non-annotation extras may be ignored; opaque annotation extras must not be stripped.
- All new exports—Full `.gigbundle`, Compact Gig Packet, and any Setlist Sync/metadata-only `.gigbundle` emitted through the bundle export path—must emit `schemaVersion: 2`.
- Bundle inspection, import, kind classification, stream unzip, and bundle result types must consume v2; v1 files still import after migration. Keep the v1 schema available for fixtures/v1 validators. [Spec 09](./09-dropbox-incremental-sync.md#33-remote-layout-and-manifest) validates its resolution markers separately from this ordinary bundle envelope.
- Update existing tests that assert exported/migrated bundles are version 1 to expect version 2, while keeping frozen v1 fixtures as migration inputs. Do not change unrelated curated-index or iGigBook manifest version assertions.

### 2.5 Field-by-field merge and import conflicts

For the two new Chart fields, during bundle import of an existing Chart (and in the merge behavior Spec 09 will reuse):

- Property absence is checked explicitly (`'arrangementNotes' in incoming` / `'referenceLinks' in incoming`), never by truthiness or defaulting.
- If the incoming Chart does not carry the field (property absent), keep the local value even when incoming `updatedAt` is newer.
- If the incoming field is present:
  - Incoming `updatedAt` **strictly newer** than local `updatedAt`: replace the local field, including writing present-empty (`''` / `[]`) to clear a non-empty local value.
  - Incoming `updatedAt` **older**: keep the local field.
  - Equal `updatedAt`: if normalized values are semantically equal, keep the single local value with no conflict; if they diverge, keep the local value and record a conflict.
- Semantic equality for `referenceLinks` compares the ordered list including `id`, trimmed `label`, and trimmed `url`; it must distinguish populated values from empty/present-empty where they diverge.
- Existing merge behavior for all other Chart fields remains unchanged, except that both new fields must be explicitly carried through both the newer and older merge branches with property presence preserved (never dropped, defaulted, or replaced by `undefined`).
- The bundle import result exposes a `conflicts` list of conflict records carrying entity type, stable entity ID, field, local value, incoming value, and timestamp. Non-conflicting fields/entities still merge; conflicts keep local values and are surfaced in the import summary UI (Transfer and Import summaries, with a concise count/list and the conflicting Chart label/title when available). Onboarding/restore summary and test mocks must handle the required `conflicts` field.
- For new Charts and all bundle scopes (`full`, `project`, `setlist`, `books`), preserve both fields verbatim; `books` scope may strip `pdfId`/`projectIds` only. `setlist`/`project` scope naturally include them with the Chart records.

### 2.6 Compact Gig Packet

- Compact Gig Packet export must preserve `arrangementNotes` and `referenceLinks` on every Chart it emits, including explicit empty values (`''` / `[]`), using property-presence checks:
  - Live chord-chart clone: preserve both fields and their presence.
  - Extracted-PDF packet Charts: copy both fields from the resolved source Chart when present (including present-empty) into the new packet Chart; omit only when absent.
- Packet arrangement notes and links remain Chart metadata only; flattened PDF page content/printing must not include them. Apart from the envelope version and new Chart metadata, keep current Compact behavior, including preview, page resolution, and extraction.

### 2.7 Stage chart-info display and external-link safety

- Add a Stage **Chart Info** drawer/panel reachable from the Stage HUD whenever the active Chart has non-empty `arrangementNotes` or `referenceLinks`.
- It must work in every Stage mode and source: Horizontal Scroll, Vertical Scroll, Paged, setlist chart slots, standalone charts, Audibles, Book/queue charts, and both PDF and chord charts. Placeholders/sections have no Chart, so the control is hidden there.
- Panel content is strictly labeled **Arrangement Notes** (pre-wrap plain text) and **Reference Links** (ordered link buttons). It must not merge, overwrite, or relabel the one-off `SetlistChartItem.note`; slot notes keep their existing Stage surfaces. If both exist, they remain visibly distinct.
- The panel reflects the active Chart so it follows edition switches, Audibles, standalone/book/queue navigation, and setlist slot changes without stale values.
- Opening an external link requires a confirmation dialog showing the destination URL (or host + URL): **Cancel** must perform no navigation and **Open Link** opens the validated URL with `window.open(url, '_blank', 'noopener,noreferrer')` (or an anchor with `target="_blank"` and `rel="noopener noreferrer"` after confirmation). Revalidate `http`/`https` before opening. Never auto-open a link or render unsanitized HTML.
- All HUD/dock/confirmation controls have at least 52px touch targets. Escape closes the confirmation first, then the Chart Info dock, before closing the reader.

### 2.8 Out of scope

- Printing, laying out, typesetting, or rasterizing arrangement notes/links into merged, floor, individual, iGigBook, or Compact Gig Packet PDFs.
- Fetching link previews/favicons, shortening URLs, or network requests to verify links.
- Rich text/Markdown/HTML rendering, file attachments, or changing existing legacy audio or layout workflows.
- Moving one-off setlist notes onto Charts or changing `SetlistChartItem.note` / `SetlistPlaceholderItem.note` behavior.
- Song-level arrangement fields (these are Chart-level).
- Dexie version/index changes.
- Dropbox transport and multi-device sync implementation (Spec 09 consumes this spec's merge semantics/envelope).
- Conflict-resolution UI beyond surfacing which local values were kept during bundle import.
- New 12-key/layout or audio feature work.

## 3. Current-state evidence (informational; baseline `4266a44`; revalidate)

> Snapshot only. Revalidate paths, symbols, and behavior before implementation; nothing in this section is an implementation mandate.

- **Canonical schemas:** `src/model/schemas.ts`
  - `ChartSchema` currently has `id`, `songId`, `bookId?`, `pdfId?`, `label?`, `key?`, `writtenFor?`, `bookPage?`, `pdfStartPage?`, `pdfPages?`, `pageCount`, `chordChart?`, `supersededPdfHashes`, `projectIds`, `tags`, and `updatedAt`. It has no chart-level notes or links.
  - `PortableBundleV1Schema` hard-codes `schemaVersion: z.literal(1)` and is the only bundle envelope.
  - `src/model/types.ts` exports `Chart = z.infer<typeof ChartSchema>` and `PortableBundleV1`.
- **Storage:** `src/storage/db.ts` uses Dexie `version(1).stores(...)`. There is no index on arrangement notes/links, and optional additive properties work without an upgrade. `putChart` validates through `ChartSchema.parse`; `migrateInstrumentTranspositionsToSiblingCharts` preserves extra properties via spread.
- **Metadata editing:**
  - `src/services/metadataService.ts` → `updateChartMetadata(chartId, patch)` supports `label`, `key`, `chordPreferredKey`, `tags`, `bookPage`, `pdfStartPage`, and `pageCount`; it validates through `ChartSchema` and writes via `putChart`. It has no arrangement fields in its patch type.
  - `src/services/metadataService.ts` → `mergeSongs` and `splitChartToNewSong` spread existing Charts, so they will preserve additive fields, but there is no regression test for that yet.
  - `src/components/MetadataModal.tsx` → `MetadataDialog` renders the “Edition / Chart” section only when `chartId && currentChart`. It collects label, key, and page count, then calls `updateChartMetadata`. There is no textarea, link editor, or link validation.
- **Bundle transfer and merge:** `src/services/bundleService.ts`
  - `migrateBundle(raw)` defaults an absent `schemaVersion` to 1, validates through `PortableBundleV1Schema`, and rejects every version other than 1. It is not a multi-version migration pipeline.
  - `exportBundle` emits `schemaVersion: 1`; `exportCompactSetlistPacket` also emits `schemaVersion: 1`.
  - `streamUnzipBundle`, `inspectBundle`, `classifyBundleKind`, and `importBundleInner` are typed against `PortableBundleV1`.
  - `importBundleInner` merges Charts with `chart.updatedAt >= existing.updatedAt` (incoming wins on equal time) and has no conflict return channel. `ImportBundleResult` has no `conflicts` field.
  - `exportCompactSetlistPacket` clones live chord charts with object spread (which would preserve new fields) but reconstructs extracted-PDF packet Charts with an explicit field list that would drop new fields.
  - Existing tests that assert the old envelope: `src/services/bundleService.test.ts` (`migrated.schemaVersion === 1` and several v1 fixtures), `src/services/bundleCompatibility.test.ts` (frozen early-v1 golden fixture, forward-compatibility fixture, v1 merge fixtures, compact packet round-trip), and consumer mocks in `src/components/ImportModal.test.tsx` / `src/components/OnboardingGuide.test.tsx`.
- **Stage rendering:**
  - `src/views/stage/StageReaderV2.tsx` derives `currentChart` and `currentItem` for setlist, audible, standalone, book, and queue modes; it mounts `StageHud`, `StageDrawer`, `StageEditionsModal`, `StageChordKeyPopover`, `StageFixPageDock`, and `StageLabelDock`.
  - `SetlistChartItem.note` / `SetlistPlaceholderItem.note` are one-off setlist notes, rendered in the drawer subtitle (`StageDrawer.tsx`), placeholders (`StagePagedViewport.tsx`, `StageRibbonViewport.tsx`), and chord charts (`ChordChartCanvas` via `StagePagedViewport` / `StageRibbonViewport`). There is no Chart-level notes/links display.
  - `src/views/stage/StageHud.tsx` holds the top-bar controls; `src/views/StageReaderView.module.css` holds the shared Stage styles.
- **Import result surfaces:** `src/views/TransferView.tsx` (`importSummary`) and `src/components/ImportModal.tsx` (`bundleResult`) render `ImportBundleResult` after import; `src/components/OnboardingGuide.tsx` shows only a compact restore summary.

## 4. Implementation options (nonbinding)

> Ideas only. Any structure that satisfies §2 and §5 is valid. Spec 10 owns component/file movement; these filenames, helpers, and wiring are examples, not prerequisites.

- **Schema and merge seam:** add `ChartReferenceLinkSchema`, `arrangementNotes`, `referenceLinks`, and a bundle v2 schema alongside retained v1 schema in `src/model/schemas.ts`; add types in `src/model/types.ts`. A pure helper module (for example `src/services/chartArrangementMerge.ts`) could centralize presence-aware normalization, validation, semantic link equality, and newer/older/equal/absent merge behavior for both bundle import and Spec 09. `renderFlatRow` or any other specific UI wiring is not mandated.
- **Metadata editor:** extend the existing “Edition / Chart” section in `MetadataModal.tsx` (or a component it renders) with a controlled notes textarea and ordered link rows; pass explicit `''`/`[]` clears through `updateChartMetadata`. Styling can live in `MetadataModal.module.css` or shared CSS modules.
- **Bundle plumbing:** update `bundleService.ts` migration/export/inspect/import paths to v2 with typed migrations and warning/conflict result fields; copy arrangement fields into extracted-PDF compact packet Charts using presence checks. Surface conflicts in existing TransferView/ImportModal summaries and extend OnboardingGuide mocks.
- **Stage Chart Info surface:** add a panel/dock (for example `StageChartInfoDock.tsx`) reachable from `StageHud.tsx`, wired in `StageReaderV2.tsx` with `StageReaderView.module.css`. Reading `currentChart` directly is one simple way to stay current across modes/editions/audibles/setlists; any state seam that avoids stale values works. Use an accessible confirmation dialog before opening links.
- **Tests:** add focused Vitest suites for schema/migration/merge/metadata/Stage surfaces and an end-to-end UI clear → save → export → import test. Test IDs/selectors are optional conveniences; prefer accessible roles and labels.

## 5. Acceptance criteria

All criteria are observable through public UI, service, persisted Dexie state, or bundle/export boundaries—not internal file structure.

- [ ] Chart validation/write boundary accepts optional `arrangementNotes` (≤5000 chars) and optional ordered `referenceLinks` (≤20 entries; label ≤120; http/https URL ≤2048 with hostname; non-empty unique IDs) and rejects invalid values while preserving explicit empty (`''`/`[]`) and the absent-vs-present distinction. Whitespace-only notes normalize to present `''` without deleting the property.
- [ ] Existing Dexie Chart records without either field remain readable/editable, and no Dexie version bump or index migration is added.
- [ ] The Chart metadata editor can create, edit, reorder, validate, set, and clear both fields on a Chart, and does not show them for song-only metadata editing. Clearing saves explicit empty values through the metadata update service (no property deletion) and bumps `updatedAt`. Clearing the UI then saving, exporting, and importing over an older non-empty value preserves the clear through JSON and merge. Blank new rows are ignored, Add Link is disabled at 20, and invalid input shows an inline error without calling the service.
- [ ] Chart maintenance/merge operations (song merge/split, bulk metadata updates, integrity repairs, book-index updates) preserve both fields and property presence.
- [ ] Existing one-off setlist notes are unchanged and remain distinct from Chart arrangement notes everywhere on Stage.
- [ ] Stage exposes Chart arrangement notes and ordered reference links from a HUD/drawer Chart Info surface in Horizontal, Vertical, and Paged modes for setlist/standalone/audible/book/queue charts, on both PDF and chord charts; it hides the control when both fields are empty. Opening a link always requires confirmation; Cancel does not navigate; only validated HTTP(S) URLs can open. External music-service links round-trip and open the same way as other links, with `noopener`/`noreferrer` isolation verified (no opener access and no referrer leakage). Escape closes the confirmation, then the dock, before closing the reader.
- [ ] In desktop Chromium and iPad WebKit, a user can clear Chart metadata in the UI, save, export, and import over an older non-empty value with the clear preserved; external-link Cancel performs no navigation and Confirm opens only the confirmed URL with opener/referrer isolation.
- [ ] Spec 04 is landed. Bundle exports emit `schemaVersion: 2`; migration upgrades v1 → v2, preserves absent versus present-empty Chart fields, and validates v2. A valid, frozen post-04 v1 fixture migrates successfully, proving that unknown non-annotation extras are ignored and opaque annotation extras, legacy audio records, and Book/PdfFile layout metadata are preserved. A separate v1 input or fixture variant with a malformed known field is rejected. A separate, otherwise valid input with an unsupported envelope version is rejected with a clear unsupported-version error. Existing valid v1 bundles still import; unrelated manifest versions are untouched.
- [ ] Bundle import merges the two new Chart fields field-by-field: absent incoming leaves local untouched; present-empty clears only when incoming `updatedAt` is strictly newer (and survives JSON/merge round-trip); older incoming is ignored; equal-time divergent values keep local and produce a surfaced conflict; equal values do not conflict. Other Chart fields keep existing merge behavior and both new fields are carried through both merge branches with presence preserved.
- [ ] Non-conflicting entities/fields still merge during bundle import; conflicts are included in the bundle import result’s `conflicts` list and visible in Transfer/Import summaries (concise count/list with conflicting Chart label/title when available). Restore/onboarding summaries and consumers handle the required field without errors.
- [ ] Full/project/setlist/books bundle scopes preserve both fields including explicit empty values; Compact Gig Packet preserves both fields (including present-empty) on emitted PDF and chord packet Charts as metadata only; no PDF printing/layout work is introduced.
- [ ] All new HUD/dock/confirmation controls use at least 52px touch targets, and `npm run typecheck` plus targeted and full Vitest suites pass.

## 6. Test plan and verification

### Verification commands

```bash
npm run typecheck
npm test
npm run lint
npm run build
npm run test:e2e
git diff --check
```

Run targeted Vitest suites for schema/migration, metadata service/editor, bundle merge/conflicts, and Stage UI during development, then the full `npm test` suite before merge.

### Required coverage

- **Legacy migration:** cover a legacy Chart row with neither field, a frozen v1 bundle without the fields, and a v1 bundle with the fields present (including explicit empty). Successfully migrate the valid, frozen post-04 v1 fixture and verify that unknown non-annotation extras are ignored while opaque annotations and their extras, legacy `audioTracks` (including optional `songId`/`chartId`), and both Book/PdfFile `twelveKeyLayout` fields are preserved. Use a separate v1 input or fixture variant to verify rejection of a malformed known field, and a separate, otherwise valid input to verify the unsupported-envelope-version error (e.g. `schemaVersion: 99`). Validate v2 export/inspect/import and that unrelated curated-index/iGigBook manifest versions are unchanged.
- **Metadata UI and service:** render/save/clear both fields (clear persists explicit `''`/`[]`, not property deletion), ordered link reorder/remove/add, max 20 disable, over-limit/invalid URL/label validation, blank-row ignore, chart-only visibility, preservation via song merge/split and chart maintenance operations, and end-to-end UI clear → save → export → import over an older non-empty value proving the clear survives JSON and merge.
- **Stage modes and safety:** Horizontal, Vertical, Paged; setlist chart, standalone PDF, Audible, book/queue, chord chart; slot-note distinction; external-link confirmation cancel/confirm; empty-state hidden control; Escape ordering; 52px controls.
- **Bundle scopes/merge/conflicts/compact:** full/project/setlist/books preserve fields and absent-vs-present-empty; newer/older/missing/present-empty/equal-divergent merge matrix including explicit-empty clear over older non-empty value; `conflicts` surfaced in UI summary; Compact Gig Packet round-trip preserves both fields (including present-empty) as Chart metadata and never relies on flattened PDF content.
- **External music links:** accept and round-trip exact ordered `https://music.youtube.com/...` and `https://open.spotify.com/...` URLs (including query strings) as metadata through Chart save, v2 export/import, and Compact packet import. Accept other valid absolute HTTP(S) hosts and reject unsupported schemes and relative URLs.
- **Required browser E2E (desktop Chromium and iPad WebKit):** perform UI clear → save → export → import over an older non-empty value and verify the clear survives. For external links, verify Cancel causes no navigation and Confirm opens only the confirmed URL with no opener access and no referrer leakage. Use the committed Spec 03 fixtures/CI; missing fixtures fail rather than skip.
- **Broader:** run full `npm test` before merge to catch mock/type fallout from the `conflicts` addition and v2 envelope assertions; run lint, build, full `npm run test:e2e`, and `git diff --check`.

## 7. Documentation updates and definition of done

### Documentation updates

When the work lands, update:

- `docs/GETTING_STARTED.md` — Library metadata editing (arrangement notes and external music/reference links), Stage Reader Chart Info panel and link confirmation, transfer/merge conflict behavior, Compact Gig Packet metadata note.
- `PLAN.md` — Core Data Model (`Chart.arrangementNotes`, `Chart.referenceLinks`), transfer envelope (`schemaVersion: 2`, v1 → v2 migration, merge-conflict behavior), Compact Gig Packet policy, Roadmap Phase 2 status.
- `docs/USE_CASES.md` — Roadmap item 7 status and workflow details (currently not edited by this spec-writing task).
- `README.md` — feature bullet for chart arrangement notes/reference links and updated bundle schema version note if mentioned.

### Definition of done

- [ ] Schema/types, validation, presence-aware merge behavior, and tests are implemented with zero `any`.
- [ ] Chart metadata editor edits/clears both fields and the metadata update service persists them (including explicit empty values without property deletion) with validation and `updatedAt`.
- [ ] Stage Chart Info surface works in all reading modes and chart sources, with confirmation before opening external links and 52px controls.
- [ ] The valid post-04 v1 fixture migrates successfully and proves that unknown non-annotation extras are ignored while opaque annotation extras and legacy audio/layout metadata are preserved. Separate inputs prove malformed known-field and unsupported-envelope-version rejection. v2 export/inspect/import/classification, v1 validation and migration, explicit-empty clears, external streaming-link round-trip, field merge/conflict surfacing, and Compact Chart metadata preservation all pass tests.
- [ ] No Dexie version bump, no printed-PDF layout work, no new 12-key/audio work, and one-off setlist notes remain unchanged/distinct.
- [ ] Targeted tests, full unit suite, desktop Chromium and iPad WebKit E2E for clear round-trip and external-link cancel/confirm isolation, typecheck, lint, build, and `git diff --check` pass.
- [ ] User/architecture docs listed above are updated in the implementation PR.
