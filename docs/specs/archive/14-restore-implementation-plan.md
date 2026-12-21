# Spec 14 — Implementation plan: resumable `.gigbundle` restore

- **Priority:** P0 reliability work supporting [Spec 12](./12-cross-platform-transfer-reliability.md).
- **Baseline:** `c595888`.
- **Status:** Shipped in `506bb1c`. Normal `.gigbundle` imports use the resumable path in the default build. Part 5 host verification and compatible rollback are documented in the [active qualification runbook](../../qa/resumable-restore-qualification.md). The maintainer revised the cutover gate to the project test suite plus the successful full-size Chromium restore. Spec 12 was subsequently closed after maintainer iPad testing without full matrix sign-off. The design sequence and intermediate states below are retained as a historical record.
- **Evidence and rationale:** [Restore architecture investigation](14-resumable-gigbundle-restore.md) and [Spec 13 diagnostics](../13-local-crash-and-error-diagnostics.md).

## Required outcomes

- All `.gigbundle` entry points (onboarding, Library, Transfer, and file-share routing) use one validated archive interpretation. There is no requirement to regenerate a valid existing backup. Preserve supported metadata-only, compact, ZIP64, descriptor, and legacy cases, as well as existing merge and missing-reference semantics.
- An interrupted restore never overwrites or deletes a known-good PDF. The existing library remains coherent until the new one is published. Reset, deletion, export, and ordinary Stage reads honor the same storage ownership and locator contracts.
- Verified work survives page reload and process termination. Initially redo at most the interrupted payload's write, not prior completed writes; re-proof previously verified objects when needed. Reselect the same backup only when payload bytes are needed. Continuing after all binaries are ready must work from the local manifest and journal. Starting over is not a factory reset.
- Bound application I/O and retry work. A timeout is not cancellation, a read error is not a hash mismatch, and missing acknowledgement is not proof of rollback. Reconcile actual state before replay. Do not promise recovery if the platform keeps failing on the same unit or storage was evicted.
- Instrument the real execution path under existing opt-in, size, retention and manual-sharing controls. No raw journal, manifest, source names beyond existing disclosures, content hashes or durable IDs in diagnostic exports. The journal works with diagnostics off.

## Storage recommendation

Retain **Dexie/IndexedDB for metadata and restore receipts, and OPFS-first for content with bounded IndexedDB fallback**. Replacing Dexie with another IndexedDB wrapper would not bypass WebKit's connection layer. SQLite WASM is a viable database alternative, but an OPFS-backed VFS would still rely on WebKit storage and could encounter the handle failures observed on the test iPad. There is no evidence yet that it would make restore more reliable there.

Extract a narrow repository boundary for consistent snapshots, library revisions, staged batches, and publication receipt reconciliation. Keep merge rules backend-independent. Keep receipt operations that must be atomic with data writes on the same transaction boundary; do not split them across persistence providers for the sake of abstraction. Dexie's two-bank publication is the default, not a requirement of the domain API.

**Decision before the publication PR:** If time and device access permit, run one time-boxed feasibility spike comparing the default with an official SQLite WASM OPFS VFS on the **installed** iPad. Use an equivalent ~12,000-record merge under a representative ~1.41 GB restore workflow, compare commit/reopen behavior after injected I/O failure and force-quit, and verify offline startup, cross-context behavior and required PWA headers/assets. Record the exact VFS, results, migration implications and what code would actually be simpler. Reopen the backend decision only if SQLite shows a material reliability or publication-complexity benefit without regressing offline compatibility. No spike, inconclusive data or a failed check means continue with Dexie; this is not a blocker for earlier PRs. A native shell with native SQLite/filesystem is an escalation only if the installed PWA cannot meet the physical gate; it is not part of this plan.

## Work sequence and merge boundaries

Each PR must be independently reviewable. Keep the new restore route test/dev-only until **all** production-path safety requirements are in place; do not add a production switch that sends users through an incomplete route or silently falls back to unsafe writes after a new restore has started.

