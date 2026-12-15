# HipFolio — Use Cases, Quality Audit & Roadmap Triage

This document captures the core personas, real-world musician workflows ("jobs to be done"), honest quality-of-solution ratings audited against the codebase, and explicit out-of-scope boundaries.

**Status legend:**
- **Solid** — Works end-to-end with low friction and trustworthy defaults.
- **Rough** — Implemented, but has minor UX friction or edge cases to polish.
- **Gap** — Not yet implemented; candidate for post-soft-launch roadmap phases.

---

## Persona 1: The Working Sideman

*Plays regularly with multiple bandleaders and ensembles, preps charts and setlists on a laptop at home, and performs from an iPad or phone on stage. Needs zero friction, fast recovery when a leader calls an audible, and painless device-to-device transfer.*

### 1.1 Organize Work Across Multiple Bandleaders & Ensembles
> **Job:** *When I play with several different bandleaders, I want to keep each band's charts and books cleanly separated into Projects—without duplicating shared standards—so I can focus on one gig at a time.*

- **Split library into Projects:** Assign standalone charts and books to one or more Projects (`Jazz Quartet`, `Soul Band`) while keeping one deduplicated SHA-256 copy of each PDF, with Project badges visible in `"All Projects"`. *(**Solid**)*
- **Manage Project metadata:** Create, rename, color-code, and delete Projects atomically without breaking charts, setlists, or PDF blobs. *(**Solid**)*
- **Bulk-organize on import:** Drop a bandleader's folder or ZIP of PDFs directly into a Project with automatic horn detection and clean title parsing. *(**Solid** — filename `(Composer)` parsing is a nice-to-have.)*
- **Batch-fix metadata after messy imports:** Multi-select charts for **Bulk Edit Metadata** (composer, lyricist, tags, horn) or step through a queue with the non-blocking **Quick-Label Dock** in Stage Reader. *(**Solid**)*
- **Search by Project, Title, Composer, Lyricist, Alias, Tag, Key, or Book:** Shared pre-normalized multi-token `searchIndexSignal` with 90ms debounce across Library, Setlist picker, Choose Chart modal, and Stage Audible drawer. *(**Solid**)*

### 1.2 Rapidly Prepare for a Gig (Setlist Assembly & Communication)
> **Job:** *When a bandleader emails or texts me a setlist the night before a gig, I want to assemble a ready-to-play setlist in minutes—reusing charts from that Project first—and share clean text or floor sheets back out.*

- **Paste messy text setlists:** Paste numbered lists, set breaks (`SET 1`, `SET BREAK`, `EXTRAS`), keys, tempos, notes, and reference links; auto-match while prioritizing a chosen Project. *(**Solid**)*
- **Inspect and fix matches quickly:** See each slot's linked source on the row, click to open the focused **Choose Chart** modal, swap editions/songs in-place, or convert to a chartless Stage Card. *(**Solid**)*
- **Handle tunes without charts:** Keep chartless tunes (`placeholder`) and set breaks (`section`) as high-contrast Stage Cards—never skipped when stepping through the gig. *(**Solid**)*
- **Reuse past setlists:** Duplicate a previous gig's setlist as a starting point for the next date. *(**Solid**)*
- **Copy plain-text setlist & print a 1-page floor setlist (no charts):** Export clean plain text for SMS/WhatsApp/email and a bold 1-page wedge-monitor PDF without 40 pages of sheet music. *(**Solid** — Floor Setlist PDF shipping in soft-launch polish.)*
- **Persistent chart-level road-map notes & reference links:** Attach permanent arrangement cues (`"4-bar drum intro, vamp outro"`) and launchable reference URLs directly to a `Chart` (distinct from one-off gig slot notes). *(**Gap** — post-launch)*

### 1.3 Move Work Between Devices (Laptop ↔ iPad ↔ Phone)
> **Job:** *When I finish prepping on my laptop, I want to transfer exactly what changed—a full library, a single Project, a Setlist (with or without PDFs), or selected Books—fast and offline without clobbering my iPad's horn settings or calibrations.*

