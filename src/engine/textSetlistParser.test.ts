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

  it('handles real-world bandleader setlists with rich parentheticals, URLs, STRETCH cues, SET BREAK, and EXTRAS', () => {
    const text = `
Best Kind of Bad Luck (slow rock 6/8 D)
Out On The Town (E up-tempo) STRETCH
Good hearted woman (Waylon & Willie cover key of D, key change to E) STRETCH
https://youtu.be/aKw834trRWo?si=b4C0cdBvDy26DP8q
SET BREAK
If My Life Were A Song (E - 6/8 mid-tempo rock)
Good Time Charlie’s Got The Blues (Waylon Jennings E) https://open.spotify.com/track/5c5DrPi5G4qDLj79p6fWCG
EXTRAS:
Kid No More (mid-tempo rock A)*
Outside Lookin’ In (E mid-tempo rock) /
    `;

    const lines = parseTextSetlist(text);
    expect(lines.map((l) => `${l.type}:${l.title}`)).toEqual([
      'tune:Best Kind of Bad Luck',
      'tune:Out On The Town',
      'tune:Good hearted woman',
      'section:SET BREAK',
      'tune:If My Life Were A Song',
      'tune:Good Time Charlie’s Got The Blues',
      'section:EXTRAS',
      'tune:Kid No More',
      'tune:Outside Lookin’ In',
    ]);

    // Rich parenthetical keys & notes extracted cleanly
    expect(lines[0]).toMatchObject({
      type: 'tune',
      title: 'Best Kind of Bad Luck',
      key: { display: 'D' },
      note: 'slow rock 6/8 D',
    });

    // STRETCH cue + standalone YouTube URL attached to preceding tune
    const goodHearted = lines[2];
    expect(goodHearted.type).toBe('tune');
    if (goodHearted.type === 'tune') {
      expect(goodHearted).toMatchObject({
        title: 'Good hearted woman',
        key: { display: 'D' },
      });
      expect(goodHearted.note).toContain('STRETCH');
      expect(goodHearted.note).toContain('https://youtu.be/aKw834trRWo');
    }

    // Hyphen inside parenthetical "(E - 6/8 mid-tempo rock)" is NOT split as a stage-note dash
    expect(lines[4]).toMatchObject({
      type: 'tune',
      title: 'If My Life Were A Song',
      key: { display: 'E' },
      note: 'E - 6/8 mid-tempo rock',
    });

    // Inline Spotify URL moved to note
    const charlie = lines[5];
    expect(charlie.type).toBe('tune');
    if (charlie.type === 'tune') {
      expect(charlie).toMatchObject({
        title: 'Good Time Charlie’s Got The Blues',
        key: { display: 'E' },
      });
      expect(charlie.note).toContain('https://open.spotify.com/track/');
    }

    // Trailing '*' and '/' stripped cleanly
    expect(lines[7]).toMatchObject({ type: 'tune', title: 'Kid No More', key: { display: 'A' } });
    expect(lines[8]).toMatchObject({
      type: 'tune',
      title: 'Outside Lookin’ In',
      key: { display: 'E' },
    });
  });
});
