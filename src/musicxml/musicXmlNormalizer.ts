import type { MusicalKey, PitchClass } from '../model/types';
import type { MusicXmlClefMode, MusicXmlEngineId, MusicXmlMetadata } from './types';

const MAJOR_KEYS_BY_FIFTHS: ReadonlyArray<{ pitchClass: PitchClass; display: string }> = [
  { pitchClass: 11, display: 'Cb' }, // -7
  { pitchClass: 6, display: 'Gb' }, // -6
  { pitchClass: 1, display: 'Db' }, // -5
  { pitchClass: 8, display: 'Ab' }, // -4
  { pitchClass: 3, display: 'Eb' }, // -3
  { pitchClass: 10, display: 'Bb' }, // -2
  { pitchClass: 5, display: 'F' }, // -1
  { pitchClass: 0, display: 'C' }, // 0
  { pitchClass: 7, display: 'G' }, // +1
  { pitchClass: 2, display: 'D' }, // +2
  { pitchClass: 9, display: 'A' }, // +3
  { pitchClass: 4, display: 'E' }, // +4
  { pitchClass: 11, display: 'B' }, // +5
  { pitchClass: 6, display: 'F#' }, // +6
  { pitchClass: 1, display: 'C#' }, // +7
];

const MINOR_KEYS_BY_FIFTHS: ReadonlyArray<{ pitchClass: PitchClass; display: string }> = [
  { pitchClass: 8, display: 'Abm' }, // -7
  { pitchClass: 3, display: 'Ebm' }, // -6
  { pitchClass: 10, display: 'Bbm' }, // -5
  { pitchClass: 5, display: 'Fm' }, // -4
  { pitchClass: 0, display: 'Cm' }, // -3
  { pitchClass: 7, display: 'Gm' }, // -2
  { pitchClass: 2, display: 'Dm' }, // -1
  { pitchClass: 9, display: 'Am' }, // 0
  { pitchClass: 4, display: 'Em' }, // +1
  { pitchClass: 11, display: 'Bm' }, // +2
  { pitchClass: 6, display: 'F#m' }, // +3
  { pitchClass: 1, display: 'C#m' }, // +4
  { pitchClass: 8, display: 'G#m' }, // +5
  { pitchClass: 3, display: 'D#m' }, // +6
  { pitchClass: 10, display: 'A#m' }, // +7
];

// Major tonic letter index (C=0..B=6) for fifths -7..7
const MAJOR_LETTER_BY_FIFTHS: ReadonlyArray<number> = [
  6, // -7 Cb
  4, // -6 Gb
  1, // -5 Db
  5, // -4 Ab
  2, // -3 Eb
  6, // -2 Bb
  3, // -1 F
  0, //  0 C
  4, // +1 G
  1, // +2 D
  5, // +3 A
  2, // +4 E
  6, // +5 B
  3, // +6 F#
  0, // +7 C#
];

const LETTER_TO_INDEX: Readonly<Record<string, number>> = {
  C: 0,
  D: 1,
  E: 2,
  F: 3,
  G: 4,
  A: 5,
  B: 6,
};

const MAJOR_SCALE_SEMITONES = [0, 2, 4, 5, 7, 9, 11] as const;

// Matches MuseScore's `chords_jazz.xml` house style (minus for minor, Δ7, ø, °).
const KIND_TEXT_MAP: Readonly<Record<string, string>> = {
  major: '',
  minor: '-',
  dominant: '7',
  'major-seventh': 'Δ7',
  'minor-seventh': '-7',
  'half-diminished': 'ø',
  diminished: '°',
  'diminished-seventh': '°7',
  augmented: '+',
  'augmented-seventh': '+7',
  'major-sixth': '6',
  'minor-sixth': '-6',
  'dominant-ninth': '9',
  'major-ninth': 'Δ9',
  'minor-ninth': '-9',
  'dominant-11th': '11',
  'major-11th': 'Δ11',
  'minor-11th': '-11',
  'dominant-13th': '13',
  'major-13th': 'Δ13',
  'minor-13th': '-13',
  'suspended-fourth': 'sus4',
  'suspended-second': 'sus2',
  none: 'N.C.',
};

