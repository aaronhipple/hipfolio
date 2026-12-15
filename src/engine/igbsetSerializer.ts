export interface IgbsetExportEntry {
  startPage: number;
  pageCount: number;
  pdfFilename: string;
  title: string;
  subtitle?: string;
  sourceTypeId?: number; // default 70 (matches set-dec-2026_flat.igbset)
  composerId?: number; // default 0
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeField(value: string): string {
  return value
    .replace(/~/g, '-')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

/**
 * Serializes setlist entries into an iGigBook-compatible Apple plist XML (.igbset).
 *
 * Each `<string>` contains 8 tilde-delimited fields:
 * `startPage~sourceTypeId~pdfFilename~composerId~flag1~flag2~pageCount~title[||subtitle]`
 */
export function serializeIgbset(entries: IgbsetExportEntry[]): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<array>',
  ];

  for (const entry of entries) {
    const startPage = Math.max(1, Math.trunc(entry.startPage));
    const pageCount = Math.max(1, Math.trunc(entry.pageCount));
    const sourceTypeId = entry.sourceTypeId ?? 70;
    const composerId = entry.composerId ?? 0;
    const pdfFilename = sanitizeField(entry.pdfFilename);
    const title = sanitizeField(entry.title) || 'Untitled';
    const subtitle = entry.subtitle ? sanitizeField(entry.subtitle) : '';
    const titleField = subtitle.length > 0 ? `${title}||${subtitle}` : title;

    const rawLine = `${startPage}~${sourceTypeId}~${pdfFilename}~${composerId}~0~0~${pageCount}~${titleField}`;
    lines.push(`  <string>${escapeXml(rawLine)}</string>`);
  }

  lines.push('</array>');
  lines.push('</plist>');
  lines.push('');

  return lines.join('\n');
}
