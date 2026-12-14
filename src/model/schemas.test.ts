import { describe, expect, it } from 'vitest';
import { AppSettingsSchema, DEFAULT_APP_SETTINGS } from './schemas';

describe('AppSettingsSchema', () => {
  it('defaults readerMode to horizontal', () => {
    const parsed = AppSettingsSchema.parse({});
    expect(parsed.readerMode).toBe('horizontal');
    expect(DEFAULT_APP_SETTINGS.readerMode).toBe('horizontal');
  });

  it('migrates legacy readerMode "continuous" cleanly to "horizontal"', () => {
    const parsed = AppSettingsSchema.parse({
      id: 'app',
      readerMode: 'continuous',
    });
    expect(parsed.readerMode).toBe('horizontal');
  });

  it('accepts paged readerMode', () => {
    const parsed = AppSettingsSchema.parse({
      id: 'app',
      readerMode: 'paged',
    });
    expect(parsed.readerMode).toBe('paged');
  });
});
