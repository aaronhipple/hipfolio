export interface ParsedIrealChord {
  raw: string; // e.g. "F#-7b5/C", "C^7", "G7alt", "n" (no chord), "p" (slash/repeat), "x" (1-bar repeat), "r" (2-bar repeat), "W" (invisible root)
  root?: string; // "C", "C#", "Db", ..., "B"
  quality?: string; // "^7", "-7", "7", "h7", "o7", "sus", "69", "7alt", etc.
  bass?: string; // "C", "F#", "Bb", etc. (after '/')
  alternate?: ParsedIrealChord; // parenthetical alternate chord e.g. "(Bb7)"
  small?: boolean; // preceded by 's' (small chord) until 'l' (large/normal)
  kind: 'chord' | 'no-chord' | 'slash' | 'repeat-one' | 'repeat-two';
}

export interface ParsedIrealMeasure {
  openBarline?: '|' | '[' | '{';
  closeBarline?: '|' | ']' | '}' | 'Z';
  section?: string; // e.g. 'A', 'B', 'C', 'D', 'V', 'i'
  timeSignature?: string; // e.g. '4/4', '3/4', '6/8', '5/4', '7/4', '2/2', '12/8'
  ending?: string; // e.g. '1', '2', '3' (from N1, N2, N3)
  segno?: boolean; // 'S'
  coda?: boolean; // 'Q'
  fermata?: boolean; // 'f'
  fine?: boolean; // '<Fine>' or 'U'
  texts: string[]; // e.g. ['Break', 'D.C. al Fine'] from `<...>`
  chords: ParsedIrealChord[];
  systemBreakBefore?: boolean; // 'Y' vertical spacer / explicit system break
}

export interface IrealCellText {
  text: string;
  position: 'above' | 'below';
}

export interface IrealGridCell {
  openBarline?: '|' | '[' | '{';
  closeBarline?: '|' | ']' | '}' | 'Z';
  section?: string; // 'A', 'B', 'C', 'D', 'V', 'i' (render 'i' as 'in')
  timeSignature?: string; // '4/4', '3/4', '5/4', '6/4', '6/8', etc.
  ending?: string; // '1', '2', '3' (N1, N2, N3)
  segno?: boolean; // 'S'
  coda?: boolean; // 'Q'
  fermata?: boolean; // 'f' or 'U'
  chord?: ParsedIrealChord; // main chord in this 1/16th cell (or undefined if blank space cell)
  alternateChord?: ParsedIrealChord; // floating chord ABOVE this cell (from `(Bb-7)`)
  texts: IrealCellText[]; // `<*NN...>` (NN >= 50 -> 'above', else 'below') or plain `<...>` -> 'below'
}

export interface IrealGridRow {
  cells: IrealGridCell[]; // up to 16 cells
  verticalGapBefore?: boolean; // true when 'Y' appeared before/at start of this row
}

export interface ParsedIrealSong {
  title: string;
  composer: string;
  style: string;
  key: string; // raw key string e.g. "C", "Bb", "E-", "F#-"
  rawProgression: string; // unscrambled progression string
  tempo?: number;
  repeats?: number;
}

export interface ParsedIrealPlaylist {
  name?: string; // e.g. "Jazz 1460" (if playlist URL)
  songs: ParsedIrealSong[];
}

const IREAL_OBFUSCATION_PREFIX = '1r34LbKcu7';

const TIME_SIGNATURE_MAP: Record<string, string> = {
  T44: '4/4',
  T34: '3/4',
  T24: '2/4',
  T54: '5/4',
  T64: '6/4',
  T74: '7/4',
  T22: '2/2',
  T32: '3/2',
  T68: '6/8',
  T98: '9/8',
  T12: '12/8',
};

const CHORD_QUALITY_PART =
  '(?:add(?:13|11|9|4|2)|sus(?:4|2)?|alt|maj(?:13|11|9|7)?|min(?:13|11|9|7|6)?|dim(?:7)?|aug|\\^|[-+ho]|b(?:13|9|6|5)|#(?:11|9|5)|69|13|11|9|7|6|5|2|m)';

const FULL_CHORD_REGEX = new RegExp(
  `^([A-G][#b]?)((?:${CHORD_QUALITY_PART})*)(?:\\/([A-G][#b]?))?$`,
);

const PREFIX_CHORD_REGEX = new RegExp(
  `^([A-G][#b]?)((?:${CHORD_QUALITY_PART})*)(?:\\/([A-G][#b]?))?`,
);

