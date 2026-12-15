import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChordChart, MusicalKey } from '../model/types';
import { ChordChartCanvas, formatChordChartKeyLabels } from './ChordChartCanvas';

describe('ChordChartCanvas', () => {
  let container: HTMLDivElement;

  const sampleChordChart: ChordChart = {
    sourceFormat: 'ireal',
    rawProgression: '{*AT44C^7 |D-7 G7 |C^7 A-7 |D-7 G7 }[*BF^7 |F-7 Bb7 |C^7 |G7 Z',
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

  it('renders title, composer, style, tempo, note, and all parsed measures', () => {
    render(
      <ChordChartCanvas
        title="All The Things You Are"
        composer="Jerome Kern"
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

    const measures = container.querySelectorAll('[data-testid="chord-chart-measure"]');
    expect(measures.length).toBe(8);
    expect(measures[0]?.textContent).toContain('CΔ7');
    expect(measures[1]?.textContent).toContain('Dm7');
    expect(measures[1]?.textContent).toContain('G7');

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

    const measures = container.querySelectorAll('[data-testid="chord-chart-measure"]');
    // Concert C^7 (+2 semitones for Bb horn) -> Written DΔ7
    expect(measures[0]?.textContent).toContain('DΔ7');
    // Concert D-7 G7 -> Written Em7 A7
    expect(measures[1]?.textContent).toContain('Em7');
    expect(measures[1]?.textContent).toContain('A7');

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

    const measures = container.querySelectorAll('[data-testid="chord-chart-measure"]');
    // Original C -> Concert Ab (+8) -> Written Bb (+2) = +10 semitones total: C^7 -> B♭Δ7
    expect(measures[0]?.textContent).toContain('B♭Δ7');

    const keyBadge = container.querySelector('[data-testid="chord-chart-key-badge"]');
    expect(keyBadge?.textContent).toBe('Transposed to A♭ (Concert) · Written B♭ (B♭)');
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
