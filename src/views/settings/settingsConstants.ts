import type { InstrumentTransposition } from '../../model/types';

export const INSTRUMENT_OPTIONS: { id: InstrumentTransposition; label: string }[] = [
  { id: 'C', label: 'C (Concert)' },
  { id: 'Bb', label: 'B♭' },
  { id: 'Eb', label: 'E♭' },
  { id: 'Bass', label: 'Bass' },
];

export const CANONICAL_TRANSPOSITIONS: readonly InstrumentTransposition[] = [
  'C',
  'Bb',
  'Eb',
  'Bass',
];

export const DEFAULT_PEDAL_NEXT = ['ArrowRight', 'ArrowDown', 'PageDown', ' '];
export const DEFAULT_PEDAL_PREV = ['ArrowLeft', 'ArrowUp', 'PageUp'];
