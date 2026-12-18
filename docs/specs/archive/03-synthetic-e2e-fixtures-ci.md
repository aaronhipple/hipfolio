# Spec 03 — Synthetic E2E fixtures and CI

## 1. Handoff summary

- **Priority:** P0 engineering enabler.
- **Status:** Closed. Implemented in `f00189d` and `4987eb2` and verified locally on all three browser projects. Measuring actual hosted CI time on the first PR run is a follow-up, not a closure requirement.
- **Dependencies:** None; base synthetic fixtures and CI wiring are reused by active Specs 04, 07, and 08.
- **Risk:** Medium — fixture determinism, cross-browser WebKit behavior, and CI runtime.
- **Roadmap:** [`docs/USE_CASES.md`](../../USE_CASES.md#recently-shipped-not-all-phase-1-closure-criteria-are-met) (Recently shipped).

Before this work, the full fixture-dependent Playwright suite read gitignored copyrighted files from the repository root and could not run in CI. Commit small, original synthetic PDF and `.igbset` fixtures with provenance/license notes and a deterministic generator/checker, migrate the main E2E spec to equivalent synthetic assertions, and make CI install Chromium and WebKit and run the full Playwright suite. The production PWA offline smoke spec may remain Chromium-only.

## 2. Required outcomes (normative)

### Committed synthetic fixture set

- Commit an original synthetic sheet-music-like PDF and a matching `.igbset` plist fixture set under the E2E fixture area, plus provenance/license notes and a deterministic fixture generator/checker. Fixtures must be 100% original synthetic content with no third-party or copyrighted sheet music/scans, covered by the repository license or an explicit permissive dedication (for example CC0-1.0), safe to commit and redistribute.
- The PDF must be small, synthetic, and visually verifiable: letter pages, synthetic staff lines/shapes/notation marks and page labels, with dark pixels sufficient for existing canvas pixel verification. The `.igbset` must reference a deliberately filename-normalized PDF variant (for example the underscore form of an uploaded hyphenated filename) so import filename normalization/matching coverage is retained.
- Fixture content must cover equivalent semantic cases to the current real fixture workflow:
  - multi-page chart content including a 2-page chart;
  - an odd-page chart (3 pages);
  - a duplicate-title pair that groups into one Song with two chart editions;
  - unmatched entries referencing a missing PDF filename so import creates placeholders with source hints, including at least one with a note/subtitle;
  - enough final content to support the desktop Library overflow/virtualization scenario (supplemented in the test itself if the reduced fixture does not naturally overflow).
- Fixture titles/content must be synthetic and must not reuse copyrighted `set-dec-2026` setlist content.
- Provenance documentation must state originality/license terms, deterministic generation/check instructions, the page/entry map, expected semantic counts and grouping, multi-page/odd-page/unmatched coverage, and that root `set-dec-2026*` files remain optional local copyrighted fixtures only.
- The generator must be deterministic (no randomness or current-time values; fixed document metadata dates and drawing/text content), require no new dependency, and write both fixture files. It must support a check mode that computes expected bytes in memory and compares them byte-for-byte with committed files, exiting non-zero with the failing path on missing, unreadable, or different bytes. Check mode must not create directories, write temporary files, modify or repair fixtures, or otherwise write anything, even on failure. Only the explicit generation mode writes fixtures. It must not generate or overwrite root gitignored fixtures.
- Exact fixture file names, entry/page counts, tune titles, and generator/check script paths are implementation choices, provided the committed fixtures, provenance notes, automation commands, tests, and CI agree. Once chosen, those paths/commands are the repository automation contract rather than a requirement on unrelated implementations.

### Fail-fast fixture contract and ownership

- Spec 03 owns the base synthetic PDF/`.igbset` fixture set, provenance notes, deterministic generator/checker, fail-fast verification contract, and CI wiring. Active Specs 04, 07, and 08 may reuse the base fixtures and own any focused additional fixtures, documenting their provenance in their own specs/PRs and fixture README. Deferred specs require no fixtures.
- Required synthetic fixtures are fail-fast everywhere they are used: byte verification is mandatory in Playwright global setup, the fixture-dependent unit suites, and CI. Semantic parser/import assertions are additional coverage, not a substitute for byte equality.
- Do not skip, guard with `fs.existsSync`/`skipIf`, fall back to root `set-dec-2026*` files, or silently disable required coverage when a required fixture is missing, unreadable, or drifted.
- Optional local real-fixture parser/import tests may remain guarded with clearly named local-only/skip conditions. They are not required for CI, and they must not be confused with required synthetic fixture coverage.

### E2E migration and assertions

- Migrate the main fixture-dependent E2E spec to committed synthetic fixture paths and remove all root `set-dec-2026*` references. It must reference required fixture paths directly, fail rather than skip when they are missing or unreadable, and pass on desktop Chromium, iPad portrait WebKit, and iPad landscape WebKit. Keep the same four workflow scenarios and intent:
  1. **Import + dedupe/Library:** synthetic import summary counts matching the committed fixture (setlist items, 1 PDF imported, reused count, charts created), no “Standard Edition”, duplicate-title Song group collapsing to 1 row with 2 chart rows when expanded, title widths, setlist item rows, and desktop Library table virtualized/overflow scroll to the final tune. Make overflow deterministic: the reduced fixture may not overflow a 1280×800 desktop viewport, so seed enough additional rows/charts after the fixture count/grouping assertions or in a dedicated check, or explicitly constrain the test viewport/table height so `scrollHeight > clientHeight` before asserting scroll to the final tune; do not assume the reduced fixture alone overflows.
  2. **Stage Reader:** open setlist, Prioritize Project selector, Play Gig, non-blank canvas pixels, HUD, navigate to the 2-page chart, portrait rotate cue, landscape exactly 2 in-viewport painted panes, screenshots, HUD touch targets at least 52px, and drawer search jumping to an item and hiding “Return to Setlist”. Also open the odd 3-page chart and use default 1-page next/previous steps (independent of Spec 02) to verify every page activates in order in both directions with no blank or out-of-range page.
  3. **Placeholders/sections:** verify imported placeholders are present; add a Section via UI and a manual Placeholder via UI; launch the reader before the trailing placeholder/section run and step forward/backward confirming the imported placeholder Stage Card, section intermission card, and manual placeholder Stage Card each activate. Keep this scenario independent of Spec 02 by using item stepping or default 1-page turns rather than 2-page boundary assumptions. Capture a placeholder screenshot.
  4. **Settings/Transfer:** layout and touch checks remain equivalent, with synthetic fixture import working everywhere.
- Landscape spread assertions must count **in-viewport painted panes**, not mounted canvases. The landscape ribbon render window may mount up to four canvases (`active-1` through `active+2`), so never assert that counted mounted page canvases equal 2. Instead enumerate mounted page canvases, retain only those with non-zero dimensions whose bounding rect intersects the visible stage/ribbon viewport (not clipped off-screen), verify each has painted non-blank pixels via a per-canvas dark-pixel check, and assert exactly 2 such panes are simultaneously visible for the 2-page chart spread across desktop and iPad landscape.

### Unit fixture coverage

- Add unconditional synthetic-fixture unit coverage that invokes the non-writing fixture byte check before parsing/importing, so a targeted run of either fixture suite or `npm test` fails on drift without a separate shell command. The check must resolve the generator/check command relative to the repository, not the caller's working directory.
- Parse the committed synthetic `.igbset` unconditionally in parser coverage, asserting its setlist entries, multi-page/odd-page/duplicate/unmatched cases, subtitle handling, and XML handling.
- Import the committed synthetic `.igbset` text and actual PDF bytes unconditionally in import coverage, asserting charts created, placeholders created, imported PDF count, re-import dedupe/filename normalization, and duplicate-title grouping. Use a page-count stub or real PDF parser as appropriate; no skip guard.
- Keep the required synthetic fixture checks distinct from optional local real-fixture tests, which may remain guarded with `skipIf`/early returns and must stay clearly named as local-only.

### Playwright and CI

- Keep the existing Playwright projects: desktop Chromium, iPad portrait WebKit, and iPad landscape WebKit (iPad projects using WebKit). The full main Playwright suite runs all three projects. The production PWA offline/captive-portal smoke spec may remain Chromium-only and fixture-independent, with its own Playwright config.
- Register a Playwright global setup for the main E2E config that calls the fixture byte check once per run before tests start and propagates failure. This covers filtered runs, individual specs, and the full suite. Leave the PWA smoke config fixture-independent. No new Playwright projects or browsers beyond Chromium and WebKit.
- In CI, run a required non-writing fixture byte-check step after dependency installation. Do not run the writing generator or auto-repair fixture drift in CI. Install both Chromium and WebKit (`npx playwright install --with-deps chromium webkit`) and run the full main Playwright suite across all three projects. Keep the production PWA offline/captive-portal smoke as a separate Chromium-only CI step. Failure in either full E2E or PWA smoke must fail CI, and tests must not be conditionally skipped based on fixture presence.
- The deploy-pages production PWA smoke may remain Chromium-only; no full E2E requirement there unless separately requested.

### Out of scope

- Committing, removing, or licensing the copyrighted root `set-dec-2026*` fixtures; they remain gitignored/local.
- Migrating QA screenshot gallery specs that still use root real fixtures, unless separately requested.
- Adding feature-specific fixtures beyond the committed base set; coordinate those in the active spec that needs them.
- Changing Playwright project set/viewport sizes, production PWA smoke engine, or deploy workflow beyond what is needed for CI.
- Production source behavior changes, UI redesign, or visual snapshot/gallery regeneration.
- Replacing optional local real-fixture tests if their skip guards remain local-only and clearly optional.

## 3. Current-state evidence (informational; baseline `4266a44`; revalidate)

This section is a snapshot of the baseline repository, not a required file layout.

- `.gitignore` ignores root `set-dec-2026.pdf` and `set-dec-2026_flat.igbset` as local copyrighted fixtures.
- `e2e/hipfolio.spec.ts`
  - Hardcodes `path.resolve('set-dec-2026_flat.igbset')` and `path.resolve('set-dec-2026.pdf')`.
  - Imports and asserts real-fixture counts/names (29 items, 1 PDF, 29 charts, Pensativa grouped 2 charts, Along Came Betty 2-page at index 4, Trane's Blues last, Blackbird search, etc.).
  - Tests: (1) import + Library dedupe/rows/scroll, (2) Stage Reader canvas/HUD/navigation/search/portrait-landscape, (3) adding section/placeholder and Stage Card, (4) Settings/Transfer scrolling/touch targets.
  - No synthetic fixture path and no fixture existence assertion.
- `e2e/pwa-offline.spec.ts`: production service-worker/offline/captive-portal smoke, no PDF fixtures, independent of `e2e/hipfolio.spec.ts`.
- Playwright configs:
  - `playwright.config.ts`: `testDir: './e2e'`, ignores `pwa-offline.spec.ts`, projects `desktop-chromium`, `ipad-portrait`, `ipad-landscape` (iPad devices use WebKit), dev server on port 4173.
  - `playwright.pwa.config.ts`: matches only `pwa-offline.spec.ts`, single Chromium project, preview port 4174.
- `.github/workflows/ci.yml`: runs lint/typecheck/unit tests, production build, bundle budgets, installs only Chromium, and runs only `npx playwright test --config=playwright.pwa.config.ts`. It does not run `npx playwright test` (the main fixture-dependent suite).
- `.github/workflows/deploy-pages.yml`: production PWA smoke with Chromium only; may remain as-is.
- `package.json`: `test:e2e` = `playwright test`; `test:pwa` builds/checks budgets/runs PWA config.
- Optional local real-fixture tests:
  - `src/engine/igbsetParser.test.ts` has inline synthetic XML coverage plus an `it.skipIf(!fs.existsSync(...))` test for root `set-dec-2026_flat.igbset`.
  - `src/services/importService.test.ts` has an `it.skipIf(!fs.existsSync(realFixturePath))` test for the root real `.igbset`.
  - `src/pdf/docCache.test.ts` has an optional local check that returns early if root `set-dec-2026.pdf` is absent.
  - `scripts/screenshots.spec.ts` still references root real fixtures for local QA gallery captures (outside this spec's required migration).
- `README.md` Local Test Fixtures and `PLAN.md` Phase 1/status claims describe fixtures as gitignored/local-only and CI as not running the fixture-dependent suite. `docs/USE_CASES.md` lists this item as open.

## 4. Implementation options (nonbinding)

These concrete file/count/command choices are options, not acceptance mandates. If chosen, they become the repository automation contract and must be reflected consistently in docs, tests, and CI.

- Candidate committed fixture set: `e2e/fixtures/synthetic-gig.pdf` (18 letter pages, synthetic staff lines/shapes/notation marks/page labels, dark pixels, small size), `e2e/fixtures/synthetic-gig.igbset` (17 entries: 15 PDF-backed charts covering pages 1–18 including a 2-page chart at entry index 4 and a 3-page odd chart at entry index 6, a duplicate-title pair at pages 12 and 13, a final `Last Call` tune, plus 2 unmatched entries referencing a missing PDF such as `missing-encore-sheet.pdf`, one with a subtitle/note), and `e2e/fixtures/README.md` with provenance/license/page-map notes. Suggested original titles: `Call Time Blues`, `Lobby Shuffle`, `Green Room Bossa`, `Soundcheck Swing`, `Two-Page Feature`, `One Page Interlude`, `Three-Page Suite`, `Almost There`, `Duplicate Theme`, `Duplicate Theme||Alternate Edition`, `Nightcap Waltz`, `Encore Blues`, `Finale Rag`, `Slow Cadence`, `Last Call`, `Impromptu Encore||By Ear`, `House Lights`.
- Generator/checker: `scripts/generate-e2e-fixtures.mjs` uses `pdf-lib`, fixed metadata dates (`D:20260101000000Z`), and fixed drawing/text content. `--write` regenerates the fixtures; `--check` is read-only. A disposable-checkout negative verification can append one newline to the `.igbset` and confirm it still parses to the same entries before expecting the check, unit suites, and E2E to fail.
- Candidate shared unit helper: `src/test/checkSyntheticE2eFixtures.ts` with `checkSyntheticE2eFixtures()` invoking the generator/check script via `execFileSync(process.execPath, [absoluteGeneratorPath, '--check'], { stdio: 'inherit' })`, registered as a `beforeAll` in the synthetic parser/import suites. Candidate Playwright setup: `e2e/global-setup.ts` registered in `playwright.config.ts`.
- In `e2e/hipfolio.spec.ts`, use constants for the chosen fixture paths; implement the landscape painted-pane check by enumerating mounted page canvases, filtering for non-zero dimensions and visible in-viewport bounding rect intersection, then running a per-canvas dark-pixel check. For desktop Library overflow, either seed additional rows after count/grouping assertions or constrain the viewport/table height so the table genuinely overflows before scrolling to the final tune.
- Add a required CI step running the chosen check command after `npm ci`, install `chromium webkit`, and run full `npx playwright test` alongside the existing verify/build/budget/PWA steps.

## 5. Acceptance criteria

Acceptance is evaluated through committed fixtures, public import/parser behavior, browser E2E, fixture-check/CI commands, and repository documentation, not through a particular file count or helper layout.

- A committed base synthetic fixture set (PDF, matching `.igbset`, provenance/license notes, and deterministic generator/check automation) exists; fixtures are original synthetic content with explicit provenance/license terms, no copyrighted setlist content, deterministic regeneration, and documented page/entry map and expected semantic coverage. The check command succeeds on committed bytes and fails non-zero on missing, unreadable, or byte-drifted fixtures.
- Fixture content provides equivalent coverage: multi-page charts including 2-page and odd 3-page charts, duplicate-title chart grouping into one Song with two editions, unmatched entries creating placeholders with source hints (including a note/subtitle), filename-normalization matching, and support for a deterministic desktop Library overflow/virtualization scenario.
- Check mode is non-writing: it never creates directories, writes temporary files, modifies/repairs fixtures, or writes anything on success or failure. Missing/drifted fixtures are never silently repaired.
- The main E2E spec has zero references to root `set-dec-2026*` files, fails rather than skips when required synthetic fixtures are missing/unreadable, and passes all scenarios on desktop Chromium, iPad portrait WebKit, and iPad landscape WebKit.
- E2E covers section and placeholder activation, including imported placeholders, a UI-added section, and a manually added placeholder Stage Card. It also opens the odd 3-page chart in Chromium and iPad WebKit and verifies default 1-page next/previous activation of every page in both directions.
- Landscape spread assertions count exactly 2 in-viewport painted panes (non-zero dimensions, visible viewport intersection, non-blank pixels per canvas), not mounted canvas count, across desktop and iPad landscape.
- The desktop virtualized/overflow Library table scenario deterministically creates overflow by seeding enough rows or explicitly constraining the test viewport/table height; it does not assume the reduced fixture alone overflows 1280×800.
- Byte drift that still parses/imports (for example an extra newline after the plist) fails the standalone check command, each targeted fixture unit suite separately, the main Playwright config's global setup, and the required CI check; missing/unreadable fixtures also fail. None of these checks writes or repairs fixtures, and file existence/bytes are unchanged after failure.
- Synthetic parser and import unit tests parse/import the committed fixtures unconditionally with no silent skip. Optional real-fixture tests remain local-only and clearly guarded.
- CI installs Chromium + WebKit and runs the full main E2E suite across all configured projects as a required check; the production PWA smoke still runs Chromium-only as a separate required step; failure in either fails CI. CI runs only the non-writing check, never the writing generator/auto-repair.
- Spec 03 owns the base fixture set and fail-fast fixture/CI contract reusable by active Specs 04, 07, and 08; active specs own focused additions.
- README/PLAN/USE_CASES fixture and CI claims are updated to match committed synthetic fixtures and Chromium+WebKit full E2E CI.

## 6. Test plan and verification

Example commands use the candidate option paths/commands from §4; substitute the repository's chosen fixture-check command, fixture paths, and generator path if different.

Targeted fixture/unit checks:

```bash
node scripts/generate-e2e-fixtures.mjs --check
npx vitest run src/engine/igbsetParser.test.ts src/services/importService.test.ts
```

Local E2E setup and full suite:

```bash
npx playwright install chromium webkit
npx playwright test
```

Broader checks matching CI:

```bash
npm run lint
npm run typecheck
npm test
npm run build
node scripts/check-build-budgets.mjs
npm run test:pwa
```

Negative-path verification in a disposable checkout: append one newline to the committed synthetic `.igbset` (or make an equivalent byte-only change that still parses to the same entries). Run the standalone fixture check, each targeted fixture unit suite separately, and the main Playwright spec/config (for example `npx playwright test` or a filtered desktop Chromium run). Each must exit non-zero due to byte drift. Repeat with a required fixture missing. Compare bytes and file existence before and after the failed commands to prove nothing was rewritten or recreated; restore the original fixtures and rerun the positive checks.

CI verification must include the explicit non-writing check and the full main `npx playwright test` command across all configured projects (desktop Chromium plus iPad portrait/landscape WebKit), and the separate Chromium-only `npx playwright test --config=playwright.pwa.config.ts` smoke. Required synthetic fixtures are fail-fast: missing/drifted files must fail the check, unit tests, and E2E rather than skipping. Landscape checks verify exactly 2 in-viewport painted panes (not mounted canvas count), and the desktop overflow scenario must seed rows or constrain the viewport/table height rather than assuming the reduced fixture overflows.

### CI runtime estimate

Compared with the previous Chromium-only PWA smoke job, the new costs are the fixture check, the WebKit install, and 12 main-suite cases (four workflows across three projects). The Chromium install and the separate PWA smoke were already required.

| Work | Local measurement |
| --- | --- |
| Required main suite, 1 worker (current CI setting) | 1m 55s–2m 04s, 12 passed with no retries, including a clean copy without local copyrighted fixtures |
| Same suite, 2 workers (comparison only) | 1m 20s, 12 passed with no retries |
| Cold browser download and extraction | 21s for the 106.9 MiB WebKit archive plus FFmpeg (already required by Chromium) |

Budget **roughly 2½–3½ additional minutes per PR run** at one worker, allowing for hosted runner speed and incremental Ubuntu package installation. This is a local Linux estimate, not a GitHub Actions measurement, and excludes test retries. Keep the existing one-worker CI setting until hosted timings and stability are known; two workers saved 35s locally.

## 7. Documentation updates and definition of done

When implemented, update fixture and CI claims in:

- `README.md` — Scripts table `test:e2e` description (no longer “real fixtures required”); Local Test Fixtures section describes committed synthetic fixtures, deterministic generator/check, provenance/license, optional local root real fixtures, and CI running the full suite on Chromium + WebKit while PWA smoke remains Chromium-only.
- `PLAN.md` — Phase 1 status removes the “real-fixture E2E test runs when gitignored local fixtures are present” claim; state committed synthetic fixtures run the full Playwright suite on Chromium + WebKit in CI.
- `docs/USE_CASES.md` — mark roadmap P0 engineering item 3 done/shipped and update Recently shipped/supported workflow text to describe committed synthetic fixtures/full Chromium+WebKit E2E CI.
- `AGENTS.md` (and `.pi/agents/e2e-tester.md` if permitted) — correct stale real-fixture guidance to point at committed synthetic fixtures and optional local real fixtures; hand to orchestrator if outside implementer doc scope.
- `docs/specs/README.md` — orchestrator-only index/status update.

Definition of done:

- [x] Deterministic generator/check automation and original synthetic PDF + matching `.igbset` + provenance/license README are committed with documented original content and page/entry map.
- [x] The non-writing fixture check passes on committed bytes and is enforced in Playwright global setup, the targeted fixture unit suites, and CI; byte-only drift and missing/unreadable files fail without writes or repairs.
- [x] Main E2E uses only synthetic fixtures, has no silent skips, uses in-viewport painted-pane assertions for landscape (not mounted canvas count), constrains the desktop Library table height to exercise overflow, and covers multi-page charts, forward/backward odd-chart navigation, placeholders, and sections across all Playwright projects.
- [x] Required synthetic fixtures fail fast when missing/drifted/unreadable across the check, unit tests, and E2E; ownership of the base fixture set is documented.
- [x] Unconditional synthetic parser/import unit tests exist; optional real-fixture tests remain local-only.
- [x] The CI workflow installs Chromium + WebKit and requires full main E2E and separate Chromium-only PWA smoke steps.
- [x] Targeted, full E2E, and broad verification commands pass locally.
- [x] README/PLAN/USE_CASES fixture and CI claims are updated.
