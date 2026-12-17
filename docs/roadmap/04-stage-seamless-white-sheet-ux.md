# 04 — Stage Reader Seamless White Sheet UX (`iGigBook`-Style Paper Surface)

## Observation & Problem
Currently, Stage Reader renders PDF page canvases as **floating cards** over `--bg-app` (`#0f1115` charcoal in Stage Dark, `#f4f5f7` cool gray in Daylight):
- **Outer padding & rounded corners:** `.singlePageContainer` / `.landscapeSpread` apply `padding: 8px` (`var(--space-2)`), `.horizontalScrollContainer` applies `padding: 8px; gap: 8px`, and canvases apply `border-radius: var(--radius-xs)`.
- **Drop shadows & outlines:** `.horizontalCanvasReady` and `.pageCanvasReady` apply `box-shadow: 0 2px 12px rgba(0, 0, 0, 0.26)` (and `0 0 0 1px var(--border-medium)` in Daylight).
- **Dark center gutter in 2-page landscape spreads:** The `6px–8px` gap between facing pages exposes a high-contrast `#0f1115` vertical bar right down the middle of an open 2-page chart.

Because almost all fakebooks and sheet-music PDFs have pure `#ffffff` paper backgrounds:
1. The dark perimeter + drop shadow creates a high-contrast **"picture-frame" border** that draws peripheral vision away from the staff and costs `16px` of usable chart size.
2. When `autoCropMargins` trims two facing pages to slightly different aspect ratios, floating them over a dark background makes uneven white page rectangles jump out visually—whereas against a `#ffffff` surface (as in **iGigBook** and **forScore**), differing scan crop boxes blend seamlessly into the page.

---

## Design Decision: Seamless White Paper Surface

### 1. Edge-to-Edge `#ffffff` Sheet Surface, Zero Drop Shadow, Zero Outer Padding
- When displaying PDF sheet pages (or paper-styled chord charts), the stage viewport surface (`stageCanvasArea` / ribbon & spread containers) renders against pure `#ffffff` with:
  - `padding: 0` (reclaiming every pixel of iPad screen height & width for notation)
  - `box-shadow: none`
  - `border-radius: 0`
- While a canvas is still decoding its initial bitmap (`!Ready`), keep the placeholder un-flashed on `#ffffff` (eliminating dark-to-white flash during fast page turns).

### 2. Subtle `1px` Landscape Center Spine Rule (Preventing Visual Run-Together)
- In 2-page landscape spreads (both Continuous Ribbon `.reelSlideLandscape` and Paged `.landscapeSpread`), two cropped facing white pages with zero gap at all can occasionally let adjacent staves visually bleed across the center fold.
- Replace the `6px–8px` dark gap with a **`1px` subtle neutral spine hairline** (`rgba(0, 0, 0, 0.10)` / `gap: 1px` over a `rgba(0, 0, 0, 0.08)` spine divider or `border-right: 1px solid rgba(0, 0, 0, 0.10)` on the left slot)—giving the clean cue of an open paper binder without shadows or thick dark bars.

### 3. Preserve High-Contrast Stage Chrome & Non-PDF Stage Cards
- **Floating Stage HUD, Drawer, Editions Popover, Fix Page Dock, and Label Dock:** Keep their high-contrast dark stage chrome (`--stage-hud-bg`) so overlaid controls remain unmistakable when tapped on (`isHudVisible`). Verify HUD edge buttons/pills maintain clean contrast directly over a `#ffffff` sheet margin (existing dark translucent HUD pills already contrast crisply against white paper!).
- **Stage Placeholder Cards (`Chartless / By Ear`), Section Dividers (`Set Section`), and Missing PDF Cards:** Keep their distinct Stage Card styling so non-sheet stops in a setlist remain unmistakably differentiated from notation at a glance from 4 feet away on a music stand.

---

## Implementation Scope (~40–60 LOC)
- **`src/views/StageReaderView.module.css` (`lines 42-320`):**
  - Switch sheet viewport background to `#ffffff` when displaying sheet slides/pages (keeping `--bg-app` or dark card surface for full-bleed standalone Placeholder/Section cards in Paged mode if desired, or framing cards cleanly).
  - Remove `padding: var(--space-2)`, `border-radius`, and `box-shadow` from `.singlePageContainer`, `.landscapeSpread`, `.horizontalScrollContainer`, `.horizontalCanvas`, `.horizontalCanvasReady`, `.pageCanvas`, and `.pageCanvasReady`.
  - Set landscape 2-up center divider to `1px` (`rgba(0, 0, 0, 0.10)`).
- **`src/views/stage/StageRibbonViewport.tsx` (`lines 26-27`):**
  - Update `RIBBON_GAP_PX` (`8` → `1` or `0` with `1px` border) and `RIBBON_PADDING_PX` (`8` → `0`) so `getRibbonStepPx` snap math stays pixel-accurate.
- **Visual QA verification:**
  - Re-run `playwright.screenshots.config.ts` (`07-stage-reader-pdf.png` in Stage Dark & Daylight across `ipad-landscape`, `ipad-portrait`, and `mobile-portrait`) to verify HUD contrast, 2-up center spine alignment, and `autoCropMargins` seamlessness.
