import { parseMusicalKey } from './transposition';
import type { MusicalKey, ParsedTextSetlistLine } from './types';

/**
 * Checks whether a line represents a setlist section header:
 * - Markdown headers (e.g. '## Set 2', '# Encore')
 * - Banner headers (e.g. '=== Set 1 ===', '--- Set 2 ---')
 * - Keyword headers (e.g. 'Set 1', 'Set 2:', 'SET BREAK', 'EXTRAS:', 'Encore:', 'Alternates')
 */
function tryParseSectionHeader(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;

  // Markdown headers: ## Set 2, # Encore, etc.
  const mdMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
  if (mdMatch) {
    return mdMatch[1].replace(/[:\s]+$/, '').trim();
  }

  // Banner headers: === Set 1 ===, --- Set 2 ---, *** Encore ***
  const bannerMatch = trimmed.match(/^[=\-*_]{2,}\s*(.+?)\s*[=\-*_]{2,}$/);
  if (bannerMatch) {
    return bannerMatch[1].replace(/[:\s]+$/, '').trim();
  }

  // Section keyword patterns
  const sectionKeywordsRegex =
    /^(?:set\s+\d+|set\s+[a-z]|set\s+break|encore[s]?|extras?|bonus(?:\s+tunes?)?|maybes?|alternates?|warm[\s-]?up|soundcheck|intermission|break|dinner\s+set|dance\s+set|first\s+set|second\s+set|third\s+set)(?:[:\s-].*|)$/i;

  if (sectionKeywordsRegex.test(trimmed)) {
    return trimmed.replace(/[:\s-]+$/, '').trim();
  }

  return null;
}

/**
 * Extracts a musical key from a rich parenthetical note like:
 * - "slow rock 6/8 D" -> D
 * - "Waylon & Willie cover key of D, key change to E" -> D
 * - "Sturgill Simpson cover transpose to E" -> E
 * - "mid-tempo Db" -> Db
 * - "E - 6/8 mid-tempo rock" -> E
 */
