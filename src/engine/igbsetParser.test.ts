import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseIgbset } from './igbsetParser';

describe('igbsetParser', () => {
  const fixturePath = path.resolve(__dirname, '../../set-dec-2026_flat.igbset');
  const hasFixture = fs.existsSync(fixturePath);

  it('parses synthetic .igbset XML with subtitles, multi-page entries, and XML entities', () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<array>
  <string>1~70~gig_set.pdf~2263~0~0~1~  Pensativa||DAus Book 22</string>
  <string>2~70~gig_set.pdf~2263~0~0~1~  Question &amp; Answer</string>
  <string>3~70~gig_set.pdf~335~0~0~2~Along Came Betty</string>
</array>
</plist>`;
    const entries = parseIgbset(sampleXml);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      startPage: 1,
      pageCount: 1,
      pdfFilename: 'gig_set.pdf',
      title: 'Pensativa',
      subtitle: 'DAus Book 22',
    });
    expect(entries[1].title).toBe('Question & Answer');
    expect(entries[2]).toMatchObject({ startPage: 3, pageCount: 2, title: 'Along Came Betty' });
  });

  it.skipIf(!hasFixture)('parses real fixture set-dec-2026_flat.igbset correctly', () => {
    const fixtureContent = fs.readFileSync(fixturePath, 'utf-8');
    const entries = parseIgbset(fixtureContent);

    expect(entries).toHaveLength(29);

    // Along Came Betty at page 5 with 2 pages
    const alongCameBetty = entries.find((e) => e.title === 'Along Came Betty');
    expect(alongCameBetty).toBeDefined();
    expect(alongCameBetty?.startPage).toBe(5);
    expect(alongCameBetty?.pageCount).toBe(2);

    // Ruby, My Dear at page 26 with 2 pages
    const rubyMyDear = entries.find((e) => e.title === 'Ruby, My Dear');
    expect(rubyMyDear).toBeDefined();
    expect(rubyMyDear?.startPage).toBe(26);
    expect(rubyMyDear?.pageCount).toBe(2);

    // Pensativa with subtitle
    const pensativaSub = entries.find((e) => e.subtitle === 'DAus Book 22');
    expect(pensativaSub).toBeDefined();
    expect(pensativaSub?.title).toBe('Pensativa');
    expect(pensativaSub?.subtitle).toBe('DAus Book 22');

    // XML entity &amp; decoded in Question & Answer (single page)
    const qaEntry = entries.find((e) => e.title.includes('Question'));
    expect(qaEntry).toBeDefined();
    expect(qaEntry?.title).toBe('Question & Answer (single page)');

    // Trane's Blues at page 31
    const tranesBlues = entries.find((e) => e.title === "Trane's Blues");
    expect(tranesBlues).toBeDefined();
    expect(tranesBlues?.startPage).toBe(31);
  });

  it('handles empty or whitespace-only input', () => {
    expect(() => parseIgbset('')).toThrowError(/Empty/i);
    expect(() => parseIgbset('   ')).toThrowError(/Empty/i);
  });

  it('handles malformed XML or missing root elements', () => {
    expect(() => parseIgbset('<invalid>not a plist</invalid>')).toThrowError(/missing/i);
    expect(() => parseIgbset('<plist version="1.0"><array></array></plist>')).toHaveLength(0);
  });
});