/**
 * Unscrambles an iReal Pro obfuscated progression string (`1r34LbKcu7...`).
 * Performs the verified 50-character block swap and expands shorthand tokens.
 */
export function unscrambleIrealProgression(obfuscated: string): string {
  let s = obfuscated.startsWith(IREAL_OBFUSCATION_PREFIX)
    ? obfuscated.slice(IREAL_OBFUSCATION_PREFIX.length)
    : obfuscated;

  let result = '';

  while (s.length > 50) {
    const block = s.slice(0, 50);
    s = s.slice(50);

    if (s.length < 2) {
      result += block;
      break;
    }

    const chars = block.split('');
    for (let i = 0; i < 5; i++) {
      const tmp = chars[i];
      chars[i] = chars[49 - i];
      chars[49 - i] = tmp;
    }
    for (let i = 10; i < 24; i++) {
      const tmp = chars[i];
      chars[i] = chars[49 - i];
      chars[49 - i] = tmp;
    }
    result += chars.join('');
  }

  result += s;

  return result.replace(/XyQ/g, '   ').replace(/LZ/g, ' |').replace(/Kcl/g, '| x');
}

function safeDecodeURIComponent(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input.replace(/%([0-9A-Fa-f]{2})/g, (match, hex: string) => {
      try {
        return decodeURIComponent(match);
      } catch {
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
    });
  }
}

function unescapeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

/**
 * Normalizes trailing article titles like "Shadow Of Your Smile, The" -> "The Shadow Of Your Smile"
 * while leaving natural titles like "Autumn Leaves" untouched.
 */
function normalizeIrealTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (!trimmed) return 'Untitled';

  const articleMatch = trimmed.match(/^(.+),\s*(The|A|An)$/i);
  if (articleMatch) {
    return `${articleMatch[2]} ${articleMatch[1].trim()}`;
  }
  return trimmed;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return undefined;
}

