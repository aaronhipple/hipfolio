import { describe, expect, it } from 'vitest';
import { parseTextSetlist } from './textSetlistParser';

describe('textSetlistParser', () => {
  it('parses text setlists with section headers, numbered lines, keys, and stage notes', () => {
    const text = `
      Set 1:
      1. Autumn Leaves (Eb) — Swing medium
      2. Giant Steps [Cm] – Up tempo // solo piano

      Set 2:
      - All The Things You Are (Ab maj)
      * Confirmation

      Encore
      1. Blue Monk
    `;

    const lines = parseTextSetlist(text);

    expect(lines.length).toBeGreaterThan(0);

    // Section 1
    expect(lines[0]).toEqual({
      type: 'section',
      title: 'Set 1',
      raw: '      Set 1:',
    });

    // Tune 1
    expect(lines[1]).toEqual(
      expect.objectContaining({
        type: 'tune',
        title: 'Autumn Leaves',
        key: { pitchClass: 3, display: 'Eb', quality: 'maj' },
        note: 'Swing medium',
      }),
    );

    // Tune 2
    expect(lines[2]).toEqual(
      expect.objectContaining({
        type: 'tune',
        title: 'Giant Steps',
        key: { pitchClass: 0, display: 'Cm', quality: 'min' },
        note: 'Up tempo // solo piano',
      }),
    );

    // Section 2
    expect(lines[3]).toEqual({
      type: 'section',
      title: 'Set 2',
      raw: '      Set 2:',
    });

    // Tune 3
    expect(lines[4]).toEqual(
      expect.objectContaining({
        type: 'tune',
        title: 'All The Things You Are',
        key: { pitchClass: 8, display: 'Ab', quality: 'maj' },
      }),
    );
  });
});
