# Spec 13 foundation — design and QA notes

The Pages deployment from `main` builds with `VITE_DIAGNOSTICS_RECORDING=1`, making the app-wide recording control available. Recording stays off until the user explicitly enables it. This rollout is not physical-device sign-off or transfer qualification; the remaining checks in [Spec 13](./13-local-crash-and-error-diagnostics.md) and [Spec 12](./12-cross-platform-transfer-reliability.md) are still open. Recovery works independently of recording.

To verify a production-mode QA build locally, use the same base and flag for build and tests:

```sh
VITE_BASE=/hipfolio/ VITE_DIAGNOSTICS_RECORDING=1 npm run build
VITE_BASE=/hipfolio/ VITE_DIAGNOSTICS_RECORDING=1 npx playwright test --config=playwright.pwa.config.ts
```

Leave the flag unset on both commands to verify a build without recording controls and confirm recovery still works.

## Recovery map

- The HTML boot shell distinguishes a failed entry or dependency from loading. It has an explicit retry before the runtime starts; there is no hydration watchdog, auto-retry, or cache reset. A failure before JavaScript is available may leave no evidence.
- Preact contains render/lifecycle faults at the root and around each route. An alternate route is available when the shell survives. Recovery does not replay writes, remount the root, or claim a rollback. Pending library hydration is separate from terminal hydration failure. Existing hydration retry policy is unchanged.
- The lazy loader keeps a rejected import settled for the life of the page and displays a fallback. Vite preload failures leave the ordinary error path intact and never reload. Explicit PWA activation/reload is guarded at the click and again at activation/fallback; the app will not queue a reload for when a write finishes. Stage does not silently reload. The guard tracks writes in the current page: restore across batches, Dexie mutation transactions through completion/abort, OPFS writes and explicit factory reset. It is not cross-tab library locking or a browser-close/OS-termination guard.

## How to collect and clear a report

1. In a recording-enabled build, turn on **Local diagnostics** in Settings or directly on the setup screen before choosing a backup. In the consent dialog, choose **Enable recording**. Transfer and supported recovery views open the same dialog via **Enable diagnostic recording**. One opt-in covers app errors and transfer phases in all views in that tab. Recording is off by default, ends on reload, and expires within 24 hours. There is no upload.
2. Before reloading, use **Review report**. The report can include stack frames with URLs, file paths, or other identifying information. A specific OPFS restore write failure can also include the bounded original OPFS error message, input backup and manifest PDF filenames, write offsets/lengths, and associated stacks; these can contain PII and are covered by the same opt-in, with no secondary prompt. They are visible in the manually reviewed report and can remain in the bounded on-device last-failure checkpoint when persistence works. Ordinary stacks remain memory-only; associated OPFS stacks are checkpointed only as space allows. **Copy report** and **Save report** are manual; saved filenames use a UTC timestamp. If clipboard access or downloads fail, select and copy from the read-only report field. A requested download does not confirm a destination write. Nothing is uploaded.
3. **Stop and clear diagnostics** removes the in-memory report and attempts to revoke and clear the origin checkpoint. **Clear diagnostics** can also remove a recovered checkpoint. Factory reset revokes recording; no recovery action invokes factory reset. If the app cannot verify clearing device storage, it tells you so.

The full report is a bounded in-memory buffer (64 KiB exported); only a small fixed-shape checkpoint (4 KiB) can persist. Ordinary stack frames never persist. The disclosed OPFS restore-failure message, filenames, write evidence, correlation, import/lifecycle context, and associated stacks can persist as space allows, with exact-prefix truncation markers and numeric evidence prioritized. Specific OPFS evidence is retained ahead of the redundant generic extraction wrapper error; confirmed commit precedence is unchanged. Writes use one origin-wide slot with short Web Locks and generation checks. An explicit new owner replaces the slot; other pages do not automatically resume or merge records. Storage and channel notifications prompt pages to reconcile; a content-free expiring generation marker prevents a queued stale enable from claiming a cleared slot. If locking or persistence fails, explicit recording can continue in memory; revocation notifications between inaccessible contexts are best effort. Nothing falls back to IndexedDB or OPFS for diagnostics. Expiry is enforced when the app can run (including reopening or returning to a suspended tab); the browser may leave expired bytes on disk while the app cannot execute.

A reopened checkpoint is read-only and labeled **last recorded phase**. It might belong to another still-running page or a normal reload. It is not evidence of interruption, OS kill, memory pressure, quota, or a committed restore. A hard kill, storage denial/fullness, or no final JavaScript execution can leave no usable checkpoint.

## Transfer traces in defect reports

`src/diagnostics/transferTrace.ts` is the typed diagnostic facade for transfers. It does not collect console output or accept free-form log messages. It correlates allowlisted events with a report-local operation number. Start recording **before** selecting the backup or starting export. Use **Review report** in Transfer (or Settings), then copy or save it manually for the defect report. Include device, browser and observed outcome separately; do not attach the backup or library by default.

- Bundle restore traces preview/file access, extraction and verification, actual blob-store write backend, metadata batches and reconnect, then confirmed commit separately from post-commit checks. An opted-in OPFS worker failure can include the originating file operation, exception category, exact bounded original message, worker stack frames, offset/requested length/write number/handle age, a short attempted/returned ring (including short writes), request/stream correlation, expected inflated size, and explicitly matched manifest PDF and input backup filenames. It never includes PDF bytes, content hashes, or the whole manifest. A failure-only `getSize()` probe is isolated from the original error. When the exception has no usable stack, the report labels the worker's catch-site frames with `stackAtFailureSite: true`. A partial or uncertain write does not prove library contents. `post-commit` errors never retract a confirmed commit. The restore ZIP reader, retry, cleanup, and short-write behavior are unchanged.
- Bundle and setlist exports trace preparation, blob reads, worker packaging, and delivery attempts. Browser handoff can be unconfirmed; a download request or returned share call is not a saved file. A flattened worker or storage cause remains unknown unless the owning adapter supplies a typed code. Approximate origin usage/quota may appear when the platform provides an estimate; it is not a capacity guarantee.
- This slice does not trace non-bundle imports such as iReal, PDF-only, or iGigBook imports. Deep unrelated instrumentation remains out of the transfer qualification path.

## Next gates
- Review the final allowlist/report, add worker and post-commit failure tests, profile disabled startup/Stage, and qualify checkpoint behavior on process exit and across installed app/browser storage boundaries. Do not infer crash cause from a phase marker.
- Run the trusted HTTPS physical iPad, Android and Windows matrix in Spec 12. Host injection and quota tests do not reproduce or explain the original iPad failure.
