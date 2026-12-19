# Workflows, Scope & Roadmap

This document outlines the musician workflows HipFolio is built around, what works today, what is deliberately left out, and what is planned next.

---

## Supported Workflows

### 1. Working Sideman (Multi-Band Prep & Bandstand Reading)
- **Separate bands without duplicating files:** Assign charts and books to one or more **Projects** (`Friday Quartet`, `Soul Band`) while storing each underlying PDF once by SHA-256 hash.
- **Clean up messy imports in batches:** Drop a folder or ZIP of PDFs into a Project with automatic filename cleanup and horn detection, then use multi-select **Bulk Edit** or Stage Reader's **Quick-Label Dock** to fill in keys, tags, and credits.
- **Update revised standalone charts in place:** Batch re-import a Project folder to review an **Unchanged / Updated / New / Stale** diff. **Updated** generally requires the same song/horn and a different, not-yet-registered PDF; an already-registered hash unreferenced in the target Project is **New**. **Replace** keeps the Chart ID, setlist references, projects, tags, and annotation references while recording the old hash, but resets the page count/start page and clears explicit page lists for review. New horn editions are **New**; **Keep Both** and **Skip** are also available.
- **Fast search across everything:** Multi-token search matches titles, aliases, composers, lyricists, `#tags`, keys, and book names across the Library, Setlist picker, Choose Chart modal, and on-stage Audible drawer.
- **Assemble setlists from text messages or emails:** Paste a raw text list into **Paste Setlist** to parse set breaks (`SET 1`, `EXTRAS`), numbered tunes, keys, tempos, and notes, prioritizing matches from a chosen Project.
- **Keep chartless tunes visible:** `placeholder` slots render as high-contrast Stage Cards showing the title, called key, and stage notes, with full-stage or tile presentation depending on reading mode. Next and Previous activate every section and placeholder in order in all reading modes, including landscape 2-page turns.
- **Adapt mid-set without mutating saved data:** Call an audible from the search drawer (with a persistent **Return to Setlist** pill), live-transpose chord charts, switch sibling editions for the current session only, and see a clear `"PLAY IN X"` banner when a setlist slot's called key differs from a static PDF's written key.

### 2. Bandleader / Musical Director (Sharing Packets & Parts)
- **Hand subs the right packet:** Use **Compact Gig Packet** for a self-contained setlist with only the needed pages, or **Transfer & Backup** with blobs enabled when full source scans are required. **Setlist Sync** from the Setlist Export dialog is metadata-only and expects the recipient to already have the books/PDFs.
- **Merge without surprising the recipient:** Existing app Settings are preserved. For matching PDF hashes, strictly newer incoming scan calibration wins; otherwise nonempty local calibration is kept and empty local fields are backfilled.
- **Universal PDF & print exports for non-HipFolio players:** Export a **Merged PDF** (with optional TOC, set dividers, stage cards, horn-specific parts, and vector chord charts), **Individual PDFs (`.zip`)**, a compact **Floor Setlist** with continuation pages for long sets, an **iGigBook (`.zip`)** packet, or plain text.
- **Group multi-horn arrangements:** Keep Concert, B♭, E♭, Bass, and chord-chart editions grouped under one canonical Song.

### 3. Doubler / Multi-Instrumentalist
- **Global horn + per-slot override:** Set a default transposition (`C`, `B♭`, `E♭`, `Bass`) in Settings so fakebooks, standalone PDFs, and chord charts resolve to your primary horn automatically, and override individual setlist slots when switching instruments on a tune.

### 4. Fakebook & Archive Management
- **Curated indexes + per-scan calibration:** Install built-in fakebook indexes, link your own PDF scans per horn slot, auto-match known scans, and use piecewise **Page Anchors** + **Missing Pages** when a scan has front-matter offsets or omitted pages.
- **Duplicate triage & integrity repair:** Review and merge duplicate song entries safely in **Duplicates**, and run database/blob integrity checks from **Settings**.

---

## Deliberately Out of Scope

To keep the app fast, predictable on stage, and simple to maintain offline, HipFolio does not include:

- **Metronome, tuner, or audio time-stretching looper:** Dedicated practice apps already handle these well.
- **Real-time multi-device page-turn sync:** Live leader-to-sideman page turning over venue Wi-Fi or Bluetooth adds connection failure modes on stage and conflicts with local-only operation.
- **Practice trackers & readiness analytics:** Tags (such as `#shed`) cover repertoire triage without dashboard clutter.
- **Band business CRM:** Call times, contracts, invoicing, and payouts belong in calendar and accounting tools.
- **Optical Music Recognition (OMR) on static PDFs:** Transposing scanned notation via OMR is error-prone; sibling horn PDFs, live-transposing chord charts, and clear called-key banners are more reliable on a gig.

---

## Roadmap

Workstreams and durable dependencies. Spec IDs are stable identifiers, so active numbering skips deferred specs. A feature counts as **done** only when its user-facing workflow, persistence, relevant transfer behavior, tests, and docs exist; schema/resolver support alone is a foundation.