function formatJazzChordKindText(raw: string): string {
  const s = raw.trim();
  if (!s || s === 'major') return '';
  return s
    .replace(/^(?:Maj|maj|M)7\b/, 'Δ7')
    .replace(/^(?:Maj|maj|M)9\b/, 'Δ9')
    .replace(/^(?:Maj|maj|M)11\b/, 'Δ11')
    .replace(/^(?:Maj|maj|M)13\b/, 'Δ13')
    .replace(/^(?:Maj|maj|M)6\b/, '6')
    .replace(/^(?:m7b5|mi7b5|-7b5|m7♭5)\b/i, 'ø')
    .replace(/^dim7\b/i, '°7')
    .replace(/^dim\b/i, '°')
    .replace(/^aug7\b/i, '+7')
    .replace(/^aug\b/i, '+')
    .replace(/^m7\b/i, '-7')
    .replace(/^m9\b/i, '-9')
    .replace(/^m11\b/i, '-11')
    .replace(/^m13\b/i, '-13')
    .replace(/^m6\b/i, '-6')
    .replace(/^m\b/i, '-')
    .replace(/b(5|9|11|13)/g, '♭$1')
    .replace(/#(5|9|11|13)/g, '♯$1');
}

function clampFifths(fifths: number): number {
  if (!Number.isFinite(fifths)) return 0;
  return Math.max(-7, Math.min(7, Math.round(fifths)));
}

function cleanWhitespace(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function stripFilenameExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  return base.replace(/\.(?:mxl|musicxml|xml)$/i, '').trim();
}

export function fifthsToMusicalKey(fifths: number, mode?: string | null): MusicalKey {
  const clamped = clampFifths(fifths);
  const idx = clamped + 7;
  const isMinor = mode?.trim().toLowerCase() === 'minor';

  if (isMinor) {
    const entry = MINOR_KEYS_BY_FIFTHS[idx];
    return {
      pitchClass: entry.pitchClass,
      display: entry.display,
      quality: 'min',
    };
  }

  const entry = MAJOR_KEYS_BY_FIFTHS[idx];
  return {
    pitchClass: entry.pitchClass,
    display: entry.display,
    quality: 'maj',
  };
}

function parseMusicXmlDoc(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('Invalid MusicXML: XML parsing failed');
  }
  return doc;
}

const PLACEHOLDER_METADATA_RE =
  /^(?:untitled(?:\s+score)?|composer\s*\/\s*arranger|composer|arranger|lyricist|subtitle)$/i;

