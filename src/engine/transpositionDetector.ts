import type { InstrumentTransposition } from '../model/types';

export interface PathTranspositionDetection {
  transposition: InstrumentTransposition | null;
  cleanTitle: string;
  source: 'folder' | 'filename' | 'none';
}

const C_FOLDER_TOKENS = new Set([
  'c',
  'concert',
  'c instruments',
  'c-instruments',
  'c pitch',
  'concert pitch',
  'treble',
  'piano',
  'guitar',
  'flute',
  'violin',
]);

const BB_FOLDER_TOKENS = new Set([
  'bb',
  'b-flat',
  'bflat',
  'b♭',
  'bb instruments',
  'trumpet',
  'tenor',
  'tenor sax',
  'clarinet',
  'soprano sax',
]);

const EB_FOLDER_TOKENS = new Set([
  'eb',
  'e-flat',
  'eflat',
  'e♭',
  'eb instruments',
  'alto',
  'alto sax',
  'bari',
  'bari sax',
  'baritone',
  'baritone sax',
]);

const BASS_FOLDER_TOKENS = new Set([
  'bass',
  'bass clef',
  'bc',
  'trombone',
  'cello',
  'euphonium',
  'tuba',
  'bass instruments',
]);

function matchTokenToTransposition(rawToken: string): InstrumentTransposition | null {
  const t = rawToken.trim().toLowerCase().replace(/\s+/g, ' ');
  if (BB_FOLDER_TOKENS.has(t)) return 'Bb';
  if (EB_FOLDER_TOKENS.has(t)) return 'Eb';
  if (BASS_FOLDER_TOKENS.has(t)) return 'Bass';
  if (C_FOLDER_TOKENS.has(t)) return 'C';
  return null;
}

/**
 * Strips transposition prefix or suffix from a base filename (without .pdf),
 * returning the cleanTitle and any detected transposition.
 */
function stripTranspositionFromFilename(baseName: string): {
  cleanTitle: string;
  detectedTransposition: InstrumentTransposition | null;
} {
  let clean = baseName.trim();
  let detectedTransposition: InstrumentTransposition | null = null;

  // 1. Suffix in parens or brackets: e.g. "Title (Eb)", "Title [Bass]", "Title (Bass Clef)"
  const suffixBracketMatch = clean.match(/\s*[([{<]\s*([^)\]}>]+)\s*[)\]}>]\s*$/);
  if (suffixBracketMatch && suffixBracketMatch.index !== undefined) {
    const trans = matchTokenToTransposition(suffixBracketMatch[1]);
    if (trans) {
      detectedTransposition = trans;
      clean = clean.slice(0, suffixBracketMatch.index);
    }
  }

  // 2. Suffix with separator: e.g. "Title - Bb", "Title_Concert", "Song_Bass", "Title - C", "realbook-5th-bb"
  // Scan separator positions from rightmost to leftmost so hyphenated stems (e.g. "realbook-5th-ii-bass")
  // match their trailing transposition token while still supporting hyphenated tokens like "B-flat".
  if (!detectedTransposition) {
    const sepRegex = /\s*[-_–—]\s*/g;
    const sepMatches: Array<{ index: number; end: number }> = [];
    for (const m of clean.matchAll(sepRegex)) {
      if (m.index !== undefined && m.index > 0) {
        sepMatches.push({ index: m.index, end: m.index + m[0].length });
      }
    }
    for (let i = sepMatches.length - 1; i >= 0; i--) {
      const { index, end } = sepMatches[i];
      const suffix = clean.slice(end);
      const trans = matchTokenToTransposition(suffix);
      if (trans) {
        detectedTransposition = trans;
        clean = clean.slice(0, index);
        break;
      }
    }
  }

  // 3. Prefix in parens or brackets: e.g. "[Bb] Title", "(Eb) - Title"
  if (!detectedTransposition) {
    const prefixBracketMatch = clean.match(/^\s*[([{<]\s*([^)\]}>]+)\s*[)\]}>]\s*[-_–—]?\s*(.*)$/);
    if (prefixBracketMatch) {
      const trans = matchTokenToTransposition(prefixBracketMatch[1]);
      if (trans) {
        detectedTransposition = trans;
        clean = prefixBracketMatch[2];
      }
    }
  }

  // 4. Prefix with separator: e.g. "Bb - Title", "Eb_Title", "Bb - Autumn Leaves"
  if (!detectedTransposition) {
    const prefixSepMatch = clean.match(/^\s*([a-zA-Z0-9♭\s-]+?)\s*[-_–—]\s*(.*)$/);
    if (prefixSepMatch) {
      const candidateToken = prefixSepMatch[1].trim().toLowerCase();
      // Avoid false-matching single letter 'c' if it wasn't clearly isolated
      const isSingleC = candidateToken === 'c';
      const hasSpaceOrUnderscore = /^\s*c(?:\s+[-–—]|_)/i.test(clean);

      if (!isSingleC || hasSpaceOrUnderscore) {
        const trans = matchTokenToTransposition(prefixSepMatch[1]);
        if (trans) {
          detectedTransposition = trans;
          clean = prefixSepMatch[2];
        }
      }
    }
  }

  // Clean up any stray trailing/leading separators or empty brackets
  clean = clean.replace(/^[_\s\-–—]+|[_\s\-–—]+$/g, '').trim();
  clean = clean.replace(/\(\s*\)|\[\s*\]/g, '').trim();
  clean = clean.replace(/^[_\s\-–—]+|[_\s\-–—]+$/g, '').trim();

  return {
    cleanTitle: clean || baseName.trim(),
    detectedTransposition,
  };
}

