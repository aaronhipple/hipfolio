# Spec 01 — Book-scan superseded hashes

> **Closed.** Implemented in `4a9a068`; Phase 1 closure is recorded in `8cb48a2`. The handoff and checklist below are retained as originally scoped; see the [current workflow](../../USE_CASES.md#p0-correctness--phase-1-blockers-resolved).

## 1. Handoff summary

- **Priority:** P0 correctness.
- **Status:** Closed — implemented and regression-tested.
- **Dependencies:** None.
- **Risk:** Medium — changes which book charts are touched by a scan relink and must preserve unrelated horn overrides and calibration.
- **Roadmap:** [`docs/USE_CASES.md`](../../USE_CASES.md) P0 item 1.

Replacing a Book scan currently unlinks the previous scan and clears chart PDF/instrument overrides without recording the replaced hash in chart superseded history. Book-scan replacement must record the replaced hash only on affected charts, preserve unrelated overrides and all calibration, and retain the old unlinked PDF row and blob. Project Book re-import must classify the replaced hash as `stale` when that hash is recorded in an affected chart's superseded history. An `A→B→A` attempt must be rejected with zero writes when an affected chart already records the incoming hash A. If there are no eligible affected charts, the relink records no Chart history and neither guarantee applies. Rollback/reactivation support is out of scope.

## 2. Required outcomes (normative)

### Replacement scope

When a Book scan replacement replaces an existing scan for instrument `writtenFor` with a different incoming PDF hash and replacement is enabled, the operation must determine the **affected-chart set** before mutating any data. Membership is based on the chart's relationship to the replaced scan, not on whether a write is ultimately needed. A chart whose history already contains the replaced hash and has no affected override to clear still belongs in the set and must be checked for the incoming hash. Apply these rules:

1. A chart with a chord chart has no PDF scan; leave it unchanged.
2. If a chart has an explicit `pdfId`:
   - If `pdfId` equals the replaced PDF's id, the chart is affected: union the replaced id into `supersededPdfHashes` (deduplicated) and clear `pdfId`.
   - If `pdfId` differs from the replaced PDF's id, this is an unrelated explicit PDF override: leave the chart unchanged (no history stamp, no override clear, no `updatedAt` change).
3. Otherwise, if a chart has an explicit `writtenFor`:
   - If `writtenFor` equals the replaced instrument, the chart is affected: union the replaced id into `supersededPdfHashes` (deduplicated) and clear `writtenFor`.
   - If `writtenFor` differs from the replaced instrument, this is an unrelated instrument override: leave the chart unchanged.
4. Otherwise, the chart is a normal Book chart with no override and is affected: union the replaced id into `supersededPdfHashes` (deduplicated); there is no override to clear.

When a chart has both overrides, clear only the overrides affected by the replacement. If `pdfId` equals the replaced id and `writtenFor` names a different instrument, clear only `pdfId` and preserve the unrelated `writtenFor`. If `writtenFor` matches the replaced instrument, clear it as well.

### Preservation and history rules

- Only affected charts may be modified. For an affected chart, modify only `supersededPdfHashes`, affected cleared overrides, and `updatedAt`. Preserve every chart id, setlist and annotation reference, `bookPage`, `pageCount`, `pdfStartPage`, `pdfPages`, label, key, project ids, tags, and all unrelated data.
- Unaffected charts must not be written, must not receive an `updatedAt` change, and must not contribute to the reported updated-chart count.
- `supersededPdfHashes` must be the ordered unique union of existing entries plus the replaced PDF id. If the hash is already present and no override is cleared, do not write the chart or increment the updated-chart count. The reported updated-chart count must include only charts actually modified.
- Retain the old `PdfFile` row with `bookId` unset and retain its blob in blob storage. Do not delete the old row or blob. The unlinked-previous-PDF result must remain the old hash. Link the new `PdfFile` to the Book.
- Preserve existing `PdfFile` calibration seeding, known-scan matching, and merge semantics. The replacement PDF keeps its `pageAnchors` and `missingBookPages` behavior; the old unlinked row retains its calibration fields.
- Chained replacements with distinct new hashes (for example `A→B→C`) must continue to union and deduplicate history.

### Superseded-hash reactivation rejection

Before performing a replacement, check every affected chart's superseded history for the incoming hash, including charts that would need no write because they already record the replaced hash and have no affected override to clear. Reject only if an affected chart already records the incoming hash, with a clear error stating that the requested scan hash was previously superseded for this Book/instrument and cannot be reactivated. If no affected chart records the incoming hash, including when the affected set is empty, this preflight does not reject the relink.

When the incoming hash triggers rejection, perform zero writes: do not write to blob storage, do not unlink the current scan (it remains linked to the Book), do not insert or update any `PdfFile`, do not modify any chart (including history, overrides, or `updatedAt`), and do not return a partial result. Chained replacements with distinct incoming hashes not recorded by any affected chart remain valid.

### No-op and historical boundaries

- **Zero-eligible-chart boundary:** if the affected-chart set is empty (for example, the Book has only chord charts or unrelated explicit overrides), the relink may proceed without recording Chart history. The relink supplies no stale-classification guarantee for the replaced hash; if the affected set is also empty on a later `A→B→A` attempt, the preflight does not reject that attempt. Do not invent Book-level history, change cardinality, or add a schema field to disguise that limitation; cover it explicitly in tests and user docs.
- When there is no previous scan for the instrument, when the incoming PDF has the same hash as the existing scan, or when replacement is disabled, do not stamp superseded history and do not clear chart overrides.
- Do not add a Dexie migration, startup repair, or heuristic backfill for historical relinks whose old hash was already lost. Record history only on affected charts in future Book scan replacements.
- Do not change standalone or project batch import classification and replacement rules. If an affected chart's `supersededPdfHashes` contains the replaced Book scan hash after the relink, Project Book import analysis must classify that hash as `stale` through its existing classification path. A relink with no eligible affected charts supplies no such guarantee. Do not change production import analysis unless this integration exposes an actual defect in stale classification.
- Keep the Book scan replacement service result shape compatible. No Book Manager UX change is required. No new Dexie schema version or index is required beyond the existing multi-entry `supersededPdfHashes` index.

### Out of scope

- Retroactive backfill or migration of historically unrecorded Book-scan replacements.
- Changing standalone/project batch import classification or replacement rules.
- Deleting old `PdfFile` rows or blobs, or adding cleanup/garbage-collection behavior.
- New Dexie schema versions or indexes beyond the existing `supersededPdfHashes` multi-entry index.
- Redesigning Book Manager UI, auto-match, or result summaries.
- Changing calibration seeding, known-scan matching, or page resolution algorithms.
- Cross-Book scan moves or changing Book/PdfFile cardinality.
- Rollback or reactivation of a previously superseded scan hash.

## 3. Current-state evidence (informational; baseline `4266a44`; revalidate)

This section is a snapshot of the baseline code and tests, not an implementation mandate. File, function, and component names here may change.

- `src/services/bookIndexService.ts`
  - `LinkPdfToBookParams` / `LinkPdfToBookResult` and `linkPdfToBook` (around lines 806–975).
  - Replacement unlinks the old scan by writing `{ ...oldPdf, bookId: undefined }` and sets `unlinkedPreviousPdfId = oldPdf.id`. The old row and its blob are retained, which is correct and must remain.
  - The chart loop clears `pdfId` and `writtenFor` on every chart with either field set, increments `updatedCharts` for each, and never writes `supersededPdfHashes`.
  - The JSDoc claims the old hash is recorded in `supersededPdfHashes`, but the implementation does not do it.
  - Existing calibration behavior (`findMatchingKnownScan`, `resolveSeededCalibration`, preserving existing calibration on `existingPdf`, falling back to `oldPdf` calibration) must not regress.
- `src/model/schemas.ts`: `ChartSchema.supersededPdfHashes` defaults to `[]`; `Chart.pdfId` and `Chart.writtenFor` are optional explicit chart fields; calibration lives on `Chart.bookPage`/`pdfStartPage`/`pdfPages` and `PdfFile.pageAnchors`/`missingBookPages`.
- `src/storage/db.ts`: charts use a multi-entry `*supersededPdfHashes` index.
- `src/services/importService.ts`
  - `analyzeProjectBookImport` builds `staleHashSet` from every chart's `supersededPdfHashes` and classifies those hashes as `stale` before the existing-`PdfFile` branch.
  - `applyProjectBookImport` already records the old `pdfId` for standalone/project replacements and clears stale `pdfPages`; this separate path must keep its current behavior.
- `src/services/bookIndexService.test.ts`
  - Existing test `upgrades scan for a book while preserving chart IDs and recording superseded hashes` only asserts unlink, new `bookId`, `updatedCharts`, chart id, and cleared overrides. It never asserts `supersededPdfHashes`.
  - Existing `linkPdfToBook calibration seeding` tests cover new-scan seeding and not clobbering existing calibration.
- `src/services/importService.test.ts`: the existing project-import lifecycle test verifies that the affected standalone chart records the replaced hash in `supersededPdfHashes` and that re-import of that recorded hash is `stale`; use it as the behavioral model, not a file to weaken.
- Callers: `src/components/BookManagerModal.tsx` (`handleAutoMatchFiles`, `handleManualLink`, `handleFileChange`) pass `replaceExistingForInstrument: true`. They consume `appliedKnownScan`, `pdfFile.pageCount`, and mapped results; its tests mock `linkPdfToBook` with `updatedCharts`.
- `docs/GETTING_STARTED.md` says Manage Books relinking does not yet record the old hash; `PLAN.md` calls this a P0 gap.

## 4. Implementation options (nonbinding)

These are possible seams and test placements, not required file or function structure.

- Within the current Book index service, perform a read-only preflight that loads the Book, existing instrument scan, and Book charts before any blob or Dexie write. Identify affected charts with a small internal predicate/helper or clear inline logic. If any affected chart already records the incoming hash, reject before `blobStore.put`, unlink, or any PDF/chart mutation. An empty affected set has no matching history and does not trigger rejection.
- Track the actually replaced PDF only when replacement is enabled, an old scan exists for the instrument, and the hashes differ. Keep the existing unlink-and-retain write behavior.
- For each affected chart, construct the ordered deduplicated history from existing entries plus the replaced id, conditionally omit only the affected `pdfId`/`writtenFor` fields, persist only when history or an override changed, and update `updatedAt` plus the modified-chart count only for persisted charts.
- Place behavior tests in the existing Book index and import service suites (or equivalent behavior-focused suites) and strengthen the existing replacement test rather than creating a parallel test harness. Adding a small pure helper for affected-chart classification is optional.
- Update the service JSDoc to match the implemented scoped behavior. No service result-shape or Book Manager UI refactor is suggested.

## 5. Acceptance criteria

Acceptance is evaluated through the Book relink service boundary, persisted database/blob state, and Project Book import analysis boundary, not through a prescribed file or helper layout.

- Replacing a Book scan for an instrument records the replaced PDF id exactly once in `supersededPdfHashes` for every affected chart: no-override Book charts, charts with matching explicit `writtenFor`, and charts whose explicit `pdfId` equals the replaced PDF.
- Unrelated instrument or explicit-PDF override charts are left untouched: no superseded hash, no cleared `pdfId`/`writtenFor`, no `updatedAt` change, and no contribution to the updated-chart count.
- Matching overrides on affected charts are cleared; unrelated overrides on the same chart are preserved; chart ids, setlist/annotation links, page calibration fields, and unrelated chart data are unchanged. For affected charts, only superseded history, affected cleared overrides, and `updatedAt` change.
- The replaced `PdfFile` row remains persisted with `bookId` unset and its blob remains stored; the new `PdfFile` is linked to the Book. Existing PDF calibration seeding/merging behavior is unchanged.
- Repeated replacements with distinct new hashes (for example `A→B→C`) union and deduplicate history with no duplicate entries.
- Same-hash relink, first link with no old scan, or disabled replacement performs no superseded-history or override mutation.
- An `A→B→A` attempt is rejected if an affected chart already records the incoming hash A, with a clear previously-superseded error and zero writes: no blob writes, no PDF inserts/updates, no unlink, no chart history/override/`updatedAt` changes, and no partial result. B remains the active Book scan and A remains unlinked. This must hold with a single affected normal Book chart that has neither `pdfId` nor `writtenFor` and already records both A (incoming) and B (the scan being replaced). A triggers rejection; B is already recorded and there are no overrides to clear, so the chart would otherwise need no write.
- Project Book import analysis classifies the replaced Book scan hash as `stale` when that hash is recorded in an affected chart's `supersededPdfHashes` after the relink. A zero-eligible-chart relink supplies no such guarantee.
- A zero-eligible-chart replacement may relink without writing Chart history or guaranteeing stale classification for the replaced hash. An `A→B→A` attempt with no eligible affected charts is not rejected by the preflight. No Book-level history or schema field is invented.
- Existing standalone/project replacement behavior and its tests remain green; existing calibration seeding tests remain green.
- No schema/Dexie version change, no retroactive backfill/migration, and no production import-analysis change unless a failing stale-classification regression exposes an actual defect.

## 6. Test plan and verification

Using the current service/test layout as a starting point (test placement may follow repository conventions):

```bash
npx vitest run src/services/bookIndexService.test.ts
npx vitest run src/services/importService.test.ts
npm run typecheck
```

Broader verification:

```bash
npm run lint
npm test
```

Required behavior coverage:

1. Equivalent Book replacement behavior coverage asserting superseded history, retained old row/blob link state, preserved ids/calibration, cleared matching overrides, and actual modified-chart count; strengthening the misleading baseline test is optional, not a required test diff.
2. Preservation of unrelated instrument and explicit-PDF overrides, clearing of matching overrides, calibration preservation, and no `updatedAt` change for untouched charts.
3. Deduplication across chained distinct replacements and no-op cases (same hash, first link, replacement disabled).
4. `A→B→A` with incoming A already recorded in an affected chart's history: clear rejection error, zero writes to database/blob storage, B remains active, A remains unlinked, and history/overrides/`updatedAt` are unchanged.
5. After a Book relink, assert the replaced hash is recorded in an affected chart's `supersededPdfHashes`, then re-import that hash through Project Book import analysis and assert `stale`, without weakening standalone import lifecycle coverage.
6. No-write preflight regression: start with B active, A unlinked, and a single affected normal Book chart with no `pdfId` or `writtenFor` override and `supersededPdfHashes: [A, B]`. Attempt to replace B with incoming A. B is already in history and no override needs clearing, so the chart would otherwise need no write; incoming A is also in history, so the attempt must still be rejected with the zero-write and unchanged-state assertions in case 4. A preflight limited to charts needing writes must fail this regression.
7. With zero eligible affected charts on both legs of `A→B→A`, verify no Chart history is written and the return to A is not rejected by preflight. Do not assert stale classification from a relink that recorded no replaced hash; verify no Book-level field or schema migration is introduced.

## 7. Documentation updates and definition of done

When implemented, apply the same conditions in all four documents below: Book scan replacements record the replaced hash only on affected charts. Project Book re-import classifies the replaced hash as stale when that hash is recorded in an affected chart's history. Reactivation is rejected only when an affected chart already records the incoming hash. With zero eligible affected charts, the relink may proceed: it records no Chart history, provides no stale-classification guarantee for the replaced hash, and does not reject the incoming hash under this rule.

- `docs/GETTING_STARTED.md` — replace “re-linking a book scan … does not yet record the old hash” with the scoped behavior above; note that unrelated overrides and calibration are preserved.
- `README.md` — summarize the scoped behavior and zero-eligible-chart exception in the fakebook/scan replacement wording.
- `docs/USE_CASES.md` — mark roadmap P0 item 1 shipped/done and describe the scoped behavior and exception under Smart Import/Manage Books.
- `PLAN.md` — replace the separate “Manage Books → relink scan … does not record history” limitation in Smart Import with the scoped behavior and exception; update Phase 1 closure text accordingly (keep the placeholder P0 blocker until Spec 02 lands).
- `docs/specs/README.md` — orchestrator-only index status/link update; do not edit as part of implementation unless requested by the orchestrator.

Definition of done:

- [ ] Book scan replacement implements affected-chart/override rules and records deduped superseded hashes only for affected charts.
- [ ] Old unlinked `PdfFile` row and blob are retained; new scan calibration behavior is unchanged.
- [ ] An `A→B→A` attempt is rejected with a clear error and zero writes when an affected chart already records incoming A. The required regression starts with B active and a normal affected chart with no overrides and both A and B in history; B stays active and history is unchanged.
- [ ] Coverage includes unrelated overrides, calibration, dedupe, no-op cases, and the explicit zero-eligible-chart boundary (no Chart history, no reactivation rejection, no stale guarantee); no particular baseline test edit is required.
- [ ] Project Book import analysis classifies the replaced hash as `stale` when that hash is recorded in an affected chart's history; standalone import coverage remains green.
- [ ] Targeted and broad verification commands pass with zero TypeScript errors.
- [ ] Documentation claims listed above are updated.
