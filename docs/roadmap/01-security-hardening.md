# 01 — Security Hardening Audit & Remediation Plan

## Baseline Strengths
HipFolio's core rendering and validation posture is clean:
- **Zero DOM/HTML XSS sinks:** No `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `document.write`, `eval`, `new Function`, or `window.open` anywhere in `src/`.
- **Canvas-only PDF rendering:** `pdfjs-dist` renders exclusively to `<canvas>` with no HTML annotation layer or interactive link service.
- **Content-addressed storage & Zod schemas:** `.gigbundle` blobs are SHA-256 verified (`StreamingSha256`) before persistence, OPFS `getFileHandle()` inherently blocks path traversal (`/` and `..`), and `zod/mini` object schemas strip unknown properties (preventing `__proto__` pollution).
- **Captive-portal-safe runtime cache:** `src/sw.ts:50-69` restricts optional asset caching to same-origin `GET` responses with HTTP `200` and non-`text/html` `Content-Type`.

---

## High-Severity Findings

### 1. Cross-Origin CSRF into Service Worker `/share-target` → Zero-Click DB Write & Tab OOM
- **Citations:** `src/sw.ts:74-123`, `src/App.tsx:76-89`, `src/components/ImportModal.tsx:438, 484-490, 625`
- **Mechanism:**
  1. `src/sw.ts:118-123` intercepts any `POST` ending in `/share-target` without verifying `url.origin === self.location.origin` or `Sec-Fetch-Site`. Any third-party webpage can auto-submit `<form method="POST" enctype="multipart/form-data" action="https://<hipfolio-host>/hipfolio/share-target">`, writing attacker-controlled files into `hipfolio-share-inbox` (with no file-count or byte-size limit) and redirecting to `/?shared=1`.
  2. On boot, `src/App.tsx:76-89` reads the inbox and mounts `ImportModal` with `initialFiles`.
  3. `src/components/ImportModal.tsx:625` automatically calls `processFileList(initialFiles)`. If the payload is an `.html`/`.ireal` file containing an `irealb://` link (`ImportModal.tsx:484-490`), `importIrealPlaylist` executes immediately—**writing arbitrary songs/charts into IndexedDB with zero user confirmation**. If it is a `.zip`, `asyncUnzip(bytes)` (`ImportModal.tsx:438`) runs immediately and can OOM-kill the tab.
- **Remediation:**
  1. In `src/sw.ts`, enforce `url.origin === self.location.origin` and reject requests where `event.request.headers.get('sec-fetch-site') === 'cross-site'` (native OS Share Target launches send `sec-fetch-site: none` or `same-origin`; cross-site HTML forms send `cross-site`).
  2. Enforce a file-count cap (e.g. `<= 25` files) and total byte cap in `handleShareTarget` before writing to `hipfolio-share-inbox`.
  3. In `ImportModal.tsx`, route shared/launched iReal links and files through an explicit preview/confirm step before mutating IndexedDB (matching `BundleImportPreview`).

### 2. Unbounded ZIP & `.gigbundle` Decompression (Zip Bombs, RAM OOM, & Orphaned OPFS Exhaustion)
- **Citations:** `src/components/ImportModal.tsx:57-66, 437-440`, `src/services/bundleService.ts:220-251, 257-363, 1214-1241`
- **Mechanism:**
  1. **Full-RAM unzip:** `ImportModal.tsx:59, 438` invokes `fflate.unzip(data)` with no entry filter, entry-count limit, or inflated-byte ceiling. A ~50 KB zip bomb dropped as `.zip` inflates gigabytes in RAM and triggers WebKit Jetsam / tab crash.
  2. **Unbounded `manifest.json` buffer:** Both `streamUnzipBundle` (`bundleService.ts:221-251`) and `inspectBundle` (`bundleService.ts:1214-1241`) push `manifestChunks` without a byte limit before calling `strFromU8()` and `JSON.parse()`.
  3. **Pre-validation blob persistence:** `streamUnzipBundle` (`bundleService.ts:257-363`) writes `blobs/*` entries straight into `targetBlobStore` *before* `manifest.json` is parsed/validated and without per-blob or cumulative inflated-byte caps. A malformed archive (or one with unreferenced blob hashes) leaves gigabytes of orphaned blobs permanently in OPFS/IndexedDB.
- **Remediation:**
  1. Replace `fflate.unzip` in `ImportModal.tsx` with streaming `Unzip` enforcing max entry count (`<= 500`), max single-entry bytes (`<= 250 MB`), max cumulative inflated bytes (`<= 1 GB`), and extension filtering before calling `file.start()`.
  2. Cap `manifest.json` inflation in `bundleService.ts` (e.g. `<= 32 MB`), enforce cumulative/per-blob byte ceilings, record newly written blob hashes during `streamUnzipBundle`, and delete any newly written blobs on import failure or if unreferenced by the validated manifest.