function extractKeyFromRichNote(inner: string): { key: MusicalKey; raw: string } | null {
  // 1. Explicit key phrases: "transpose to E", "key of D", "key: F#m", "in A"
  const explicitMatch = inner.match(
    /\b(?:transpose\s+to|key\s+of|key\s*:|in)\s+([A-G][#b♯♭]?(?:\s*(?:min|maj|minor|major|m))?)(?=[\s,;.)\]]|$)/i,
  );
  if (explicitMatch) {
    const parsed = parseMusicalKey(explicitMatch[1].trim());
    if (parsed) return { key: parsed, raw: explicitMatch[1].trim() };
  }

  // 2. Standalone uppercase musical key token at the start or end of the note
  // (Case-sensitive root [A-G] avoids matching lowercase English article "a")
  const tokens = inner
    .split(/[\s,;/]+/)
    .map((t) => t.replace(/^[-–—:]+|[-–—:]+$/g, ''))
    .filter(Boolean);

  if (tokens.length === 0) return null;

  const isStandaloneKeyToken = (tok: string): MusicalKey | null => {
    if (!/^[A-G](?:[#b♯♭])?(?:m|min|maj)?$/.test(tok)) return null;
    return parseMusicalKey(tok);
  };

  // Check last token first (e.g. "slow rock 6/8 D", "mid-tempo rock A", "mid-tempo Db")
  const lastTok = tokens[tokens.length - 1];
  const lastKey = isStandaloneKeyToken(lastTok);
  if (lastKey) return { key: lastKey, raw: lastTok };

  // Check first token (e.g. "E up-tempo", "D slow rock", "E - 6/8 mid-tempo rock")
  const firstTok = tokens[0];
  const firstKey = isStandaloneKeyToken(firstTok);
  if (firstKey) return { key: firstKey, raw: firstTok };

  return null;
}

function hasBalancedParens(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function appendNote(existing: string | undefined, addition: string): string {
  const clean = addition.trim();
  if (!clean) return existing ?? '';
  if (!existing) return clean;
  return `${existing} · ${clean}`;
}

/**
 * Parses plain text setlists pasted from emails, Google Docs, or text files.
 *
 * Recognizes:
 * - Section headers ('Set 1', 'Set 2:', 'SET BREAK', 'EXTRAS:', 'Encore:', '=== Set 1 ===', '## Set 2')
 * - Standalone and inline reference URLs (attached to the tune's stage note rather than creating fake songs)
 * - Tune lines with optional leading numbering ('1. ', '- ', '* ')
 * - Bare keys in parentheses/brackets ('(Eb)', '[Cm]', '(Key: F#m)')
 * - Rich parenthetical notes ('(slow rock 6/8 D)', '(cover transpose to E)') -> moves note to `note` and extracts key
 * - Trailing performance cues ('STRETCH') and stray punctuation ('*', '/')
 * - Optional stage notes after separators (' — ', ' – ', ' // ', ' - ')
 */
export function parseTextSetlist(text: string): ParsedTextSetlistLine[] {
  if (!text?.trim()) {
    return [];
  }

  const rawLines = text.split(/\r?\n/);
  const result: ParsedTextSetlistLine[] = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // 1. Standalone URL line -> attach as reference note on the previous tune
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      const prev = result[result.length - 1];
      if (prev && prev.type === 'tune') {
        prev.note = appendNote(prev.note, trimmed);
      }
      continue;
    }

    const sectionHeader = tryParseSectionHeader(trimmed);
    if (sectionHeader) {
      result.push({
        type: 'section',
        title: sectionHeader,
        raw: rawLine,
      });
      continue;
    }

    // Parse tune line
    let content = trimmed;
    let note: string | undefined;

    // 2. Extract any inline URLs into note
    const inlineUrls = content.match(/https?:\/\/\S+/gi);
    if (inlineUrls) {
      for (const url of inlineUrls) {
        note = appendNote(note, url);
        content = content.replace(url, ' ');
      }
      content = content.replace(/\s+/g, ' ').trim();
    }

    // 3. Check for stage notes separated by ' — ', ' – ', ' -- ', ' // ', or ' - '
    //    (only when the left side has balanced parentheses so '(E - 6/8 mid-tempo)' isn't split!)
    const noteMatch = content.match(/^(.+?)\s*(?:—|–|--|\/\/|\s-\s)\s*(.+)$/);
    if (noteMatch && hasBalancedParens(noteMatch[1])) {
      content = noteMatch[1].trim();
      const extractedNote = noteMatch[2].trim();
      if (extractedNote.length > 0) {
        note = appendNote(note, extractedNote);
      }
    }

    // 4. Strip leading list numbering, bullets, dashes (e.g. '1. ', '1) ', '- ', '* ', '+ ')
    content = content.replace(/^\s*(?:\d+[.)\-:]|\*+|-|\+)\s*/, '').trim();

    // 5. Strip trailing stray markers like '*' or '/'
    content = content.replace(/[\s*/]+$/, '').trim();

    // 6. Extract trailing all-caps cue words (e.g. 'STRETCH', 'EXTRAS') into note
    while (true) {
      const cueMatch = content.match(/\s+(STRETCH|EXTRAS|OPTIONAL|ENCORE|SKIP)\s*$/);
      if (!cueMatch) break;
      const cue = cueMatch[1];
      const before = content.slice(0, cueMatch.index).trim();
      if (!before) break;
      note = appendNote(note, cue);
      content = before.replace(/[\s*/]+$/, '').trim();
    }

    // 7. Extract keys and rich notes from parentheses or brackets
    let key: MusicalKey | undefined;
    let keyRaw: string | undefined;

    const parenRegex = /[([]([^()[\]]+)[)\]]/g;
    const parenMatches: Array<{ full: string; inner: string; start: number; end: number }> = [];
    let match: RegExpExecArray | null;
    while (true) {
      match = parenRegex.exec(content);
      if (match === null) break;
      parenMatches.push({
        full: match[0],
        inner: match[1].trim(),
        start: match.index,
        end: match.index + match[0].length,
      });
    }

    // First look for bare-key parentheticals (e.g. '(Eb)', '[Cm]', '(Key: F#)', '(Ab maj)')
    const bareKeyMatches: Array<{ full: string; inner: string; key: MusicalKey }> = [];
    const richParenMatches: Array<{ full: string; inner: string }> = [];

    for (const pm of parenMatches) {
      const cleanedInner = pm.inner.replace(/^(?:key[:\s]*|in\s+)/i, '').trim();
      const parsedKey = parseMusicalKey(cleanedInner);
      if (parsedKey) {
        bareKeyMatches.push({ full: pm.full, inner: pm.inner, key: parsedKey });
      } else {
        richParenMatches.push({ full: pm.full, inner: pm.inner });
      }
    }

    if (bareKeyMatches.length > 0) {
      const chosen = bareKeyMatches[bareKeyMatches.length - 1];
      key = chosen.key;
      keyRaw = chosen.inner;
      content = content.replace(chosen.full, ' ').trim();
    }

    // Move rich parentheticals (tempo/feel/cover/key hints) into `note`, as long as title text remains
    for (const rp of richParenMatches) {
      const withoutParen = content.replace(rp.full, ' ').replace(/\s+/g, ' ').trim();
      if (!withoutParen) continue;

      if (!key) {
        const extracted = extractKeyFromRichNote(rp.inner);
        if (extracted) {
          key = extracted.key;
          keyRaw = extracted.raw;
        }
      }
      note = appendNote(note, rp.inner);
      content = withoutParen;
    }

    content = content
      .replace(/[\s*/]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!content) continue;

    result.push({
      type: 'tune',
      title: content,
      ...(key ? { key, keyRaw } : {}),
      ...(note ? { note } : {}),
      raw: rawLine,
    });
  }

  return result;
}
