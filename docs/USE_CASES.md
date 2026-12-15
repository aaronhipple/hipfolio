# HipFolio — Use Cases & Jobs to Be Done (JTBD)

This document captures the core personas, real-world musician workflows ("jobs to be done"), and product requirements that guide HipFolio's design and roadmap. Each workflow is tagged with its current implementation status so this document also serves as a live gap map.

**Status legend:**
- **Supported** — Works end-to-end today.
- **Partial** — Core pieces exist, but key ergonomics or scopes are missing.
- **Gap** — Not yet implemented; candidate for upcoming roadmap phases.

---

## Persona 1: The Working Sideman

*Plays regularly with multiple bandleaders and ensembles, preps charts and setlists on a laptop at home, and performs from an iPad or phone on stage. Needs zero friction, fast recovery when a leader calls an audible, and painless device-to-device transfer.*

### 1.1 Organize Work Across Multiple Bandleaders & Ensembles
> **Job:** *When I play with several different bandleaders, I want to keep each band's charts and books cleanly separated into Projects—without duplicating shared standards—so I can focus on one gig at a time.*

- **Split library into Projects:** Assign standalone charts and books to one or more Projects (`Marcus Brown`, `Damien Masterson`, `Wedding Band`) while keeping a single deduplicated copy of every underlying PDF. *(Supported)*
- **Manage Project metadata:** Create, rename, color-code, and delete Projects without breaking charts, setlists, or PDF blobs. *(Partial — creation & assignment work; inline rename/color/delete controls in the Library sidebar are a **Gap**)*
- **Bulk-organize on import:** Drop a bandleader's folder or ZIP of PDFs directly into a Project with automatic horn/transposition detection and clean title parsing. *(Supported)*
- **Filter Library by Project, Format, and Metadata:** Switch between `All Charts`, a specific Project, a Fakebook, or a Chord Book, and search by song title, composer, alias, tag, or project name. *(Supported)*

### 1.2 Rapidly Prepare for a Gig (Setlist Assembly)
> **Job:** *When a bandleader emails or texts me a setlist the night before a gig, I want to assemble a ready-to-play setlist in minutes—reusing charts from that Project first—so I'm not manually hunting through thousands of pages.*

- **Paste messy text setlists:** Paste numbered lists, set breaks (`SET 1`, `SET BREAK`, `EXTRAS`), keys, tempos, notes, and reference links; auto-match against the library while **prioritizing a chosen Project** so the bandleader's arrangement wins over a generic fakebook version. *(Supported)*
- **Inspect and fix matches quickly:** See at a glance *which* chart source (`Marcus Brown` vs. `Real Book 5th Ed` vs. `Jazz 1460`) each slot is linked to, swap to a different edition or song in-place via a focused picker, or convert a false match to a chartless Stage Card. *(Supported)*
- **Handle tunes without charts:** Keep chartless tunes (`placeholder`) and set breaks (`section`) in the setlist as high-contrast Stage Cards with key, tempo, and cues—never skipped when stepping through the gig. *(Supported)*
- **Search deeply while assembling a setlist:** Search by project, song title, composer, tags, and book title directly inside the Setlist Assembly view, and optionally scope or prioritize the picker to a Project. *(Partial — project prioritization + text search exist; dedicated project filter / project-name search in the left picker can be tightened)*
- **Reuse past setlists:** Duplicate a previous gig's setlist as a starting point for the next date with the same bandleader. *(Gap)*

### 1.3 Move Work Between Devices (Laptop ↔ iPad ↔ Phone)
> **Job:** *When I finish prepping on my laptop, I want to transfer exactly what changed to my iPad or backup phone—fast and offline—without re-uploading gigabytes of PDFs my iPad already has.*

- **Full-library backup & sync:** Export and import a complete `.gigbundle` archive with content-addressed SHA-256 deduplication and cross-device Song/Book remapping. *(Supported)*
- **Export/import a single Project:** Transfer one bandleader's Project (its metadata, songs, charts, and optionally its PDF blobs) to another device. *(Gap)*
- **Export/import a Setlist — with or without chart assets:**
  - *With assets (`.gigbundle` setlist scope):* Bundle the setlist plus only the PDFs/charts it references so a fresh device can play the gig immediately. *(Gap)*
  - *Without assets (metadata-only `.gigbundle` or `.igbset`):* Transfer just the setlist order, keys, tempos, notes, and chart references when the target device already has the books/PDFs installed, resolving automatically by content hash / normalized title. *(Partial — `.igbset` works for book/title resolution; native lightweight HipFolio setlist bundle with exact hash/song matching is a **Gap**)*
- **Receive shared files natively on mobile:** Share a PDF, `.igbset`, iReal Pro chart, or bundle into HipFolio from Files / Mail / LocalSend / AirDrop via OS Share Sheet. *(Supported on Android PWA via `share_target`; file picker / drag-and-drop everywhere)*

### 1.4 Stay Flexible & Responsive on the Bandstand
> **Job:** *When a bandleader calls an audible, changes the key, or asks me to switch horns mid-set, I want to pull up the right chart in two taps without losing my place in the setlist.*

- **Quick on-stage search ("Call an Audible"):** Open a fast, finger-friendly chart search overlay *directly inside Stage Reader* to pull up any chart—within the current Project or across the entire library—and return cleanly to the current setlist slot afterward. *(Gap)*
- **Switch to a sibling chart on the fly:** Toggle between another transposition (`C` / `B♭` / `E♭` / `Bass`) or another edition (e.g., bandleader PDF vs. Real Book vs. iReal Pro chord chart) for the same song without leaving Stage Reader. *(Supported)*
- **Live-transpose chord charts:** When a vocalist calls a different key (or when reading on a transposing horn), transpose iReal Pro chord charts live across all 12 keys with concert/horn awareness. *(Supported)*
- **Stage-proof reading ergonomics:** Dark high-contrast chrome, daylight mode for outdoor gigs, Screen Wake Lock, 2-page landscape spreads, 1-page portrait with quick rotate, HUD hidden by default, and large (`≥52px`) touch targets. *(Supported)*

