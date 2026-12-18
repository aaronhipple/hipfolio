import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  checkSyntheticE2eFixtures,
  SYNTHETIC_IGBSET_PATH,
} from '../test/checkSyntheticE2eFixtures';
import { parseIgbset } from './igbsetParser';

describe('igbsetParser — committed synthetic fixture (required)', () => {
  beforeAll(() => {
    checkSyntheticE2eFixtures();
  });

  it('parses e2e/fixtures/synthetic-gig.igbset entries, page ranges, subtitles, and XML', () => {
    const entries = parseIgbset(fs.readFileSync(SYNTHETIC_IGBSET_PATH, 'utf-8'));

    expect(entries).toHaveLength(17);
    expect(entries.map((e) => e.title)).toEqual([
      'Call Time Blues',
      'Lobby Shuffle',
      'Green Room Bossa',
      'Soundcheck Swing & Sway',
      'Two-Page Feature',
      'One Page Interlude',
      'Three-Page Suite',
      'Almost There',
      'Duplicate Theme',
      'Duplicate Theme',
      'Nightcap Waltz',
      'Encore Blues',
      'Finale Rag',
      'Slow Cadence',
      'Last Call',
      'Impromptu Encore',
      'House Lights',
    ]);

    // PDF-backed entries reference the underscore filename variant and tile pages 1–18 exactly.
    const backed = entries.slice(0, 15);
    expect(new Set(backed.map((e) => e.pdfFilename))).toEqual(new Set(['synthetic_gig.pdf']));
    let nextPage = 1;
    for (const e of backed) {
      expect(e.startPage).toBe(nextPage);
      expect(e.sourceTypeId).toBe(70);
      nextPage += e.pageCount;
    }
    expect(nextPage - 1).toBe(18);

    // Multi-page (2-page) chart at index 4 and odd 3-page chart at index 6.
    expect(entries[4]).toMatchObject({ title: 'Two-Page Feature', startPage: 5, pageCount: 2 });
    expect(entries[6]).toMatchObject({ title: 'Three-Page Suite', startPage: 8, pageCount: 3 });

    // Duplicate-title pair: same title, one with a `||` edition subtitle.
    expect(entries[8]).toMatchObject({ startPage: 12, title: 'Duplicate Theme' });
    expect(entries[8].subtitle).toBeUndefined();
    expect(entries[9]).toMatchObject({
      startPage: 13,
      title: 'Duplicate Theme',
      subtitle: 'Alternate Edition',
      rawTitle: 'Duplicate Theme||Alternate Edition',
    });

    // Final PDF-backed tune.
    expect(entries[14]).toMatchObject({ title: 'Last Call', startPage: 18, pageCount: 1 });

    // Unmatched entries reference a PDF that is never shipped; one carries a subtitle note.
    expect(entries[15]).toMatchObject({
      pdfFilename: 'missing-encore-sheet.pdf',
      startPage: 1,
      title: 'Impromptu Encore',
      subtitle: 'By Ear',
    });
    expect(entries[16]).toMatchObject({
      pdfFilename: 'missing-encore-sheet.pdf',
      startPage: 2,
      title: 'House Lights',
    });
    expect(entries[16].subtitle).toBeUndefined();

    // XML handling: leading whitespace is trimmed from the title (raw preserved) and entities decode.
    expect(entries[0].rawTitle).toBe('  Call Time Blues');
    expect(entries[3].rawTitle).toBe('Soundcheck Swing & Sway');
  });
});

describe('igbsetParser', () => {
  // Optional local-only real fixture (gitignored, copyrighted). Not required in CI.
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

  it.skipIf(!hasFixture)('local-only (optional): parses the real root fixture', () => {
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
