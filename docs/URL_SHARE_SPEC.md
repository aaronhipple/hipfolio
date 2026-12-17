# Feature Spec: URL-Hash & QR Setlist Sharing (`#s=...`)

Zero-server setlist & chord-chart sharing via compressed URL fragments (`https://aaronhipple.github.io/hipfolio/#s=<payload>`) and locally rendered SVG QR codes.

---

## Goals

1. **Zero-install bandmate onboarding:** A sub or bandmate can scan a QR code or tap a link in Messages/WhatsApp/Email and immediately play the gig in their browser—with Wake Lock and offline Service Worker caching—without needing to download a `.gigbundle` or configure file associations.
2. **Honest PDF fallback:** Setlists built primarily from PDFs fall back gracefully to sibling chord charts (preserving called keys/transpositions) or title/key Stage Cards, with a transparent pre-share breakdown so the sender knows exactly what is and isn't included.
3. **Clean library integration:** Returning users (or iOS users who later install to Home Screen and paste the link into `+ Import`) merge shared chord charts under matching existing `Song` entries without duplicating library rows.

---

## 1. Wire Format & Encoding

- **Encoding:** Compact versioned tuple payload (`v: 1`) serialized to JSON, compressed with `fflate.deflateSync(..., { level: 9 })` (with a small static chord-token dictionary for compactness), and encoded as unpadded `base64url` (`#s=<payload>`).
- **Two Share Modes:**
  - **`full`:** Includes sections, placeholders, and chord-chart progressions (`title`, `composer`, `rawProgression`, `preferredKey`, `style`, `tempo`, plus slot `targetKey`, `instrumentOverride`, `tempo`, `note`).
  - **`titles` (Title-only fallback):** Strips `rawProgression` / `chordChart` data and emits all tunes as lightweight `placeholder` slots (`title`, `key`, `tempo`, `note`, plus optional `sourceHint` book/page).
- **Security & Size Guardrails:**
  - Reject incoming `#s=` payloads exceeding `32 KB` encoded or `256 KB` inflated (zip-bomb protection).
  - Validate decoded payload strictly with `zod` before rendering any preview UI.
  - Surface a clear error toast if a link is truncated or malformed.

---

## 2. Fallback & Transposition Rules (Sender Side)

For each `SetlistItem` in order:

1. **`kind: 'section'`:** Preserved as section header (`title`).
2. **`kind: 'placeholder'`:** Preserved as placeholder (`title`, `key`, `tempo`, `note`).
3. **`kind: 'chart'` pointing to a `chordChart`:**
   - Included as a live chord chart with slot `targetKey`, `instrumentOverride`, `tempo`, and `note`.
