# Spec 14 — resumable restore qualification

**Disposition: cutover pending production integration and suite verification.** Part 4 is `8db6cd5`; this handoff accompanies Part 5 automation and the local QA and rollback build modes. The maintainer superseded the original physical-device release gate: require the project suite on the cutover candidate and the successful full-size manual Chromium restore. The Safari 18.7.5 device is now on iPadOS 27.3, which can be tested after deployment. Ordinary Onboarding, Library, Transfer, and shared-file import still use the legacy route. Default production neither includes the lab nor enables it by query string.

## Host evidence

| Check | Outcome |
|---|---|
| Required synthetic fixtures, Biome, TypeScript, and production build budgets | Pass. |
| Full Vitest | 1,145 pass; two optional local-only fixture checks skipped. |
| Main Playwright suite | 24 pass: desktop Chromium, portrait WebKit, landscape WebKit. Local host used existing WebKit libraries and a temporary Vite allow-list for the symlinked PDF.js worker. No allow-list change shipped. |
| Static production PWA | 4 pass with recording unavailable; 15 pass with recording available. Enabling the recording build does not grant consent. |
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

1. Obtain approval for a pinned QA commit and the **existing test origin/scope**. Build both artifacts from that commit. Set `VITE_BASE` to the scope path (including trailing slash). `npm run build:restore-qa` writes `dist-restore-qa/`; `npm run build:restore-rollback` writes `dist-restore-rollback/`. Serve an approved QA artifact as a static HTTPS PWA, not the Vite development server or the Playwright test server. Verify the active build, service worker and offline readiness before device testing. The lab launch URL includes `?restoreLab=1` in these two builds. These explicit builds also show the lab on standalone launches without the query, for existing installations that retain their original launch URL.
2. Use **Experimental Restore (QA)**, not an ordinary import button. The default build has no QA entry point. In a recording-capable QA build, recording still requires explicit consent. For evidence use counts, operations, mode, timings, build version and outcome. Do not share raw private reports or data. Repeat with diagnostics off.
3. To roll back, deploy **the compatible rollback artifact** to the same origin and scope. Wait for the service worker update and reload from the prompt; verify the active build shows **Experimental Restore (Rollback)**. A previously loaded QA client is not remotely disabled until it updates/closes. Rollback preserves both banks, selected objects and any pending session. It allows resume/finish/refresh/dismiss but blocks new experimental initiation in the service and UI. Ordinary legacy imports are still available. Do not deploy a schema-unaware artifact or delete browser storage as a rollback.

## Release checks

- [x] **Full-size manual Chromium restore:** reported successful on the QA path.
- [ ] **Cutover candidate test suite:** verify the normal one-selection flow for Onboarding, Library and Transfer, including desktop launch and Android share-inbox delivery into Library Import. Preserve JSON behavior and prevent fallback to legacy writes after a resumable session starts. Re-run the project suite, production PWA tests and compatible rollback verification against the release candidate.

## Physical and scale follow-up (not deployment gates)

- [ ] **Automated real browser scale:** repeat clean synthetic restore, normal reads, no-reset reuse and interruption/recovery at target scale on a host with adequate storage.
- [ ] **Installed iPadOS 27.3 Home Screen PWA, same origin and private 1,411,630,515-byte / 474-PDF backup:** factory reset and confirm both banks, legacy/private OPFS, legacy IDB/chunks, catalogs and session state are empty. Use the local backup, complete restore, confirm publication and hydration, fully terminate the app and reopen offline. Open `Ambulance.pdf`, `realbook-5th-bb.pdf`, and representative additional PDFs in the normal Stage reader; navigate pages and sample charts/setlists.
- [ ] **Physical no-reset run:** dismiss the finished session, restore the same backup again, verify 474 reused / zero written and no new physical duplicates, confirm skipped archived payload ranges using consented aggregate archive counters (or equivalent evidence), and check calibration, project membership and unrelated records.
- [ ] **Physical force-quit/resume:** separately force-quit during PDF work and during metadata staging, not during the PDF reproof that precedes staging. Record last confirmed progress; if the metadata stage cannot be confirmed, repeat the trial. Resume with the same backup only if required. Confirm no replay of completed writes, old or complete-new library visibility, receipt reconciliation, and normal reader checks after reopening offline. Verify the installed compatible rollback on the test origin before cutover.
- [ ] **Spec 12 physical matrix:** [iPad Safari tab/installed, Android Chrome browser/installed, and Windows Chrome/Edge and installed Chromium PWA where supported](../specs/12-cross-platform-transfer-reliability.md) real Files/Downloads save/open, full and scoped transfer/missing-reference behavior, 1.32 GB round trips, partial retry/quota recovery, and cross-device file exchanges on the pinned candidate. Host Playwright is supplemental. The previous legacy success on iPadOS 27.3 is not evidence for this candidate.
**Shared-file routing note:** Android's service-worker share inbox and desktop's `launchQueue` both set `pendingShareImportSignal` in `src/App.tsx` and deliver files into Library `ImportModal`. The Android share limit is 200 MiB; larger saved backups use the picker. Do not make the resumable path a fallback from a failed legacy import, or the reverse.
