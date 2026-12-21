# HipFolio restore architecture investigation

- **Baseline:** `c595888` — investigation on `spec-13/local-diagnostics` in `/tmp/hipfolio-spec13`.
- **Recommendation:** Replace the single-pass restore operation with a **resumable, indexed, per-PDF restore session with isolated staging and transactional metadata publication**.
- **Status:** Archived pre-implementation investigation. Its proposed gates and implementation details are historical; see the [current qualification and rollback runbook](../../qa/resumable-restore-qualification.md).

This report covers the installed iPad Home Screen PWA, Safari 18.7.5 standalone, and the same 1,411,630,515-byte `.gigbundle` containing 474 PDFs. The investigation included nine local diagnostic reports, the application and installed dependency source, recent commits, primary platform sources and a small synthetic fflate experiment. Raw reports and backups are not included. I did not have the backup itself to inspect. All application line references are against `c595888`.

Implementation handoff: [Spec 14 implementation plan and storage recommendations](14-restore-implementation-plan.md).

Related documents: [Project plan](../../../PLAN.md), [Spec 12: cross-platform transfer reliability](./12-cross-platform-transfer-reliability.md), [restore audit handoff](12-restore-audit-handoff.md), [Spec 13: diagnostics](../13-local-crash-and-error-diagnostics.md), [device checklist](../../qa/local-diagnostics-device-checklist.md).

---

## 1. Executive summary

The investigation changes my assessment of the problem in three important ways.

### 1.1 Safari may not be recoverable within the lifetime of the current page

