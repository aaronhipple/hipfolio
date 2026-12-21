# Spec 02 — Placeholder navigation and item-ordered slide stepping

> **Closed.** Implemented in `567b9cc`; Phase 1 closure is recorded in `8cb48a2`. The handoff and checklist below are retained as originally scoped. The navigation guarantee remains in force independently of the closed [Spec 08](./08-live-setlist-tracking.md).

## 1. Handoff summary

- **Priority:** P0 correctness.
- **Status:** Closed — implemented and regression-tested.
- **Dependencies:** None. Required by Spec 08.
- **Risk:** Medium — touches Stage navigation in all reading modes and render-window expectations; must preserve landscape 2-up tile presentation.
- **Roadmap:** [`docs/USE_CASES.md`](../../USE_CASES.md) P0 item 2.

A landscape 2-page horizontal turn currently adds the turn step directly to the live slide index, so it can jump over an intervening section, placeholder, chord chart, missing-PDF card, or the first slide of another item. Multi-page steps must stay within one setlist item and otherwise land on the first boundary slide in the direction of travel. Every setlist item must activate in order in both directions in every reading mode.

## 2. Required outcomes (normative)

### Item-ordered stepping

- Stage reading presents an ordered sequence of single-page slides/tiles: PDF pages (one per PDF page), chord charts, sections, placeholders, and missing-PDF cards. One-page-per-tile granularity is a presentation contract: do not merge multi-page charts into multi-page slides.
- Next/previous navigation must support a step size of one or more, where a multi-page step may advance across consecutive PDF pages only within the same setlist item.
- A slide continues the current item only when both the previous and next slides are PDF page slides with the same setlist item index, same chart id, same PDF id, and the next page offset is exactly the previous page offset plus the direction of travel. A step of at most `maxStep` pages may traverse such consecutive in-item PDF pages and stop at the final reachable slide.
- If a multi-page step would cross an item boundary or encounter a non-PDF slide (section, placeholder, chord chart, or missing-PDF card), stop at the first boundary slide in the direction of travel:
  - Forward: the first slide of the next item.
  - Backward: the last slide of the previous item (the first slide encountered moving backward).
  - Do not skip the boundary item, and do not stop short of crossing it at the last slide of the current item.
- If the current slide is non-PDF, a multi-step move immediately crosses a non-PDF/item boundary, so the target is the single adjacent slide in the direction of travel.
- A one-step move lands on the adjacent slide in the direction of travel, subject to sequence bounds.
- Clamp at the start and end of the sequence; if no move is possible, remain on the current clamped slide. Empty and single-slide sequences must behave safely without out-of-range targets.

### Reachability and mode coverage

- Every section, placeholder, chart, chord chart, and missing-PDF item must activate in order when stepping next and previous in all reading modes: portrait and landscape Horizontal 1p, portrait and landscape Horizontal 2p, Vertical, and Paged.
- Sections and placeholders become active items in both directions; their Stage Cards must render when active. In ribbon modes, tiles preserve their existing card presentation; Paged mode remains full-stage.
- A placeholder or section between multi-page charts must be activated rather than skipped in landscape 2-page turns and in vertical stepping.
- Odd page counts (for example a 3-page chart) must step correctly in 1p, 2p, and Vertical modes with no out-of-range target and no skipped item.
- Vertical next/previous must activate every slide/item in order, including the second slide of a paired landscape vertical row.

### Reader state and presentation

- After any next/previous landing, the active item, chart, and HUD position/title must agree with the landed slide, except where audible-mode behavior intentionally differs. This is an observable consistency requirement, not a mandate to retain any particular reader-state fields or object shape.
- Preserve existing audible/queue source semantics and the Audible return position while keeping the displayed item/chart synchronized with the landed slide.
- Preserve landscape 2-up presentation: one-page-per-tile ribbon spreads, trailing spacer, and half-width cards/tiles. Paged mode remains full-stage.
- Preserve render-window behavior: portrait mounts at most the active 3-tile window and landscape at most the active 4-tile window. Only slides in the active window mount canvases/cards; evicted PDF canvases are unmounted/zeroed through existing cleanup with no canvas leaks.
- Preserve touch target sizes (at least 52px for Stage controls), existing HUD 1p/2p toggle, tap zones, keyboard/pedal navigation, and one-way scroll behavior.
- Do not add new dependencies, settings, persisted reader-state fields, or CSS/design changes beyond wiring item-ordered navigation.

### Out of scope

- Redesigning ribbon/landscape layout, tile sizing, vertical spread pairing, or Paged full-stage cards.
- Changing slide kinds/fields, chart resolution, or the setlist data model.
- Changing vertical swipe-to-next-tune behavior or audible/queue source semantics beyond keeping reader state synchronized.
- Spec 08 played markers, upcoming-slot reordering, or session tracking.
- New gesture handlers or pedal bindings; reuse existing next/previous entry points.
- Annotation, zoom/pan behavior, or canvas cache/render algorithm changes.

