# Getting Started with HipFolio

HipFolio runs directly in your browser at **[aaronhipple.github.io/hipfolio](https://aaronhipple.github.io/hipfolio/)** and works **100% offline** once installed. Everything—PDFs, indexes, chord charts, and setlists—lives locally on your device.

---

## 1. Install HipFolio for Offline Use

Installing HipFolio to your home screen or desktop gives you full-screen stage mode, reliable offline caching, and stronger storage persistence.

- **iPad / iPhone (Safari):** Open HipFolio in Safari → tap the **Share** button → **Add to Home Screen** → **Add**.
- **Android (Chrome):** Open HipFolio in Chrome → tap the browser menu (`⋮`) → **Install app** (or **Add to Home screen**).
- **Desktop (Chrome / Edge / Brave):** Click the install icon in the address bar → **Install**.

> **Tip:** Open **Settings** after installing to pick your **Default Instrument** (`C`, `B♭`, `E♭`, or `Bass`), **Theme** (`Dark`, `Daylight`, or `System`), and confirm **Persistent Storage** is enabled.

---

## 2. Add Your Music

Click **`+ Import`** in the top-right corner of the Library (or drag and drop files/folders directly onto the window):

### Loose PDFs, Folders & Project Books
- Drop individual PDFs, a `.zip` of charts, or an entire folder of charts at once.
- HipFolio automatically cleans noisy filenames, detects horn transpositions (`Bb`, `Eb`, `Bass`), deduplicates identical PDFs by SHA-256 hash, and lets you assign the batch to a **Project** (e.g., `Jazz Quartet`, `Soul Band`).

### Fakebook Indexes & Scans
1. Click **Manage Books** in the Library sidebar → open the **Shared Indexes** tab.
2. Install the curated indexes for the fakebooks you own.
3. Switch to **My Books** and drop or pick your PDF scan(s) for each book (`C`, `B♭`, `E♭`, or `Bass`). Known scans auto-calibrate their page offsets; for any custom scan, open a tune in Stage Reader and use **Fix Page** to calibrate it once.

### Interactive Chord Charts (`irealb://`)
- Paste an `irealb://…` link directly into the **Import Music** dialog, or drop an `.html` / `.ireal` chord-chart playlist file.
- Imported playlists appear as top-level **Chord Books** in the sidebar and can be transposed live to any key or horn on stage.

### Portable Setlists (`.igbset`)
- Drop an `.igbset` file (alone or paired with its flattened `.pdf`) into **Import Music** to import the setlist and automatically link every tune.

---

## 3. Build a Setlist in 60 Seconds

1. Click **`+ New Setlist`** in the sidebar.
2. Add tunes by searching the left-hand Library picker—or click **`Paste Setlist`** to paste a text list from an email/SMS (numbered lists, `SET 1` / `SET 2` headers, keys like `Eb` or `Gm`, tempos, and notes parse automatically).
3. Click any row's source badge to open **Choose Chart**—swap between sibling editions (different fakebooks, standalone scans, or chord charts) or click **Make Chartless** to turn a tune into a high-contrast Stage Card.
4. Click **Export** to generate:
   - **Merged Setlist PDF** (cover sheet, set breaks, horn-specific PDFs, and crisp vector chord charts),
   - **Floor Setlist (1-Page Print)** (bold giant-font wedge-monitor list with no sheet music),
   - **Portable Packet (`.zip`)** (flattened PDF + `.igbset`), or
   - **Copy Plain Text** for texting or emailing the band.

---

## 4. On Stage (Stage Reader Cheat Sheet)

Tap **`Play Gig ▶`** on any setlist (or tap any chart in your Library) to enter the distraction-free Stage Reader. The HUD starts hidden so you only see music.

### Touch & Mouse Controls
- **Tap Center (50%):** Show / hide the HUD.
- **Tap Left (25%) / Right (25%):** Previous / next page or tune.
- **Swipe Left / Right:** Smooth horizontal page turns (default **Horizontal** mode; switch to **Paged** in the HUD or Settings if you prefer discrete taps).
- **Double-Tap / Pinch:** Zoom in cleanly (with vector-sharp re-rendering in Paged mode); tap **Reset Zoom** when done.
- **Rotate Landscape:** Automatically switches 2+ page charts to a **2-page spread**.

### Stage Tools
- **Call an Audible (`🔍`):** Open the drawer to jump to any tune in the current setlist or search your entire library. A floating **`Audible · Return to Setlist`** pill stays visible even when the HUD is hidden so you can snap back to your set in one tap.
- **Switch Edition / Key / Horn:** Tap the key/edition pill in the top HUD to peek at another sibling chart or transpose a chord chart on the fly—stage overrides are session-only and never overwrite your saved setlist or global settings.
- **Quick-Label Dock (`Label` button or `L` key):** Tag keys, styles, composers, and horn transpositions rapidly while flipping through charts without leaving the reader.
- **Bluetooth Page-Turn Pedals:** Open **Settings → Page-Turn Pedals** and use **Learn Mode** to bind any Bluetooth pedal or keyboard key.

### Desktop Keyboard Shortcuts
| Key | Action |
| :--- | :--- |
| `→` / `↓` / `PageDown` / `Space` | Next page / tune |
| `←` / `↑` / `PageUp` | Previous page / tune |
| `L` | Toggle Quick-Label Dock |
| `Esc` | Close active modal, drawer, or dock |

---

## 5. Sync Laptop ↔ iPad ↔ Phone Offline

HipFolio uses portable **`.gigbundle`** archives (streaming ZIPs with SHA-256 verification) so you can prep on a desktop and transfer offline over **AirDrop**, **LocalSend**, USB, or cloud drive:

1. Open **Transfer & Backup** from the Library sidebar.
2. Choose an export scope:
   - **Full Library:** Everything (books, PDFs, songs, charts, projects, setlists, and settings).
   - **Project:** One band's charts, books, setlists, and PDFs.
   - **Setlist:** One gig's setlist plus all referenced standalone & fakebook PDFs.
   - **Book Indexes:** Any checked subset of books + song metadata (lightweight `.json`, or toggle **Include PDF & Audio files** to bundle the linked scans).
3. Transfer the file to your other device and drop it into **Transfer & Backup → Import** (or **`+ Import`**).

> **Safe Non-Clobbering Merge:** Importing a `.gigbundle` deduplicates songs and charts automatically, unions tags and project memberships, skips PDFs already on the device, preserves your recipient device's Settings, and keeps the newest calibrated page offsets for each PDF.

---

## 6. Keeping Your Library Safe (Browser Storage & Backups)

Because HipFolio is 100% local-first with no cloud account, **your browser's site data *is* your library**. Keep these browser behaviors in mind:

- **Clearing "Site Data" or Android "Clear Storage / App Data" erases your library.** Clearing only *"Cached images and files"* usually preserves IndexedDB/OPFS, but clearing site data or uninstalling the browser wipes all local PDFs, indexes, and setlists on that device.
- **iPadOS / iOS Safari 7-day eviction:** Safari can automatically clear storage for regular browser tabs that haven't been visited in 7 days. Installing HipFolio via **Share → Add to Home Screen** avoids this limit.
- **Enable Persistent Storage:** Visit **Settings → Storage** to request persistent storage so the browser won't silently evict your library when disk space runs low.
- **Keep a `.gigbundle` backup:** After major library imports or setlist edits, export a **Full Library** `.gigbundle` from **Transfer & Backup** and save it on your laptop, iCloud Drive, Google Drive, or USB drive. Restoring on a new or wiped device takes one drop.

