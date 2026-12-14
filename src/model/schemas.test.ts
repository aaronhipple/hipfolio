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

  it('defaults theme to dark and accepts system, dark, and light', () => {
    expect(AppSettingsSchema.parse({}).theme).toBe('dark');
    expect(DEFAULT_APP_SETTINGS.theme).toBe('dark');
    expect(AppSettingsSchema.parse({ theme: 'system' }).theme).toBe('system');
    expect(AppSettingsSchema.parse({ theme: 'dark' }).theme).toBe('dark');
    expect(AppSettingsSchema.parse({ theme: 'light' }).theme).toBe('light');
  });

  it('migrates legacy theme "stage" cleanly to "dark"', () => {
    const parsed = AppSettingsSchema.parse({
      id: 'app',
      theme: 'stage',
    });
    expect(parsed.theme).toBe('dark');
  });
});
