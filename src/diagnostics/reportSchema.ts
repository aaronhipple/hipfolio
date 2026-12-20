import * as z from 'zod/mini';
import {
  diagnosticStringByteLength,
  isConsistentOpfsConnectionProbe,
  isConsistentOpfsRecovery,
  OPFS_CONNECTION_CLEANUP_OUTCOMES,
  OPFS_CONNECTION_PROBE_OUTCOMES,
  OPFS_CONNECTION_PROBE_STAGES,
  OPFS_DIAGNOSTIC_LIMITS,
  OPFS_ERROR_KINDS,
  OPFS_FAILURE_SITES,
  OPFS_RETRY_FAILURE_SITES,
  OPFS_RETRY_OUTCOMES,
  OPFS_STORED_OUTCOMES,
  OPFS_TRUNCATED_FIELDS,
  type OpfsErrorKind,
  type OpfsFailureSite,
  type OpfsLifecycleContext,
  type OpfsRecoveryEvidence,
  type OpfsRestoreFailureDetails,
  type OpfsRestoreImportContext,
  type OpfsWorkerCorrelation,
  type OpfsWriteFailureDetails,
} from '../storage/opfsFailure';
import { MAX_STACK_FRAME_CHARS, MAX_STACK_FRAMES, validateStackFrames } from './stackFrames';

export type {
  OpfsErrorKind,
  OpfsFailureSite,
  OpfsLifecycleContext,
  OpfsRestoreFailureDetails,
  OpfsRestoreImportContext,
  OpfsWorkerCorrelation,
  OpfsWriteFailureDetails,
};
export { OPFS_ERROR_KINDS, OPFS_FAILURE_SITES };

export const DIAGNOSTIC_REPORT_VERSION = 1 as const;
export const REPORT_VERSION = DIAGNOSTIC_REPORT_VERSION;
export const MAX_DIAGNOSTIC_EVENTS = 256,
  MAX_EVENTS = MAX_DIAGNOSTIC_EVENTS;
export const MAX_DIAGNOSTIC_REPORT_BYTES = 64 * 1024,
  MAX_REPORT_BYTES = MAX_DIAGNOSTIC_REPORT_BYTES;
export const MAX_DIAGNOSTIC_CHECKPOINT_BYTES = 4 * 1024,
  MAX_CHECKPOINT_BYTES = MAX_DIAGNOSTIC_CHECKPOINT_BYTES;
export const DIAGNOSTIC_TTL_MS = 24 * 60 * 60 * 1000,
  MAX_DROPPED_EVENTS = 1_000_000;

export const DIAGNOSTIC_SUBSYSTEMS = [
  'boot',
  'hydration',
  'app',
  'stage',
  'library',
  'transfer',
  'setlist',
  'settings',
  'chunk',
  'update',
  'window',
] as const;
export const TRANSFER_PHASES = [
  'preview',
  'file-access',
  'extract-verify',
  'blob-read',
  'blob-write',
  'metadata-read',
  'metadata-batch',
  'idb-reconnect',
  'commit',
  'post-commit',
  'prepare',
  'package',
  'handoff',
  'result',
] as const;
export const DIAGNOSTIC_PHASES = [
  'load',
  'hydrate',
  'render',
  'reload',
  'error',
  'rejection',
  ...TRANSFER_PHASES,
] as const;
export const DIAGNOSTIC_OUTCOMES = ['started', 'ok', 'error', 'cancelled'] as const;
export const DIAGNOSTIC_CODES = [
  'unknown',
  'render-failed',
  'chunk-failed',
  'boot-failed',
  'hydration-failed',
  'update-failed',
  'quota-exceeded',
  'idb-reconnect',
  'file-access-failed',
  'preview-failed',
  'extract-verify-failed',
  'blob-read-failed',
  'blob-write-failed',
  'metadata-failed',
  'post-commit-failed',
  'package-failed',
  'worker-unavailable',
  'worker-failed',
  'worker-message-failed',
  'handoff-failed',
] as const;
export const TRANSFER_ENTRIES = [
  'service',
  'transfer',
  'library-import',
  'onboarding',
  'setlist-export',
] as const;
export const TRANSFER_DIRECTIONS = ['import', 'export'] as const;
export const TRANSFER_BACKENDS = ['opfs', 'opfs-worker', 'idb', 'unknown'] as const;
export const TRANSFER_DELIVERIES = ['download', 'share', 'deferred'] as const;
export const TRANSFER_HANDOFFS = ['requested', 'returned', 'unconfirmed', 'unavailable'] as const;
export const RESTORE_ARCHIVE_FAILURES = [
  'index',
  'source-read',
  'manifest',
  'local-resolve',
  'sink-open',
  'sink-write',
  'sink-seal',
  'decode',
  'length',
  'crc',
  'sha256',
] as const;
export const IRREVERSIBLE_STATUSES = [
  'none',
  'not-started',
  'started',
  'pending',
  'in-progress',
  'partial',
  'committed',
  'not-committed',
  'failed',
  'uncertain',
  'unknown',
] as const;
export const DIAGNOSTIC_BROWSER_FAMILIES = [
  'safari',
  'chrome',
  'firefox',
  'edge',
  'other',
] as const;
export const DIAGNOSTIC_RUNTIME_MODES = ['browser', 'standalone', 'unknown'] as const;
export const SUBSYSTEMS = DIAGNOSTIC_SUBSYSTEMS,
  PHASES = DIAGNOSTIC_PHASES,
  OUTCOMES = DIAGNOSTIC_OUTCOMES;
