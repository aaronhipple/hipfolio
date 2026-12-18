import type * as z from 'zod/mini';
import type {
  AppSettingsSchema,
  AudioTrackSchema,
  BookSchema,
  BundleKindSchema,
  BundleScopeSchema,
  ChartSchema,
  ChordChartSchema,
  CuratedBookIndexFileSchema,
  CuratedIndexEntrySchema,
  CuratedIndexManifestItemSchema,
  CuratedIndexManifestSchema,
  InstrumentTranspositionSchema,
  KnownPdfScanSchema,
  MusicalKeySchema,
  MusicXmlChartSchema,
  MusicXmlClefModeSchema,
  MusicXmlEngineIdSchema,
  PageAnchorSchema,
  PageAnnotationKindSchema,
  PageAnnotationSchema,
  PdfFileSchema,
  PdfKindSchema,
  PitchClassSchema,
  PortableBundleV1Schema,
  ProjectSchema,
  SetlistChartItemSchema,
  SetlistItemSchema,
  SetlistPlaceholderItemSchema,
  SetlistSchema,
  SetlistSectionItemSchema,
  SongCopyrightStatusSchema,
  SongSchema,
  TwelveKeyLayoutSchema,
} from './schemas';

export type InstrumentTransposition = z.infer<typeof InstrumentTranspositionSchema>;
export type PitchClass = z.infer<typeof PitchClassSchema>;
export type MusicalKey = z.infer<typeof MusicalKeySchema>;
export type TwelveKeyLayout = z.infer<typeof TwelveKeyLayoutSchema>;
export type PageAnchor = z.infer<typeof PageAnchorSchema>;
export type Book = z.infer<typeof BookSchema>;
export type PdfKind = z.infer<typeof PdfKindSchema>;
export type PdfFile = z.infer<typeof PdfFileSchema>;
export type SongCopyrightStatus = z.infer<typeof SongCopyrightStatusSchema>;
export type Song = z.infer<typeof SongSchema>;
export type ChordChart = z.infer<typeof ChordChartSchema>;
export type MusicXmlEngineId = z.infer<typeof MusicXmlEngineIdSchema>;
export type MusicXmlClefMode = z.infer<typeof MusicXmlClefModeSchema>;
export type MusicXmlChart = z.infer<typeof MusicXmlChartSchema>;
export type Chart = z.infer<typeof ChartSchema>;
export type Project = z.infer<typeof ProjectSchema>;
export type SetlistSectionItem = z.infer<typeof SetlistSectionItemSchema>;
export type SetlistChartItem = z.infer<typeof SetlistChartItemSchema>;
export type SetlistPlaceholderItem = z.infer<typeof SetlistPlaceholderItemSchema>;
export type SetlistItem = z.infer<typeof SetlistItemSchema>;
export type Setlist = z.infer<typeof SetlistSchema>;
export type AudioTrack = z.infer<typeof AudioTrackSchema>;
export type PageAnnotationKind = z.infer<typeof PageAnnotationKindSchema>;
export type PageAnnotation = z.infer<typeof PageAnnotationSchema>;
export type AppSettings = z.infer<typeof AppSettingsSchema>;
export type CuratedIndexEntry = z.infer<typeof CuratedIndexEntrySchema>;
export type KnownPdfScan = z.infer<typeof KnownPdfScanSchema>;
export type CuratedIndexManifestItem = z.infer<typeof CuratedIndexManifestItemSchema>;
export type CuratedIndexManifest = z.infer<typeof CuratedIndexManifestSchema>;
export type CuratedBookIndexFile = z.infer<typeof CuratedBookIndexFileSchema>;
export type BundleScope = z.infer<typeof BundleScopeSchema>;
export type BundleKind = z.infer<typeof BundleKindSchema>;
export type PortableBundleV1 = z.infer<typeof PortableBundleV1Schema>;