| PR | Scope and dependencies | Exit criteria |
| :--- | :--- | :--- |
| **1. Archive index and bounded entry reader** | Start here; no schema changes. Extend `src/services/bundleZipPreview.ts` and extract an entry reader and sink boundary from `src/services/bundleService.ts`. Add generated compatibility/fault fixtures and real-path counters in `src/diagnostics/transferTrace.ts` and `reportSchema.ts`. | Preview and the test/dev runner accept the same manifest/index. Serial exact-range STORE reads are acknowledged before producing more. Proven local duplicates do not consume the archived PDF payload. Qualify DEFLATE allocation bounds or leave that adapter explicitly incomplete and the new route disabled. No new canonical writer or production entry-point change. |
| **2. Isolated objects and locator resolution** | Requires PR 1's sink contract. In `src/storage/`, add owned staging, persisted byte proof, locator resolution, chunked fallback and locking/fencing. Integrate normal reader/export resolution, reset and reference-aware cleanup. Add only the schema needed for those contracts and test upgrade from v1. | Corrupt or misleading input, stale workers, concurrent publication, cleanup denial and reset races cannot destroy the old object or expose an incomplete new one. Reader/export resolve the selected verified location, even when a bad OPFS copy masks a good IDB copy. New IDB fallback objects use bounded rows; legacy objects remain readable. |
| **3. Journal, recovery and resume** | Requires PR 2's object lifecycle. Add session identity, validated manifest persistence, per-object receipts, reconciler and one recovery coordinator. Wire pause, reopen, reselect, resume and start over in onboarding/Library/Transfer behind the test/dev route. | Repeated forced interruptions accumulate durable progress. A changed backup is rejected without altering saved progress. Reopen can proceed without the file when all objects are ready. Late operations cannot write or publish as the new execution; committed-but-unacknowledged work is discovered before replay. |
| **4. Metadata staging and publication** | Requires durable session ownership. Extract existing merge rules in `bundleService.ts` into a deterministic planner. Route all metadata access through generation-aware repositories; add inactive-bank staging and transactional receipts in `src/storage/db.ts`, and coherent hydration in `src/state/appState.ts`. | Each batch and its receipt commit together. A small final transaction changes the active generation, revision, publication receipt and session state together. After any fault, readers see the complete old or complete new generation. An intervening edit invalidates the metadata plan, not verified PDFs. A committed restore with failed hydration retries refresh, not import. |
| **5. Integration, verification and release** | Requires PRs 1–4. Wire Onboarding, Library, Transfer and shared-file ZIP imports to the resumable path in a release candidate. Keep normal restore to file selection and, where applicable, preview confirmation; continue through publication and refresh automatically. | The cutover candidate passes the project test suite, including normal entry points and interruption/recovery, with the successful full-size manual Chromium run as scale evidence. Track physical and broader platform validation separately. Roll back via a schema-compatible build with initiation disabled, not a schema-unaware binary. |

### First PR: specific implementation and review checklist

1. Extend `bundleZipPreview.ts` into a shared index for the test/dev restore path with offsets, lengths, methods, CRCs and validated manifest bytes. Use that exact result for preview-to-confirm; direct import invokes the same validation. Compare central/local headers and descriptor boundaries; reject conflicting manifests, ambiguous ranges and competing entries while retaining accepted equivalent duplicates and legitimate metadata-only bundles.
2. Add a serial per-entry runner behind a test/dev-only seam in `bundleService.ts` (helpers may live under `src/services/restore/archive/`). Give it a source range reader, verified-local resolution, and a non-publishing sink supplied by tests or the development route. Expose completion only after exact length, CRC and content-hash checks for consumed payloads. On verified local reuse, assert that no range overlaps that PDF's archived payload. The sink does not write legacy canonical paths.
3. Cap STORE read/write/proof chunks initially at **512 KiB**, with one active PDF, one decoder, one outstanding source read and one unacknowledged storage operation. Test end-to-end pending bytes, not just compressed feed size. For DEFLATE, qualify high-expansion and malformed inputs with an explicit output allocation bound; the prior 256-byte fflate feed experiment is not proof of that bound. Do not silently ship an unbounded compatibility path.
4. Add targeted cases to `bundleZipPreview.test.ts`, `bundleService.test.ts`, `bundleCompatibility.test.ts`, and `bundleTransferTrace.test.ts` or focused tests beside the extracted reader. Cover contradictory headers, ZIP64/descriptor bounds, footerless known-size compatibility, manifest disagreement, equivalent repeats, local reuse, payload corruption, and a read failure after successful preview. Record bounded summaries of ranges, decoder output and pending bytes, plus precise first-failure classification, through existing diagnostics rather than per-chunk persistence.
5. Verify production builds cannot select the experimental writer. Reviewer checks format compatibility, allocation claims, and non-destructive behavior before approving the next PR.

