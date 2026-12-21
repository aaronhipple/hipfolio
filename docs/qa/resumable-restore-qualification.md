# Spec 14 — resumable restore qualification

**Disposition: shipped; transfer qualification closed by the maintainer after hands-on iPad testing.** The maintainer reported completing iPad testing and accepted the result without exercising every combination. No per-case device results or pass/fail for the wider matrix were supplied; don’t infer sign-off for unverified combinations. Investigate specific transfer issues if reported.

The default build uses the resumable path for ZIP backups in Onboarding, Library, Transfer, and shared-file import. Actual JSON imports still use the legacy metadata path. The original cutover used the project suite and a successful full-size manual Chromium restore. The default production build does not expose the lab.

## Host evidence

| Check | Outcome |
|---|---|
| Required synthetic fixtures, Biome, TypeScript, and production build budgets | Pass. |
| Full Vitest (production cutover) | 1,204 pass; two optional local-only fixture checks skipped. |
| Main Playwright suite | 24 pass: desktop Chromium, portrait WebKit, landscape WebKit. Local host used existing WebKit libraries and a temporary Vite allow-list for the symlinked PDF.js worker. No allow-list change shipped. |
| Static production PWA | 13 pass with recording unavailable; 26 pass with recording available. Covers ordinary entry points, both shared-file routes, interruption and quota recovery, no-reset reuse, real JSON compatibility, and redacted diagnostics. Enabling the recording build does not grant consent. |
| Static QA → rollback → QA, same browser origin, service workers enabled | 2 pass in Chromium. Populated v1 DB opens with Dexie v4 in bank A without moving the legacy IDB PDF. Publish to bank B and open through Stage, including offline after a fresh navigation. Rollback reads and writes bank B, can finish a pending session, and cannot start a new one. Re-enabling QA preserves the library. |
| Full-size backup, manual Chromium QA path | Maintainer reported successful restore of the approximately 1.41 GB / 474-PDF backup on a laptop. It felt roughly three times slower than the previous path and the laptop ran hot; no controlled phase timings were recorded. This is the manual browser scale evidence for the revised gate, not a physical iPad result. |
| Full-size synthetic, automated Chromium OPFS and IndexedDB, diagnostics off | Hit host quota. Actual app interruption left 12 verified receipts and one allocated object; the old library remained active. After reopening, a stream write failed with `QuotaExceededError` at 54/474 verified, around 162 MB reported origin usage. The host's reported quota was not a reliable measure of available writable storage. No full-size publication or no-reset result was obtained in this automated trial. |
| Full-size synthetic, real archive/coordinator with bounded sparse storage double and fake IndexedDB | Pass; **not browser evidence**. Interrupted at 5 PDF receipts, resumed to 474 without losing completed work, injected an abort in the second songs batch, and resumed without the file. Published 11,882 metadata records and 474 selected locators, no missing PDF references. Re-import reused 474, wrote zero, and did not create extra objects. Observed one active writer and maximum write of 524,288 bytes. The virtual backend is not a measure of browser heap, filesystem capacity or iPad throughput. |

The synthetic STORE archive is 1,411,630,515 logical bytes with 474 different PDFs and 11,882 metadata rows. It is sparse on disk and uses synthetic padding; it is not a realistic scan-size distribution. For a real browser run, allow room for the archive, restored payloads, browser profile and native temporary writes. Run these only in a disposable test profile and keep all generated artifacts ignored:

```sh
mkdir -p test-results/restore-scale
export RESTORE_SCALE_ARCHIVE="$PWD/test-results/restore-scale/synthetic.gigbundle"
node scripts/generate-restore-scale-fixture.mjs --out "$RESTORE_SCALE_ARCHIVE"
npx playwright test --config=playwright.restore-scale.config.ts
npx vitest run --config=vitest.restore-scale.config.ts
rm -f "$RESTORE_SCALE_ARCHIVE"
npx playwright test --config=playwright.restore-rollback.config.ts
```

The browser and Node scale suites write aggregate evidence under ignored `test-results/`. Do not add a real backup, raw report, or private manifest/journal data to Git. Repeat the automated full-size browser run with adequate headroom when available. A timeout or a quota result is not proof of a successful restore or of the cause of prior Safari failures.

## Candidate and rollback runbook

For physical qualification of the **normal** restore path, pin the commit, serve the default production build over trusted HTTPS, and use ordinary import controls. Confirm the active build, service-worker scope, and offline readiness. Use a disposable test profile or install. For the compatible rollback drill and lab-only investigation, use the separate artifacts below on the same test origin and scope.