export const CODES = DIAGNOSTIC_CODES,
  IRREVERSIBLE = IRREVERSIBLE_STATUSES;
export const ENTRIES = TRANSFER_ENTRIES,
  DIRECTIONS = TRANSFER_DIRECTIONS,
  BACKENDS = TRANSFER_BACKENDS,
  DELIVERIES = TRANSFER_DELIVERIES,
  HANDOFFS = TRANSFER_HANDOFFS;

export const DiagnosticSubsystemSchema = z.enum(DIAGNOSTIC_SUBSYSTEMS),
  SubsystemSchema = DiagnosticSubsystemSchema;
export const DiagnosticPhaseSchema = z.enum(DIAGNOSTIC_PHASES),
  PhaseSchema = DiagnosticPhaseSchema;
export const DiagnosticOutcomeSchema = z.enum(DIAGNOSTIC_OUTCOMES),
  OutcomeSchema = DiagnosticOutcomeSchema;
export const DiagnosticCodeSchema = z.enum(DIAGNOSTIC_CODES),
  CodeSchema = DiagnosticCodeSchema;
export const IrreversibleStatusSchema = z.enum(IRREVERSIBLE_STATUSES),
  IrreversibleSchema = IrreversibleStatusSchema;
export const DiagnosticBrowserFamilySchema = z.enum(DIAGNOSTIC_BROWSER_FAMILIES),
  BrowserFamilySchema = DiagnosticBrowserFamilySchema;
export const DiagnosticRuntimeModeSchema = z.enum(DIAGNOSTIC_RUNTIME_MODES),
  RuntimeModeSchema = DiagnosticRuntimeModeSchema;
export const TransferEntrySchema = z.enum(TRANSFER_ENTRIES),
  EntrySchema = TransferEntrySchema;
export const TransferDirectionSchema = z.enum(TRANSFER_DIRECTIONS),
  DirectionSchema = TransferDirectionSchema;
export const TransferBackendSchema = z.enum(TRANSFER_BACKENDS),
  BackendSchema = TransferBackendSchema;
export const TransferDeliverySchema = z.enum(TRANSFER_DELIVERIES),
  DeliverySchema = TransferDeliverySchema;
export const TransferHandoffSchema = z.enum(TRANSFER_HANDOFFS),
  HandoffSchema = TransferHandoffSchema;
export const RestoreArchiveFailureSchema = z.enum(RESTORE_ARCHIVE_FAILURES);
export const TransferPhaseSchema = z.enum(TRANSFER_PHASES);
export const OpfsFailureSiteSchema = z.enum(
  OPFS_FAILURE_SITES as unknown as readonly [OpfsFailureSite, ...OpfsFailureSite[]],
);
export const OpfsErrorKindSchema = z.enum(
  OPFS_ERROR_KINDS as unknown as readonly [OpfsErrorKind, ...OpfsErrorKind[]],
);
export const StackFramesSchema = z
  .array(z.string().check(z.maxLength(MAX_STACK_FRAME_CHARS)))
  .check(
    z.maxLength(MAX_STACK_FRAMES),
    z.refine((frames) => validateStackFrames(frames) !== undefined, 'invalid-stack-frames'),
  );

