export type InstrumentTransposition = 'C' | 'Bb' | 'Eb' | 'Bass';

export type PitchClass = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;

export interface MusicalKey {
  pitchClass: PitchClass;
  display: string;
  quality: 'maj' | 'min';
}

export interface TwelveKeyLayout {
  order: PitchClass[];
  pagesPerKey: number;
  baseKey: PitchClass;
}

export interface PageAnchor {
  bookPage: number;
  pdfPage: number;
  note?: string;
}

export interface ResolvableChart {
  bookPage?: number;
  pdfStartPage?: number;
  pdfPages?: number[];
  pageCount: number;
  key?: MusicalKey;
  instrumentTranspositions?: Partial<Record<InstrumentTransposition, string>>;
}

export interface ResolvablePdfFile {
  pageAnchors?: PageAnchor[];
  writtenFor?: InstrumentTransposition;
  twelveKeyLayout?: TwelveKeyLayout;
}

export interface ParsedIgbsetEntry {
  startPage: number;
  sourceTypeId: number;
  pdfFilename: string;
  composerId: number;
  flag1: number;
  flag2: number;
  pageCount: number;
  rawTitle: string;
  title: string;
  subtitle?: string;
}

export type ParsedTextSetlistLine =
  | {
      type: 'section';
      title: string;
      raw: string;
    }
  | {
      type: 'tune';
      title: string;
      key?: MusicalKey;
      keyRaw?: string;
      note?: string;
      raw: string;
    };
