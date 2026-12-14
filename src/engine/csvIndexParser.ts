export interface ParsedCsvIndexEntry {
  title: string;
  startPage: number;
  pageCount: number;
  key?: string;
  composer?: string;
  lyricist?: string;
  year?: number;
}

interface RawCsvEntry extends ParsedCsvIndexEntry {
  pageCountOmitted: boolean;
}

function detectDelimiter(text: string): ',' | ';' {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let firstLine = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (ch === '\n' || ch === '\r')) {
      firstLine = cleaned.slice(0, i);
      break;
    }
  }
  if (!firstLine) firstLine = cleaned;

  let commas = 0;
  let semicolons = 0;
  inQuotes = false;

  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') commas++;
      else if (ch === ';') semicolons++;
    }
  }

  return semicolons > commas ? ';' : ',';
}

function parseCsvRows(text: string, delimiter: string): string[][] {
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;
  let i = 0;
  const len = cleaned.length;

  while (i < len) {
    const char = cleaned[i];

    if (inQuotes) {
      if (char === '"') {
        if (i + 1 < len && cleaned[i + 1] === '"') {
          currentCell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      currentCell += char;
      i++;
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      i++;
      continue;
    }

    if (char === delimiter) {
      currentRow.push(currentCell);
      currentCell = '';
      i++;
      continue;
    }

    if (char === '\r') {
      if (i + 1 < len && cleaned[i + 1] === '\n') {
        i++;
      }
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
      i++;
      continue;
    }

    if (char === '\n') {
      currentRow.push(currentCell);
      rows.push(currentRow);
      currentRow = [];
      currentCell = '';
      i++;
      continue;
    }

    currentCell += char;
    i++;
  }

  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    rows.push(currentRow);
  }

  return rows;
}

function normalizeHeader(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/**
 * Parses a CSV fakebook index into structured song/chart entries.
 *
 * Supports:
 * - Comma (`,`) or semicolon (`;`) delimiter auto-detection from header line
 * - RFC-4180 quoted fields and escaped quotes (`""`)
 * - Flexible headers:
 *   - Title: `title`, `song`, `name`
 *   - Start Page: `page`, `startpage`, `start_page`
 *   - Page Count: `pages`, `pagecount`, `page_count`
 *   - Metadata: `key`, `composer`, `lyricist`, `year`
 * - When pageCount is omitted, infers it from consecutive entries:
 *   `nextEntry.startPage - currentEntry.startPage` (clamped >= 1, defaulting to 1 for last entry).
 */
export function parseCsvIndex(csvText: string): ParsedCsvIndexEntry[] {
  if (!csvText?.trim()) {
    return [];
  }

  const delimiter = detectDelimiter(csvText);
  const rows = parseCsvRows(csvText, delimiter);

  let headerRowIdx = -1;
  for (let r = 0; r < rows.length; r++) {
    if (rows[r].some((c) => c.trim().length > 0)) {
      headerRowIdx = r;
      break;
    }
  }

  if (headerRowIdx === -1) {
    return [];
  }

  const headerRow = rows[headerRowIdx];
  let titleIdx = -1;
  let pageIdx = -1;
  let pageCountIdx = -1;
  let keyIdx = -1;
  let composerIdx = -1;
  let lyricistIdx = -1;
  let yearIdx = -1;

  for (let c = 0; c < headerRow.length; c++) {
    const norm = normalizeHeader(headerRow[c]);
    if (norm === 'title' || norm === 'song' || norm === 'name') {
      titleIdx = c;
    } else if (norm === 'page' || norm === 'startpage') {
      pageIdx = c;
    } else if (norm === 'pages' || norm === 'pagecount') {
      pageCountIdx = c;
    } else if (norm === 'key') {
      keyIdx = c;
    } else if (norm === 'composer') {
      composerIdx = c;
    } else if (norm === 'lyricist') {
      lyricistIdx = c;
    } else if (norm === 'year') {
      yearIdx = c;
    }
  }

  if (titleIdx === -1 || pageIdx === -1) {
    throw new Error(
      "CSV must include a title header ('title', 'song', 'name') and a page header ('page', 'startpage', 'start_page')",
    );
  }

  const rawEntries: RawCsvEntry[] = [];

  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row.some((cell) => cell.trim().length > 0)) {
      continue;
    }

    const rawTitle = row[titleIdx]?.trim() ?? '';
    if (!rawTitle) {
      continue;
    }

    const rawPage = row[pageIdx]?.trim() ?? '';
    const startPage = parseInt(rawPage, 10);
    if (Number.isNaN(startPage)) {
      continue;
    }

    let pageCountOmitted = true;
    let pageCount = 1;

    if (pageCountIdx !== -1) {
      const rawCount = row[pageCountIdx]?.trim();
      if (rawCount && rawCount.length > 0) {
        const parsedCount = parseInt(rawCount, 10);
        if (!Number.isNaN(parsedCount) && parsedCount >= 1) {
          pageCount = parsedCount;
          pageCountOmitted = false;
        }
      }
    }

    const key = keyIdx !== -1 ? row[keyIdx]?.trim() || undefined : undefined;
    const composer = composerIdx !== -1 ? row[composerIdx]?.trim() || undefined : undefined;
    const lyricist = lyricistIdx !== -1 ? row[lyricistIdx]?.trim() || undefined : undefined;

    let year: number | undefined;
    if (yearIdx !== -1) {
      const rawYear = row[yearIdx]?.trim();
      if (rawYear) {
        const parsedYear = parseInt(rawYear, 10);
        if (!Number.isNaN(parsedYear)) {
          year = parsedYear;
        }
      }
    }

    rawEntries.push({
      title: rawTitle,
      startPage,
      pageCount,
      pageCountOmitted,
      key,
      composer,
      lyricist,
      year,
    });
  }

  // Infer missing pageCounts from the next entry's startPage
  for (let i = 0; i < rawEntries.length; i++) {
    if (rawEntries[i].pageCountOmitted) {
      if (i < rawEntries.length - 1) {
        const diff = rawEntries[i + 1].startPage - rawEntries[i].startPage;
        rawEntries[i].pageCount = Math.max(1, diff);
      } else {
        rawEntries[i].pageCount = 1;
      }
    }
  }

  return rawEntries.map(({ pageCountOmitted: _, ...entry }) => entry);
}
