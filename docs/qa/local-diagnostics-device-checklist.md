# HipFolio local diagnostics — device checklist

**Before you start:** You need a recording-enabled **HTTPS build** and a small synthetic `.gigbundle` backup. Prefer a separate QA site. The [public HipFolio build](https://aaronhipple.github.io/hipfolio/) also offers opt-in recording after deployment; if using it, use a fresh browser profile or a spare device with no personal library. **Do not import synthetic test data into a real library.** If **Settings → Local diagnostics** is missing, confirm you have the recording-enabled build before continuing.

**Test URL:** ____________________  **Build/commit:** ____________________

## Run once on each available surface

- iPad: Safari, then the installed Home Screen app.
- Android: Chrome, then the installed app.
- Windows: Chrome and Edge; installed app if offered. Skip surfaces you don’t have and mark them **Not tested**.

Copy the block below for each run. Mark each check **Pass**, **Fail**, or **Not tested**. If something fails, write down the exact step and what you saw; no developer tools required.

**Device/model:** __________ **OS version:** __________ **Browser/version:** __________ **Browser or installed app:** __________

1. [ ] **Off by default.** Open **Settings → Local diagnostics**. Confirm it says **Recording off**. In **Transfer**, import the synthetic backup. Return to diagnostics: there should be no new **Review report** button. If there was already a report from an earlier run, clear it before starting this check.
2. [ ] **Two taps before restoring.** With a fresh profile or reset test install, tap the **Local diagnostics** switch on the setup screen before selecting a backup. The consent dialog should disclose that reports may contain personally identifiable information, specifically including filenames, original OPFS error messages, and associated stacks for an OPFS restore failure; that these appear in manually reviewable reports and can remain in the bounded on-device checkpoint; and that nothing is uploaded. There is no secondary opt-in. Choose **Cancel** first to verify recording stays off; then tap the switch and **Enable recording**. Open **Settings** or **Transfer → Local diagnostics** to confirm recording is already on.
3. [ ] **Record an export and restore.** In Transfer, export a full `.gigbundle` backup with PDFs included. Save it through the normal device prompt. Find the saved backup in **Files** or **Downloads** and select that actual file from Transfer’s import picker. Confirm the restore. If Share is offered, also try cancelling it; HipFolio should not claim your cancelled share saved a file.
4. [ ] **Get the report out of the app.** In **Transfer → Local diagnostics**, choose **Review report**. It should contain both `"direction": "import"` and `"direction": "export"`; an ordinary successful report should not contain the backup filename or any song title. A specifically disclosed OPFS restore-failure report can contain the input backup filename, manifest PDF filename, bounded original OPFS error message, write evidence, and associated stacks. Try **Copy report**, then **Save report**. Open the saved `hipfolio-diagnostics-….json` from Files or Downloads. Review all filenames, OPFS messages, and stack frames before sharing: they may contain PII, paths, or URLs. The same specific details can remain in the bounded last-failure checkpoint on the device. Nothing is uploaded by HipFolio. If either action fails, try selecting and copying the visible report text, and note which path worked.
5. [ ] **Clear and reopen.** Turn off **Local diagnostics** in Settings, or choose **Stop and clear diagnostics** in Transfer. Reopen the same browser tab or installed app. In Settings, confirm recording is off and there is no **Review report** button or recovered checkpoint from this run.

## One extra check on each mobile device

- [ ] In the **installed app**, enable recording again. Start a synthetic import or export. **While it still shows progress**, use the system app switcher to close HipFolio, then reopen it. If the transfer finishes before you can close the app, mark this **Not tested**; don’t fill your device to make it slower. Recording must be off on reopen. If a checkpoint is available, it should be labeled **last recorded phase** and must not claim a crash, a cause, or that the transfer saved successfully. For an OPFS failure it can retain the disclosed filenames, original error message, and associated stacks as space allows; review them as PII. **No checkpoint** is possible; note that outcome. Clear diagnostics when finished.

## Reset verification on each surface

- [ ] Put at least one PDF into the library, then use **Transfer → Reset Local Library**. After the reload succeeds, confirm there are no PDFs, songs, charts, books, setlists, projects, annotations, or audio tracks, and that re-importing a backup writes fresh PDFs rather than skipping them. If reset reports an error, confirm it names the failing OPFS/IndexedDB step, does **not** reload, and leaves the error visible; note the exact message. A clean result cannot be inferred from zero songs or an origin storage estimate of `0` alone—use the reset error/verification behavior and a fresh import check. Recording/reset consent and reports must be cleared by reset.

## Next standalone iPad diagnostic retry (not the release gate)

- [ ] After candidate deployment is approved, keep the existing Home Screen install and its library storage. With recording enabled, retry the same 1,411,630,515-byte backup **without resetting** through the normal import confirmation. The `ae8f531` no-reset report reached preview, then failed generically about 3.405 s into extraction without recorded blob-write or metadata events; the origin is unknown. Record PDFs written versus skipped, the metadata recovery steps if present, and whether metadata committed. A passing retry does not explain the old failure or replace the fresh-write gate below.
- [ ] In **Review report**, check `extract-verify` events with `extractStep` for `archive-read`, `zip-parser`, `zip-decoder`, `candidate-lookup`, or `candidate-read`. Record stage, result, attempt, entry ordinal, offset, elapsed time and counts as available. The ordinal is one-based across ZIP entries (including unrelated entries); ZIP offsets identify the compressed feed, not an exact damaged byte, and candidate-read offsets count proven input bytes consumed by that attempt. `retrying` followed by attempt 2 `match` means a fresh local proof passed from byte zero; it does not mean the PDF was written again. A failed/timed-out/changed retry should not be reported as a skip or overwrite. Don't force a failure or run a separate scan. The terminal extraction checkpoint should preserve the typed step rather than the generic wrapper. These new steps contain no paths, names, hashes, raw messages or stack frames. Existing consented OPFS **write** diagnostics can still contain disclosed private details; review before sharing.

## Standalone iPad physical release gate (separate from the synthetic diagnostics checks)

Run this physical gate only after local candidate verification and approved deployment. It applies to the installed iPad app; Safari-tab or Chromium checks are not a substitute, and the synthetic diagnostics smoke checklist above does not require this run. Small PDFs up to a fixed 1 MiB uncompressed cap remain buffered, hash-verified, and written with one open/write/flush/close worker operation. Larger PDFs and other media use bounded 512 KiB worker batches: each batch opens, positioned-writes (including short-write handling), flushes, and closes a local sync handle before replying; no handle is retained across ZIP data or worker messages. Existing candidates are incrementally SHA-256-proven when matched by the archive, so a partial large leftover is not deduped after reload or denied cleanup. This bounds handle lifetime but does **not** guarantee that WebKit cannot close a short-lived handle; the cause of the reported failure remains unknown.

- [ ] On the same installed Home Screen app and origin, perform a verified clean reset and confirm both OPFS and IndexedDB blob stores are empty first (do not rely on zero songs or a storage estimate). Perform a clean import of the same **1,411,630,515-byte (1.41 GB)** backup with adequate free space. Record the candidate build separately from the last no-reset report on `ae8f531`, Safari/iPadOS version, and installed-vs-tab mode. Confirm the report/UI separately shows PDFs written versus PDFs skipped (not the combined legacy blob/audio count) and that fresh PDFs were actually written.
- [ ] After the import commits, fully close HipFolio from the app switcher, turn off network connectivity, reopen the installed app offline, and open **both `Ambulance.pdf` and `realbook-5th-bb.pdf` plus several other PDFs** in Stage. Record expected vs. actual PDFs opened and any OPFS report. A successful import in a Safari tab or Chromium does not populate the installed app and does not pass this gate; a passing retry does not prove the original cause was fixed.
- [ ] With recording enabled, review any `opfsRecovery` event on the installed-app report. Record lookup stage/outcome, found size versus acknowledged offset, batch retry outcome, and stored proof outcome. A matching size alone does not prove the PDF; `stored: pass` proves the recovered PDF, not metadata commit. If recovery fails, record the original site/message and whether the run remained partial with no commit. For an exact lookup loss outside the guarded path, record the separate `connectionProbe` outcome (if present); this is not a replay or a write. If no event appears in a successful run, do not infer that recovery occurred. Mark recovery **Not tested** rather than forcing a failure. Review reports manually for private information before sharing.
- [ ] If the restore reaches metadata recovery, record `idbRecovery` separately from `opfsRecovery`: initial read, reopen/reread outcomes, attempt and elapsed time. Preserve the extraction PDF counts. Check `writesStarted`, `batchesConfirmed`, `batchOutcomeUnknown`, and the separate `commit` outcome; a failed or timed-out reopen before the first batch must not imply metadata was saved. Do not force a disconnect on a personal library.
- [ ] If qualifying reset afterward, verify again that both OPFS and IndexedDB are empty and that any failure is surfaced rather than reloading or claiming success.

**Ambulance.pdf opened offline in installed app:** [ ] Pass [ ] Fail [ ] Not tested

**realbook-5th-bb.pdf opened offline in installed app:** [ ] Pass [ ] Fail [ ] Not tested

**Several other PDFs opened offline (names/count):** ____________________

**Notes / first failing step:** ______________________________________________________________________

**Report filename (optional, only after reviewing it):** _______________________________________________

The synthetic checklist above verifies diagnostics on real devices. It does **not** require the 1.41 GB backup, a quota test, or a cross-device transfer; run the standalone iPad gate separately when qualifying a release.
