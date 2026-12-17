import type { MusicalKey } from '../model/types';

export interface ChordChartTortureFixture {
  id:
    | 'bass-walks-and-alternates'
    | 'multi-meter-8bar-grid'
    | 'walkups-slashes-and-nc'
    | 'classic-32bar-standard';
  title: string;
  composer: string;
  style: string;
  key: string;
  musicalKey: MusicalKey;
  tempo: number;
  rawProgression: string;
  expectedMinRows: number;
  expectedMinChords: number;
  /** Key constructs exercised by this fixture for diagnostics */
  features: readonly string[];
}

/**
 * 100% original synthetic / public-domain chord chart torture fixtures
 * exercising every hard iReal Pro notation construct:
 * - Descending/ascending bass walks & W/D invisible-root slash chords
 * - Multiple alternate chords per bar (including 5 consecutive alternates)
 * - 8-measure 2-cell rows stacked above 4-measure 4-cell rows
 * - Mid-chart meter changes (4/4, 5/4, 6/4), 1-bar & 2-bar repeats, N1/N2 endings
 * - Segno, Coda, Fermata, above/below-staff text, N.C., beat slashes, 69 & altered chords
 */
export const CHORD_CHART_TORTURE_FIXTURES: readonly ChordChartTortureFixture[] = [
  {
    id: 'bass-walks-and-alternates',
    title: 'Midnight Study',
    composer: 'Vance Clara',
    style: 'Ballad',
    key: 'Eb-',
    musicalKey: { pitchClass: 3, display: 'Ebm', quality: 'min' },
    tempo: 66,
    expectedMinRows: 10,
    expectedMinChords: 34,
    features: [
      '*i intro',
      '4/4',
      'ø7 & #9',
      '3-chord turnaround',
      'Y spacer',
      'Segno + { repeat',
      'descending bass walk sEb-,W/D,lEb-7/Db',
      'dual alternates in single bar',
      'N1/N2 endings + Fine',
      'Coda + 4-chord bars + Fermata',
    ],
    rawProgression:
      // Row 1 (16 cells): Intro 4 bars
      '[*iT44Fh7   |Bb7#9   |sEb-7,Db7,lB7 |Bb7b9   Y' +
      // Row 2 (16 cells): *A + Segno + { repeat, descending bass walk + alternates
      '*AS{sEb-,W/D,lEb-7/Db |Co7(Ch7) sAb-7,Db7,|lEb-6(Ch7) |sB-7,E7,Bb-7,Eb7,' +
      // Row 3 (16 cells): Ab-7 -> Fh7 -> N1 ending
      '|Ab-7   |Fh7  Bb7b9 |N1Eb-7   |Fh7  Bb7b9 }' +
      // Row 4 (16 cells): 8 leading blank alignment cells + N2 ending + <Fine>
      '        N2|Eb-7   |Ab7   <Fine>Y' +
      // Row 5 (16 cells): *B bridge row 1 (Ch7 B7b5)
      '*B[Ch7   |B7b5   |Bb-7   |Eb7   ' +
      // Row 6 (16 cells): Bridge row 2 with dual alternates in single bars + D.S. al 2nd ending
      '|Db9(Bb-7) (Eb7)<D.S. al 2nd ending>B9(Ab-7) (Db7)|Ab-7(F#-7) (B7)sF-7,Bb7,|Eb-7   |Ab-7  Db7 ' +
      // Row 6 (16 cells): Bridge second half
      '|Gb^7   |Fh7  Bb7#9 |Eb-7  Ab7 |Fh7  Bb7b9 ' +
      // Row 7 (16 cells): Bridge turnaround
      '|Eb-7   |Ab-7  Db7 |Gb^7   |Fh7  Bb7b9 ]' +
      // Row 8 (16 cells): Y + Coda Q + 4-chord bars
      'YQ[sEb7,Bb-7,Eb7,Ab-7,|Db7,F#-7,B7,E7,|Ab-7   |Db7   ' +
      // Row 8 (16 cells): Turnaround & Fermata ending
      '|Gb^7   |Fh7  Bb7alt |Eb-7   |flEb^7#11<*44  #9> Z',
  },
  {
    id: 'multi-meter-8bar-grid',
    title: 'Five-Four Horizon',
    composer: 'Mercer Julian',
    style: 'Fusion',
    key: 'G',
    musicalKey: { pitchClass: 7, display: 'G', quality: 'maj' },
    tempo: 118,
    expectedMinRows: 10,
    expectedMinChords: 38,
    features: [
      '8-measure 2-cell rows',
      '4-measure 4-cell rows',
      'T44 / T54 / T64 mid-chart meter changes',
      '1-bar (x) & 2-bar (r) repeats',
      'D.S. al Coda',
      'indented Coda vamp',
    ],
    rawProgression:
      // Row 1 (16 cells): 8-measure 2-cell intro row
      '[*iT44G^7 |x |F#-7 |x |G^7 |x |sF#-7 |T54lF#-7 ]' +
      // Row 2 (16 cells): 8-measure 2-cell A1 row
      '[*AT44G^7 |x |F#-7 |x |G^7 |F#-7 |C^7#11 |x ' +
      // Row 3 (16 cells): 4-measure 4-cell row with 2-chord bars
      '|B^7  G^7 |E^7  C^7#11 |B^7  G^7 |E^7  C^7#11 ]' +
      // Row 4 (16 cells): *B with Segno + 6/4 meter change + 2-bar repeat
      '[*BST64D-7   |G13   |r   |   ' +
      // Row 5 (16 cells): 5/4 + 4/4 meter changes
      '|T54C^7#11   |F7#11   |T44E-7   |A7alt   ' +
      // Row 6 (16 cells): *C section
      'Y*C[A-7   |D9sus   |G^7   |E-7   ' +
      // Row 7 (16 cells): 2-bar repeat + D.S. al Coda
      '|A-7   |D7b9   |G^7  E-7 |A-7  D7 <D.S. al Coda>]' +
      // Row 8 (16 cells): Coda with indented vamp
      'YQ{<Loops vamp>B^7  G^7 |E^7  C^7#11 |B^7  G^7 |E^7  C^7#11 }' +
      // Row 9 (16 cells): Outro tag
      '[G^7   |x   |F#-7   |G^7   Z',
  },
  {
    id: 'walkups-slashes-and-nc',
    title: 'Modal Labyrinth',
    composer: 'Lennox Maya',
    style: 'Contemporary',
    key: 'F-',
    musicalKey: { pitchClass: 5, display: 'Fm', quality: 'min' },
    tempo: 136,
    expectedMinRows: 9,
    expectedMinChords: 32,
    features: [
      'above-staff <*66open> & <*68half-time feel>',
      'below-staff <(4xs)> & <3x>',
      'N.C. (n) & beat slashes (p)',
      '5 consecutive alternate chords in 1 bar',
      'C-^7 & 69 chords',
      'Ab^7#5/Bb stacked altered slash',
      'ppsW/C,Q<Fine>C7/E, & A7#9#5',
    ],
    rawProgression:
      // Row 1 (16 cells): Intro with open vamp, N.C., and beat slashes
      '[*iT44<*66open>F-7   |n   |p,p,p,p,|F-7  <(4xs)> ]' +
      // Row 2 (16 cells): *A with 5 consecutive alternate chords in one 8-cell measure
      '[*AEb^7   (F-7) (F#-7) (G-7) (Ab6) (A6)|G-7   |C7b9   ' +
      // Row 3 (16 cells): minor-major, 69, altered stacked slash
      '|C-^7   |F69   |Ab^7#5/Bb   |G7#9b13   ' +
      // Row 4 (16 cells): half-time feel + 3x cue
      '|<*68half-time feel>Db^7#11   |C7alt  <3x> |F-7   |Bb-7 Eb7 ]' +
      // Row 5 (16 cells): *B section with section+alternate coexistence & A7#9#5
      'Y*B[Db^7(Db^7#11)   |C-7   |B-7 E7 |A7#9#5   ' +
      // Row 6 (16 cells): slash walkup into Coda/Fine
      '|Ab^7#5/Bb   |ppsW/C,Q<Fine>C7/E,|F-7   |Db7#11   ' +
      // Row 7 (16 cells): N.C. break + slashes
      '|n   |p,p,G-7,C7b9,|F-7   |C-^7   ' +
      // Row 8 (16 cells): Extended modal vamp
      '|Db^7#11   |C7alt   |F-7   |Eb7sus   ' +
      // Row 9 (16 cells): Outro
      '|Ab^7#5/Bb   |G7#9b13   |F-69   |n   Z',
  },
  {
    id: 'classic-32bar-standard',
    title: 'Sunny Promenade',
    composer: 'Benson Arthur',
    style: 'Medium Swing',
    key: 'Eb',
    musicalKey: { pitchClass: 3, display: 'Eb', quality: 'maj' },
    tempo: 138,
    expectedMinRows: 7,
    expectedMinChords: 32,
    features: [
      'Clean 32-bar AABA form',
      '1-2 chords per bar',
      '1. / 2. volta endings',
      'Δ7, ø7, °7, 7b9',
    ],
    rawProgression:
      // A1 (8 bars = 2 rows × 16 cells)
      '{*AT44Eb^7   |C7b9   |F-7   |Bb7   ' +
      '|Eb^7 C-7 |F-7 Bb7 |N1Eb^7 C7 |F-7 Bb7 }' +
      // N2 ending (8 blank cells + 2 bars = 1 row × 16 cells)
      '        N2|Eb^7   |Bb-7 Eb7 ' +
      // B bridge (8 bars = 2 rows × 16 cells)
      '[*BAb^7   |Ao7   |Eb^7/G   |C7b9   ' +
      '|F-7   |Bb7   |Eb^7 C-7 |F-7 Bb7 ]' +
      // A3 final (8 bars = 2 rows × 16 cells)
      '[*AEb^7   |C7b9   |F-7   |Bb7   ' +
      '|G-7 C7b9 |Fh7 Bb7b9 |Eb^7   |F-7 Bb7 Z',
  },
];

/**
 * Encodes all 4 torture fixtures into a single `irealb://` playlist URL
 * suitable for pasting directly into HipFolio's ImportModal.
 */
export function buildTortureIrealPlaylistUrl(playlistName = 'Chord Chart Torture Suite'): string {
  const songs = CHORD_CHART_TORTURE_FIXTURES.map((f) =>
    [
      f.title,
      f.composer,
      '',
      f.style,
      f.key,
      '',
      f.rawProgression,
      `Jazz-${f.style}`,
      String(f.tempo),
      '3',
    ].join('='),
  );
  return `irealb://${encodeURIComponent([...songs, playlistName].join('==='))}`;
}
