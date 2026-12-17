# Workflows, Scope & Roadmap

This document outlines the musician workflows HipFolio is built around, what works today, what is deliberately left out, and what is planned next.

---

## Supported Workflows

### 1. Working Sideman (Multi-Band Prep & Bandstand Reading)
- **Separate bands without duplicating files:** Assign charts and books to one or more **Projects** (`Friday Quartet`, `Soul Band`) while storing each underlying PDF once by SHA-256 hash.
- **Clean up messy imports in batches:** Drop a folder or ZIP of PDFs into a Project with automatic filename cleanup and horn detection, then use multi-select **Bulk Edit** or Stage Reader's **Quick-Label Dock** to fill in keys, tags, and credits.
- **Fast search across everything:** Multi-token search matches titles, aliases, composers, lyricists, `#tags`, keys, and book names across the Library, Setlist picker, Choose Chart modal, and on-stage Audible drawer.
- **Assemble setlists from text messages or emails:** Paste a raw text list into **Paste Setlist** to parse set breaks (`SET 1`, `EXTRAS`), numbered tunes, keys, tempos, and notes, prioritizing matches from a chosen Project.
- **Never skip unlinked tunes on stage:** Chartless `placeholder` slots render as full-screen Stage Cards showing the title, called key, and stage notes.
- **Adapt mid-set without mutating saved data:** Call an audible from the search drawer (with a persistent **Return to Setlist** pill), live-transpose chord charts, switch sibling editions for the current session only, and see a clear `"PLAY IN X"` banner when a setlist slot's called key differs from a static PDF's written key.

### 2. Bandleader / Musical Director (Sharing Packets & Parts)
- **Hand subs a single ready-to-play file:** Export a Project, Setlist, or selected Books as a `.gigbundle` archive that merges into another HipFolio user's library without overwriting their horn settings or scan offsets.
- **Universal PDF & print exports for non-HipFolio players:** Export a **Merged PDF** (with optional TOC, set dividers, stage cards, horn-specific parts, and vector chord charts), **Individual PDFs (`.zip`)**, a 1-page **Floor Setlist**, an **iGigBook (`.zip`)** packet, or plain text.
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

1. **Stage annotations:** Freehand ink, highlighter, text notes, and musical stamps (`D.S.`, `Coda`) layered over PDFs (storage schema and `.gigbundle` archive fields are already in place).
2. **Reference audio tracks:** Attach and play local reference recordings per song or chart (storage schema and `.gigbundle` fields already in place).
3. **Persistent chart-level arrangement notes & links:** Permanent roadmap cues (`"4-bar drum intro"`) and reference URLs stored on a Chart, separate from one-off setlist slot notes.
4. **In-place chart revision replacement (`v2` → `v1`):** Swap an updated PDF scan into an existing Chart while keeping all setlist references, project memberships, and metadata intact.
5. **Live setlist tracking on stage:** Mark tunes as played and reorder upcoming slots directly inside the Stage Reader drawer.
6. **Optional client-side cloud backup:** Incremental blob + manifest sync to user-owned storage (Dropbox, Google Drive, OneDrive, S3/R2, or WebDAV) directly from the browser, with no HipFolio backend server.
