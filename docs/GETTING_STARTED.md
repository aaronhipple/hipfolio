# Getting Started

HipFolio runs in your browser at **[aaronhipple.github.io/hipfolio](https://aaronhipple.github.io/hipfolio/)** and works offline once installed. All PDFs, book indexes, chord charts, and setlists are stored locally on your device.

---

## 1. Install as an App

Installing HipFolio to your home screen or desktop enables full-screen reading, offline caching, and stronger browser storage protection:

- **iPad / iPhone (Safari):** Tap **Share** → **Add to Home Screen** → **Add**.
- **Android (Chrome):** Tap the browser menu (`⋮`) → **Install app** (or **Add to Home screen**).
- **Desktop (Chrome / Edge / Brave):** Click the install icon in the address bar → **Install**.

After installing, open **Settings** (or use the first-time setup card) to set:
- **Display Theme:** `System`, `Stage Dark`, or `Daylight`
- **Active Instrument Transposition:** `C (Concert)`, `B♭`, `E♭`, or `Bass`
- **Offline Storage Persistence:** Click **Enable** to request stronger browser storage protection; keep periodic backups because persistence is not a guarantee.

---

## 2. Add Music

Click **`+ Import`** in the top-right corner of the Library, or drag and drop files onto the window.

### Loose PDFs, Folders & ZIPs
- Drop individual PDFs, a folder of charts, or a `.zip` archive.
- Filenames are cleaned automatically, horn transpositions (`Bb`, `Eb`, `Bass`) are detected when labeled, identical PDFs are deduplicated by SHA-256 hash, and you can assign the batch directly to a **Project**.

### Batch Re-Import & Updated PDFs
- Drop a folder, ZIP, or selection of updated PDFs into a **Project**. HipFolio compares hashes and filenames and shows a diff summary: **Unchanged**, **Updated**, **New**, and **Stale** (an older version that was previously replaced).
- **Updated** generally means a matching standalone Chart in the target Project has the same song and horn transposition but a different, not-yet-registered PDF; a new horn edition is **New**. If the different PDF hash is already registered but no active Chart in the target Project references it, classification stops at **New** rather than **Updated**. Updated entries default to **Replace** and also offer **Keep Both** and **Skip**. Replace preserves the Chart ID, setlist references, project membership, tags, and annotation references, and records the old PDF hash for stale re-import detection. It resets the page count from the new PDF, sets the start page to 1, and clears explicit page lists, so review the page range afterward. Stale files are skipped by default.
- Replacing a scan in **Manage Books** records its old PDF hash only on affected charts, preserving unrelated instrument/PDF overrides and page calibration. Project Book re-import marks the old scan **Stale** if an affected chart recorded its hash. A relink is rejected if an affected chart already records the incoming hash as superseded. If no charts are eligible, the relink can proceed: it records no history, provides no stale-classification guarantee, and does not block reactivation.

### Fakebook Indexes & Scans
1. Click **Manage Books** in the Library sidebar and open the **Shared Indexes** tab.
2. Click **Install** next to the fakebook indexes you use.
3. Switch to **My Books** and drop or pick your PDF scan for each key slot (`C`, `Bb`, `Eb`, or `Bass`).
4. Known scans calibrate their page offset automatically. If a custom scan is off by a few pages, open a tune **directly from that Book** in Stage Reader (not from a setlist or audible) and tap **Fix Page** to set an offset for the whole book, from that page forward, or for a single song, or to mark a page missing.

### Chord Charts (`irealb://`)
- Paste an `irealb://…` URL into the **`+ Import`** dialog, or drop an `.html` / `.ireal` playlist file.
- Imported playlists appear under **Chord Books** in the sidebar and transpose live on stage.

### `.igbset` Setlists & `.gigbundle` Backups
- Drop an `.igbset` file (alone or together with its flattened `.pdf`) into **`+ Import`** to create the setlist and slice or match its entries.
- Drop a `.gigbundle` archive into **`+ Import`** or **Transfer & Backup** to merge a backup or band packet from another device.

---

## 3. Organize Your Library

- **Projects:** Group charts and books by band (`Friday Quartet`, `Soul Band`) from the sidebar without duplicating underlying PDFs.
- **Bulk Actions:** Check multiple rows (on phones, tap **Select** in the list header or long-press a row) to open the bottom action bar. From there you can batch-edit metadata (`Edit…`), open a tagging queue in Stage Reader (`Label`), combine duplicate song entries (`Merge`), add to a setlist, assign to a project, or delete. Press `Esc` or **Clear** to exit selection.
- **Duplicates:** Click **Duplicates** in the sidebar footer to review and merge songs with matching or similar titles.

---

## 4. Build & Export Setlists

1. Click **`+ New Setlist`** in the sidebar.
2. Add tunes from the Library picker, or click **`Paste Setlist`** to paste a plain-text list from an email or text message. Numbered lines, set headers (`SET 1`, `EXTRAS`), keys (`Eb`, `Gm`), tempos, and notes are parsed automatically.
3. Use **`+ Section`** to add set dividers and **`+ Placeholder`** for tunes without a chart. Placeholders render as high-contrast Stage Cards with title, key, and notes: full-stage in Paged mode and as tiles in ribbon modes. Next and Previous activate every section and placeholder in order in Horizontal, Vertical, and Paged modes. A landscape 2-page horizontal turn stops on the first boundary it reaches instead of skipping an item.
4. Click a row's source label to swap between editions, or click the edit (pencil) button to add a called key, tempo, stage note, or per-slot horn override.
5. Rearrange the set in the editor by dragging rows or using **Move item up/down**. These changes save to the setlist. Use the row's **Open in Stage Reader** button to start at that spot.
6. Click **Export** to share or print:
   - **Compact Gig Packet (`.gigbundle`):** Self-contained HipFolio packet containing only the pages needed for this setlist plus live chord charts; it does not include annotations or audio.
   - **Setlist Sync (`.gigbundle`):** Lightweight **metadata-only** setlist sync for a device that already has the required books/PDFs. To transfer full source scans, use **Transfer & Backup → Setlist** with **Include PDF & Audio files** enabled instead.
   - **Merged PDF:** Single printable/universal PDF with optional cover TOC, set dividers, stage cards, horn-specific parts, and vector chord charts.
   - **Individual PDFs (`.zip`):** Numbered per-tune PDFs in a ZIP folder.
   - **Floor Setlist:** Bold, high-contrast stage-floor PDF (titles, keys, notes—no sheet music), normally one page with continuation pages when a long set needs them.
   - **iGigBook (`.zip`):** Flattened PDF + `.igbset` index.
   - **Copy Plain Text:** Formatted text list for messaging or email.

Compact Gig Packets and the four PDF export formats leave out Stage annotations and warn when an included chart has marks. Use Full, Project, or Setlist transfer to keep annotations with the charts in scope.

**Audition a chart before adding:** In the editor’s **Library Charts** picker (**Add Charts** on a phone), search or prioritize a Project. Tap the **Preview** eye icon to the left of `+` to see the edition that row would add. For a song with several charts, expand the song to preview a different edition. Turn pages with the arrow buttons, swipe left or right, or press the arrow keys. Choose **Add to Setlist** to append that edition and return to the same picker, or close the preview (or press `Esc`) to go back without adding. Tap `+` to add directly without previewing.

**Add while browsing:** Open a chart from the Library, a Project, or a Book. Show the reader controls and choose **More reader controls → Add to Setlist**, select a saved setlist, then confirm. This appends the chart currently on screen and keeps you on the same page. The action isn’t available during setlist playback or while viewing an Audible.

---

## 5. Stage Reader Controls

Click **`Play Gig`** on a setlist (or click any song in the Library) to open Stage Reader. Controls start hidden so only the music is visible.

### Reading Modes & Touch
- **Reading Modes:** **Horizontal Scroll** (default), **Vertical Scroll**, and **Paged**. Change the mode in Settings or, for PDF reading, use the HUD `⋮` mode control to cycle **Horizontal → Vertical → Paged**. The HUD mode control is hidden on chord charts.
- **Tap Zones at Fit Zoom (Horizontal / Paged):** Tap the left 25% for the previous page/tune, the center 50% to show or hide the HUD, and the right 25% for the next page/tune.
- **Tap Zones at Fit Zoom (Vertical):** Tap the top 30% for the previous page/tune, the center 40% to show or hide the HUD, and the bottom 30% for the next page/tune. While zoomed, viewport taps toggle the HUD instead of turning pages.
- **Swipe:** Horizontal Scroll scrolls the horizontal ribbon. At fit zoom, Vertical Scroll uses vertical swipes to scroll and left/right swipes to jump tunes; Paged uses left/right swipes for page turns.
- **Landscape Orientation:** Displays 2+ page charts as a **2-page spread**. In portrait, 2+ page charts can show an optional, dismissible rotate cue.
- **Zoom:** Pinch is available on PDF slides. In Paged mode, double-tap/double-click also toggles zoom; the dedicated touch double-tap handler is not available from fit zoom in Horizontal/Vertical Scroll, so use pinch there (or Ctrl+wheel on desktop). Tap **Reset Zoom** to return to fit view.

### On-Stage Tools
- **Audible Search (`🔍`):** Jump to another slot in the active setlist or pull up any tune from your library. While viewing an audible, a floating **`Return to Setlist`** pill stays on screen so you can jump back in one tap.
- **Session Key / Edition Switch:** For **chord charts**, tap the key control in the HUD to transpose live across all 12 keys and pick a horn transposition; you can optionally save a preferred chart key or write the called key to the setlist slot. For **static PDFs**, use **Editions** to switch to any available sibling edition and watch the called-key **PLAY IN X** banner when the setlist key differs from the PDF's written key. Stage changes apply only to the current session unless you explicitly save a default chord-chart key or setlist target key.
- **Static 12-key PDFs:** A PDF-level `twelveKeyLayout` can already affect resolved pages using the slot/chart key and PDF instrument. Stage has no general static-PDF key picker and does not use Book-level layouts. Merged/individual/iGigBook PDF exports honor the Book-level fallback; **Compact Gig Packet does not**, so its page selection can differ for Book-only layouts. Further [static 12-key PDF work](./specs/06-static-twelve-key-pdf-stage.md) is deferred due to encrypted-source, circumvention, and other IP concerns; the MusicXML spike is also larger than desired. Existing layout metadata and resolver/export behavior stay intact.
- **Planned, not shipped:** [Chart arrangement notes and external reference links](./specs/07-chart-arrangement-notes-links.md). Links to music services such as YouTube Music and Spotify are the lightweight alternative to local reference audio.
- **Deferred for now:** [Local reference audio](./specs/05-reference-audio.md) import, attachments, and playback. Existing legacy audio records and bundle fields remain; no new local audio workflow is planned.
- **Quick-Label Dock (`Label` or `L`):** Available when reading from the Library or a Book; lets you assign keys, tags, credits, and horn transpositions while stepping through charts.
- **Bluetooth Pedals:** Open **Settings → Page-Turn Pedals** and use **Learn** to bind any Bluetooth foot pedal or keyboard key.
- **Stage Annotations (experimental):** Opt in under **Settings → Experimental Features → Stage Annotations**, then open a PDF chart and choose **Annotate** in the Stage HUD. Drag with **Pen** or **Highlighter**. With **Text** active, tap blank space to add a label or tap a label to select it. Drag the selected label to move it, or use **Edit** to change its wording or size. Use **Text size** to preview Small, Medium, Large, or Extra large before saving. Nonblank text saves only with the text editor’s **Done** button or `Enter`; **Cancel**, leaving the editor, or turning the page discards the draft. **Color** sets the shared ink color for new Pen, Highlighter, and Text marks; editing or moving a label keeps its original color. With **Eraser**, tap near a mark or sweep over several marks. Each sweep removes whole marks and counts as one **Undo**. Existing D.S. and Coda stamps still display and can be erased; use Text to add new cues. **Undo** cancels a draft first, or reverses the last saved edit in this session. Use **Previous Page** and **Next Page** to stay within the chart and keep Undo history. The Stage HUD’s **Done** or switching tunes clears it. While editing, use two fingers to pinch or pan. Saved marks stay with their page in that chart across layouts and reloads. The setting is off by default and local to this installation; switching it off hides marks without deleting them.

### Keyboard Shortcuts
| Key | Action |
| :--- | :--- |
| `→` / `↓` / `PageDown` / `Space` | Next page or tune |
| `←` / `↑` / `PageUp` | Previous page or tune |
| `L` | Toggle Quick-Label Dock (Library / Book reading) |
| `Esc` | Close the annotation palette or cancel a draft first; otherwise close the active popover, dock, drawer, annotation session, or reader |

---

## 6. Offline Device Transfer & Backups

HipFolio has no accounts or automatic cloud sync. Moving music between a laptop, iPad, and phone is a manual export/import transfer:

1. Open **Transfer & Backup** in the Library sidebar.
2. Pick an export scope: **Full Library**, **Project**, **Setlist**, or **Book Indexes** (toggle **Include PDF & Audio files** off if you only want lightweight `.json` metadata/indexes).
3. Send the resulting `.gigbundle` or `.json` file via AirDrop, LocalSend, cloud drive, or USB and drop it into **Transfer & Backup** (or **`+ Import`**) on the other device.

In **Include PDF & Audio files**, “Audio” refers only to existing legacy audio blobs in scopes that carry them, not an audio import or playback feature. Setlist exports include no audio.

Imports merge non-destructively: existing PDF binary blobs are skipped by SHA-256 hash, while tags and project memberships are combined. Existing recipient Settings are preserved; a Full backup can supply Settings when no local Settings record exists. For a matching PDF hash, strictly newer incoming `updatedAt` replaces page anchors/missing-page calibration; otherwise nonempty local calibration is kept and empty local fields are backfilled from the import.

### Storage Safety Notes
Because there is no cloud account, **your browser's site storage holds your library**:
- Clearing browser **"Site Data"** (or Android **"Clear Storage"**) deletes your local library on that device.
- On iPadOS / iOS, Safari can evict data for regular browser tabs left unopened for 7 days. Installing HipFolio via **Share → Add to Home Screen** and enabling **Offline Storage Persistence** reduces that risk, but it does not guarantee storage will never be evicted.
- Export a **Full Library** `.gigbundle` backup periodically and keep it on a computer, external drive, or cloud folder so restoring on a new or reset device takes one file drop.
