# Sheet Music PWA — Architecture & Project Plan

## 1. Goals & Core Pain Points Solved
- **Zero-duplicate library:** Content-addressed PDF storage (SHA-256) prevents spurious duplicate files and version confusion.
- **PC + iPad ergonomics:** Same web app runs on desktop (bulk add/delete, multi-select, project organization, setlist assembly) and iPad (offline Home Screen PWA, finger-friendly stage UI with 52px+ touch targets, no Apple Pencil required).
- **iGigBook compatibility:** Native `.igbset` import (both flattened and multi-file) plus portable `.igbset` export (shipped).
- **Resilient fakebook indexing & shareable books:** Separates logical *Books/Indexes* from physical *PdfFiles* (with piecewise page-offset calibration). Lets you swap in a cleaner scan, share indexes with friends who have different PDF hashes, and use one index across C/Bb/Eb/Bass editions of the same book.
- **Logical Song grouping & transposition:** Separates canonical *Songs* from specific *Charts* (book/edition, `key`, and `writtenFor` instrument transposition). Supports multi-version song search, sibling-edition switching, and live 12-key transposition for chord charts. Static 12-key PDF layout metadata, limited page resolution, and export plumbing already exist; a general static-PDF Stage key picker is not planned for now.
- **Free & easy sharing:** Static HTTPS PWA—friends open a URL and tap *Add to Home Screen* ($0, no App Store hoops).

**Status vocabulary:** A feature is **complete** only when its user-facing UI/workflow, persistence, relevant transfer behavior, tests, and docs exist. Schema, storage, resolver, or bundle-field support alone is a **foundation**.

---

## 2. Tech Stack
- **UI Framework:** Preact + TypeScript + `@preact/signals` + Vite
- **Styling:** Native 2026 CSS + CSS Modules (`.module.css` + `tokens.css` custom properties for stage dark mode / daylight mode, native nesting, `100dvh`, safe-area insets)
- **Local Metadata DB:** Dexie.js (IndexedDB), with two metadata banks for atomic restore publication
- **Schema Validation / Serde:** Zod (`zod`) — single source of truth for TS types (`z.infer`) and runtime validation at import/export/migration/write boundaries
- **Binary PDF Storage:** OPFS (Origin Private File System), keyed by `sha256` hash (with IndexedDB fallback)
- **ZIP Bundles:** `fflate` for `.gigbundle` import/extraction and Project Book ZIP drops; native `CompressionStream` in the export worker for ZIP creation
- **PDF Rendering:** `pdfjs-dist` (Web Worker) wrapped behind a `PdfRenderer` interface
- **Annotations (MVP in progress):** Native SVG and CSS Modules, with coordinates normalized (`0.0–1.0`) to the uncropped PDF page. No drawing dependency. The current spike renders supported marks and prototypes freehand input behind a default-off, device-local toggle in Settings → Experimental Features. The full editing workflow is not shipped.
- **PDF Merging / Export (shipped):** `pdf-lib` plus the repository's custom `src/workers/minimalTtfFontkit.ts` for chord-chart TTF embedding
- **Drag & Drop (shipped):** Native HTML drag-and-drop in the Setlist Editor; no drag-and-drop framework dependency
- **PWA / Offline:** `vite-plugin-pwa` (Workbox, `registerType: 'prompt'`)
- **Linting & Formatting:** Biome (`@biomejs/biome`)
- **Hosting:** Static HTTPS (Cloudflare Pages / GitHub Pages)

---

## 3. Core Data Model

