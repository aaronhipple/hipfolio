import { describe, expect, it } from 'vitest';
import {
  HighlightAnnotationPayloadSchema,
  isSupportedPageAnnotation,
  StampAnnotationPayloadSchema,
  StrokeAnnotationPayloadSchema,
  SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION,
  TextAnnotationPayloadSchema,
} from './annotationPayloads';
import { PageAnnotationSchema } from './schemas';
import type { PageAnnotation } from './types';

const baseRecord = {
  id: 'ann-1',
  chartId: 'chart-1',
  pageIndex: 0,
  updatedAt: 100,
};

const validPayloads = {
  highlight: {
    points: [
      { x: 0, y: 0 },
      { x: 0.5, y: 0.75 },
      { x: 1, y: 1 },
    ],
    color: '#facc15',
    width: 0.02,
  },
  stroke: {
    points: [
      { x: 0.1, y: 0.2 },
      { x: 0.3, y: 0.4 },
    ],
    color: '#ef4444',
    width: 0.005,
  },
  text: {
    x: 0.25,
    y: 0.5,
    text: 'D.S. al Coda',
    color: '#ffffff',
    fontSize: 0.04,
  },
  stamp: {
    x: 0.8,
    y: 0.1,
    stamp: 'CODA',
    color: '#22c55e',
  },
} as const;

describe('annotation v1 payload schemas', () => {
  it('validates canonical payloads for each supported kind', () => {
    expect(HighlightAnnotationPayloadSchema.parse(validPayloads.highlight)).toEqual(
      validPayloads.highlight,
    );
    expect(StrokeAnnotationPayloadSchema.parse(validPayloads.stroke)).toEqual(validPayloads.stroke);
    expect(TextAnnotationPayloadSchema.parse(validPayloads.text)).toEqual(validPayloads.text);
    expect(StampAnnotationPayloadSchema.parse(validPayloads.stamp)).toEqual(validPayloads.stamp);
  });

  it('rejects invalid per-kind payloads', () => {
    expect(
      StrokeAnnotationPayloadSchema.safeParse({
        points: [{ x: -0.01, y: 0.5 }],
        color: '#000',
        width: 0.01,
      }).success,
    ).toBe(false);
    expect(
      HighlightAnnotationPayloadSchema.safeParse({
        points: [{ x: 0.5, y: 1.01 }],
        color: '#ff0',
        width: 0.02,
      }).success,
    ).toBe(false);
    for (const width of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        StrokeAnnotationPayloadSchema.safeParse({
          points: [],
          color: '#000',
          width,
        }).success,
      ).toBe(false);
    }
    expect(
      TextAnnotationPayloadSchema.safeParse({
        x: 0.1,
        y: 0.1,
        text: '',
        color: '#fff',
        fontSize: 0.04,
      }).success,
    ).toBe(false);
    expect(
      TextAnnotationPayloadSchema.safeParse({
        x: 0.1,
        y: 0.1,
        text: 'note',
        color: '#fff',
        fontSize: 0,
      }).success,
    ).toBe(false);
    expect(
      StampAnnotationPayloadSchema.safeParse({
        x: 0.1,
        y: 0.1,
        stamp: 'SEGNO',
        color: '#fff',
      }).success,
    ).toBe(false);
    expect(
      StampAnnotationPayloadSchema.safeParse({
        x: 0.1,
        y: Number.NaN,
        stamp: 'DS',
        color: '#fff',
      }).success,
    ).toBe(false);
  });
});

describe('isSupportedPageAnnotation', () => {
  it.each(Object.keys(validPayloads) as Array<keyof typeof validPayloads>)(
    'accepts a valid v1 %s record and preserves extra top-level fields',
    (kind) => {
      const annotation = PageAnnotationSchema.parse({
        ...baseRecord,
        kind,
        data: validPayloads[kind],
        payloadVersion: SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION,
        extraTopLevelField: { key: 'Bb' },
      });
      expect(isSupportedPageAnnotation(annotation)).toBe(true);
      if (!isSupportedPageAnnotation(annotation)) throw new Error('Expected supported annotation');
      expect(annotation.kind).toBe(kind);
      expect(annotation.payloadVersion).toBe(1);
      expect(annotation.data).toEqual(validPayloads[kind]);
      expect(
        (annotation as PageAnnotation & { extraTopLevelField?: unknown }).extraTopLevelField,
      ).toEqual({ key: 'Bb' });
    },
  );

  it('rejects records missing payloadVersion, with unknown kinds/versions, or invalid data', () => {
    const records: unknown[] = [
      PageAnnotationSchema.parse({ ...baseRecord, kind: 'text', data: validPayloads.text }),
      PageAnnotationSchema.parse({
        ...baseRecord,
        kind: 'unknown-kind',
        data: validPayloads.text,
        payloadVersion: 1,
      }),
      PageAnnotationSchema.parse({
        ...baseRecord,
        kind: 'text',
        data: validPayloads.text,
        payloadVersion: 2,
      }),
      PageAnnotationSchema.parse({
        ...baseRecord,
        kind: 'highlight',
        data: { points: [{ x: 2, y: 0.5 }], color: '#f00', width: 0.01 },
        payloadVersion: 1,
      }),
      PageAnnotationSchema.parse({
        ...baseRecord,
        kind: 'stamp',
        data: { x: 0.1, y: 0.1, stamp: 'DS' },
        payloadVersion: 1,
      }),
      null,
      'not-an-annotation',
    ];
    for (const record of records) {
      expect(isSupportedPageAnnotation(record)).toBe(false);
    }
  });
});

describe('PageAnnotationSchema open transfer contract', () => {
  it('preserves opaque records, unknown kinds, unknown payload versions, and extra fields', () => {
    const legacy = {
      ...baseRecord,
      kind: 'legacy-gesture',
      payloadVersion: 7,
      data: { arbitrary: { nested: ['value'] }, count: 3 },
      customTopLevel: 'keep-me',
      anotherTopLevel: { enabled: true },
    };
    const parsed = PageAnnotationSchema.parse(legacy);
    expect(parsed).toEqual(legacy);
    expect(isSupportedPageAnnotation(parsed)).toBe(false);

    const noVersion = PageAnnotationSchema.parse({
      ...baseRecord,
      id: 'ann-legacy',
      kind: 'text',
      data: { text: 'old shape' },
      legacyField: 42,
    });
    expect(noVersion).toEqual({
      ...baseRecord,
      id: 'ann-legacy',
      kind: 'text',
      data: { text: 'old shape' },
      legacyField: 42,
    });
    expect(isSupportedPageAnnotation(noVersion)).toBe(false);

    const validWithExtras = PageAnnotationSchema.parse({
      ...baseRecord,
      id: 'ann-supported-extras',
      kind: 'stamp',
      data: validPayloads.stamp,
      payloadVersion: 1,
      layout: { key: 'Eb' },
      source: 'imported',
    });
    expect(validWithExtras).toEqual({
      ...baseRecord,
      id: 'ann-supported-extras',
      kind: 'stamp',
      data: validPayloads.stamp,
      payloadVersion: 1,
      layout: { key: 'Eb' },
      source: 'imported',
    });
    expect(isSupportedPageAnnotation(validWithExtras)).toBe(true);

    const withUnknownPayloadField = PageAnnotationSchema.parse({
      ...validWithExtras,
      data: { ...validPayloads.stamp, futureOption: ['untouched'] },
    });
    expect(isSupportedPageAnnotation(withUnknownPayloadField)).toBe(false);
    expect(withUnknownPayloadField.data.futureOption).toEqual(['untouched']);
  });
});
