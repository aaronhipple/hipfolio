import { parseMusicalKey } from './transposition';
import type { MusicalKey, ParsedTextSetlistLine } from './types';

/**
 * Checks whether a line represents a setlist section header:
 * - Markdown headers (e.g. '## Set 2', '# Encore')
 * - Banner headers (e.g. '=== Set 1 ===', '--- Set 2 ---')
 * - Keyword headers (e.g. 'Set 1', 'Set 2:', 'Encore:', 'Alternates', 'Soundcheck')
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

  // Section keyword patterns: Set 1, Set 2:, Set A, Encore, Encore:, Alternates, Alternates:, etc.
  const sectionKeywordsRegex =
    /^(?:set\s+\d+|set\s+[a-z]|encore[s]?|alternates?|warm[\s-]?up|soundcheck|intermission|break|dinner\s+set|dance\s+set|first\s+set|second\s+set|third\s+set)(?:[:\s\-].*|)$/i;

  if (sectionKeywordsRegex.test(trimmed)) {
    return trimmed.replace(/[:\s\-]+$/, '').trim();
  }

  return null;
}

/**
 * Parses plain text setlists pasted from emails, Google Docs, or text files.
 *
 * Recognizes:
 * - Section headers ('Set 1', 'Set 2:', 'Encore:', 'Alternates', '=== Set 1 ===', '## Set 2')
 * - Tune lines with optional leading numbering ('1. ', '- ', '* ')
 * - Optional keys in parentheses or brackets ('(Eb)', '[Cm]', '(Key: F#m)')
 * - Optional stage notes after separators (' — ', ' – ', ' // ', ' - ')
 */
export function parseTextSetlist(text: string): ParsedTextSetlistLine[] {
  if (!text || !text.trim()) {
    return [];
  }

  const rawLines = text.split(/\r?\n/);
  const result: ParsedTextSetlistLine[] = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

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

    // Check for stage notes separated by ' — ', ' – ', ' -- ', ' // ', or ' - '
    const noteMatch = content.match(/^(.+?)\s*(?:—|–|--|\/\/|\s-\s)\s*(.+)$/);
    if (noteMatch) {
      content = noteMatch[1].trim();
      const extractedNote = noteMatch[2].trim();
      if (extractedNote.length > 0) {
        note = extractedNote;
      }
    }

    // Strip leading list numbering, bullets, dashes (e.g. '1. ', '1) ', '- ', '* ', '+ ')
    content = content.replace(/^\s*(?:\d+[\.\)\-:]|\*+|\-|\+)\s*/, '').trim();

    // Extract optional musical key from parentheses or brackets (e.g. '(Eb)', '[Cm]', '(Key: F#)')
    let key: MusicalKey | undefined;
    let keyRaw: string | undefined;

    const parenRegex = /[\(\[]([^\(\)\[\]]+)[\)\]]/g;
    let match: RegExpExecArray | null;
    const candidates: { full: string; inner: string; key: MusicalKey }[] = [];

    while (true) {
      match = parenRegex.exec(content);
      if (match === null) break;
      const full = match[0];
      const inner = match[1].trim();
      const cleanedInner = inner.replace(/^(?:key[:\s]*|in\s+)/i, '').trim();
      const parsedKey = parseMusicalKey(cleanedInner);
      if (parsedKey) {
        candidates.push({ full, inner, key: parsedKey });
      }
    }

    if (candidates.length > 0) {
      // Pick the last matching candidate (usually key is placed after title)
      const chosen = candidates[candidates.length - 1];
      key = chosen.key;
      keyRaw = chosen.inner;
      content = content.replace(chosen.full, ' ').trim();
    }

    content = content.replace(/\s+/g, ' ').trim();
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