---

## Persona 2: The Bandleader / Musical Director

*Maintains a band's repertoire, hires subs or regular sidemen, builds gig setlists, and wants every player reading the exact same arrangement and form with minimal rehearsal overhead.*

### 2.1 Onboard Sidemen & Subs Quickly
> **Job:** *When I hire a sub or add a new musician to my band, I want to hand them a single file containing our charts, books, or tonight's setlist so they can import it and be gig-ready in seconds.*

- **Share a Project with another HipFolio user:** Export a self-contained Project bundle (project metadata, charts, all horn transpositions, and PDF assets) that imports cleanly into a sideman's existing library without clobbering their other projects or creating duplicates. *(Gap)*
- **Share a Setlist with another HipFolio user:** Export a gig setlist bundle—either *self-contained* (with PDFs for a brand-new sub) or *lightweight* (metadata + references for regular bandmates who already have the Project/books). *(Gap)*
- **Share a Book or Set of Books:** Export one or more fakebooks or Chord Books (index + calibrated PDFs, or index-only) to share with bandmates. *(Gap)*
- **Export a printable / universal PDF packet for non-HipFolio players:** Generate a clean, merged Setlist PDF (including cover sheet, set breaks, chartless stage cards, horn-specific PDF pages, and crisp vector iReal Pro chord charts) for bandmates using paper, ForScore, or iGigBook. *(Supported)*
- **Export `.igbset` for iGigBook users:** Export a setlist in `.igbset` format for bandmates still on iGigBook. *(Supported)*

### 2.2 Curate Multi-Horn Repertoire Cleanly
> **Job:** *When I arrange a tune with Concert, B♭, E♭, and Bass parts, I want all parts grouped under one canonical Song so each sideman automatically sees their own instrument's chart.*

- **One Song → N sibling Charts:** Group multiple horn PDFs, editions, and iReal Pro chord charts under a single `Song`, auto-selecting the best chart based on each player's configured default horn. *(Supported)*
- **Per-slot horn overrides for doublers:** Allow a setlist slot to specify an instrument override (e.g., Alto `E♭` for a ballad when the player's default is Tenor `B♭`). *(Supported)*

---

## Persona 3: The Multi-Instrumentalist / Doubler

*Reads multiple transpositions on the same gig (e.g., Tenor `B♭` + Alto `E♭` + Flute `C`, or Piano/Guitar reading Concert + Chord Charts).*

- **Global default horn + per-slot override:** Set a default horn in Settings, override per-slot in a Setlist or live in Stage Reader, and let HipFolio automatically pick the matching PDF edition or transpose iReal Pro chord charts. *(Supported)*
- **Graceful fallback when a horn part is missing:** Clearly indicate when a chart is falling back to Concert `C` (or another available horn) instead of silently showing the wrong key or failing to open. *(Supported)*

---

## Persona 4: The Fakebook & Library Librarian

*Owns dozens of scanned fakebooks, iReal Pro playlists, and years of loose PDFs across folders. Wants a clean, trustworthy, local-first archive that never loses data or spawns duplicates.*

- **Zero-duplicate SHA-256 storage:** Importing the same PDF twice (even under different filenames or folders) reuses the existing content-addressed blob rather than doubling storage. *(Supported)*
- **Curated fakebook indexes + scan-specific calibration:** Link real-world scans (including B♭/E♭/Bass fakebook editions) with per-PDF page anchors and missing-page markers that never corrupt canonical book indexes. *(Supported)*
- **Duplicate triage & database integrity:** Detect and merge duplicate songs/charts safely, repair orphaned references atomically, and convert deleted chart slots into chartless Stage Cards instead of broken links. *(Supported)*
- **Offline-first & vendor-independent:** Works 100% offline as an installable PWA with zero cloud lock-in, full `.gigbundle` backup/restore, and clean Factory Reset. *(Supported)*

---

## Priority Gap Summary (Roadmap Candidates)

Based on the workflows above, the highest-leverage gaps to tackle next are:

| Priority | Capability | Personas Served | Why It Matters |
| :--- | :--- | :--- | :--- |
| **P1** | **Scoped `.gigbundle` Export & Import** *(Single Project, Single Setlist with/without PDF assets, Single Book / Set of Books)* | Sideman, Bandleader | Unlocks both fast laptop→iPad gig sync *and* 1-file sideman onboarding without transferring full 1 GB libraries. |
| **P1** | **On-Stage Quick Search ("Call a Tune") in Stage Reader** | Sideman, Bandleader | Lets a player jump to any chart in the Project or full library mid-gig and bounce right back to their setlist slot. |
| **P2** | **Project Management Controls** *(Rename, Color, Delete, & Project-scoped filtering in Setlist picker)* | Sideman, Bandleader | Completes Projects as a first-class organizational unit across Library and Setlist views. |
| **P2** | **Duplicate / Clone Setlist** | Sideman, Bandleader | Makes recurring gigs with the same bandleader a 1-click starting point instead of rebuilding from scratch. |
| **P3** | **Rich Filename Metadata Parsing on Import** *(e.g. `Title (Composer) (variant).pdf`)* | Librarian, Sideman | Preserves composer and arrangement metadata automatically when importing curated personal sheet-music repos. |
| **P3** | **Stage Annotations & Pedal Learn Mode** | Sideman, Doubler | Pencil/finger markings on charts and hands-free Bluetooth page-turner binding. *(Currently deferred)* |
