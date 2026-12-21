# HipFolio local diagnostics — device checklist

**Before you start:** use a pinned, recording-enabled **production HTTPS build**, a disposable test profile or install with no personal library, and a small synthetic `.gigbundle` backup. The [public HipFolio build](https://aaronhipple.github.io/hipfolio/) also offers opt-in recording, but prefer a separate QA origin. If **Settings → Local diagnostics** is missing, verify the build before continuing. Use the normal import/export UI, not the restore lab.

**Test URL/scope:** ____________________  **Build/commit:** ____________________

## Run once on each available surface

- iPad: Safari and the installed Home Screen app.
- Android: Chrome and the installed app.
- Windows: Chrome and Edge, and installed Chromium PWA where offered.

Copy the block per surface. Mark **Pass**, **Fail**, or **Not tested**; note the exact failing step and visible result. No developer tools are required for the basic checks.

**Device/model:** __________ **OS version:** __________ **Browser/version:** __________ **Browser or installed app:** __________

- [ ] **Off by default.** Confirm **Recording off** in Settings. Clear any prior report, use Transfer to import the synthetic backup, and confirm no new report is available.
- [ ] **Two taps before restoring.** On the setup screen of a fresh or reset test install, tap **Local diagnostics** before selecting a backup. Consent should explain local persistence, expiry, no upload, and the possible presence of identifying details, including filenames, original OPFS error messages and associated stacks for the specifically disclosed failure type. Cancel first and verify recording stays off; then opt in and confirm Settings or Transfer shows recording on. No second opt-in is required.
- [ ] **Record a real export and restore.** Export a full `.gigbundle` in Transfer with PDFs enabled. Find the saved file in Files or Downloads and restore that actual file in Transfer. Cancel any supported share flow separately; the app should not claim it saved a file. Keep native save/open results separate from diagnostic report retrieval.
- [ ] **Retrieve and inspect the report.** In **Transfer → Local diagnostics → Review report**, confirm both import and export events are present and an ordinary success does not contain the backup filename or song titles. Try **Copy report**, **Save report**, and opening the saved JSON. Try the selectable text fallback if clipboard or save fails. Review filenames, messages, and stacks for private details before sharing; do not attach a raw report or library to a tracked issue.
- [ ] **Clear and reopen.** Turn off **Local diagnostics** or choose **Stop and clear diagnostics**. Reopen the same surface and verify there is no report or recovered checkpoint. Where feasible, verify expiration after the disclosed retention window in a separate test; otherwise record **Not tested**.
- [ ] **Reset.** With at least one PDF in the test library, use **Transfer → Reset Local Library**. After successful reload the library and diagnostics should be empty, and re-import should write a fresh PDF rather than reuse one. Verify successful reset of legacy and private OPFS/IndexedDB storage, journal and metadata; neither zero songs nor an origin usage estimate alone proves this. If reset fails, it must name the failing step and not reload or claim success.

## Additional installed-mobile check

- [ ] Enable recording, start a synthetic transfer, and close the installed app using the system app switcher while progress is visible. Reopen. Recording must be off. If a checkpoint is available, it should be labeled **last recorded phase**, not a crash, a cause, or a saved transfer. A checkpoint can legitimately be missing; record what happened. If the operation finished before closure, mark the interruption check **Not tested**. Do not fill the device to make the transfer slower. Clear diagnostics afterward.

## Large restore is a separate check

Use the [resumable restore qualification runbook](./resumable-restore-qualification.md#physical-and-scale-follow-up) for the installed iPad 1.41 GB restore, no-reset reuse, and interruptions during binary work and metadata staging. Record the phase, PDF counts, publication and refresh outcomes separately. Run the default path first with recording off; use consented reports only when needed. The old `extractStep`, `opfsRecovery`, and `idbRecovery` procedures in [Spec 13's legacy evidence](../specs/13-local-crash-and-error-diagnostics.md#legacy-zip-transfer-evidence-historical) are not required fields for the normal resumable path.