### Part 1 implementation notes

- `previewExperimentalBundleRestore()` returns a capability bound to the accepted source, manifest and index. `runExperimentalBundleRestore()` accepts that capability or validates a direct ZIP input in the same way. Neither function is connected to a UI route. Metadata-only ZIPs check local presence without treating it as SHA-proven reuse; JSON still takes its existing path.
- The experimental reader uses exact STORE ranges of at most 512 KiB. Raw DEFLATE uses the pinned low-level pako API with one caller-owned 64 KiB output buffer, at most one 64 KiB compressed range and a 32 KiB decoder history window plus fixed tables. The caller awaits each sink acknowledgement before proceeding. High-expansion, malformed, truncated and trailing bytes are covered by synthetic tests. The 32 MiB decoded manifest and 20,000-entry guards are provisional; this is not a browser-wide memory bound or real-library scale qualification.
- Only bytes consumed from the archive are verified. Reusing SHA-proven local content skips its archived payload, including repeats. An archive-backed target may seal only after all physical repeats validate. The injected sink is intentionally non-publishing; a seal here is not a stored-byte proof, durable receipt, or metadata commit.
- The opt-in archive trace reports aggregate requested source ranges, emitted decoder bytes and buffer peaks, peak pending sink bytes, and the first failing operation at phase completion or error. It does not persist a per-range log or survive a kill as a restore receipt.

### Part 2 implementation notes

- Dexie v2 adds private object, bounded chunk, selected locator, and reset-fence tables without rewriting v1 blobs. Reset retains only the internal epoch marker on success so stale legacy bundle imports cannot publish after reset. The marker is not portable library data.
- Private writes try async OPFS, then a dedicated sync OPFS worker, then bounded IndexedDB only for unsupported capability. The experimental scope requires Web Locks and holds ownership through actual settlement. If the worker's mutation outcome cannot be settled safely, the page must reopen before another operation can acquire ownership.
- An allocated target is never a canonical path. A fresh stored-byte proof is required after sealing; ordinary readers and exports only see explicitly selected locators, not staged objects. The default experimental run reclaims its temporary objects rather than publishing them. Legacy single-row reads and normal whole-PDF consumers are not covered by the new bounded proof budget.

### Part 3 implementation notes

- Dexie v3 adds a versioned private journal and per-PDF receipts. The accepted manifest and archive identity are durable, but the source file is not. The execution reconciles owned attempts and receipts before rewriting, processes unfinished PDFs first, and re-proves completed binaries before reporting readiness. Metadata-only references still use presence checks, not stored-byte proofs.
- In the Vite dev app, add `?restoreLab=1` and open Onboarding, Library Import, or Transfer. Prepare a backup, confirm continuation, and reselect it after reopening only if prompted. Start Over abandons the private session, not the library. PDFs ready is an experimental binary result, **not** a library import or publication.
- A paused or timed-out operation cannot issue further writes. An unsettled native mutation retains origin ownership; when it cannot settle safely in-page, the dev UI offers an explicit reopen. This does not guarantee that a persistently failing storage stack can recover. The journal is independent of diagnostic consent and is not part of diagnostic exports.

### Part 4 implementation notes

