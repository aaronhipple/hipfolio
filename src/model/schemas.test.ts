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

  it('accepts vertical readerMode', () => {
    const parsed = AppSettingsSchema.parse({
      id: 'app',
      readerMode: 'vertical',
    });
    expect(parsed.readerMode).toBe('vertical');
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

  it('defaults preferredBookIds to [] and multiEditionClickAction to expand', () => {
    const parsed = AppSettingsSchema.parse({});
    expect(parsed.preferredBookIds).toEqual([]);
    expect(parsed.multiEditionClickAction).toBe('expand');
    expect(DEFAULT_APP_SETTINGS.preferredBookIds).toEqual([]);
    expect(DEFAULT_APP_SETTINGS.multiEditionClickAction).toBe('expand');
  });

  it('accepts valid preferredBookIds and multiEditionClickAction values', () => {
    const parsed = AppSettingsSchema.parse({
      preferredBookIds: ['book:nrealbk1', 'book:realbk6'],
      multiEditionClickAction: 'open-preferred',
    });
    expect(parsed.preferredBookIds).toEqual(['book:nrealbk1', 'book:realbk6']);
    expect(parsed.multiEditionClickAction).toBe('open-preferred');

    const bad = AppSettingsSchema.safeParse({
      multiEditionClickAction: 'invalid',
    });
    expect(bad.success).toBe(false);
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
