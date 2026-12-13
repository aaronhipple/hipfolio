# Project Conventions — Sheet Music PWA

Read `PLAN.md` for the full architecture, data model, and phased roadmap.

## Tech Stack (Strict)
- **Framework:** Preact + TypeScript (strict) + `@preact/signals` + Vite. Do **not** install React or `preact/compat`.
- **Styling:** Native 2026 CSS + CSS Modules (`*.module.css`) + `src/styles/tokens.css` (CSS custom properties, native nesting, `100dvh`, `env(safe-area-inset-*)`). Do **not** use Tailwind CSS or SCSS.
- **Storage:** Dexie.js (IndexedDB) for metadata + OPFS (with IndexedDB fallback) for content-addressed SHA-256 PDF blobs.
- **Validation & ZIP:** `zod` for canonical schemas (`z.infer`) and boundary validation (imports, exports, migrations, writes — skip on hot Dexie reads); `fflate` for `.gigbundle` and Project Book ZIP handling.
- **PDF Rendering:** `pdfjs-dist` (Web Worker) behind a clean `PdfRenderer` interface.
- **PWA:** `vite-plugin-pwa` (Workbox, `registerType: 'prompt'`) precaching the app shell and `pdf.worker.mjs`.
- **Linting & Formatting:** Biome (`@biomejs/biome`).
- **Testing:** Vitest for unit/integration tests; Playwright (Chromium + WebKit, desktop + iPad viewports) for E2E tests.

## Core Design Principles
- **Zero duplicates:** Every physical PDF is keyed by SHA-256 hash (`PdfFile.id`). Separate `Book` (logical index), `PdfFile` (physical scan), `Song` (canonical tune), and `Chart` (edition/page range).
- **Finger-first iPad UX:** Minimum `52px` touch targets for stage controls, high-contrast dark stage chrome, `overscroll-behavior: none`, Screen Wake Lock in Stage Reader.
- **Landscape = 2-page spread:** Never use 1-page fit-width in landscape reading mode.
- **Setlist Placeholders:** Never skip `kind: 'placeholder'` items when stepping through a setlist—render a high-contrast Stage Card.
- **Test fixtures:** Real sample files `set-dec-2026.pdf` (31 pages) and `set-dec-2026_flat.igbset` (29 entries) live in the repo root for import & E2E verification.