export const MetricSchema = z.number().check(z.nonnegative(), z.maximum(Number.MAX_SAFE_INTEGER));
export const OperationSchema = z.int().check(z.nonnegative(), z.maximum(Number.MAX_SAFE_INTEGER));
const RelativeTimeSchema = MetricSchema.check(z.maximum(DIAGNOSTIC_TTL_MS));
const PositiveMetricSchema = OperationSchema.check(z.refine((value) => value > 0, 'not-positive'));
const IdbStepResultSchema = z.enum(['ok', 'disconnect', 'failed', 'timeout', 'blocked']);
const IdbStepOutcomeSchema = z.union([z.literal('started'), IdbStepResultSchema]);
const IdbElapsedSchema = z.int().check(z.minimum(0), z.maximum(DIAGNOSTIC_TTL_MS));
export const IdbRecoverySchema = z.strictObject({
  initialRead: IdbStepOutcomeSchema,
  initialReadElapsedMs: z.optional(IdbElapsedSchema),
  reopen: z.optional(IdbStepOutcomeSchema),
  reopens: z.optional(
    z
      .array(
        z.strictObject({
          attempt: z.int().check(z.minimum(1), z.maximum(3)),
          outcome: IdbStepResultSchema,
          elapsedMs: IdbElapsedSchema,
        }),
      )
      .check(z.maxLength(3)),
  ),
  retryRead: z.optional(IdbStepOutcomeSchema),
  attempt: z.int().check(z.minimum(0), z.maximum(3)),
  elapsedMs: IdbElapsedSchema,
  writesStarted: z.boolean(),
  batchesConfirmed: OperationSchema,
  batchOutcomeUnknown: z.boolean(),
});
export type IdbRecovery = z.infer<typeof IdbRecoverySchema>;
const OpfsRelativeTimeSchema = OperationSchema.check(z.maximum(DIAGNOSTIC_TTL_MS));
const BoundedStringSchema = (maxBytes: number) =>
  z
    .string()
    .check(z.refine((value) => diagnosticStringByteLength(value) <= maxBytes, 'string-too-large'));
const OpfsWriteAttemptSchema = z
  .strictObject({
    attemptedBytes: OperationSchema,
    returnedBytes: z.optional(OperationSchema),
  })
  .check(
    z.refine(
      (attempt) =>
        attempt.returnedBytes === undefined || attempt.returnedBytes <= attempt.attemptedBytes,
      'invalid-returned-length',
    ),
  );
const OpfsSizeProbeSchema = z.strictObject({
  size: z.optional(OperationSchema),
  error: z.optional(BoundedStringSchema(OPFS_DIAGNOSTIC_LIMITS.probeErrorBytes)),
});
export const OpfsWriteFailureSchema = z.strictObject({
  offset: OperationSchema,
  requestedBytes: OperationSchema,
  writeNumber: PositiveMetricSchema,
  handleAgeMs: OperationSchema,
  recentWrites: z
    .array(OpfsWriteAttemptSchema)
    .check(z.maxLength(OPFS_DIAGNOSTIC_LIMITS.recentWrites)),
  sizeProbe: z.optional(OpfsSizeProbeSchema),
});
const OpfsConnectionProbeSchema = z
  .strictObject({
    stage: z.enum(OPFS_CONNECTION_PROBE_STAGES),
    outcome: z.enum(OPFS_CONNECTION_PROBE_OUTCOMES),
    size: z.optional(OperationSchema),
    cleanup: z.optional(z.enum(OPFS_CONNECTION_CLEANUP_OUTCOMES)),
  })
  .check(z.refine(isConsistentOpfsConnectionProbe, 'invalid-connection-probe'));