```ts
type InstrumentTransposition = 'C' | 'Bb' | 'Eb' | 'Bass';
type PitchClass = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11; // C=0 .. B=11

interface MusicalKey {
  pitchClass: PitchClass;     // Canonical 0..11 for enharmonic-safe matching (Db == C#)
  display: string;            // Preferred spelling (e.g. "Eb", "F#m", "Cm")
  quality: 'maj' | 'min';
}

// Existing layout metadata; preserve opaquely in transfer and leave resolver behavior intact
interface TwelveKeyLayout {
  order: PitchClass[];        // e.g. chromatic [0,1,2...11] or circle of 4ths [0,5,10,3...]
  pagesPerKey: number;        // Usually 1 (or 2 for 2-page charts)
  baseKey: PitchClass;        // Key of the first page in each song block (e.g. 0 = C)
}

// Piecewise page calibration anchor for fake books with missing/extra pages
interface PageAnchor {
  bookPage: number;   // Printed / indexed page number (e.g. 1, 85, 210)
  pdfPage: number;    // Actual 1-indexed page in this specific PDF (e.g. 13, 96, 219)
  note?: string;      // Optional e.g. "Missing photo before p.85"
}

// 1. Logical Book / Edition (index metadata, decoupled from any single PDF hash)
interface Book {
  id: string;              // Stable UUID (or canonical slug for shared indexes)
  title: string;           // e.g. "The Real Book 6th Ed", "Sher New Real Book Vol 1"
  igbBookCode?: string;    // Optional iGigBook book code (e.g. "realbk1")
  indexVersion?: number;   // Curated/shared index version for non-destructive updates
  twelveKeyLayout?: TwelveKeyLayout; // Present if this book contains all 12 keys per song
  projectIds: string[];    // Primary project grouping (e.g. "Cover Gigs")
  updatedAt: number;
}

// 2. Physical PDF file (content-addressed in OPFS, never duplicated)
type PdfKind = 'standalone' | 'fakebook' | 'flattened-setlist';

interface PdfFile {
  id: string;              // SHA-256 hash of PDF bytes
  kind: PdfKind;           // Distinguishes 1-song PDFs vs indexed fakebooks vs flattened .igbset PDFs (default 'standalone')
  filename: string;        // Canonical display name
  aliases: string[];       // Other filenames seen in imports (e.g. "set_dec 2026.pdf")
  pageCount: number;
  byteSize: number;
  bookId?: string;         // Optional link to a logical Book (multiple PDFs—e.g. C/Bb/Eb or newer scan—can link to one Book)
  ownerSetlistId?: string; // Setlist that owns an imported/sliced PDF (e.g. flattened .igbset)
  writtenFor: InstrumentTransposition; // Transposition of this specific PDF ('C', 'Bb', 'Eb', 'Bass')
  twelveKeyLayout?: TwelveKeyLayout;   // Existing PDF-level layout; takes precedence where the resolver supplies a Book fallback
  projectIds: string[];    // For standalone PDFs not belonging to a Book
  pageAnchors: PageAnchor[]; // Sorted by bookPage; per-PDF calibration for missing photos/TOC drift
  missingBookPages?: number[]; // Printed pages known to be absent from this scan
  createdAt: number;
  updatedAt?: number;
}

// 3. Logical Song (canonical musical work, groups multiple Charts across books/keys)
interface Song {
  id: string;              // Stable UUID
  title: string;           // Canonical display title (e.g. "Pensativa")
  normalizedTitle: string; // Lowercase/stripped key for fast auto-matching & dedupe
  composer?: string;
  lyricist?: string;
  year?: number;           // Year of composition / first publication (useful for era & US public-domain filtering)
  copyrightStatus?: 'public-domain' | 'copyrighted' | 'unknown'; // Optional explicit override
  aliases: string[];       // Alternate spellings/titles (e.g. "Pensativa (DAus)")
  tags: string[];          // Musical traits shared across versions (e.g. ["jazz-waltz", "standard"])
  updatedAt: number;
}

// 3b. Chord-chart payload (live-transposing ireal chord charts)
interface ChordChart {
  sourceFormat: 'ireal';
  rawProgression: string;
  preferredKey?: MusicalKey;
  style?: string;
  tempo?: number;
  repeats?: number;
}

// 4. Chart (a specific realization of a Song inside a Book or standalone PdfFile)
interface Chart {
  id: string;                 // Stable UUID (survives PDF replacement)
  songId: string;             // FK -> Song.id
  bookId?: string;            // FK -> Book.id (for indexed fakebooks; resolves to PdfFile by bookId + writtenFor)
  pdfId?: string;             // FK -> PdfFile.id (for standalone PDFs, flattened .igbset, or direct override)
  label?: string;             // Distinguishes editions (e.g. "DAus Book 22", "Sher Vol 1", "Quartet Arr.")
  key?: MusicalKey;           // Key of this chart (concert key for chord charts; printed key metadata otherwise)
  writtenFor?: InstrumentTransposition; // Overrides PdfFile.writtenFor for standalone charts
  bookPage?: number;          // Logical/printed page (resolved via PdfFile.pageAnchors)
  pdfStartPage?: number;      // Explicit 1-indexed PDF page (standalone, flattened .igbset, or 1-off override)
  pdfPages?: number[];        // Optional explicit page list for non-contiguous scans (e.g. [96, 98])
  pageCount: number;          // Number of pages in this chart
  chordChart?: ChordChart;    // Present for live-transposing chord charts
  supersededPdfHashes: string[]; // SHA-256s of older PDFs replaced by newer versions (used for stale re-import detection)
  projectIds: string[];       // Optional chart-level project tags (unioned with Book/PdfFile.projectIds)
  tags: string[];             // Chart-specific tags (e.g. ["vocal-key", "has-intro"])
  updatedAt: number;
}

// 5. Project (organizes groups of Books/PDFs, cherry-picked charts, & setlists per band/gig)
interface Project {
  id: string;
  name: string;
  color: string;
  updatedAt?: number;
}

// 6. Setlist (ordered gig list with sections, charts, and chartless placeholders)
type SetlistItem =
  | {
      id: string;
      kind: 'section';
      title: string;          // e.g. "Set 1", "Set 2", "Alternates", "Encore Options"
    }
  | {
      id: string;
      kind: 'chart';
      chartId: string;
      targetKey?: MusicalKey; // Optional per-gig transposed key memory
      instrumentOverride?: InstrumentTransposition; // Per-slot horn override
      tempo?: string;         // Per-slot tempo label (e.g. "Med Swing ~140")
      note?: string;          // e.g. "Bass intro, 2x on solos"
    }
  | {
      id: string;
      kind: 'placeholder';
      title: string;          // Chartless tune; activate its Stage Card when a turn reaches this slot
      songId?: string;        // Optional link to a logical Song
      key?: MusicalKey;
      tempo?: string;         // e.g. "Med Swing ~140"
      note?: string;          // Large stage notes shown on the placeholder card
      sourceHint?: {          // Optional source slice info from flattened .igbset imports
        pdfFilename: string;
        startPage: number;
        pageCount: number;
      };
    };

interface Setlist {
  id: string;
  name: string;
  projectId?: string;
  items: SetlistItem[];
  updatedAt: number;
}

// 7. Legacy AudioTrack (storage/bundle foundation only — import/attachment/playback workflow deferred)
interface AudioTrack {
  id: string;                 // SHA-256 hash of audio bytes in OPFS
  songId?: string;            // Optional link to logical Song
  chartId?: string;           // Optional link to specific Chart
  projectIds: string[];
  filename: string;
  title: string;
  mimeType: string;           // e.g. "audio/mpeg", "audio/mp4"
  durationSec?: number;
  createdAt: number;
}

// 8. Annotations (bundle v1 transfer record; editing MVP in progress)
interface PageAnnotation {
  id: string;
  chartId: string;            // Survives PDF replacement; no automatic realignment
  pageIndex: number;          // 0-indexed page within the chart, not the absolute PDF page
  kind: string;               // V1: stroke, highlight, text, stamp
  data: Record<string, unknown>;
  updatedAt: number;
  payloadVersion?: number;    // New writes require a valid v1 payload
  [key: string]: unknown;     // Preserve opaque transfer fields, kinds, and versions
}
```

