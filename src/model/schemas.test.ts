import { describe, expect, it } from 'vitest';
import { AppSettingsSchema, DEFAULT_APP_SETTINGS } from './schemas';

describe('AppSettingsSchema', () => {
  it('defaults readerMode to horizontal and horizontalScrollSnap to proximity', () => {
    const parsed = AppSettingsSchema.parse({});
    expect(parsed.readerMode).toBe('horizontal');
    expect(parsed.horizontalScrollSnap).toBe('proximity');
    expect(DEFAULT_APP_SETTINGS.readerMode).toBe('horizontal');
    expect(DEFAULT_APP_SETTINGS.horizontalScrollSnap).toBe('proximity');
  });

  it('migrates legacy readerMode "continuous" cleanly to "horizontal"', () => {
    const parsed = AppSettingsSchema.parse({
      id: 'app',
      readerMode: 'continuous',
    });
    expect(parsed.readerMode).toBe('horizontal');
    expect(parsed.horizontalScrollSnap).toBe('proximity');
  });

  it('accepts paged readerMode and mandatory horizontalScrollSnap', () => {
    const parsed = AppSettingsSchema.parse({
      id: 'app',
      readerMode: 'paged',
      horizontalScrollSnap: 'mandatory',
    });
    expect(parsed.readerMode).toBe('paged');
    expect(parsed.horizontalScrollSnap).toBe('mandatory');
  });
});
