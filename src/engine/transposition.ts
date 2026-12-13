import type { InstrumentTransposition, MusicalKey, PitchClass, TwelveKeyLayout } from './types';

export interface PitchClassLabel {
  pitchClass: PitchClass;
  label: string;
}

export const PITCH_CLASS_LABELS: ReadonlyArray<PitchClassLabel> = [
  { pitchClass: 0, label: 'C' },
  { pitchClass: 1, label: 'Db' },
  { pitchClass: 2, label: 'D' },
  { pitchClass: 3, label: 'Eb' },
  { pitchClass: 4, label: 'E' },
  { pitchClass: 5, label: 'F' },
  { pitchClass: 6, label: 'Gb' },
  { pitchClass: 7, label: 'G' },
  { pitchClass: 8, label: 'Ab' },
  { pitchClass: 9, label: 'A' },
  { pitchClass: 10, label: 'Bb' },
  { pitchClass: 11, label: 'B' },
] as const;

const ROOT_NOTE_TO_PITCH_CLASS: Record<string, PitchClass> = {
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

/**
 * Parses musical key strings like 'Eb', 'C#m', 'F#', 'Bbm', 'G minor', 'Db maj', 'A-'.
 * Returns MusicalKey object or null if invalid.
 */
export function parseMusicalKey(input: string): MusicalKey | null {
  if (!input) return null;

  const trimmed = input.trim();
  // Regex to match:
  // 1: Root letter (A-G)
  // 2: Accidental (#, b, ♯, ♭)
  // 3: Quality indicator (min, minor, m, -, maj, major, M, or empty)
  const keyRegex = /^\s*([A-Ga-g])([#b♯♭]?)\s*(min(?:or)?|maj(?:or)?|[mM\-]|)\s*$/;
  const match = trimmed.match(keyRegex);
  if (!match) return null;

  const letter = match[1].toUpperCase();
  let accidental = match[2] || '';
  if (accidental === '♯') accidental = '#';
  if (accidental === '♭') accidental = 'b';

  const root = `${letter}${accidental}`;
  const pc = ROOT_NOTE_TO_PITCH_CLASS[root];
  if (pc === undefined) return null;

  const qualityRaw = match[3] || '';
  const isMinor = /^(?:min(?:or)?|m|-)$/i.test(qualityRaw);
  const quality: 'maj' | 'min' = isMinor ? 'min' : 'maj';
  const display = isMinor ? `${root}m` : root;

  return {
    pitchClass: pc,
    display,
    quality,
  };
}

/**
 * Returns semitone transposition offset for an instrument:
 * C: 0, Bb: 2, Eb: 9, Bass: 0.
 */
export function instrumentOffsetSemitones(inst: InstrumentTransposition): number {
  switch (inst) {
    case 'C':
      return 0;
    case 'Bb':
      return 2;
    case 'Eb':
      return 9;
    case 'Bass':
      return 0;
  }
}

/**
 * Transposes a PitchClass (0..11) by a given number of semitones.
 */
export function transposePitchClass(pc: PitchClass, semitones: number): PitchClass {
  const transposed = (((pc + semitones) % 12) + 12) % 12;
  return transposed as PitchClass;
}

/**
 * Converts a concert PitchClass to the written PitchClass for the given instrument.
 * e.g. Concert Ab (8) for Bb instrument (+2) -> Written Bb (10).
 */
export function concertToWrittenPitchClass(
  concertPc: PitchClass,
  inst: InstrumentTransposition,
): PitchClass {
  return transposePitchClass(concertPc, instrumentOffsetSemitones(inst));
}

/**
 * Computes the page offset within a 12-key song block for the target PitchClass.
 */
export function twelveKeyPageOffset(layout: TwelveKeyLayout, targetPc: PitchClass): number {
  const baseIndex = layout.order.indexOf(layout.baseKey);
  const targetIndex = layout.order.indexOf(targetPc);

  let stepOffset: number;
  if (baseIndex !== -1 && targetIndex !== -1) {
    stepOffset = (targetIndex - baseIndex + 12) % 12;
  } else {
    // Fallback: chromatic distance
    stepOffset = (targetPc - layout.baseKey + 12) % 12;
  }

  const pagesPerKey = Math.max(1, layout.pagesPerKey || 1);
  return stepOffset * pagesPerKey;
}