## 3. Current-state evidence (informational; baseline `4266a44`; revalidate)

This section is a snapshot, not a required implementation layout or helper contract.

- `src/engine/stageReel.ts`
  - `buildStageReel` flattens a setlist into ordered single-page `ReelSlide`s: `pdf-pages` (one tile per PDF page, with `setlistItemIndex`, `chartId`, `pdfId`, `pdfPages`, `pageOffset`, `totalChartPages`), `chord`, `section`, `placeholder`, and `missing-pdf`.
  - `findSlideIndexForPosition` maps `(setlistItemIndex, pageOffset)` to a slide index.
  - `isSlideInRenderWindow` enforces portrait `[active-1, active, active+1]` (3 tiles) and landscape `[active-1, active, active+1, active+2]` (4 tiles).
  - There is no pure step resolver today.
- `src/views/stage/StageReaderV2.tsx`
  - Horizontal next/previous use `getLiveSlideIndex()`/`activeSlideIndexRef`, compute `step = isLandscape ? (settings.landscapeTurnStep ?? 1) : 1`, and target `liveIdx ± step` clamped to the reel. With a landscape turn step of 2 this skips intervening slides/items (for example a placeholder at index 4 is skipped by a turn from index 2 to index 5).
  - Vertical next/previous use `ribbonHandleRef.current?.getAdjacentRowSlideIndex(±1)`, which lands on a row's first slide; in landscape `buildVerticalRows` pairs consecutive 1-page charts, so the second slide of a paired row can be skipped by activation.
  - Paged mode uses `chartPageIndex` plus `goToNextTune`/`goToPrevTune`; `StagePagedViewport` renders full-stage section/placeholder/chord/missing cards.
  - `scrollToSlideAndSync` updates `activeSlideIndex`, scroll position, and `readerState.itemIndex`; `handleRibbonActiveSlideChange` updates `readerState.itemIndex`/`chartId`. Reader state must stay consistent with the landed slide.
  - `buildStageReel` remains the single source of truth for ribbon tiles; landscape presentation is 2-up with trailing spacer and half-width cards/tiles.
- `src/views/stage/StageRibbonViewport.tsx`
  - Renders one tile per reel slide, `data-reel-slide-index`/`data-reel-slide-kind`, landscape 2-up layout, trailing spacer, vertical rows (`buildVerticalRows`), safe render-window mounting, and Stage Card tiles for `section`/`placeholder`.
  - `getAdjacentRowSlideIndex` is the current vertical row-step helper.
- `src/views/stage/StagePagedViewport.tsx` renders full-stage intermission cards (section), placeholder stage cards, chord charts, missing-PDF cards, and PDF spread canvases.
- Existing tests and stale expectations:
  - `src/engine/stageReel.test.ts` covers reel flattening, `findSlideIndexForPosition`, render window, and slide metadata.
  - `src/views/stage/StageReaderV2.test.tsx` covers horizontal 1p/2p stepping, the 4-tile landscape render window, vertical row layout/tap zones, and paged navigation; its 2p test currently expects `slide 1 -> slide 3` across an item boundary.
  - `src/views/StageReaderView.test.tsx` contains continuous horizontal tests expecting a 2-page step from slide 2 to placeholder slide 4 then back to slide 2, plus section/placeholder stepping tests.
- `docs/GETTING_STARTED.md` and `PLAN.md` call out the known 2-page horizontal placeholder-skip edge case.

## 4. Implementation options (nonbinding)

These are optional seams and wiring suggestions, not acceptance requirements. Any implementation meeting §2 and §5 is valid.

- A pure policy helper (for example an exported function taking the ordered slides, current index, direction, and max step) is one option. It may clamp inputs, stop at the first non-continuation/boundary slide, and return the target index; unit-testing that helper directly is optional if equivalent behavior is covered through public navigation.
- Alternatively, the item-continuation and boundary rule may live in another typed module or in the Stage navigation path, provided all modes share the same observable rule and it stays small and testable.
- Horizontal stepping can replace the direct `liveIdx ± step` clamp with the item-ordered target while keeping live-scroll reads, zoom reset/scroll behavior, and Book Mode adjacent-chart fallback at sequence boundaries. Vertical stepping can use one-step item-ordered landing while preserving row scroll presentation; remove or retain existing row-start helpers only if public handle contracts stay intact.
- Review Paged next/previous paths for section/placeholder/chord/missing activation and adjust only if coverage uncovers a gap. Ensure the existing slide-sync and ribbon-active handlers keep `readerState.itemIndex` and `chartId` consistent for landed slides without disturbing audible behavior.
- Cover corrected boundary landings through existing Stage navigation entry points; no particular baseline test edit is required.