function usableMetadataText(raw: string | null | undefined): string {
  const cleaned = cleanWhitespace(raw);
  if (!cleaned || PLACEHOLDER_METADATA_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function readCreditWordsByType(doc: Document, creditType: string): string {
  for (const credit of Array.from(doc.querySelectorAll('credit'))) {
    const typeText = cleanWhitespace(
      credit.querySelector('credit-type')?.textContent,
    ).toLowerCase();
    const attrType = (credit.getAttribute('credit-type') ?? '').trim().toLowerCase();
    if (typeText !== creditType && attrType !== creditType) continue;
    const words = Array.from(credit.querySelectorAll('credit-words'))
      .map((el) => usableMetadataText(el.textContent))
      .filter(Boolean)
      .join(' ');
    if (words) return words;
  }
  return '';
}

export function extractMusicXmlMetadata(xml: string, fallbackFilename?: string): MusicXmlMetadata {
  const doc = parseMusicXmlDoc(xml);

  const workTitle = usableMetadataText(doc.querySelector('work > work-title')?.textContent);
  const movementTitle = usableMetadataText(doc.querySelector('movement-title')?.textContent);
  const creditTitle = readCreditWordsByType(doc, 'title');
  const filenameTitle = fallbackFilename
    ? usableMetadataText(stripFilenameExtension(fallbackFilename))
    : '';

  const title = workTitle || movementTitle || creditTitle || filenameTitle || 'Untitled Lead Sheet';

  const composer =
    usableMetadataText(
      doc.querySelector('identification > creator[type="composer"]')?.textContent,
    ) ||
    readCreditWordsByType(doc, 'composer') ||
    undefined;

  const lyricist =
    usableMetadataText(
      doc.querySelector('identification > creator[type="lyricist"]')?.textContent,
    ) ||
    readCreditWordsByType(doc, 'lyricist') ||
    undefined;

  const fifthsRaw = doc.querySelector('attributes > key > fifths')?.textContent;
  const fifths = fifthsRaw !== null && fifthsRaw !== undefined ? clampFifths(Number(fifthsRaw)) : 0;
  const mode =
    cleanWhitespace(doc.querySelector('attributes > key > mode')?.textContent) || undefined;
  const key = fifthsToMusicalKey(fifths, mode);

  const hasLyrics = Boolean(doc.querySelector('lyric > text'));
  const firstPart = doc.querySelector('part');
  const measureCount =
    (firstPart ? firstPart.querySelectorAll('measure').length : 0) ||
    doc.querySelectorAll('part > measure').length ||
    1;

  return {
    title,
    composer,
    lyricist,
    key,
    fifths,
    hasLyrics,
    measureCount,
  };
}

export function computeVerovioTransposeInterval(
  sourceFifths: number,
  semitoneOffset: number,
  targetWrittenKey: MusicalKey,
): string {
  if (semitoneOffset === 0) return '';

  const clampedFifths = clampFifths(sourceFifths);
  const sourceMajorLetter = MAJOR_LETTER_BY_FIFTHS[clampedFifths + 7];

  const firstChar = targetWrittenKey.display.trim().charAt(0).toUpperCase();
  const writtenLetter = LETTER_TO_INDEX[firstChar] ?? 0;
  const targetMajorLetter =
    targetWrittenKey.quality === 'min' ? (writtenLetter + 2) % 7 : writtenLetter;

  const modSteps = (((targetMajorLetter - sourceMajorLetter) % 7) + 7) % 7;
  const targetApproxSteps = (semitoneOffset * 7) / 12;
  const k = Math.round((targetApproxSteps - modSteps) / 7);
  const dSteps = modSteps + 7 * k;

  const fallbackSemitones = semitoneOffset > 0 ? `+${semitoneOffset}` : String(semitoneOffset);

  if (
    (semitoneOffset > 0 && dSteps < 0) ||
    (semitoneOffset < 0 && dSteps > 0) ||
    (dSteps === 0 && Math.abs(semitoneOffset) > 2)
  ) {
    return fallbackSemitones;
  }

  const sign = semitoneOffset >= 0 ? '+' : '-';
  const absSteps = Math.abs(dSteps);
  const absSemis = Math.abs(semitoneOffset);
  const octaves = Math.floor(absSteps / 7);
  const stepInOctave = absSteps % 7;
  const standardSemis = octaves * 12 + MAJOR_SCALE_SEMITONES[stepInOctave];
  const diff = absSemis - standardSemis;

  const isPerfect = stepInOctave === 0 || stepInOctave === 3 || stepInOctave === 4;
  let quality: string;

  if (isPerfect) {
    if (diff === 0) quality = 'P';
    else if (diff === 1) quality = 'A';
    else if (diff === -1) quality = 'd';
    else return fallbackSemitones;
  } else {
    if (diff === 0) quality = 'M';
    else if (diff === -1) quality = 'm';
    else if (diff === 1) quality = 'A';
    else if (diff === -2) quality = 'd';
    else return fallbackSemitones;
  }

  return `${sign}${quality}${absSteps + 1}`;
}

/**
 * MuseScore exports `<measure-repeat>` regions by unrolling the repeated measures
 * (including full copies of `<direction>` tempo/staff/rehearsal text, `<harmony>` chord symbols,
 * and `<lyric>` elements) so other readers have playback content. Layout engines then draw
 * the measure-repeat symbol for the notes while still rendering those duplicated annotations
 * a second time. Strip non-note display annotations from the repeated measures (leaving the
 * source measures and `<measure-style><measure-repeat>` markers intact).
 */
function stripDuplicatedMeasureRepeatAnnotations(doc: Document): void {
  for (const part of Array.from(doc.querySelectorAll('part'))) {
    const measures = Array.from(part.children).filter((el) => el.tagName === 'measure');
    if (measures.length === 0) continue;

    const stripIndices = new Set<number>();
    let activeStart = -1;
    for (let i = 0; i < measures.length; i++) {
      const measure = measures[i];
      const repeatEl = measure.querySelector('measure-style > measure-repeat');
      const type = repeatEl?.getAttribute('type');
      if (type === 'start') {
        activeStart = i;
      } else if (type === 'stop') {
        if (activeStart >= 0) {
          for (let k = activeStart; k < i; k++) {
            stripIndices.add(k);
          }
          activeStart = -1;
        }
      }
    }
    if (activeStart >= 0) {
      for (let k = activeStart; k < measures.length; k++) {
        stripIndices.add(k);
      }
    }

    for (const idx of stripIndices) {
      const measure = measures[idx];
      for (const child of Array.from(measure.children)) {
        if (child.tagName === 'direction' || child.tagName === 'harmony') {
          child.remove();
        }
      }
      for (const lyric of Array.from(measure.querySelectorAll('note > lyric'))) {
        lyric.remove();
      }
    }
  }
}

/**
 * OSMD reads explicit `<repeat direction="backward" times="N"/>` for playback,
 * but doesn't draw the `Nx` repeat-count annotation that MuseScore displays above
 * the repeat barline. Add a bold `<words>Nx</words>` direction right before the barline.
 */
function annotateExplicitRepeatCounts(doc: Document): void {
  for (const measure of Array.from(doc.querySelectorAll('part > measure'))) {
    const backRepeat = measure.querySelector('barline > repeat[direction="backward"][times]');
    if (!backRepeat) continue;
    const times = Number.parseInt(cleanWhitespace(backRepeat.getAttribute('times')), 10);
    if (!Number.isFinite(times) || times <= 2) continue;

    const direction = doc.createElement('direction');
    direction.setAttribute('placement', 'above');
    const dirType = doc.createElement('direction-type');
    const words = doc.createElement('words');
    words.textContent = `${times}x`;
    dirType.appendChild(words);
    direction.appendChild(dirType);

    const barline = backRepeat.parentElement;
    if (barline && barline.parentNode === measure) {
      measure.insertBefore(direction, barline);
    } else {
      measure.appendChild(direction);
    }
  }
}

export function prepareMusicXmlForEngraving(
  xml: string,
  opts: { clef: MusicXmlClefMode; showLyrics: boolean; engine?: MusicXmlEngineId },
): string {
  const doc = parseMusicXmlDoc(xml);
  const forOsmd = opts.engine === 'osmd';
  stripDuplicatedMeasureRepeatAnnotations(doc);
  annotateExplicitRepeatCounts(doc);

  // 1. Suppress boilerplate single-part <part-name> / <part-abbreviation>
  const scoreParts = doc.querySelectorAll('part-list > score-part');
  if (scoreParts.length === 1) {
    const singlePart = scoreParts[0];
    for (const el of singlePart.querySelectorAll('part-name, part-abbreviation')) {
      el.setAttribute('print-object', 'no');
    }
  }

  // 1b. Strip <credit> page-title elements because MusicXmlCanvas renders a uniform Fakebook header
  for (const credit of Array.from(doc.querySelectorAll('credit'))) {
    credit.remove();
  }

  // 2. Normalize <harmony> <kind> text and handle <degree> alterations per engine:
  // - Verovio prints `kind@text` verbatim, so we fold `<degree>` tokens into `kind@text`, remove `<degree>`,
  //   and format into jazz symbols (`Δ`, `ø`, `°`, `♭9`, `♯9`, `6`).
  // - OSMD parses `<kind>` enum + `<degree>` children (ignoring `kind@text`), so we preserve `<degree>`
  //   children (ensuring `<degree-alter>` exists so OSMD never drops a chord!) while OSMD's EngravingRules
  //   apply `Δ`, `ø`, `°`, `6`, and Unicode `♭`/`♯`.
  for (const harmony of doc.querySelectorAll('harmony')) {
    const kind = harmony.querySelector('kind');
    if (!kind) continue;

    const kindVal = cleanWhitespace(kind.textContent);
    const existingText = kind.getAttribute('text');

    // MuseScore exports rootless slash chords (e.g. `/E`, `/G#`) as
    // `<root-step text="">C</root-step><kind text="">none</kind>`, losing the bass note
    // and making OSMD render them as stacked `N.C.` labels. Real N.C. uses text="N.C."
    // (MuseScore) or a bare `<kind>none</kind>` (other exporters), so drop only text="".
    if (kindVal === 'none' && existingText === '') {
      harmony.remove();
      continue;
    }

    if (existingText === null) {
      if (kindVal in KIND_TEXT_MAP) {
        kind.setAttribute('text', KIND_TEXT_MAP[kindVal]);
      }
    } else if (existingText === 'major') {
      kind.setAttribute('text', '');
    }

    if (forOsmd) {
      for (const degree of Array.from(harmony.querySelectorAll('degree'))) {
        if (!degree.querySelector('degree-alter')) {
          const alterEl = doc.createElement('degree-alter');
          alterEl.textContent = '0';
          degree.appendChild(alterEl);
        }
      }
      continue;
    }

    let kindText = kind.getAttribute('text') ?? '';
    let normalizedKindText = kindText.replace(/♭/g, 'b').replace(/♯/g, '#');
    for (const degree of Array.from(harmony.querySelectorAll('degree'))) {
      const degVal = cleanWhitespace(degree.querySelector('degree-value')?.textContent);
      const degAlter = cleanWhitespace(degree.querySelector('degree-alter')?.textContent);
      const degType = cleanWhitespace(degree.querySelector('degree-type')?.textContent);

      if (!degVal) continue;

      let token = degVal;
      if (degType === 'subtract') {
        token = `no${degVal}`;
      } else if (degAlter === '-1') {
        token = `b${degVal}`;
      } else if (degAlter === '1') {
        token = `#${degVal}`;
      } else if (degType === 'add') {
        token = `add${degVal}`;
      }

      if (!normalizedKindText.includes(token)) {
        kindText = `${kindText}${token}`;
        normalizedKindText = `${normalizedKindText}${token}`;
      }
      degree.remove();
    }
    kind.setAttribute('text', formatJazzChordKindText(kindText));
  }

  // 3. Clean ASCII fake-volta <direction><direction-type><words> hacks
  for (const words of Array.from(doc.querySelectorAll('direction > direction-type > words'))) {
    const text = cleanWhitespace(words.textContent);
    if (/^-+$/.test(text)) {
      const direction = words.closest('direction');
      direction?.remove();
      continue;
    }
    const voltaMatch = text.match(/^([12]\.?)\s*-{3,}$/);
    if (voltaMatch?.[1]) {
      words.textContent = voltaMatch[1];
    }
  }

  // 4. Strip lyrics if disabled
  if (!opts.showLyrics) {
    for (const lyric of Array.from(doc.querySelectorAll('lyric'))) {
      lyric.remove();
    }
  }

  // 5. Override clef if requested
  if (opts.clef === 'treble' || opts.clef === 'bass') {
    const targetSign = opts.clef === 'treble' ? 'G' : 'F';
    const targetLine = opts.clef === 'treble' ? '2' : '4';

    for (const clefEl of doc.querySelectorAll('clef')) {
      let signEl = clefEl.querySelector('sign');
      if (!signEl) {
        signEl = doc.createElement('sign');
        clefEl.appendChild(signEl);
      }
      signEl.textContent = targetSign;

      let lineEl: Element | null = clefEl.querySelector('line');
      if (!lineEl) {
        lineEl = doc.createElement('line');
        clefEl.appendChild(lineEl);
      }
      lineEl.textContent = targetLine;

      for (const oct of Array.from(clefEl.querySelectorAll('clef-octave-change'))) {
        oct.remove();
      }
    }
  }

  return new XMLSerializer().serializeToString(doc);
}
