import { describe, expect, it } from 'vitest';
import { parseCsvIndex } from './csvIndexParser';

describe('csvIndexParser', () => {
  it('parses comma-delimited CSV with standard headers', () => {
    const csv = `title,page,pages,key,composer,lyricist,year
Autumn Leaves,1,2,G,Joseph Kosma,Johnny Mercer,1945
All of Me,3,1,C,Gerald Marks,Seymour Simons,1931`;

    const entries = parseCsvIndex(csv);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      title: 'Autumn Leaves',
      startPage: 1,
      pageCount: 2,
      key: 'G',
      composer: 'Joseph Kosma',
      lyricist: 'Johnny Mercer',
      year: 1945,
    });
    expect(entries[1]).toEqual({
      title: 'All of Me',
      startPage: 3,
      pageCount: 1,
      key: 'C',
      composer: 'Gerald Marks',
      lyricist: 'Seymour Simons',
      year: 1931,
    });
  });

  it('detects semicolon delimiter when semicolons outnumber commas', () => {
    const csv = `song;start_page;page_count;key;composer
Blue Train;10;2;Eb;John Coltrane
Giant Steps;12;3;B;John Coltrane`;

    const entries = parseCsvIndex(csv);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      title: 'Blue Train',
      startPage: 10,
      pageCount: 2,
      key: 'Eb',
      composer: 'John Coltrane',
    });
    expect(entries[1]).toMatchObject({
      title: 'Giant Steps',
      startPage: 12,
      pageCount: 3,
      key: 'B',
    });
  });

  it('handles quoted titles with commas and escaped quotes', () => {
    const csv = `name,page,pagecount,composer
"All of Me, The",1,2,Marks
"Say It ""(Over and Over Again)""",3,1,McHugh`;

    const entries = parseCsvIndex(csv);
    expect(entries).toHaveLength(2);
    expect(entries[0].title).toBe('All of Me, The');
    expect(entries[0].startPage).toBe(1);
    expect(entries[0].pageCount).toBe(2);

    expect(entries[1].title).toBe('Say It "(Over and Over Again)"');
    expect(entries[1].startPage).toBe(3);
    expect(entries[1].pageCount).toBe(1);
  });

  it('infers missing page counts from consecutive startPages and clamps to >= 1', () => {
    const csv = `title,page
Song A,1
Song B,3
Song C,3
Song D,8`;

    const entries = parseCsvIndex(csv);
    expect(entries).toHaveLength(4);
    expect(entries[0].pageCount).toBe(2); // 3 - 1 = 2
    expect(entries[1].pageCount).toBe(1); // 3 - 3 = 0, clamped to 1
    expect(entries[2].pageCount).toBe(5); // 8 - 3 = 5
    expect(entries[3].pageCount).toBe(1); // Last entry defaults to 1
  });

  it('handles empty or whitespace-only CSV input', () => {
    expect(parseCsvIndex('')).toEqual([]);
    expect(parseCsvIndex('   \n  ')).toEqual([]);
  });

  it('throws error when required headers (title or page) are missing', () => {
    const noPage = `title,composer\nSong A,Mozart`;
    expect(() => parseCsvIndex(noPage)).toThrowError(/CSV must include/i);

    const noTitle = `page,composer\n1,Mozart`;
    expect(() => parseCsvIndex(noTitle)).toThrowError(/CSV must include/i);
  });

  it('skips rows with missing titles or invalid page numbers', () => {
    const csv = `title,page
,5
Valid Song,abc
Another Song,10`;

    const entries = parseCsvIndex(csv);
    expect(entries).toHaveLength(1);
    expect(entries[0].title).toBe('Another Song');
    expect(entries[0].startPage).toBe(10);
  });
});
