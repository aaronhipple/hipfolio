# HipFolio Engineering Audit & Work-Item Roadmap

This folder tracks the actionable workstreams from our post-PWA codebase scan across **security**, **bundle/precache size**, **architectural modularization**, and **Stage Reader UX**.

Each document includes exact `file:line` citations, measured impacts, trade-offs, and concrete implementation boundaries so items can be tackled in independent PRs without context loss.

## Workstreams & Recommended Sequence

| # | Workstream | Scope / Effort | Primary Payoff |
| :-: | :--- | :--- | :--- |
| **01** | [Security Hardening](./01-security-hardening.md) | Small–Medium (`~1–2 PRs`) | Closes cross-origin `/share-target` CSRF, ZIP/`.gigbundle` bomb & quota DoS, future-`updatedAt` merge clobbering, iReal ReDoS, `pdfjs` `isEvalSupported`, `<meta>` CSP, and CI token/permission scoping. |
| **02** | [Bundle & Precache Slimming](./02-bundle-and-precache-slimming.md) | Small (`~1–2 PRs`) | Cuts **`-488 KiB` raw (`-150 KiB` gz)** from Tier-1 SW precache (dropping usage from `92.3%` → `81.5%` of budget) and eliminates **`-796 KiB` raw (`-353 KiB` gz)** of Tier-2 `@pdf-lib/fontkit` + legacy font bloat. |
| **04** | [Seamless White Sheet Stage UX](./04-stage-seamless-white-sheet-ux.md) | Tiny (`~40 LOC CSS/TS`) | Eliminates distracting outer margins, drop shadows, rounded corners, and dark center-gutter bars around PDF scans (`iGigBook`-style seamless white paper with a `1px` center spine rule). |
| **05** | [Context-Aware Reader Swipe Queue](./05-context-aware-reader-swipe-queue.md) | Small–Medium (`~150–200 LOC`) | Swiping past the end of a chart opened from Search Results, a Project, a Packet, a filtered Book, or All Songs advances along that exact list—building on existing `openQueueInReader` + adding `3,000+`-song ribbon windowing. |
| **03** | [Architecture & Layer Modularization](./03-architecture-and-modularization.md) | Incremental (`4–5 focused PRs`) | Decomposes the remaining UI/service monoliths (`LibraryView` 4.3k LOC, `SetlistView` 2.8k LOC, `ImportModal` 1.8k LOC, `StageReaderV2` 2.2k LOC, `bundleService` 2.0k LOC), moves inline Dexie transactions into services, and unifies shared reactive entity-map selectors. |

*(Related feature spec on branch `feat/url-hash-setlist-sharing`: `docs/URL_SHARE_SPEC.md` — Zero-server `#s=` URL-hash & SVG QR setlist sharing.)*