`src/model/schemas.ts` is the canonical source for these schemas and their inferred types (including `AppSettings`, curated-index schemas, and the portable bundle envelope).

### Smart Import & Project Book Re-Import Flow
1. **Single / Batch PDF Import & Project Book Re-Sync:**
   - Drop a folder, ZIP, or multi-select of PDFs into a Project.
   - **Exact SHA-256 match** against an active chart in the project → *Unchanged*. A hash found in any Chart's `supersededPdfHashes` is classified *Stale* first and skipped by default.
   - **Updated** generally requires a fuzzy title/song match to an existing standalone Chart in the target Project with the **same horn transposition** and a different, not-yet-registered PDF. A new horn edition is *New*. Classification exception: if the different hash is already registered but no active Chart in the target Project references it, the existing-PDF branch classifies it *New* before the same-horn replacement check.
   - **Replace** keeps `Chart.id`, setlist references, project membership, tags, and annotation references, and pushes the old hash to `supersededPdfHashes`. It resets `pageCount` from the new PDF, sets `pdfStartPage` to 1, and clears `pdfPages`; review page ranges after replacement. *Keep Both* and *Skip* are also available.
   - **Manage Books → relink scan** records the replaced hash only on affected Book charts, clears matching overrides, preserves unrelated overrides and calibration, and retains the old unlinked PDF row and blob. Project Book re-import classifies the old hash as *Stale* when an affected chart recorded it. Relinking rejects an incoming hash already recorded by an affected chart before writing anything. If no charts are eligible, the relink can proceed without writing chart history, guaranteeing stale classification, or blocking reactivation.
   - **Batch Diff Summary:** Shows *Unchanged / Updated / New / Stale* counts with **Apply All** (never auto-deletes charts missing from the drop).
