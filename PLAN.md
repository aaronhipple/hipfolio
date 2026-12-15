# Sheet Music PWA — Architecture & Project Plan

## 1. Goals & Core Pain Points Solved
- **Zero-duplicate library:** Content-addressed PDF storage (SHA-256) prevents spurious duplicate files and version confusion.
- **PC + iPad ergonomics:** Same web app runs on desktop (bulk add/delete, multi-select, project organization, setlist assembly) and iPad (offline Home Screen PWA, finger-friendly stage UI with 52px+ touch targets, no Apple Pencil required).
- **iGigBook compatibility:** Native import of `.igbset` setlists (both flattened and multi-file), plus planned reverse export.
- **Resilient fakebook indexing & shareable books:** Separates logical *Books/Indexes* from physical *PdfFiles* (with piecewise page-offset calibration). Lets you swap in a cleaner scan, share indexes with friends who have different PDF hashes, and use one index across C/Bb/Eb/Bass editions of the same book.
- **Logical Song grouping & 12-key transposition:** Separates canonical *Songs* from specific *Charts* (book/edition, `concertKey`, and `writtenFor` instrument transposition). Supports both multi-version song search and iGigBook-style 12-key PDF transposition—including automatic concert-to-written transposition for Bb/Eb players reading from a 12-key C book.
- **Free & easy sharing:** Static HTTPS PWA—friends open a URL and tap *Add to Home Screen* ($0, no App Store hoops).

---

## 2. Tech Stack
- **UI Framework:** Preact + TypeScript + `@preact/signals` + Vite
- **Styling:** Native 2026 CSS + CSS Modules (`.module.css` + `tokens.css` custom properties for stage dark mode / daylight mode, native nesting, `100dvh`, safe-area insets)
- **Local Metadata DB:** Dexie.js (IndexedDB)
- **Schema Validation / Serde:** Zod (`zod`) — single source of truth for TS types (`z.infer`) and runtime validation at import/export/migration/write boundaries
- **Binary PDF Storage:** OPFS (Origin Private File System), keyed by `sha256` hash (with IndexedDB fallback)
- **ZIP Bundles:** `fflate` (`.gigbundle` export/import and Project Book ZIP drops)
- **PDF Rendering:** `pdfjs-dist` (Web Worker) wrapped behind a `PdfRenderer` interface
- **Annotations (Phase 2):** Normalized (`0.0–1.0`) transparent SVG overlay on top of `<canvas>` + `perfect-freehand` + finger-friendly stamps
- **PDF Merging / Export (Phase 3):** `pdf-lib`
- **Drag & Drop:** Framework-agnostic (`@atlaskit/pragmatic-drag-and-drop` or pointer-based sorting)
- **PWA / Offline:** `vite-plugin-pwa` (Workbox)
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

// Optional metadata for 12-key transposition PDFs (e.g. chromatic or circle-of-fourths layout)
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
  writtenFor: InstrumentTransposition; // Transposition of this specific PDF ('C', 'Bb', 'Eb', 'Bass')
  twelveKeyLayout?: TwelveKeyLayout;   // Overrides Book.twelveKeyLayout if needed
  projectIds: string[];    // For standalone PDFs not belonging to a Book
  pageAnchors: PageAnchor[]; // Sorted by bookPage; per-PDF calibration for missing photos/TOC drift
  createdAt: number;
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

// 4. Chart (a specific realization of a Song inside a Book or standalone PdfFile)
interface Chart {
  id: string;                 // Stable UUID (survives PDF replacement)
  songId: string;             // FK -> Song.id
  bookId?: string;            // FK -> Book.id (for indexed fakebooks; resolves to PdfFile by bookId + writtenFor)
  pdfId?: string;             // FK -> PdfFile.id (for standalone PDFs, flattened .igbset, or direct override)
  label?: string;             // Distinguishes editions (e.g. "DAus Book 22", "Sher Vol 1", "Quartet Arr.")
  key?: MusicalKey;           // Key of this chart (written key if 12-key PDF; concert key for standard C charts)
  writtenFor?: InstrumentTransposition; // Overrides PdfFile.writtenFor for standalone charts
  bookPage?: number;          // Logical/printed page (resolved via PdfFile.pageAnchors)
  pdfStartPage?: number;      // Explicit 1-indexed PDF page (standalone, flattened .igbset, or 1-off override)
  pdfPages?: number[];        // Optional explicit page list for non-contiguous scans (e.g. [96, 98])
  pageCount: number;          // Number of pages in this chart
  supersededPdfHashes: string[]; // SHA-256s of older PDFs replaced by newer versions (warns if stale v1 is re-imported)
  projectIds: string[];       // Optional chart-level project tags (unioned with Book/PdfFile.projectIds)
  tags: string[];             // Chart-specific tags (e.g. ["vocal-key", "has-intro"])
  updatedAt: number;
}

