import { z } from 'zod';

export const InstrumentTranspositionSchema = z.enum(['C', 'Bb', 'Eb', 'Bass']);

export const PitchClassSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
  z.literal(8),
  z.literal(9),
  z.literal(10),
  z.literal(11),
]);

export const MusicalKeySchema = z.object({
  pitchClass: PitchClassSchema,
  display: z.string(),
  quality: z.enum(['maj', 'min']),
});

export const TwelveKeyLayoutSchema = z.object({
  order: z.array(PitchClassSchema),
  pagesPerKey: z.number().int().positive(),
  baseKey: PitchClassSchema,
});

export const PageAnchorSchema = z.object({
  bookPage: z.number().int(),
  pdfPage: z.number().int().positive(),
  note: z.string().optional(),
});

export const BookSchema = z.object({
  id: z.string(),
  title: z.string(),
  igbBookCode: z.string().optional(),
  indexVersion: z.number().int().positive().optional(),
  twelveKeyLayout: TwelveKeyLayoutSchema.optional(),
  projectIds: z.array(z.string()).default([]),
  updatedAt: z.number(),
});

export const PdfKindSchema = z.enum(['standalone', 'fakebook', 'flattened-setlist']);

export const PdfFileSchema = z.object({
  id: z.string(),
  filename: z.string(),
  aliases: z.array(z.string()).default([]),
  pageCount: z.number().int().nonnegative(),
  byteSize: z.number().int().nonnegative(),
  bookId: z.string().optional(),
  kind: PdfKindSchema.default('standalone'),
  ownerSetlistId: z.string().optional(),
  writtenFor: InstrumentTranspositionSchema.default('C'),
  twelveKeyLayout: TwelveKeyLayoutSchema.optional(),
  projectIds: z.array(z.string()).default([]),
  pageAnchors: z.array(PageAnchorSchema).default([]),
  missingBookPages: z.array(z.number().int().min(1)).optional(),
  createdAt: z.number(),
  updatedAt: z.number().optional(),
});

export const SongCopyrightStatusSchema = z.enum(['public-domain', 'copyrighted', 'unknown']);

export const SongSchema = z.object({
  id: z.string(),
  title: z.string(),
  normalizedTitle: z.string(),
  composer: z.string().optional(),
  lyricist: z.string().optional(),
  year: z.number().int().optional(),
  copyrightStatus: SongCopyrightStatusSchema.optional(),
  aliases: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  updatedAt: z.number(),
});

export const ChordChartSchema = z.object({
  sourceFormat: z.literal('ireal'),
  rawProgression: z.string(),
  style: z.string().optional(),
  tempo: z.number().int().positive().optional(),
  repeats: z.number().int().positive().optional(),
});

export const ChartSchema = z.object({
  id: z.string(),
  songId: z.string(),
  bookId: z.string().optional(),
  pdfId: z.string().optional(),
  label: z.string().optional(),
  key: MusicalKeySchema.optional(),
  writtenFor: InstrumentTranspositionSchema.optional(),
  bookPage: z.number().int().optional(),
  pdfStartPage: z.number().int().positive().optional(),
  pdfPages: z.array(z.number().int().positive()).optional(),
  pageCount: z.number().int().positive(),
  chordChart: ChordChartSchema.optional(),
  supersededPdfHashes: z.array(z.string()).default([]),
  projectIds: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  updatedAt: z.number(),
});

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().default('#3b82f6'),
  updatedAt: z.number().optional(),
});

export const SetlistSectionItemSchema = z.object({
  id: z.string(),
  kind: z.literal('section'),
  title: z.string(),
});

export const SetlistChartItemSchema = z.object({
  id: z.string(),
  kind: z.literal('chart'),
  chartId: z.string(),
  targetKey: MusicalKeySchema.optional(),
  instrumentOverride: InstrumentTranspositionSchema.optional(),
  tempo: z.string().optional(),
  note: z.string().optional(),
});

export const SetlistPlaceholderItemSchema = z.object({
  id: z.string(),
  kind: z.literal('placeholder'),
  title: z.string(),
  songId: z.string().optional(),
  key: MusicalKeySchema.optional(),
  tempo: z.string().optional(),
  note: z.string().optional(),
  sourceHint: z
    .object({
      pdfFilename: z.string(),
      startPage: z.number().int().positive(),
      pageCount: z.number().int().positive(),
    })
    .optional(),
});

export const SetlistItemSchema = z.discriminatedUnion('kind', [
  SetlistSectionItemSchema,
  SetlistChartItemSchema,
  SetlistPlaceholderItemSchema,
]);

export const SetlistSchema = z.object({
  id: z.string(),
  name: z.string(),
  projectId: z.string().optional(),
  items: z.array(SetlistItemSchema).default([]),
  updatedAt: z.number(),
});