/**
 * Detects instrument transposition from a relative path or filename.
 * Parent folders are checked first (innermost parent segment to outermost).
 * Any matching transposition tokens in the filename are stripped cleanly.
 */
export function detectTranspositionFromPath(
  relativePathOrName: string,
): PathTranspositionDetection {
  const normalizedPath = relativePathOrName.replace(/\\/g, '/');
  const segments = normalizedPath.split('/').filter((s) => s.length > 0);

  let folderTransposition: InstrumentTransposition | null = null;
  const rawFilename = segments.length > 0 ? segments[segments.length - 1] : '';
  const parentSegments = segments.slice(0, Math.max(0, segments.length - 1));

  // Inspect parent folders from innermost out
  for (let i = parentSegments.length - 1; i >= 0; i--) {
    const seg = parentSegments[i]
      .trim()
      .toLowerCase()
      .replace(/^[[({]+|[\])}]+$/g, '')
      .trim();
    if (BB_FOLDER_TOKENS.has(seg)) {
      folderTransposition = 'Bb';
      break;
    }
    if (EB_FOLDER_TOKENS.has(seg)) {
      folderTransposition = 'Eb';
      break;
    }
    if (BASS_FOLDER_TOKENS.has(seg)) {
      folderTransposition = 'Bass';
      break;
    }
    if (C_FOLDER_TOKENS.has(seg)) {
      folderTransposition = 'C';
      break;
    }
  }

  // Strip .pdf extension from filename
  const baseName = rawFilename.replace(/\.pdf$/i, '').trim();
  const { cleanTitle, detectedTransposition } = stripTranspositionFromFilename(baseName);

  if (folderTransposition !== null) {
    return {
      transposition: folderTransposition,
      cleanTitle,
      source: 'folder',
    };
  }

  if (detectedTransposition !== null) {
    return {
      transposition: detectedTransposition,
      cleanTitle,
      source: 'filename',
    };
  }

  return {
    transposition: null,
    cleanTitle,
    source: 'none',
  };
}

/**
 * Detects instrument transposition from page-1 text of a PDF.
 * Word-bounded header matching ensures jazz chord symbols (e.g. Bb7, EbMaj7, Cm7)
 * never trigger false positives.
 */
export function detectTranspositionFromPdfText(text: string): InstrumentTransposition | null {
  if (!text || typeof text !== 'string') return null;

  // Standalone header lines (case-insensitive, multiline)
  if (/^\s*(?:b[b♭]|b-flat|bflat)\s*$/im.test(text)) return 'Bb';
  if (/^\s*(?:e[b♭]|e-flat|eflat)\s*$/im.test(text)) return 'Eb';
  if (/^\s*(?:bass\s+clef|bass\s+instruments?)\s*$/im.test(text)) return 'Bass';

  // Strip performance/recording credit lines so Concert lead sheets like
  // "As played by Miles Davis (Trumpet)" or "Tenor Sax intro" don't false-positive.
  const sanitized = text
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/\b(?:as\s+played\s+by|recorded\s+by|performed\s+by|feat\.?|featuring|transcribed\s+from|solo|intro|outro)\b/i.test(
          line,
        ),
    )
    .join('\n');

  // Bb instrument phrases
  if (
    /\bb[b♭]\s*(?:instruments?|parts?|treble|edition|book|sax|trumpet|clarinet)\b/i.test(
      sanitized,
    ) ||
    /\b(?:trumpet|tenor\s+sax|clarinet)\b/i.test(sanitized)
  ) {
    return 'Bb';
  }

  // Eb instrument phrases
  if (
    /\be[b♭]\s*(?:instruments?|parts?|treble|edition|book|sax)\b/i.test(sanitized) ||
    /\b(?:alto\s+sax|bari(?:tone)?\s+sax)\b/i.test(sanitized)
  ) {
    return 'Eb';
  }

  // Bass clef phrases
  if (
    /\bbass\s+clef\b/i.test(sanitized) ||
    /\b(?:trombone|cello|baritone\s+b\.?c\.?)\b/i.test(sanitized) ||
    /\bbass\s+instruments?\b/i.test(sanitized)
  ) {
    return 'Bass';
  }

  // C / Concert pitch phrases
  if (
    /\bconcert\s*(?:pitch|key|instruments?|edition|lead\s*sheet)?\b/i.test(text) ||
    /\bc\s+(?:instruments?|edition|book|treble)\b/i.test(text)
  ) {
    return 'C';
  }

  return null;
}
