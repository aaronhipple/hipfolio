import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChordChart, MusicalKey } from '../model/types';
import { ChordChartCanvas, formatChordChartKeyLabels } from './ChordChartCanvas';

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
});