2. **Paste-to-Setlist (for Google Docs / email / text setlists):**
   - Paste a plain-text setlist (including `"Set 1:"`, `"Set 2:"`, `"Encore:"` headers).
   - Auto-creates `section` items, fuzzy-matches tune lines to charts in the active Project (with fallback to All Projects), and turns unmatched lines into `placeholder` items (1-tap linkable later).

### Page Resolution Algorithm (`resolveChartPdfPages`)
**Standard path (no active 12-key layout):**
1. If `chart.pdfPages` is set, use those exact page numbers.
2. Else if `chart.pdfStartPage` is set, use that as the first page and return `pageCount` consecutive pages.
3. Otherwise, resolve `chart.bookPage` against `pdfFile.pageAnchors`:
   - Find the anchor with the greatest `bookPage <= chart.bookPage`.
   - `pdfPage = anchor.pdfPage + (chart.bookPage - anchor.bookPage)`.
   - If no anchor exists at or before `chart.bookPage`, fall back to `chart.bookPage`.

**Active 12-key path:** When a layout and target written key are available, the resolver uses only the **first** `pdfPages` entry as the block base (or `pdfStartPage`, calibrated `bookPage`, then page 1), adds the key offset, and returns `pagesPerKey` pages. Stage currently passes **PDF-level** `PdfFile.twelveKeyLayout`. Merged/individual/iGigBook exports in `setlistPacketCore` pass `pdfFile.twelveKeyLayout ?? book?.twelveKeyLayout`; **Compact Gig Packet** supplies no explicit layout and therefore honors only a PDF-level layout, not the Book-level fallback.

**Fix Page UX:** When reading directly from a Book with a linked fakebook PDF (not from a setlist or audible), the HUD's **Fix Page** control supports `-1` / `+1` nudges, whole-book or from-here anchors, single-chart overrides, and missing-page markers.

### Transposition & 12-Key Resolution
- **Shipped — chord charts:** Live 12-key key picker in the Stage HUD for chord-chart Charts, including concert-to-written instrument transposition (`C = +0`, `Bb = +2`, `Eb = +9`), per-slot instrument override, saving a preferred/default chart key, and saving a target key to a setlist slot.
- **Shipped — static PDFs:** Sibling editions (e.g. `C`, `Bb`, `Eb`, `Bass` Charts for one Song) can be switched for the current session, with called-key guidance (a `"PLAY IN X"` banner when a setlist slot's called key differs from the static PDF's written key). There is no unified static-PDF 12-key Stage key picker.
- **Foundation / limited Stage integration — static 12-key PDFs:** `TwelveKeyLayout` schema, page-offset math, concert-to-written conversion, and export plumbing exist. Paged and ribbon Stage readers already pass **PDF-level** layouts plus the slot/chart key and resolved PDF instrument, so those layouts can affect displayed pages today. Stage has no general static-PDF key picker and does not pass **Book-level** layouts. Merged/individual/iGigBook exports honor the Book-level fallback; Compact Gig Packet does not.
- **Setlist Key Memory:** `SetlistChartItem` can optionally store a `targetKey?: MusicalKey` so a band's setlist remembers *"All of Me in Ab"* for that gig without duplicating the chart.

