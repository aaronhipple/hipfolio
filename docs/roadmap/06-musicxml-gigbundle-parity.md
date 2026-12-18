# 06 — MusicXML Lead Sheets: `.gigbundle` & Setlist Export Parity

**Branch:** `feat/mxl-transposable-leadsheets` · **Status:** Spec ready, not started

## Goal

MusicXML lead sheets (`Chart.musicXmlChart`) must survive every path a chart can take out of and back into HipFolio (full backups, setlist bundles, compact setlist packets, setlist PDF exports) as well as iReal chord charts (`Chart.chordChart`) do today. That means no silent drops, no "(Missing Chart)" placeholders, no duplicate charts after a round trip, and import previews that report what they contain.

## Background & settled decisions

- **MusicXML is the interchange format** (settled with the user). It ships **inline**: `musicXmlChart.xml` lives in the `Chart` record inside `manifest.json`, the same as `chordChart`. It is not a content-addressed blob. Typical lead sheets compress to about 4–7 KB in the DEFLATE'd manifest, so no blob plumbing is needed. Revisit (`blobs/<sha256>.bin` + `musicXmlChart.blobId`) only if libraries regularly exceed about 100 lead sheets.
- **One MusicXML chart per song.** `importMusicXmlFiles` (`src/services/importService.ts` ~L1553) already upserts the existing `musicXmlChart` for a song rather than adding a second one. Bundle import must keep that invariant.
- **Transposition stays on the existing editions/key UI.** Do not add a new key/transposition affordance (user decision).
- MusicXML charts have **no `bookId` and no `pdfId`**. Every code path that branches on `bookId` / `pdfId` / `chordChart` needs an explicit MusicXML case.
- Engine is **OSMD** (main thread, needs a DOM). It cannot run inside `exportWorker`.

## Current behavior (gaps)

| # | Gap | Where |
|---|---|---|
| G1 | **Import dedup:** a MusicXML chart arriving with a new `id` matches neither the book key nor the standalone-PDF key, so importing a bundle onto a device that already has the tune creates a **second** MusicXML chart for the same song. | `bundleService.ts` `importBundle` ~L1650–1790 (`makeBookChartKey` / `makeStandaloneChartKey` only) |
| G2 | **Preview counts:** `BundleInspection.counts` has `chordCharts` but no MusicXML count, so the import preview never mentions lead sheets. | `bundleService.ts` ~L1147, ~L1316; `BundleImportPreview.tsx` ~L110 |
| G3 | **Setlist-scope bundle siblings:** setlist exports pull in standalone horn-PDF siblings for each song but not the song's MusicXML lead sheet, so the recipient loses that edition. | `bundleService.ts` `exportBundle` ~L618–645 |
| G4 | **Export plan & compact packet:** `previewSetlistExportPlan` only recognizes iReal chord charts as native. MusicXML charts fall through to sibling/PDF resolution and come out `missing`. `exportCompactSetlistPacket` checks only `resolvedChart.chordChart`, so they become placeholders. | `setlistExportService.ts` ~L113, ~L254; `bundleService.ts` ~L904; `SetlistExportModal.tsx` ~L150, ~L533 |
| G5 | **PDF setlist export:** the worker has no way to render MusicXML, so items are dropped or shown as missing. | `workers/setlistPacketCore.ts` (~L750, ~L793, ~L1146, ~L1270) |
| G6 | **Multi-staff clef override:** a Treble/Bass override rewrites *every* `<clef>`, which wrecks grand-staff (piano) and multi-staff parts. | `musicxml/musicXmlNormalizer.ts` ~L494–520 |

`TransferView.tsx` (~L156) only uses `chordChart` to classify **books**; MusicXML charts are never book charts, so no change is expected there. Verify only.

## Phases

### Phase 1: Bundle round-trip correctness (G1, G2, G3) + clef guard (G6)

Three tasks. 1a and 1b both touch `bundleService.ts`, so the orchestrator runs them **sequentially or as one task**. 1c touches disjoint files and can run in parallel.

**1a. Import dedup (G1)**: `src/services/bundleService.ts`, `importBundle`
- Add a third key map: `makeMusicXmlChartKey = (c) => \`${c.songId}::musicxml\``, seeded from existing charts where `musicXmlChart` is set and `bookId`/`pdfId` are absent.
- When an incoming chart has no `existing` match by id and has `musicXmlChart` (no `bookId`, no `pdfId`), look it up with the **remapped** `songId`. On a hit, set `chartIdRemap` and fall into the existing merge branch: newer `updatedAt` wins, `projectIds`/`tags` are unioned, and setlist items are remapped via `chartIdRemap`.
- Register newly created and updated MusicXML charts in the map, as the other two maps already do.
- Acceptance:
  - Importing a bundle containing a lead sheet for a song that already has one on the device yields exactly one MusicXML chart for that song.
  - Setlist items that referenced the incoming chart id now point at the surviving chart.
  - Re-importing the same bundle is idempotent.
- Tests (`src/services/bundleService.test.ts`): a new-id duplicate merges; a newer incoming XML replaces an older local one; an older incoming one keeps local XML but unions `projectIds`; a setlist item is remapped.

**1b. Preview counts + setlist siblings (G2, G3)**: `src/services/bundleService.ts`, `src/components/BundleImportPreview.tsx`
- Add `counts.musicXmlCharts` (charts with `musicXmlChart`) to `BundleInspection` and `inspectBundle`.
- `BundleImportPreview`: add a chip `"N lead sheet(s)"` next to the chord-chart chip.
- `exportBundle` setlist scope: for every song in the setlist (chart items and placeholder `songId`s), also include that song's MusicXML chart, subject to the same `setlist.projectId` scoping as horn siblings. Leave the existing PDF-sibling logic alone.
- Acceptance:
  - The inspection of a bundle with two lead sheets reports `musicXmlCharts: 2`, and the preview shows "2 lead sheets".
  - A setlist bundle whose items reference only a PDF chart still carries that song's project-scoped lead sheet.
  - A lead sheet scoped to a different project is excluded.
