# 05 — Reference Audio

> **WON'T DO FOR NOW — DO NOT IMPLEMENT**
>
> Use [Spec 07’s external reference links](./07-chart-arrangement-notes-links.md#21-canonical-chart-fields-and-validation-limits) as the lightweight alternative to local audio import, attachment, and playback. Do not add active `audioAttachments`, normalization, audio UI, or new audio bundle requirements. Preserve existing `AudioTrack` records, fields, and legacy bundle behavior without converting them.
>
> The sections below are retained as historical design only. Their acceptance criteria, handoff instructions, and proposed ties to other specs are not active.

## 1. Handoff summary

| Field | Value |
| :--- | :--- |
| Priority | Deferred (roadmap #5) |
| Status | Won't do for now; existing schema/DB/bundle foundation only |
| Dependencies | None active; no active dependents or fixture requirements |
| Risk | Medium-high: Dexie migration + legacy bundle merge, reference-safe blob cleanup, shared blob hashes across multiple attachments, concurrent same-hash import/delete coordination |
| Roadmap | [`docs/USE_CASES.md`](../USE_CASES.md) — “Reference audio” |

Deliver local reference-audio import/deduplication, stable Song/Chart attachments, metadata attach/list/remove UI, a stage-safe playback panel, lossless Full/Project bundle transfer, explicit Setlist/Compact exclusion warnings, and reference-safe integrity/cleanup.

## 2. Current state / evidence

- **Schema/types**
  - `src/model/schemas.ts`: `AudioTrackSchema` currently has `id` (SHA-256 content hash), optional `songId` / `chartId`, `projectIds`, `filename`, `title`, `mimeType`, optional `durationSec`, `createdAt`. No `updatedAt` or `byteSize`; no attachment schema.
  - `src/model/types.ts`: `AudioTrack` derived from schema.
  - `PortableBundleV1Schema.audioTracks` defaults to `[]`; there is no attachment list in bundle v1.
- **Storage**
  - `src/storage/db.ts`: Dexie `version(1)` has `audioTracks: 'id, songId, chartId, *projectIds, createdAt'`; `putAudioTrack`. There is no `audioAttachments` table or migration.
  - `src/storage/blobStore.ts`: content-addressed `BlobStore` shared by PDF and audio blobs; `put`/`putBlob`/`getBlob`/`delete`/`has`/`listHashes` and streaming writes are already implemented.
  - `src/storage/hash.ts`: `sha256Hex` and `StreamingSha256`.
  - `src/services/resetService.ts`: transaction clears `audioTracks` and other existing tables.
- **Bundle transfer**
  - `src/services/bundleService.ts`: `exportBundle` full includes all `audioTracks`; project filters tracks by `projectIds`/`chartId`/`songId`; setlist leaves `audioTracks: []`; compact packet explicitly sets `audioTracks: []`; export blob IDs include unique `audioTracks.map(t => t.id)`; `importBundle` currently only inserts unseen audio tracks by id (no metadata/updatedAt merge and no attachment union); `streamUnzipBundle` includes audio ids in blob count; `inspectBundle` reports `counts.audioTracks` but only computes missing PDF diagnostics.
  - `src/model/schemas.ts` `PortableBundleV1Schema` also drives the table-completeness guard in `src/services/bundleCompatibility.test.ts`.
  - `src/components/SetlistExportModal.tsx` compact/sync paths return early without displaying warnings; `src/views/TransferView.tsx` has static scope help text.
- **Integrity / metadata**
  - `src/services/integrityService.ts`: `deleteChartsAtomically`, `deleteSetlistAtomically`, `deleteFlattenedPacketAtomically`, `repairDatabaseIntegrity`, `deleteChordBook` currently delete/update `AudioTrack` rows by direct `songId`/`chartId`; audio blobs are not deleted. No attachment-aware cleanup.
  - `src/services/metadataService.ts`: `mergeSongs` re-points `AudioTrack.songId`.
  - `src/components/MetadataModal.tsx`: has Song and Chart metadata form only, no audio section.
  - `src/state/appState.ts`: does not hydrate/subscribe `audioTracks` or any attachments.
- **Stage**
  - `src/views/stage/StageReaderV2.tsx` + `StageHud.tsx`: no audio button, panel, audio element, or cleanup-on-tune-change hook.

## 3. Locked scope and decisions

1. **Content-hash track + stable attachments.**
   - Keep `AudioTrack.id` as the SHA-256 hash of the audio bytes. Blob storage stays content-addressed and deduplicated.
   - Add a new `AudioAttachment` collection (`audioAttachments`) so one track (one byte blob) can attach to multiple Songs and/or Charts without duplicating bytes.
   - `AudioAttachment` stable shape:
     ```ts
     interface AudioAttachment {
       id: string;          // stable UUID/string, never derived from target
       trackId: string;     // FK -> AudioTrack.id (SHA-256)
       songId?: string;     // exactly one of songId/chartId must be present
       chartId?: string;    // (XOR: never both, never neither)
       createdAt: number;
       updatedAt: number;
     }
     ```
   - `AudioTrack` adds `updatedAt: number` and `byteSize: number` (nonnegative). Canonical new records write both. Legacy records missing `updatedAt` use `createdAt`; missing `byteSize` starts as `0` sentinel and is backfilled from the blob size by an idempotent startup migration when available. `byteSize === 0` is the unknown sentinel and must never overwrite a known nonzero local size during merge/import.
   - Every `AudioAttachment` targets **exactly one** of `songId` / `chartId` (XOR; validated in schema and service boundaries). Attaching the same track to both a Song and a Chart creates two separate attachment records with distinct stable ids.
   - Legacy `AudioTrack.songId` / `chartId` remain optional in the schema only to parse old v1 bundles/records; after migration/import they are converted into attachments and omitted from canonical stored/exported tracks. A legacy track with both `songId` and `chartId` becomes two deterministic attachments (one per target), so removing/deleting one target never removes the other target's relationship.
   - Legacy project-only tracks (`projectIds` non-empty, no `songId`/`chartId`, possibly with zero attachments) remain valid unassigned tracks: preserve them through migration, import/merge, export, and repair; include them in matching Project exports; never classify them as orphan tracks solely because they have zero attachments. Orphan track deletion requires **zero attachments AND zero `projectIds`**.
2. **Migration without loss.**
   - Add Dexie `version(2)` with an `audioAttachments` object store (plus adjusted `audioTracks` indexes, dropping legacy `songId`/`chartId` indexes).
   - Define one pure `normalizeLegacyAudioTrack(track): { track, attachments }` in `src/model/normalizeLegacyAudioTrack.ts`, shared verbatim by Dexie upgrade, bundle import, and [Spec 09 sync](./09-dropbox-incremental-sync.md#33-remote-layout-and-manifest). A present `songId` creates `legacy-audio:${track.id}:song:${songId}`; a present `chartId` creates `legacy-audio:${track.id}:chart:${chartId}`. Each has only its own target field, `trackId = track.id`, `createdAt = track.createdAt`, and `updatedAt = track.updatedAt ?? track.createdAt`. Derive IDs from the original target IDs **before** bundle target remapping; remap only the attachment's target field, never its generated ID. A dual-target track produces both records, not a combined attachment. Strip legacy fields from the returned track, default `updatedAt` to `createdAt` and `byteSize` to `0`, and preserve other fields including `projectIds`. Project-only tracks return zero attachments. Running upgrade/import again is idempotent by attachment ID; merge with existing canonical attachments by ID, not by relationship.
   - Startup post-upgrade `backfillLegacyAudioByteSizes(db, blobStore)` fills `byteSize === 0` from `blobStore.getBlob(id)?.size`; if the blob is missing, leave the record for diagnostics. Re-read in the metadata transaction and update only an existing zero-size row; never reinsert a concurrently deleted track or overwrite a real size.
3. **Deterministic merge.**
   - Track merge key is `track.id`; effective timestamp is `track.updatedAt ?? track.createdAt`. Missing local track inserts. Existing track: union `projectIds`; if incoming effective timestamp `>=` local, incoming metadata wins for title/filename/mimeType/updatedAt (keep local `durationSec` when incoming omits it) with one exception: incoming `byteSize === 0` (unknown sentinel) must **never** replace a known nonzero local `byteSize`—keep the local nonzero size; incoming nonzero `byteSize` wins when incoming is newer. Otherwise keep local metadata. Blob bytes are content-addressed and never duplicated. Legacy project-only tracks with zero attachments remain valid unassigned tracks through merge and are never deleted for having zero attachments.
   - Attachment merge key is stable `attachment.id`; validate exactly one target (XOR) and remap that `songId` or `chartId` through bundle `songIdRemap`/`chartIdRemap` first. Missing id inserts; existing id updates when incoming `updatedAt >= existing.updatedAt`, otherwise keeps local. Different attachment ids are unioned (same bytes may end up attached to multiple Songs/Charts). Track `trackId` stays the content hash.
   - Legacy audio tracks in incoming v1 bundles are normalized into attachment records before merge using the per-target deterministic ids above (both legacy `songId` and `chartId` => two attachments), stripped of legacy fields, and merged without loss; a legacy project-only track stays an unassigned track with zero attachments.
4. **Import validation.**
   - Allowlist by MIME family and extension: MPEG (`audio/mpeg`, `.mp3`), MP4/M4A (`audio/mp4`, `.m4a`, `.mp4`), Ogg (`audio/ogg`, `.ogg`, `.oga`), WAV (`audio/wav`, `audio/x-wav`, `audio/wave`, `.wav`). Resolve a generic/empty `File.type` from the extension; reject anything outside the allowlist with a clear error.
   - Reject empty files and files larger than `100 * 1024 * 1024` bytes (100 MiB) in the MVP. Validate before reading/writing the blob.
   - **Bounded two-pass import:** first pass streams the `File`/`Blob` chunks through `StreamingSha256` (chunked reader/slices, never a full-file `arrayBuffer` copy) to compute the SHA-256 hash without opening final blob storage under an unknown hash. Then acquire the per-hash lock, reopen/re-read the original file chunks in a second pass, and write them to `BlobStore` using the already-known hash (`openWriteStream(hash)` or equivalent; an equally explicit isolated staging-file design is acceptable but hash-after-`openWriteStream` is not). Peak memory stays bounded to one chunk; importing a 100 MiB file never requires multiple full copies in RAM.
   - **Shared-hash lock contract (PDF and audio):** `src/storage/blobHashLock.ts` owns `withBlobHashLock(hash, fn)` and a sorted, unique multi-hash wrapper. Use one Web Locks namespace for the shared blob store, keyed by canonical lowercase hash only (not file type, source, or operation). Every writer uses it: direct audio/PDF/`.igbset` import, Project Book and Book Manager scan writes, bundle import (including its streaming path), [Spec 09 sync download](./09-dropbox-incremental-sync.md#36-sync-orchestration-conflict-gate-and-rev-optimistic-concurrency), and any other path writing shared-hash bytes or creating a `PdfFile`/`AudioTrack` reference to them. Acquire before checking for existing bytes or opening/writing final storage; hold through the referencing Dexie metadata commit, even on a dedupe hit. Bytes precede metadata. Acquire all needed hashes in sorted order before opening the metadata transaction when a batch commits together; hold across stream close and commit and release on success/failure. Stage/verify bytes outside the final hash namespace or identify hashes from the validated manifest before entering the locks; never lock only a chunk or the stream close.
   - Cleanup acquires the same lock, re-reads `PdfFile` and `AudioTrack` references immediately before deleting bytes, and holds through deletion. An already locked caller uses an under-lock helper rather than reacquiring. Never wait for a hash lock inside an active Dexie transaction. Use an in-process mutex fallback for same-context serialization/tests when Web Locks are unavailable; it is not cross-tab protection. Where cross-context locking is unavailable, defer physical cleanup (including reset's blob sweep) rather than risk deleting referenced bytes; metadata cleanup may still proceed. Report deferred cleanup, not successful physical deletion.
   - Read duration from audio metadata with a timeout (e.g. `loadedmetadata` on an `HTMLAudioElement` with an object URL, never calling `play()`); if it fails or the environment lacks media metadata, `durationSec` is optional and omitted. Never require duration for import.
   - Same bytes imported again reuses the existing `AudioTrack` (dedupe) and can create a new attachment with a new stable id; metadata may be refreshed by an explicit import action with `updatedAt` and real `byteSize`, following the same per-hash lock and byteSize-0 rules.
5. **Metadata UI.**
   - Extend `MetadataModal` with a Reference Audio section for the open Song / Chart:
     - Lists attachments for the current Song and Chart with track title/filename, size, optional duration, and target badge (`Song` / `This Edition`).
     - Attach via file input (`accept="audio/mpeg,audio/mp4,audio/ogg,audio/wav,.mp3,.m4a,.mp4,.ogg,.wav"`): validates/imports/dedupes and creates an attachment to the chosen target (Song or This Edition; for song-only contexts, Song). Same file attached to another Song/Chart creates another attachment while sharing bytes.
     - Remove detaches only the selected attachment; writes immediately with inline error/status feedback. Removing one attachment never removes another attachment/target relationship for the same track. Removing the last attachment deletes the orphan track/blob only if the track also has zero `projectIds` and blob deletion is reference-safe under the per-hash lock; a project-only track with zero attachments remains a valid unassigned track.
   - Keep metadata Save behavior unchanged; audio attach/detach is immediate and does not depend on submitting the metadata form.
6. **Stage panel.**
   - Add a HUD `Reference Audio` button (only when the current chart/song has at least one attachment and adequate current chart context; `>=52px`). Opening the panel lists attached tracks for current Chart and Song (chart attachments plus song attachments, de-duplicated by attachment id), lets the user choose a track if multiple, and loads its blob on demand.
   - Controls: Play/Pause, seek back 15 seconds, seek forward 15 seconds, progress bar/time readout, Close. All controls `>=52px` touch targets, `data-interactive="true"`, panel does not trigger page turns.
   - **No autoplay:** opening the panel, selecting a track, and landing on a tune must never call `play()`. Play starts only from explicit user Play tap.
   - **Stop on tune change:** when the effective chart/item changes, pause immediately, reset `currentTime` to `0`, revoke any object URL, and close/reset the panel selection. Reopening starts paused at 0.
   - Missing blob: show a clear in-panel diagnostic (`Audio file is not available on this device`) with the filename, disable Play/seek controls; opening the panel must not throw.
   - Revoke object URLs and remove audio source listeners on close/unmount/tune change; clamp seeks within `[0, duration]` when duration is known, otherwise `>= 0` and let media handle seek.
7. **Bundle / export policy.**
   - Bundle v1 remains `schemaVersion: 1` with additive optional `audioAttachments: AudioAttachment[]` (default `[]`).
   - Full bundles include all tracks (including legacy project-only/unassigned tracks with zero attachments), all attachments, and deduplicated audio blobs when `includeBlobs` is enabled; JSON/metadata exports include metadata only.
   - Setlist-scope bundles and Compact Gig Packets exclude all audio (`audioTracks: []`, `audioAttachments: []`). Show explicit UI notices and return/display warnings when relevant audio exists (`Reference audio is not included in Setlist exports; use Full or Project scope.` / `Reference audio is not included in Compact Gig Packets.`).
   - Project scope includes only in-scope attachments/targets: attachments whose single target Song/Chart belongs to the exported project graph, tracks referenced by those in-scope attachments, and legacy project-only/unassigned tracks whose `projectIds` include the exported project (even with zero attachments). Exporting a Project strips out-of-scope relationships from the **exported payload only** (omit out-of-scope attachments/targets, strip legacy `songId`/`chartId` relationships that are out of scope, and limit exported track `projectIds` to the exported project) without deleting or mutating any local attachments, tracks, `projectIds`, or legacy relationships. Blob packaging includes bytes for exported tracks when `includeBlobs` is true.
8. **Reference-safe orphan cleanup.**
   - Never delete a blob solely because one attachment/track was removed. Deleting an attachment keeps its `AudioTrack` and blob while any other attachment references that track.
   - When the last attachment for a track is removed/deleted, delete the `AudioTrack` record only when it also has zero `projectIds`; a track with non-empty `projectIds` stays as a valid unassigned track (zero attachments). Only for a deleted orphan track (zero attachments AND zero `projectIds`) consider its hash for blob deletion: acquire the per-hash lock, re-read fresh `PdfFile` and `AudioTrack` references immediately before deletion, and delete only if no remaining reference exists (`deleteBlobIfUnreferenced`). Apply the same lock + fresh-reference guard when cleaning orphan PDF blobs.
   - Integrity repair/delete flows (charts, songs, setlists, flattened packets, chord books, `mergeSongs`) operate on attachments; dangling attachments are removed, orphan tracks are removed only with **zero attachments AND zero `projectIds`** (legacy project-only tracks with zero attachments are preserved), and blob deletion always goes through the locked reference-safe helper. Existing PDF deletion behavior must also check for audio-track hash references under the same lock.
9. **Missing-blob diagnostics.**
   - `inspectBundle` reports missing local audio blobs/files in addition to PDFs; `BundleImportPreview` shows the missing-audio warning; `ImportBundleResult` carries `missingAudioCount`.
   - `repairDatabaseIntegrity` (with optional injected `BlobStore`) reports missing audio blobs and orphan attachment/track cleanup counts; `SettingsView` surfaces these in its integrity report. Repair preserves legacy project-only/unassigned tracks with zero attachments.
   - Stage panel shows the per-track missing-blob diagnostic.

## 4. Out of scope

- Cloud sync and streaming audio upload were outside this local-audio design. Plain external HTTP(S) reference links are now the active alternative under Spec 07; they do not imply in-app playback or audio transfer.
- Audio recording, trimming, speed/pitch/time-stretch, waveform display, loop regions, or a metronome.
- Playlist/queue audio mixing, simultaneous tracks, background playback, Media Session integration, or gapless transitions.
- Native format decoding not supported by the browser (FLAC, AIFF, WMA, etc.) and transcoding.
- Setlist-scope / Compact Gig Packet audio bundling (explicitly excluded with warnings).
- Changing blob storage from OPFS/IndexedDB content-addressed storage.
- Real-time multi-device audio sync.

## 5. Implementation plan (ordered)

1. **Schema and types**
   - In `src/model/schemas.ts`:
     - Add `AudioAttachmentSchema` (`id`, `trackId`, exactly one of optional `songId` / `chartId` enforced with an XOR refinement, `createdAt`, `updatedAt`).
     - Extend `AudioTrackSchema` with required-on-output `updatedAt` (legacy fallback `createdAt`) and `byteSize` (legacy fallback `0` sentinel), retaining optional deprecated `songId`/`chartId` for legacy parse only.
     - Extend `PortableBundleV1Schema` with `audioAttachments: z._default(z.array(AudioAttachmentSchema), [])`.
   - Update `src/model/types.ts` exports (`AudioAttachment`).
   - Ensure `src/services/bundleCompatibility.test.ts` table-completeness guard now sees `audioAttachments` in `PortableBundleV1Schema` and full export.

2. **Dexie version 2 + migration**
   - In `src/storage/db.ts`:
     - Add `audioAttachments!: Table<AudioAttachment, string>` and `putAudioAttachment` boundary helper.
     - Bump to `this.version(2).stores({ ...existing stores..., audioTracks: 'id, *projectIds, createdAt, updatedAt', audioAttachments: 'id, trackId, songId, chartId, updatedAt, [trackId+updatedAt]' })` with `.upgrade(...)` implementing legacy `songId`/`chartId` → deterministic per-target attachment migration (both fields => two attachments) and removal of legacy fields from stored tracks while preserving project-only/unassigned tracks.
     - Import `normalizeLegacyAudioTrack` from `src/model/normalizeLegacyAudioTrack.ts` inside the upgrade. The upgrade, bundle import, and Spec 09 use that exact helper; no path builds its own legacy IDs.
     - Keep old stores/indexes needed by v1 upgrade; do not drop data.
   - Add `src/services/audioMigration.ts` (or in `audioService.ts`):
     - `backfillLegacyAudioByteSizes(db, blobStore)` idempotently fills `byteSize === 0` from `blobStore.getBlob(track.id)?.size`, returns count updated; wire into `startAppStateSync`/startup after hydration/DB ready (safe catch/log).
   - Update `src/services/resetService.ts` transaction tables + `clear()` to include `audioAttachments`.

3. **Audio service and attachment operations**
   - Add `src/services/audioService.ts`:
     - Constants/types: `MAX_AUDIO_FILE_BYTES = 100 * 1024 * 1024`, `ALLOWED_AUDIO_MIME_TYPES`, extension→MIME map, `validateAudioFile(file)` returning canonical `mimeType` or throwing descriptive errors.
     - `readAudioDuration(blob, timeoutMs = 3000): Promise<number | undefined>` using `HTMLAudioElement` metadata only, no play, URL cleanup in `finally`; safely returns `undefined` when unsupported/missing.
     - Use the shared `src/storage/blobHashLock.ts` helpers from §3.4. Audit final-blob writes and deletion in `importService.ts`, `bookIndexService.ts`, `bundleService.ts`, `integrityService.ts`, `resetService.ts`, and any direct `BlobStore` callers; do not leave an alternate unlocked path.
     - `importAudioFile(file, { title?, projectIds?, db?, blobStore? })`: validate size/type/empty, compute SHA-256 in a bounded first streaming pass, then acquire the per-hash lock, re-read/write chunks in a second pass under the known hash (dedupe if hash exists), and only after bytes are written commit/update `AudioTrack` metadata (`id = hash`, `byteSize = file.size`, `mimeType`, optional `durationSec`, `createdAt`, `updatedAt = now`, omit legacy fields) before releasing the lock; update `audioTracksSignal`. Never overwrite a known nonzero `byteSize` with an incoming `0`.
     - `attachAudioTrack({ trackId, songId?, chartId? }, db)`: require a valid existing track and exactly one target (XOR); create `AudioAttachment` with `crypto.randomUUID()`, timestamps, persist, update `audioAttachmentsSignal`. For file attach, the locked import takes the optional target and commits track + attachment in one transaction; do not release between file import and attachment commit.
     - `detachAudioAttachment(attachmentId, db, blobStore)`: look up the hash, acquire its lock before opening the transaction, re-read the attachment/track, and delete only the selected attachment. Recheck remaining attachments and `projectIds` in the transaction before deleting an orphan track. After commit call the under-lock blob cleanup helper; if other attachments or `projectIds` remain, keep the track and blob.
     - `deleteBlobIfUnreferenced(hash, db, blobStore)` acquires the shared lock and calls an internal under-lock variant for callers like detach. Re-read fresh `pdfFiles.get(hash)` / `audioTracks.get(hash)` references immediately before deletion; report deletion only after bytes are actually removed. If cross-context locking is unavailable, report deferred cleanup per §3.4.
     - `listAttachmentsForContext(attachments, tracks, { songId?, chartId? })` pure helper de-duplicates by attachment id and resolves tracks.
     - `mergeAudioTrackAndAttachments(...)` pure helper if useful for both bundle/import and tests (optional, keep merge logic in bundleService if simpler).
   - In `src/state/appState.ts`, add `audioTracksSignal`, `audioAttachmentsSignal`; hydrate and subscribe via `liveQuery` for both tables; include in initial transaction and `hydrateAppState`.

4. **Metadata UI**
   - In `src/components/MetadataModal.tsx` (and module CSS):
     - Add Reference Audio section visible when `currentSong` or `currentChart` exists. Use `audioTracksSignal`/`audioAttachmentsSignal` or service list helpers.
     - Show attached tracks with size/duration/target; attach target selector when chart context (`Song` vs `This Edition`); file input for attach; per-attachment Remove button (`data-testid` hooks like `audio-attach-input`, `audio-attachment-row`, `audio-remove-btn`).
     - On file attach: call `importAudioFile` with the selected target so bytes, track and attachment are protected by one hash lock through commit; show validation errors and in-flight state. On remove call `detachAudioAttachment`; refresh local list reactively from signals.
     - Keep all existing metadata form behavior/tests intact; audio section buttons are `type="button"` so they do not submit the form.

5. **Stage playback panel**
   - Add `src/views/stage/StageAudioPanel.tsx` (+ CSS module or shared `StageReaderView.module.css` styles):
     - Props include current chart/song/effective item index, attachments/tracks (or read signals), `onClose`.
     - On open/selection, fetch blob via `blobStore.getBlob(track.id)`; create `URL.createObjectURL(blob)`; create/configure `<audio preload="metadata">` with `src`; never call `play()` on load/open/selection/tune change. Missing blob → diagnostic card with filename and disabled controls.
     - Controls with `>=52px`: Play/Pause, `-15s`, `+15s`, range progress (thick touch target), time display, Close; hook `timeupdate`, `loadedmetadata`, `ended`, `error`; seek helper clamps.
     - Tune-change effect keyed by effective item/chart key pauses, sets `currentTime = 0`, clears source/revokes URL, closes/resets panel selection.
     - Cleanup on unmount/close; handle play() rejection with visible error.
   - Wire into `src/views/stage/StageReaderV2.tsx`:
     - Derive attachments for current chart/song; add HUD button in `StageHud.tsx` (new props `hasAudio`, `onToggleAudioPanel`) only when `hasAudio` (and not section/placeholder? Audio attached to song on a placeholder? Spec current chart/song; for placeholder with song? Keep current chart/song scope: show when current chart or current placeholder song has audio? Locked Stage panel play/pause; reasonable allow when currentChart or currentSong has attachments. Keep simple: show for chart items with attachments on chart or its song; hide on sections/missing).
     - Mount panel when open; mark `data-interactive="true"`, close on Escape before reader; ensure audio panel never triggers page turns/HUD tap zones. Reset/close on tune change as above.

6. **Bundle export/import, inspection, warnings**
   - In `src/services/bundleService.ts`:
     - `exportBundle`: maintain `audioTracks` + `audioAttachments` arrays; full = all tracks (including project-only/unassigned) + all attachments; project = only in-scope attachments targeting exported project songs/charts plus referenced tracks and legacy project-only tracks matching the exported project's `projectIds`, including those with zero attachments; strip out-of-scope relationships (omit out-of-scope attachments/targets, strip out-of-scope legacy `songId`/`chartId`, limit exported `projectIds` to the exported project) without deleting/mutating local data; setlist = both empty; books = both empty. Add `audioAttachments` to raw bundle + parsed schema. Blob IDs remain unique PDF + audio hashes.
     - `importBundle`: merge audio tracks by `id` + effective `updatedAt`; union `projectIds`; deterministic metadata precedence as §3.3 (including `byteSize === 0` never replacing a known nonzero local size); preserve legacy project-only/unassigned tracks with zero attachments. Migrate legacy incoming `songId`/`chartId` (with song/chart remap) into per-target deterministic attachments (both fields => two attachments); merge `audioAttachments` by stable id + `updatedAt` with song/chart remap and enforce exactly-one-target XOR. For lossless full/project merge, retain attachments even if a target id is currently missing (let integrity diagnose); never delete unrelated local data. For track merge, include `updatedAt` defaults.
     - Route `streamUnzipBundle`/`importBundleInner` through one lock scope for referenced hashes (including pre-existing and metadata-only references); acquire before the first final-store check/write and hold through the referencing transaction(s). If the manifest is discovered late in a ZIP, inspect it first or stage bytes outside shared hash storage. Do not rely on pre-lock `listHashes()` to skip writes. Preserve streaming/backpressure; release locks and abort unfinished streams on failure.
     - `inspectBundle`: counts add `audioAttachments`; compute `missingLocalAudioFilenames` (or `missingLocalAudioTracks` with filenames) by comparing embedded blob IDs and local `blobStore.has(track.id)`; `missingAudioCount`. Include `imported` missing audio check in `importBundle` result.
     - `exportCompactSetlistPacket`: keep audio arrays empty; add warning when relevant audio exists (attachments for exported charts/songs or legacy track fields matching) and return via `ExportBundleResult.warnings`.
   - `src/services/setlistExportService.ts` / `SetlistExportModal.tsx`: add static UI warnings/notes that Compact Gig Packet and Setlist Sync exclude reference audio; display compact result warnings (fix early return to set `warnings`); TransferView setlist scope persistent helper warning and export result warning if audio excluded. `TransferView` import summary shows missing audio count. `BundleImportPreview` shows missing audio filenames warning.
   - `src/services/bundleCompatibility.test.ts`/`bundleService.test.ts`: update existing audio fixture to include `updatedAt`/`byteSize`/attachments; add legacy bundle import coverage.

7. **Reference-safe cleanup and integrity**
   - Update `src/services/integrityService.ts`:
     - `deleteChartsAtomically` and `deleteSetlistAtomically` and `deleteFlattenedPacketAtomically`: load attachments, delete attachments whose single `chartId` is deleted or single `songId` is orphaned/deleted; deleting one target's attachment must not affect the same track's attachment to another target; do not mutate track targets directly; collect remaining affected trackIds; delete tracks only when zero attachments remain AND `projectIds` is empty; collect hashes; delete blobs via `deleteBlobIfUnreferenced` under the per-hash lock with fresh reference recheck.
     - `deleteChordBook`: same attachment-aware cleanup; include `audioAttachments` table in transaction; collect candidate hashes and clean under the per-hash lock with fresh reference recheck (add optional `BlobStore` param if needed for return report; keep existing signature compatibility).
     - `repairDatabaseIntegrity(targetDb = defaultDb, targetBlobStore = defaultBlobStore)`: delete dangling attachments with missing target song/chart or invalid/missing target; preserve legacy project-only tracks with zero attachments; delete tracks only when zero attachments AND zero `projectIds`; delete unreferenced blobs via locked helper; report `deletedOrphanAudioAttachments`, `deletedOrphanAudioTracks`, `deletedAudioBlobs`, `missingAudioBlobs` (tracks whose blob hash is absent) in `IntegrityRepairReport`; update `SettingsView` report text/tests.
     - All orphan blob deletion paths, including PDF cleanup and reset, use the shared locked `deleteBlobIfUnreferenced` helper. Collect candidate hashes during metadata cleanup and sweep after commit with fresh reads; no raw `BlobStore.delete`/`clear` bypass. Reset still clears metadata and sweeps its candidate hashes, but must not delete a hash re-referenced by a concurrent import.
   - Update `src/services/metadataService.ts`:
     - `mergeSongs`: re-point `AudioAttachment.songId` from source songs to target song (and validate/update `updatedAt`), instead of legacy `AudioTrack.songId`.
     - Ensure other metadata writes (`splitChartToNewSong`) do not leave dangling song/chart attachment refs (chart ID unchanged; song-level attachments remain on source song unless explicit; document/test).

8. **Deterministic WAV fixture owned by this spec**
   - Add a committed, original, deterministic ~40-second WAV fixture under `e2e/fixtures/` (e.g. `e2e/fixtures/reference-audio-40s.wav`; mono 16-bit PCM at a modest sample rate such as 8 kHz/16 kHz with a deterministic tone/ramp pattern so byte output is small and reproducible) so real ±15s seek E2E assertions can seek to meaningful positions instead of relying on tiny clip clamping.
   - Own its generator/provenance under `e2e/fixtures/` (e.g. `e2e/fixtures/generate-reference-audio-fixture.mjs` supporting write and `--check`, plus provenance/license/duration/hash notes in `e2e/fixtures/README.md`). Do **not** assume Spec 03 supplies the audio fixture; Spec 03 explicitly leaves audio fixtures to Spec 05.

9. **Tests and docs** — see §7 and §8.

## 6. Acceptance criteria

- **Model/migration**
  - `AudioTrack.id` remains the SHA-256 content hash; importing the same bytes twice stores one blob and one track.
  - Same track bytes can be attached to two Songs and/or Charts via distinct stable `AudioAttachment` ids; detaching one keeps the other attachment, track record, and blob.
  - Existing Dexie v1 data with `AudioTrack.songId`/`chartId` upgrades via Dexie version 2 to attachment records with no relationship loss; a legacy track with both fields yields two deterministic attachments (one Song, one Chart) so deleting one target does not delete the other relationship; legacy project-only tracks with zero attachments remain valid unassigned tracks; migration is idempotent/tested; `updatedAt` is set and `byteSize` backfills from the blob when available.
  - Old bundle v1 manifests containing `audioTracks[].songId`/`chartId` import losslessly as attachments; a legacy track with both fields yields two deterministic attachments (Song and Chart), and deleting one target leaves the other attachment intact. Bundle envelope stays `schemaVersion: 1` and includes additive `audioAttachments`.
  - Every `AudioAttachment` has exactly one target (`songId` XOR `chartId`); both/neither are rejected.
  - Legacy project-only tracks (no song/chart target) with zero attachments survive migration, Full/Project export, import/merge, and repair; matching Project exports include them; they are not reported/deleted as orphans.
- **Merge**
  - Track merge by `id` + `updatedAt` is deterministic (newer wins metadata, projectIds union, blob dedupe) except incoming `byteSize === 0` never overwrites a known nonzero local size; attachment merge by stable id + `updatedAt` unions attachments without deleting unrelated local data.
  - Project export contains only in-scope attachments/targets and strips out-of-scope relationships from exported payloads without deleting local data.
- **Validation**
  - Unsupported/empty files and files >100 MiB are rejected with clear errors before storing.
  - MPEG, MP4/M4A, Ogg, and WAV allowlisted files import via bounded two-pass streaming (hash first, write second with known hash); duration is read when available and optional when metadata cannot be read.
  - All shared-hash writers use the same lock from before final-store check/write through reference metadata commit; cleanup takes that lock and rechecks both reference tables immediately before blob deletion. Direct audio import, bundle import, and Spec 09 sync download racing cleanup cannot leave committed references missing their bytes.
- **Metadata UI**
  - User can attach, list, and remove audio on a Song and on a Chart; same bytes can be attached to multiple targets; validation errors display inline; removing one attachment does not affect other attachments.
- **Stage panel**
  - Panel lists attached track(s), Play/Pause works, seek ±15s works, progress/time updates, Close works, all controls `>=52px`, no autoplay on open/select/tune change, and audio stops/resets on tune change.
  - Missing blob shows an explicit diagnostic and does not crash; no object URL leaks on close/unmount/tune change.
- **Transfer/export**
  - Full and Project bundle metadata+bytes round-trip tracks + attachments + blobs; `inspectBundle`/preview shows missing audio blob diagnostics; import summary shows missing audio count.
  - Setlist-scope bundles and Compact Gig Packets exclude audio and show explicit UI warnings when audio is excluded.
  - This spec owns and commits its deterministic original ~40-second WAV fixture with generator/provenance under `e2e/fixtures/`, sufficient for real ±15s seek E2E tests.
- **Cleanup/integrity**
  - Deleting a chart/song/setlist/book or detaching last attachment cleans attachments/tracks/blobs only when unreferenced; orphan track deletion requires zero attachments AND zero `projectIds` (legacy project-only tracks with zero attachments survive); shared hashes referenced by another track/PDF are preserved; blob deletion rechecks fresh references under the per-hash lock immediately before deletion; integrity repair reports dangling attachment/orphan track/missing audio blob diagnostics.

## 7. Test plan and verification

### Targeted unit/integration/component tests

- `src/model/schemas.test.ts`: `AudioAttachmentSchema` XOR validation (song-only, chart-only valid; both/neither rejected) and defaults; legacy `AudioTrack` without `updatedAt`/`byteSize` parses via defaults; `PortableBundleV1Schema` includes `audioAttachments` default `[]`.
- `src/storage/storage.test.ts` (or new `src/storage/audioMigration.test.ts`):
  - Share a deterministic dual-target legacy track fixture in `src/test/fixtures/legacyAudio.ts` with bundle and Spec 09 tests; assert both literal per-target IDs and exclusive targets, not just counts or the normalizer's output as the expected value. Use the same stable source targets in all three paths.
  - v1 DB with legacy `songId`/`chartId` audio tracks opened/upgraded to v2 => attachments created, fields stripped, no loss; a legacy track with **both** `songId` and `chartId` migrates to two deterministic attachments (Song + Chart), and deleting one target keeps the other target's attachment; idempotent helper run twice produces neither duplicates nor deletions; legacy project-only tracks with zero attachments remain unassigned tracks; `backfillLegacyAudioByteSizes` fills from blob, never overwrites nonzero sizes, and leaves missing blobs untouched.
- `src/services/audioService.test.ts` (new):
  - allowlist accepts MPEG/MP4/Ogg/WAV (including extension fallback) and rejects unsupported/empty/oversize; 100 MiB boundary; bounded two-pass streaming verifies hash is computed on pass 1 and pass 2 writes under the known hash (no hash-after-`openWriteStream`); same bytes dedupe to one blob/track; multiple attachments to Song/Chart; detach one keeps others; detach last removes track/blob only when zero attachments AND zero `projectIds` and blob unreferenced; project-only track with zero attachments survives detach; duration metadata success/failure optional; `deleteBlobIfUnreferenced` shared PDF/audio hash case.
  - **Overlapping import/delete regression:** with controllable/deferred chunk reads and the per-hash lock fallback, run an import and a delete of the same hash concurrently in both orderings; assert deletion rechecks fresh references under the lock immediately before blob delete and import writes bytes before metadata commit, so no live `AudioTrack`/attachment row is ever left referencing missing bytes and no referenced blob is deleted.
- `src/services/bundleCompatibility.test.ts` + `src/services/bundleService.test.ts`:
  - Full/Project metadata+bytes round-trip with shared track attached to multiple songs/charts; deterministic newer/older track merge (including incoming `byteSize: 0` never replacing known nonzero local size) + attachment union by stable id; legacy bundle import migration (both songId+chartId => two attachments); Project export includes only in-scope attachments/targets and strips out-of-scope relationships without deleting local data; legacy project-only tracks with zero attachments survive import/export and are included in matching Project exports; Setlist scope & Compact packet exclude audio and return warnings; missing audio blob diagnostics in `inspectBundle`/`importBundle`/`BundleImportPreview`; table-completeness guard includes `audioAttachments`.
  - **Overlapping bundle-import/delete:** import a bundle containing a real blob and track/attachment (also exercise a pre-existing-blob dedupe hit). In `bundleService.test.ts`, pause after the final-store write/check but before Dexie metadata commit; race production orphan cleanup for that hash. Assert cleanup waits, sees the committed references, and preserves the bytes and both rows. Reverse the ordering: pause cleanup between fresh reference check and delete; import waits, then writes/restores the blob before committing. Add the analogous deferred sync-download/delete regression in [Spec 09 §7](./09-dropbox-incremental-sync.md#7-test-plan-and-verification).
  - Compare v1 import of the shared `legacyAudio.ts` fixture against Dexie upgrade: both exact literal IDs and exclusive targets must match. Repeat with a target remap and assert only the target field changes, not the generated attachment ID.
  - **End-to-end migration→scoped export→delete/repair regressions:** start from legacy v1 records covering (a) track with both `songId` and `chartId`, (b) track with only matching `projectIds` and zero attachments, and (c) `byteSize: 0` legacy/incoming records; migrate to v2, export Full and Project bundles and assert in-scope attachments/targets only, out-of-scope relationships stripped from export while local data unchanged, and project-only tracks included in matching Project export; import/merge with a known nonzero local size and assert `byteSize: 0` does not overwrite it; then delete one target and run repair and assert the other target's attachment survives, project-only tracks survive despite zero attachments, and only tracks with zero attachments AND zero `projectIds` are removed as orphans.
- `src/services/integrityService.test.ts`:
  - delete chart/song/setlist/chord book removes only attachments for deleted target; deleting Song target of a migrated dual-target track leaves its Chart attachment intact; shared track/attachment/blob survives; orphan track/blob cleanup requires zero attachments AND zero `projectIds`; legacy project-only/unassigned tracks with zero attachments are preserved through delete/repair; dangling attachment repair; PDF blob shared with audio hash not deleted; blob deletion rechecks fresh references under per-hash lock; missing audio blob report; `mergeSongs` re-points attachments and removes source song safely.
- `src/services/resetService.test.ts`: reset clears `audioAttachments` and `audioTracks`, sweeps available unreferenced hashes under the same lock, and never bypasses the guard with `BlobStore.clear()`. Test deferred physical cleanup when the browser cannot coordinate across contexts, independently of deterministic single-context lock interleaving tests.
- `src/state/appState.test.ts`: hydration/liveQuery exposes audio tracks/attachments signals.
- `src/components/MetadataModal.test.tsx`: attach/list/remove Song & Chart audio, multiple attachments same bytes, invalid file error, immediate detach reactivity.
- `src/views/stage/StageReaderV2.test.tsx` + new `StageAudioPanel.test.tsx`: HUD button visibility, no autoplay on open/select, play/pause mocked media, ±15s seek, progress/time update, close, stop/reset on tune change, missing-blob diagnostic, controls `>=52px` (class/test hook check), panel interactions do not turn pages.

### Targeted E2E (Chromium + WebKit)

Add `e2e/reference-audio.spec.ts` using this spec's committed deterministic original ~40-second WAV fixture (`e2e/fixtures/reference-audio-40s.wav`, generated/checked by `e2e/fixtures/generate-reference-audio-fixture.mjs --check` with provenance in `e2e/fixtures/README.md`; do **not** assume Spec 03 supplies it) and the synthetic PDF fixture from Spec 03:

- Attach the 40s WAV to a Song and to a Chart (including attaching same bytes to two targets / dedupe check), reload and verify attachments persist.
- Open Stage Reader, open Reference Audio panel, verify no autoplay, press Play, seek -15s and +15s across the ~40s duration so real time changes are observable (not clamp-only on a tiny clip), verify progress/time readout, Close; navigate to next tune and verify audio is paused/reset.
- Verify missing-blob diagnostic by removing the blob or loading metadata-only bundle.
- Verify Setlist/Compact export UI displays the audio exclusion warning; import metadata-only bundle shows missing audio warning in preview/summary.

Run:

```bash
node e2e/fixtures/generate-reference-audio-fixture.mjs --check
npx vitest run src/model/schemas.test.ts src/storage/audioMigration.test.ts \
  src/services/audioService.test.ts src/services/bundleCompatibility.test.ts \
  src/services/bundleService.test.ts src/services/integrityService.test.ts \
  src/services/resetService.test.ts src/state/appState.test.ts \
  src/components/MetadataModal.test.tsx src/views/stage/StageAudioPanel.test.tsx \
  src/views/stage/StageReaderV2.test.tsx src/components/SetlistExportModal.test.tsx
npm run typecheck
npm run lint
npm test
npm run build
npx playwright test e2e/reference-audio.spec.ts \
  --project=desktop-chromium --project=ipad-portrait --project=ipad-landscape
```

## 8. Documentation updates

When this work lands, update:

- `README.md`: feature list (reference audio import/dedupe, Song/Chart attachments, Stage playback, Setlist/Compact audio exclusion), Local Test Fixtures note/audio fixture provenance (Spec 05-owned ~40s deterministic WAV under `e2e/fixtures/`).
- `docs/GETTING_STARTED.md`: Song/Chart metadata Reference Audio attach/list/remove instructions; Stage Reader controls panel behavior/no autoplay/stop on tune change; Transfer & Backup audio scope rules and warnings; integrity diagnostics mention.
- `PLAN.md`: data model `AudioTrack` (`updatedAt`, `byteSize`, legacy field notes) + `AudioAttachment`; Dexie version 2 migration; bundle `audioAttachments` and scope policies; integrity/orphan cleanup; Phase 2 status/known limitations remove “reference audio not shipped”.
- `docs/USE_CASES.md`: roadmap #5 status/workflow wording and Deliberately Out of Scope audio note if needed (do not edit as part of this spec authoring).
- `e2e/fixtures/README.md` provenance/license/duration/hash notes for this spec's owned ~40s WAV fixture and generator; update Spec 03 fixture manifest only if it indexes all committed `e2e/fixtures/` entries (do not attribute audio fixture ownership to Spec 03).

## 9. Definition of done

- [ ] Content-hash `AudioTrack.id` + blob dedupe preserved; stable `audioAttachments` collection supports multiple Song/Chart attachments; legacy fields migrate without loss via tested Dexie v2 upgrade and legacy bundle normalization.
- [ ] `updatedAt`/`byteSize` are maintained; incoming `byteSize: 0` never overwrites a known nonzero local size; deterministic track merge by id+updatedAt and attachment union by stable id are proven by tests.
- [ ] Every `AudioAttachment` has exactly one target; legacy tracks with both `songId` and `chartId` migrate to two deterministic attachments; Project exports include only in-scope attachments/targets and strip out-of-scope relationships without deleting local data; legacy project-only tracks with zero attachments survive migration/export/repair and are included in matching Project exports.
- [ ] Import validation enforces allowlist, 100 MiB limit, optional duration; same bytes dedupe and attach to multiple targets.
- [ ] Metadata UI attaches/lists/removes tracks; Stage panel has play/pause, ±15s seek, progress, close, `>=52px` targets, no autoplay, and stops/resets on tune change.
- [ ] Full/Project bundle metadata+bytes round-trip; Setlist-scope and Compact packet exclude audio with UI/docs warnings; missing-blob diagnostics appear in bundle preview/import, integrity report, and Stage panel.
- [ ] Orphan cleanup is reference-safe across attachments, shared tracks, and shared blob hashes across all delete/integrity flows; orphan track deletion requires zero attachments AND zero `projectIds`; deletion rechecks fresh references under the per-hash lock immediately before blob deletion; bounded two-pass import writes bytes before metadata commit. Every shared writer holds the same lock through its metadata commit. Legacy-field migration→scoped export→delete/repair and direct/bundle import versus cleanup regressions pass; Spec 09 adds the sync-download race and the same exact legacy-ID assertions.
- [ ] This spec owns a committed deterministic original ~40-second WAV fixture with generator/provenance under `e2e/fixtures/` for real ±15s seek tests.
- [ ] Migration/merge/integrity/component/E2E tests pass on Chromium + WebKit; `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` pass.
- [ ] User/architecture docs are updated.