---

## 4. Core Views
1. **Library & Projects View:** Responsive sidebar (Projects + Setlists), instant song-grouped search with a persistent query and accessible clear control (named Projects show local matches followed by **Other projects**; sidebar **All Projects** is the normal global view), PC multi-select bulk actions (add to setlist, assign to project, delete), and smart Project Book batch re-import dropzone with Unchanged/Updated/New/Stale diff summary and Replace/Keep Both/Skip decisions.
2. **Setlist Editor View:** Split-pane on PC (searchable library + drag-and-drop setlist with Section headers and Chartless Placeholders), **Paste-to-Setlist** text importer, oversized touch rows on iPad, and per-tune stage notes, tempos, target keys, and horn overrides.
3. **Stage Chart Reader View (Finger-First):**
   - **Reading Modes:** Horizontal Scroll (default), Vertical Scroll, and Paged; for PDF reading, the HUD mode control cycles Horizontal → Vertical → Paged (hidden on chord charts).
   - **Portrait:** 1-page fit with an optional, dismissible *"Rotate for 2-page spread"* cue on 2+ page charts.
   - **Landscape:** 2-page side-by-side PDF spreads. Pinch/double-tap zoom and pan already ship. The annotation spike renders ink in Paged and both Ribbon layouts and hands off a discarded one-finger draft to two-finger pinch/pan; physical iPad QA is still required.
   - **Multi-page (>2 pages):** Horizontal or Vertical continuous scroll, or Paged advancement with configurable landscape turn/spread steps.
   - **Chartless Placeholders:** Placeholder items render high-contrast **Stage Cards** with title, key, tempo, and notes. Paged presents a full-stage card; ribbon layouts can use half-width landscape tiles. Turns activate each item in both directions across reading modes. Multi-page horizontal turns traverse consecutive PDF pages of the same item and stop on the first boundary slide they reach. Vertical turns activate each tile, including the second tile of a paired row.
   - **HUD & Audibles:** Context-dependent tap-zone HUD with Setlist Drawer, quick library search and "Return to Setlist", live 12-key picker for chord charts, sibling-edition picker and called-key guidance for static PDFs, direct-Book **Fix Page** calibration, and Screen Wake Lock.
4. **Backup / Transfer & Settings View:** Full `.gigbundle` (ZIP + PDFs) & metadata-only `.json` export/import (manual PC ↔ iPad transfer), Bluetooth HID pedal key-learning, reading-mode and margin auto-crop settings, Orientation Cue toggle, "Offline Ready ✓" verification badge, and storage usage readout.

---

## 5. Phased Roadmap
Implementation handoff specs for every roadmap item and the parallel component refactor are indexed in [`docs/specs/`](./docs/specs/README.md).