4. **`kind: 'chart'` pointing to a PDF / fakebook chart:**
   - Search sibling `Chart`s sharing `chart.songId` for a `chordChart` edition (preferring one matching the setlist's `projectId` or written key if multiple exist).
   - **If a sibling `chordChart` is found (Backup Chord Chart):**
     - Include that `chordChart` in the payload.
     - Preserve/set `targetKey = slot.targetKey ?? pdfChart.key` so the backup chord chart transposes to match the PDF's called/written key, plus `slot.instrumentOverride`, `slot.tempo`, and `slot.note`.
     - Record the tune in the sender's **Backup Chord Charts** summary bucket.
   - **If NO sibling `chordChart` exists:**
     - Emit as a `placeholder` (`title` from `Song`, `key = slot.targetKey ?? pdfChart.key`, `tempo`, `note`, and `sourceHint` if from a fakebook/PDF).
     - Record the tune in the sender's **Placeholders Only** summary bucket.

---

## 3. Sender UI (`SetlistExportModal` → "Share Link / QR")

- **Format selector:** Add **"Share Link / QR"** alongside *Compact Gig Packet* and *Setlist Sync* under HipFolio formats.
- **Fidelity Breakdown (visible before copying or scanning):**
  - **Direct chord charts (`N`)**
  - **Backup chord charts (`M`):** Explicit warning — *"Using sibling chord charts for M tunes — arrangements/forms may differ from your PDFs."*
  - **Title-only Stage Cards (`K`):** Explicit note — *"K tunes have no chord chart and will appear as Stage Cards. Send a `.gigbundle` for full PDFs."*
- **Size & Channel Status:**
  - `<= 2,200` chars: *"Ready for QR Code, SMS & Messaging"* → Renders local SVG QR code.
  - `> 2,200` chars: *"Too dense for a QR code with chord charts — Copy Link works in iMessage, WhatsApp, Signal & Email."*
    - Offers a **"Title-only QR"** toggle that strips chord progressions so the setlist skeleton fits in a scannable QR code (`<= 2,200` chars), clearly labeled: *"QR contains titles, keys & notes only (no chord charts)."*
- **Actions:**
  - **Copy Share Link** (copies full `#s=...` URL with `"Copied!"` confirmation).
  - **Share Link…** (uses `navigator.share({ title, text, url })` *without* `files` when supported).

---

## 4. Recipient Flow (`#s=` on Load & Paste in `+ Import`)

- **Entry points:**
  1. Opening `https://.../#s=<payload>` in a browser.
  2. Pasting a `#s=...` URL directly into **`+ Import`** (critical for iOS users who install to Home Screen later and want to bring a texted link into their installed library).
- **Preview Modal (Never auto-writes on page load):**
  - Displays setlist name + item breakdown (`X chord charts · Y Stage Cards · Z sections`).
  - **My Instrument** selector (`C`, `B♭`, `E♭`, `Bass`), defaulting to current `settings.instrumentTransposition` (`C` on fresh install).
  - **iOS Safari non-standalone notice** (shown only on non-standalone iOS Safari): *"Tap Import & Open to play this gig in Safari now. (Adding to Home Screen later creates a separate library—paste this link in `+ Import` if you install later.)"*
  - **Actions:**
    - **Import & Open Setlist** (primary) → saves instrument choice if changed, merges into Dexie, clears `#s=...` via `history.replaceState`, closes modal, and navigates directly to `SetlistView`.
    - **Cancel** → clears `#s=...` via `history.replaceState` with zero DB writes.
- **Library Merge / Deduplication:**
  - For each shared chord chart:
    - Match existing `Song` by normalized title.
    - If a matching `Song` exists and already has a `Chart` with an identical `rawProgression`, reuse that `Chart` ID.
    - If a matching `Song` exists without an identical progression, attach the shared chord chart as a new sibling `Chart` under that `Song`.
    - Otherwise, create a new `Song` + `Chart`.
  - Always create a fresh `Setlist` with new UUIDs (`updatedAt: Date.now()`), leaving existing PDFs, calibrations, and setlists untouched.

---

## 5. Acceptance Criteria

- [ ] **Unit tests:**
  - Round-trip encode/decode in both `full` and `titles` modes.
  - PDF → sibling `chordChart` fallback with `targetKey` preservation.
  - PDF → `placeholder` fallback when no sibling `chordChart` exists.
  - Malformed and oversized (`> 32 KB` encoded / `> 256 KB` inflated) payload rejection.
  - Recipient import deduplication against an existing `Song` in Dexie.
- [ ] **E2E tests:**
  - Sender opens `SetlistExportModal` → **Share Link / QR** → sees accurate direct/backup/placeholder breakdown, SVG QR renders when `<= 2,200` chars, and **Title-only QR** toggle works when `> 2,200` chars.
  - Opening `#s=...` in a fresh browser shows the incoming preview modal (zero DB writes until confirmed), allows instrument selection, imports into Dexie, opens `SetlistView`, and launches `StageReader` on both a chord chart and a Stage Card placeholder.
  - Pasting the `#s=...` URL into **`+ Import`** triggers the same preview and import flow.
- [ ] **Quality gates:** `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, and `npm run test:e2e` all pass.
