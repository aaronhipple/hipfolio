import type { Chart, InstrumentTransposition, MusicalKey, PdfFile } from '../../model/types';

export interface ToastMessage {
  title: string;
  subtitle?: string;
}

export interface ChartVariantOption {
  id: string;
  chart: Chart;
  pdfFile?: PdfFile;
  isFakebookScan: boolean;
  isChordChart?: boolean;
  isMusicXmlChart?: boolean;
  title: string;
  writtenFor: InstrumentTransposition;
  keyDisplay?: string;
  pageCount: number;
  isActive: boolean;
}

export const TRANSPOSITION_ORDER: Record<InstrumentTransposition, number> = {
  C: 0,
  Bb: 1,
  Eb: 2,
  Bass: 3,
};

export const TRANSPOSITION_LABELS: Record<InstrumentTransposition, string> = {
  C: 'C',
  Bb: 'B♭',
  Eb: 'E♭',
  Bass: 'Bass',
};

export const INSTRUMENT_SHORT_LABELS: Record<InstrumentTransposition, string> = {
  C: 'C inst',
  Bb: 'B♭ inst',
  Eb: 'E♭ inst',
  Bass: 'Bass clef',
};

export const INSTRUMENT_LONG_LABELS: Record<InstrumentTransposition, string> = {
  C: 'C instruments',
  Bb: 'B♭ instruments',
  Eb: 'E♭ instruments',
  Bass: 'Bass clef',
};

export const INSTRUMENT_OPTIONS: readonly InstrumentTransposition[] = ['C', 'Bb', 'Eb', 'Bass'];

export const QUICK_LABEL_TAGS = [
  'swing',
  'ballad',
  'bossa',
  'latin',
  'funk',
  'blues',
  'waltz',
  'bebop',
  'trad',
  'holiday',
] as const;

export const PITCH_CLASS_OPTIONS: readonly { pc: MusicalKey['pitchClass']; label: string }[] = [
  { pc: 0, label: 'C' },
  { pc: 1, label: 'D♭' },
  { pc: 2, label: 'D' },
  { pc: 3, label: 'E♭' },
  { pc: 4, label: 'E' },
  { pc: 5, label: 'F' },
  { pc: 6, label: 'F♯' },
  { pc: 7, label: 'G' },
  { pc: 8, label: 'A♭' },
  { pc: 9, label: 'A' },
  { pc: 10, label: 'B♭' },
  { pc: 11, label: 'B' },
];

export const CHORD_KEY_DISPLAY_LABELS: readonly string[] = [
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
