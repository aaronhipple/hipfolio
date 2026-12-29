import * as z from 'zod/mini';
import { SupportedPageAnnotationKindSchema } from './schemas';
import type { PageAnnotation, SupportedPageAnnotationKind } from './types';

export const SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION = 1 as const;

const NormalizedCoordinateSchema = z.number().check(z.gte(0), z.lte(1));

export const NormalizedPointSchema = z.strictObject({
  x: NormalizedCoordinateSchema,
  y: NormalizedCoordinateSchema,
});

export type NormalizedPoint = z.infer<typeof NormalizedPointSchema>;
export type PageAnnotationPoint = NormalizedPoint;

export const StrokeAnnotationPayloadSchema = z.strictObject({
  points: z.array(NormalizedPointSchema),
  color: z.string(),
  width: z.number().check(z.gt(0)),
});

export const HighlightAnnotationPayloadSchema = z.strictObject({
  points: z.array(NormalizedPointSchema),
  color: z.string(),
  width: z.number().check(z.gt(0)),
});

export const TextAnnotationPayloadSchema = z.strictObject({
  x: NormalizedCoordinateSchema,
  y: NormalizedCoordinateSchema,
  text: z.string().check(z.minLength(1)),
  color: z.string(),
  fontSize: z.number().check(z.gt(0)),
});

export const StampAnnotationPayloadSchema = z.strictObject({
  x: NormalizedCoordinateSchema,
  y: NormalizedCoordinateSchema,
  stamp: z.enum(['DS', 'CODA']),
  color: z.string(),
});

export type StrokeAnnotationPayload = z.infer<typeof StrokeAnnotationPayloadSchema>;
export type HighlightAnnotationPayload = z.infer<typeof HighlightAnnotationPayloadSchema>;
export type TextAnnotationPayload = z.infer<typeof TextAnnotationPayloadSchema>;
export type StampAnnotationPayload = z.infer<typeof StampAnnotationPayloadSchema>;

export type SupportedPageAnnotationPayload =
  | StrokeAnnotationPayload
  | HighlightAnnotationPayload
  | TextAnnotationPayload
  | StampAnnotationPayload;

export const SUPPORTED_PAGE_ANNOTATION_PAYLOAD_SCHEMAS = {
  stroke: StrokeAnnotationPayloadSchema,
  highlight: HighlightAnnotationPayloadSchema,
  text: TextAnnotationPayloadSchema,
  stamp: StampAnnotationPayloadSchema,
} as const;

export type SupportedPageAnnotation = PageAnnotation &
  (
    | {
        kind: 'stroke';
        payloadVersion: typeof SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION;
        data: StrokeAnnotationPayload;
      }
    | {
        kind: 'highlight';
        payloadVersion: typeof SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION;
        data: HighlightAnnotationPayload;
      }
    | {
        kind: 'text';
        payloadVersion: typeof SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION;
        data: TextAnnotationPayload;
      }
    | {
        kind: 'stamp';
        payloadVersion: typeof SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION;
        data: StampAnnotationPayload;
      }
  );

export function isSupportedPageAnnotationKind(kind: unknown): kind is SupportedPageAnnotationKind {
  return SupportedPageAnnotationKindSchema.safeParse(kind).success;
}

/**
 * A record is supported only when it is a v1 payload with one of the four
 * canonical kinds and a valid per-kind payload. Extra top-level fields do not
 * affect support. Transfer preserves opaque records, including extra data fields.
 */
export function isSupportedPageAnnotation(
  annotation: unknown,
): annotation is SupportedPageAnnotation {
  if (!annotation || typeof annotation !== 'object' || Array.isArray(annotation)) {
    return false;
  }
  const record = annotation as Record<string, unknown>;
  if (
    record.payloadVersion !== SUPPORTED_PAGE_ANNOTATION_PAYLOAD_VERSION ||
    typeof record.id !== 'string' ||
    typeof record.chartId !== 'string' ||
    typeof record.pageIndex !== 'number' ||
    !Number.isSafeInteger(record.pageIndex) ||
    record.pageIndex < 0 ||
    typeof record.updatedAt !== 'number' ||
    !Number.isFinite(record.updatedAt)
  ) {
    return false;
  }
  if (!isSupportedPageAnnotationKind(record.kind)) {
    return false;
  }
  const data = record.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }
  return SUPPORTED_PAGE_ANNOTATION_PAYLOAD_SCHEMAS[record.kind].safeParse(data).success;
}

/** Match the visible revision without interpreting opaque top-level metadata. */
export function isSameSupportedAnnotation(
  expected: PageAnnotation,
  current: unknown,
): current is SupportedPageAnnotation {
  if (
    !isSupportedPageAnnotation(current) ||
    current.id !== expected.id ||
    current.chartId !== expected.chartId ||
    current.pageIndex !== expected.pageIndex ||
    current.updatedAt !== expected.updatedAt ||
    current.kind !== expected.kind ||
    current.payloadVersion !== expected.payloadVersion
  ) {
    return false;
  }
  // An import can replace a payload even at an equal timestamp. Parse into
  // schema order before comparing so property insertion order doesn't matter.
  const schema = SUPPORTED_PAGE_ANNOTATION_PAYLOAD_SCHEMAS[current.kind];
  const previous = schema.safeParse(expected.data);
  return (
    previous.success && JSON.stringify(previous.data) === JSON.stringify(schema.parse(current.data))
  );
}