export const AudioTrackSchema = z.object({
  id: z.string(),
  songId: z.string().optional(),
  chartId: z.string().optional(),
  projectIds: z.array(z.string()).default([]),
  filename: z.string(),
  title: z.string(),
  mimeType: z.string(),
  durationSec: z.number().optional(),
  createdAt: z.number(),
});

export const PageAnnotationKindSchema = z.enum(['stroke', 'highlight', 'text', 'stamp']);

export const PageAnnotationSchema = z.object({
  id: z.string(),
  chartId: z.string(),
  pageIndex: z.number().int().nonnegative(),
  kind: PageAnnotationKindSchema,
  data: z.record(z.string(), z.unknown()),
  updatedAt: z.number(),
});

export const AppSettingsSchema = z.object({
  id: z.string().default('app'),
  theme: z
    .preprocess((v) => (v === 'stage' ? 'dark' : v), z.enum(['dark', 'light', 'system']))
    .default('dark'),
  activeInstrument: InstrumentTranspositionSchema.default('C'),
  cueRotateForMultiPage: z.boolean().default(true),
  landscapeSpreadStep: z.union([z.literal(1), z.literal(2)]).default(2),
  landscapeTurnStep: z.union([z.literal(1), z.literal(2)]).default(1),
  autoCropMargins: z.boolean().default(false),
  readerMode: z
    .preprocess((v) => (v === 'continuous' ? 'horizontal' : v), z.enum(['horizontal', 'paged']))
    .default('horizontal'),
  readerEngine: z.enum(['v1', 'v2']).default('v1'),
  pedalNextKeys: z.array(z.string()).default(['ArrowRight', 'ArrowDown', 'PageDown', ' ']),
  pedalPrevKeys: z.array(z.string()).default(['ArrowLeft', 'ArrowUp', 'PageUp']),
  preferredBookIds: z.array(z.string()).default([]),
  multiEditionClickAction: z.enum(['expand', 'open-preferred']).default('expand'),
  showBuildShaOverlay: z.boolean().default(false),
});

export const DEFAULT_APP_SETTINGS: z.infer<typeof AppSettingsSchema> = AppSettingsSchema.parse({});

export const CuratedIndexEntrySchema = z.object({
  title: z.string(),
  bookPage: z.number().int(),
  pageCount: z.number().int().positive().default(1),
  composer: z.string().optional(),
  lyricist: z.string().optional(),
  year: z.number().int().optional(),
  key: z.union([z.string(), MusicalKeySchema]).optional(),
  copyrightStatus: SongCopyrightStatusSchema.optional(),
  aliases: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
});

export const KnownPdfScanSchema = z.object({
  writtenFor: InstrumentTranspositionSchema,
  pageCount: z.number().int().min(1),
  pageOffset: z.number().int().optional(),
  pageAnchors: z.array(PageAnchorSchema).default([]),
  missingBookPages: z.array(z.number().int().min(1)).default([]),
  note: z.string().optional(),
});

export const CuratedIndexManifestItemSchema = z.object({
  bookId: z.string(),
  title: z.string(),
  filename: z.string(),
  indexVersion: z.number().int().positive(),
  description: z.string().optional(),
  entryCount: z.number().int().nonnegative().optional(),
  igbBookCode: z.string().optional(),
  filenameAliases: z.array(z.string().min(1)).optional(),
});

export const CuratedIndexManifestSchema = z.object({
  schemaVersion: z.number().int().positive().default(1),
  indexes: z.array(CuratedIndexManifestItemSchema).default([]),
});

export const CuratedBookIndexFileSchema = z.object({
  bookId: z.string(),
  title: z.string(),
  indexVersion: z.number().int().positive().default(1),
  description: z.string().optional(),
  igbBookCode: z.string().optional(),
  knownScans: z.array(KnownPdfScanSchema).optional(),
  entries: z.array(CuratedIndexEntrySchema).default([]),
});

export const BundleScopeSchema = z.enum(['full', 'project', 'setlist', 'books']);

export const BundleKindSchema = z.enum([
  'full-backup',
  'books',
  'project',
  'setlist-packet',
  'setlist-sync',
]);

export const PortableBundleV1Schema = z.object({
  schemaVersion: z.literal(1),
  exportedAt: z.number(),
  scope: BundleScopeSchema,
  bundleKind: BundleKindSchema.optional(),
  bundleLabel: z.string().optional(),
  includesPdfBlobs: z.boolean().optional(),
  instrument: InstrumentTranspositionSchema.optional(),
  books: z.array(BookSchema).default([]),
  pdfFiles: z.array(PdfFileSchema).default([]),
  songs: z.array(SongSchema).default([]),
  charts: z.array(ChartSchema).default([]),
  projects: z.array(ProjectSchema).default([]),
  setlists: z.array(SetlistSchema).default([]),
  audioTracks: z.array(AudioTrackSchema).default([]),
  annotations: z.array(PageAnnotationSchema).default([]),
  settings: AppSettingsSchema.optional(),
});