const OpfsRecoverySchema = z
  .strictObject({
    offset: OperationSchema,
    lookup: OpfsConnectionProbeSchema,
    retry: z.optional(z.enum(OPFS_RETRY_OUTCOMES)),
    retryFailureSite: z.optional(z.enum(OPFS_RETRY_FAILURE_SITES)),
    stored: z.optional(z.enum(OPFS_STORED_OUTCOMES)),
  })
  .check(z.refine(isConsistentOpfsRecovery, 'invalid-opfs-recovery'));

export const OpfsWorkerCorrelationSchema = z.strictObject({
  requestId: PositiveMetricSchema,
  streamId: z.optional(PositiveMetricSchema),
});
export const OpfsRestoreImportContextSchema = z.strictObject({
  expectedInflatedBytes: z.optional(OperationSchema),
  pdfFilename: z.optional(BoundedStringSchema(OPFS_DIAGNOSTIC_LIMITS.filenameBytes)),
  backupFilename: z.optional(BoundedStringSchema(OPFS_DIAGNOSTIC_LIMITS.filenameBytes)),
});
export const OpfsLifecycleContextSchema = z.strictObject({
  visibility: z.optional(z.enum(['visible', 'hidden', 'prerender'])),
  lastTransition: z.optional(z.enum(['visibilitychange', 'pagehide', 'pageshow'])),
  sinceLastTransitionMs: z.optional(OpfsRelativeTimeSchema),
  browserVersion: z.optional(BoundedStringSchema(OPFS_DIAGNOSTIC_LIMITS.browserVersionBytes)),
});
export const OpfsRestoreFailureSchema = z
  .strictObject({
    message: z.optional(BoundedStringSchema(OPFS_DIAGNOSTIC_LIMITS.messageBytes)),
    write: z.optional(OpfsWriteFailureSchema),
    connectionProbe: z.optional(OpfsConnectionProbeSchema),
    correlation: z.optional(OpfsWorkerCorrelationSchema),
    importContext: z.optional(OpfsRestoreImportContextSchema),
    lifecycle: z.optional(OpfsLifecycleContextSchema),
    truncated: z.optional(
      z
        .array(z.enum(OPFS_TRUNCATED_FIELDS))
        .check(z.maxLength(OPFS_DIAGNOSTIC_LIMITS.truncatedFields)),
    ),
  })
  .check(
    z.refine(
      (details) =>
        details.message !== undefined ||
        details.write !== undefined ||
        details.connectionProbe !== undefined ||
        details.correlation !== undefined ||
        details.importContext !== undefined ||
        details.lifecycle !== undefined,
      'empty-opfs-restore',
    ),
  );
export const ExtractStepSchema = z.strictObject({
  stage: z.enum([
    'archive-read',
    'zip-parser',
    'zip-decoder',
    'candidate-lookup',
    'candidate-read',
  ]),
  result: z.enum([
    'complete',
    'partial',
    'present',
    'missing',
    'match',
    'mismatch',
    'failed',
    'retrying',
    'timeout',
    'changed',
  ]),
  attempt: z.optional(z.union([z.literal(1), z.literal(2)])),
  entryOrdinal: z.optional(PositiveMetricSchema),
  offset: z.optional(OperationSchema),
  readSignature: z.optional(z.enum(['connection-lost', 'not-readable'])),
});
export type ExtractStep = z.infer<typeof ExtractStepSchema>;
export const RestoreArchiveSummarySchema = z.strictObject({
  rangeCount: MetricSchema,
  rangeBytes: MetricSchema,
  maxRangeBytes: MetricSchema,
  decoderOutputBytes: MetricSchema,
  maxDecoderAllocationBytes: MetricSchema,
  maxDecoderRetainedInputBytes: MetricSchema,
  peakPendingBytes: MetricSchema,
  failure: z.optional(RestoreArchiveFailureSchema),
});
export const RestoreArchiveSchema = RestoreArchiveSummarySchema;
export type RestoreArchiveSummary = z.infer<typeof RestoreArchiveSummarySchema>;
export type RestoreArchiveFailure = z.infer<typeof RestoreArchiveFailureSchema>;