- **Phase 1 — Gig MVP (P0 correctness blockers resolved):** The PWA shell, OPFS/Dexie SHA-256 dedupe, `.igbset` + PDF import, Project batch diff/replace, Library/Projects/Setlists, Stage Reader, granular export/import, and prompt-to-update flow are implemented. The parser and import unit suites and the full Playwright suite use byte-verified, committed synthetic fixtures ([Spec 03](./docs/specs/archive/03-synthetic-e2e-fixtures-ci.md)). CI runs the main suite on desktop Chromium and iPad WebKit and keeps a separate Chromium-only production PWA smoke suite. Scoped book-scan history and item-ordered navigation are implemented and regression-tested (see `docs/USE_CASES.md`).
- **Phase 2 — Stage Polish (In Progress):**
  - **SHIPPED:** [Spec 11 setlist curation](./docs/specs/archive/11-setlist-curation.md): preview exact editions in the Setlist Editor and send the displayed chart from the browsing reader to a saved setlist without losing your page.
  - **SHIPPED:** Bluetooth HID pedal "Learn" mode; CSV & PDF-outline fakebook index importers; curated versioned `public/indexes/` catalog with non-destructive updates; `PageAnchor` / missing-page calibration UI; margin auto-crop; scoped/full `.gigbundle` transfer; Horizontal, Vertical, and Paged reading modes.
  - **ACTIVE, NOT SHIPPED:** Stage annotations ([Spec 04](./docs/specs/04-stage-annotations.md)) have a validated v1 write boundary, lossless opaque transfer, and a page-alignment/gesture spike. The full editing tools, selection/delete, session Undo, and export warnings remain pending. Chart arrangement notes and arbitrary external HTTP(S) reference links ([Spec 07](./docs/specs/07-chart-arrangement-notes-links.md)), including music-service links, are planned; links are the lightweight alternative to local audio.
  - **CLOSED — WON'T DO:** [Spec 08 live setlist tracking](./docs/specs/archive/08-live-setlist-tracking.md). Use Stage backtracking and direct slot jumps, or rearrange the saved list and restart at the desired row from the Setlist Editor. No played markers or temporary Stage draft order are planned.
  - **DEFERRED — WON'T DO for now:** Local reference-audio import, attachments, and playback ([Spec 05](./docs/specs/05-reference-audio.md)); preserve existing legacy records and bundle fields without conversion. Further static 12-key PDF work ([Spec 06](./docs/specs/06-static-twelve-key-pdf-stage.md)) is blocked by encrypted-source, circumvention, and other IP concerns; the MusicXML spike is larger than desired. Existing layout metadata and limited resolver/export behavior remain intact. Live 12-key Stage transposition for chord charts and sibling editions for static PDFs are already shipped.
- **Phase 3 — Ecosystem & Sync:** Portable `.igbset` and merged/PDF exports are **complete (shipped)**. Optional pure-client incremental cloud backup & sync behind a pluggable **`RemoteSyncStore`** adapter (`listRemoteBlobs`, `getBlob`, `putBlob`, `getManifest`, `putManifest`) is **not started**; the adapters below are options, not current capabilities. Because PDF and existing legacy audio blobs are immutable and SHA-256 content-addressed (`blobs/<sha256>.bin`), sync would transfer only new blobs plus the compact `manifest.json` (~250 KB gzipped) and reuse `bundleService.ts`'s non-destructive merge engine. Candidate adapters (zero backend server, user owns their storage):
  - **Dropbox / OneDrive / Google Drive (`drive.file` scope)** via pure browser PKCE/GIS OAuth (works on Desktop, Android, and iPadOS Safari).
  - **Bring-Your-Own S3-Compatible (Cloudflare R2 / Backblaze B2) or WebDAV** (Nextcloud / Synology NAS) for power users with zero OAuth review.
  - **Local Sync Folder (`showDirectoryPicker`)** as a Desktop Chromium companion for existing iCloud/Dropbox/Syncthing folders.
  - **Optional Delta `.gigbundle` export** (`sinceTimestamp`) for offline incremental transfers, plus optional tombstones (`deletedIds`) if cross-device delete propagation is desired.
- **Initial sync milestone:** Implement **Dropbox** first. Done means a two-device first sync, a repeat sync that uploads no unchanged blobs, and a concurrent-edit test proving stable-ID and timestamp merging without deleting unrelated local data (with unresolved conflicts surfaced). Delta bundles and tombstones are outside that initial milestone.

---

## 6. Cross-Platform Parity, Migration, Shared Indexes & Updates

