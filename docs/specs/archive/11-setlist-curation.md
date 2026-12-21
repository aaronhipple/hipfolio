# Spec 11 — Setlist curation: preview and add from the reader

## 1. Handoff summary

- **Status:** Complete. Both slices landed on `main`: browsing-reader add (`dea9ca9`), then editor preview and direct add (`b6e2945`).
- **Verification fixtures:** [Spec 03](./03-synthetic-e2e-fixtures-ci.md).
- **Roadmap:** [Recently shipped](../../USE_CASES.md#recently-shipped).
- **User guide:** [Build & Export Setlists](../../GETTING_STARTED.md#4-build--export-setlists).

**User story:** As a setlist curator preparing for a gig, I want to preview a chart before adding it and add a chart I discover while browsing my Library, a Project, or a Book, so I can choose the right edition without interrupting my prep to find it again.

These are two entry points into the same workflow: start with the gig's setlist and audition a candidate, or start with a chart and send it to a saved setlist. They can be delivered separately; this spec is complete when both work.

## 2. Required outcomes

### Preview from the Setlist Editor

- Offer a **Preview** action in the add-chart picker for the chart the row would add, including a specific edition when a song has multiple charts. Keep direct **Add** available without a mandatory preview.
- Preview the actual chart rather than a title or thumbnail: use existing PDF page resolution and rendering, including multi-page and calibrated Book charts, or show the chord chart. Keep the preview scoped to that chart, not a gig playback session. If the chart cannot render, show the existing missing-chart/PDF state or equivalent; do not silently preview a different edition.
- Provide **Add to Setlist** from preview, targeting the setlist being edited. Closing or backing out without adding makes no writes. Return to the same editor and preserve the picker context (search, project filter, and selected/expanded edition where applicable) so the curator can keep browsing after previewing or adding. Do not repurpose the existing link/replace actions for setlist slots.

### Add from a browsing reader

- From the Stage Reader opened through the Library, a Project, or a Book, offer **Add to Setlist** for the chart currently displayed. It must follow navigation and edition switches rather than using the chart that originally opened the reader.
- Let the curator explicitly choose an existing saved setlist. Show enough context to distinguish identically named setlists (for example, their associated Project when present). Prefer the current Project in the chooser when known, but allow a destination outside it. If no setlists exist, show a clear empty state and make no writes.
- After a successful add, name the destination in feedback and keep the reader on the same chart and page. Canceling or dismissing the chooser leaves both the reader and all setlists unchanged. Keep the action out of active setlist playback and Audible flows; this is gig preparation, not a new live-edit control.

### Persistence and failure behavior

- An explicit add appends one ordinary chart item with a new stable item ID and the exact displayed/previewed `chartId`. It does not copy a PDF or chart, change Project memberships, or turn a session-only key or instrument change into a saved override. Existing setlist transfer/export behavior applies to the resulting item without new fields.
- Append against the latest saved destination so existing items, sections, placeholders, and unrelated edits are preserved. Guard against double submission while saving; intentional repeats are allowed. If the setlist or chart no longer exists, or saving fails, report the failure without claiming success or adding the chart to a different list.

## 3. Implementation

- The browsing reader's **More reader controls → Add to Setlist** captures the displayed edition and opens a chooser for saved destinations. It leaves the reader position unchanged and is not available in playback or Audibles.
- The picker offers a **Preview** eye beside direct Add. The preview uses the existing paged PDF and chord renderers and returns to the still-open picker after cancel or add. Linking and swapping remain separate actions.
- The shared append checks that the chart and destination exist and writes to the latest saved setlist in one transaction. It adds an ordinary chart reference, with no change to bundle formats or slot overrides.

## 4. Out of scope

- Creating setlists from the reader, assigning a tune to a particular section or insertion point, bulk sending, or targeting multiple setlists in one operation.
- Live setlist editing, played markers, upcoming-slot reordering, or saving session-only reader options (see the [closed Spec 08](./08-live-setlist-tracking.md)).
- New library metadata, chart/PDF duplication, new transfer fields, new gestures or pedal bindings, or Stage layout redesign.

## 5. Acceptance and verification

- **Editor:** Preview the alternate edition of a multi-edition song from a filtered search. Turn through a multi-page chart; on cancel the setlist is unchanged and the picker state returns. Reopen and add; the exact alternate edition appears once. Direct add still works. Cover chord and missing-PDF previews and confirm placeholder linking/chart swapping remain unchanged.
- **Reader:** Exercise Library, Project, and Book launches. Navigate away from the starting chart or switch editions, then add the displayed chart to a chosen setlist and remain on the same chart/page. Verify chooser cancellation, destination disambiguation, empty state, and no action in playback/Audible. Confirm the saved item still appears after reopening the setlist.
- **Writes:** Cover preservation of existing order and metadata, a concurrent destination edit, duplicate-submit prevention versus intentional repeats, and failure if a chart or destination disappears before confirmation.
### Closeout evidence

- The full unit suite (1,253 tests), lint, typecheck, production build, and build budgets passed before the final eye-icon polish. After that polish, the targeted Setlist Editor suite (28 tests), scoped lint, and typecheck passed again.
- The committed fixtures passed the byte check. All 18 targeted Playwright runs passed across desktop Chromium and iPad WebKit portrait and landscape; the six editor runs passed again after the eye-icon polish. Independent code and UX reviews found no remaining blockers.
- Automated browser coverage exercised keyboard and emulated touch. Chord and missing-PDF previews, concurrent edits, and save failures were covered by unit and integration tests, not browser tests. The full browser suite, physical devices, and production deployment were not verified for this closeout.