const BuildSchema = z.string().check(z.regex(/^(?:[0-9a-f]{7,12}|dev)$/));
const ReportIdSchema = z.string().check(z.regex(/^report-[0-9a-f]{24}$/));
export const DiagnosticEnvironmentSchema = z.strictObject({
  browser: z.optional(DiagnosticBrowserFamilySchema),
  mode: z.optional(DiagnosticRuntimeModeSchema),
});
export const DiagnosticEventSchema = z
  .strictObject({
    subsystem: DiagnosticSubsystemSchema,
    phase: DiagnosticPhaseSchema,
    outcome: DiagnosticOutcomeSchema,
    operation: z.optional(OperationSchema),
    entry: z.optional(TransferEntrySchema),
    direction: z.optional(TransferDirectionSchema),
    code: z.optional(DiagnosticCodeSchema),
    irreversible: z.optional(IrreversibleStatusSchema),
    irreversibleStatus: z.optional(IrreversibleStatusSchema),
    backend: z.optional(TransferBackendSchema),
    delivery: z.optional(TransferDeliverySchema),
    handoff: z.optional(TransferHandoffSchema),
    site: z.optional(OpfsFailureSiteSchema),
    errorKind: z.optional(OpfsErrorKindSchema),
    stackFrames: z.optional(StackFramesSchema),
    stackAtFailureSite: z.optional(z.literal(true)),
    opfsRestore: z.optional(OpfsRestoreFailureSchema),
    opfsRecovery: z.optional(OpfsRecoverySchema),
    idbRecovery: z.optional(IdbRecoverySchema),
    extractStep: z.optional(ExtractStepSchema),
    restoreArchive: z.optional(RestoreArchiveSummarySchema),
    at: z.optional(RelativeTimeSchema),
    durationMs: z.optional(RelativeTimeSchema),
    bytes: z.optional(MetricSchema),
    count: z.optional(MetricSchema),
    writtenPdfCount: z.optional(MetricSchema),
    skippedPdfCount: z.optional(MetricSchema),
    usageBytes: z.optional(MetricSchema),
    quotaBytes: z.optional(MetricSchema),
  })
  .check(
    z.refine(
      (event) =>
        !event.opfsRecovery ||
        (event.subsystem === 'transfer' &&
          event.phase === 'blob-write' &&
          event.direction === 'import' &&
          event.backend === 'opfs-worker' &&
          (event.opfsRecovery.stored === 'pass'
            ? event.outcome === 'ok'
            : event.outcome === 'error')),
      'invalid-opfs-recovery-event',
    ),
    z.refine(
      (event) =>
        !event.idbRecovery || (event.subsystem === 'transfer' && event.direction === 'import'),
      'invalid-idb-recovery-event',
    ),
    z.refine(
      (event) =>
        !event.extractStep ||
        (event.subsystem === 'transfer' &&
          event.direction === 'import' &&
          event.phase === 'extract-verify' &&
          event.stackFrames === undefined &&
          event.stackAtFailureSite === undefined &&
          event.opfsRestore === undefined),
      'invalid-extract-step-event',
    ),
    z.refine(
      (event) =>
        !event.restoreArchive ||
        (event.subsystem === 'transfer' &&
          event.direction === 'import' &&
          (event.phase === 'preview' || event.phase === 'extract-verify')),
      'invalid-restore-archive-event',
    ),
  );
export const EventSchema = DiagnosticEventSchema;
export const DiagnosticReportSchema = z
  .strictObject({
    version: z.literal(DIAGNOSTIC_REPORT_VERSION),
    reportId: ReportIdSchema,
    createdAt: MetricSchema,
    expiresAt: MetricSchema,
    build: z.optional(BuildSchema),
    environment: z.optional(DiagnosticEnvironmentSchema),
    events: z
      .array(DiagnosticEventSchema)
      .check(z.refine((items) => items.length <= MAX_DIAGNOSTIC_EVENTS, 'too-many-events')),
    dropped: z.int().check(z.nonnegative(), z.maximum(MAX_DROPPED_EVENTS)),
    checkpoint: z.optional(z.boolean()),
  })
  .check(
    z.refine(
      (report) =>
        report.expiresAt >= report.createdAt &&
        report.expiresAt <= report.createdAt + DIAGNOSTIC_TTL_MS,
      'invalid-retention',
    ),
  );