**[WebKit bug 309386 — Recover IndexedDB connections after network process crash without page reload](https://bugs.webkit.org/show_bug.cgi?id=309386)** describes a WebKit failure in which documents and workers retain IndexedDB connection proxies pointing to a dead server connection. Subsequent `indexedDB.open()` calls can fail until the page is reloaded.

The fix landed upstream on March 10, 2026, with a subsequent Safari branch landing. The issue is recorded against Safari 26. I cannot establish that the affected Safari 18.7.5 installation contains this fix.

This is highly relevant to the `6ccb729` report: OPFS recovered and completed extraction, but IndexedDB failed on its first metadata read and failed again when reopened. It does **not** prove that bug caused that particular failure. It does establish that designing around successful in-page reconnection alone is insufficient.

**A page reload must be a supported restore recovery mechanism, not the end of an import attempt.**

### 1.2 The current import is more serialized than we might have feared, but its resource bounds are incomplete

The actual implementation does contain meaningful backpressure. It is not simply launching hundreds of simultaneous PDF writes. However:

- Compressed input is bounded; decompressed output is not strictly bounded.
- The archive reader, fflate decoder, storage writer and metadata commit do not share a recovery coordinator.
- Thousands of storage operations are performed during a large restore.
- The application can continue issuing unrelated IndexedDB operations.
- Existing files are rehashed, but their proofs are not protected by a complete publication protocol.
- Metadata updates are visible incrementally, with no durable operation ledger.
- An IndexedDB failure can invalidate the session even after every PDF has been written.

Two existing P0 correctness findings from the restore audit remain open: protecting good files during restore and making preview and import agree on the archive. Both need to become requirements of the redesign rather than eventual cleanup.

### 1.3 The existing backup format already supports a better restore architecture

HipFolio's current exporter writes a compressed or stored `manifest.json`, PDFs as **uncompressed ZIP STORE entries**, known entry lengths, CRCs, offsets and a central directory.

| Property | Value |
|---|---:|
| Archive size | 1,411,630,515 bytes |
| Embedded blob bytes reported by preview | 1,410,698,511 bytes |
| Difference | 932,004 bytes |
| PDFs | 474 |
| Metadata records in successful import | 11,882 |

The difference between archive size and reported embedded bytes is consistent with the current STORE-based exporter, although it does not establish the method of each entry in this backup.

**We should not need to stream through the entire archive to restore or resume one PDF.** We already have much of the code needed to locate individual entries directly.

### Recommended direction

| Decision | Recommendation |
|---|---|
| ZIP processing | One authoritative validated archive index |
| Execution | One PDF at a time initially |
| I/O | Bounded range reads, bounded output and acknowledged writes |
| Recovery | One coordinated storage recovery controller |
| Durable progress | Verified, immutable per-PDF objects with restore checkpoints |
| Restart | Reload, reselect backup when needed, validate identity, continue |
| Metadata | Staged generation with atomic publication and commit receipt |
| Existing libraries | Preserve existing content and merge semantics |
| Diagnostics | Instrument the real restore path, retaining the current consent model |
| Libraries | Keep Dexie, OPFS, fflate and Preact unless measurements justify replacing a specific component |

I would **not** make the next major implementation package another exception-specific retry mechanism.

---

## 2. Device evidence and likely failure mechanisms

### 2.1 What the reports actually establish

I reviewed the event timelines across all nine available reports.

| Report suffix | Build | Surface | Observed outcome |
|---|---|---|---|
| `de95dae8` | `70d35e3` | Installed | Onboarding restore failed during blob write. |
| `330a308c` | `619e7b3` | Installed | Small PDF sync access handle closed during write. |
| `82907653` | `619e7b3` | Safari tab | Extraction, 29 metadata batches and post-commit completed. |
| `f500b37f` | `6d5a618` | Installed | Large PDF sync handle closed at offset 40,921,385. |
| `c4c847f3` | `912463c` | Installed | OPFS `get-file`: connection lost. |
| `4243f991` | `72d5e67` | Installed | 474 fresh PDF writes, 11,882 records committed, post-commit successful. |
| `04278e73` | `72d5e67` | Installed | OPFS connection lost; fresh lookup found an existing 28,385,130-byte file. |
| `d85ec76c` | `6ccb729` | Installed | OPFS recovery succeeded; all 474 written; metadata read and reopen failed. |
| `bb523214` | `ae8f531` | Installed | No-reset import failed during extraction; exact operation unknown. |

There is still no device outcome for `c595888`. The reported lint, typecheck, 197 focused Vitest tests and 19 production Chromium PWA tests for that candidate do not qualify it on iPad.

#### Successful installed run: `4243f991`

| Phase | Duration or count |
|---|---:|
| Extraction and verification | 37.444 s |
| Metadata commit | 1.895 s |
| Post-commit | 0.373 s |
| Metadata batches confirmed | 29 |

This establishes that the iPad is capable of completing the operation. It does not establish that the result has passed the close/reopen/offline release gate.

#### Recovered OPFS run: `d85ec76c`

```text
 9.748 s   Extraction starts

15.271 s   Recovered OPFS write recorded
           Previous confirmed offset: 11,561,257
           Fresh file size:          11,561,257
           Pending write:            successful
           Persisted digest:         passed

49.466 s   Extraction complete
           474 PDFs written
           0 skipped

49.468 s   Metadata read starts
49.474 s   Metadata read fails
49.475 s   IndexedDB reconnect starts
49.627 s   IndexedDB reconnect fails
49.628 s   Commit phase fails
```

The successful recovery was recorded about **34 seconds before** the metadata failure. An OS-level trace would be required to determine whether both were manifestations of one underlying interruption.

It is plausible that an earlier storage interruption invalidated IndexedDB while OPFS recovered, and that the application did not discover the IndexedDB problem until it needed metadata. It is also possible that there were separate interruptions. No metadata batch started.

#### No-reset run: `bb523214`

```text
Estimated usage:       1,415,620,436 bytes
Reported quota:       38,654,705,664 bytes

Preview:              successful
Preview PDF count:    474

Extraction starts:      6.312 s
Extraction fails:       9.717 s
Elapsed:                3.405 s
```

No blob write or metadata operation was recorded during this attempt. The roughly 1.4 GB usage increase is consistent with the previous extraction leaving substantial useful data in storage. It is not proof that all 474 objects are readable or correct.

A successful preview does **not** mean those existing PDFs were verified. The preview generally skips local lookup for PDFs embedded in the archive.

### 2.2 Ranked assessment

These ranks express engineering priority and confidence, not measured probabilities.

| Rank | Potential mechanism | Assessment |
|---|---|---|
| 1 | WebKit storage connection interruption, potentially affecting multiple APIs | **Strongest evidence.** Native OPFS connection loss and invalidated handles were directly observed. WebKit source supports correlated IndexedDB failures. |
| 2 | Stale storage resources surviving an interruption, potentially for the page lifetime | **Strong source support.** WebKit 309386 makes this especially relevant. Separate directory caches, file snapshots and IDB proxies can behave differently. |
| 3 | High storage operation frequency and resource churn amplifying exposure | **Plausible.** The present restore requires thousands of handle operations, range reads, writes and IPC exchanges. Not established as the initiating cause. |
| 4 | Source-file or OPFS snapshot read failure | **Plausible.** Particularly relevant to the no-reset attempt. Its exact failure site remains unknown. |
| 5 | Memory pressure, WebContent or NetworkProcess resource pressure | **Plausible but unconfirmed.** There are genuine unbounded allocations, but no memory termination evidence from the reports. |
| 6 | Lifecycle suspension or background execution interruption | **Known platform risk.** Several recorded failures occurred while visible without a recorded transition. That weakens it as the sole explanation. |
| 7 | Archive corruption or deterministic input defect | **Lower likelihood for the recurring symptom**, given successful imports of the same backup. Independent ZIP correctness issues still need fixing. |
| 8 | Origin quota exhaustion | **Currently low evidence.** No observed quota rejection and substantial reported quota. Physical disk availability remains a separate question. |

The design should handle the first six without requiring us to identify which one initiated a given failure.

---

## 3. Current architecture audit

### 3.1 Current-state pipeline

```text
                         SELECT BACKUP FILE
                                 │
              ┌──────────────────┼──────────────────┐
              │                  │                  │
          Onboarding          Library           Transfer
              │                  │                  │
              │                  └────────┬─────────┘
              │                           │
              │                    inspectBundle()
              │                     ZIP directory
              │                     Read manifest
              │                     Count entries
              │                     Local presence
              │                           │
              │                    Confirm preview
              │                           │
              └───────────────────────────┘
                                 │
                          importBundle()
                       Write activity guard
                         Screen Wake Lock
                                 │
                       Read first two bytes
                                 │
                  Read ZIP directory/manifest again
                     (advisory buffering hint)
                                 │
                     Stream archive from byte 0
                                 │
                        fflate Unzip.push()
                                 │
                    ┌────────────┴─────────────┐
                    │                          │
               Manifest                 Each blob entry
              Parse + Zod                      │
                    │                   Existing proof
                    │                    OPFS → IDB
                    │                          │
                    │             ┌────────────┴────────────┐
                    │             │                         │
                    │           Valid                  Missing/mismatch
                    │             │                         │
                    │       Drain/skip data          Decode and hash
                    │                                       │
                    │                         ┌─────────────┼───────────┐
                    │                         │             │           │
                    │                      Small PDF     Large PDF     IDB
                    │                       Buffer        Stream    Whole file
                    │                         │             │           │
                    │                         └─────────────┴───────────┘
                    │                                       │
                    │                            Write canonical hash
                    │                                       │
                    └───────────────────┬───────────────────┘
                                        │
                            Read metadata snapshots
                            Up to 9 concurrent reads
                                        │
                             In-memory merge/remap
                                        │
                          Independent 500-row bulkPuts
                                        │
                            Metadata commit reported
                                        │
                          List blobs / availability checks
                                        │
                               Return import result
                                        │
                              UI displays success

       Meanwhile: Dexie live queries, startup hydration, migrations,
          diagnostics, storage estimates and PWA lifecycle activity
```

The most significant structural problem is that the program treats this whole sequence as one operation whose execution state lives primarily in JavaScript memory. Completed PDFs survive. The knowledge of what they mean, which work remains, and how to safely complete publication generally does not.

### 3.2 Selection, preview and onboarding

| Entry point | Current implementation |
|---|---|
| Onboarding | `src/components/OnboardingGuide.tsx:151–191` — directly calls `importBundle(file)` |
| Library | `src/components/ImportModal.tsx:388,970–1010` — preview, confirmation, import |
| Transfer | `src/views/TransferView.tsx:245–303` — preview, confirmation, import |
| Shared files / desktop file handling | `src/App.tsx:111–151` — routes incoming files toward ImportModal |

Onboarding bypasses the explicit preview. This matters because preview and restore do not currently have exactly the same ZIP interpretation. The preview component itself is in `src/components/BundleImportPreview.tsx:123–205`.

Android's share inbox also has a 200 MiB limit (`src/sw.ts:14–16,99–101`). A backup of this size should be directed to the normal picker, not silently treated as an ordinary share-inbox operation.

`inspectBundle()` in `src/services/bundleService.ts:1882–2129` reads the ZIP signature, reads the central directory through `readBundleZipPreview()`, reads and validates the manifest, classifies the bundle and checks local presence for references not embedded in the archive.

`src/services/bundleZipPreview.ts` already implements:

- EOCD discovery: `155–193`.
- ZIP64 location and extra fields: `194–309`.
- Manifest range reads: `311–382`.
- Central-directory indexing with a 2 MiB read window: `385–499`.

This is useful infrastructure. It should be extended rather than discarded.

For a normal Library or Transfer import, the manifest may be processed three times: preview, `preloadBufferingHint()` during import, and full archive extraction. See `bundleService.ts:1957–1975,2283–2295,2320–2329,665–708`.

The second read is advisory. Errors are swallowed so the stream can attempt acceptance independently. This is both unnecessary work and a consistency problem. For example, the directory reader selects a root manifest while the streaming reader accepts nested manifest names too.

### 3.3 Streaming, concurrency and backpressure

#### What is genuinely serialized

`forEachBlobChunk()` in `bundleService.ts:119–163` effectively does:

```ts
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  await onChunk(value);
}
```

For normal application-level scheduling, the next `reader.read()` is not requested until the previous callback finishes. The reader lock is released in `finally`; releasing the lock is not explicit cancellation of the source on error.

The extraction scheduler in `bundleService.ts:424–482,633–660`:

- Splits compressed input into feeds capped at 1 MiB.
- Calls `unzipper.push()` synchronously.
- Collects entry-start tasks.
- Serializes those tasks.
- Awaits the writer promise chain before advancing through subsequent starts.
- Drains pending writes before requesting another feed.

The worker adapter in `src/storage/blobStore.ts:743–812` further serializes writes and waits for each worker response. The worker serializes ownership by hash in `src/storage/opfsWorker.ts:967–1004`.

**I do not see evidence that a normal single restore is concurrently writing hundreds of PDFs.** The latest implementation has deliberately addressed an important class of concurrency problems.

#### What these awaits do not constrain

The critical distinction is that:

```ts
unzipper.push(chunk);
await settleTasks();
```

does not mean:

```ts
await unzipper.produceAtMost(512 * 1024);
```

`push()` executes synchronously. A callback can produce data, allocate buffers and enqueue promise closures before JavaScript returns to the `await`. The same applies to `file.start()`.

The code explicitly copies each inflated chunk before queuing work:

```ts
const chunkCopy = chunk && chunk.byteLength > 0 ? chunk.slice() : null;
enqueueWrite(async () => {
  // consume chunkCopy
});
```

See `bundleService.ts:833–870`. The copy is sometimes necessary for ownership, but the queue does not have its own byte-credit limit.

#### Installed fflate inspection

I inspected `node_modules/fflate/esm/browser.js`, version **0.8.4**.

| Lines | Behavior |
|---|---|
| `217–393` | DEFLATE implementation grows output storage during decoding. |
| `1142–1187` | `Inflate` produces an output slice and invokes `ondata` synchronously. |
| `2392–2417` | `UnzipInflate` wraps the synchronous inflater. |
| `2420–2451` | Asynchronous ZIP inflater implementation. |
| `2486–2615` | ZIP streaming parser; retains compressed data until an entry is started, then pushes it through its decoder. |
| `912–931` | Asynchronous streaming mechanism supports queued-input accounting, not an automatic application-level output budget. |

The synchronous inflater can grow its working buffer, emit a large output slice, then reduce its rolling buffer. The reduction happens **after** the output has been produced.

#### Small experimental result

I ran a read-only Node experiment using the installed fflate version. I compressed 16 MiB of zero-filled synthetic bytes using `deflateSync` and observed the largest `Inflate` output callback for different compressed feed sizes.

| Compressed feed size | Largest inflated callback |
|---:|---:|
| 16,384 bytes | 16,777,216 bytes |
| 1,024 bytes | 1,056,768 bytes |
| 256 bytes | 264,192 bytes |

This demonstrates why compressed input size is not a defensible output-memory limit. It is **not** representative of ordinary scanned PDF compression ratios, nor evidence that this particular backup produced those allocations. The current exporter normally stores PDF bytes without DEFLATE. Nevertheless, the manifest and older compatible archives require bounded decoding.

#### Important nuance about unbounded queues

The current code does not normally accumulate an archive-sized `writeChain` across all successive feeds. The scheduler drains between feeds. The problem is the absence of a sufficiently small, enforced bound on what **one synchronous feed or start** can produce or retain.

There are also independent unbounded paths: manifest accumulation, whole-file fallback, legacy footerless preview, duplicate and malformed archive entries, browser-managed stream buffering and concurrent operations outside the restore scheduler. In particular, the footerless preview at `bundleService.ts:1894–1955` does not start skipped binary entries, allowing fflate to retain skipped input for an entry.

The appropriate fix is a pull-driven pipeline, not simply adding more `await` expressions.

### 3.4 Current resource and operation accounting

These are per normal restore, not absolute origin-wide guarantees.

| Resource | Current behavior | Reference |
|---|---|---|
| Selected backup | One `File`/`Blob` retained through import; not deliberately loaded as one array | `bundleService.ts:2184–2206` |
| Source reads | Normally one outstanding application reader request | `119–163` |
| Source chunk size | Browser-defined with `Blob.stream()`; 2 MiB applies to slice fallback | `74,138–161` |
| Compressed feed | ≤1 MiB | `81,648–660` |
| Decoder starts | Serialized by scheduler; multiple starts can be queued within a feed | `424–482` |
| Inflated callback | No enforced small maximum | `833–855` |
| Small-PDF buffering | ≤1 MiB per applicable PDF, with additional concatenation/copy allocations | `90,758–916` |
| Existing OPFS proof read | ≤512 KiB per slice | `173–325` |
| Worker streaming message | ≤512 KiB per transfer | `blobStore.ts:776–812` |
| Worker one-shot message | Up to the small-PDF cap for this restore path | `bundleService.ts:888–920` |
| Sync handles | Normally one active at a time in this restore worker path | `opfsWorker.ts:595–750` |
| Native writable alternative | Potentially one writable retained across multiple archive reads | `blobStore.ts:887–972` |
| Legacy IDB blob read | Entire requested row | `blobStore.ts:1276–1338` |
| IDB fallback write | Entire decoded PDF plus concatenation and storage cloning | `bundleService.ts:914–953` |
| Manifest | Complete decoded text/object; no independent application byte cap | `bundleZipPreview.ts:357–381` |
| Metadata reads | Up to nine concurrent logical reads | `bundleService.ts:2442–2468` |
| Metadata writes | One awaited bulk operation, up to 500 underlying row requests | `2928–2945` |
| Post-commit OPFS size checks | Up to eight concurrent checks | `blobStore.ts:318–365` |
| Diagnostic report | 256 events, 64 KiB report, 4 KiB checkpoint | `reportSchema.ts:40–47` |

The app does not own or know all browser-side buffering, outstanding IPC messages, filesystem resources or IndexedDB structured-clone memory. These require measurement rather than inference.

Using the reported embedded byte count, `1,410,698,511 / 524,288 ≈ 2,691` full 512 KiB units of data. This is a scale estimate, not an exact count of worker operations:

- Small PDFs can use one-shot writes.
- Streaming chunks are split but not necessarily coalesced to 512 KiB.
- Entry boundaries create partially filled batches.
- Browser stream chunk sizes affect dispatch count.
- Initial and final stream operations introduce additional calls.

For a 46,587,909-byte PDF, even perfectly filled 512 KiB streaming batches require at least 89 data batches. The design should measure and reduce redundant work without assuming that a particular batch count triggers WebKit failure.

### 3.5 Existing-PDF verification and no-reset retry

`proveExistingBlob()` in `bundleService.ts:173–325` uses direct candidate lookup, hashes existing bytes incrementally, checks actual bytes delivered, avoids loading the entire OPFS PDF into RAM, can restart an eligible OPFS proof from zero with a fresh snapshot, and rejects a changed recovery candidate rather than assuming it is safe to replace.

`src/storage/blobStore.ts:561–606,1155–1217` implements the fresh lookup and reader behavior. These `c595888` techniques are worth retaining. However, three structural problems remain.

**A. Incoming size can reject an otherwise valid existing object.** The first proof returns a mismatch immediately when the existing size does not match the incoming expected size (`bundleService.ts:226–231`). That size can originate from archive declarations. The resulting restore path can write to the already-existing canonical hash before verifying that the incoming payload actually matches it. An incorrect archive size is not evidence that a local file is invalid.

**B. Proof is not publication ownership.** Current proof and subsequent mutation are not one coordinated operation. A file could change after proof, or another context could publish a valid object before the importer begins its write or cleanup. Hash locks improve write serialization but do not fully protect the proof-to-publication interval.

**C. Backend precedence is not equivalent to verified content.** `AutoBlobStore.readBlob()` at `blobStore.ts:1474–1483` returns a nonempty OPFS candidate before consulting IndexedDB. If OPFS has a corrupt nonempty file and IndexedDB contains the valid copy, the proven-good copy is not necessarily the copy selected by the application. The new architecture needs an authoritative storage locator, not merely a fixed OPFS-first lookup rule.

**No-reset performance:** the current import can read the entire 1.41 GB archive sequentially, hash approximately 1.41 GB of existing PDF bytes and perform another storage enumeration afterward. Even though duplicate ZIP payloads are not necessarily inflated, their archive bytes are still traversed. A correct indexed approach can avoid reading the PDF payload portion of the archive entirely for verified local duplicates.

### 3.6 OPFS write path

The evolution of the recent commits is sensible:

| Commit | Architectural change |
|---|---|
| `6d5a618` | Reduced vulnerable small-file streaming behavior. |
| `912463c` | Released sync access handles between batches and added hash ownership. |
| `72d5e67` | Added failure-time fresh connection inspection. |
| `6ccb729` | Converted a proven recoverable pre-open case into guarded recovery. |
| `ae8f531` | Added bounded read-only IndexedDB recovery. |
| `c595888` | Added bounded existing-PDF read recovery and more precise diagnostics. |

The important limitation is that these recovery domains still operate independently.

`src/storage/opfsWorker.ts`:

- Acquire origin hash lock and initialize file: `537–580`.
- Obtain file and access handle for a data batch: `595–621`.
- Positioned writes, including short-write handling: `622–675`.
- Flush and close: `676–696`.
- Advance confirmed offset only after success: `692–699`.
- Reopen for final close and flush: `716–750`.
- Abort cleanup: `783–790`.
- One-shot writes: `821–896`.

Normal large-file behavior resembles:

```text
Acquire hash lock
Open → truncate → flush → close

For each batch:
    getFileHandle()
    createSyncAccessHandle()
    write()
    flush()
    close()

Reopen → flush → close
If recovered:
    getFile()
    read and hash stored bytes
Release hash lock
```

This reduces the time an access handle is held. It also increases handle creation, file lookup and flush frequency. Measure that tradeoff rather than automatically choosing indefinitely held handles or ever-smaller write batches.

The existing successful pre-open recovery at `opfsWorker.ts:418–471` reacquires an existing-only target, checks actual EOF against the confirmed offset, opens a fresh handle, prevents late operations from continuing the old write and requires persisted verification for recovered streams. Preserve these safety principles.

The worker can initialize the **canonical** file using `truncate(0)`, and failure cleanup can remove that same path. The same class of problem exists in the native writable alternatives in `blobStore.ts:892–972,1008–1046`. This was the first open P0 in the [legacy restore audit](./12-restore-audit-handoff.md).

**A restore should never truncate or remove an object that it did not create and exclusively own.** That invariant is more important than any particular retry policy.

### 3.7 IndexedDB behavior is more involved than the import summary suggests

#### IndexedDB is also accessed during extraction

On a clean install, OPFS candidate lookup returns absent, `AutoBlobStore.readBlob()` tries IDB fallback and `IdbBlobStore.readBlob()` loads the corresponding row, if any. See `blobStore.ts:1296–1338,1474–1483`.

Consequently, a fresh restore can perform approximately **474 individual IndexedDB candidate lookups** even if every PDF is ultimately stored in OPFS. These are not the metadata phase, but they are IndexedDB activity.

On a clean, exclusively owned restore, establish the relevant legacy IDB key inventory once, then avoid pointless misses. The inventory must be protected against concurrent mutations and must not be mistaken for a content proof.

#### Metadata snapshot

At `bundleService.ts:2442–2468`, there are up to nine concurrent reads: projects, books, PDF files, songs, charts, setlists, audio tracks, annotations and settings. These are conditional `toArray()` calls and a settings lookup in `Promise.all()`. They are not one explicit shared read-only transaction.

1. A read failure invalidates the whole application-level result, but already-started underlying requests are not cancelled by rejecting `Promise.all()`.
2. Concurrent mutations can cause the logical snapshot to represent different points in time.

The recovery wrapper in `src/storage/idbRecovery.ts:67–200` guards same-instance metadata work and bounded reopen attempts, but does not give the entire origin a consistent mutation boundary.

#### In-memory merge

`bundleService.ts:2512–2926` constructs maps and output arrays for existing and incoming metadata. This includes project ID matching, book merging, PDF aliases and calibration preferences, song matching by normalized title, chart matching and remapping, setlist chart and placeholder-song remapping, audio and annotation remapping, and settings preservation.

These are valuable business rules. Extract them into a deterministic merge planner rather than rewriting them casually.

At peak, the application can retain Preact signal arrays containing current library metadata, the incoming parsed manifest, the importer's fresh metadata arrays, maps indexing those arrays, newly merged output objects, Dexie's pending structured clones and reactive query results during publication.

For this archive, 11,882 output records are not inherently unreasonable. The actual heap cost depends on chart lengths, strings, chord data, nested arrays, retained references and browser storage implementation. Measure it before undertaking a streaming JSON or complete metadata-engine rewrite.

#### Current metadata publication is not atomic

At `bundleService.ts:2928–2945`, records are written in independent 500-row chunks. The successful installed run confirmed 29 batches. That reduces transaction size but permits:

```text
Projects committed
Books committed
PDF metadata committed
Songs partially committed
Charts absent
Setlists absent
→ interruption
```

The application has no durable transaction ledger describing how to complete that particular operation.

#### Important Dexie behavior

I inspected `node_modules/dexie/dist/dexie.mjs`, version **4.4.7**.

| Lines | Relevant implementation |
|---|---|
| `1175–1221` | Implicit transaction creation, limited reopen behavior and completion handling |
| `1786–1806` | `bulkPut()` error processing |
| `3023–3030` | Native transaction creation and durability option |
| `3350–3429` | Bulk mutation implementation creates individual IDB requests |
| `4233–4246` | Safari startup readiness workaround |
| `4574–4609` | Unexpected native close handling and open retry logic |
| `4700–4752` | Explicit transaction execution and completion |

A 500-row `bulkPut()` is not one native database request. Dexie creates individual requests inside a transaction.

More importantly, Dexie's own [`bulkPut()` documentation](https://dexie.org/docs/Table/Table.bulkPut()) explicitly warns that **outside an explicit transaction, successful operations can persist even when other operations in the bulk call fail**. The current independent batch pattern cannot treat a rejected bulk promise as proof that no rows in the batch were persisted.

The existing diagnostics are right to distinguish confirmed batches from uncertain outcomes, but the redesign needs to resolve that uncertainty durably.

### 3.8 Hydration, live queries and other concurrent activity

**Startup hydration.** `src/state/appState.ts:479–661` starts an asynchronous legacy migration check, hydrates seven application datasets, attaches seven independent Dexie `liveQuery()` subscriptions, has its own database close/open recovery loop and sets `dbReadySignal` before asynchronous hydration completes. The startup read is in an explicit read transaction (`574–595`). However, migration and hydration are separate activities. Readiness signals and actual availability of all storage resources are not synonymous.

**Reactive reads.** Subscriptions at `appState.ts:503–563` include full-table `toArray()` queries. When import batches mutate those tables, Dexie can invalidate and rerun the corresponding live queries. The precise number depends on invalidation scheduling and browser timing. It is not correct to assume that every batch inevitably triggers a complete live-query read. It is equally incorrect to assume there is no additional traffic. The worst pattern is a growing charts table repeatedly materialized during its own import. The restore should not publish intermediate library state to the normal reactive UI.

**Diagnostics.** The implementation is appropriately separate from library metadata. See `src/diagnostics/reportSchema.ts:40–47`, `src/diagnostics/recorder.ts:282–333,462–498,688–742,1364–1425`, `src/diagnostics/transferTrace.ts:151–189,274–310` and `src/storage/restoreBlobTrace.ts:104–425`. Storage estimates are sampled asynchronously and reused by the transfer trace. The repeating usage value in reports is not proof that browser storage usage remained constant during extraction. Diagnostics are not the leading explanation for the failures. Retain their limits and avoid turning progress instrumentation into additional per-batch storage traffic.

**PWA updates.** `vite.config.ts:33–38` uses prompt-based PWA registration. `src/hooks/usePwaUpdate.ts:89,126,233–318` already guards disruptive reload behavior using application write activity and reader state. This is useful, but `writeActivity` is page-local. It is not an origin-wide restore coordinator.

**Post-commit work.** `bundleService.ts:2960–3018` enumerates stored hashes, potentially performs additional proofs and then announces completion. `blobStore.ts:318–365` permits eight concurrent OPFS size checks during enumeration. This is a relatively substantial extra operation immediately after a storage-heavy import. Some availability decisions use the in-memory proof map, so the enumeration is not equivalent to independent verification that every stored PDF remains readable. The success path also does not await an explicit, coherent application hydration after restore. The screens rely primarily on the existing live-query machinery.

### 3.9 Summary of the current failure boundary

| State | Survives reload? | Safe to rely upon? |
|---|---|---|
| Completed PDF on disk | Usually | Only after appropriate proof |
| Partially written canonical PDF | Possibly | No |
| Valid PDF overwritten during failed restore | Potentially lost | No recovery guarantee |
| In-memory completed-hash map | No | No |
| Current ZIP parser position | No | No |
| Current incremental hash state | No | No |
| Confirmed metadata batches | Yes | Individually, not as a complete library |
| Unknown in-flight metadata batch | Possibly | Must reconcile |
| Diagnostic checkpoint | Sometimes, opt-in | Never as restore authority |
| Durable restore session | Not implemented | — |

---

## 4. Platform and library research

### 4.1 WebKit's storage architecture

The primary-source evidence supports the following simplified model:

```text
┌───────────────────────────────────────────┐
│ WebContent Process                        │
│                                           │
│ Main document                             │
│ ├─ Preact / Dexie                         │
│ ├─ File / Blob readers                    │
│ └─ Dedicated OPFS worker                  │
│                                           │
│ IndexedDB connection objects              │
│ File System connection objects            │
└──────────────────┬────────────────────────┘
                   │ IPC
                   ▼
┌───────────────────────────────────────────┐
│ NetworkProcess / storage infrastructure   │
│                                           │
│ IndexedDB server                          │
│ Filesystem storage management             │
│ Blob-related resource loading             │
│ Other storage and networking services     │
└──────────────────┬────────────────────────┘
                   ▼
            Persistent storage
```

This diagram is architectural, not a claim that every byte read or written crosses the same IPC boundary. [Sync access handles](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemSyncAccessHandle) can operate on locally held file resources, while their lifecycle and capacity management still involve storage infrastructure.

#### Connection interruption

Current upstream [`NetworkProcessConnection.cpp`](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/WebProcess/Network/NetworkProcessConnection.cpp), specifically `NetworkProcessConnection::didClose()`, notifies the WebProcess and the IndexedDB connection when the NetworkProcess connection closes.

Current upstream [`WebFileSystemStorageConnection.cpp`](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/WebProcess/WebCoreSupport/WebFileSystemStorageConnection.cpp), specifically `connectionClosed()`, clears its connection, invalidates registered sync access handles and errors active writable streams. Subsequent operations such as `getFileHandle()` can return `UnknownError` with `Connection is lost` when no connection is available.

Current upstream [`FileSystemSyncAccessHandle.cpp`](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/filesystem/FileSystemSyncAccessHandle.cpp) explicitly returns `InvalidStateError: AccessHandle is closed` when operations are attempted against a closed handle.

Those are close matches to the reports.

**Supported mechanism:** a storage connection interruption can invalidate resources associated with multiple APIs.

**Not established:** that the iPad's NetworkProcess crashed, why it might have crashed, that every recorded failure came from the same event, or which exact upstream implementation was shipped on this device.

#### Why reopening Dexie may not be sufficient

- [WebKit 309386](https://bugs.webkit.org/show_bug.cgi?id=309386)
- [Upstream fix, 309032@main](https://commits.webkit.org/309032@main)
- [Safari branch landing](https://commits.webkit.org/305413.508@safari-7624-branch)

The report describes stale cached IndexedDB proxies affecting both documents and workers. The fix explicitly refreshes those proxies after connection loss.

For HipFolio, recreating a Dexie object is not guaranteed to replace the browser's underlying cached storage connection. A newly created worker is not guaranteed to be an entirely independent storage environment. A controlled reload is a credible necessary fallback. Retrying forever within the same page is a poor design.

Retain the existing bounded reopen behavior, but change what happens after it is exhausted.

#### Other relevant WebKit incidents

- [235579 — installed iOS PWA IndexedDB failure](https://bugs.webkit.org/show_bug.cgi?id=235579): reports repeated internal errors, lost connections and reliance on reload. The original application used localForage, not Dexie.
- [197050 — IndexedDB failures reported by Firestore users](https://bugs.webkit.org/show_bug.cgi?id=197050): older evidence of platform-level lifecycle and storage failures affecting production offline data applications.
- [202705 — IDB transaction no longer active after suspension](https://bugs.webkit.org/show_bug.cgi?id=202705): Firestore engineers described storage transactions failing after process suspension and resumption.

These are historical analogues. They demonstrate classes of failure, not a diagnosis for the exact Safari 18.7.5 build.

### 4.2 File snapshots and provider-backed files

[MDN's `getFile()` documentation](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemFileHandle/getFile) notes that a returned `File` represents the state of the entry when obtained. If the underlying entry changes or disappears, that snapshot may no longer be readable.

WebKit's [`Blob.cpp`](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/fileapi/Blob.cpp) routes `arrayBuffer()` through its blob loading machinery. [`FileReaderLoader.cpp`](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/fileapi/FileReaderLoader.cpp) maps multiple underlying failures to `NotReadableError`, including resource loading failures and certain allocation failures.

```text
NotReadableError ≠ proof of storage disconnect
NotReadableError ≠ proof of corrupt file
NotReadableError ≠ proof of insufficient memory
```

| Resource | Recovery |
|---|---|
| Existing OPFS PDF snapshot | Reacquire existing file and restart proof |
| Restore-owned staged object | Reopen and reconcile persisted state |
| User-selected `.gigbundle` File | Retry a bounded range where appropriate; request reselection if access remains unavailable |
| IndexedDB connection | Reopen and demonstrate an actual transaction succeeds |

The selected backup may be supplied by Files, iCloud Drive or another provider. A successful header read does not prove that all later ranges remain available offline. The UI should recommend making the backup available locally on the iPad before beginning. It should not assume the application can silently reacquire permission after reload.

### 4.3 IndexedDB transactions

References: [Dexie transactions](https://dexie.org/docs/Dexie/Dexie.transaction()), [Dexie bulkPut](https://dexie.org/docs/Table/Table.bulkPut()), [Dexie.waitFor](https://dexie.org/docs/Dexie/Dexie.waitFor()), [MDN transaction completion](https://developer.mozilla.org/en-US/docs/Web/API/IDBTransaction/complete_event), [MDN unexpected database closure](https://developer.mozilla.org/en-US/docs/Web/API/IDBDatabase/close_event), [MDN transaction durability](https://developer.mozilla.org/en-US/docs/Web/API/IDBTransaction/durability).

1. **Never keep an IDB transaction alive while reading PDF bytes.** IndexedDB transaction lifetime is not suitable for long external asynchronous operations. `Dexie.waitFor()` provides a workaround but its own documentation warns that it can issue roughly 1,000 dummy queries while waiting just 100 milliseconds. That is precisely the wrong direction for a restore that may already be stressing storage.
2. **Await transaction completion, not just individual requests.** Every recoverable metadata batch should use an explicit transaction containing both the data mutation and the corresponding durable batch receipt. Only the outer transaction's successful completion establishes application-visible commit.
3. **Completion is not an unlimited physical durability guarantee.** Where supported, strict transaction durability is worth testing for important state transitions and publication receipts. It is a durability hint, not protection against eviction, OS-level filesystem corruption or arbitrary loss of browser storage. Separately validate physical blob existence and integrity.

The installed Dexie implementation already contains limited transaction-creation reopen attempts, a Safari readiness workaround using `indexedDB.databases()` and a 100 ms interval when applicable, handling of unexpected native connection closure, and internal open retries for certain errors.

A HipFolio budget of three reopen attempts does not necessarily mean exactly three native browser requests. Bound **application-level recovery episodes**, track actual Dexie opens, and avoid installing another competing readiness-poll loop.

### 4.4 fflate and ZIP processing

[fflate's streaming documentation](https://github.com/101arrowz/fflate#usage) describes synchronous and worker-backed decoding, the need to start individual ZIP entries, and the performance implications of many files per input chunk.

Switching to `AsyncUnzipInflate` alone can move computation off the main thread and potentially improve responsiveness. It does not inherently bound inflated output, prevent multiple decoders doing work simultaneously, establish storage acknowledgement, provide a durable ZIP resume position, establish archive identity or recover a disconnected IndexedDB connection.

Retain fflate for the parts that need it and remove streaming archive discovery from the main normal-restore path.

### 4.5 Storage persistence, wake locks and lifecycle

[WebKit's storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/) distinguishes origin quota, overall storage quota, storage pressure, eviction and persistent storage. Standalone Home Screen apps can have the same quota policy as browser apps without sharing the same application data store. Persistence is valuable, but it is not a connection reliability guarantee.

[Screen Wake Lock](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API) is useful for discouraging screen sleep. It can be lost or refused, and it cannot guarantee that an application process remains scheduled. Use a wake lock while active and visible, reacquire it when appropriate, and remain correct if the application disappears without receiving any lifecycle callback.

### 4.6 Production patterns and alternatives

**Kiwix JS.** [Kiwix JS](https://github.com/kiwix/kiwix-js-pwa) supports large offline archives. Its [ZIM archive reader](https://github.com/kiwix/kiwix-js/blob/main/www/js/lib/zimfile.js) uses offsets and bounded slice reads to resolve individual directory entries and content. ZIM is not ZIP, and Kiwix does not establish that HipFolio's particular restore will work on iPad. The transferable lesson is to treat large offline archives as **indexed sources of independently accessible content** rather than one disposable sequential stream.

**Firebase Firestore.** The [Firestore IndexedDB implementation](https://github.com/firebase/firebase-js-sdk/blob/main/packages/firestore/src/local/simple_db.ts) groups recovery around transactions, waits for transaction completion and uses bounded retries. Its public WebKit bug reports also demonstrate that mature offline applications using different libraries encounter platform storage interruptions. The relevant lesson is transaction-boundary recovery, not adoption of Firestore's persistence architecture.

| Alternative | Assessment |
|---|---|
| Replace Dexie with native IndexedDB | Does not remove WebKit's underlying storage service. Unjustified as an initial response. |
| Replace Dexie with localForage | No evident advantage; similar failures are documented with localForage. |
| Move all PDFs to IndexedDB | Increases dependence on the storage API already failing and introduces large row-clone costs. |
| Move metadata to SQLite/WASM in OPFS | Potential longer-term option, but still depends on OPFS. Introduces VFS, locking, migration and compatibility complexity. |
| Move restore entirely into a worker | Improves responsiveness and ownership; does not isolate it from storage process failure or page termination. |
| Replace fflate wholesale | Not necessary for current STORE-based exports. Consider a bounded decoder replacement only if fflate cannot meet verified output constraints. |
| Native iPad wrapper | Potential escape hatch if the web platform cannot meet the physical qualification gate, but premature now. |

SQLite's [WASM persistence documentation](https://sqlite.org/wasm/doc/trunk/persistence.md) itself describes different OPFS VFS designs, locking restrictions and Safari-specific compatibility concerns. It is not an obvious reliability shortcut.

---

## 5. Architectural alternatives

The alternatives are not mutually exclusive.

| Architecture | Resource control | Reload recovery | Avoid archive replay | Protect existing library | Complexity |
|---|---|---|---|---|---|
| A. Improve current streaming pipeline | Good with substantial work | Poor | No | Requires separate fixes | Medium |
| B. Per-PDF sessions using sequential ZIP stream | Good | Good for completed PDFs | No, still traverses archive | Good with staging | Medium |
| C. Indexed ZIP plus per-PDF sessions | Excellent | Excellent | Yes | Good with staging | Medium |
| D. Staged metadata generation and atomic publication | Independent of ZIP | Excellent | N/A | Excellent | High |
| **C + D, with bounded execution from A** | **Excellent** | **Excellent** | **Yes** | **Excellent** | **Higher, but divisible into milestones** |

**Why not just improve A?** An improved sequential decoder remains coupled to one long-lived source reader and parser state. After a process restart, it still has to parse from byte zero. Existing-PDF verification may still double much of the I/O. This is an appropriate fallback design for an inherently non-seekable transport. It is not the best use of a selected, seekable ZIP `File`.

**Why not just implement B?** A per-PDF journal is valuable, but with the current streaming ZIP reader, every reload still replays the archive up to the desired entry. That makes the progress checkpoint less useful than it could be.

**Why choose C?** The format already contains the information we need. Existing `.gigbundle` backups do not require regeneration. The expected dominant path becomes:

```text
Read small metadata/index
Locate PDF by offset
Read only its stored byte range
Verify → Write → Checkpoint → Move to next PDF
```

**Why combine it with D?** Physical PDFs and logical library records have different publication requirements. A PDF can be verified independently by content hash. A library containing remapped songs, charts, setlists, projects and annotations cannot generally be published safely one table at a time. Those phases should have different durable progress units.

---

## 6. Proposed target architecture

```text
                   File picker / existing import surfaces
                                   │
                                   ▼
                    ┌─────────────────────────────┐
                    │       RestoreCoordinator    │
                    │ State, ownership, lifecycle │
                    │ budgets, retries, progress  │
                    └──────────────┬──────────────┘
                                   │
                    ┌──────────────▼──────────────┐
                    │      ValidatedArchive       │
                    │ EOCD / ZIP64 / local headers│
                    │ Manifest + entry index      │
                    │ Identity + compatibility    │
                    └──────────────┬──────────────┘
                                   │
                         Preview / confirmation
                                   │
                     Create or resume restore session
                                   │
                 ┌─────────────────▼─────────────────┐
                 │      Persistent RestoreJournal     │
                 │ Session, expected objects, progress│
                 │ Merge plans, receipts, generation  │
                 └─────────────────┬─────────────────┘
                                   │
                       One content hash at a time
                                   │
                   ┌───────────────▼────────────────┐
                   │        Resolve candidate        │
                   │ Legacy OPFS / IDB / staged data │
                   └───────────────┬────────────────┘
                                   │
                      ┌────────────┴────────────┐
                      │                         │
               Verified existing             Needs restore
                      │                         │
                      │                 Indexed source range
                      │                         │
                      │                 Bounded STORE/DEFLATE
                      │                         │
                      │                    SHA + CRC
                      │                         │
                      │                 Owned staging object
                      │                         │
                      │                 Stored byte proof
                      │                         │
                      └────────────┬────────────┘
                                   │
                          Checkpoint verified object
                                   │
                             Repeat until ready
                                   │
                   ┌───────────────▼────────────────┐
                   │       Metadata merge planner    │
                   │ Existing generation + incoming │
                   │ Deterministic remapping        │
                   └───────────────┬────────────────┘
                                   │
                    Write inactive metadata generation
                   Small transactions + batch receipts
                                   │
                       Validate publication readiness
                                   │
                  ┌────────────────▼────────────────┐
                  │ One small atomic IDB transaction │
                  │ Active generation switch         │
                  │ Commit receipt + session state   │
                  └────────────────┬────────────────┘
                                   │
                        Hydrate published generation
                                   │
                       Verify actual reader resolution
                                   │
                            User-visible success

 Any interruption ──► Stop new work ──► Reconcile / reconnect
                              │
                         Not recoverable
                              │
                              ▼
                    Reload / reselect / resume
```

The central concept is **separating completed work from the lifetime of the JavaScript execution that performed it**.

## 7. The archive layer

### 7.1 One authoritative archive index

Extend `bundleZipPreview.ts` into a shared archive reader used by every restore entry point. Representative interface:

```ts
interface ValidatedArchive {
  identity: ArchiveIdentity;
  manifest: PortableBundleV1;
  entries: ReadonlyMap<string, ArchiveEntry>;
  inspection: BundleInspection;
}

interface ArchiveEntry {
  ordinal: number;
  hash: string;
  method: 0 | 8;
  localHeaderOffset: number;
  dataOffset: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  flags: number;
}
```

Pass the same validated object from preview to import when the user confirms the same `File`. Onboarding may keep its direct restore UX, but must execute the same validation internally.

#### Required validation

- One authoritative root manifest. Reject competing root and nested manifests.
- Validate directory and local header agreement, names, methods and relevant flags.
- Validate ranges and offsets using safe integer arithmetic.
- Reject overlaps, truncation, inconsistent descriptors and unexplained competing local records.
- Validate ZIP64 where supported. Reject ambiguous or encrypted required entries.
- Validate manifest CRC and decoded length.
- Validate consumed blob entry CRC, size and SHA-256.
- Canonicalize content hashes consistently across references. `src/model/schemas.ts:50–55,96` currently accepts string identifiers without enforcing the complete content ID contract.
- Reject conflicting duplicate entries. Preserve repeated equivalent entries where compatible, with distinct-hash accounting.

The existing repeat-entry behavior is explicitly tested in `bundleService.test.ts:2231–2299`. Do not accidentally break it with the new index.

#### Existing format compatibility

Current export behavior is visible in `src/services/bundleService.ts:1427–1452` and `src/workers/pdfPackerCore.ts:19–58,132–157,458–505`.

| Format | Proposed handling |
|---|---|
| Current STORE PDFs | Direct range reads |
| DEFLATE PDFs from compatible archives | Independent bounded inflater per entry |
| DEFLATE manifest | Bounded incremental decoding |
| STORE manifest | Direct bounded range reads |
| ZIP64 | Preserve existing supported handling |
| Data descriptors | Resolve using the central directory and validate descriptor boundaries |
| Footerless known-size stream | Build an index by walking local headers and skipping known payload extents |
| Footerless unknown-size descriptor stream | Continue rejecting ambiguous unsupported cases |
| Metadata-only JSON | Existing migration/schema path with new metadata publication behavior |
| Metadata-only Setlist Sync ZIP | Preserve presence-only semantics |
| Compact Gig Packet | Same validated entry reader and existing merge behavior |
| Legacy audio | Preserve existing records and binary content; no new product workflow |

Relevant tests: `bundleZipPreview.test.ts:349–456`, `bundleCompatibility.test.ts:46–951`.

#### Do not confuse a skipped entry with verified archive bytes

If an existing local PDF is proven by SHA-256 and matches the required content hash, skip reading the corresponding archived payload. Describe this as **existing local PDF verified and reused**, not **archived payload verified**. Those are different assertions.

#### Missing referenced PDFs

The current exporter only includes blob entries that were actually available (`bundleService.ts:1436–1445`). Consequently, not every legitimate archive necessarily contains all referenced PDFs, regardless of broad inclusion hints.

1. Required embedded entry missing or invalid — reject.
2. Referenced PDF intentionally not embedded, available locally — reuse.
3. Referenced PDF not embedded and unavailable locally — explicit missing-reference warning consistent with the supported scope.
4. A supposed full offline library with missing PDFs — never label it fully restored and offline-ready.

### 7.2 Backup identity on resume

Filename, file size, modification time and number of PDFs are useful hints, not sufficient identity. Use a versioned identity derived from:

```text
Identity format version
+ Exact backup byte length
+ SHA-256 of authoritative manifest bytes
+ SHA-256 of normalized validated entry descriptors
```

The descriptor digest should cover relevant names, methods, ranges, sizes and CRCs. For footerless compatibility, use the validated local-entry index.

This allows immediate rejection of a different backup without needing to hash the entire 1.41 GB file before every resume. It does not prove that all compressed payload bytes are identical. Every payload actually consumed must still pass its content verification.

A different archive with identical required content and metadata is not harmful if its individually consumed entries pass the required integrity proofs. A changed manifest or incompatible index must not be silently joined to the old session. Do not persist the entire selected `File` in IndexedDB simply to avoid reselection.

---

## 8. Bounded execution and resource ownership

### 8.1 Starting budgets

These are proposed engineering limits for qualification, not measured iPad memory ceilings.

| Resource | Initial limit |
|---|---:|
| Active restore | 1 per origin |
| Active PDF | 1 |
| Active payload decoder | 1 |
| Outstanding source range read | 1 |
| Source STORE range | 512 KiB |
| Pending output awaiting storage acknowledgement | 512 KiB |
| Outstanding worker data message | 1 |
| Active writable sync handle | 1 |
| Existing/staged proof read | 512 KiB |
| Active large-file staged target | 1 |
| Binary data working-set target | Approximately 4–8 MiB, excluding browser internals and metadata |
| ZIP directory read window | 256–512 KiB |
| Manifest decoded size guard | Initially 32 MiB, subject to compatibility measurements |
| Archive entry guard | Initially 20,000, subject to compatibility measurements |
| Metadata batch | ≤250 rows **and** approximately ≤512 KiB encoded data |
| Active metadata write transaction | 1 |
| Routine UI progress rendering | ≤4 updates/second |
| Detailed diagnostic progress persistence | Phase/recovery transitions, not per chunk |

Manifest and entry limits need qualification against the largest supported real and synthetic libraries before becoming permanent compatibility limits.

**Why one PDF at a time?** The successful installed run already achieved extraction throughput in the vicinity of 35–38 MB/s. That is enough to complete a 1.41 GB restore in tens of seconds under favorable conditions. Improving throughput is not the primary problem. Reliability, recoverability and bounded execution are.

Do not introduce adaptive PDF concurrency in the first implementation. It creates additional state and makes failure attribution harder. Later, measure whether 1 MiB sequential staging batches improve reliability or throughput over 512 KiB. Use controlled experiments rather than dynamically switching under uncertain conditions.

### 8.2 Pull-driven data flow

For the dominant STORE path, do not use a callback-driven ZIP parser. Conceptually:

```ts
async function restoreStoredEntry(entry, source, sink, session) {
  const hash = new StreamingSha256();
  const crc = new IncrementalCrc32();

  for (let offset = 0; offset < entry.uncompressedSize; ) {
    session.assertCurrent();
    const length = Math.min(512 * 1024, entry.uncompressedSize - offset);
    const bytes = await source.readExact(entry.dataOffset + offset, length);
    session.assertCurrent();
    hash.update(bytes);
    crc.update(bytes);
    await sink.writeAt(offset, bytes);
    session.assertCurrent();
    offset += length;
  }

  verifyDecodedEntry(entry, hash, crc);
  await sink.seal();
  return await proveStoredObject(sink.objectId, entry.hash);
}
```

The next source read is not issued until the storage sink has acknowledged the previous bytes. This provides true application-level backpressure. There is no need to keep an additional decoded output queue for STORE entries.

#### DEFLATE compatibility

- Keep exactly one inflater active.
- Read archive data in bounded ranges. Feed small compressed subviews into the inflater.
- Do not feed another subview until produced output has been consumed.
- Enforce actual decoded length and overall budgets.
- Abort on a declared size overrun, invalid stream or unexpected trailing data.

The synthetic experiment suggests that 256-byte compressed feed slices are a reasonable starting point for evaluating worst-case expansion with the installed fflate. However, **a post-callback length check alone is not a hard allocation guarantee**. The decoder may already have allocated its output.

Before claiming a strict decoder bound, qualify fflate's internal buffering across pathological valid and malformed inputs. If necessary, use a narrowly scoped, output-limited inflater adapter or a vetted replacement decoder for this path. Do not issue individual browser `File.slice()` reads of 256 bytes. Read a larger bounded source range and feed small in-memory views to the decoder.

#### Small PDFs

The current small-PDF path can prove a small payload before opening a writer. Retain that optimization initially only if the buffer is owned explicitly, does not coexist with unbounded decoder output, its final write goes to an owned staged target and its maximum is included in the total byte budget. A uniform streaming sink is an acceptable simplification if it performs well enough.

### 8.3 Worker ownership

Use a dedicated restore worker or a restore-specific mode of the existing worker. Ideally the worker owns incremental hashing, CRC calculations, entry decoding, OPFS staging operations and stored-byte proof.

The main thread owns the user-selected source and UI, session coordination and lifecycle, IndexedDB journal and metadata publication, and approval and enforcement of storage recovery.

Initially, the main thread can read bounded `File.slice()` ranges and transfer one acknowledged buffer at a time to the worker. That avoids relying on whether a provider-backed selected `File` can reliably be cloned and used directly by the worker. Worker-side source reading can be evaluated later.

1. Restore worker messages include a session execution epoch and object-attempt ID.
2. One outstanding mutable worker command.
3. Never assume a transferred `ArrayBuffer` remains usable by the sender.
4. Do not hold an OPFS write handle while waiting for further archive data.
5. Close or retire every writer on interruption.
6. A late worker response cannot update current progress.
7. A retired worker cannot publish an object.
8. An unresolved native operation cannot be made safe merely by timing out its JavaScript promise.

---

## 9. Durable blob storage and integrity

### 9.1 Stop writing directly to the canonical hash during restore

Instead of `blobs/<hash>` being both the published logical object and the current write target, introduce an isolated physical object namespace. For example:

```text
blobs/                         Existing legacy files
    <sha256>
objects/
    <random-opaque-object-id>
restore/
    ... optional temporary assets ...
```

The new physical filenames do not have to be content hashes. The **logical identity remains SHA-256**. An IndexedDB catalog can associate a logical hash with the particular verified physical object.

```ts
interface BlobLocation {
  hash: string;
  backend: 'opfs' | 'idb';
  objectId: string;
  byteSize: number;
  formatVersion: number;
}
```

A library may initially contain `Hash A → legacy OPFS path`, `Hash B → legacy IndexedDB row` and `Hash C → newly verified OPFS object`. The storage adapter hides that distinction from the rest of HipFolio.

#### Why use indirection?

It avoids requiring atomic OPFS rename support on every target browser, overwriting a valid canonical object, copying the restored library a second time, in-memory reconstruction to publish a staged file, or treating an interrupted physical write as automatically visible.

An object is written once to an isolated target. Once verified, its locator can be published through IndexedDB. **Staging does not require storing two complete 1.41 GB libraries.**

Expected clean restore storage is approximately:

```text
Required final PDF bytes
+ metadata
+ small restore journal
+ one incomplete object
+ temporary browser/filesystem overhead
```

Additional temporary object copies are possible during recovery and must be bounded through garbage collection.

#### Preserve zero-duplicate behavior

For each required hash:

1. Resolve published and legacy candidates.
2. Prove existing content.
3. If valid, reuse it.
4. Otherwise create an operation-owned object.
5. Verify its bytes.
6. Recheck under the publication lock.
7. If another valid object won the race, adopt that object and discard only our own redundant object.

Temporary duplication during staging is acceptable only when necessary. Persistent duplicate objects should not accumulate.

### 9.2 Required object lifecycle

```text
Expected
   │
   ▼
Candidate lookup
   │
   ├── Proven existing ───────────────────┐
   │                                      │
   └── Missing / conclusively corrupt     │
               │                          │
               ▼                          │
           Allocated                      │
               │                          │
            Writing                       │
               │                          │
              Sealed                      │
               │                          │
        Stored digest proof               │
               │                          │
               ▼                          ▼
                  Verified object
                         │
                  Durable checkpoint
                         │
                 Eligible for publication
                         │
                     Published
```

The following are deliberately not equivalent: file exists, file has correct size, worker acknowledged write, source digest passed, stored digest passed, object checkpoint committed, library publication committed and library is readable. Represent these states explicitly.

#### Stored digest verification

The current implementation performs persisted digest proof on recovered streams. For the redesigned first version, require **persisted verification of every newly staged PDF**, not just recovered ones.

That adds another sequential read of the restored binary content: for this archive, approximately 1.41 GB of additional local reads in a clean restore. This has a real performance and reliability cost. It is justified initially because the restore is the primary onboarding workflow, the devices have shown actual filesystem interruptions, the new architecture depends on verified immutable objects and we must distinguish a correct source hash from successfully persisted bytes.

Measure this cost carefully. A future optimization can relax redundant proof only if storage behavior and correctness guarantees justify it.

#### Existing candidate rules

| Candidate result | Action |
|---|---|
| Correct SHA and legitimate size | Reuse |
| Correct SHA but contradictory incoming size | Reject inconsistent archive declaration; preserve local object |
| Confirmed wrong SHA | Check all eligible alternative storage locations; stage a replacement if necessary |
| Empty file | Not a valid object |
| Read denied or connection lost | Recover or pause; do not overwrite |
| Candidate disappears during recovery | Reconcile concurrent activity; fail closed when ownership is uncertain |
| Valid IDB copy masked by bad OPFS copy | Select the verified IDB locator consistently |

A read exception is not a content-mismatch result.

### 9.3 Durable checkpoints

The initial durable unit should be **one fully verified PDF**. Do not begin by serializing incremental SHA internals or DEFLATE decoder state.

```ts
interface RestoreObjectCheckpoint {
  sessionId: string;
  hash: string;
  expectedBytes: number;
  location: BlobLocation;
  disposition: 'written' | 'reused';
  state: 'verified';
  verificationVersion: number;
  objectGeneration: string;
}
```

The preparation of an operation-owned target must also be recoverable, so allocate or register the attempt before mutating its physical target. If an interruption happens during a PDF, the initial implementation may restart that one PDF. It should not restart the other 473.

#### Checkpoint cost

474 small checkpoint transactions are not free. However, the present clean import can already perform hundreds of individual IDB miss lookups. Removing those misses helps offset the journal cost.

A per-PDF transaction is a defensible starting point: easy to reason about, small, independently testable, produces visible durable progress and limits ambiguous work to one object.

If measurements show that 474 checkpoints cause material pressure, group a small number of verified objects into a receipt, for example up to four objects or a bounded byte/time threshold. Uncheckpointed objects must remain discoverable and subject to full proof after restart. Do not batch so much that losing one checkpoint implies repeating a large part of the backup.

### 9.4 Resume cannot blindly trust a checkpoint

A checkpoint is durable evidence about something that was verified previously. It does not guarantee that the current physical object still exists or is unchanged.

1. Validate the selected archive identity when a source is required.
2. Reconcile operation ownership.
3. Check that previously recorded locators still refer to the expected object generation.
4. Obtain fresh filesystem access.
5. Re-prove objects whose integrity cannot be established from the immutable-object lifecycle.
6. Reacquire missing objects from the backup.
7. Resume unfinished work before unnecessarily repeating already-completed verification.

For the initial conservative implementation, rehash completed objects after an unclean process restart before allowing final publication. Do it incrementally, without rereading their corresponding archive payloads.

A later optimization is to rely on immutable, uniquely owned sealed objects with unchanged identity and verified journal receipts, while still rechecking availability and re-proving ambiguous cases. This requires an enforceable immutability contract throughout the application. The first version should favor integrity over fastest possible resume.

#### Avoiding progress starvation

On restart, process unfinished objects before sweeping previously verified objects again. Otherwise, an interruption repeatedly occurring during a verification pass could prevent the restore from ever reaching new PDFs.

The initial design makes progress when the platform eventually permits completion of individual units and a final verification/publication window. It does not promise success if the platform fails every attempt to read or write the same PDF.

#### Future partial-PDF resume

For especially large STORE entries, add block checkpoints later if necessary:

```text
Every 8 MiB:
    Flush and close owned target
    Record confirmed prefix length
    Record block digest
    Persist checkpoint
```

On restart, verify the stored prefix, reconstruct the incremental digest from confirmed bytes, seek to the corresponding archive offset and continue writing. For DEFLATE entries, restarting that individual compressed entry is preferable initially.

This is useful if real-world fakebooks become hundreds of megabytes or if repeated device reports show that even one PDF cannot reliably complete between interruptions. It should not block the first per-PDF design.

---

## 10. Coordinated storage recovery

### 10.1 A single recovery owner

> A storage interruption stops the restore pipeline before any part of it independently decides to resume.

The current architecture has separate budgets for snapshot lookup recovery, existing-PDF proof recovery, worker positioned-write recovery, stored-stream proof, metadata snapshot recovery and hydration reconnect.

In particular, `src/storage/storageRecovery.ts:1–66` allows one 1-second reacquisition per applicable budget; `bundleService.ts:75,307–325` allows a 15-second whole-proof restart; `opfsWorker.ts:180,222–247` allows a 60-second stored proof; `idbRecovery.ts:4–5,113–200` uses 250 ms, 1 s and 3 s backoffs under a shared 10-second recovery deadline. Healthy initial reads are not covered by that recovery deadline.

These are individually defensible, but they must no longer recursively multiply. Introduce a `StorageRecoveryCoordinator` covering the restore session. It can call established safe recovery primitives, but they receive their permission and remaining budget from the coordinator.

```text
Failure observed
      │
      ▼
Stop source production
Stop new decoder input
Stop new storage commands
Suspend application database activity
      │
      ▼
Classify operation and ownership
Fence current execution epoch
      │
      ▼
Dispose invalid snapshots and handles
Settle or retire pending worker operations
Invalidate relevant storage caches
      │
      ▼
Bounded backoff
      │
      ▼
Demonstrate actual storage readiness
      │
      ├── Ready ──► Reconcile ambiguous outcomes
      │                   │
      │                   ▼
      │              Resume safe unit
      │
      └── Still unavailable ──► Pause / reload / resume
```

#### What counts as readiness?

Not `db.isOpen()`, successful JavaScript object construction, fresh `getDirectory()` alone, a successful storage estimate or merely waiting three seconds.

| Resource | Readiness requirement |
|---|---|
| IndexedDB | Fresh or rejoined connection and a completed real transaction reading the restore control/receipt state |
| OPFS | Fresh root and required directory, plus successful access to the actual staged or candidate target |
| Selected archive | Successful exact read of the next necessary range, or reselection |
| Worker | Current epoch, operational message channel, no prior ambiguous ownership |
| Publication | Confirmed session, library revision and ownership state |

A shared-storage interruption should invalidate assumptions about both OPFS and IndexedDB. This does not mean issuing extensive independent health scans. Use the actual work required to resume as the readiness test. If all PDFs have been extracted and only metadata remains, reopening arbitrary filesystem targets is unnecessary unless a pending proof or reconciliation requires it.

### 10.2 Proposed initial retry budgets

These are initial tuning values.

| Policy | Initial value |
|---|---|
| Application recovery attempts per episode | 3 |
| Backoff sequence | 500 ms, 1.5 s, 4 s |
| Jitter | ±20% |
| Shared recovery deadline | 20 seconds |
| Individual readiness operation | Up to 5 seconds, within remaining deadline |
| Normal worker/source/storage no-progress watchdog | 15 seconds |
| Metadata batch no-progress watchdog | 10 seconds |
| Proof progress watchdog | 15 seconds without progress, rather than 15 seconds for an entire large PDF |
| Same-object automatic recovery episodes | Maximum 2 before explicit pause |
| Foreground total recovery episodes | Initially 8 |
| Total automatic recovery waiting | Initially 60 seconds per foreground execution |
| Automatic reload | None initially; offer explicit one-tap restart |

These limits distinguish healthy slow processing from a stalled operation. A large proof that continues reading successfully should not fail merely because its total duration exceeded a fixed small deadline. Any new user-initiated execution receives a new bounded foreground budget, but repeated failures of the same object should remain visible in the session state. There is no endless automatic retry loop.

| Failure | Automatic action |
|---|---|
| Recognized OPFS connection loss before handle opens | Reacquire and reconcile existing staged target; continue only if safe |
| Closed access handle during write | Treat append outcome as uncertain; reconcile owned object, otherwise restart PDF |
| OPFS `NotReadableError` during existing proof | Fresh snapshot and whole-proof restart |
| Selected archive range becomes unreadable | Limited fresh range attempt, then ask for reselection |
| Recognized IndexedDB disconnect | Stop pipeline, reconnect, inspect receipts |
| Confirmed IDB transaction abort | Retry complete idempotent transaction within budget |
| IDB transaction outcome unknown | Read receipt first; never blindly replay |
| Worker crash or silent worker | Retire worker epoch; reconcile owned object |
| Lock acquisition stalled | Abort waiting request where supported; pause if ownership cannot be established |
| Quota exceeded | Stop automatic retries; explain space requirement |
| Permission denied | Prompt user intervention |
| CRC, SHA, invalid ZIP structure or schema error | Terminal for that input; do not retry as a storage interruption |
| Generic unknown storage error | Preserve evidence and pause rather than repeatedly guessing |

The successful existing OPFS pre-open recovery should remain available, but it must consume the same recovery allocation as the rest of the pipeline.

### 10.3 Timeout does not mean cancellation

A JavaScript timeout using `Promise.race()` stops waiting. It does not necessarily stop a native IndexedDB open, filesystem operation, worker command, pending transaction or queued lock acquisition. The current implementation already recognizes part of this in `db.ts:86–123` and `idbRecovery.ts:67–109`. Make it a general rule.

```ts
interface OperationToken {
  sessionId: string;
  executionEpoch: number;
  objectAttemptId?: string;
  requestId: number;
}
```

After any relevant `await`, check `token.assertCurrent()`. Late results can close their own handle, release their own resources or be observed for cleanup. They cannot update the active session, publish a file, remove someone else's object, start another recovery cycle or announce success.

For IndexedDB, token checks alone are insufficient. A native transaction may commit without JavaScript seeing the completion event. Its effects must be fenced with durable session ownership and receipts inside the transaction itself.

If safe ownership cannot be established in the current page, stop and recover through a new page execution. Keep non-cancellable native opens tracked through actual settlement; do not schedule competing opens to compensate for a timeout.

---

## 11. Restore state machine

Distinguish durable session state from transient execution state.

### 11.1 Durable states

```text
PREPARED
   │
   ▼
RESTORING_OBJECTS
   │
   ▼
OBJECTS_READY
   │
   ▼
STAGING_METADATA
   │
   ▼
READY_TO_PUBLISH
   │
   ▼
PUBLISHED
   │
   ▼
COMPLETE
```

Additional durable outcomes: `PAUSED`, `CANCELLED`, `REJECTED`. A persisted `PAUSED` state is desirable but cannot be required for safety. When storage fails or the process is killed, the previous durable active phase may be all that remains. Preserve the last resumable phase if recording a pause.

### 11.2 Transient execution states

```text
IDLE
  │
SELECTING
  │
VALIDATING_ARCHIVE
  │
CONFIRMING
  │
ACQUIRING_OWNERSHIP
  │
RUNNING ──────────────► QUIESCING
  ▲                          │
  │                          ▼
  │                      RECOVERING
  │                          │
  └────── RECONCILING ◄──────┤
                             │
                  ┌──────────┴───────────┐
                  ▼                      ▼
             NEEDS_SOURCE          NEEDS_RESTART
                  │                      │
                  └──────────┬───────────┘
                             ▼
                         RESUMING
```

User-visible outcomes: `COMPLETE`, `COMPLETE_WITH_MISSING_REFERENCES`, `COMMITTED_REFRESH_PENDING`, `PAUSED`, `CANCELLED`, `INVALID_BACKUP`, `INSUFFICIENT_STORAGE`.

A running restore can be killed without persisting a transition from `RUNNING` to `PAUSED`. On startup, infer resumable work from the active generation, session record, object and batch receipts, current ownership and actual storage contents. Do not depend on observing `pagehide`, a caught exception or a diagnostic checkpoint.

---

## 12. Metadata publication and reconciliation

### 12.1 Requirements

1. Preserve unrelated existing library records.
2. Preserve existing merge behavior.
3. Avoid exposing partially merged tables.
4. Keep transactions short.
5. Resume after interruption between batches.
6. Reconcile transactions whose completion was not observed.
7. Make publication itself atomic.
8. Prevent duplicate publication after reload.

One enormous transaction for all 11,882 records would address some consistency concerns, but would reintroduce the long transaction and native buffering concerns that motivated the current chunking. I do not recommend that as the large-library architecture.

### 12.2 Recommended strategy: two metadata generations

Add an inactive metadata bank in the same IndexedDB database.

```text
Library control:
    activeBank = A
    activeRevision = 42

Bank A:
    Current published library

Bank B:
    Staged merged library
```

The legacy v1 tables can initially act as bank A. A schema upgrade adds bank B and restore infrastructure. A restore builds a complete merged metadata generation in the inactive bank. This includes unrelated local data that must survive the restore. It does not copy PDF bytes.

When bank B is fully prepared:

```text
One small IndexedDB transaction:
    Verify current revision is still 42
    Verify session and publication readiness
    Set activeBank = B
    Set activeRevision = 43
    Add commit receipt
    Mark restore PUBLISHED
Commit
```

Readers now resolve bank B. Later, bank A may be reclaimed or used as the staging bank for another restore, after ensuring there are no remaining readers depending on it. Reset or rebuild the inactive bank before reuse so stale rows cannot leak into a new generation.

#### Why two banks rather than a second Dexie database?

A separate IndexedDB database would complicate atomic coordination with the publication receipt. A single database allows one transaction to switch the active generation, atomic receipt persistence, consistent treatment of storage locators and simpler reset verification.

#### Cost

This temporarily duplicates metadata, not PDFs. For an existing 12,000-record library, that is materially less expensive than duplicating 1.41 GB of content.

It does, however, require careful coordination of all metadata access paths. `HipFolioDb` currently exposes the tables directly (`src/storage/db.ts:124–151`), and many application services reference them directly. This is the largest cross-cutting part of the proposal. Do not bundle it invisibly inside an otherwise small restore patch.

#### Alternative: durable roll-forward journal with a library gate

A lower-migration alternative is to persist the deterministic merge plan in staging tables, set a durable pending-publication gate, prevent all application readers and writers from observing the library, apply idempotent batches to the existing tables with receipts, resume on startup until complete and release the gate only after publication is reconciled.

This avoids reworking table selection throughout the app. Its disadvantage is substantial: after an interruption during publication, an existing library may be unavailable until restore recovery finishes. Safe cancellation or rollback also requires a complete pre-image journal.

**I prefer the two-bank architecture for the final design.** The gated roll-forward approach is acceptable only as an explicitly scoped intermediate architecture with reliable recovery and rollback semantics, not as a claim of atomic publication.

### 12.3 Proposed persistence model

Representative additions to `src/storage/db.ts`:

| Store | Purpose |
|---|---|
| `libraryControl` | Active bank, revision, current restore ownership/fence |
| `restoreSessions` | Restore identity, state, timestamps, compatibility version |
| `restoreObjects` | Expected hashes, physical locators and verified checkpoints |
| `restoreManifest` | Session-owned validated manifest snapshot or bounded metadata pages |
| `restoreBatches` | Deterministic metadata batch receipts |
| `restoreCommits` | Final publication receipts |
| `blobCatalog` / generation-specific locators | Authoritative verified content resolution |
| `blobChunks` | Bounded fallback storage for new large IDB objects |
| Inactive entity tables | Staged metadata generation |

Representative session:

```ts
interface RestoreSession {
  id: string;
  restoreFormatVersion: number;
  archiveIdentity: ArchiveIdentity;
  state:
    | 'prepared'
    | 'restoring-objects'
    | 'objects-ready'
    | 'staging-metadata'
    | 'ready-to-publish'
    | 'published'
    | 'complete'
    | 'paused'
    | 'cancelled'
    | 'rejected';
  baseRevision: number;
  targetBank: 'A' | 'B';
  executionEpoch: number;
  mergePlanVersion: number;
  expectedObjectCount: number;
  expectedObjectBytes: number;
  createdAt: number;
  updatedAt: number;
}
```

All newly persisted records should have canonical Zod schemas and validated write boundaries, following the project's established conventions. The restore journal is operational state, not optional diagnostics. It works when diagnostics are disabled and is not exported as library content.

The manifest snapshot contains user content, so it must remain local, be excluded from diagnostics and be removed when no longer necessary.

**Why persist the manifest?** If all 474 PDFs have already been restored and the application fails during metadata processing, the user should ideally be able to complete the restore after reload **without selecting the backup again**. Persisting the relatively small accepted metadata is valuable for exactly the failure observed in `6ccb729`. If any required binary is missing or no longer verifiable, request the backup at that point.

### 12.4 Metadata batches and receipts

Every batch should have a deterministic identity:

```ts
interface RestoreBatchReceipt {
  sessionId: string;
  planVersion: number;
  targetBank: 'A' | 'B';
  table: string;
  batchOrdinal: number;
  rowCount: number;
  batchDigest: string;
}
```

Prepare the batch and digest outside the transaction. Conceptual execution:

```ts
async function applyMetadataBatch(batch) {
  const receipt = createReceipt(batch);

  await db.transaction(
    'rw',
    [batch.targetTable, db.restoreBatches, db.libraryControl],
    async () => {
      await assertSessionOwnsTargetBank(batch.sessionId);
      const existing = await db.restoreBatches.get(receiptKey(receipt));
      if (existing) {
        assertSameReceipt(existing, receipt);
        return;
      }
      await batch.targetTable.bulkPut(batch.rows);
      await db.restoreBatches.add(receipt);
    },
  );
}
```

Do not catch and suppress `bulkPut()` errors inside the transaction. If completion becomes uncertain:

```text
Reconnect
   │
Read durable receipt
   │
   ├── Matching receipt exists → batch committed; continue
   ├── Receipt absent → verify previous transaction is resolved;
   │                    reapply idempotent batch if still current
   └── Conflicting or unreadable receipt → stop and reconcile
```

The receipt and target rows must be in the same transaction. Otherwise the journal can claim progress that never occurred.

#### Merge planning

Extract the existing logic in `bundleService.ts:2512–2926` into a pure or deterministic planner. Preserve stable entity IDs, song deduplication, chart remapping, project memberships, alias unions, calibration precedence, setlist references and placeholders, legacy audio and annotations, and recipient settings.

Use a stable ordered plan and a versioned set of merge rules. Capture the source generation and revision. If the user edits the library while a restore is paused, the blob checkpoints remain useful, but the metadata plan must be regenerated against the new revision. The inactive bank cannot be published on the basis of a stale merge snapshot. Every ordinary library mutation must participate in revision maintenance.

#### Initial metadata memory strategy

Avoid loading all nine tables concurrently. Read prerequisite tables in dependency order, use indexed matching where the current database schema supports it, page large tables, retain only the necessary remap and comparison structures, release obsolete input arrays as the planner advances, and stage output in bounded batches.

Do not promise fully constant metadata memory: normalized-title matching and chart identity remapping inherently require indexes that grow with library size. Measure the actual cost before designing a more elaborate on-disk merge index.

### 12.5 Publication receipt

The final publication transaction should look conceptually like:

```ts
async function publishRestore(session) {
  await db.transaction(
    'rw',
    [db.libraryControl, db.restoreSessions, db.restoreCommits, db.restoreBatches],
    async () => {
      const control = await db.libraryControl.get('library');
      const previous = await db.restoreCommits.get(session.id);
      if (previous) {
        assertMatchingCommit(previous, session);
        return;
      }
      assertCurrentOwner(control, session);
      assertBaseRevision(control, session.baseRevision);
      await assertAllRequiredReceiptsPresent(session);
      await db.libraryControl.put({
        ...control,
        activeBank: session.targetBank,
        revision: control.revision + 1,
      });
      await db.restoreCommits.add(makeCommitReceipt(session));
      await db.restoreSessions.update(session.id, { state: 'published' });
    },
  );
}
```

The completed staging plan must ensure all metadata and required locator records already exist in the target generation. The publication transaction should only perform bounded control and receipt validation, not a full content scan.

If the connection disappears during publication, the first recovery question is **does the durable commit receipt identify this session and the published generation?** Not **should we run import again?** A subsequent legitimate library revision must not cause replay of an already-receipted import.

#### No shared OPFS/IDB transaction exists

We cannot atomically commit filesystem contents with IndexedDB. The correct ordering is:

1. Write isolated physical object.
2. Verify persisted object.
3. Commit durable locator/checkpoint.
4. Build all referencing metadata privately.
5. Atomically publish those references.
6. Reconcile and verify readability.
7. Reclaim obsolete objects only after safe reference analysis.

An interruption may leave an unreferenced physical object. That is acceptable. An interruption must not intentionally publish references to an unverified or partial object. External eviction or corruption remains possible even after correct publication. No browser architecture can eliminate that risk. The reader must handle a subsequently missing file explicitly.

---

## 13. Coordination with the rest of the application

### 13.1 Origin-wide mutation ownership

Use the [Web Locks API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) where available to coordinate across tabs and workers. Introduce a logical library mutation lock.

```text
Library ownership
    └── Hash ownership
            └── Physical target operation
                    └── Short receipt transaction, when required
```

Avoid acquiring a library lock while already holding a subordinate hash lock. The current `src/storage/opfsLocks.ts` can supply part of this implementation. Never let both the coordinator and its worker request the same exclusive hash lock for the same operation.

The lock must coordinate restore, other imports, PDF replacement and deletion, Project Book synchronization, relinking, reset, cleanup/garbage collection and startup migrations.

A long-running restore can hold exclusive mutation ownership while permitting appropriate reads of the already-published generation. When paused, release ownership. On resumption, check whether the library revision changed.

A durable fencing token is still useful, particularly for late worker results and cross-context publication. A Web Lock alone is not a complete recovery journal. When Web Locks are unavailable, use a carefully designed IndexedDB ownership/fencing mechanism for operations it can protect. If safe exclusive filesystem ownership cannot be demonstrated, do not silently run the unsafe path.

### 13.2 Hydration and live queries

Introduce a restore-aware application state controller. At restore start:

1. Finish or safely quiesce startup migration.
2. Ensure initial hydration and restore recovery do not own competing reconnect loops.
3. Suspend unnecessary live query subscriptions.
4. Preserve currently displayed metadata signals from the active generation.
5. Prevent normal application mutations during active restore.

With a separate inactive metadata bank, staging mutations should not cause active-bank queries to invalidate. After publication:

1. Resolve the active generation.
2. Hydrate it through one coherent read transaction.
3. Apply Preact signals in one batch.
4. Invalidate relevant PDF document/page caches and stale blob locators.
5. Reattach live queries for the new generation.
6. Verify that reader resolution works through the normal application storage adapter.

The Stage reader already resolves through `blobStore.getBlob()` / `get()` in `src/views/stage/StagePagedViewport.tsx:230–231,304–305` and `src/views/stage/StageRibbonViewport.tsx:173–174,681–682`. The new locator catalog needs to work through those ordinary application paths, not just through a special restore verification method.

### 13.3 Service worker updates

Keep prompt-based updates. While restore is active:

- Do not allow a user-triggered update reload without a safe pause.
- Avoid nonessential explicit update checks during recovery.
- Do not delegate the restore to the service worker.
- Ensure the restore recovery UI and worker are precached.
- Make journal versions forward-compatible or explicitly detectable after a version change.

A new application version encountering an unsupported old restore plan must not reinterpret and publish it blindly.

## 14. IndexedDB blob fallback

The existing policy should remain: **prefer OPFS, with IndexedDB fallback when OPFS is unavailable.** But the implementation needs tightening.

### 14.1 Capability selection

`isOpfsSupported()` in `blobStore.ts:490–519` currently attempts a native writable probe and may otherwise conclude that worker support is sufficient. It does not necessarily establish that the actual worker-backed route can acquire the required locking primitive, create a sync access handle, write and flush, close and reopen, and read the result.

Initialize the actual selected sink using an operation-owned target, with a bounded capability check incorporated into the restore operation. This is not a separate diagnostic scan.

If OPFS is genuinely unsupported, use IDB. If OPFS was operational and then suffers a transient disconnect, do **not** automatically interpret that as permission to silently move the rest of the restore to IndexedDB. A temporary outage is different from an unsupported backend.

### 14.2 Chunked IDB objects

The current fallback can require an entire decoded PDF in RAM. For new restores, use chunked objects:

```ts
interface IdbBlobChunk {
  objectId: string;
  ordinal: number;
  bytes: Uint8Array;
}
```

Initial chunk size: 512 KiB. Use short explicit transactions and a completion record. An incomplete chunk collection is not a published blob. The adapter should support bounded proof reads without assembling the whole object.

Legacy single-row IDB blobs remain readable. Their initial load may still require Dexie to materialize one entire existing row; document that exception honestly. A large new IDB-backed restore must either have this bounded sink or explicitly reject unsupported object sizes before beginning. Silently falling back to unbounded arrays is not acceptable.

---

## 15. Failure-mode matrix

| Interruption point | Durable state | Recovery behavior | User-visible outcome |
|---|---|---|---|
| File selection cancelled | None | No work | Return to picker |
| Header or directory unreadable | No library mutation | Reacquire selected source or reselect | Choose backup again |
| Invalid archive structure | No library mutation | Reject | Explain invalid backup |
| Wrong backup selected for resume | Previous session preserved | Reject identity mismatch | Select original backup or start separate restore |
| Manifest validated, process killed | Prepared session if checkpoint completed | Reload session and reconstruct plan | Continue restore |
| Existing OPFS lookup disconnect | Existing object untouched | Fresh existing-only lookup | Brief recovery |
| Existing PDF proof interrupted | Prior verified objects preserved | Reacquire snapshot and restart current proof | Continue checking |
| Existing object wrong digest | No destructive replacement | Check alternate location or stage replacement | Repair from backup when safe |
| Valid local PDF, wrong archive length | Valid local object preserved | Reject contradictory archive | Invalid backup |
| ZIP decoder fails | Existing library untouched | Reject affected entry/archive | Explain invalid payload |
| Source range becomes unavailable | Completed objects preserved | Retry bounded range, then reselect | Choose same backup |
| Process terminates midway through writing PDF | Owned partial object | Reconcile or discard only that attempt | Redo current PDF |
| Pre-open connection loss | Last confirmed staged EOF | Reacquire and verify offset | Automatic continuation |
| Write/flush/close outcome unknown | Target unpublished | Fresh proof; adopt only if conclusively complete, otherwise redo | Automatic recovery or pause |
| Worker response lost | Object status uncertain | Retire worker, reconcile actual target | Automatic recovery or pause |
| Stored digest mismatch | Object unpublished | Reject object and re-read source within safe policy | Retry current object or report corruption |
| PDF completed, checkpoint transaction lost | Verified physical object may exist | Read receipt, then re-prove orphan if necessary | Continue without rewriting valid file |
| IndexedDB becomes unavailable during extraction | Previous checkpoints remain | Coordinated recovery, then restart page if needed | Saved progress; reopen to continue |
| All PDFs staged, metadata snapshot fails | Objects and manifest preserved | Recover metadata phase only | Finish organizing library |
| Metadata batch aborted | No matching receipt | Reapply complete deterministic batch | Continue |
| Metadata batch commit ambiguous | Receipt or no receipt | Reconcile before replay | Continue when resolved |
| Process killed between metadata batches | Inactive generation partially built | Continue remaining batches | Published library unchanged |
| Library edited during paused restore | New active revision | Invalidate merge plan, preserve blob work | Recalculate merge |
| Final publication acknowledgement lost | Receipt and active generation authoritative | Read receipt; never duplicate committed restore | Finish refresh |
| Post-publication hydration fails | Published library remains committed | Retry hydration only | Library saved; reopen to finish loading |
| Quota exceeded | Existing library and verified progress preserved where possible | Stop and request space | Free space, then continue |
| OPFS cleanup denied | Unreferenced object remains | Deferred GC, never interpret as published | No false success from leftover |
| User cancels | Existing generation remains active before publication | Release ownership, remove only owned unreferenced objects | Cancel safely |
| User requests reset | Must obtain exclusive ownership | Cancel/settle restore, clear all banks, catalogs, objects and chunks | Verify actual empty storage |

---

## 16. User experience

The recovery UX should never require the user to understand OPFS, IndexedDB or WebKit. The following are illustrative states; use actual confirmed counts.

### 16.1 Normal onboarding

```text
Restoring your library

218 of 474 PDFs
742 MB of 1.41 GB

[████████████░░░░░░░░░░░░]

Keep HipFolio open while your library is restored.

                         Pause
```

Once the binary phase completes:

```text
All 474 PDFs restored

Organizing 7,287 charts and 4,096 songs…
```

Then:

```text
Library restored

474 PDFs available
7,287 charts
4,096 songs

                     Open Library
```

Distinguish new files from verified reuse when useful. The current onboarding and Library summaries use legacy blob counts (`OnboardingGuide.tsx:171–179`, `ImportModal.tsx:1025–1035`). The redesign should consistently use PDF-specific counts.

### 16.2 Automatic recovery

Short recoveries should not present a modal error.

```text
Reconnecting to local storage…

218 PDFs safely saved.
HipFolio will continue automatically.
```

### 16.3 Page restart required

```text
Your restore is paused

218 of 474 PDFs have been saved.

HipFolio needs to reopen before it can continue.
Your existing library is safe.

                 Reopen and Continue
                      Not Now
```

This should be an explicit action initially. Do not repeatedly reload the PWA automatically. Only state confirmed progress; if storage cannot confirm the count, say that HipFolio will check saved progress when it reopens.

### 16.4 Resume after reopening

```text
Continue restoring your library?

218 PDFs saved
256 remaining

Choose the same backup to continue.

                   Choose Backup
                   Start Over
```

If all required objects and the manifest are already staged:

```text
Your PDFs have been saved.

HipFolio is ready to finish organizing your library.

                   Finish Restore
```

No backup reselection should be necessary in this case unless reconciliation discovers a missing or unverified required object.

### 16.5 Wrong backup

```text
This is a different backup.

Choose the backup you originally used to continue.
Your saved progress has not been changed.
```

### 16.6 Start over

“Start Over” should mean discard or supersede the unfinished restore plan. It should not automatically factory-reset the existing library. Previously verified content-addressed objects may be safely reused by a new session when proven appropriate. Factory reset remains a distinct, explicit operation.

---

## 17. Proposed module boundaries

The current `bundleService.ts` is over 3,000 lines and contains several logically independent workflows. Incrementally extract responsibilities rather than replacing the entire service.

```text
src/services/restore/
    restoreCoordinator.ts
    restoreState.ts
    restoreSession.ts
    restoreRecovery.ts
    restoreProgress.ts

    archive/
        bundleArchive.ts
        bundleZipIndex.ts
        bundleEntryReader.ts
        bundleIdentity.ts
        boundedInflate.ts

    objects/
        restoreObjectResolver.ts
        restoreObjectWriter.ts
        restoreObjectProof.ts

    metadata/
        bundleMergePlan.ts
        restoreMetadataStage.ts
        restorePublication.ts
        restoreReconciliation.ts

src/storage/
    db.ts
    restoreJournal.ts
    blobCatalog.ts
    blobStore.ts
    idbChunkStore.ts
    storageCoordinator.ts
    opfsWorker.ts
    opfsLocks.ts

src/state/
    appState.ts
    restoreState.ts

src/diagnostics/
    reportSchema.ts
    transferTrace.ts
    recorder.ts
```

These are proposed responsibilities, not a requirement to create every file separately.

| Component | Responsibility |
|---|---|
| `bundleService.ts` | Existing public API, export, compatibility routing |
| `bundleArchive.ts` | One validated archive shared between preview and import |
| `bundleEntryReader.ts` | Exact bounded range reads |
| `boundedInflate.ts` | Per-entry decoding and output limits |
| `restoreCoordinator.ts` | State machine, session execution and orchestration |
| `restoreJournal.ts` | Durable session, object, batch and commit receipts |
| `storageCoordinator.ts` | Recovery budget, ownership, epochs and liveness |
| `restoreObjectResolver.ts` | Resolve and prove legacy/published/staged candidates |
| `restoreObjectWriter.ts` | Isolated staging and ownership |
| `blobCatalog.ts` | Normal application resolution by logical SHA-256 |
| `bundleMergePlan.ts` | Extracted deterministic existing merge rules |
| `restoreMetadataStage.ts` | Inactive generation writer |
| `restorePublication.ts` | Atomic publication transaction |
| `restoreReconciliation.ts` | Startup and ambiguous-outcome recovery |
| `appState.ts` | Quiesce, refresh and reattach subscriptions |

### 17.1 Representative coordinator control flow

Conceptual pseudocode, not a proposed source patch:

```ts
async function runRestore(request: RestoreRequest) {
  const ownership = await acquireRestoreOwnership();
  try {
    const session = await loadOrCreateSession(request);
    await quiesceApplicationActivity();
    const existingCommit = await findCommitReceipt(session.id);
    if (existingCommit) {
      return await finishPublishedRestore(existingCommit);
    }

    const archive = await getValidatedSourceIfRequired(request, session);
    for (const object of unfinishedObjectsFirst(session)) {
      await recovery.runUnit({
        kind: 'object',
        session,
        object,
        execute: async (epoch) => {
          const candidate = await resolveVerifiedCandidate(object, epoch);
          const verified = candidate ??
            await stageAndProveArchiveEntry(archive, object, epoch);
          await checkpointVerifiedObject(session, object, verified);
        },
        reconcile: async () => reconcileObjectState(session, object),
      });
    }

    await reconcileRequiredObjects(session);
    const plan = await getOrRebuildMetadataPlan(session);
    for (const batch of plan.unconfirmedBatches()) {
      await applyAndReconcileBatch(session, batch);
    }

    await verifyPublicationReadiness(session);
    const receipt = await publishOrReconcile(session);
    return await finishPublishedRestore(receipt);
  } finally {
    await releaseOwnedResources();
    await restoreApplicationActivity();
    await ownership.release();
  }
}
```

The essential property is that the state machine can be reconstructed from storage at any point. Its correctness does not depend on the `finally` block running after a hard termination. Production cleanup must independently release resources even when an earlier cleanup step fails.

---

## 18. Instrumentation on the actual import path

Prioritize real restore improvements over standalone diagnostic scans. The next device run should provide a more resilient import **and** enough evidence to determine what happened.

Preserve version-1 diagnostic compatibility where additive fields permit it, explicit consent, existing two-tap onboarding consent, bounded OPFS failure disclosure, manual review and sharing, no uploads, 24-hour expiration and existing report/checkpoint size limits. Do not merge restore operational state into diagnostic reporting.

### 18.1 Additional measurements

Collect inexpensive counters during actual work.

| Area | Measurements |
|---|---|
| Archive | Source range count, bytes, duration, entry method counts, current ordinal, failure offset |
| Decoder | Maximum compressed feed, maximum emitted output, maximum queued output, total decoded bytes |
| Worker | Request count, acknowledgements, maximum pending requests, generation changes, stalled commands |
| OPFS | Handle opens, failures, flushes, closes, maximum handle age, batch-size distribution |
| Proof | Existing bytes verified, staged bytes verified, proof restart counts |
| IndexedDB | Candidate lookups, journal transactions, metadata reads, rows/bytes per batch, reconnects |
| Recovery | Recovery episode, cause class, attempt, readiness result, wait time, reconciliation outcome |
| Session | Objects confirmed, remaining, resumed, repeated, uncheckpointed |
| Publication | Target generation state, confirmed batches, ambiguous outcome, receipt resolution |
| App activity | Hydration state, reactive query counts, visibility changes, UI event-loop delay |

Accumulate counters in memory. Emit summaries at meaningful phase boundaries. Persist checkpoints at recovery and major state changes. Preserve the specific failure event over generic wrappers. Avoid recording a separate event for each of 474 successful objects.

Do not add raw archive identities, persistent session IDs, content hashes, filenames outside the existing disclosure or database keys to exported diagnostics. Use report-local ordinals and counters.

**Useful operational progress is not diagnostics.** The restore journal must always work, including when diagnostics are disabled, expired, manually cleared or unable to persist. Disabling diagnostics must never discard an unfinished restore.

---

## 19. Implementation roadmap

Split the work into independently reviewable packages.

### Package 0 — Baseline characterization and regression fixtures

**Purpose:** Ensure the following work preserves the behaviors we actually support.

- Review the existing compatibility and synthetic fixtures.
- Establish generated ZIP fixtures for STORE, DEFLATE, ZIP64, descriptors and footerless headers.
- Add reproducible fault injection contracts for source readers, object sinks and transaction completion.
- Establish baseline resource metrics through existing real import tests.

No standalone diagnostic application or special device scan is needed. This can be done alongside the first implementation package.

Relevant tests: `src/services/bundleService.test.ts`, `src/services/bundleZipPreview.test.ts`, `src/services/bundleTransferTrace.test.ts`, `src/services/bundleCompatibility.test.ts`, `src/storage/opfsDiagnostics.test.ts`.

### Package 1 — Authoritative indexed, bounded per-entry restore

**Recommended first implementation package.**

Primary files: `src/services/bundleZipPreview.ts`, `src/services/bundleService.ts`, new `src/services/restore/archive/*` modules, existing SHA and CRC utilities, `src/diagnostics/transferTrace.ts`, `src/diagnostics/reportSchema.ts` and relevant tests.

1. Replace normal sequential ZIP extraction discovery with a validated index.
2. Use the same accepted manifest and index for preview and restore.
3. Process entries individually.
4. Use direct bounded STORE range reads.
5. Implement bounded compatibility decoding for DEFLATE entries.
6. Reuse verified PDFs without reading their archive payloads.
7. Preserve supported footerless and ZIP64 variants.
8. Introduce operation-level failure attribution.
9. Add actual queue, output and storage-operation measurements.
10. Separate archive entry production from blob publication behind an object-sink interface.

**Why first?** It removes full archive replay for an individual entry, dependence on one long-lived source stream, duplicate manifest interpretation, unnecessary archive input during no-reset restore, much of the callback scheduling complexity and coupling between recovery and the current ZIP decoder position. It provides the foundation required for safe restart and per-PDF progress without requiring a database migration.

**Critical qualification:** Package 1 alone does **not** solve irreversible canonical writes, durable resume or partial metadata visibility. Implement and test it behind a development selection mechanism until the safe staging path is available. Do not describe it as the complete reliability candidate. **Do not allow the new architecture to introduce a second unsafe publication route.**

### Package 2 — Isolated object staging, catalog and ownership

Depends on Package 1.

**Deliverables:** Operation-owned physical objects, no canonical truncation, consistent candidate resolution across OPFS and IDB, persisted digest proof, durable per-object receipts, content locator integration with normal readers, origin mutation coordination, bounded worker wait and retirement, reset and garbage-collection support, bounded new IDB fallback objects.

**Acceptance:**

- A wrong incoming length never destroys an existing valid object.
- A concurrent successful publisher survives another operation's failure.
- A stalled or late worker cannot delete another attempt's data.
- Denied cleanup leaves no published partial.
- A correctly stored PDF survives page termination and can be adopted on restart.
- Stage reader and export resolve the same verified bytes.

This addresses the first P0 audit finding.

### Package 3 — Durable restore sessions and coordinated resume

Depends on Packages 1 and 2.

**Deliverables:** Persistent restore sessions, archive identity, validated manifest persistence, resume after process restart, recovery state machine, shared retry and timeout budgets, controlled restart UX, recovery based on actual work, no-reset adoption of previously extracted legacy objects, explicit pause, continue and start-over paths.

**Acceptance:** Repeated interruptions at different object ordinals result in progressively more durable completed work. The user must be able to start restore, terminate the app, reopen, select the same backup and continue remaining objects. If all objects were completed, the user should be able to resume metadata preparation without unnecessarily reselecting the source.

### Package 4 — Staged metadata and atomic publication

Depends on durable session ownership.

**Deliverables:** Extract deterministic merge planner, introduce active and inactive metadata generations, implement atomic receipt-backed batches, reconcile ambiguous commit outcomes, route all application database operations through active generation selection, preserve legacy startup migration behavior, suspend and rehydrate reactive application state coherently, publish only after all required objects are ready.

**Acceptance:** At every injected interruption point, reopening the app exposes either the complete previous library or the complete newly published library. Never a partially merged library.

This is the highest cross-cutting package and should receive independent storage, compatibility and migration review.

### Package 5 — Real-device qualification and tuning

Depends on the preceding safety guarantees. Measure clean restore throughput, no-reset reuse time, source reads, OPFS handle operations, journal overhead, stored verification overhead, maximum queued bytes, recovery frequency, metadata staging overhead and UI responsiveness.

Then consider 512 KiB versus 1 MiB storage staging operations, small-PDF buffering, reduced receipt frequency, block checkpoints for very large STORE entries, worker-side source reading and selective proof reuse under enforceable object immutability. Do not optimize away correctness checks based solely on successful Chromium runs.

---

## 20. Schema migration and rollback strategy

The current database is Dexie version 1 (`src/storage/db.ts:138–151`). The restore redesign requires the first significant numbered database migration.

### Migration principles

1. Add new stores without rewriting every existing PDF.
2. Keep legacy OPFS paths readable.
3. Keep legacy single-row IDB blobs readable.
4. Adopt existing metadata tables as the initial active bank.
5. Create inactive tables empty.
6. Migrate physical locators lazily when existing objects are encountered and verified.
7. Never trigger a 1.41 GB automatic content migration on app startup.
8. Exclude internal restore tables from portable backup exports.

The existing compatibility test `bundleCompatibility.test.ts:46` deliberately guards full export coverage of non-blob Dexie tables. It will need an explicit distinction between portable entity tables and internal infrastructure tables, not a broad test exemption.

### Safe rollback

A schema-changing deployment cannot safely assume an older cached application bundle can open and correctly interpret the new database. Dexie's own version fallback behavior is another reason not to rely on an old application failing closed automatically.

Before enabling publication:

- Ship readers capable of understanding the new schema and active generation.
- Verify all normal library readers and writers.
- Provide a kill switch for starting new experimental restores.
- Ensure the current application can recover sessions created by the immediately preceding version.
- Require old active application contexts to release database connections before upgrade.
- Preserve the first bank until the new generation passes verification and old readers are gone.

Rollback should mean deploying a compatible build with new restore initiation disabled, **not** blindly reverting the application to a schema-unaware commit.

### Factory reset

`src/services/resetService.ts:54–126` currently verifies the two existing blob stores and clears known entity tables. Extend it to clear and independently verify legacy OPFS blobs, new staged and sealed object namespaces, IDB single-row blobs, IDB chunk collections, restore sessions and receipts, both metadata banks, blob catalogs, control state, relevant application caches and diagnostics.

A clean reset is not established by zero songs.

---

## 21. Validation plan

### 21.1 Deterministic fault injection

Introduce injection at actual operational boundaries.

**Archive and decoder**

- First header read, EOCD read, ZIP64 location, manifest read and decode, local header validation.
- First, middle and final payload range; file access lost after successful preview.
- Final decoded output callback; unexpectedly high expansion.
- Conflicting directory/local-header data, duplicate manifests, truncated payloads.
- Bad CRC, wrong SHA, wrong declared size.
- Changed backup of identical filename and size.

**OPFS**

- Lost directory connection; failure before `getFileHandle()` or before sync handle opening.
- Invalidated handle during positioned write, short write, zero-progress write.
- Flush failure before actual persistence; flush success with lost acknowledgement; close failure.
- Stored digest read failure.
- Worker termination before and after underlying write, silent worker, late worker response.
- Denied cleanup, concurrent publisher, concurrent delete, concurrent reset.
- Missing Web Locks capability and worker capability false positive.

**IndexedDB**

- Unexpected closure before journal update; disconnect after object write but before checkpoint.
- Stalled native open; recovery open eventually succeeds after the application deadline.
- Partial implicit `bulkPut()` failure as a regression case; explicit batch transaction abort.
- Underlying transaction commits but caller receives simulated failure.
- Connection lost after final publication before the acknowledgement is delivered.
- Hydration failure after publication.
- Revision changed while session paused.
- New application version encounters an existing session.

Representative prior coverage: `opfsDiagnostics.test.ts:523,826,1256–1301,1690–1802,2140–2208`, `bundleService.test.ts:1125–1317,1930,2231–2300,2404`, `bundleTransferTrace.test.ts:1069,1500`.

### 21.2 Repeated interruptions

One-off fault tests are not enough. Require scenarios such as:

```text
PDF 17  → connection loss, recover automatically
PDF 62  → process termination
Resume
PDF 103 → worker stall
Reopen
PDF 218 → selected source unavailable
Reselect
PDF 391 → IDB checkpoint acknowledgement lost
Resume
PDF 474 → metadata staging failure
Reopen
Batch 8 → transaction committed, acknowledgement lost
Resume
Publish → page terminated before result delivered
Reopen offline
```

Assertions:

- Completed physical objects remain usable.
- No known-good object is destroyed.
- The old library remains coherent until publication.
- Each batch is applied exactly once logically.
- No unexpected duplicate PDF objects remain after safe cleanup.
- Final counts match a clean uninterrupted restore.
- Diagnostic recording being disabled does not alter behavior.

### 21.3 Resource-bound testing

For every synthetic run, capture:

```text
Maximum pending source reads
Maximum pending worker commands
Maximum pending decoded bytes
Maximum allocated application output buffer
Maximum simultaneously open sync handles
Source bytes actually consumed
Stored bytes re-read
Worker open/flush/close counts
Metadata rows and bytes per transaction
Reactive query invocation count
Recovery attempts and elapsed waiting
```

Use instrumented reader and sink doubles to assert these bounds deterministically. Use actual browser runs to measure peak browser process memory where available, long main-thread tasks, event-loop responsiveness, native storage operation latencies and recovery effectiveness under real API behavior.

Do not depend on `performance.memory` being available or trustworthy on Safari. Use Safari Web Inspector and external device observations where practical.

### 21.4 Synthetic archives

Create deterministic, generated archives outside committed fixtures for scale testing:

| Archive | Purpose |
|---|---|
| 474 PDFs, approximately 1.41 GB | Match current backup scale |
| One 50–100 MiB fakebook plus many small PDFs | Match observed failure profile |
| One very large STORE PDF | Partial object recovery |
| Thousands of small PDFs | Entry/index and handle churn |
| Highly compressible DEFLATE data | Output bound qualification |
| Large manifest, small blobs | Metadata memory pressure |
| Full existing library plus unrelated content | Merge and generation correctness |
| Mixed OPFS and IDB candidates | Backend precedence |
| Legacy footerless and descriptor formats | Compatibility |

The required existing synthetic `.igbset` and PDF fixtures remain unchanged and must continue to be verified.

### 21.5 Browser and project verification

For each implementation package, run the existing project checks:

```bash
node scripts/generate-e2e-fixtures.mjs --check
npm run lint
npm run typecheck

npx vitest run --maxWorkers=2 \
  src/services/bundleService.test.ts \
  src/services/bundleZipPreview.test.ts \
  src/services/bundleCompatibility.test.ts \
  src/services/bundleTransferTrace.test.ts \
  src/storage/opfsDiagnostics.test.ts
```

Include new session, publication, migration, recovery and diagnostics tests as introduced. Also run Playwright desktop Chromium, Playwright iPad WebKit, production PWA build and offline tests, production diagnostics-enabled build, public build with recording disabled and existing quota/recovery scenarios.

Relevant existing PWA tests: `e2e/pwa-diagnostics.spec.ts:93,244,321–447,587`, `e2e/pwa-offline.spec.ts:8`, `e2e/pwa-public-recovery.spec.ts:3–16`.

Run production PWA suites sequentially, respecting their configured ports and not reusing servers from other worktrees. The project test suite was not rerun in this investigation-only round.

### 21.6 Physical iPad release gate

The existing gate remains correct and should not be weakened.

#### A. Clean restore — required

1. Deploy an approved candidate.
2. Use the same installed Home Screen PWA and origin.
3. Perform factory reset.
4. Verify actual emptiness of OPFS and all IndexedDB blob storage.
5. Verify no stale restore generation, session or chunked object remains.
6. Import the same **1,411,630,515-byte backup containing 474 PDFs**.
7. Confirm all required PDFs were written and verified.
8. Confirm metadata publication receipt.
9. Confirm normal application hydration.
10. Fully close the installed application.
11. Disable network access.
12. Reopen the installed application.
13. Open `Ambulance.pdf`, `realbook-5th-bb.pdf` and several additional PDFs of different sizes.
14. Verify page navigation and representative chart/setlist resolution.

#### B. No-reset restore — separate reliability test

- Re-import the same backup.
- Verify existing PDFs are reused by proof.
- Verify the archive reader does not unnecessarily traverse all embedded payloads.
- Verify no duplicate logical or physical PDFs.
- Verify metadata merge does not regress calibrations, project memberships or unrelated data.

#### C. Explicit interruption and continuation — new architecture gate

- Start from a clean state.
- Interrupt partway through restoration.
- Fully terminate the installed app.
- Reopen and choose the same backup if requested.
- Verify restore continues rather than unintentionally starting over.
- Verify previously completed work survives.
- Repeat interruption at the metadata stage.
- Complete publication and repeat the offline-open checks.

The proposed cross-platform qualification requirements from [Spec 12](./12-cross-platform-transfer-reliability.md) covered Android and Windows too; see the archived spec for the later closeout decision. A Safari-tab success remains comparison evidence only. Chromium production tests remain necessary, but insufficient, evidence.

---

## 22. What I would do now

### Necessary now

1. **Make a validated archive index the source of truth for preview and restore.**
2. **Process one independently seekable entry at a time.**
3. **Enforce end-to-end byte and operation budgets.**
4. **Stop mutating canonical objects before verified publication.**
5. **Establish durable per-PDF progress.**
6. **Support controlled reload and continuation.**
7. **Coordinate recovery across storage resources.**
8. **Make metadata publication recoverable and invisible until complete.**
9. **Instrument the real import path with bounded operational measurements.**

### Desirable later

- Mid-PDF block resume.
- Adaptive operation sizes.
- Worker-owned source reading.
- More sophisticated immutable-object proof caching.
- Reduced checkpoint frequency.
- Advanced on-disk merge indexing.
- Alternative DEFLATE decoder if necessary.
- Native packaging only if physical verification demonstrates an unavoidable web-platform limitation.

### What I would explicitly avoid

- More arbitrary sleeps after every file.
- An unbounded reopen loop.
- Adding `Dexie.waitFor()` around archive processing.
- Switching the entire restore to IndexedDB.
- Assuming a worker has independent storage infrastructure.
- Automatically retrying metadata mutations without receipts.
- Copying the entire backup into OPFS before import.
- Requiring a new backup format for resumability.
- Making a standalone diagnostic scan the next deliverable.
- Treating a successful import return value as proof of offline usability.

## 23. Final recommendation

**Storage recovery is not primarily a matter of finding the right exception to catch. It is a matter of ensuring that losing the current execution does not undo useful work or endanger existing data.**

The recent OPFS and IndexedDB mitigations were worthwhile. The on-device evidence demonstrates that recovery can work. They should become safe primitives inside the new restore architecture rather than be discarded.

But the WebKit evidence, especially bug 309386, makes it unreasonable to assume that every storage interruption can be repaired inside the current page.

The target behavior should be:

> HipFolio restores what it can, verifies and records each completed object, automatically recovers from brief interruptions, and safely continues after reopening when the current storage session cannot recover.

For the next implementation approval, I recommend starting with **Package 1: the authoritative indexed, bounded per-entry restore engine**, designed from the outset for the isolated object sink and durable session that follow.

That is the highest-value architectural change available without immediately committing to a database migration. It eliminates a major source of unnecessary work, directly improves the no-reset path, resolves the archive interpretation P0 and makes genuine continuation possible using existing backups.

The subsequent staging, journal and metadata publication packages are necessary to finish the reliability redesign. I would consider the complete architecture qualified only when the installed iPad passes both the clean offline restore gate and an intentional interruption/resume test.
