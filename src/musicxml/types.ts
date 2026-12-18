import type { MusicalKey } from '../model/types';

export type MusicXmlEngineId = 'osmd' | 'verovio';
export type MusicXmlClefMode = 'auto' | 'treble' | 'bass';

export interface MusicXmlMetadata {
  title: string;
  composer?: string;
  lyricist?: string;
  key: MusicalKey;
  fifths: number;
  hasLyrics: boolean;
  measureCount: number;
}

export interface MusicXmlEngraveRequest {
  xml: string;
  /** Total semitone shift from source XML pitches (concert key delta + instrument offset + octaveShift * 12). */
  semitoneOffset: number;
  /** Target written key (after concert key override + instrument transposition) for enharmonic spelling (e.g. Db vs C#). */
  targetWrittenKey: MusicalKey;
  /** Source XML `<fifths>` (-7..7). */
  sourceFifths: number;
  clef: MusicXmlClefMode;
  showLyrics: boolean;
  avoidDoubleAccidentals: boolean;
  widthPx: number;
  heightPx: number;
}

export interface MusicXmlEngraveResult {
  engineId: MusicXmlEngineId;
  svgPages: string[];
  renderTimeMs: number;
}

export interface MusicXmlEngraver {
  readonly id: MusicXmlEngineId;
  readonly label: string;
  engrave(req: MusicXmlEngraveRequest): Promise<MusicXmlEngraveResult>;
}
