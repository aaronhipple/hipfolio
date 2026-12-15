# HipFolio — Use Cases, Quality Audit & Roadmap Triage

This document captures the core personas, real-world musician workflows ("jobs to be done"), honest quality-of-solution ratings audited against the codebase, and explicit out-of-scope boundaries.

**Status legend:**
- **Solid** — Works end-to-end with low friction and trustworthy defaults.
- **Rough** — Implemented, but has known UX friction, silent fallbacks, or real-world bugs to fix.
- **Gap** — Not yet implemented; candidate for upcoming roadmap phases.

---

## Persona 1: The Working Sideman

*Plays regularly with multiple bandleaders and ensembles, preps charts and setlists on a laptop at home, and performs from an iPad or phone on stage. Needs zero friction, fast recovery when a leader calls an audible, and painless device-to-device transfer.*

### 1.1 Organize Work Across Multiple Bandleaders & Ensembles
> **Job:** *When I play with several different bandleaders, I want to keep each band's charts and books cleanly separated into Projects—without duplicating shared standards—so I can focus on one gig at a time.*

- **Split library into Projects:** Assign standalone charts and books to one or more Projects (`Marcus Brown`, `Damien Masterson`) while keeping one deduplicated SHA-256 copy of each PDF. *(**Rough** — works, but `"All Charts"` in `LibraryView` does not display Project badges in the `SOURCE` column, so band ownership isn't visible at a glance.)*
- **Manage Project metadata:** Create, rename, color-code, and delete Projects without breaking charts, setlists, or PDF blobs. *(**Gap** — creation & assignment work; inline rename/color/delete controls in the Library sidebar are missing.)*
- **Bulk-organize on import:** Drop a bandleader's folder or ZIP of PDFs directly into a Project with automatic horn detection and clean title parsing. *(**Rough** — PDF folders work well, but `ImportModal` hardcodes `projectId: null` on iReal Pro imports, page-1 text scanning has false positives on Concert lead sheets mentioning instrument credits, composer names in filenames aren't parsed, and `importService.ts:825` has a `pageCount` fallback bug.)*
- **Batch-fix metadata after messy imports:** Multi-select charts to bulk-assign Project, horn/transposition, or tags—instead of editing 40 modals one by one. *(**Gap**)*
- **Search by Project, Title, Composer, Alias, Tag, or Book:** Search cleanly in both Library and Setlist Assembly views. *(**Rough** — neither `LibraryView` nor `SetlistView` matches `Project.name` in search, even though the Swap Chart placeholder promises it.)*

### 1.2 Rapidly Prepare for a Gig (Setlist Assembly & Communication)
> **Job:** *When a bandleader emails or texts me a setlist the night before a gig, I want to assemble a ready-to-play setlist in minutes—reusing charts from that Project first—and share clean text or floor sheets back out.*

- **Paste messy text setlists:** Paste numbered lists, set breaks (`SET 1`, `SET BREAK`, `EXTRAS`), keys, tempos, notes, and reference links; auto-match while prioritizing a chosen Project. *(**Solid**)*
- **Inspect and fix matches quickly:** See each slot's linked source (`Marcus Brown`, `Real Book 5th Ed`, `Jazz 1460`) on the row, click to open the focused **Choose Chart** modal, swap editions/songs in-place, or convert to a chartless Stage Card. *(**Rough** — modal flow is clean, but its search bar needs real `Project.name` matching.)*
- **Handle tunes without charts:** Keep chartless tunes (`placeholder`) and set breaks (`section`) as high-contrast Stage Cards—never skipped when stepping through the gig. *(**Solid**)*
- **Reuse past setlists:** Duplicate a previous gig's setlist as a starting point for the next date with the same bandleader. *(**Gap**)*
- **Copy plain-text setlist & print a 1-page floor setlist (no charts):** Export a clean text list (for SMS/WhatsApp/email) or a bold 1-page wedge-monitor sheet without 40 pages of sheet music. *(**Gap**)*
- **Persistent chart-level road-map notes & reference links:** Attach permanent arrangement cues (`"4-bar drum intro, vamp outro"`) and launchable reference URLs directly to a `Chart` (distinct from one-off gig slot notes) so rehearsal notes travel to every future gig. *(**Gap**)*

