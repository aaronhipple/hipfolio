<div align="center">

# HipFolio

Offline-first sheet music, fakebook, and chord-chart PWA for desktop, iPad, and Android.

[**Launch App →**](https://aaronhipple.github.io/hipfolio/) · [**Getting Started**](./docs/GETTING_STARTED.md) · [**Workflows & Roadmap**](./docs/USE_CASES.md)

| Library (Daylight) | Stage Reader (Stage Dark) |
| :---: | :---: |
| <img src="./docs/images/library-daylight.png" alt="HipFolio Library in Daylight theme" width="100%" /> | <img src="./docs/images/stage-dark.png" alt="HipFolio Stage Reader in Stage Dark theme" width="100%" /> |

</div>

HipFolio runs entirely in your browser using IndexedDB and the Origin Private File System (OPFS). There are no accounts or cloud servers. Your PDFs, indexes, and setlists stay on your device unless you export a file yourself.

---

## Features

- **Local, deduplicated library:** Import loose PDFs, folders, or ZIPs. Identical files are stored once by SHA-256 hash. Group multiple editions (Concert, B♭, E♭, Bass, fakebook pages, and chord charts) under a single song, and organize repertoire into band **Projects**. Batch re-import a Project folder to review an Unchanged/Updated/New/Stale diff and replace matching same-horn standalone chart revisions in place (or Keep Both/Skip).
- **Fakebook indexes & scan calibration:** Install curated indexes, link your own C / B♭ / E♭ / Bass scans, and calibrate each scan. Replacing a scan preserves calibration and unrelated overrides, and records the old hash only on affected charts. Project Book re-import marks the old hash **Stale** when recorded; relinking rejects an incoming hash already recorded on an affected chart. With no eligible charts, the relink can proceed without history, a stale-detection guarantee, or reactivation blocking.
- **Transposing chord charts:** Import `irealb://` links or `.html` playlists to render chord charts that transpose live across all 12 keys and horn transpositions, or export them as vector PDFs.
- **Setlist prep & export:** Build setlists from your library or paste plain-text lists (with set headers, keys, tempos, and stage notes). Override editions or horn transpositions per slot, keep chartless tunes as high-contrast Stage Cards, and export as a `.gigbundle` packet, merged PDF, individual PDF ZIP, compact floor setlist (with continuation pages for long sets), `.igbset` packet, or plain text.
- **Finger-first Stage Reader:** Stage Dark and Daylight themes, Horizontal Scroll / Vertical Scroll / Paged reading modes, 2-page landscape spreads, 1-page portrait reading, item-ordered turns that keep every section and placeholder reachable in all modes, Screen Wake Lock, Bluetooth page-turn pedal learning, mid-set audible search, and a Quick-Label dock for tagging keys and metadata while flipping charts.
- **Stage annotations (experimental, off by default):** Use Pen, Highlighter, and Text with one shared color for new marks. Edit or move existing labels, tap or sweep to erase whole marks, and turn pages without leaving Annotate mode. Marks stay with the chart page and travel in Full, Project, and Setlist transfers; Compact Gig Packets and flattened PDFs exclude them and warn when an included chart has annotations.
- **Offline device transfer:** Export your full library, a single project, a setlist, or selected book indexes and move the file between laptop, iPad, and phone over AirDrop, LocalSend, or USB. Existing app settings are preserved; for matching PDF hashes, strictly newer incoming scan calibration wins, otherwise nonempty local calibration is kept and empty fields are backfilled.

See [**Getting Started**](./docs/GETTING_STARTED.md) for installation, import, stage controls, and backup tips.

---

## Development

Architecture, data schemas, and storage trade-offs are documented in [`PLAN.md`](./PLAN.md). Code conventions live in [`AGENTS.md`](./AGENTS.md). Implementation handoff specs for the roadmap and maintainability refactor are indexed in [`docs/specs/`](./docs/specs/README.md).

### Stack

- **UI:** Preact, TypeScript (strict), `@preact/signals`, Vite
- **Styling:** Native CSS + CSS Modules (`*.module.css`) + custom properties (`src/styles/tokens.css`)
- **Storage:** Dexie.js (IndexedDB) for metadata; OPFS (with Dedicated Worker `createSyncAccessHandle` for Safari and IndexedDB fallback) for SHA-256 PDF blobs
- **Validation & Archives:** `zod` schemas at import/export/write boundaries; `fflate` for ZIP import/extraction and native `CompressionStream` in the export worker for `.gigbundle` ZIP creation
- **PDFs:** `pdfjs-dist` Web Worker behind `PdfRenderer` (`src/pdf/`); `pdf-lib` plus the repository's custom `src/workers/minimalTtfFontkit.ts` (not an npm dependency) for PDF packet and vector chord-chart export
- **PWA:** `vite-plugin-pwa` (`injectManifest`, `registerType: 'prompt'`)
- **Testing & Linting:** Biome, Vitest (`happy-dom` + `fake-indexeddb`), Playwright

### Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:5173`. For a local production PWA build:

```bash
npm run build
npm run preview
```

### Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Start Vite dev server (`http://localhost:5173`) |
| `npm run build` | Typecheck and build production PWA (`dist/`) |
| `npm run preview` | Serve `dist/` locally |
| `npm run typecheck` | Run `tsc --noEmit` |
| `npm run lint` | Run Biome checks (`biome check .`) |
| `npm run format` | Format files with Biome (`biome format --write .`) |
| `npm test` | Run Vitest unit and integration tests |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run test:e2e` | Run the full Playwright suite with committed synthetic fixtures (desktop Chromium + iPad WebKit) |
| `npm run check:budgets` | Verify production bundle and service-worker precache size budgets |
| `npm run test:pwa` | Build production PWA, check budgets, and run Playwright offline/captive-portal smoke tests |
| `npm run qa:screenshots` | Capture full light/dark interaction-state gallery into `test-results/screenshots/` |
| `npm run qa:screenshots:baseline` | Freeze current QA screenshots as a `Before` baseline for visual comparison |
| `npm run qa:chords` | Capture desktop Chromium chord-chart torture visual QA screenshots |
| `npm run docs:screenshots` | Regenerate public-domain README screenshots in `docs/images/` |

First-time Playwright setup: `npx playwright install chromium webkit` (on supported Linux, add `--with-deps` to install OS libraries). The full local Playwright config (`playwright.config.ts`) runs desktop Chromium plus iPad WebKit projects (portrait and landscape).

### Directory Layout

```text
├── src/
│   ├── model/         # Zod schemas and inferred types (Book, PdfFile, Song, Chart, Setlist, ...)
│   ├── storage/       # Dexie database, Web Crypto SHA-256, OPFS / IndexedDB BlobStore
│   ├── engine/        # Search index, .igbset & irealb:// parsers, PageAnchor resolver, transposition, text setlist parser
│   ├── pdf/           # PdfRenderer interface, PdfJsRenderer, LRU PageCache, margin auto-crop
│   ├── services/      # Import, Setlist export, integrity repair, and .gigbundle transfer services
│   ├── state/         # @preact/signals store synced via Dexie liveQuery
│   ├── hooks/         # Wake Lock, PWA update prompt, debounce, Escape key hooks
│   ├── components/    # Modals, OnboardingGuide, and ChordChartCanvas
│   ├── views/         # LibraryView, SetlistView, TransferView, SettingsView, and views/stage/ (StageReaderV2)
│   └── styles/        # tokens.css and global.css
├── public/indexes/    # Curated fakebook JSON indexes and manifest
├── scripts/           # Visual QA screenshot specs and HTML gallery builder
├── docs/              # User guides and public-domain README screenshots
├── e2e/               # Playwright E2E suite
├── PLAN.md            # System design, data model, and roadmap
└── AGENTS.md          # Project stack and UX rules
```

### Local Test Fixtures

**Committed synthetic fixtures.** `e2e/fixtures/synthetic-gig.pdf` (18 pages) and `e2e/fixtures/synthetic-gig.igbset` (17 entries) are original synthetic content dedicated under CC0-1.0. See [`e2e/fixtures/README.md`](./e2e/fixtures/README.md) for provenance, the page/entry map, and the expected import counts. `node scripts/generate-e2e-fixtures.mjs --write` regenerates them deterministically. `node scripts/generate-e2e-fixtures.mjs --check` is a read-only byte check that exits non-zero on missing, unreadable, or drifted files. The parser and import unit suites and the main Playwright global setup run that check before using the fixtures. CI also runs it explicitly before testing, then requires the full main suite on Chromium and WebKit and a separate Chromium-only production PWA offline/captive-portal smoke suite.

**Optional local real fixtures.** `set-dec-2026.pdf` and `set-dec-2026_flat.igbset` are copyrighted and gitignored. Only optional local unit checks and the local QA screenshot gallery use them; neither the main Playwright suite nor CI needs them.

---

## License

[MIT](./LICENSE).

HipFolio is an independent open-source project and is not affiliated with or endorsed by any third-party sheet music or chord-chart software. Support for `.igbset`, `irealb://`, and `.pdf` formats is provided for user interoperability.
