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
- **Offline Storage Persistence:** Click **Enable** so the browser protects your library when disk space runs low.

---

## 2. Add Music

Click **`+ Import`** in the top-right corner of the Library, or drag and drop files onto the window.

### Loose PDFs, Folders & ZIPs
- Drop individual PDFs, a folder of charts, or a `.zip` archive.
- Filenames are cleaned automatically, horn transpositions (`Bb`, `Eb`, `Bass`) are detected when labeled, identical PDFs are deduplicated by SHA-256 hash, and you can assign the batch directly to a **Project**.

### Fakebook Indexes & Scans
1. Click **Manage Books** in the Library sidebar and open the **Shared Indexes** tab.
2. Click **Install** next to the fakebook indexes you use.
3. Switch to **My Books** and drop or pick your PDF scan for each key slot (`C`, `Bb`, `Eb`, or `Bass`).
4. Known scans calibrate their page offset automatically. If a custom scan is off by a few pages, open any tune from that book in Stage Reader and tap **Fix Page** to set an offset (for the whole book, from that page forward, or for a single song) or mark a page missing.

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
3. Use **`+ Section`** to add set dividers and **`+ Placeholder`** for tunes without a chart (rendered on stage as a full-screen Stage Card with title, key, and notes—never skipped).
4. Click a row's source label to swap between editions, or click the edit (pencil) button to add a called key, tempo, stage note, or per-slot horn override.
5. Click **Export** to share or print:
   - **Compact Gig Packet (`.gigbundle`):** Portable HipFolio packet containing only the pages needed for this setlist.
   - **Setlist Sync (`.gigbundle`):** Setlist plus full source PDFs for syncing another HipFolio device.
   - **Merged PDF:** Single printable/universal PDF with optional cover TOC, set dividers, stage cards, horn-specific parts, and vector chord charts.
   - **Individual PDFs (`.zip`):** Numbered per-tune PDFs in a ZIP folder.
   - **Floor Setlist:** Bold 1-page stage-floor PDF (titles, keys, notes—no sheet music).
   - **iGigBook (`.zip`):** Flattened PDF + `.igbset` index.
   - **Copy Plain Text:** Formatted text list for messaging or email.

---

## 5. Stage Reader Controls

Click **`Play Gig`** on a setlist (or click any song in the Library) to open Stage Reader. Controls start hidden so only the music is visible.

### Touch & Pointer
- **Tap Center (middle 50%):** Show or hide the HUD.
- **Tap Left / Right edges (25%):** Turn to the previous or next page/tune.
- **Swipe Left / Right:** Scroll through the horizontal ribbon (default **Horizontal Scroll** mode; switch to **Paged** in Settings or the HUD `⋮` menu if you prefer discrete page snaps).
- **Landscape Orientation:** Displays 2+ page charts as a **2-page spread**.
- **Pinch or Double-Tap:** Zoom in; tap **Reset Zoom** to return to fit view.

### On-Stage Tools
- **Audible Search (`🔍`):** Jump to another slot in the active setlist or pull up any tune from your library. While viewing an audible, a floating **`Return to Setlist`** pill stays on screen so you can jump back in one tap.
- **Session Key / Edition Switch:** Tap the key or **Editions** button in the top HUD to switch to another chart edition or transpose a chord chart on the fly. Stage changes apply only to the current session and do not overwrite saved setlists.
- **Quick-Label Dock (`Label` or `L`):** Available when reading from the Library or a Book; lets you assign keys, tags, credits, and horn transpositions while stepping through charts.
- **Bluetooth Pedals:** Open **Settings → Page-Turn Pedals** and use **Learn** to bind any Bluetooth foot pedal or keyboard key.

### Keyboard Shortcuts
| Key | Action |
| :--- | :--- |
| `→` / `↓` / `PageDown` / `Space` | Next page or tune |
| `←` / `↑` / `PageUp` | Previous page or tune |
| `L` | Toggle Quick-Label Dock (Library / Book reading) |
| `Esc` | Close active popover, dock, drawer, or exit Stage Reader |

---

## 6. Device Sync & Backups

To move music between a laptop, iPad, and phone offline:

1. Open **Transfer & Backup** in the Library sidebar.
2. Pick an export scope: **Full Library**, **Project**, **Setlist**, or **Book Indexes** (toggle **Include PDF & Audio files** off if you only want lightweight `.json` metadata/indexes).
3. Send the `.gigbundle` file via AirDrop, LocalSend, cloud drive, or USB and drop it into **Transfer & Backup** (or **`+ Import`**) on the other device.

Imports merge non-destructively: existing PDFs are skipped by SHA-256 hash, tags and project memberships are combined, recipient device Settings are preserved, and newer PDF page calibrations win.

### Storage Safety Notes
Because there is no cloud account, **your browser's site storage holds your library**:
- Clearing browser **"Site Data"** (or Android **"Clear Storage"**) deletes your local library on that device.
- On iPadOS / iOS, Safari can evict data for regular browser tabs left unopened for 7 days. Installing HipFolio via **Share → Add to Home Screen** and enabling **Offline Storage Persistence** avoids this.
- Export a **Full Library** `.gigbundle` backup periodically and keep it on a computer, external drive, or cloud folder so restoring on a new or reset device takes one file drop.