### Foundational maintainability — start now
10. **[Behavior-preserving component refactor](./specs/10-component-maintainability-refactor.md).** Start the enabling refactor now: characterize behavior and extract the helper, presentation, state, navigation, and viewport seams that feature work will use. Spec 10 has no feature gates; same-file feature/refactor PRs serialize by merge order, and urgent correctness fixes may land independently. Done when features can land mostly in leaf/model/hook files with minimal shell changes, while behavior, lazy-loading, and build budgets remain intact.

### P0 correctness — Phase 1 blockers resolved
1. **Done — [Book-scan relink history](./specs/01-book-scan-superseded-hashes.md).** **Manage Books** records the replaced PDF hash only on affected charts and preserves unrelated overrides, IDs, references, and calibration. Project Book re-import marks the replaced hash **Stale** when recorded. Relinking rejects an incoming hash already recorded by an affected chart. With no eligible charts, it can proceed without writing chart history, guaranteeing stale classification, or blocking reactivation.
2. **Done — [Item-ordered Stage navigation](./specs/02-placeholder-navigation.md).** Forward and backward turns activate sections, placeholders, and charts in order across reading modes. Landscape 2-page turns stop at the first boundary, while keeping the two-page spread.

### Next features
- **4. [Stage annotation MVP](./specs/04-stage-annotations.md).** Deliver a normalized SVG overlay with highlighter, text, musical stamps, and freehand ink; finger-first controls; zoom/pan coexistence; per-chart/per-page persistence; non-destructive `.gigbundle` round-trip; tests; and docs. Existing schema/DB/bundle fields are only a foundation. Done when all listed interactions and round-trips work on desktop and iPad.
- **7. [Persistent chart-level arrangement notes and reference links](./specs/07-chart-arrangement-notes-links.md).** Add canonical Chart fields, metadata editing UI, Stage display, versioned schema/bundle migration, and merge tests; keep these distinct from one-off setlist notes. Arbitrary absolute HTTP(S) links, including external music-service URLs such as YouTube Music and Spotify, are the lightweight alternative to local reference audio. Done when the fields are editable, visible on Stage, migrated/merged safely, and covered by tests/docs.
- **8. [Live setlist tracking](./specs/08-live-setlist-tracking.md).** Make played markers and upcoming-slot reordering **session-only by default**, with an explicit **Save Order** action to persist a reorder. Sections and placeholders must remain intact and every placeholder must remain reachable. Done when session-versus-saved behavior, the P0 navigation guarantee, tests, and docs all ship.

### Planned — Setlist Curator (Gig Prep)
- **11. [Preview and add charts to a setlist](./specs/11-setlist-curation.md).** As a setlist curator, I want to preview the chart I’m about to add so I can confirm the right edition, and add the chart I’m reading in the Library, a Project, or a Book to a saved setlist without leaving the reader.

### Later
9. **[Optional client-side incremental cloud backup/sync](./specs/09-dropbox-incremental-sync.md).** Start with a **Dropbox** adapter behind `RemoteSyncStore`, using user-owned storage and no HipFolio backend; reuse content-addressed blobs and non-destructive bundle merge. Done when a two-device first sync succeeds, a repeat sync uploads no unchanged blobs, and a concurrent-edit test proves stable-ID and timestamp merging without deleting unrelated local data while surfacing unresolved conflicts. Delta bundles and tombstones are outside this initial milestone. Not started.

### Deferred — WON'T DO for now
5. **[Reference audio](./specs/05-reference-audio.md).** Local audio import, attachments, and playback are deferred. Existing legacy `AudioTrack` data and bundle behavior stay as-is; Spec 07 external links are the lightweight alternative.
6. **[Static 12-key PDF Stage support](./specs/06-static-twelve-key-pdf-stage.md).** Further static PDF work is blocked by encrypted-source, circumvention, and other IP concerns; the MusicXML spike is larger than desired. Existing layout metadata is opaque foundation only, and limited resolver/export behavior stays as-is.

### Recently shipped
- **[Spec 03 — Synthetic E2E fixtures and CI](./specs/archive/03-synthetic-e2e-fixtures-ci.md).** Required, byte-verified synthetic PDF and `.igbset` fixtures cover parser/import units and the full CI Playwright suite on desktop Chromium and iPad WebKit. The production offline smoke stays Chromium-only.
- Core Gig MVP workflows and the two Phase 1 correctness fixes above.
- Batch diff and same-horn standalone/project chart revision replacement.
- Bluetooth pedal Learn mode.
- Curated versioned indexes plus CSV and PDF-outline index import.
- Page calibration anchors and missing-page markers.
- Margin auto-crop.
- Scoped and full `.gigbundle` ZIP/PDF transfer, with the scope limits documented in `PLAN.md`.
- Vertical reading mode (alongside Horizontal Scroll and Paged).
- Portable `.igbset`, merged/PDF, and compact floor-setlist exports.