1. Obtain approval for a pinned QA commit and the **existing test origin/scope**. Build both lab/rollback artifacts from that commit. Set `VITE_BASE` to the scope path (including trailing slash). `npm run build:restore-qa` writes `dist-restore-qa/`; `npm run build:restore-rollback` writes `dist-restore-rollback/`. Serve an approved QA artifact as a static HTTPS PWA, not the Vite development server or the Playwright test server. Verify the active build, service worker and offline readiness before device testing. The lab launch URL includes `?restoreLab=1` in these two builds. These explicit builds also show the lab on standalone launches without the query, for existing installations that retain their original launch URL.
2. Use **Experimental Restore (QA)** for lab-only trials, not as a substitute for the default build's ordinary import path. In any recording-capable build, recording still requires explicit consent. Record counts, mode, build, phase timings and outcome, not raw private reports or data. Qualify the normal path with recording off and run the [consent and report checks](local-diagnostics-device-checklist.md) separately.
3. To roll back on GitHub Pages, manually run **Deploy to GitHub Pages** from `main` with `restore_rollback` checked. On another host, deploy `dist-restore-rollback/` to the same origin and scope. Wait for the service worker update and reload from the prompt; verify the active build shows **Experimental Restore (Rollback)**. A previously loaded client is not remotely disabled until it updates or closes. Rollback preserves both banks, selected objects and any pending session. It allows resume/finish/refresh/dismiss in the lab but blocks new resumable initiation. Ordinary legacy ZIP imports require that no resumable session is pending. Do not deploy a schema-unaware artifact or delete browser storage as a rollback. To re-enable new resumable restores, redeploy a verified default build.

## Release checks

- [x] **Full-size manual Chromium restore:** reported successful on the QA path.
- [x] **Cutover candidate test suite:** verified the normal one-selection flow in Onboarding, Library and Transfer, including desktop launch and service-worker share-inbox delivery into Library Import. JSON behavior is unchanged and resumable ZIP sessions never fall back to legacy writes. Project suite, production PWA tests, and compatible rollback passed.

## Physical and scale follow-up

Retained as a reference for targeted regression testing, not an open release checklist. Select the cases relevant to a reported issue or a future change. The [archived Spec 12 matrix](../specs/archive/12-cross-platform-transfer-reliability.md#verification-matrix) records the original scope.

- **Automated real browser scale:** repeat clean synthetic restore, normal reads, no-reset reuse and interruption/recovery at target scale on a host with adequate storage. Exercise both OPFS and forced IndexedDB paths; capture capacity and recovery evidence separately from the successful sparse-storage test double.
- **Installed iPad Home Screen PWA, same origin and private 1,411,630,515-byte / 474-PDF backup:** factory reset and confirm both banks, legacy/private OPFS, legacy IDB/chunks, catalogs and session state are empty. Use the local backup, complete restore, confirm publication and hydration, fully terminate the app and reopen offline. Open `Ambulance.pdf`, `realbook-5th-bb.pdf`, and representative additional PDFs in the normal Stage reader; navigate pages and sample charts/setlists.
- **Physical no-reset run:** dismiss the finished session, restore the same backup again, verify 474 reused / zero written and no new physical duplicates, confirm skipped archived payload ranges using consented aggregate archive counters (or equivalent evidence), and check calibration, project membership and unrelated records.
- **Physical force-quit/resume:** separately force-quit during PDF work and during metadata staging, not during the PDF reproof that precedes staging. Record last confirmed progress; if the metadata stage cannot be confirmed, repeat the trial. Resume with the same backup only if required. Confirm no replay of completed writes, old or complete-new library visibility, receipt reconciliation, and normal reader checks after reopening offline.
- **Installed compatible rollback drill:** on the same disposable test origin/scope, verify read/write access to the published library, the ability to finish a pending restore, and blocking of new resumable initiation. Re-enable the default build and verify the library survives. This checks compatible rollback, not all failure-safety properties of the legacy ZIP writer.
- **Other transfer surfaces:** for a platform-specific issue, use the affected browser or installed app to check native Files/Downloads save/open, full and scoped transfer, missing references, scale and quota recovery, or cross-device exchange as applicable. Host Playwright is supplemental.
- **Physical diagnostics checks:** the separate [device checklist](local-diagnostics-device-checklist.md) covers consent, report retrieval, recording-off behavior, clearing/reset and mobile process-exit checkpoints.

For a future installed-iPad regression run, record device, OS, build/scope, free space, initial storage state, PDF counts and what opens offline. Where observable, time preparation, binary writes/reuse and reproof, metadata staging/publication, and refresh separately. There is no controlled baseline for the reported slowdown; collect timings before changing the storage path.

**Shared-file routing note:** Android's service-worker share inbox and desktop's `launchQueue` both set `pendingShareImportSignal` in `src/App.tsx` and deliver files into Library `ImportModal`. The Android share limit is 200 MiB; larger saved backups use the picker. Do not make the resumable path a fallback from a failed legacy import, or the reverse.