- Dexie v4 adopts the original metadata and locator tables as bank A, without moving PDF bytes. Application transactions resolve and pin the active bank; ordinary writes advance the revision. Restore stages the complete merged library and locator catalog in the other bank. Each bounded clear/write transaction advances a durable prefix receipt; a receipt change or active revision change invalidates that plan, not the PDF bytes. The final transaction flips control and records the commit and journal phase together. No SQLite spike was run; Dexie is the default specified above.
- The development panel can now finish after binary readiness without the original file, unless reproof finds missing data. After a committed restore, **Refresh Library** retries hydration only. Browser tests open a restored PDF in the normal Stage reader and interrupt real inactive-bank writes. These do not qualify installed Safari.
- The planner still holds metadata snapshots and remap structures in memory; the row/encoded-byte batch target applies to staging writes, not the whole planner or browser heap. A valid oversized row is written alone. The previous bank is retained until reused; objects referenced there are not eligible for private-object cleanup.

### Contracts to settle before subsequent PRs

- **Object and ownership:** Allocate a uniquely owned opaque target before physical writes. Seal, verify stored bytes, then checkpoint the locator; no shared OPFS/IDB transaction is assumed. Release origin mutation ownership on pause. Fence stale execution/attempt IDs, keep one unresolved mutating command at a time, and reclaim only unreferenced objects after checking active, staged and resumable state. Reset must clear and verify both legacy and new namespaces, both metadata banks, chunks and journal state.
- **Recovery:** Use versioned backup identity (exact byte length, validated manifest digest, normalized descriptor digest); proof of identity does not substitute for verification of consumed bytes. Resume unfinished PDFs before re-proving completed ones after an unclean restart. Begin with three attempts per episode (500 ms / 1.5 s / 4 s, jittered), a shared 20-second deadline and a 15-second binary no-progress watchdog. Use the report's same-object and foreground caps; offer an explicit reopen if the page cannot recover. Treat these numbers as initial tuning, not correctness assumptions. No OPFS-to-IDB backend switch solely because a working OPFS connection failed.
- **Publication:** Default to the existing tables as bank A and new inactive tables as bank B. Serialize writers with library revision and ownership checks. Start at ≤250 rows and a ~512 KiB target per batch, with explicit handling for permissibly oversized single rows. Build a bounded readiness record during staging; final publication checks the record, owner and base revision without scanning the library. Do not allow cross-context readers to combine banks or continue reading a reclaimed bank. No OPFS reads or other long external awaits inside IDB transactions.

## Verification and release evidence

Run from the implementation worktree for PR 1, adding new focused suites as they land:

```bash
node scripts/generate-e2e-fixtures.mjs --check
npm run lint
npm run typecheck
npx vitest run --maxWorkers=2 \
  src/services/bundleZipPreview.test.ts \
  src/services/bundleService.test.ts \
  src/services/bundleCompatibility.test.ts \
  src/services/bundleTransferTrace.test.ts \
  src/storage/opfsDiagnostics.test.ts
```

For integration, run full Vitest, Playwright (Chromium and iPad WebKit), and `npm run test:pwa`, using the repo's production and diagnostics-disabled paths and non-conflicting ports. Exercise a synthetic ~1.41 GB archive, repeated faults across binary and metadata phases, version-1 migration with a populated library, quota/cleanup failures and diagnostics-off execution. Archive fixtures and raw device reports stay outside Git where they contain user data; committed fixtures must be synthetic.

**Release gate for this cutover:** the project test suite on the production-routed candidate and a successful full-size Chromium restore. The maintainer reported the latter on a laptop through the QA path. Record that separately from the automated host quota failure; do not describe either as physical iPad qualification. Keep the compatible rollback artifact available before deployment.

**Physical follow-up after deployment:** test on the installed iPadOS 27.3 Home Screen PWA. Verify clean restore, full close and offline reopen, and representative PDFs through the normal reader. Verify no-reset reuse and force-quit/resume during both binary and metadata work, and exercise compatible rollback if needed. These checks and the rest of the Spec 12 matrix are not prerequisites for this deployment; untested platforms remain unqualified.

**Current disposition:** the maintainer accepted the iPad testing and closed Spec 12. Retain the checks above for targeted investigation if an issue is reported. The default build starts normal ZIP restores from Onboarding, Library, Transfer and the shared-file route; real JSON imports are unchanged. Use the Pages workflow's `restore_rollback` option if new resumable restore initiation needs to be disabled.
