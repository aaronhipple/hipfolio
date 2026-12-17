# 02 — Bundle & Service Worker Precache Slimming Plan

## Current Measured Footprint (`dist/` as of `e6324b1`)

| Layer | Files | Raw / Minified | Gzip (lvl 9) | Budget Utilization |
| :--- | ---: | ---: | ---: | :--- |
| **Entry Boot** (`index.html` + `index-*.js/css` + 3× Oswald `.woff2`) | 6 | `406.10 KiB` | `135.12 KiB` | `index.js`: `290.0 / 345 KiB` (84%) · `index.css`: `76.4 / 95 KiB` (80%) |
| **Tier-1 SW Precache** (`self.__WB_MANIFEST`) | 59 | `4,155.58 KiB` | `1,317.79 KiB` | **`4,155.6 / 4,500 KiB` (92.3%)** |
| **Tier-2 Runtime / Non-Precached** (`fontkit`, `indexes/*`, `fonts/*.ttf`, `.woff`, `sw.js`) | 31 | `1,702.63 KiB` | `520.65 KiB` | — |
| **Total `dist/`** | 90 | `5,858.21 KiB` | `1,838.44 KiB` | — |

### Exact Third-Party Contribution Breakdown

| Dependency | Emitted Assets | Layer | Raw / Minified | Gzip (lvl 9) |
| :--- | :--- | :--- | ---: | ---: |
| `pdfjs-dist` (legacy core + worker) | `pdf.worker.min-*.mjs` + `pdf-*.js` | Tier-1 SW | `1,784.88 KiB` | `532.02 KiB` |
| `pdfjs-dist` (`nowasm` JS fallbacks) | `pdfjs-wasm/{openjpeg,jbig2}_nowasm_fallback.js` | **Tier-1 SW** | **`459.86 KiB`** | **`128.11 KiB`** |
| `pdfjs-dist` (WASM scan decoders) | `pdfjs-wasm/{openjpeg,jbig2,qcms_bg}.wasm` | Tier-1 SW | `411.21 KiB` | `143.64 KiB` |
| `@pdf-lib/fontkit` | `assets/fontkit.es-*.js` | **Tier-2 Runtime** | **`695.82 KiB`** | **`321.62 KiB`** |
| `pdf-lib` + `pako` | `assets/es-*.js` (`366.1`) + `assets/pako-*.js` (`43.9`) | Tier-1 SW | `409.98 KiB` | `171.08 KiB` |
| `dexie` | Inside `assets/index-*.js` (33% of entry JS) | Entry + Tier-1 | `96.04 KiB` | `30.39 KiB` |
| `@fontsource/oswald` + TTFs | 3× `.woff2` (`36.8`), 3× dead `.woff` (`46.9`), 2× `.ttf` (`53.0`) | Entry / Tier-2 | `136.74 KiB` | `115.35 KiB` |
| `zod/mini` | Inside `assets/index-*.js` (8.3% of entry JS) | Entry + Tier-1 | `24.11 KiB` | `7.05 KiB` |
| `workbox-*` | `sw.js` + `workbox-window` + `virtual_pwa-register` | SW + Tier-1 | `23.02 KiB` | `8.20 KiB` |
| `fflate` (duplicated in 2 chunks) | `bundleService-*.js` (`10.6`) + `exportWorker-*.js` (`11.2`) | Tier-1 SW | `21.81 KiB` | `10.14 KiB` |
| `preact` + `@preact/signals` | Inside `assets/index-*.js` | Entry + Tier-1 | `24.47 KiB` | `9.38 KiB` |

---

## Evaluation of "Irreducible" Libraries vs. Native Replacements

### 1. `@pdf-lib/fontkit` (`695.82 KiB` raw / `321.62 KiB` gz) — **Eliminate Outright**
- **What we actually use it for:** Imported dynamically in `src/workers/setlistPacketCore.ts:696,1136` *solely* to embed `public/fonts/oswald-latin-400.ttf` and `oswald-latin-500.ttf` when exporting iReal Pro chord charts to PDF.
- **Why it is 100% redundant:** `src/services/chordPdfRenderer.ts:72-97` (`sanitizePdfText`) **already converts every non-ASCII musical glyph (`♭` → `b`, `♯` → `#`, `Δ` → `maj7`, `ø` → `m7b5`, curly quotes/dashes) into pure WinAnsi (`0x20–0x7E`, `0xA0–0xFF`)**! Shipping a 700 KiB OpenType/CFF/Brotli/complex-shaping engine for WinAnsi ASCII strings is massive overkill.
- **Native replacement options:**
  - **Option A (Zero custom font parsing, `-748.85 KiB` raw / `-353.41 KiB` gz):** Drop `@pdf-lib/fontkit` and `public/fonts/oswald-latin-*.ttf` completely; render exported chord-chart PDFs with `StandardFonts.HelveticaBold` / `Helvetica` (built into every PDF viewer at `0 bytes`, optionally applying PDF horizontal text scaling `Tz` `85%` if a condensed Oswald-like proportion is desired).
  - **Option B (~3–4 KiB custom WinAnsi TTF adapter):** If exact Oswald outlines in exported PDFs are desired, `pdf-lib`'s `registerFontkit` interface only calls `fontkit.create(uint8Array)` and reads static TTF tables (`head`, `hhea`, `hmtx`, `os2`, `post`, `cmap`, `loca`, `glyf` metrics). A ~120-line pure-TS reader for our two known static Latin TTF files replaces all `696 KiB` of `@pdf-lib/fontkit`.

