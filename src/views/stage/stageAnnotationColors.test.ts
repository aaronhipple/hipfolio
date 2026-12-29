import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  annotationTextBackground,
  defaultAnnotationColor,
  normalizeAnnotationColor,
  readAnnotationColor,
  saveAnnotationColor,
} from './stageAnnotationColors';

const key = 'hipfolio.stageAnnotationColor.v1';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(key);
});

describe('Stage annotation color preference', () => {
  it('accepts only opaque six-digit hex colors and normalizes case', () => {
    expect(normalizeAnnotationColor('#AbCD12')).toBe('#abcd12');
    for (const invalid of [null, 123, '#abc', '#11223344', 'blue', 'url(#paint)', ' #abcdef']) {
      expect(normalizeAnnotationColor(invalid)).toBeNull();
    }
  });

  it('defaults to Pen red and reads one validated device-local color', () => {
    expect(readAnnotationColor()).toBe(defaultAnnotationColor);
    localStorage.setItem(key, '{"stroke":"#000000"}');
    expect(readAnnotationColor()).toBe(defaultAnnotationColor);
    saveAnnotationColor('#2244EE');
    saveAnnotationColor('red');
    expect(localStorage.getItem(key)).toBe('#2244ee');
    expect(readAnnotationColor()).toBe('#2244ee');
  });

  it('tolerates denied storage', () => {
    const denied = () => {
      throw new DOMException('Storage blocked', 'SecurityError');
    };
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
    expect(readAnnotationColor()).toBe(defaultAnnotationColor);
    expect(() => saveAnnotationColor('#111111')).not.toThrow();
  });

  it('pairs extreme ink colors with contrasting text editor backgrounds', () => {
    expect(annotationTextBackground('#ffffff')).toBe('#000');
    expect(annotationTextBackground('#000000')).toBe('#fff');
  });
});
