import * as z from 'zod/mini';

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
  pagesPerKey: z.int().check(z.positive()),
  baseKey: PitchClassSchema,
});

export const PageAnchorSchema = z.object({
  bookPage: z.int(),
  pdfPage: z.int().check(z.positive()),
  note: z.optional(z.string()),
});

export const BookSchema = z.object({
  id: z.string(),
  title: z.string(),
  igbBookCode: z.optional(z.string()),
  indexVersion: z.optional(z.int().check(z.positive())),
  twelveKeyLayout: z.optional(TwelveKeyLayoutSchema),
  projectIds: z._default(z.array(z.string()), []),
  updatedAt: z.number(),
});

export const PdfKindSchema = z.enum(['standalone', 'fakebook', 'flattened-setlist']);

export const PdfFileSchema = z.object({
  id: z.string(),
  filename: z.string(),
  aliases: z._default(z.array(z.string()), []),
  pageCount: z.int().check(z.nonnegative()),
  byteSize: z.int().check(z.nonnegative()),
  bookId: z.optional(z.string()),
  kind: z._default(PdfKindSchema, 'standalone'),
  ownerSetlistId: z.optional(z.string()),
  writtenFor: z._default(InstrumentTranspositionSchema, 'C'),
  twelveKeyLayout: z.optional(TwelveKeyLayoutSchema),
  projectIds: z._default(z.array(z.string()), []),
  pageAnchors: z._default(z.array(PageAnchorSchema), []),
  missingBookPages: z.optional(z.array(z.int().check(z.minimum(1)))),
  createdAt: z.number(),
  updatedAt: z.optional(z.number()),
});

export const SongCopyrightStatusSchema = z.enum(['public-domain', 'copyrighted', 'unknown']);

export const SongSchema = z.object({
  id: z.string(),
  title: z.string(),
  normalizedTitle: z.string(),
  composer: z.optional(z.string()),
  lyricist: z.optional(z.string()),
  year: z.optional(z.int()),
  copyrightStatus: z.optional(SongCopyrightStatusSchema),
  aliases: z._default(z.array(z.string()), []),
  tags: z._default(z.array(z.string()), []),
  updatedAt: z.number(),
});

export const ChordChartSchema = z.object({
  sourceFormat: z.literal('ireal'),
  rawProgression: z.string(),
  preferredKey: z.optional(MusicalKeySchema),
  style: z.optional(z.string()),
  tempo: z.optional(z.int().check(z.positive())),
  repeats: z.optional(z.int().check(z.positive())),
});

export const MusicXmlEngineIdSchema = z.enum(['osmd', 'verovio']);
export const MusicXmlClefModeSchema = z.enum(['auto', 'treble', 'bass']);

export const MusicXmlChartSchema = z.object({
  formatVersion: z.literal(1),
  xml: z.string(),
  sourceFifths: z._default(z.int(), 0),
  preferredKey: z.optional(MusicalKeySchema),
  octaveShift: z._default(z.int(), 0),
  clef: z._default(MusicXmlClefModeSchema, 'auto'),
  showLyrics: z._default(z.boolean(), true),
  composer: z.optional(z.string()),
});

export const ChartSchema = z.object({
  id: z.string(),
  songId: z.string(),
  bookId: z.optional(z.string()),
  pdfId: z.optional(z.string()),
  label: z.optional(z.string()),
  key: z.optional(MusicalKeySchema),
  writtenFor: z.optional(InstrumentTranspositionSchema),
  bookPage: z.optional(z.int()),
  pdfStartPage: z.optional(z.int().check(z.positive())),
  pdfPages: z.optional(z.array(z.int().check(z.positive()))),
  pageCount: z.int().check(z.positive()),
  chordChart: z.optional(ChordChartSchema),
  musicXmlChart: z.optional(MusicXmlChartSchema),
  supersededPdfHashes: z._default(z.array(z.string()), []),
  projectIds: z._default(z.array(z.string()), []),
  tags: z._default(z.array(z.string()), []),
  updatedAt: z.number(),
});

export const ProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z._default(z.string(), '#3b82f6'),
  updatedAt: z.optional(z.number()),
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
  targetKey: z.optional(MusicalKeySchema),
  instrumentOverride: z.optional(InstrumentTranspositionSchema),
  tempo: z.optional(z.string()),
  note: z.optional(z.string()),
});

export const SetlistPlaceholderItemSchema = z.object({
  id: z.string(),
  kind: z.literal('placeholder'),
  title: z.string(),
  songId: z.optional(z.string()),
  key: z.optional(MusicalKeySchema),
  tempo: z.optional(z.string()),
  note: z.optional(z.string()),
  sourceHint: z.optional(
    z.object({
      pdfFilename: z.string(),
      startPage: z.int().check(z.positive()),
      pageCount: z.int().check(z.positive()),
    }),
  ),
});

export const SetlistItemSchema = z.discriminatedUnion('kind', [
  SetlistSectionItemSchema,
  SetlistChartItemSchema,
  SetlistPlaceholderItemSchema,
]);

export const SetlistSchema = z.object({
  id: z.string(),
  name: z.string(),
  projectId: z.optional(z.string()),
  items: z._default(z.array(SetlistItemSchema), []),
  updatedAt: z.number(),
});