### 2. `fflate` (`21.81 KiB` raw) vs. Native `CompressionStream` / `DecompressionStream`
- **Write path (`exportWorker-*.js` — Replace with Native `CompressionStream('deflate-raw')`):**
  - `src/workers/pdfPackerCore.ts` **already implements our own zero-copy PKZIP + ZIP64 + CRC32 framing engine!** It only imports `fflate` for `deflateSync(manifestBytes)` and `strToU8` (`new TextEncoder().encode(...)`).
  - `src/workers/setlistPacketCore.ts` only creates **uncompressed (`STORE`, level 0)** ZIPs (`individual-zip` and `igigbook-zip`), which can call `buildZipFromBlobs` in `pdfPackerCore.ts` directly!
  - Native `CompressionStream('deflate-raw')` has shipped in Safari/iPadOS since **16.4 (March 2023)**, Chromium since **103 (2022)**, and Firefox since **113 (2023)** (with automatic `STORE` method-0 fallback if ever absent).
  - **Result:** Completely eliminates `fflate` from `exportWorker` (`-11.17 KiB` raw / `-5.30 KiB` gz) and removes Vite's `[INEFFECTIVE_DYNAMIC_IMPORT]` build warning on `fflate`!
- **Read path (`bundleService-*.js` — Keep `fflate`):**
  - `DecompressionStream` only inflates raw deflate streams—it does *not* parse PKZIP Local File Headers, bit-3 Data Descriptors, or ZIP64 extra fields. Keeping `fflate`'s battle-tested streaming `Unzip` on the import side costs only `10.64 KiB` raw (`4.84 KiB` gz) outside the entry bundle.

### 3. `pdf-lib` (`366.10 KiB` raw) + `pako` (`43.88 KiB` raw) — **Keep for Page Copying, Do Not Hand-Roll**
- While vector drawing (TOC, section dividers, chord charts) is simple PDF syntax, `outDoc.copyPages(srcDoc, indices)` across real-world scanned fakebooks must parse compressed cross-reference streams (`/Type /XRef`), object streams (`/Type /ObjStm`), incremental PDF updates, and inherited `/Resources` + `/MediaBox` trees. Hand-rolling a PDF object-graph cloner risks corrupting user scans. Keep `pdf-lib` isolated inside `exportWorker`.

---

## Ranked Execution Plan

1. **Move `pdfjs-wasm/*_nowasm_fallback.js` out of Tier-1 SW precache into Tier-2 `CacheFirst`** (`vite.config.ts` `globIgnores` + `src/sw.ts` optional asset route):
   - **Saves `-459.86 KiB` raw (`-128.11 KiB` gz)** from Tier-1 SW precache in 4 lines of config. Every target browser with Service Workers + OPFS supports WASM (and standard iPadOS/Android/Desktop use `.wasm` exclusively; Tier-2 still caches the fallback on demand if a user runs iOS Lockdown Mode).
2. **Remove `@pdf-lib/fontkit` (`package.json` + `setlistPacketCore.ts`):**
   - **Saves `-695.82 KiB` raw (`-321.62 KiB` gz)** (plus `-53.03 KiB` `.ttf` if using `StandardFonts.HelveticaBold`).
3. **Replace `@fontsource/oswald` (3 static `.woff2` + 3 dead `.woff`) with a single self-hosted variable `oswald-latin-wght.woff2`** (and remove duplicate `@fontsource` imports in `ChordChartCanvas.tsx`):
   - **Saves `~-17 KiB` raw/gz on Entry Boot & Tier-1 SW**, plus **`-46.90 KiB`** of dead `.woff` files in `dist/`.
4. **Replace `fflate` in `exportWorker` (`pdfPackerCore.ts` + `setlistPacketCore.ts`) with native `CompressionStream('deflate-raw')` + `TextEncoder` + `buildZipFromBlobs`:**
   - **Saves `-11.17 KiB` raw (`-5.30 KiB` gz)** from Tier-1 SW precache and silences the Vite build warning.

### Projected Totals After Items 1–4
- **Entry Boot:** `406 KiB` → **`~389 KiB` raw** (`135 KiB` → **`~118 KiB` gz**)
- **Tier-1 SW Precache:** `4,155.6 KiB` (`92.3%`) → **`~3,667 KiB` raw** (`81.5%` of `4,500 KiB` budget; **`-488 KiB` raw / `-150 KiB` gz**)
- **Total `dist/`:** `5,858 KiB` → **`~5,045 KiB` raw** (**`-813 KiB` raw / `-370 KiB` gz**)
