import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Vitest's DOM transform supplies __dirname; Playwright loads this as native ESM.
const HELPER_DIR =
  typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HELPER_DIR, '../..');

const SYNTHETIC_FIXTURE_GENERATOR = path.join(REPO_ROOT, 'scripts/generate-e2e-fixtures.mjs');
export const SYNTHETIC_PDF_PATH = path.join(REPO_ROOT, 'e2e/fixtures/synthetic-gig.pdf');
export const SYNTHETIC_IGBSET_PATH = path.join(REPO_ROOT, 'e2e/fixtures/synthetic-gig.igbset');

/**
 * Runs the non-writing synthetic fixture byte check (`generate-e2e-fixtures.mjs --check`).
 * Throws (failing the calling suite) when a required fixture is missing, unreadable, or drifted.
 * Never skips and never regenerates/repairs fixtures.
 */
export function checkSyntheticE2eFixtures(): void {
  try {
    execFileSync(process.execPath, [SYNTHETIC_FIXTURE_GENERATOR, '--check'], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf-8',
    });
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = [e.stderr, e.stdout].filter(Boolean).join('\n').trim() || e.message;
    throw new Error(`Synthetic E2E fixture byte check failed:\n${detail}`);
  }
}