- Tests: `bundleService.test.ts` (inspection count; sibling inclusion and project scoping). Add a `BundleImportPreview` render test if one exists nearby; otherwise cover through the inspection test.

**1c. Multi-staff clef guard (G6)**: `src/musicxml/musicXmlNormalizer.ts`, `src/musicxml/types.ts`, `src/views/stage/StageEditionsModal.tsx` (clef controls)
- Add `maxStaves: number` to `MusicXmlMetadata` (max `<attributes><staves>` across parts, default 1) in `extractMusicXmlMetadata`.
- `prepareMusicXmlForEngraving`: apply a Treble/Bass override only to parts whose staff count is 1. Leave multi-staff parts untouched.
- Clef controls: when the chart's XML has `maxStaves > 1`, disable the Treble/Bass buttons and show a one-line hint ("Multi-staff score: clef override unavailable"). Keep the 52px touch targets.
- Acceptance:
  - A two-staff fixture with a Bass override keeps its G and F clefs.
  - Single-staff fixtures behave exactly as before.
- Tests (`src/musicxml/mxlArchive.test.ts`): use an inline two-staff XML snippet, not a new copyrighted fixture.

**Phase 1 verification:** `npm run typecheck && npm run lint && npx vitest run src/services/bundleService.test.ts src/musicxml/mxlArchive.test.ts`, then `npm test`.

### Phase 2: Setlist export plan & packets (G4, G5 placeholder)

**2a. Export plan (G4)**: `src/services/setlistExportService.ts`, `src/components/SetlistExportModal.tsx`
- Add row status `'native-musicxml'`, checked **before** sibling/PDF resolution: `chart.musicXmlChart` → `nativeCount += 1`, `resolvedChartId: chart.id`, `sourceLabel: 'Lead Sheet'`.
- Skip MusicXML charts when collecting `neededPdfIds` (~L254), as is already done for iReal.
- `SetlistExportModal`: label the row (e.g. "Lead sheet: transposes on device"). The page estimate counts 1 page, matching the iReal case at ~L150.
- Acceptance: a setlist containing a MusicXML chart previews with zero `missing` rows and needs no PDF blobs for it.

**2b. Compact packet (G4)**: `src/services/bundleService.ts`, `exportCompactSetlistPacket` (~L904)
- Treat `resolvedChart.musicXmlChart` exactly like `chordChart`: clone it as a native chart (`bookId: undefined`, `projectIds: []`) and keep the item pointing at the clone.
- Acceptance: the packet contains the chart with intact `musicXmlChart.xml`, and the item is not a placeholder. Covered by a test in `bundleService.test.ts`.

**2c. PDF setlist export placeholder (G5)**: `src/workers/setlistPacketCore.ts`
- Emit a **placeholder card page** (the intended long-term behavior; see Deferred) for MusicXML items with the title, the target key, and "Lead sheet — open in HipFolio to view". Use the same visual path as `kind: 'placeholder'` items, never a silent skip, and include the item in the table of contents.
- Acceptance: a PDF export of a setlist with a lead sheet has one card page in order, and its TOC lists the tune.

**Phase 2 verification:** `npm run typecheck && npm run lint && npx vitest run src/services/setlistExportService.test.ts src/services/bundleService.test.ts src/workers/`, then `npm test` and `npm run test:pwa`. The PDF export runs offline through the SW.

### Deferred: Engrave lead sheets into PDF exports

**Not planned** (user decision): the 2c card page is the PDF behavior. Notes, kept for if this is ever picked up:

- OSMD can't run inside `exportWorker`. It builds its output with `document.createElement`/`createElementNS` and sizes text with VexFlow's SVG `getBBox()`, which needs a rendered page. Running it in a worker would mean a fake DOM environment plus patched text measurement, which is too fragile.
- Viable route: engrave on the main thread (the export modal is open anyway), one tune at a time for iPadOS memory, and hand the result to the worker to embed in the PDF.
  - *Raster:* `canvas` → PNG at about 200–300 dpi. Simple; bigger files and softer print.
  - *Vector:* walk OSMD's SVG and turn its paths into `pdf-lib` `drawSvgPath` calls and its `<text>` into embedded-font text. Music symbols are already drawn as paths. Crisp and small, and checkable with the glyph-matrix diffing tools. More work.
- Verovio (WASM, no DOM) can run in a worker, but it costs an 8.3 MB download and engraves differently from what's shown on stage. Not a reason to keep it.

## Out of scope

- Removing Verovio. That's a separate decision, tracked in the branch notes.
- Content-addressed blob storage for MusicXML (see Background).
- URL-hash/QR sharing of lead sheets (`feat/url-hash-setlist-sharing`).
- Editing MusicXML in-app.

## Open questions

1. ~~Phase 3: card page vs. engraved export?~~ **Resolved:** the card page stays; engraving is deferred.
2. **G3 scope:** should setlist bundles include a song's lead sheet even when the setlist slot uses a different edition (current spec: yes, project-scoped)? Or only when the slot itself is the lead sheet?

## Status

- [ ] 1a Import dedup (G1)
- [ ] 1b Preview counts + setlist siblings (G2, G3)
- [ ] 1c Multi-staff clef guard (G6)
- [ ] 2a Export plan `native-musicxml` (G4)
- [ ] 2b Compact packet native MusicXML (G4)
- [ ] 2c PDF placeholder card (G5)
- [—] Engrave into PDF (deferred)