- **Full-library & scoped `.gigbundle` export/import:** Transfer Full Library, single Project, single Setlist (including referenced fakebook & sibling horn PDFs), or any checked subset of Books (JSON index or full `.gigbundle`). Non-destructive cross-device merge preserves recipient `AppSettings`, `pageAnchors`, `missingBookPages`, and unions `Chart.tags` / `Song.tags` / `projectIds`, backed by permanent backwards/forwards compatibility tests. *(**Solid**)*
- **Receive shared files natively on mobile:** Share a PDF, `.igbset`, `irealb://` chord chart, or `.gigbundle` into HipFolio via OS Share Sheet. *(**Solid** on Android PWA via `share_target`; file picker / drag-and-drop everywhere)*

### 1.4 Stay Flexible & Responsive on the Bandstand
> **Job:** *When a bandleader calls an audible, changes the key, skips ahead in the set, or asks me to switch horns mid-set, I want to adapt in two taps without losing my place or mutating my global settings.*

- **Stage-proof reading ergonomics:** Dark high-contrast chrome, Daylight mode, Screen Wake Lock, 2-page landscape spreads, 1-page portrait with quick rotate, HUD hidden by default, Pedal Learn Mode, vector-sharp post-zoom, iPad GPU budget discipline, and chord-chart tap-to-advance. *(**Solid**)*
- **Quick on-stage search ("Call an Audible"):** Pull up any chart mid-gig via the O(1) indexed drawer with active-project boost and a persistent `Audible · Return to Setlist` pill even when the HUD is hidden. *(**Solid**)*
- **Switch sibling editions on stage without side effects:** Ephemeral session-scoped overrides for sibling PDFs and chord-chart horn transpositions—never mutating saved setlists or global settings. *(**Solid**)*
- **Live-transpose chord charts:** Transpose interactive chord charts live across all 12 keys and horn transpositions. *(**Solid**)*
- **Static-PDF "Called Key" banner:** Unmistakable on-stage `"PLAY IN G (chart in F)"` cue when a slot's `targetKey` differs from a static PDF's printed key. *(**Solid**)*
- **Mid-set "Played" state & live reorder:** Track which tunes have been played and reorder slots inside the Stage Reader drawer when the leader scrambles the set. *(**Gap** — post-launch)*
- **Passive offline & trust warnings (no manual checklists):** Surface subtle, non-intrusive warnings *only* when something is broken (e.g., a setlist chart's PDF blob is missing locally). *(**Solid** — shipping in soft-launch polish.)*

---

## Persona 2: The Bandleader / Musical Director

*Maintains a band's repertoire, hires subs or regular sidemen, builds gig setlists, and wants every player reading the exact same arrangement and form with minimal rehearsal overhead.*

### 2.1 Onboard Sidemen & Subs Quickly
> **Job:** *When I hire a sub or add a new musician to my band, I want to hand them a single file—a Project, a Setlist (with or without assets), selected Books, or a horn-specific PDF packet—so they can be gig-ready in seconds.*

- **Share a Project, Setlist, or selected Book(s) with another HipFolio user:** Export a clean `.gigbundle` that merges safely into a sideman's library without clobbering their horn settings, calibrations, or creating duplicates. *(**Solid**)*
- **Export a printable / universal PDF packet for non-HipFolio players:** Generate a merged Setlist PDF (cover sheet, set breaks, stage cards, horn-specific PDFs, vector Oswald chord charts) with explicit fallback warnings. *(**Solid**)*
- **Export `.igbset` for cross-platform readers:** Export a portable flattened PDF + `.igbset` packet ZIP via async streaming ZIP. *(**Solid**)*

### 2.2 Curate Multi-Horn Repertoire & Arrangement Versions
> **Job:** *When I arrange a tune with Concert, B♭, E♭, and Bass parts—or revise a chart (`v2`) after rehearsal—I want all parts grouped cleanly under one Song and revisions replaced in-place so every player stays on the latest version.*

- **One Song → N sibling Charts:** Group multiple horn PDFs, editions, and chord charts under one canonical `Song`. *(**Solid**)*
- **In-place arrangement versioning (`v2` replaces `v1`):** Replace a revised PDF in place while preserving setlist links, project memberships, and notes (using `supersededPdfHashes`). *(**Gap** — post-launch)*

---

## Persona 3: The Multi-Instrumentalist / Doubler

*Reads multiple transpositions on the same gig (e.g., Tenor `B♭` + Alto `E♭` + Flute `C`, or Piano/Guitar reading Concert + Chord Charts).*

- **Global default horn + per-slot override:** Set a default horn in Settings and override per setlist slot across fakebooks, standalone PDFs, and chord charts, with session-scoped Stage Reader switching and compact key-first HUD display (`G | C inst`). *(**Solid**)*

---

## Persona 4: The Fakebook & Library Librarian

*Owns dozens of scanned fakebooks, chord-chart playlists, and loose PDFs across folders. Wants a clean, trustworthy, local-first archive that never loses data or spawns duplicates.*

- **Zero-duplicate SHA-256 storage:** Importing identical PDF bytes reuses the existing blob. *(**Solid**)*
- **Curated fakebook indexes + scan-specific calibration:** 22 curated indexes + `knownScans`, per-PDF `pageAnchors` and `missingBookPages`, confirmation before replacing linked scans, and clean Unlink/Delete controls in `BookManagerModal`. *(**Solid**)*
- **Duplicate triage & atomic database integrity:** Safe duplicate merging and Zod-validated atomic integrity repair. *(**Solid**)*
- **Offline-first & vendor-independent:** 100% offline PWA with zero cloud lock-in and clean Factory Reset. *(**Solid**)*

---

## Explicitly Out of Scope

To keep HipFolio fast, focused, and rock-solid offline, the following are deliberately **out of scope**:
- **Built-in Metronome, Tuner, or Pitch/Tempo-Shifting Audio Looper** — Musicians already have dedicated tools.
- **Real-Time Multi-Device Stage Sync** (*"Leader turns page → all iPads turn"*) — Fragile on club Wi-Fi/BLE and conflicts with local-first simplicity.
- **Practice-Habit / Readiness CRM & Analytics** — Simple tags (`#shed`) cover sub triage without dashboard bloat.
- **Gig Business / Band CRM** (Call times, venue maps, invoicing, payroll) — Belongs in Calendar/email.
- **Automatic OMR (Optical Music Recognition) to Transpose Static PDFs** — Multi-horn sibling charts, live chord-chart transposition, and clear `"PLAY IN X"` banners solve the real problem cleanly.

---

## Post-Soft-Launch Roadmap (v1.1+)

1. **Stage Annotations:** Freehand pencil, highlighter, text callouts, and stamps (`D.S.`, `Coda`) persisted in `db.annotations` (schema & `.gigbundle` support already wired).
2. **Audio Reference Tracks UI:** Attach and play local reference recordings from `db.audioTracks` (schema & `.gigbundle` support already wired).
3. **Persistent Chart-Level Road-Map Notes & Reference URLs:** Permanent arrangement cues shown alongside one-off gig slot notes in Stage Reader.
4. **In-Place Chart Versioning (`v2` replaces `v1`)** + **Mid-Set "Played" State & Live Reorder** in Stage Reader drawer + **Filename `(Composer)` Parsing**.
5. **Optional Pure-Client Incremental Cloud Backup & Sync (`RemoteSyncStore`):** Sync immutable `blobs/<sha256>.bin` incrementally + compact `manifest.json` to user-owned Dropbox, Google Drive (`drive.file`), OneDrive, S3/R2, or WebDAV—protecting against browser storage clears with zero backend server.
