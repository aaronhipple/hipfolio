const REPORT_ID_PATTERN = /^report-([0-9a-f]{24})$/;
const REPORT_VERSION = 1;
const TOKEN_LENGTH = 8;
const FALLBACK_TIMESTAMP = '1970-01-01T00-00-00-000Z';

function utcTimestamp(now: Date): string {
  try {
    const date = Number.isFinite(now.getTime()) ? now : new Date();
    return date
      .toISOString()
      .replace(/\.(\d{3})Z$/, '-$1Z')
      .replace(/:/g, '-');
  } catch {
    return FALLBACK_TIMESTAMP;
  }
}

function reportToken(reportText: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(reportText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as { version?: unknown; reportId?: unknown };
    if (record.version !== REPORT_VERSION || typeof record.reportId !== 'string') return undefined;
    const match = REPORT_ID_PATTERN.exec(record.reportId);
    return match ? match[1].slice(0, TOKEN_LENGTH) : undefined;
  } catch {
    return undefined;
  }
}

export function diagnosticReportFilename(reportText: string, now: Date = new Date()): string {
  const timestamp = utcTimestamp(now);
  const token = reportToken(reportText);
  return `hipfolio-diagnostics-${timestamp}${token ? `-${token}` : ''}.json`;
}
