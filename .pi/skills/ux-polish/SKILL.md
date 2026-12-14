---
name: ux-polish
description: Run a focused native iPadOS/Android PWA polish and anti-LLM ("de-AI-ify") dense utilitarian UX audit and fix pass on HipFolio views and modals. Use when reviewing UI density, touch ergonomics, alignment, or visual clutter after feature work.
---

# HipFolio UX Polish & Anti-LLM Audit

Run a disciplined, high-signal UI/UX polish pass targeting a **dense, utilitarian pro-musician aesthetic** (Linear / macOS Finder / Things 3 density on laptop, finger-first ergonomics on iPadOS & Android).

## 1. Anti-LLM ("De-AI-ify") Checklist

Inspect target views/modals for these specific smells and eliminate them:

1. **Card-itis & Nested Boxes:**
   - Replace floating rounded bordered cards inside lists/panels with flat, full-width rows separated by `1px solid var(--border-subtle)` hairlines.
   - Keep section padding tight (`--space-4`), avoiding stacked `24px–32px` gaps that waste vertical space.
2. **Badge Soup & Pill Clutter:**
   - Reserve colored pills/badges strictly for **state or actionable controls** (e.g., clickable `CHARTLESS` binder, active tag filter, missing-page warning).
   - Render passive metadata (`Real Book 1 p. 42 · 2p`, `Eb · 140 bpm`) as quiet muted inline text.
3. **Emoji & Raw Unicode Glyphs:**
   - Zero OS-rendered emojis (`📚`, `🎵`, `⚙️`, `💡`, `📦`, `📂`) or raw Unicode arrows/symbols (`▲`, `▼`, `▶`, `◄`, `►`, `✕`, `✓`, `✎`, `✂`, `⛶`) in UI chrome.
   - Always use monochrome `1.75px` stroke SVG icons from `src/components/Icons.tsx` (add new minimal SVGs there if needed).
4. **Chatty Copy & Redundant Banners:**
   - Delete self-evident subtitles, multi-line tutorial paragraphs, and persistent green success banners.
   - Let live inline state (spinners, checkmarks, counts) communicate status.
5. **Alignment & Tabular Numerics:**
   - Apply `font-variant-numeric: tabular-nums` to all counts, page numbers, offsets, and setlist indices.
   - Ensure mixed single/multi-edition table rows share uniform leading disclosure gutters and aligned trailing action columns.
   - Ensure settings/form rows align labels left (`flex: 1; min-width: 0; text-align: left`) and controls flush-right (`flex-shrink: 0`).
   - Verify all CSS custom properties referenced in `*.module.css` actually exist in `src/styles/tokens.css`.

## 2. Pointer-Adaptive Density (Laptop vs. Touch)

Never sacrifice touch ergonomics for desktop density, and never bloat desktop with touch-only spacing:

- **Desktop / Mouse (`@media (pointer: fine) and (hover: hover)`):**
  - Use `--row-height` (`38px`), `--sidebar-item-height` (`30px`), `--control-height` (`32px`), and `--row-pad-y` (`4px`).
  - Secondary row actions (move up/down, subtle edit) may dim (`opacity: 0.45`) and brighten on `:hover` / `:focus-within`.
- **Touch / iPad / Android (`@media (pointer: coarse)` / default):**
  - Keep management touch targets `>= 44px` and **Stage Reader controls `>= 52px` (`--touch-min`)**.
  - Never hide essential controls behind `:hover`.

## 3. Native iPadOS & Android PWA Ergonomics

- **Safe Areas & Status Bar:** Headers/toolbars bleed seamlessly behind `black-translucent` status bar via `padding-top: max(..., env(safe-area-inset-top, 0px))`; footers/drawers respect `env(safe-area-inset-bottom, 0px)`. No double safe-area padding.
- **Mobile Bottom Sheets (`@media (max-width: 640px)`):** Modals anchor to the bottom (`align-items: flex-end; padding: 0;`) with rounded top corners (`border-radius: var(--radius-xl) var(--radius-xl) 0 0;`), `max-height: 88dvh`, and safe-area bottom padding on footers.
- **WebKit Blur:** Pair `backdrop-filter` with `-webkit-backdrop-filter`.
- **Kill Webby Touch Artifacts:** Apply `user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;` on list rows, nav items, and chrome; use tactile `:active { transform: scale(0.98); }` and global `:focus-visible`.
- **iPadOS File Picker Gotcha:** Never put custom unregistered extensions (`.gigbundle`, `.igbset`) in `<input type="file" accept="...">` — iPadOS Files greys them out. Omit `accept` and validate in JS.

## 4. Workflow

1. **Scope:** If the user named specific views/components, audit those; otherwise inspect files modified in recent commits (`git diff --name-only HEAD~8..HEAD` filtered to `src/views/*`, `src/components/*`, `src/styles/*`).
2. **Audit (Read-Only):** Run the project `ux-reviewer` subagent (`agentScope: "project"`) against the scoped files using the checklists above to produce a concise, prioritized Cut List.
3. **Fix:** Apply all genuine Must-Fix and high-ROI polish items (via `implementer` or direct edits).
4. **Verify:** Run `npx biome check --write` on touched files, `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` before committing.
