import { describe, expect, it } from 'vitest';
import { diagnosticReportFilename } from './reportFilename';

const report = JSON.stringify({
  version: 1,
  reportId: `report-${'a1b2c3d4'.repeat(3)}`,
});

describe('diagnosticReportFilename', () => {
  it('uses a Windows-safe UTC timestamp with milliseconds and a short report token', () => {
    const name = diagnosticReportFilename(report, new Date('2026-12-31T23:59:58.123Z'));
    expect(name).toBe('hipfolio-diagnostics-2026-12-31T23-59-58-123Z-a1b2c3d4.json');
    expect(name).not.toMatch(/[:<>"/\\|?*]/);
  });

  it('falls back to a timestamp-only filename for invalid report JSON or report IDs', () => {
    const now = new Date('2026-01-02T03:04:05.678Z');
    expect(diagnosticReportFilename('not json', now)).toBe(
      'hipfolio-diagnostics-2026-01-02T03-04-05-678Z.json',
    );
    expect(
      diagnosticReportFilename(JSON.stringify({ version: 1, reportId: 'report-../secret' }), now),
    ).toBe('hipfolio-diagnostics-2026-01-02T03-04-05-678Z.json');
    expect(
      diagnosticReportFilename(
        JSON.stringify({ version: 2, reportId: `report-${'a'.repeat(24)}` }),
        now,
      ),
    ).toBe('hipfolio-diagnostics-2026-01-02T03-04-05-678Z.json');
  });

  it('handles an invalid date safely', () => {
    expect(diagnosticReportFilename('', new Date(Number.NaN))).toMatch(
      /^hipfolio-diagnostics-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/,
    );
  });
});