// 5. Project (organizes groups of Books/PDFs, cherry-picked charts, & setlists per band/gig)
interface Project {
  id: string;
  name: string;
  color: string;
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
      note?: string;          // e.g. "Bass intro, 2x on solos"
    }
  | {
      id: string;
      kind: 'placeholder';
      title: string;          // Tune played without sheet music (never skipped when stepping through gig)
      songId?: string;        // Optional link to a logical Song
      key?: MusicalKey;
      tempo?: string;         // e.g. "Med Swing ~140"
      note?: string;          // Large stage notes shown on the placeholder card
    };

interface Setlist {
  id: string;
  name: string;
  projectId?: string;
  items: SetlistItem[];
  updatedAt: number;
}

// 7. Audio Reference Track (Phase 2 — rehearsal/shedding reference audio in OPFS)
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

// 8. Annotations (Phase 2 — stored separately, non-destructive)
interface PageAnnotation {
  id: string;
  chartId: string;            // Shared across all 12 keys of a 12-key Chart & survives PDF scan upgrades
  pageIndex: number;          // 0-indexed page within the chart
  // Future option: keyPitchClass?: PitchClass (undefined = applies to all transpositions of this chart)
  kind: 'stroke' | 'highlight' | 'text' | 'stamp';
  // Coordinates normalized 0.0–1.0 relative to page width/height
  data: Record<string, unknown>;
  updatedAt: number;
}
```

### Smart Import & Project Book Re-Import Flow
1. **Single / Batch PDF Import & Project Book Re-Sync:**
   - Drop a folder, ZIP, or multi-select of PDFs (and optional audio tracks) into a Project.
   - **Exact SHA-256 match** against an active `PdfFile` → silently skipped (*Unchanged*).
   - **Stale version check** against `Chart.supersededPdfHashes` → flagged as stale older version (skip by default).
   - **Fuzzy name/title match** (stripping `.pdf`, `v2`, `rev`, `final`, dates, punctuation) against existing charts in the project → pre-selected as **Replace as newer version** (keeps `Chart.id`, Setlists, Projects, and Annotations intact; pushes old hash to `supersededPdfHashes`), with options to *Keep as separate chart* or *Import as new Song*.
   - **Batch Diff Summary:** Shows *"35 unchanged · 2 updated · 3 new"* with 1-click **"Apply All"** (never auto-deletes charts missing from the drop).
2. **Paste-to-Setlist (for Google Docs / email / text setlists):**
   - Paste a plain-text setlist (including `"Set 1:"`, `"Set 2:"`, `"Encore:"` headers).
   - Auto-creates `section` items, fuzzy-matches tune lines to charts in the active Project (with fallback to All Projects), and turns unmatched lines into `placeholder` items (1-tap linkable later).

### Page Resolution Algorithm (`resolvePdfPage`)
1. If `chart.pdfPages` is set, use those exact page numbers.
2. Else if `chart.pdfStartPage` is set (standalone PDF, flattened `.igbset`, or explicit per-chart override), use `chart.pdfStartPage`.
3. Otherwise, resolve `chart.bookPage` against `pdfFile.pageAnchors`:
   - Find the anchor with the greatest `bookPage <= chart.bookPage`.
   - `pdfPage = anchor.pdfPage + (chart.bookPage - anchor.bookPage)`.
   - If no anchor exists at or before `chart.bookPage`, fall back to `chart.bookPage`.
4. **UX for fixing drift on the fly:** In the reader HUD, a *"Fix Page Alignment"* control lets you step `-1` / `+1` and choose either *"Just this chart"* (sets `chart.pdfStartPage`) or *"This chart & all following pages in book"* (inserts/updates a `PageAnchor` on `PdfFile`).

### Transposition & 12-Key Resolution
- **Unified Key Picker (Stage HUD):** Tapping the current key pill opens a finger-friendly 12-key grid (`C Db D Eb E F Gb G Ab A Bb B`).
  - For a **12-key PDF** (`PdfFile.twelveKeyLayout` set), all 12 keys are immediately available—tapping a target key computes the page offset within that song's 12-key block and jumps directly there.
  - For **standard multi-chart Songs** (e.g. a singer's charts in `C`, `Bb`, and `Ab`), only the available keys for that `Song` are highlighted and tappable.
- **Instrument Transposition Math:** Combining `MusicalKey.pitchClass` (`0..11`, enharmonic-safe) with active instrument (`C = +0`, `Bb = +2`, `Eb = +9`) means a single **12-key C PDF** automatically serves C, Bb, and Eb players in any concert key (e.g. Concert `Ab` for `Bb` trumpet → written `Bb` page).
- **Setlist Key Memory:** `SetlistItem` can optionally store a `targetKey?: MusicalKey` so a band's setlist remembers *"All of Me in Ab"* for that gig without duplicating the chart.

---

## 4. Core Views
1. **Library & Projects View:** Responsive sidebar (Projects + Setlists), instant search (scoped to active Project by default, with a 1-tap `All Projects` toggle and fallback "Also in other projects" results below), PC multi-select bulk actions (add to setlist, assign to project, delete), and smart Project Book batch re-import dropzone.
2. **Setlist Editor View:** Split-pane on PC (searchable library + drag-and-drop setlist with Section headers and Chartless Placeholders), **Paste-to-Setlist** text importer, oversized touch rows on iPad, and per-tune stage notes & target keys.
3. **Stage Chart Reader View (Finger-First):**
   - **Portrait:** 1-page fullscreen fit. Optional non-blocking *"Rotate for 2-page spread"* cue when landing on a 2+ page chart.
   - **Landscape:** Always **2-page side-by-side spread** for reading (1-page zoom reserved for Annotation Mode).
   - **Multi-page (>2 pages):** Smooth Piascore-style continuous scroll / easy page-advance (configurable 1-page vs 2-page step in landscape spread).
   - **Chartless Placeholders:** Landing on a `placeholder` item renders a high-contrast fullscreen **Stage Card** (big title, key, tempo, stage notes) rather than skipping to the next PDF.
   - **HUD & Audibles:** Center-tap HUD with 2-tap Setlist Drawer (showing sections + quick library search for mid-gig audibles + "Return to Setlist"), 12-key transpose grid, inline `PageAnchor` calibration, and Screen Wake Lock.
4. **Backup / Transfer & Settings View:** `.gigbundle` (ZIP) & metadata-only `.json` export/import (PC ↔ iPad transfer), Bluetooth HID pedal key-learning, Orientation Cue toggle, "Offline Ready ✓" verification badge, and storage usage readout.

---

## 5. Phased Roadmap
- **Phase 1 — Gig MVP:** Vite + Preact + Native CSS Modules PWA shell, OPFS/Dexie storage with SHA-256 dedupe, `.igbset` + PDF importer (tested against `set-dec-2026.pdf` + `set-dec-2026_flat.igbset`), Project Book batch re-import with diff summary, Library/Projects/Setlists (with Sections, Placeholders, & Paste-to-Setlist), Stage Chart Reader (portrait 1p, landscape 2p spread, >2p smooth scroll, optional rotate cue, placeholder stage cards, preloading, & Wake Lock), granular JSON/bundle export & idempotent import, and Dexie versioned migrations + prompt-to-update PWA flow.
- **Phase 2 — Stage Polish:** Normalized SVG annotations (finger stamps, highlights, text, `perfect-freehand` ink, annotation zoom mode), Audio Reference Track playback (`AudioTrack`), Bluetooth HID pedal "Learn" mode, CSV & PDF-outline fakebook index importers + curated `public/indexes/` catalog with non-destructive index updates, piecewise `PageAnchor` calibration UI, margin auto-crop, full `.gigbundle` (ZIP + PDFs) transfer.
- **Phase 3 — Ecosystem & Sync:** Export to portable `.igbset` / merged PDFs *(done)*; optional pure-client incremental cloud backup & sync behind a pluggable **`RemoteSyncStore`** adapter (`listRemoteBlobs`, `getBlob`, `putBlob`, `getManifest`, `putManifest`). Because every PDF/audio blob is immutable and SHA-256 content-addressed (`blobs/<sha256>.bin`), sync only transfers new blobs plus the compact `manifest.json` (~250 KB gzipped) and reuses `bundleService.ts`'s non-destructive merge engine. Candidate adapters (zero backend server, user owns their storage):
  - **Dropbox / OneDrive / Google Drive (`drive.file` scope)** via pure browser PKCE/GIS OAuth (works on Desktop, Android, and iPadOS Safari).
  - **Bring-Your-Own S3-Compatible (Cloudflare R2 / Backblaze B2) or WebDAV** (Nextcloud / Synology NAS) for power users with zero OAuth review.
  - **Local Sync Folder (`showDirectoryPicker`)** as a Desktop Chromium companion for existing iCloud/Dropbox/Syncthing folders.
  - **Optional Delta `.gigbundle` export** (`sinceTimestamp`) for offline incremental transfers, plus optional tombstones (`deletedIds`) if cross-device delete propagation is desired.

---

## 6. Cross-Platform Parity, Migration, Shared Indexes & Updates

### A. PC / iPad / Android Feature Parity
- **Zero feature gating by platform:** Every workflow (bulk editing, Project Book re-import, Paste-to-Setlist, Stage Reader, 12-key transposition, annotations, export/import) works identically on PC, iPadOS Safari, and Android Chrome.
- **Adaptive ergonomics only:** Use CSS `@media (pointer: coarse)`, `@container` queries, and viewport breakpoints to adjust touch-target sizing (`>= 52px` on touch) and split-pane vs. drawer layouts—never hide capabilities on mobile or desktop.

### B. Granular Portable Migration (`.gigbundle` / `.json`)
- Single versioned envelope (`schemaVersion: 1`) supporting 4 export scopes, with an optional *"Include PDF/Audio blobs"* toggle (`.gigbundle` ZIP vs. metadata-only `.json`):
  1. **`full`** — entire app state (all Projects, Books, Songs, Charts, Setlists, Annotations, Settings).
  2. **`project`** — one Project + its Books, Songs, Charts, Setlists, and Annotations.
  3. **`setlist`** — one Setlist + its referenced Charts/Songs/Books.
  4. **`books`** — one or more Book Indexes (`Book` + `Song` + `Chart` metadata, zero copyrighted PDF bytes).
- **Idempotent merge on import:** Matches blobs by SHA-256 (skipping already-present PDFs) and merges entities by stable UUID + `updatedAt` without wiping unrelated local data.

### C. Shared Fakebook Indexes (Distribution & Non-Destructive Updates)
- Ship optional curated indexes as static versioned JSON under `public/indexes/` (indexed by a lightweight `public/indexes/manifest.json`), plus support importing external `.gigindex.json` / CSV files.
- Use **deterministic `bookId` slugs** (e.g. `book:realbk6`) and `indexVersion` numbers so updating an index patches `Song`/`Chart` metadata (e.g. fixed titles, added `year`/`composer`/`key`) **without touching** the user's linked `PdfFile`, `pageAnchors`, `Setlist`s, or `PageAnnotation`s.

### D. App Updates & Data Migrations (Gig-Safe)
- **PWA updates:** Configure `vite-plugin-pwa` with `registerType: 'prompt'` (never silent reload mid-gig). Show a non-intrusive *"Update available — Reload"* banner in Library/Settings (suppressed in Stage Reader).
- **Schema migrations:** Use Dexie numbered versions (`db.version(N).upgrade(...)`) for forward-only local DB migrations, and a pure `migrateBundle(raw)` pipeline on import so older backups/bundles always upgrade cleanly.

---

## 7. Known PWA Limitations, Mitigations & Escape Hatches

| Area | Platform Limitation | Planned Mitigation / Escape Hatch |
| :--- | :--- | :--- |
| **Share / "Open With..."** | iPadOS PWAs cannot appear in Mail/Messages *"Share → Open in..."* (Android PWAs *do* support Web Share Target). | On iPad: Save to Files (1 tap) → Import from PWA (opens *Recents*). On Android: register `share_target` in `manifest.webmanifest`. |
| **External Folder Sync** | Browsers cannot watch iCloud Drive / Google Drive folders in the background. | **Project Book Batch Re-Import** (folder/ZIP drop → SHA-256 diff summary → 1-click Apply), plus optional Phase 3 cloud sync. |
| **Storage Eviction** | Home Screen PWAs bypass Safari's 7-day cap, but extreme low-disk pressure can still cause iPadOS to reclaim browser storage. | Request `navigator.storage.persist()`, show *"Offline Ready ✓"* status, and provide 1-tap `.gigbundle` / `.json` backups (plus optional Phase 3 cloud sync). |
| **Canvas GPU Memory** | iPadOS Safari caps total canvas backing memory (~256–384 MB); leaking canvases crashes/reloads tabs. | Cap render scale at `2x`, maintain a small LRU cache (3–4 pages), and explicitly zero-out evicted canvases (`width = 0; height = 0`). |
| **Cold-Page PDF Speed** | `pdf.js` can be slower than native `PDFKit` on huge 500-page scanned fakebooks. | Web Worker rendering + background pre-render of `[page-1, page, page+1]` & next-tune page 1. Keep all rendering behind a pluggable **`PdfRenderer`** interface so we can swap to **PDFium-WASM** in-browser or native **`PDFKit` / Android `PdfRenderer`** if ever wrapped in a thin Capacitor/WKWebView shell. |
| **Bluetooth / MIDI** | No Web MIDI or proprietary BLE (e.g. AirTurn *AirDirect*) on iPadOS Safari; HID pedals may hide the virtual keyboard. | Support standard Bluetooth/USB **HID keyboard** pedals via `keydown` + "Learn Pedal" mapping. |
| **Orientation Lock** | iPadOS Safari ignores `screen.orientation.lock()`. | Respect physical rotation + show an optional non-blocking *"Rotate for 2-page spread"* cue on 2+ page charts. |
| **Apple Pencil Feel** | Pointer Events + `perfect-freehand` won't match native `PencilKit` sub-frame ink prediction. | Primary annotation UX is finger-first (stamps, highlights, typed notes); freehand ink is a clean Phase 2 addition. |