## 5. Acceptance criteria

Acceptance is evaluated through user-visible Stage navigation, active reader state, rendered cards/canvases, and presentation at public view boundaries, not through internal helpers or file structure.

- In Horizontal 2p landscape, a step from an interior page inside one setlist item can advance two consecutive PDF pages within that item; if the step would cross an item boundary or non-PDF slide, it lands on the first boundary slide (forward: next item's first slide; backward: previous item's last slide), never skipping the boundary item and never stopping short of it.
- Sections, placeholders, charts, chord charts, and missing-PDF items all activate in order in both directions in portrait and landscape Horizontal (1p/2p), Vertical, and Paged modes.
- A placeholder or section between multi-page charts is activated and its Stage Card renders in landscape 2p navigation; the intervening section/chart is likewise not skipped.
- Odd page counts (for example 3-page charts) behave correctly in 1p/2p and Vertical stepping with no out-of-range target or skipped item.
- Vertical next/previous activates every slide/item in order, including paired slides in landscape vertical rows.
- The active item, chart, and HUD position/title match the landed slide through the public Stage UI; existing audible/queue behavior and the Audible return position remain intact. No particular reader-state object shape is required.
- Landscape ribbon still renders one-page-per-tile 2-up spreads, trailing spacer, and Stage Card tiles; Paged remains full-stage; render window remains portrait 3 tiles / landscape 4 tiles, with canvases mounted only inside the window and evicted canvases unmounted/zeroed with no leaks.
- Existing HUD 1p/2p toggle, tap zones, keyboard/pedal, and one-way scroll behavior remains covered. Corrected boundary regressions are required, and no remaining assertion may expect a step to skip a boundary item. No particular baseline test edit or state-field assertion is required.

## 6. Test plan and verification

Targeted verification (using the current suites; new coverage may be placed with existing behavior tests):

```bash
npx vitest run src/engine/stageReel.test.ts
npx vitest run src/views/stage/StageReaderV2.test.tsx src/views/StageReaderView.test.tsx
npm run typecheck
```

Broader verification:

```bash
npm run lint
npm test
```

Required behavior coverage matrix:

- Policy/navigation rule coverage: step 1 and 2 next/previous; forward and backward boundary rule; within-item multi-page moves; 1/2/3-page odd charts; section, placeholder, chord, and missing-PDF boundaries; sequence start/end clamps, empty and single-slide cases.
- Stage behavior coverage: portrait and landscape; Horizontal 1p and 2p; Vertical including paired landscape rows; Paged; next and previous; section/placeholder/chart/chord/missing-PDF activation order; active item/chart/HUD consistency and Audible return position; render-window canvas counts and Stage Card mounting; no regressions in 4-tile window or 2-up presentation.
- Regressions assert corrected boundary landings, and no remaining assertion expects a step to skip a boundary item. The implementation may choose its own state representation and test organization.

## 7. Documentation updates and definition of done

When implemented:

- `docs/GETTING_STARTED.md` — replace the “Known issue” paragraph with the guaranteed placeholder/section activation behavior, including landscape 2-page turns and all reading modes.
- `PLAN.md` — remove the “Known P0 edge case” from Chartless Placeholders and describe item-ordered stepping; update Phase 1 closure status (placeholder blocker resolved; keep book-scan blocker until Spec 01 lands).
- `docs/USE_CASES.md` — update the “Keep chartless tunes visible” workflow bullet to remove the open-fix disclaimer and mark roadmap P0 item 2 done/shipped.
- `README.md` — update Stage Reader feature summary if needed to state every section/placeholder remains reachable in all reading modes.
- `docs/specs/README.md` — orchestrator-only index/status update.

Definition of done:

- [ ] Item-ordered stepping policy is implemented and covered: multi-page moves stay within one item; boundary crossing lands on the first boundary slide in the travel direction; no boundary item is skipped.
- [ ] Horizontal 1p/2p, Vertical, and Paged next/previous activate every section, placeholder, chart, chord, and missing-PDF item in order in both directions, with equivalent corrected-boundary regression coverage.
- [ ] Placeholder/section Stage Cards mount when active; landscape 2-up presentation and portrait-3/landscape-4 render-window/canvas limits are preserved.
- [ ] Coverage includes portrait/landscape, Horizontal 1p/2p, Vertical, Paged, next/prev, odd page counts, sections/placeholders, active item/chart/HUD consistency, Audible return position, and render-window/canvas behavior.
- [ ] Targeted and broad verification commands pass with zero TypeScript errors.
- [ ] Documentation claims listed above are updated.