### A. PC / iPad / Android Feature Parity
- **Import/export reliability:** Spec 14 shipped under a [revised host cutover gate](docs/qa/resumable-restore-qualification.md#release-checks). The maintainer closed [Spec 12](docs/specs/archive/12-cross-platform-transfer-reliability.md) after hands-on iPad testing, without signing off every platform or workflow combination. Revisit the relevant device and workflow if a transfer bug is reported; browser emulation remains regression coverage, not device evidence.
- **No intentional platform gating for shipped workflows:** Bulk editing, Project Book re-import, Paste-to-Setlist, Stage Reader, chord-chart transposition, sibling-edition switching, and export/import have no intentional platform gating across PC, iPadOS Safari, and Android Chrome.
- **Active roadmap features follow the same rule:** Stage annotations and chart arrangement notes/external reference links must follow the same no-platform-gating rule.
- **Adaptive ergonomics only:** Use CSS `@media (pointer: coarse)`, `@container` queries, and viewport breakpoints to adjust touch-target sizing (`>= 52px` on touch) and split-pane vs. drawer layouts—never hide capabilities on mobile or desktop.

### B. Granular Portable Migration (`.gigbundle` / `.json`)
- Single versioned envelope (`schemaVersion: 1`) supporting 4 export scopes. **Include PDF & Audio files** controls binary blobs (the audio part of the label refers only to existing legacy audio blobs in scopes that include them; no new local audio workflow is planned). Disabling it produces JSON, except the Setlist Export dialog's **Setlist Sync**, which deliberately produces a metadata-only `.gigbundle` ZIP. Actual scope contents are:
  1. **`full`** — all Projects, Books, PdfFiles, Songs, Charts, Setlists, Settings, and any stored AudioTrack/PageAnnotation records; blob inclusion packages available PDF/audio bytes.
  2. **`project`** — the Project plus associated Books, Charts, Songs, PdfFiles, Setlists, matching annotations, and matching audio records; no Settings.
  3. **`setlist`** — the Setlist, its Project when present, referenced Charts/Songs/Books/PdfFiles, eligible standalone horn siblings, and directly referenced Chart annotations; **no audio tracks**. Blob inclusion controls source PDF bytes. **Compact Gig Packet** is a separate format containing only needed pages and live chord charts, with no annotations or audio; its 12-key resolution honors PDF-level layouts but not the Book-level fallback used by merged/individual/iGigBook exports.
  4. **`books`** — Book/Song/Chart index metadata. With blobs disabled it contains no PdfFile records; with blobs enabled it includes linked scans, so this scope is not inherently scan-free.
- **Idempotent merge on import:** Matches blobs by SHA-256 and merges entities by stable UUID + `updatedAt` without wiping unrelated local data. For an existing PDF hash, strictly newer incoming `updatedAt` wins for page anchors/missing pages; otherwise nonempty local calibration wins and empty local fields are backfilled. Existing app Settings are preserved; a Full backup can supply Settings when no local `app` record exists.

### C. Shared Fakebook Indexes (Distribution & Non-Destructive Updates)
- Ship optional curated indexes as static versioned JSON under `public/indexes/` (indexed by a lightweight `public/indexes/manifest.json`), plus CSV and PDF-outline index importers (shipped).
- Use **deterministic `bookId` slugs** (e.g. `book:realbk6`) and `indexVersion` numbers so updating an index patches `Song`/`Chart` metadata (e.g. fixed titles, added `year`/`composer`/`key`) **without touching** the user's linked `PdfFile`, `pageAnchors`, `Setlist`s, or stored annotations.

### D. Resumable ZIP Restore (Spec 14, Shipped)
- Onboarding, Library, Transfer, and supported shared-file intake use the resumable `.gigbundle` path by default. Preview and import share a validated ZIP index and manifest; actual JSON imports remain on the legacy metadata path. Bundle exports still emit portable envelope v1.
- New bytes are written to isolated OPFS objects or bounded IndexedDB chunks, proved after storage, and recorded in durable receipts. Already verified work can survive reopening; reselect the backup only when payload bytes are needed. Normal Stage reads and exports resolve published locators, with legacy files still readable. A local proof that allows skipping a ZIP entry does not validate the skipped archived bytes.
- Dexie v4 adopts the original metadata tables as bank A. Restore stages the merged library and locator catalog in the inactive bank; bounded batches and receipts allow resumption. An atomic transaction flips the active bank and records publication. If refreshing the UI fails after commit, retry refresh rather than reimporting. The prior bank is retained until reused; publication does not copy legacy PDF bytes.
- For a cutover incident, use the [schema-compatible rollback runbook](docs/qa/resumable-restore-qualification.md#candidate-and-rollback-runbook), not an older schema-unaware build or a storage reset. The [implementation record](docs/specs/archive/14-restore-implementation-plan.md) is archived; the runbook retains scale and device procedures for future regressions.

### E. App Updates & Data Migrations (Gig-Safe)
- **PWA updates:** `vite-plugin-pwa` is configured with `registerType: 'prompt'` (shipped; never silent reload mid-gig). A non-intrusive *"Update available — Reload"* banner appears in Library/Settings (suppressed in Stage Reader).
- **Schema migrations:** Dexie `version(2)` adds private objects, bounded chunks, selected locators and a reset fence; v3 adds the restore journal and receipts; v4 adds bank B and publication control. A populated v1 library upgrades in place without moving legacy blobs. The guarded, idempotent instrument-transposition startup migration remains. Database versions are independent of the portable bundle: `migrateBundle(raw)` defaults an absent bundle version to 1, validates v1, and rejects unsupported versions. A future envelope change needs its own backward-compatible migration.

---

## 7. Known PWA Limitations, Mitigations & Escape Hatches

| Area | Platform Limitation | Current Mitigation / Escape Hatch |
| :--- | :--- | :--- |
| **Share / "Open With..."** | iPadOS PWAs cannot appear in Mail/Messages *"Share → Open in..."* (Android PWAs *do* support Web Share Target). | On iPad: Save to Files (1 tap) → Import from PWA (opens *Recents*). On Android: the shipped manifest registers `share_target`, with the service worker share inbox handling incoming files. |
| **External Folder Sync** | Browsers cannot watch iCloud Drive / Google Drive folders in the background. | **Project Book Batch Re-Import** (folder/ZIP drop → SHA-256 diff summary → 1-click Apply), plus optional Phase 3 cloud sync (not started). |
| **Storage Eviction** | Home Screen PWAs bypass Safari's 7-day cap, but extreme low-disk pressure can still cause iPadOS to reclaim browser storage. | Request `navigator.storage.persist()`, show *"Offline Ready ✓"* status, and provide 1-tap `.gigbundle` / `.json` backups (plus optional Phase 3 cloud sync, not started). |
| **Canvas GPU Memory** | iPadOS Safari caps total canvas backing memory (~256–384 MB); leaking canvases crashes/reloads tabs. | Cap render scale at `2x`, maintain a small LRU cache (3–4 pages), and explicitly zero-out evicted canvases (`width = 0; height = 0`). |
| **Cold-Page PDF Speed** | `pdf.js` can be slower than native `PDFKit` on huge 500-page scanned fakebooks. | Web Worker rendering + background pre-render of `[page-1, page, page+1]` & next-tune page 1. Keep all rendering behind a pluggable **`PdfRenderer`** interface so we can swap to **PDFium-WASM** in-browser or native **`PDFKit` / Android `PdfRenderer`** if ever wrapped in a thin Capacitor/WKWebView shell. |
| **Bluetooth / MIDI** | No Web MIDI or proprietary BLE (e.g. AirTurn *AirDirect*) on iPadOS Safari; HID pedals may hide the virtual keyboard. | Support standard Bluetooth/USB **HID keyboard** pedals via `keydown` + "Learn Pedal" mapping. |
| **Orientation Lock** | iPadOS Safari ignores `screen.orientation.lock()`. | Respect physical rotation + show an optional non-blocking *"Rotate for 2-page spread"* cue on 2+ page charts. |
| **Apple Pencil Feel** | The Pointer Events spike does not implement native `PencilKit` prediction or pressure-sensitive ink. | Annotation tools are designed for finger-first input; validate native multi-touch handoff separately in Safari and the installed PWA. |
