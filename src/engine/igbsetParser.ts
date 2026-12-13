import type { ParsedIgbsetEntry } from './types';

/**
 * Parses an iGigBook setlist XML string (.igbset).
 *
 * Format:
 * <plist version="1.0">
 *   <array>
 *     <string>startPage~sourceTypeId~pdfFilename~composerId~flag1~flag2~pageCount~rawTitle</string>
 *   </array>
 * </plist>
 *
 * rawTitle can optionally contain '||' separating title from subtitle / book edition label.
 */
export function parseIgbset(xmlText: string): ParsedIgbsetEntry[] {
  if (!xmlText || !xmlText.trim()) {
    throw new Error('Empty .igbset content');
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, 'text/xml');

  const parserError = doc.querySelector('parsererror');
  if (parserError) {
    throw new Error(
      `Failed to parse .igbset XML: ${parserError.textContent?.trim() || 'XML syntax error'}`,
    );
  }

  const stringNodes = doc.querySelectorAll('plist > array > string, array > string');
  if (stringNodes.length === 0) {
    const plist = doc.querySelector('plist');
    const array = doc.querySelector('array');
    if (!plist && !array) {
      throw new Error('Invalid .igbset XML: missing <plist> or <array> element');
    }
    return [];
  }

  const entries: ParsedIgbsetEntry[] = [];

  for (let i = 0; i < stringNodes.length; i++) {
    const rawContent = stringNodes[i].textContent ?? '';
    const trimmed = rawContent.trim();
    if (!trimmed) continue;

    const parts = trimmed.split('~');
    if (parts.length < 8) {
      throw new Error(
        `Invalid .igbset entry at index ${i}: expected 8 tilde-separated fields, got ${parts.length}`,
      );
    }

    const startPage = Number.parseInt(parts[0].trim(), 10);
    const sourceTypeId = Number.parseInt(parts[1].trim(), 10);
    const pdfFilename = parts[2].trim();
    const composerId = Number.parseInt(parts[3].trim(), 10);
    const flag1 = Number.parseInt(parts[4].trim(), 10);
    const flag2 = Number.parseInt(parts[5].trim(), 10);
    const pageCount = Number.parseInt(parts[6].trim(), 10);
    const rawTitle = parts.slice(7).join('~');

    let title = rawTitle.trim();
    let subtitle: string | undefined;

    if (title.includes('||')) {
      const [main, ...rest] = title.split('||');
      title = main.trim();
      const sub = rest.join('||').trim();
      if (sub.length > 0) {
        subtitle = sub;
      }
    }

    entries.push({
      startPage: Number.isNaN(startPage) ? 1 : startPage,
      sourceTypeId: Number.isNaN(sourceTypeId) ? 0 : sourceTypeId,
      pdfFilename,
      composerId: Number.isNaN(composerId) ? 0 : composerId,
      flag1: Number.isNaN(flag1) ? 0 : flag1,
      flag2: Number.isNaN(flag2) ? 0 : flag2,
      pageCount: Number.isNaN(pageCount) ? 1 : pageCount,
      rawTitle,
      title,
      ...(subtitle ? { subtitle } : {}),
    });
  }

  return entries;
}
