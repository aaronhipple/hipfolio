# HipFolio — Sheet Music PWA

A local-first, offline-capable Progressive Web App (PWA) for gigging musicians across **PC, iPad, and Android**. Designed to eliminate duplicate PDFs, make desktop setlist assembly effortless, and provide a finger-first Stage Reader with cross-platform `.igbset` setlist and `irealb://` chord-chart interoperability.

See [`PLAN.md`](./PLAN.md) for the full architecture, data model, and roadmap, and [`AGENTS.md`](./AGENTS.md) for strict project conventions.

---

## Tech Stack
- **UI:** Preact + TypeScript (strict) + `@preact/signals` + Vite
- **Styling:** Native 2026 CSS + CSS Modules (`*.module.css`) + `src/styles/tokens.css` (no Tailwind, no SCSS)
- **Storage:** Dexie.js (IndexedDB) for metadata + OPFS (with IndexedDB fallback) for content-addressed SHA-256 PDF blobs
- **Validation & Bundles:** `zod` (boundary validation & `z.infer` types) + `fflate` (async `.gigbundle` & Project Book ZIPs)
- **PDF Rendering:** `pdfjs-dist` (Web Worker) behind a pluggable `PdfRenderer` interface (`src/pdf/`)
- **PWA:** `vite-plugin-pwa` (Workbox, `registerType: 'prompt'`) precaching the app shell and `pdf.worker.mjs`
- **Tooling:** Biome (`@biomejs/biome`), Vitest (`happy-dom` + `fake-indexeddb`), Playwright (Desktop + iPad Portrait/Landscape)

---

## Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:5173`. To test the production PWA build locally:

```bash
npm run build
npm run preview
```

---

## Scripts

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

---

## Project Structure

```text
├── src/
│   ├── model/         # Canonical Zod schemas & inferred TS types (Book, PdfFile, Song, Chart, Setlist, ...)
│   ├── storage/       # Dexie DB (versioned), Web Crypto SHA-256, OPFS/IDB content-addressed BlobStore
│   ├── engine/        # Pure domain logic: .igbset parser, piecewise PageAnchor resolver, 12-key transposition,
│   │                  #   fuzzy title/filename matching, Paste-to-Setlist parser
│   ├── pdf/           # Pluggable PdfRenderer interface, PdfJsRenderer, iPad GPU-safe LRU PageCache
│   ├── services/      # Import service (.igbset + Project Book batch diff) & portable .gigbundle/.json service
│   ├── state/         # Reactive @preact/signals store synced via Dexie liveQuery
│   ├── hooks/         # Screen Wake Lock & gig-safe PWA update prompt hooks
│   ├── components/    # Shared UI components (ImportModal)
│   ├── views/         # LibraryView, SetlistView, StageReaderView, SettingsView
│   └── styles/        # tokens.css (stage dark/light themes, 52px touch targets) & global.css
├── e2e/               # Playwright E2E & visual QA tests
├── .pi/agents/        # Project-local subagent definitions (implementer, unit-tester, e2e-tester, reviewer, ux-reviewer)
├── PLAN.md            # Full architecture, data model, PWA trade-offs, and phased roadmap
└── AGENTS.md          # Strict stack & UX conventions
```

---

## Local Test Fixtures
`e2e/hipfolio.spec.ts` and `src/engine/igbsetParser.test.ts` use local sample fixtures (`set-dec-2026.pdf` and `set-dec-2026_flat.igbset`) in the repo root. These files are listed in `.gitignore` so copyrighted sheet music is never committed to git.

---

## License & Disclaimer
Licensed under the [MIT License](./LICENSE).

HipFolio is an independent open-source project and is not affiliated with, endorsed by, or sponsored by any third-party sheet music or chord-chart software. File-format interoperability (`.igbset`, `irealb://`, `.pdf`) is provided solely for user convenience and cross-platform portability.