export const ReportSchema = DiagnosticReportSchema;
export const CheckpointReportSchema = DiagnosticReportSchema.check(
  z.refine(
    (report) =>
      report.checkpoint === true &&
      report.events.length <= 1 &&
      report.events.every((event) => {
        const isOpfsRestoreFailure =
          event.phase === 'blob-write' &&
          event.outcome === 'error' &&
          event.direction === 'import' &&
          event.opfsRestore !== undefined;
        // Ordinary stacks remain memory-only. The specifically consented OPFS
        // failure may retain its associated frames when the 4 KiB bound allows.
        const stacksAllowed =
          isOpfsRestoreFailure &&
          (event.opfsRestore?.message !== undefined ||
            event.opfsRestore?.write !== undefined ||
            event.opfsRestore?.correlation !== undefined);
        return (
          (event.opfsRestore === undefined || isOpfsRestoreFailure) &&
          (stacksAllowed ||
            (event.stackFrames === undefined && event.stackAtFailureSite === undefined))
        );
      }),
    'invalid-checkpoint',
  ),
);
export const DiagnosticRevocationSchema = z.strictObject({
  version: z.literal(DIAGNOSTIC_REPORT_VERSION),
  generation: z.string().check(z.regex(/^revoke-[0-9a-f]{24}$/)),
  expiresAt: MetricSchema,
});

export type DiagnosticSubsystem = z.infer<typeof DiagnosticSubsystemSchema>;
export type Subsystem = DiagnosticSubsystem;
export type DiagnosticPhase = z.infer<typeof DiagnosticPhaseSchema>;
export type Phase = DiagnosticPhase;
export type DiagnosticOutcome = z.infer<typeof DiagnosticOutcomeSchema>;
export type Outcome = DiagnosticOutcome;
export type DiagnosticCode = z.infer<typeof DiagnosticCodeSchema>;
export type Code = DiagnosticCode;
export type IrreversibleStatus = z.infer<typeof IrreversibleStatusSchema>;
export type DiagnosticIrreversibleStatus = IrreversibleStatus;
export type DiagnosticBrowserFamily = z.infer<typeof DiagnosticBrowserFamilySchema>;
export type DiagnosticRuntimeMode = z.infer<typeof DiagnosticRuntimeModeSchema>;
export type DiagnosticEnvironment = z.infer<typeof DiagnosticEnvironmentSchema>;
export type DiagnosticEvent = z.infer<typeof DiagnosticEventSchema>;
export type DiagnosticReport = z.infer<typeof DiagnosticReportSchema>;
export type Report = DiagnosticReport;
export type DiagnosticRevocation = z.infer<typeof DiagnosticRevocationSchema>;
export type TransferEntry = z.infer<typeof TransferEntrySchema>;
export type TransferDirection = z.infer<typeof TransferDirectionSchema>;
export type TransferBackend = z.infer<typeof TransferBackendSchema>;
export type TransferDelivery = z.infer<typeof TransferDeliverySchema>;
export type TransferHandoff = z.infer<typeof TransferHandoffSchema>;
export type TransferPhase = z.infer<typeof TransferPhaseSchema>;
export type DiagnosticSite = OpfsFailureSite;
export type DiagnosticErrorKind = OpfsErrorKind;
export interface TransferFields {
  direction?: TransferDirection;
  checkpoint?: boolean;
  code?: DiagnosticCode;
  irreversible?: IrreversibleStatus;
  irreversibleStatus?: IrreversibleStatus;
  durationMs?: number;
  bytes?: number;
  count?: number;
  extractStep?: ExtractStep;
  restoreArchive?: RestoreArchiveSummary;
  writtenPdfCount?: number;
  skippedPdfCount?: number;
  backend?: TransferBackend;
  delivery?: TransferDelivery;
  handoff?: TransferHandoff;
  site?: OpfsFailureSite;
  errorKind?: OpfsErrorKind;
  stackFrames?: string[];
  stackAtFailureSite?: true;
  opfsRestore?: OpfsRestoreFailureDetails;
  opfsRecovery?: OpfsRecoveryEvidence;
  idbRecovery?: IdbRecovery;
  usageBytes?: number;
  quotaBytes?: number;
}
