import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChordChart, MusicalKey } from '../model/types';
import { ChordChartCanvas, formatChordChartKeyLabels, splitNoteParts } from './ChordChartCanvas';

describe('ChordChartCanvas', () => {
  let container: HTMLDivElement;

  // Authentic 16-cell-per-row progression (2 rows of 16 cells)
  const sampleChordChart: ChordChart = {
    sourceFormat: 'ireal',
    rawProgression: '{*AT44C^7   |D-7 G7 |C^7 A-7 |D-7 G7 }[*BF^7   |F-7 Bb7 |C^7   |G7   Z',
    style: 'Medium Swing',
    tempo: 132,
  };

  const concertC: MusicalKey = { pitchClass: 0, display: 'C', quality: 'maj' };
  const concertAb: MusicalKey = { pitchClass: 8, display: 'Ab', quality: 'maj' };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
  });

  it('renders title, flipped composer, style, tempo, note, and 16-column grid rows/cells', () => {
    render(
      <ChordChartCanvas
        title="All The Things You Are"
        composer="Kern Jerome"
        chordChart={sampleChordChart}
        originalKey={concertC}
        activeInstrument="C"
        note="Count off 4 bars on hi-hat"
      />,
      container,
    );

    expect(container.querySelector('[data-testid="chord-chart-canvas"]')).toBeTruthy();
    expect(container.textContent).toContain('All The Things You Are');
    expect(container.textContent).toContain('Jerome Kern');
    expect(container.textContent).toContain('Medium Swing');
    expect(container.textContent).toContain('132 BPM');
    expect(container.textContent).toContain('Count off 4 bars on hi-hat');

    const rows = container.querySelectorAll('[data-testid="chord-chart-row"]');
    expect(rows.length).toBe(2);

    const cells = container.querySelectorAll('[data-testid="chord-chart-cell"]');
    expect(cells.length).toBe(32);
    expect(cells[0]?.textContent).toContain('CΔ7');
    expect(cells[4]?.textContent).toContain('Dm7');
    expect(cells[6]?.textContent).toContain('G7');

    const keyBadge = container.querySelector('[data-testid="chord-chart-key-badge"]');
    expect(keyBadge?.textContent).toBe('Key: C');
  });

  it('transposes chords and updates key badge when switching instrument from C to Bb', () => {
    render(
      <ChordChartCanvas
        title="Sample Tune"
        chordChart={sampleChordChart}
        originalKey={concertC}
        activeInstrument="Bb"
      />,
      container,
    );

    const cells = container.querySelectorAll('[data-testid="chord-chart-cell"]');
    // Concert C^7 (+2 semitones for Bb horn) -> Written DΔ7
    expect(cells[0]?.textContent).toContain('DΔ7');
    // Concert D-7 G7 -> Written Em7 A7
    expect(cells[4]?.textContent).toContain('Em7');
    expect(cells[6]?.textContent).toContain('A7');

    const keyBadge = container.querySelector('[data-testid="chord-chart-key-badge"]');
    expect(keyBadge?.textContent).toBe('Concert C · Written D (B♭)');
  });

  it('applies targetConcertKey override combined with horn transposition accurately', () => {
    render(
      <ChordChartCanvas
        title="Sample Tune"
        chordChart={sampleChordChart}
        originalKey={concertC}
        targetConcertKey={concertAb}
        activeInstrument="Bb"
      />,
      container,
    );

    const cells = container.querySelectorAll('[data-testid="chord-chart-cell"]');
    // Original C -> Concert Ab (+8) -> Written Bb (+2) = +10 semitones total: C^7 -> B♭Δ7
    expect(cells[0]?.textContent).toContain('B♭Δ7');

    const keyBadge = container.querySelector('[data-testid="chord-chart-key-badge"]');
    expect(keyBadge?.textContent).toBe('Transposed to A♭ (Concert) · Written B♭ (B♭)');
  });

  it('renders intro section as "in", alternate chords without parentheses, slash bass, and above/below text', () => {
    const richChart: ChordChart = {
      sourceFormat: 'ireal',
      rawProgression: '[*iT44Co7(Ch7)   |Ab^7/Bb   |Eb-7 W/D <*75open>  |F#-7   <Fine>fZ',
      style: 'Ballad',
    };

    render(
      <ChordChartCanvas
        title="Round Midnight"
        composer="Monk Thelonious"
        chordChart={richChart}
        originalKey={concertC}
        activeInstrument="C"
      />,
      container,
    );

    expect(container.textContent).toContain('Thelonious Monk');
    expect(container.textContent).toContain('in');
    // Alternate chord Ch7 -> Cø7 rendered above without parens
    expect(container.textContent).toContain('C°7');
    expect(container.textContent).toContain('Cø7');
    expect(container.textContent).not.toContain('(Cø7)');
    // Slash bass and W/D
    expect(container.textContent).toContain('A♭Δ7');
    expect(container.textContent).toContain('/B♭');
    expect(container.textContent).toContain('/D');
    // Untransposed sharp preserved
    expect(container.textContent).toContain('F♯m7');
    // Above and below texts
    expect(container.textContent).toContain('open');
    expect(container.textContent).toContain('Fine');
  });

  it('formats written key labels cleanly across major, minor, Bb, and Eb instruments', () => {
    expect(
      formatChordChartKeyLabels({ pitchClass: 0, display: 'C', quality: 'maj' }, 'Bb'),
    ).toEqual({
      concertDisplay: 'C',
      writtenDisplay: 'D',
      instrumentLabel: 'B♭',
    });
    expect(
      formatChordChartKeyLabels({ pitchClass: 3, display: 'Eb', quality: 'maj' }, 'Bb'),
    ).toEqual({
      concertDisplay: 'E♭',
      writtenDisplay: 'F',
      instrumentLabel: 'B♭',
    });
    expect(
      formatChordChartKeyLabels({ pitchClass: 4, display: 'Em', quality: 'min' }, 'Bb'),
    ).toEqual({
      concertDisplay: 'Em',
      writtenDisplay: 'F♯m',
      instrumentLabel: 'B♭',
    });
    expect(
      formatChordChartKeyLabels({ pitchClass: 0, display: 'C', quality: 'maj' }, 'Eb'),
    ).toEqual({
      concertDisplay: 'C',
      writtenDisplay: 'A',
      instrumentLabel: 'E♭',
    });
  });

  it('renders engraved Segno, Coda, and Fermata SVGs sized via CSS without hardcoded tiny dimensions', () => {
    const navChart: ChordChart = {
      sourceFormat: 'ireal',
      rawProgression: '[*AS C^7   |D-7   |G7 Q  |C^7 f  Z',
      style: 'Medium Swing',
    };

    render(
      <ChordChartCanvas
        title="Navigation Symbols Test"
        chordChart={navChart}
        originalKey={concertC}
        activeInstrument="C"
      />,
      container,
    );

    for (const label of ['Segno', 'Coda', 'Fermata']) {
      const symbol = container.querySelector(`[aria-label="${label}"]`);
      expect(symbol).toBeTruthy();
      const svg = symbol?.querySelector('svg');
      expect(svg).toBeTruthy();
      expect(svg?.getAttribute('width')).toBeNull();
      expect(svg?.getAttribute('height')).toBeNull();
      expect(svg?.getAttribute('viewBox')).toBeTruthy();
    }
  });

  it('splits pitch names cleanly into capital letter and normalized accidental', () => {
    expect(splitNoteParts('Eb')).toEqual({ letter: 'E', accidental: '♭' });
    expect(splitNoteParts('E♭')).toEqual({ letter: 'E', accidental: '♭' });
    expect(splitNoteParts('F#')).toEqual({ letter: 'F', accidental: '♯' });
    expect(splitNoteParts('F♯')).toEqual({ letter: 'F', accidental: '♯' });
    expect(splitNoteParts('C')).toEqual({ letter: 'C', accidental: '' });
    expect(splitNoteParts('')).toEqual({ letter: '', accidental: '' });
    expect(splitNoteParts(undefined)).toEqual({ letter: '', accidental: '' });
  });

  it('renders structured per-chord grid cells for root, accidental, quality, bass, invisible-root W/D, and alternate chords', () => {
    const gridChart: ChordChart = {
      sourceFormat: 'ireal',
      rawProgression: '[T44Eb-7/Db(C-^7/B)   |W/D   |C^7   |G7   Z',
      style: 'Ballad',
    };

    render(
      <ChordChartCanvas
        title="Structured Chord Grid Test"
        chordChart={gridChart}
        originalKey={concertC}
        activeInstrument="C"
      />,
      container,
    );

    const cells = container.querySelectorAll('[data-testid="chord-chart-cell"]');

    // Cell 0: Ebm7/Db main chord grid + C-^7/B alternate chord grid
    const mainGrid0 = cells[0]?.querySelector('[data-testid="chord-grid"]');
    expect(mainGrid0).toBeTruthy();
    expect(mainGrid0?.querySelector('[data-testid="chord-root-letter"]')?.textContent).toBe('E');
    expect(mainGrid0?.querySelector('[data-testid="chord-accidental"]')?.textContent).toBe('♭');
    expect(mainGrid0?.querySelector('[data-testid="chord-quality"]')?.textContent).toBe('m7');
    expect(mainGrid0?.querySelector('[data-testid="chord-bass"]')?.textContent).toBe('/D♭');

    const altGrid0 = cells[0]?.querySelector('[data-testid="chord-alt-grid"]');
    expect(altGrid0).toBeTruthy();
    expect(altGrid0?.querySelector('[data-testid="chord-root-letter"]')?.textContent).toBe('C');
    expect(altGrid0?.querySelector('[data-testid="chord-accidental"]')).toBeNull();
    expect(altGrid0?.querySelector('[data-testid="chord-quality"]')?.textContent).toBe('mΔ7');
    expect(altGrid0?.querySelector('[data-testid="chord-bass"]')?.textContent).toBe('/B');

    // Cell 4: W/D invisible-root uses the exact same .chordGrid with empty rows 1-2 and /D in row 3 (no &nbsp;)
    const wdGrid = cells[4]?.querySelector('[data-testid="chord-grid"]');
    expect(wdGrid).toBeTruthy();
    expect(wdGrid?.querySelector('[data-testid="chord-root-letter"]')).toBeNull();
    expect(wdGrid?.querySelector('[data-testid="chord-accidental"]')).toBeNull();
    expect(wdGrid?.querySelector('[data-testid="chord-quality"]')).toBeNull();
    expect(wdGrid?.querySelector('[data-testid="chord-bass"]')?.textContent).toBe('/D');
    expect(wdGrid?.textContent).toBe('/D');

    // Cell 8: C^7 has root + quality, no accidental, no bass
    const cMaj7Grid = cells[8]?.querySelector('[data-testid="chord-grid"]');
    expect(cMaj7Grid?.querySelector('[data-testid="chord-root-letter"]')?.textContent).toBe('C');
    expect(cMaj7Grid?.querySelector('[data-testid="chord-accidental"]')).toBeNull();
    expect(cMaj7Grid?.querySelector('[data-testid="chord-quality"]')?.textContent).toBe('Δ7');
    expect(cMaj7Grid?.querySelector('[data-testid="chord-bass"]')).toBeNull();
  });

  it('applies uniform per-measure density scaling from worst-case chord width/span across each measure', () => {
    const slashChart: ChordChart = {
      sourceFormat: 'ireal',
      rawProgression: '[T44C^7   |Eb-,W/D  |Eb-7/Db Ab7/C |Eb-,W/D,Eb-7/Db,Ab7/C Z',
      style: 'Ballad',
    };

    render(
      <ChordChartCanvas
        title="Uniform Measure Density Test"
        chordChart={slashChart}
        originalKey={concertC}
        activeInstrument="C"
      />,
      container,
    );

    const cells = container.querySelectorAll('[data-testid="chord-chart-cell"]');
    // Measure 1 (cell 0): C^7 in a 4-col bar -> full size (only base chordToken class)
    const cMaj7Token = cells[0]?.querySelector('span[class*="chordToken"]');
    expect(cMaj7Token?.className).not.toContain('chordCompact');
    expect(cMaj7Token?.className).not.toContain('chordTight');
    expect(cMaj7Token?.className).not.toContain('chordDense');

    // Measure 2 (cells 4-7): Ebm (1-col) + W/D (3-col) -> BOTH cells get uniform measure density class (chordCompact)
    const ebmToken = cells[4]?.querySelector('span[class*="chordToken"]');
    const wdToken = cells[5]?.querySelector('span[class*="chordToken"]');
    expect(ebmToken?.className).toContain('chordCompact');
    expect(wdToken?.className).toBe(ebmToken?.className);

    // Measure 3 (cells 8-11): Ebm7/Db (2-col) + Ab7/C (2-col) -> stacked /Db keeps horizontal footprint compact (full size)
    const ebm7DbTwoColToken = cells[8]?.querySelector('span[class*="chordToken"]');
    const ab7CTwoColToken = cells[10]?.querySelector('span[class*="chordToken"]');
    expect(ebm7DbTwoColToken?.className).not.toContain('chordDense');
    expect(ab7CTwoColToken?.className).toBe(ebm7DbTwoColToken?.className);

    // Measure 4 (cells 12-15): 4 chords in 4 cells (Ebm, W/D, Ebm7/Db, Ab7/C) -> ALL 4 share the exact same worst-case density class
    const m4Tokens = [12, 13, 14, 15].map((idx) =>
      cells[idx]?.querySelector('span[class*="chordToken"]'),
    );
    expect(m4Tokens[0]?.className).toMatch(/chordTight|chordDense/);
    for (const token of m4Tokens) {
      expect(token?.className).toBe(m4Tokens[0]?.className);
    }
  });
});
