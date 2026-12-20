# Implementation Specs

Handoff specs for the roadmap in [`docs/USE_CASES.md`](../USE_CASES.md). Active specs name their current-state evidence, scope, dependencies, acceptance criteria, and verification commands. Deferred specs are retained for reference, not implementation. Closed specs move to the [archive](./archive/README.md); spec IDs remain stable.

## Spec index

| # | Spec | Priority | Dependencies |
| :--- | :--- | :--- | :--- |
| 12 | [Cross-platform import/export reliability](./12-cross-platform-transfer-reliability.md) | **P0 — release gate; top priority** | Physical iPad, Android and Windows testing; trusted HTTPS QA build; 13 for production diagnostics |
| 13 | [Local crash and error diagnostics](./13-local-crash-and-error-diagnostics.md) | **P0 enabler for 12** | Prototype privacy, recovery, and checkpoint behavior before production implementation |
| 14 | [Resumable `.gigbundle` restore](./14-restore-implementation-plan.md) ([investigation](./14-resumable-gigbundle-restore.md)) | **P0 reliability work for 12 — Part 1 test/dev only** | Spec 13 diagnostics; installed-iPad qualification before production enablement |
| 01 | [Book-scan superseded hashes](./01-book-scan-superseded-hashes.md) | Implemented and verified | None |
| 02 | [Placeholder navigation](./02-placeholder-navigation.md) | Implemented and verified | None; unblocks 08 |
| 04 | [Stage annotations](./04-stage-annotations.md) | Next feature | 03 for browser E2E |
| 05 | [Reference audio](./05-reference-audio.md) | **Deferred — WON'T DO for now**; use Spec 07 external links instead of a local audio workflow | None active; no active dependents |
| 06 | [Static 12-key PDF Stage support](./06-static-twelve-key-pdf-stage.md) | **Deferred — WON'T DO for now**; encrypted-source/circumvention/IP concerns and a larger-than-desired MusicXML spike | None active; no active dependents |
| 07 | [Chart arrangement notes and links](./07-chart-arrangement-notes-links.md) | Next feature | 04 for v2 cutover; 03 for browser verification; required by 09 |
| 08 | [Live setlist tracking](./08-live-setlist-tracking.md) | Next feature | 02; 03 for browser E2E |
| 09 | [Dropbox incremental sync](./09-dropbox-incremental-sync.md) | Later | 07 + 04 |
| 10 | [Component maintainability refactor](./10-component-maintainability-refactor.md) | **Foundational maintainability — start now** | No feature gates; same-file feature/refactor PRs serialize by merge order |
| 11 | [Setlist curation: preview and add from the reader](./11-setlist-curation.md) | Planned feature | 03 for browser E2E; coordinate shared files with 08 and 10 |

## Shared implementation constraints

- Follow [`AGENTS.md`](../../AGENTS.md): strict Preact + TypeScript, `@preact/signals`, native CSS/CSS Modules, Dexie, Zod, OPFS/IndexedDB blob storage, Vitest, and Playwright. Do not introduce React, `preact/compat`, Tailwind, or SCSS.
- Preserve content-addressed, non-duplicated blobs and non-destructive imports. Validate new import/export/write payloads at their boundaries.
- Stage controls must have at least 52px touch targets. Landscape reading remains a two-page spread, and every placeholder must remain reachable in every reading mode.
- Keep feature work and behavior-preserving refactors in separate PRs whenever they touch the same files.
- A spec is complete only when its user workflow, persistence, required transfer behavior, tests, and user/architecture docs all ship. Schema or resolver plumbing alone is not completion.

## Cross-feature decisions

These decisions keep the independent specs compatible:

1. **Bundle versioning:** Spec 04 adds optional data compatibly in v1 and is the only hard prerequisite for Spec 07's v2 cutover. A frozen post-04 v1 fixture must prove v1 → v2 preservation of opaque annotations, existing legacy `audioTracks` (including optional `songId`/`chartId`), and existing Book/PdfFile `twelveKeyLayout` fields. No attachment model, audio timestamp changes or normalization, or new static 12-key workflow is required. Later work, including Spec 09, uses the then-current envelope. Do not silently reject older bundles.
2. **Dexie versioning:** Add a numbered Dexie version only when indexes or stored-record shape require an upgrade. Optional additive fields alone do not justify a database version bump. Every actual upgrade needs a forward-only, idempotent migration test.
3. **Compact Gig Packet policy:** Spec 04 excludes annotations with an explicit warning; Spec 07 preserves arrangement notes/links as Chart metadata only. Otherwise preserve current packet behavior. Existing Full/Project legacy audio transfer and Setlist/Compact exclusions are current behavior, not new deliverables.
4. **Session policy:** Spec 08 owns stable Setlist item IDs for existing Stage overrides and session-only played markers/draft order. It guards both Save Order and existing chord-key saves against the persisted baseline before writing. If static-key work is ever revived, it must consume the same stable-ID contract.
5. **Fixtures:** [Spec 03](./archive/03-synthetic-e2e-fixtures-ci.md) establishes committed, original synthetic base fixtures and provenance for active Specs 04, 07, and 08. Active specs own any focused additions; deferred specs require none.
6. **Sync blobs and legacy data:** Spec 09 owns the minimal per-hash lock for sync blob writes through metadata commit and fresh-reference checks during cleanup. Existing legacy audio records and layout metadata remain opaque; sync resolution receipts/markers are not part of Spec 07's ordinary bundle schema.
7. **Refactor sequencing:** Spec 10 is an enabling, behavior-preserving workstream, not follow-up cleanup gated by features. It starts now and creates the seams later features use. Feature and refactor PRs touching the same files serialize by merge order; whichever lands second rebases. Urgent correctness fixes may land independently. Only durable schema/bundle/fixture/feature contracts create dependencies—code overlap alone does not.

## Spec format: durable outcomes, evidence, options

Active feature specs use three distinct layers so maintainability refactors do not invalidate their requirements:

1. **Handoff summary** — priority, status, durable dependencies, risk, and roadmap link.
2. **Required outcomes (normative)** — the feature/workflow, views or surfaces touched, domain and persistence rules, bundle/transfer/external-service contracts, safety/accessibility invariants, and out-of-scope behavior. Do not prescribe new files, functions, components, internal variables, or test IDs unless they are intentional public/persisted/external contracts.
3. **Current-state evidence (informational)** — files, functions, tests, and line numbers at a named baseline commit. This is a snapshot to revalidate, not a stable foundation or implementation mandate.
4. **Implementation options (nonbinding)** — possible seams, modules, helpers, and wiring. These are ideas for the implementor, not acceptance criteria.
5. **Acceptance criteria** — observable outcomes through public UI, service, database, bundle, or external-service boundaries. Do not require a particular internal file structure.
6. **Test plan and verification** — behavior-focused coverage and commands. Existing test IDs may be retained temporarily for automation compatibility; new specs should prefer accessible roles, labels, and stable data IDs.
7. **Documentation updates and definition of done** — required doc changes and final handoff checklist.

Spec 10 owns component/file movement. Feature specs must not require the current component layout or duplicate Spec 10's extraction plan.