### 1.3 Move Work Between Devices (Laptop ↔ iPad ↔ Phone)
> **Job:** *When I finish prepping on my laptop, I want to transfer exactly what changed—a full library, a single Project, a Setlist (with or without PDFs), or specific Books—fast and offline without clobbering my iPad's horn settings or calibrations.*

- **Full-library & scoped `.gigbundle` export/import:** Transfer full library, a single Project, a single Setlist (with or without PDF blobs), or Books via `TransferView`. *(**Rough** — scoped UI exists, but has high-impact bugs:
  1. `setlist` scope silently drops all Fakebook PDFs (`pdfFile.bookId`) and all sibling horn charts.
  2. `books` scope exports all books with no single-book picker and locks blobs off.
  3. `importBundle` runs with zero preview/confirmation, silently overwrites recipient `AppSettings` (e.g. horn) and `PdfFile.pageAnchors` calibrations, duplicates standalone PDF charts across devices, and doesn't warn about missing blobs on metadata-only imports.)*
- **Receive shared files natively on mobile:** Share a PDF, `.igbset`, iReal Pro chart, or `.gigbundle` into HipFolio via OS Share Sheet. *(**Solid** on Android PWA via `share_target`; file picker / drag-and-drop everywhere)*

### 1.4 Stay Flexible & Responsive on the Bandstand
> **Job:** *When a bandleader calls an audible, changes the key, skips ahead in the set, or asks me to switch horns mid-set, I want to adapt in two taps without losing my place or mutating my global settings.*

- **Stage-proof reading ergonomics:** Dark high-contrast chrome, daylight mode, Screen Wake Lock, 2-page landscape spreads, 1-page portrait with quick rotate, HUD hidden by default, Pedal Learn Mode (`SettingsView`), and `≥52px` touch targets. *(**Rough** — PDF reading is solid, but **chord chart tap-to-advance is broken** (`StageReaderView.tsx:1673`: left/right 25% taps toggle HUD instead of turning to prev/next tune).)*
- **Quick on-stage search ("Call an Audible"):** Pull up any chart mid-gig and return cleanly to the current setlist slot. *(**Rough** — exists via Setlist Drawer, but once HUD hides there is **no visible Audible indicator** while right-tap silently stops advancing; results are ungrouped loose charts capped at 25 with no current-project boost.)*
- **Switch sibling editions on stage without side effects:** Peek at or switch to another edition/transposition mid-gig. *(**Rough** — currently permanently mutates the saved Setlist's `chartId` in IndexedDB instead of using a session override, and the chord-chart horn popover overwrites **global** `settings.activeInstrument`!)*
- **Live-transpose chord charts:** Transpose iReal Pro chord charts live across all 12 keys. *(**Solid**)*
- **Static-PDF "Called Key" & "Concert Fallback" warnings:** Show an unmistakable on-stage warning when (a) a slot's `targetKey` differs from a static PDF's printed key (`"PLAY IN G (chart in F)"`), or (b) a `B♭`/`E♭` player is handed a Concert `C` fallback. *(**Gap**)*
- **Mid-set "Played" state & live reorder:** Track which tunes have been played and reorder slots inside the Stage Reader drawer when the leader scrambles the set. *(**Gap**)*
- **Passive offline & trust warnings (no manual checklists):** The app should be trustworthy by default and surface proactive, non-intrusive warnings *only* when something is wrong (e.g., a setlist chart's PDF blob is missing locally, Wake Lock fails to acquire on stage, or storage persistence was denied). *(**Gap**)*

---

## Persona 2: The Bandleader / Musical Director

*Maintains a band's repertoire, hires subs or regular sidemen, builds gig setlists, and wants every player reading the exact same arrangement and form with minimal rehearsal overhead.*

### 2.1 Onboard Sidemen & Subs Quickly
> **Job:** *When I hire a sub or add a new musician to my band, I want to hand them a single file—a Project, a Setlist (with or without assets), a Book, or a horn-specific PDF packet—so they can be gig-ready in seconds.*

- **Share a Project, Setlist, or Book(s) with another HipFolio user:** Export a clean `.gigbundle` that merges safely into a sideman's library without clobbering their horn settings, calibrations, or creating duplicates. *(**Rough** — blocked by the `bundleService` bugs listed in §1.3.)*
- **Export a printable / universal PDF packet for non-HipFolio players:** Generate a merged Setlist PDF (cover sheet, set breaks, stage cards, horn-specific PDFs, vector Oswald iReal Pro chord charts). *(**Rough** — `setlistExportService.ts:666` ignores `effectiveInstrument` on standalone charts, fakebook horn fallbacks are silent, missing charts vanish instead of rendering a Stage Card, and Blob URL revocation at `1000ms` is too short for iPad Safari.)*
- **Export `.igbset` for iGigBook users:** Export a setlist for bandmates on iGigBook. *(**Rough** — currently builds a flattened PDF + `_flat.igbset` ZIP synchronously on the main thread via `zipSync`, with no lightweight book-referenced `.igbset` option.)*

### 2.2 Curate Multi-Horn Repertoire & Arrangement Versions
> **Job:** *When I arrange a tune with Concert, B♭, E♭, and Bass parts—or revise a chart (`v2`) after rehearsal—I want all parts grouped cleanly under one Song and revisions replaced in-place so every player stays on the latest version.*

- **One Song → N sibling Charts:** Group multiple horn PDFs, editions, and chord charts under one canonical `Song`. *(**Solid**)*
- **In-place arrangement versioning (`v2` replaces `v1`):** Replace a revised PDF in place while preserving setlist links, project memberships, and notes (using `supersededPdfHashes` to prevent stale `v1` re-imports from creating duplicates). *(**Gap**)*

---

## Persona 3: The Multi-Instrumentalist / Doubler

*Reads multiple transpositions on the same gig (e.g., Tenor `B♭` + Alto `E♭` + Flute `C`, or Piano/Guitar reading Concert + Chord Charts).*

- **Global default horn + per-slot override:** Set a default horn in Settings and override per setlist slot without affecting other tunes. *(**Rough** — `SetlistView.tsx:2013` hides the Horn override dropdown on standalone PDFs and loose chord charts (`!chartObj.bookId`), and `StageReaderView.tsx:3378` mutates global `settings.activeInstrument`.)*
- **Clear fallback indication when a horn part is missing:** Show a visible amber warning when falling back to Concert `C` or another horn—both on stage and during PDF packet export. *(**Gap**)*

---

## Persona 4: The Fakebook & Library Librarian

*Owns dozens of scanned fakebooks, iReal Pro playlists, and loose PDFs across folders. Wants a clean, trustworthy, local-first archive that never loses data or spawns duplicates.*

- **Zero-duplicate SHA-256 storage:** Importing identical PDF bytes reuses the existing blob. *(**Solid**)*
- **Curated fakebook indexes + scan-specific calibration:** Link real scans (including B♭/E♭/Bass fakebooks) with per-PDF page anchors and missing-page markers. *(**Rough** — `BookManagerModal` silently replaces linked scans without confirmation, holds unmatched PDF bytes in React/Preact state RAM, and lacks unlink/delete/project controls.)*
- **Duplicate triage, unlinked-chart audit & database integrity:** Merge duplicates safely, repair orphaned references atomically, and filter for unlinked/incomplete charts. *(**Rough** — duplicate triage and atomic integrity repair are solid; filtering for unlinked/unassigned charts is a **Gap**.)*
- **Offline-first & vendor-independent:** 100% offline PWA with zero cloud lock-in and clean Factory Reset. *(**Solid**)*

---

## Explicitly Out of Scope

To keep HipFolio fast, focused, and rock-solid offline, the following are deliberately **out of scope**:
- **Built-in Metronome, Tuner, or Pitch/Tempo-Shifting Audio Looper** — Musicians already have dedicated tools; lightweight reference URL / audio clip launch is enough.
- **Real-Time Multi-Device Stage Sync** (*"Leader turns page → all iPads turn"*) — Fragile on club Wi-Fi/BLE and conflicts with local-first simplicity.
- **Practice-Habit / Readiness CRM & Analytics** — Simple tags (`#shed`) cover sub triage without dashboard bloat.
- **Gig Business / Band CRM** (Call times, venue maps, invoicing, payroll) — Belongs in Calendar/email.
- **Automatic OMR (Optical Music Recognition) to Transpose Static PDFs** — Error-prone on jazz/handwritten scans; multi-horn sibling charts, iReal Pro live transposition, and clear `"PLAY IN X"` banners solve the real problem cleanly.

---

## Prioritized Triage Roadmap

### Batch 1 — Stage & Sideman Bug Fixes *(Immediate — fixes real bandstand traps)*
1. **Fix Chord Chart tap-to-advance** (`StageReaderView.tsx:1673`) so left/right 25% taps step through the setlist just like PDFs.
2. **Fix Stage Reader side-effects:** Stop chord horn popover (`:3378`) from overwriting global `settings.activeInstrument`, and stop variant switching (`:3159`) from permanently mutating the saved setlist (use session override + optional "Save for slot").
3. **Fix Audible Mode visibility & search** (`StageReaderView.tsx`): Show a persistent, non-blocking `Audible · Return to Setlist` pill even when HUD is hidden; group drawer search by Song and boost the active setlist's Project.
4. **Enable per-slot Horn Override on standalone & chord charts** (`SetlistView.tsx:2013`), and add visible **Concert C / Horn Fallback** & **Called Key (`PLAY IN G`)** warnings on stage.
5. **Implement real Project search & visibility:** Match `Project.name` in `LibraryView`, `SetlistView` left picker, and Swap Chart modal; show subtle Project badges in `LibraryView` `"All Charts"`; allow Project selection on iReal Pro imports (`ImportModal.tsx`).

### Batch 2 — Transfer, Onboarding & Export Reliability *(Fixes bandleader & multi-device traps)*
1. **Fix `bundleService.ts` `setlist` scope:** Include fakebook `PdfFile`s linked via `bookId` and sibling horn charts for every song in the setlist; add single-book picker for `books` scope.
2. **Harden `bundleService.ts` import:** Add pre-import preview/confirmation in `TransferView`, stop silently overwriting `AppSettings` and calibrated `PdfFile.pageAnchors`, deduplicate standalone charts by `(songId, pdfId, writtenFor)`, and warn when metadata-only imports reference missing local PDFs.
3. **Fix `setlistExportService.ts`:** Resolve sibling standalone charts matching `effectiveInstrument`, emit warnings on any horn fallback, render a Stage Card for skipped/missing charts instead of silently dropping them, and extend `URL.revokeObjectURL` timeout (`1000ms` → `60_000ms`) for iPad Safari.
4. **Fix `importService.ts` & `BookManagerModal.tsx` rough edges:** Fix `pageCount` fallback bug (`:825`), tighten page-1 PDF transposition regex against instrument credits, add confirmation before replacing a linked fakebook scan, and add Unlink/Delete controls in `BookManagerModal`.

### Batch 3 — High-Leverage Missing Workflows
1. **Project Management Controls** (rename, recolor, delete in Library sidebar) + **Duplicate / Clone Setlist**.
2. **Copy Plain-Text Setlist & 1-Page Floor-Setlist Print** (no charts).
3. **Persistent Chart-Level Road-Map Notes & Reference URLs** (shown alongside one-off slot notes in Stage Reader).
4. **Batch Metadata Editing** (multi-select charts to bulk-assign Project / horn / tags) + **Passive Offline/Trust Warnings** (missing blob badge, Wake Lock failure toast, storage persistence warning).
5. **In-Place Chart Versioning (`v2` replaces `v1`)** + **Mid-Set "Played" State & Live Reorder** in Stage Reader drawer + **Filename `(Composer)` Parsing**.
