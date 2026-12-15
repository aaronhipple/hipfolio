import type { IrealGridRow, ParsedIrealChord, ParsedIrealMeasure } from './irealParser';
import { parseMusicalKey, transposePitchClass } from './transposition';
import type { MusicalKey, PitchClass } from './types';

const NOTE_TO_PITCH_CLASS: Record<string, PitchClass> = {
  'B#': 0,
  C: 0,
  'C#': 1,
  Db: 1,
  D: 2,
  'D#': 3,
  Eb: 3,
  E: 4,
  Fb: 4,
  'E#': 5,
  F: 5,
  'F#': 6,
  Gb: 6,
  G: 7,
  'G#': 8,
  Ab: 8,
  A: 9,
  'A#': 10,
  Bb: 10,
  B: 11,
  Cb: 11,
};

const FLAT_NOTE_NAMES: readonly string[] = [
  'C',
  'D♭',
  'D',
  'E♭',
  'E',
  'F',
  'G♭',
  'G',
  'A♭',
  'A',
  'B♭',
  'B',
];

const SHARP_NOTE_NAMES: readonly string[] = [
  'C',
  'C♯',
  'D',
  'D♯',
  'E',
  'F',
  'F♯',
  'G',
  'G♯',
  'A',
  'A♯',
  'B',
];

/**
 * Parses an iReal Pro key string (e.g. "C", "Bb", "E-", "F#-", "Bb-") into a canonical `MusicalKey`.
 */
export function parseIrealKey(keyStr: string): MusicalKey | undefined {
  return parseMusicalKey(keyStr) ?? undefined;
}

/**
 * Formats an iReal Pro chord quality string into clean musician-readable typography:
 * `^` -> `Δ`, `-` -> `m`, `h` -> `ø`, `o` -> `°`, `b` -> `♭`, `#` -> `♯`.
 */
export function formatIrealQuality(quality?: string): string {
  if (!quality) return '';
  return quality
    .replace(/\^/g, 'Δ')
    .replace(/-/g, 'm')
    .replace(/h/g, 'ø')
    .replace(/o/g, '°')
    .replace(/b/g, '♭')
    .replace(/#/g, '♯');
}

/**
 * Transposes a single pitch name (e.g. "C", "F#", "Bb", "B♭") by `semitones`
 * and formats the accidental using `♭` or `♯` according to `preferFlats`.
 * When `semitones === 0` (mod 12), preserves the original sharp/flat spelling
 * and only converts ASCII `#`/`b` to `♯`/`♭`.
 */
export function transposePitchName(note: string, semitones: number, preferFlats: boolean): string {
  const normalized = note.trim().replace(/♯/g, '#').replace(/♭/g, 'b');
  const pc = NOTE_TO_PITCH_CLASS[normalized];
  if (pc === undefined) return note;

  const normalizedSemitones = ((semitones % 12) + 12) % 12;
  if (normalizedSemitones === 0) {
    return normalized.replace(/#/g, '♯').replace(/b/g, '♭');
  }

  const nextPc = transposePitchClass(pc, normalizedSemitones);
  return preferFlats ? FLAT_NOTE_NAMES[nextPc] : SHARP_NOTE_NAMES[nextPc];
}

function transposeChord(
  chord: ParsedIrealChord,
  semitones: number,
  preferFlats: boolean,
): ParsedIrealChord {
  const next: ParsedIrealChord = { ...chord };
  if (chord.root) {
    next.root = transposePitchName(chord.root, semitones, preferFlats);
  }
  if (chord.bass) {
    next.bass = transposePitchName(chord.bass, semitones, preferFlats);
  }
  if (chord.alternate) {
    next.alternate = transposeChord(chord.alternate, semitones, preferFlats);
  }
  return next;
}

/**
 * Pure, non-mutating transposition of parsed iReal Pro measures.
 * Transposes every chord's `root`, `bass`, and `alternate` chord.
 */
export function transposeIrealMeasures(
  measures: ParsedIrealMeasure[],
  semitones: number,
  preferFlats: boolean,
): ParsedIrealMeasure[] {
  return measures.map((measure) => ({
    ...measure,
    texts: [...measure.texts],
    chords: measure.chords.map((chord) => transposeChord(chord, semitones, preferFlats)),
  }));
}

/**
 * Pure, non-mutating transposition of a parsed 16-column iReal Pro cell grid.
 * Transposes every cell's `chord` and `alternateChord`.
 */
export function transposeIrealGrid(
  rows: IrealGridRow[],
  semitones: number,
  preferFlats: boolean,
): IrealGridRow[] {
  return rows.map((row) => ({
    ...row,
    cells: row.cells.map((cell) => ({
      ...cell,
      texts: cell.texts.map((text) => ({ ...text })),
      ...(cell.chord ? { chord: transposeChord(cell.chord, semitones, preferFlats) } : {}),
      ...(cell.alternateChord
        ? { alternateChord: transposeChord(cell.alternateChord, semitones, preferFlats) }
        : {}),
    })),
  }));
}

const SHARP_MAJOR_KEYS = new Set<PitchClass>([7, 2, 9, 4, 11]); // G, D, A, E, B
const SHARP_MINOR_KEYS = new Set<PitchClass>([4, 11, 6, 1, 8]); // Em, Bm, F#m, C#m, G#m

/**
 * Determines whether flat spelling (`♭`) should be preferred for a given key signature.
 * - Flat keys: F, Bb, Eb, Ab, Db, Gb / Dm, Gm, Cm, Fm, Bbm, Ebm -> `true`
 * - Sharp keys: G, D, A, E, B / Em, Bm, F#m, C#m, G#m -> `false`
 * - C major / A minor -> `true` (standard jazz convention)
 */
export function shouldPreferFlatsForKey(pitchClass: PitchClass, quality: 'maj' | 'min'): boolean {
  if (quality === 'min') {
    return !SHARP_MINOR_KEYS.has(pitchClass);
  }
  return !SHARP_MAJOR_KEYS.has(pitchClass);
}
