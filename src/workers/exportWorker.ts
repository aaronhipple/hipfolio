import {
  buildZipFromBlobs,
  type ExtractGigPagesInput,
  extractGigPagesToPdf,
  type ZipBlobEntry,
} from './pdfPackerCore';
import {
  type BuildSetlistPacketCoreInput,
  buildSetlistPacketCore,
  type SetlistExportProgress,
} from './setlistPacketCore';

export type ExportWorkerErrorCode = 'package-failed' | 'quota-exceeded' | 'unknown';

export type ExportWorkerRequest =
  | {
      id: number;
      op: 'extractGigPages';
      payload: ExtractGigPagesInput;
    }
  | {
      id: number;
      op: 'buildZip';
      payload: {
        manifestJson: string;
        entries: ZipBlobEntry[];
      };
    }
  | {
      id: number;
      op: 'buildSetlistPacket';
      payload: Omit<BuildSetlistPacketCoreInput, 'getPdfBytes'>;
    };

export type ExportWorkerResponse =
  | {
      id: number;
      kind: 'progress';
      message: string;
    }
  | {
      id: number;
      kind: 'packetProgress';
      progress: SetlistExportProgress;
    }
  | {
      id: number;
      kind: 'result';
      data: unknown;
    }
  | {
      id: number;
      kind: 'error';
      error: string;
      code?: ExportWorkerErrorCode;
    };

function classifyWorkerFailure(err: unknown): ExportWorkerErrorCode {
  if (err instanceof Error) {
    if (err.name === 'QuotaExceededError') return 'quota-exceeded';
    if (err.name === 'AbortError') return 'unknown';
  }
  return 'package-failed';
}

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ExportWorkerRequest>) => void) | null;
  postMessage: (message: ExportWorkerResponse, transfer?: Transferable[]) => void;
};

ctx.onmessage = async (event: MessageEvent<ExportWorkerRequest>) => {
  const req = event.data;
  const sendProgress = (message: string) => {
    ctx.postMessage({ id: req.id, kind: 'progress', message });
  };

  try {
    if (req.op === 'extractGigPages') {
      const result = await extractGigPagesToPdf(req.payload, sendProgress);
      const transfer: Transferable[] =
        result.pdfBytes.byteLength > 0 ? [result.pdfBytes.buffer] : [];
      ctx.postMessage({ id: req.id, kind: 'result', data: result }, transfer);
      return;
    }

    if (req.op === 'buildZip') {
      const blob = await buildZipFromBlobs(
        req.payload.manifestJson,
        req.payload.entries,
        sendProgress,
      );
      ctx.postMessage({ id: req.id, kind: 'result', data: blob });
      return;
    }

    if (req.op === 'buildSetlistPacket') {
      const result = await buildSetlistPacketCore(req.payload, (progress) => {
        ctx.postMessage({ id: req.id, kind: 'packetProgress', progress });
      });
      ctx.postMessage({ id: req.id, kind: 'result', data: result });
      return;
    }

    ctx.postMessage({
      id: (req as { id: number }).id,
      kind: 'error',
      error: 'Unknown worker op',
      code: 'unknown',
    });
  } catch (err) {
    ctx.postMessage({
      id: req.id,
      kind: 'error',
      error: err instanceof Error ? err.message : String(err),
      code: classifyWorkerFailure(err),
    });
  }
};
