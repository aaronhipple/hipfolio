# HipFolio

**A local-first, offline-capable sheet music, fakebook, and chord-chart web app for PC, iPad, and Android.**

[**Launch HipFolio →**](https://aaronhipple.github.io/hipfolio/) · [**Getting Started Guide**](./docs/GETTING_STARTED.md) · [**Use Cases & Roadmap**](./docs/USE_CASES.md)

> **100% Local & Private:** HipFolio runs entirely in your browser (IndexedDB + OPFS). There are no accounts, no cloud servers, and no tracking—your PDFs and setlists never leave your device unless you export a backup file yourself.

---

## Why HipFolio?

Built for working sidemen, bandleaders, and doublers who prep on a laptop and perform from an iPad or phone:

- **One Fast Library for Every Band:** Organize charts and books into Projects (`Jazz Quartet`, `Soul Band`) with instant multi-token search across titles, composers, keys, tags, and books.
- **Built-in Fakebook Indexes & Calibration:** Install curated fakebook indexes, link your own C / B♭ / E♭ / Bass PDF scans, and calibrate scan offsets or missing pages once per PDF.
- **Interactive Transposing Chord Charts:** Import `irealb://` links and `.html` playlists to read crisp, live-transposing chord charts across all 12 keys and horn transpositions—and export them as vector PDFs.
- **Effortless Setlist Assembly:** Paste messy text setlists (with keys, tempos, set breaks, and notes), auto-match against your library, swap editions in place, keep chartless tunes as Stage Cards, and export merged Setlist PDFs, 1-page Floor Setlists, or portable `.igbset` packets.
- **Finger-First Stage Reader:** Dark high-contrast chrome, Daylight theme, 2-page landscape spreads, 1-page portrait with quick rotate, Screen Wake Lock, Bluetooth pedal learning, on-stage Audible search, and a non-blocking Quick-Label dock for tagging keys and metadata while flipping charts.
- **Offline Device-to-Device Sync:** Export a **Full Library**, single **Project**, single **Setlist**, or selected **Book Indexes** as a `.gigbundle` archive and transfer over AirDrop, LocalSend, or USB without clobbering your iPad's horn settings or page calibrations.

New to HipFolio? Start with the [**5-Minute Getting Started Guide**](./docs/GETTING_STARTED.md).

---

## Developer Setup

See [`PLAN.md`](./PLAN.md) for the full architecture, data model, and roadmap, and [`AGENTS.md`](./AGENTS.md) for strict project conventions.

### Tech Stack
- **UI:** Preact + TypeScript (strict) + `@preact/signals` + Vite
- **Styling:** Native 2026 CSS + CSS Modules (`*.module.css`) + `src/styles/tokens.css` (no Tailwind, no SCSS)
- **Storage:** Dexie.js (IndexedDB) for metadata + OPFS (with Dedicated Worker `createSyncAccessHandle` for iPadOS Safari and IndexedDB fallback) for content-addressed SHA-256 blobs
- **Validation & ZIP:** `zod` (canonical schemas & boundary validation) + `fflate` (streaming async `.gigbundle` & ZIP handling)
- **PDF Rendering & Export:** `pdfjs-dist` (Web Worker) behind `PdfRenderer` (`src/pdf/`) + lazy-loaded `pdf-lib` & `@pdf-lib/fontkit` for merged Setlist PDF & vector chord-chart export
- **PWA:** `vite-plugin-pwa` (Workbox `injectManifest`, `registerType: 'prompt'`) precaching the app shell, fonts, and `pdf.worker.mjs`
- **Tooling:** Biome (`@biomejs/biome`), Vitest (`happy-dom` + `fake-indexeddb`), Playwright (Desktop, iPad Portrait/Landscape, Android)

### Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:5173`. To test the production PWA build locally:

```bash
npm run build
npm run preview
```

### Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Start Vite dev server (`http://localhost:5173`) |
| `npm run build` | Typecheck + production Vite & Workbox PWA build (`dist/`) |
| `npm run preview` | Preview production `dist/` build locally |
| `npm run typecheck` | Run `tsc --noEmit` |
| `npm run lint` | Run Biome lint & format checks (`biome check .`) |
| `npm run format` | Auto-format with Biome (`biome format --write .`) |
| `npm test` | Run Vitest unit & integration test suite |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run test:e2e` | Run Playwright E2E suite (Desktop, iPad Portrait, iPad Landscape) |

> **First-time Playwright setup:** Run `npx playwright install chromium` (and optionally `npx playwright install webkit` for Safari parity).

### Project Structure

```text
├── src/
│   ├── model/         # Canonical Zod schemas & inferred TS types (Book, PdfFile, Song, Chart, Setlist, ...)
│   ├── storage/       # Dexie DB (versioned), Web Crypto SHA-256, OPFS/IDB content-addressed BlobStore
│   ├── engine/        # Pure domain logic: unified search index, .igbset & irealb:// parsers, piecewise
│   │                  #   PageAnchor resolver, 12-key transposition, fuzzy matching, Paste-to-Setlist parser
│   ├── pdf/           # Pluggable PdfRenderer interface, PdfJsRenderer, iPad GPU-safe LRU PageCache
│   ├── services/      # Import, Setlist PDF/Floor/Packet export, atomic integrity repair, & .gigbundle service
│   ├── state/         # Reactive @preact/signals store synced via Dexie liveQuery
│   ├── hooks/         # Screen Wake Lock, PWA update prompt, debounce, & Escape-key hooks
│   ├── components/    # Shared UI components (ImportModal, BookManagerModal, SetlistExportModal, ChordChartCanvas, ...)
│   ├── views/         # LibraryView, SetlistView, StageReaderView, TransferView, SettingsView
│   └── styles/        # tokens.css (dark/light themes, pointer-adaptive touch targets) & global.css
├── public/indexes/    # Curated fakebook JSON indexes & manifest
├── docs/              # Getting Started guide & Use Cases / Roadmap
├── e2e/               # Playwright E2E & visual QA tests
├── PLAN.md            # Full architecture, data model, PWA trade-offs, and phased roadmap
└── AGENTS.md          # Strict stack & UX conventions
```

### Local Test Fixtures
`e2e/hipfolio.spec.ts` and `src/engine/igbsetParser.test.ts` use local sample fixtures (`set-dec-2026.pdf` and `set-dec-2026_flat.igbset`) in the repo root. These files are listed in `.gitignore` so copyrighted sheet music is never committed to git.

---

## License & Disclaimer
Licensed under the [MIT License](./LICENSE).

HipFolio is an independent open-source project and is not affiliated with, endorsed by, or sponsored by any third-party sheet music or chord-chart software. File-format interoperability (`.igbset`, `irealb://`, `.pdf`) is provided solely for user convenience and cross-platform portability.