export const AudioTrackSchema = z.object({
  id: z.string(),
  songId: z.optional(z.string()),
  chartId: z.optional(z.string()),
  projectIds: z._default(z.array(z.string()), []),
  filename: z.string(),
  title: z.string(),
  mimeType: z.string(),
  durationSec: z.optional(z.number()),
  createdAt: z.number(),
});

export const PageAnnotationKindSchema = z.enum(['stroke', 'highlight', 'text', 'stamp']);

export const PageAnnotationSchema = z.object({
  id: z.string(),
  chartId: z.string(),
  pageIndex: z.int().check(z.nonnegative()),
  kind: PageAnnotationKindSchema,
  data: z.record(z.string(), z.unknown()),
  updatedAt: z.number(),
});

export const AppSettingsSchema = z.object({
  id: z._default(z.string(), 'app'),
  theme: z._default(
    z.pipe(
      z.transform((v: 'dark' | 'light' | 'system' | 'stage') => (v === 'stage' ? 'dark' : v)),
      z.enum(['dark', 'light', 'system']),
    ),
    'dark',
  ),
  activeInstrument: z._default(InstrumentTranspositionSchema, 'C'),
  cueRotateForMultiPage: z._default(z.boolean(), true),
  landscapeSpreadStep: z._default(z.union([z.literal(1), z.literal(2)]), 2),
  landscapeTurnStep: z._default(z.union([z.literal(1), z.literal(2)]), 1),
  autoCropMargins: z._default(z.boolean(), false),
  readerMode: z._default(
    z.pipe(
      z.transform((v: 'horizontal' | 'vertical' | 'paged' | 'continuous') =>
        v === 'continuous' ? 'horizontal' : v,
      ),
      z.enum(['horizontal', 'vertical', 'paged']),
    ),
    'horizontal',
  ),
  pedalNextKeys: z._default(z.array(z.string()), ['ArrowRight', 'ArrowDown', 'PageDown', ' ']),
  pedalPrevKeys: z._default(z.array(z.string()), ['ArrowLeft', 'ArrowUp', 'PageUp']),
  preferredBookIds: z._default(z.array(z.string()), []),
  multiEditionClickAction: z._default(z.enum(['expand', 'open-preferred']), 'expand'),
  showBuildShaOverlay: z._default(z.boolean(), false),
  musicXmlEngine: z._default(MusicXmlEngineIdSchema, 'osmd'),
  musicXmlAvoidDoubleAccidentals: z._default(z.boolean(), true),
});

export const DEFAULT_APP_SETTINGS: z.infer<typeof AppSettingsSchema> = AppSettingsSchema.parse({});

export const CuratedIndexEntrySchema = z.object({
  title: z.string(),
  bookPage: z.int(),
  pageCount: z._default(z.int().check(z.positive()), 1),
  composer: z.optional(z.string()),
  lyricist: z.optional(z.string()),
  year: z.optional(z.int()),
  key: z.optional(z.union([z.string(), MusicalKeySchema])),
  copyrightStatus: z.optional(SongCopyrightStatusSchema),
  aliases: z._default(z.array(z.string()), []),
  tags: z._default(z.array(z.string()), []),
});

export const KnownPdfScanSchema = z.object({
  writtenFor: InstrumentTranspositionSchema,
  pageCount: z.int().check(z.minimum(1)),
  pageOffset: z.optional(z.int()),
  pageAnchors: z._default(z.array(PageAnchorSchema), []),
  missingBookPages: z._default(z.array(z.int().check(z.minimum(1))), []),
  note: z.optional(z.string()),
});

export const CuratedIndexManifestItemSchema = z.object({
  bookId: z.string(),
  title: z.string(),
  filename: z.string(),
  indexVersion: z.int().check(z.positive()),
  description: z.optional(z.string()),
  entryCount: z.optional(z.int().check(z.nonnegative())),
  igbBookCode: z.optional(z.string()),
  filenameAliases: z.optional(z.array(z.string().check(z.minLength(1)))),
});

export const CuratedIndexManifestSchema = z.object({
  schemaVersion: z._default(z.int().check(z.positive()), 1),
  indexes: z._default(z.array(CuratedIndexManifestItemSchema), []),
});

export const CuratedBookIndexFileSchema = z.object({
  bookId: z.string(),
  title: z.string(),
  indexVersion: z._default(z.int().check(z.positive()), 1),
  description: z.optional(z.string()),
  igbBookCode: z.optional(z.string()),
  knownScans: z.optional(z.array(KnownPdfScanSchema)),
  entries: z._default(z.array(CuratedIndexEntrySchema), []),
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
  bundleKind: z.optional(BundleKindSchema),
  bundleLabel: z.optional(z.string()),
  includesPdfBlobs: z.optional(z.boolean()),
  instrument: z.optional(InstrumentTranspositionSchema),
  books: z._default(z.array(BookSchema), []),
  pdfFiles: z._default(z.array(PdfFileSchema), []),
  songs: z._default(z.array(SongSchema), []),
  charts: z._default(z.array(ChartSchema), []),
  projects: z._default(z.array(ProjectSchema), []),
  setlists: z._default(z.array(SetlistSchema), []),
  audioTracks: z._default(z.array(AudioTrackSchema), []),
  annotations: z._default(z.array(PageAnnotationSchema), []),
  settings: z.optional(AppSettingsSchema),
});