### 3. Silent Library Overwrite via Spoofed Future `updatedAt` Timestamps on `.gigbundle` Import
- **Citations:** `src/services/bundleService.ts:1466-1884`, `src/model/schemas.ts:36-44, 64-75, 90-108, 149-155`
- **Mechanism:**
  - `importBundleInner` overwrites existing local records whenever `incoming.updatedAt >= existing.updatedAt`.
  - Because `updatedAt` has no upper bound (`z.number()`), `Song` dedup matches by `normalizedTitle` (`bundleService.ts:1581`), and `Chart` dedup matches by `(bookId, songId, bookPage)` (`bundleService.ts:1656-1664`) with deterministic curated `bookId`s (e.g. `real-book-6th-ed`), a crafted `.gigbundle` from an untrusted peer with `updatedAt: 9999999999999` silently overwrites existing songs, curated chart page mappings, setlists, and annotations.
- **Remediation:**
  1. Clamp incoming `updatedAt` timestamps to `Math.min(incoming.updatedAt, importStartedAt + 60_000)` during bundle ingestion.
  2. Surface overwrite counts in `BundleImportPreview` (*"Updates N existing items"*) and add an explicit *"Keep my existing editions when conflicts exist"* default for `setlist-sync` and `setlist-packet` bundles (reserving overwrite-by-timestamp as default only for full `backup` restores).

---

## Medium & Defense-in-Depth Findings

### 4. Add `<meta http-equiv="Content-Security-Policy">` to `index.html`
- **Citation:** `index.html:1-54`
- **Context:** GitHub Pages does not support custom HTTP response headers, making a `<meta>` CSP the primary defense-in-depth barrier against XSS or unexpected external requests.
- **Remediation:** Move the tiny inline theme-boot snippet (`index.html:21-35`) into a small static script (or hash-allowlist it) and add:
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'`
  *(Verify in `e2e/pwa-offline.spec.ts` across dev/preview builds.)*

### 5. Explicitly Disable `isEvalSupported` & Scripting in `pdfjs-dist`
- **Citations:** `src/pdf/pdfJsRenderer.ts:296, 314`, `src/services/importService.ts:58`
- **Context:** `pdfjs-dist` defaults `isEvalSupported` to `true` (compiling PDF font/PostScript functions via `new Function`, the vector behind CVE-2024-4367, and incompatible with a strict CSP without `'unsafe-eval'`).
- **Remediation:** Pass `isEvalSupported: false` to all three `getDocument(...)` calls.

### 6. Catastrophic ReDoS in iReal Pro Chord Parser (`FULL_CHORD_REGEX`)
- **Citation:** `src/engine/irealParser.ts:82-90, 348`
- **Context:** `FULL_CHORD_REGEX` wraps `CHORD_QUALITY_PART` in `((?:...)*)` anchored at `$`, with overlapping alternatives (`69` vs `6`+`9`, `maj7` vs `maj`+`7`, `min7` vs `min`+`7`). A crafted `irealb://` token like `(C696969696969696969696969696969696969X)` triggers $O(2^n)$ backtracking and freezes the UI thread.
- **Remediation:** Reject tokens with `trimmed.length > 32` at the top of `parseIrealChord()` and disambiguate overlapping alternatives in `CHORD_QUALITY_PART`.

### 7. GitHub Actions Token & Permission Scoping
- **Citations:** `.github/workflows/deploy-pages.yml:10-26`, `.github/workflows/ci.yml:20-26`
- **Context:**
  1. `deploy-pages.yml` declares `pages: write` and `id-token: write` at the workflow root rather than solely on the `deploy` job.
  2. Both workflows write `x-access-token:${GH_TOKEN}` into `.git/config` via `git remote add origin`, leaving the token readable on disk during `npm ci` / test runs.
- **Remediation:** Scope workflow root permissions to `contents: read` (elevating only `deploy` to `pages: write` / `id-token: write`), authenticate `git fetch` via ephemeral `http.extraHeader` (or scrub the remote URL immediately after fetch), and pin third-party/GitHub actions to commit SHAs.

### 8. Low-Severity Hardening Polish
- Enforce `/^[a-f0-9]{64}$/i` on `PdfFileSchema.id` (`src/model/schemas.ts:48`).
- Add a recursion depth (`<= 16`) and node cap (`<= 5,000`) to `parseOutlineItems()` (`src/pdf/pdfJsRenderer.ts:185-221`).
- Cap `.igbset` XML input length (`<= 5 MB`) and reject `<!ENTITY` declarations before `DOMParser.parseFromString` (`src/engine/igbsetParser.ts:20-21`).
