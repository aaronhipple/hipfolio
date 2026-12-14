import { describe, expect, it } from 'vitest';
import { AppSettingsSchema, DEFAULT_APP_SETTINGS, SetlistChartItemSchema } from './schemas';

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

describe('SetlistChartItemSchema', () => {
  it('parses without instrumentOverride', () => {
    const parsed = SetlistChartItemSchema.parse({
      id: 'item-1',
      kind: 'chart',
      chartId: 'chart-1',
    });
    expect(parsed.instrumentOverride).toBeUndefined();
  });

  it('parses with valid instrumentOverride', () => {
    for (const inst of ['C', 'Bb', 'Eb', 'Bass'] as const) {
      const parsed = SetlistChartItemSchema.parse({
        id: `item-${inst}`,
        kind: 'chart',
        chartId: 'chart-1',
        instrumentOverride: inst,
      });
      expect(parsed.instrumentOverride).toBe(inst);
    }
  });

  it('rejects invalid instrumentOverride values', () => {
    const res = SetlistChartItemSchema.safeParse({
      id: 'item-bad',
      kind: 'chart',
      chartId: 'chart-1',
      instrumentOverride: 'F',
    });
    expect(res.success).toBe(false);
  });
});
