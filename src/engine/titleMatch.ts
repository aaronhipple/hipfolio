/**
 * Title normalization and fuzzy matching algorithms.
 */

/**
 * Normalizes a tune or book title:
 * - Converts to lowercase
 * - Strips leading articles ('the', 'a', 'an')
 * - Strips punctuation and symbols (preserving alphanumeric and whitespace)
 * - Collapses repeated whitespace and trims
 */
export function normalizeTitle(raw: string): string {
  if (!raw) return '';

  let title = raw.toLowerCase().trim();

  // Strip trailing .pdf extension if present
  title = title.replace(/\.pdf$/i, '');

  // Strip apostrophes and single quotes without introducing spaces (e.g. don't -> dont, comin' -> comin)
  title = title.replace(/[''’]/g, '');

  // Replace punctuation and symbols with a single space
  title = title.replace(/[^\p{L}\p{N}\s]+/gu, ' ');

  // Collapse whitespace
  title = title.replace(/\s+/g, ' ').trim();

  // Strip leading articles ('the ', 'a ', 'an ')
  title = title.replace(/^(?:the|a|an)\s+/i, '');

  return title.trim();
}

/**
 * Strips common filename noise:
 * - Trailing .pdf extension
 * - ISO/numeric dates (e.g. 2026-12-08, 12-08-2026)
 * - Duplicate download markers in parens/brackets (e.g. (1), [2])
 * - Version suffixes (e.g. v2, v1.2, rev, revised, final, fixed, new)
 * - Converts dashes and underscores to spaces
 * - Trims and collapses whitespace
 */
export function stripFilenameNoise(filename: string): string {
  if (!filename) return '';

  // 1. Strip file extension (.pdf)
  let name = filename.replace(/\.pdf$/i, '');

  // 2. Strip ISO / standard numeric dates (e.g. 2026-12-08, 2026_12_08, 12-08-2026)
  // Handles prefixes like _ or - since _ is a \w character and prevents \b matching.
  name = name.replace(/(?:^|[-_.\s])\d{4}[-_.]\d{1,2}[-_.]\d{1,2}(?=[-_.\s]|$)/g, ' ');
  name = name.replace(/(?:^|[-_.\s])\d{1,2}[-_.]\d{1,2}[-_.]\d{4}(?=[-_.\s]|$)/g, ' ');

  // 3. Repeatedly strip version suffixes or duplicate counters from the end
  // Matches: (1), [2], v2, v1.2, rev, revised, final, fixed, new
  const versionSuffixRegex =
    /(?:[-_\s]+|\s*[\(\[])(?:v(?:er(?:sion)?)?\.?\s*\d+(?:\.\d+)*|rev(?:ised)?|final|fixed|new)[\)\]]?\s*$/i;
  const duplicateCounterRegex = /\s*[\(\[]\s*\d+\s*[\)\]]\s*$/;

  let changed = true;
  while (changed) {
    const prev = name;
    name = name.replace(versionSuffixRegex, '');
    name = name.replace(duplicateCounterRegex, '');
    changed = name !== prev;
  }

  // 4. Convert dashes and underscores to spaces
  name = name.replace(/[-_]+/g, ' ');

  // 5. Final pass for trailing version words after delimiter conversion
  name = name.replace(/\s+(?:v\d+(?:\.\d+)*|rev(?:ised)?|final|fixed|new)\s*$/i, '');

  // 6. Collapse whitespace and trim
  return name.replace(/\s+/g, ' ').trim();
}

/**
 * Normalizes a filename into a canonical matching key.
 * Normalizes both `set_dec 2026.pdf` and `set-dec-2026.pdf` to the exact same key.
 */
export function normalizeFilenameKey(filename: string): string {
  const stripped = stripFilenameNoise(filename);
  return normalizeTitle(stripped);
}

/**
 * Computes Levenshtein edit distance between two strings.
 */
function levenshteinDistance(s1: string, s2: string): number {
  if (s1 === s2) return 0;
  if (s1.length === 0) return s2.length;
  if (s2.length === 0) return s1.length;

  let prev = Array.from({ length: s2.length + 1 }, (_, i) => i);
  const curr = new Array<number>(s2.length + 1);

  for (let i = 0; i < s1.length; i++) {
    curr[0] = i + 1;
    for (let j = 0; j < s2.length; j++) {
      const cost = s1[i] === s2[j] ? 0 : 1;
      curr[j + 1] = Math.min(
        curr[j] + 1, // insertion
        prev[j + 1] + 1, // deletion
        prev[j] + cost, // substitution
      );
    }
    prev = [...curr];
  }

  return prev[s2.length];
}

/**
 * Computes title similarity between two strings (returns 0..1).
 * Uses a blend of normalized token Jaccard similarity and Levenshtein edit distance,
 * ensuring variants like `Autumn Leaves v2.pdf` strongly match `Autumn Leaves.pdf`.
 */
export function titleSimilarity(a: string, b: string): number {
  const normA = normalizeTitle(stripFilenameNoise(a));
  const normB = normalizeTitle(stripFilenameNoise(b));

  if (normA === normB) {
    return 1;
  }
  if (!normA || !normB) {
    return 0;
  }

  // Token Jaccard similarity
  const tokensA = new Set(normA.split(' ').filter(Boolean));
  const tokensB = new Set(normB.split(' ').filter(Boolean));

  let intersectionCount = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      intersectionCount++;
    }
  }

  const unionCount = new Set([...tokensA, ...tokensB]).size;
  const jaccard = unionCount === 0 ? 0 : intersectionCount / unionCount;

  // Normalized Levenshtein similarity
  const maxLen = Math.max(normA.length, normB.length);
  const levDist = levenshteinDistance(normA, normB);
  const levSim = maxLen === 0 ? 1 : Math.max(0, 1 - levDist / maxLen);

  // 50% Jaccard + 50% Levenshtein blend
  const blended = 0.5 * jaccard + 0.5 * levSim;
  return Math.min(1, Math.max(0, blended));
}
