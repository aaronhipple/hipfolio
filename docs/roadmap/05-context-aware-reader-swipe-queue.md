# 05 — Context-Aware Stage Reader Swipe Queue From Any Library View

## Product & UX Rationale

### How Opening a Chart Behaves Today (Three Divergent Mental Models)
1. **Opened from a Setlist (`openSetlistInReader`):** Swiping turns pages within the current chart (`Page 1 → Page 2`), then advances to the **next item in the setlist**.
2. **Opened from Library with a single Book selected (`openChartInReader(id, { fromBook: true })`):** Swiping turns pages within the current chart, then advances to the **next chart in the entire Book ordered by `bookPage`**—**ignoring any active search query, tag filter, or sort order** the user just applied inside that Book!
3. **Opened from Library in All Songs, a Project, a Packet, or Search Results (`openChartInReader(id)`):** Opens a **1-chart dead end** (`canGoNextTune === false`). Swiping past the last page does nothing—even when the user just filtered down to 8 search results for `"Jobim"` or opened a 15-song Project folder.

### Why Advancing Along the Active View Context Is Right
When a musician filters by `"Blue"`, selects a `" Jazz Messengers"` Project, views a Gig Packet, or browses a tag filter and taps a chart, their mental context is **that visible list**.
- **Intra-chart pages always come first:** Multi-page charts still step through all of their own pages (`Page 1 → Page 2 → Page 3`) before advancing to the next item in the originating list—identical to Setlist mode.
- **Song-grouped lists advance song-by-song (not duplicate-by-duplicate):**
  - When tapping a collapsed parent Song row (`open-preferred`), that song contributes its preferred edition (`group.charts[0]`) to the swipe queue (while the Stage HUD `Editions` pill still lets the player swap among sibling editions of the current tune on the spot).
  - When a Song row is expanded and the user taps a specific sub-edition row (e.g. edition #2), that song slot uses the tapped edition (or, when viewing flat edition rows such as Book Page sort, steps through the visible chart rows directly).
- **Book browsing comes along for free—and respects active filters:** When viewing an unfiltered Book sorted by Book Page, the visible list *is* the book order (`p.1 → p.2 → ...`), so fakebook flipping works identically to today—except if you search `" Waltz"` inside that Book, swiping now steps through the matching waltzes in that Book rather than jumping into unrelated adjacent pages!

---

## How Close Are We Architecturally? (~85% Already Built)

During the audit we confirmed that `appState.ts` and `StageReaderV2.tsx` **already have a working Queue Mode** (originally built for Bulk Bar → `"Label Queue"`):
- `ReaderState.queueChartIds?: string[]` and `openQueueInReader(chartIds, { startIndex, openLabelDock })` already exist in `src/state/appState.ts:114, 280`.
- `StageReaderV2.tsx` (`lines 87-90, 213-221, 377-382, 868-972, 1422`) already maps `queueChartIds` into `isQueueMode`, steps page-by-page then tune-by-tune in both **Continuous Ribbon** and **Paged Spread** modes, renders the `N / Total` HUD counter, and populates `StageDrawer`!

### The 4 Gaps Between Today's `queueChartIds` and Universal Library Context Queues

1. **Ribbon Scaling Guard for Large Views (`3,000+` Songs in "All Songs"):**
   - **The trap:** `buildStageReel` (`src/engine/stageReel.ts`) resolves PDF pages for *every* item in `reelSetlistItems`, and `StageRibbonViewport.tsx:530` mounts a DOM flex slide `<div>` for *every* slide in `reelSlides` (while `StageReaderV2.tsx:295` joins `queueChartIds.join(',')` into `reelSourceKey` and `appState.ts:141` serializes `queueChartIds` into `window.history.pushState`).
   - For a 30-song setlist (~45 slides), mounting all flex slides is instant. For an unfiltered `"All Songs"` library of **3,500 songs (~5,000 slides)**, resolving 3,500 charts and mounting 5,000 DOM nodes synchronously on tap would cause noticeable open latency and memory churn.
   - **Clean solution:**
     - **Window the materialized `queueChartIds` slice in `StageReaderV2` (e.g. `±30` items around `effectiveItemIndex`, expanding smoothly as the user approaches the window boundary while adjusting scroll offset / Paged index seamlessly), OR virtualize off-window slides in `StageRibbonViewport` + lazy-resolve distant slides.**
     - Store large active library queues in an in-memory signal/session ref keyed by a lightweight `queueId` in `History.state` (falling back gracefully to standalone `chartId` on cold reload) so `history.pushState` never clones multi-thousand-element arrays.
2. **Preserve `fromBook` / Book Calibration Access (`Fix Page`):**
   - Currently `openQueueInReader` sets `fromBook: undefined` (`src/state/appState.ts:293`), which hides the `Fix Page` button in `StageReaderV2.tsx:1859` (`reader.fromBook && currentChart?.bookId`).
   - **Fix:** Pass `fromBook?: boolean` (or allow `Fix Page` whenever `Boolean(currentChart?.bookId)` is true, which is arguably even better UX when you spot an uncalibrated fakebook chart from Search Results!).
3. **Extend Paged-Mode `nextChartPrefetch` to Queue Mode:**
   - `StageReaderV2.tsx:830` currently checks `if (isHorizontalMode || !currentSetlist || isAudible) return null;`. Extending that loop to `reelSetlistItems` (which covers *both* `currentSetlist.items` and `queueChartIds`) gives Paged mode instant zero-flash next-tune prefetching in Library queues in ~4 lines of code.
4. **Descriptive Context Label in `StageHud` / `StageDrawer`:**
   - Add an optional `queueLabel?: string` to `ReaderState` (e.g. `Search: "Jobim"`, `Project: Friday Quartet`, `Book: Real Book 6th Ed`, `All Songs`) so opening the Stage Drawer shows *what* list you are swiping through (and lets you tap any item in that list to jump straight to it!).

---

## Estimated Effort
- **~150–220 LOC** across `src/state/appState.ts`, `src/views/LibraryView.tsx`, `src/views/stage/StageReaderV2.tsx`, and `src/views/stage/StageDrawer.tsx` + unit tests in `StageReaderV2.test.tsx` and `LibraryView.test.tsx`.
- Once wired, `StageReaderV2`'s legacy special-case `bookCharts` / `switchToBookChart` path (`lines 750-805, 875-1060`) can even be **deleted**, unifying Setlists, Books, Projects, Packets, and Search Results onto a single navigation state machine!
