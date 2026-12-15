import { describe, expect, it } from 'vitest';
import { parseIgbset } from './igbsetParser';
import { type IgbsetExportEntry, serializeIgbset } from './igbsetSerializer';

describe('igbsetSerializer', () => {
  it('emits valid Apple plist XML structure matching iGigBook format', () => {
    const xml = serializeIgbset([
      {
        startPage: 1,
        pageCount: 2,
        pdfFilename: 'my-set.pdf',
        title: 'Autumn Leaves',
        subtitle: 'Real Book 6th',
      },
    ]);

    expect(xml).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<array>',
        '\t<string>1~70~my-set.pdf~2263~0~0~2~Autumn Leaves||Real Book 6th</string>',
        '</array>',
        '</plist>',
        '',
      ].join('\r\n'),
    );
  });

  it('escapes XML text entities (&, <, >) cleanly while preserving literal quotes/apostrophes and round-trips through parseIgbset', () => {
    const entries: IgbsetExportEntry[] = [
      {
        startPage: 1,
        pageCount: 1,
        pdfFilename: 'gig&set.pdf',
        title: 'Question & Answer',
        subtitle: '<Live> "Take 1" \'Alt\'',
      },
    ];

    const xml = serializeIgbset(entries);
    expect(xml).toContain('gig&amp;set.pdf');
    expect(xml).toContain('Question &amp; Answer||&lt;Live&gt; "Take 1" \'Alt\'');

    const parsed = parseIgbset(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      startPage: 1,
      pageCount: 1,
      sourceTypeId: 70,
      composerId: 2263,
      pdfFilename: 'gig&set.pdf',
      title: 'Question & Answer',
      subtitle: '<Live> "Take 1" \'Alt\'',
    });
  });

  it('sanitizes tilde (~) characters in title, subtitle, and pdfFilename so fields never corrupt', () => {
    const xml = serializeIgbset([
      {
        startPage: 4,
        pageCount: 3,
        pdfFilename: 'dec~2026~set.pdf',
        title: 'Tune ~ Part 1',
        subtitle: 'Book ~ Vol 2',
      },
    ]);

    const parsed = parseIgbset(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      startPage: 4,
      pageCount: 3,
      pdfFilename: 'dec-2026-set.pdf',
      title: 'Tune - Part 1',
      subtitle: 'Book - Vol 2',
    });
  });

  it('omits ||subtitle when subtitle is undefined, empty, or whitespace-only', () => {
    const xml = serializeIgbset([
      {
        startPage: 1,
        pageCount: 1,
        pdfFilename: 'set.pdf',
        title: 'Blue Bossa',
      },
      {
        startPage: 2,
        pageCount: 1,
        pdfFilename: 'set.pdf',
        title: 'All The Things You Are',
        subtitle: '   ',
      },
      {
        startPage: 3,
        pageCount: 2,
        pdfFilename: 'set.pdf',
        title: 'Pensativa',
        subtitle: 'DAus Book 22',
      },
    ]);

    expect(xml).not.toContain('Blue Bossa||');
    expect(xml).not.toContain('All The Things You Are||');
    expect(xml).toContain('Pensativa||DAus Book 22');

    const parsed = parseIgbset(xml);
    expect(parsed).toHaveLength(3);
    expect(parsed[0].subtitle).toBeUndefined();
    expect(parsed[1].subtitle).toBeUndefined();
    expect(parsed[2].subtitle).toBe('DAus Book 22');
  });

  it('supports custom sourceTypeId and composerId and round-trips multi-entry setlists with 100% fidelity', () => {
    const entries: IgbsetExportEntry[] = [
      {
        startPage: 1,
        pageCount: 1,
        pdfFilename: 'dec-2026-bb.pdf',
        title: 'Bye-Ya',
        sourceTypeId: 70,
        composerId: 2263,
      },
      {
        startPage: 2,
        pageCount: 2,
        pdfFilename: 'dec-2026-bb.pdf',
        title: 'Along Came Betty',
        subtitle: 'Real Book Vol. 1',
        sourceTypeId: 70,
        composerId: 335,
      },
      {
        startPage: 4,
        pageCount: 1,
        pdfFilename: 'dec-2026-bb.pdf',
        title: "Trane's Blues",
        sourceTypeId: 71,
        composerId: 71,
      },
    ];

    const xml = serializeIgbset(entries);
    const parsed = parseIgbset(xml);

    expect(parsed).toHaveLength(entries.length);
    entries.forEach((entry, idx) => {
      expect(parsed[idx].startPage).toBe(entry.startPage);
      expect(parsed[idx].pageCount).toBe(entry.pageCount);
      expect(parsed[idx].pdfFilename).toBe(entry.pdfFilename);
      expect(parsed[idx].title).toBe(entry.title);
      expect(parsed[idx].subtitle).toBe(entry.subtitle);
      expect(parsed[idx].sourceTypeId).toBe(entry.sourceTypeId);
      expect(parsed[idx].composerId).toBe(entry.composerId);
      expect(parsed[idx].flag1).toBe(0);
      expect(parsed[idx].flag2).toBe(0);
    });
  });

  it('serializes an empty array into valid empty plist XML that round-trips to []', () => {
    const xml = serializeIgbset([]);
    expect(parseIgbset(xml)).toEqual([]);
  });
});