function parseSingleIrealUrl(rawUrl: string): ParsedIrealPlaylist | null {
  const trimmed = rawUrl.trim();
  const schemeMatch = trimmed.match(/^(irealb|irealbook):\/\//i);
  if (!schemeMatch) return null;

  const isLegacy = schemeMatch[1].toLowerCase() === 'irealbook';
  const payload = safeDecodeURIComponent(trimmed.slice(schemeMatch[0].length));
  if (!payload) return null;

  const segments = payload.split('===').filter((seg) => seg.length > 0);
  if (segments.length === 0) return null;

  let playlistName: string | undefined;
  const lastSeg = segments[segments.length - 1];
  const lastEqualsCount = (lastSeg.match(/=/g) ?? []).length;
  if (lastEqualsCount < 5) {
    playlistName = lastSeg.trim() || undefined;
    segments.pop();
  }

  const songs: ParsedIrealSong[] = [];

  for (const segment of segments) {
    const parts = segment.split('=');
    if (parts.length < 6) continue;

    let title: string;
    let composer: string;
    let style: string;
    let key: string;
    let progRaw: string;
    let tempo: number | undefined;
    let repeats: number | undefined;

    if (isLegacy && parts.length === 6 && !parts[5].startsWith(IREAL_OBFUSCATION_PREFIX)) {
      // Legacy irealbook:// format: title=composer=style=key=n=progression
      title = normalizeIrealTitle(parts[0] ?? '');
      composer = (parts[1] ?? '').trim();
      style = (parts[2] ?? '').trim();
      key = (parts[3] ?? '').trim() || 'C';
      progRaw = parts[5] ?? '';
    } else {
      // Modern irealb:// format:
      // [title, composer, _unused, style, key, _unused2, obfuscatedProgression, _compStyle?, tempo?, repeats?]
      title = normalizeIrealTitle(parts[0] ?? '');
      composer = (parts[1] ?? '').trim();
      style = (parts[3] ?? '').trim();
      key = (parts[4] ?? '').trim() || 'C';
      progRaw = parts[6] ?? '';
      tempo = parsePositiveInt(parts[8]);
      repeats = parsePositiveInt(parts[9]);
    }

    const rawProgression = progRaw.startsWith(IREAL_OBFUSCATION_PREFIX)
      ? unscrambleIrealProgression(progRaw)
      : progRaw;

    songs.push({
      title,
      composer,
      style,
      key,
      rawProgression,
      ...(tempo !== undefined ? { tempo } : {}),
      ...(repeats !== undefined ? { repeats } : {}),
    });
  }

  if (songs.length === 0) return null;

  return {
    ...(playlistName ? { name: playlistName } : {}),
    songs,
  };
}

/**
 * Parses either a raw `irealb://` / `irealbook://` URL, forum BBCode
 * `[url=irealb://...]Title[/url]` snippets, or an HTML string containing
 * one or more `href="irealb://..."` / `href="irealbook://..."` links.
 */
export function parseIrealInput(input: string): ParsedIrealPlaylist[] {
  if (!input?.trim()) return [];

  const urls: string[] = [];

  // 1. Check for HTML href attributes first
  const hrefRegex = /href\s*=\s*["']((?:irealb|irealbook):\/\/[^"']+)["']/gi;
  let match: RegExpExecArray | null = hrefRegex.exec(input);
  while (match !== null) {
    urls.push(unescapeHtmlEntities(match[1]));
    match = hrefRegex.exec(input);
  }

  // 2. Check for forum BBCode [url=irealb://...]Title[/url] tags
  if (urls.length === 0) {
    const bbcodeRegex = /\[url\s*=\s*["']?((?:irealb|irealbook):\/\/[^"'\]]+)["']?\s*\]/gi;
    let bbMatch: RegExpExecArray | null = bbcodeRegex.exec(input);
    while (bbMatch !== null) {
      urls.push(unescapeHtmlEntities(bbMatch[1].trim()));
      bbMatch = bbcodeRegex.exec(input);
    }
  }

  // 3. Fall back to raw irealb:// or irealbook:// URLs in text
  if (urls.length === 0) {
    const trimmed = input.trim();
    if (/^(?:irealb|irealbook):\/\//i.test(trimmed)) {
      // Split on newlines in case multiple URLs were pasted
      for (const line of trimmed.split(/\r?\n/)) {
        const clean = line.trim();
        if (/^(?:irealb|irealbook):\/\//i.test(clean)) {
          urls.push(clean);
        }
      }
    } else {
      const inlineRegex = /(?:irealb|irealbook):\/\/[^\s"'<>\]]+/gi;
      let inlineMatch: RegExpExecArray | null = inlineRegex.exec(input);
      while (inlineMatch !== null) {
        urls.push(inlineMatch[0]);
        inlineMatch = inlineRegex.exec(input);
      }
    }
  }

  const playlists: ParsedIrealPlaylist[] = [];
  for (const url of urls) {
    const parsed = parseSingleIrealUrl(url);
    if (parsed) {
      playlists.push(parsed);
    }
  }

  return playlists;
}

/**
 * Parses a single iReal Pro chord token into a structured `ParsedIrealChord`.
 */
export function parseIrealChord(token: string, small?: boolean): ParsedIrealChord | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  const smallProp = small ? { small: true } : {};

  if (trimmed === 'n') {
    return { raw: 'n', kind: 'no-chord', ...smallProp };
  }
  if (trimmed === 'p') {
    return { raw: 'p', kind: 'slash', ...smallProp };
  }
  if (trimmed === 'x') {
    return { raw: 'x', kind: 'repeat-one', ...smallProp };
  }
  if (trimmed === 'r') {
    return { raw: 'r', kind: 'repeat-two', ...smallProp };
  }
  if (trimmed === 'W') {
    return { raw: 'W', kind: 'chord', ...smallProp };
  }

  const invisibleRootMatch = trimmed.match(/^W\/([A-G][#b]?)$/);
  if (invisibleRootMatch) {
    return {
      raw: trimmed,
      bass: invisibleRootMatch[1],
      kind: 'chord',
      ...smallProp,
    };
  }

  const chordMatch = trimmed.match(FULL_CHORD_REGEX);
  if (!chordMatch) return null;

  const root = chordMatch[1];
  const quality = chordMatch[2] || undefined;
  const bass = chordMatch[3] || undefined;

  return {
    raw: trimmed,
    root,
    ...(quality ? { quality } : {}),
    ...(bass ? { bass } : {}),
    kind: 'chord',
    ...smallProp,
  };
}

function createEmptyMeasure(): ParsedIrealMeasure {
  return {
    texts: [],
    chords: [],
  };
}

function hasMeasureContent(measure: ParsedIrealMeasure): boolean {
  return (
    measure.chords.length > 0 ||
    measure.texts.length > 0 ||
    Boolean(measure.section) ||
    Boolean(measure.timeSignature) ||
    Boolean(measure.ending) ||
    Boolean(measure.segno) ||
    Boolean(measure.coda) ||
    Boolean(measure.fermata) ||
    Boolean(measure.fine)
  );
}

function hasMeasureAnything(measure: ParsedIrealMeasure): boolean {
  return (
    hasMeasureContent(measure) || Boolean(measure.openBarline) || Boolean(measure.closeBarline)
  );
}

/**
 * Parses an unscrambled iReal Pro progression string into an array of structured measures.
 */
export function parseIrealProgression(rawProgression: string): ParsedIrealMeasure[] {
  if (!rawProgression) return [];

  const measures: ParsedIrealMeasure[] = [];
  let current = createEmptyMeasure();
  let smallMode = false;
  let pendingSystemBreak = false;

  const applyPendingSystemBreak = () => {
    if (pendingSystemBreak) {
      current.systemBreakBefore = true;
      pendingSystemBreak = false;
    }
  };

  const flushCurrent = () => {
    if (hasMeasureAnything(current)) {
      measures.push(current);
    }
    current = createEmptyMeasure();
  };

  let i = 0;
  const len = rawProgression.length;

  while (i < len) {
    const ch = rawProgression[i];

    // Whitespace or comma chord separator
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',') {
      i++;
      continue;
    }

    // System break / vertical space ('Y')
    if (ch === 'Y') {
      while (i < len && rawProgression[i] === 'Y') {
        i++;
      }
      if (hasMeasureContent(current) || current.closeBarline) {
        flushCurrent();
      }
      pendingSystemBreak = true;
      continue;
    }

    // Staff text `<...>`
    if (ch === '<') {
      const closeIdx = rawProgression.indexOf('>', i + 1);
      if (closeIdx !== -1) {
        applyPendingSystemBreak();
        const rawText = rawProgression.slice(i + 1, closeIdx);
        // Strip leading alignment prefix like `*50` or `*75`
        const cleanText = rawText.replace(/^\*\d*/, '').trim();
        if (cleanText) {
          current.texts.push(cleanText);
          if (/^fine$/i.test(cleanText)) {
            current.fine = true;
          }
        }
        i = closeIdx + 1;
        continue;
      }
      i++;
      continue;
    }

    // Parenthetical alternate chord `(...)`
    if (ch === '(') {
      const closeIdx = rawProgression.indexOf(')', i + 1);
      if (closeIdx !== -1) {
        const inner = rawProgression.slice(i + 1, closeIdx).trim();
        const altChord = parseIrealChord(inner, smallMode);
        if (altChord) {
          applyPendingSystemBreak();
          if (current.chords.length > 0) {
            current.chords[current.chords.length - 1].alternate = altChord;
          } else {
            current.chords.push(altChord);
          }
        }
        i = closeIdx + 1;
        continue;
      }
      i++;
      continue;
    }

    // Section marker `*A`, `*B`, `*C`, `*D`, `*V`, `*i`
    if (ch === '*' && i + 1 < len && /[A-Za-z]/.test(rawProgression[i + 1])) {
      if (current.chords.length > 0 || current.closeBarline) {
        flushCurrent();
      }
      applyPendingSystemBreak();
      current.section = rawProgression[i + 1];
      i += 2;
      continue;
    }

    // Time signature `T44`, `T34`, `T12`, etc.
    if (ch === 'T' && i + 2 < len && /\d\d/.test(rawProgression.slice(i + 1, i + 3))) {
      const code = rawProgression.slice(i, i + 3);
      const ts = TIME_SIGNATURE_MAP[code] ?? `${rawProgression[i + 1]}/${rawProgression[i + 2]}`;
      if (current.chords.length > 0 || current.closeBarline) {
        flushCurrent();
      }
      applyPendingSystemBreak();
      current.timeSignature = ts;
      i += 3;
      continue;
    }

    // Ending `N0`..`N3`
    if (ch === 'N' && i + 1 < len && /[0-3]/.test(rawProgression[i + 1])) {
      if (current.chords.length > 0 || current.closeBarline) {
        flushCurrent();
      }
      applyPendingSystemBreak();
      current.ending = rawProgression[i + 1];
      i += 2;
      continue;
    }

    // Opening barlines `{` and `[`
    if (ch === '{' || ch === '[') {
      if (current.chords.length > 0 || current.openBarline || current.closeBarline) {
        flushCurrent();
      }
      applyPendingSystemBreak();
      current.openBarline = ch;
      i++;
      continue;
    }

    // Closing barlines `}`, `]`, `Z`
    if (ch === '}' || ch === ']' || ch === 'Z') {
      if (hasMeasureContent(current) || current.openBarline) {
        current.closeBarline = ch;
        flushCurrent();
      } else if (measures.length > 0 && !measures[measures.length - 1].closeBarline) {
        measures[measures.length - 1].closeBarline = ch;
      } else {
        current.closeBarline = ch;
        flushCurrent();
      }
      i++;
      continue;
    }

    // Single barline `|`
    if (ch === '|') {
      if (hasMeasureContent(current)) {
        current.closeBarline = '|';
        flushCurrent();
      } else if (!current.openBarline) {
        applyPendingSystemBreak();
        current.openBarline = '|';
      }
      i++;
      continue;
    }

    // Navigation & symbol tokens
    if (ch === 'S') {
      applyPendingSystemBreak();
      current.segno = true;
      i++;
      continue;
    }
    if (ch === 'Q') {
      applyPendingSystemBreak();
      current.coda = true;
      i++;
      continue;
    }
    if (ch === 'U') {
      applyPendingSystemBreak();
      current.fine = true;
      i++;
      continue;
    }
    if (ch === 'f') {
      applyPendingSystemBreak();
      current.fermata = true;
      i++;
      continue;
    }

    // Chord sizing toggles
    if (ch === 's') {
      smallMode = true;
      i++;
      continue;
    }
    if (ch === 'l') {
      smallMode = false;
      i++;
      continue;
    }

    // Special chord tokens: n, p, x, r
    if (ch === 'n' || ch === 'p' || ch === 'x' || ch === 'r') {
      const parsed = parseIrealChord(ch, smallMode);
      if (parsed) {
        applyPendingSystemBreak();
        current.chords.push(parsed);
      }
      i++;
      continue;
    }

    // Invisible root `W` or `W/<bass>`
    if (ch === 'W') {
      applyPendingSystemBreak();
      const slashMatch = rawProgression.slice(i).match(/^W\/([A-G][#b]?)/);
      if (slashMatch) {
        const parsed = parseIrealChord(slashMatch[0], smallMode);
        if (parsed) current.chords.push(parsed);
        i += slashMatch[0].length;
      } else {
        const parsed = parseIrealChord('W', smallMode);
        if (parsed) current.chords.push(parsed);
        i++;
      }
      continue;
    }

    // Standard chord starting with A-G
    if (ch >= 'A' && ch <= 'G') {
      const remaining = rawProgression.slice(i);
      const chordMatch = remaining.match(PREFIX_CHORD_REGEX);
      if (chordMatch) {
        const parsed = parseIrealChord(chordMatch[0], smallMode);
        if (parsed) {
          applyPendingSystemBreak();
          current.chords.push(parsed);
        }
        i += chordMatch[0].length;
        continue;
      }
    }

    // Unknown/ignored character
    i++;
  }

  // Flush final measure only if it has content or a closing barline (avoid trailing bare `|`)
  if (hasMeasureContent(current) || current.closeBarline) {
    measures.push(current);
  }

  // Strip empty spacer measures that have no chords, no barlines, no texts, and no symbols
  return measures.filter((m) => hasMeasureAnything(m));
}

/**
 * Formats an iReal Pro composer string from "Last First" to natural "First Last" order.
 * Leaves multi-composer strings, band names, or strings with punctuation/digits untouched.
 */
export function formatIrealComposer(rawComposer: string): string {
  const trimmed = rawComposer.trim();
  if (!trimmed) return '';

  if (/[,()&/\d]/.test(trimmed) || /^the\s+/i.test(trimmed)) {
    return trimmed;
  }

  const words = trimmed.split(/\s+/);
  if (words.length === 2) {
    return `${words[1]} ${words[0]}`;
  }

  return trimmed;
}

interface PendingGridCellMeta {
  openBarline?: '|' | '[' | '{';
  section?: string;
  timeSignature?: string;
  ending?: string;
  segno?: boolean;
  coda?: boolean;
  fermata?: boolean;
  alternateChord?: ParsedIrealChord;
  texts: IrealCellText[];
}

function createEmptyPendingMeta(): PendingGridCellMeta {
  return { texts: [] };
}

function isGridCellNonEmpty(cell: IrealGridCell): boolean {
  return Boolean(
    cell.chord ||
      cell.alternateChord ||
      cell.openBarline ||
      cell.closeBarline ||
      cell.section ||
      cell.timeSignature ||
      cell.ending ||
      cell.segno ||
      cell.coda ||
      cell.fermata ||
      cell.texts.length > 0,
  );
}

function isGridRowNonEmpty(row: IrealGridRow): boolean {
  return row.cells.some(isGridCellNonEmpty);
}

function hasPendingBarOrHeader(pending: PendingGridCellMeta): boolean {
  return Boolean(pending.openBarline || pending.section || pending.timeSignature || pending.ending);
}

function hasAnyPendingMeta(pending: PendingGridCellMeta): boolean {
  return Boolean(
    hasPendingBarOrHeader(pending) ||
      pending.segno ||
      pending.coda ||
      pending.fermata ||
      pending.alternateChord ||
      pending.texts.length > 0,
  );
}

function parseStaffTextToken(rawInner: string): IrealCellText | null {
  const posMatch = rawInner.match(/^\*(\d{2})/);
  let position: 'above' | 'below' = 'below';
  let text = rawInner;

  if (posMatch) {
    const posNum = Number.parseInt(posMatch[1], 10);
    position = posNum >= 50 ? 'above' : 'below';
    text = rawInner.slice(3).trim();
  } else {
    text = rawInner.replace(/^\*\d*/, '').trim();
  }

  if (!text) return null;
  return { text, position };
}

/**
 * Parses an unscrambled iReal Pro progression string into an authentic 16-column cell grid.
 * Each row holds up to 16 cells; spaces and chord/repeat tokens consume 1 cell, while barlines,
 * commas, section markers, time signatures, endings, symbols, alternate chords, and staff text
 * attach as metadata without consuming cells.
 */
export function parseIrealGrid(rawProgression: string): IrealGridRow[] {
  if (!rawProgression) return [];

  const rows: IrealGridRow[] = [];
  let currentRow: IrealGridRow = { cells: [] };
  let pending: PendingGridCellMeta = createEmptyPendingMeta();
  let smallMode = false;
  let pendingVerticalGap = false;
  let lastTokenWasChord = false;

  const ensureRowForNewCell = () => {
    if (currentRow.cells.length >= 16) {
      rows.push(currentRow);
      currentRow = {
        cells: [],
        ...(pendingVerticalGap ? { verticalGapBefore: true } : {}),
      };
      pendingVerticalGap = false;
    } else if (pendingVerticalGap) {
      currentRow.verticalGapBefore = true;
      pendingVerticalGap = false;
    }
  };

  const pushCell = (chord?: ParsedIrealChord, extraAlt?: ParsedIrealChord) => {
    ensureRowForNewCell();

    const cell: IrealGridCell = {
      ...(pending.openBarline ? { openBarline: pending.openBarline } : {}),
      ...(pending.section ? { section: pending.section } : {}),
      ...(pending.timeSignature ? { timeSignature: pending.timeSignature } : {}),
      ...(pending.ending ? { ending: pending.ending } : {}),
      ...(pending.segno ? { segno: true } : {}),
      ...(pending.coda ? { coda: true } : {}),
      ...(pending.fermata ? { fermata: true } : {}),
      ...(chord ? { chord } : {}),
      ...(extraAlt
        ? { alternateChord: extraAlt }
        : pending.alternateChord
          ? { alternateChord: pending.alternateChord }
          : {}),
      texts: pending.texts.length > 0 ? [...pending.texts] : [],
    };

    currentRow.cells.push(cell);
    pending = createEmptyPendingMeta();
  };

  const getMostRecentCell = (): IrealGridCell | undefined => {
    if (currentRow.cells.length > 0) {
      return currentRow.cells[currentRow.cells.length - 1];
    }
    if (rows.length > 0) {
      const prevRow = rows[rows.length - 1];
      if (prevRow.cells.length > 0) {
        return prevRow.cells[prevRow.cells.length - 1];
      }
    }
    return undefined;
  };

  let i = 0;
  const len = rawProgression.length;

  while (i < len) {
    const ch = rawProgression[i];

    // Comma separates adjacent tokens without consuming a cell
    if (ch === ',' || ch === '\r' || ch === '\n' || ch === '\t') {
      i++;
      continue;
    }

    // Space consumes 1 cell (flushing any pending metadata)
    if (ch === ' ') {
      pushCell(undefined);
      lastTokenWasChord = false;
      i++;
      continue;
    }

    // Vertical gap ('Y')
    if (ch === 'Y') {
      while (i < len && rawProgression[i] === 'Y') {
        i++;
      }
      if (isGridRowNonEmpty(currentRow)) {
        rows.push(currentRow);
        currentRow = { cells: [], verticalGapBefore: true };
        pendingVerticalGap = false;
      } else {
        // Empty row or leading blank spacer cells (e.g. `    Y[QE^7...`)
        currentRow.verticalGapBefore = true;
      }
      lastTokenWasChord = false;
      continue;
    }

    // Staff text `<...>`
    if (ch === '<') {
      const closeIdx = rawProgression.indexOf('>', i + 1);
      if (closeIdx !== -1) {
        const parsedText = parseStaffTextToken(rawProgression.slice(i + 1, closeIdx));
        if (parsedText) {
          const nextCh = rawProgression[closeIdx + 1];
          const isBeforeClosingBar =
            nextCh === undefined || nextCh === '}' || nextCh === ']' || nextCh === 'Z';

          if (
            (lastTokenWasChord || isBeforeClosingBar) &&
            !hasPendingBarOrHeader(pending) &&
            currentRow.cells.length > 0
          ) {
            currentRow.cells[currentRow.cells.length - 1].texts.push(parsedText);
          } else {
            pending.texts.push(parsedText);
          }
        }
        i = closeIdx + 1;
        continue;
      }
      i++;
      continue;
    }

    // Alternate chord in parentheses `(...)`
    if (ch === '(') {
      const closeIdx = rawProgression.indexOf(')', i + 1);
      if (closeIdx !== -1) {
        const inner = rawProgression.slice(i + 1, closeIdx).trim();
        const altChord = parseIrealChord(inner, true);
        if (altChord) {
          const prevCell =
            !hasPendingBarOrHeader(pending) && currentRow.cells.length > 0
              ? currentRow.cells[currentRow.cells.length - 1]
              : undefined;

          if (prevCell && !prevCell.alternateChord) {
            // Attach to previous cell (whether chord cell like `Co7(Ch7)` or space cell like `Eb^7  (F-7)`)
            prevCell.alternateChord = altChord;
          } else if (prevCell?.alternateChord) {
            // Multiple adjacent alternates: advance to a new cell so walkups space out cleanly
            pushCell(undefined, altChord);
          } else {
            pending.alternateChord = altChord;
          }
        }
        i = closeIdx + 1;
        continue;
      }
      i++;
      continue;
    }

    // Section marker `*A`, `*B`, `*C`, `*D`, `*V`, `*i`
    if (ch === '*' && i + 1 < len && /[A-Za-z]/.test(rawProgression[i + 1])) {
      pending.section = rawProgression[i + 1];
      lastTokenWasChord = false;
      i += 2;
      continue;
    }

    // Time signature `T44`, `T34`, `T54`, `T64`, `T12`, etc.
    if (ch === 'T' && i + 2 < len && /\d\d/.test(rawProgression.slice(i + 1, i + 3))) {
      const code = rawProgression.slice(i, i + 3);
      pending.timeSignature =
        TIME_SIGNATURE_MAP[code] ?? `${rawProgression[i + 1]}/${rawProgression[i + 2]}`;
      lastTokenWasChord = false;
      i += 3;
      continue;
    }

    // Ending `N1`, `N2`, `N3` (consume `N0` without rendering an ending label)
    if (ch === 'N' && i + 1 < len && /[0-3]/.test(rawProgression[i + 1])) {
      if (rawProgression[i + 1] !== '0') {
        pending.ending = rawProgression[i + 1];
      }
      lastTokenWasChord = false;
      i += 2;
      continue;
    }

    // Opening barlines `{` and `[`
    if (ch === '{' || ch === '[') {
      pending.openBarline = ch;
      lastTokenWasChord = false;
      i++;
      continue;
    }

    // Single barline `|`
    if (ch === '|') {
      const nextCh = rawProgression[i + 1];
      const isAtRowEnd = currentRow.cells.length === 16 && !currentRow.cells[15].closeBarline;
      const isTrailingBeforeBreakOrEnd =
        currentRow.cells.length > 0 &&
        !currentRow.cells[currentRow.cells.length - 1].closeBarline &&
        (nextCh === undefined || nextCh === 'Y');

      if (isAtRowEnd) {
        currentRow.cells[15].closeBarline = '|';
      } else if (isTrailingBeforeBreakOrEnd) {
        currentRow.cells[currentRow.cells.length - 1].closeBarline = '|';
      } else {
        pending.openBarline = '|';
      }
      lastTokenWasChord = false;
      i++;
      continue;
    }

    // Closing barlines `}`, `]`, `Z`
    if (ch === '}' || ch === ']' || ch === 'Z') {
      const targetCell = getMostRecentCell();
      if (targetCell) {
        targetCell.closeBarline = ch;
      }
      lastTokenWasChord = false;
      i++;
      continue;
    }

    // Navigation & symbol tokens
    if (ch === 'S') {
      pending.segno = true;
      lastTokenWasChord = false;
      i++;
      continue;
    }

    if (ch === 'Q') {
      const nextCh = rawProgression[i + 1];
      const isAtBarEnd = nextCh === '|' || nextCh === '}' || nextCh === ']' || nextCh === 'Z';
      if (
        (lastTokenWasChord || isAtBarEnd) &&
        !hasPendingBarOrHeader(pending) &&
        currentRow.cells.length > 0
      ) {
        currentRow.cells[currentRow.cells.length - 1].coda = true;
      } else {
        pending.coda = true;
      }
      lastTokenWasChord = false;
      i++;
      continue;
    }

    if (ch === 'f' || ch === 'U') {
      const nextCh = rawProgression[i + 1];
      const isAtBarEnd =
        nextCh === undefined ||
        nextCh === '|' ||
        nextCh === '}' ||
        nextCh === ']' ||
        nextCh === 'Z';
      if (
        (lastTokenWasChord || isAtBarEnd) &&
        !hasPendingBarOrHeader(pending) &&
        currentRow.cells.length > 0
      ) {
        currentRow.cells[currentRow.cells.length - 1].fermata = true;
      } else {
        pending.fermata = true;
      }
      i++;
      continue;
    }

    // Chord sizing toggles
    if (ch === 's') {
      smallMode = true;
      i++;
      continue;
    }
    if (ch === 'l') {
      smallMode = false;
      i++;
      continue;
    }

    // Special chord tokens: n, p, x, r (consume 1 cell)
    if (ch === 'n' || ch === 'p' || ch === 'x' || ch === 'r') {
      const parsed = parseIrealChord(ch, smallMode);
      if (parsed) {
        pushCell(parsed);
        lastTokenWasChord = true;
      }
      i++;
      continue;
    }

    // Invisible root `W` or `W/<bass>` (consumes 1 cell)
    if (ch === 'W') {
      const slashMatch = rawProgression.slice(i).match(/^W\/([A-G][#b]?)/);
      if (slashMatch) {
        const parsed = parseIrealChord(slashMatch[0], smallMode);
        if (parsed) {
          pushCell(parsed);
          lastTokenWasChord = true;
        }
        i += slashMatch[0].length;
      } else {
        const parsed = parseIrealChord('W', smallMode);
        if (parsed) {
          pushCell(parsed);
          lastTokenWasChord = true;
        }
        i++;
      }
      continue;
    }

    // Standard chord starting with A-G (consumes 1 cell)
    if (ch >= 'A' && ch <= 'G') {
      const remaining = rawProgression.slice(i);
      const chordMatch = remaining.match(PREFIX_CHORD_REGEX);
      if (chordMatch) {
        const parsed = parseIrealChord(chordMatch[0], smallMode);
        if (parsed) {
          pushCell(parsed);
          lastTokenWasChord = true;
        }
        i += chordMatch[0].length;
        continue;
      }
    }

    // Unknown/ignored character
    i++;
  }

  // Flush any leftover pending metadata onto the most recent cell if no trailing space/chord followed
  if (hasAnyPendingMeta(pending)) {
    const lastCell = getMostRecentCell();
    if (lastCell && !hasPendingBarOrHeader(pending)) {
      if (pending.segno) lastCell.segno = true;
      if (pending.coda) lastCell.coda = true;
      if (pending.fermata) lastCell.fermata = true;
      if (pending.alternateChord && !lastCell.alternateChord) {
        lastCell.alternateChord = pending.alternateChord;
      }
      if (pending.texts.length > 0) {
        lastCell.texts.push(...pending.texts);
      }
    } else {
      pushCell(undefined);
    }
  }

  if (currentRow.cells.length > 0) {
    rows.push(currentRow);
  }

  // Trim trailing completely-empty rows
  while (rows.length > 0 && !isGridRowNonEmpty(rows[rows.length - 1])) {
    rows.pop();
  }

  return rows;
}
