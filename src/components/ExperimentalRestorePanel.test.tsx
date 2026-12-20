import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ExperimentalRestoreStatus,
  getExperimentalRestoreStatus,
  prepareExperimentalRestore,
  resumeExperimentalRestore,
  startOverExperimentalRestore,
} from '../services/restore/resumableRestore';
import { ExperimentalRestorePanel } from './ExperimentalRestorePanel';
import { OnboardingGuide } from './OnboardingGuide';

vi.mock('../services/restore/resumableRestore', () => ({
  getExperimentalRestoreStatus: vi.fn(),
  peekExperimentalRestoreProgress: vi.fn(),
  prepareExperimentalRestore: vi.fn(),
  resumeExperimentalRestore: vi.fn(),
  startOverExperimentalRestore: vi.fn(),
}));

const labModeState = vi.hoisted(() => ({ canInitiate: true, label: 'DEV' }));
vi.mock('../utils/restoreLab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/restoreLab')>();
  return {
    ...actual,
    canInitiateExperimentalRestore: () => labModeState.canInitiate,
    getRestoreLabLabel: () => labModeState.label,
  };
});

const readStatus = vi.mocked(getExperimentalRestoreStatus);
const prepare = vi.mocked(prepareExperimentalRestore);
const resume = vi.mocked(resumeExperimentalRestore);
const startOver = vi.mocked(startOverExperimentalRestore);
const prepared = {
  phase: 'prepared',
  verified: 0,
  total: 2,
  written: 0,
  reused: 0,
} as const;
const needsSource = {
  phase: 'needs-source',
  verified: 1,
  total: 2,
  written: 0,
  reused: 1,
} as const;

let container: HTMLDivElement;

function button(label: string, panel: ParentNode = container) {
  return [...panel.querySelectorAll('button')].find((item) => item.textContent === label);
}

async function click(label: string, panel: ParentNode = container) {
  const item = button(label, panel);
  if (!item) throw new Error(`Missing control: ${label}`);
  await act(() => item.click());
}

async function selectFile(file: File) {
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="Experimental .gigbundle backup file"]',
  );
  if (!input) throw new Error('Missing file picker');
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(() => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('ExperimentalRestorePanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    labModeState.canInitiate = true;
    labModeState.label = 'DEV';
    container = document.createElement('div');
    document.body.append(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opts in separately from the legacy onboarding restore and confirms before preparing', async () => {
    readStatus.mockResolvedValue(null);
    prepare.mockResolvedValue(prepared);
    await act(() => render(<OnboardingGuide variant="inline" />, container));
    expect(readStatus).not.toHaveBeenCalled();
    expect(button('Choose .gigbundle')).toBeUndefined();

    window.history.replaceState(null, '', '/?restoreLab=1');
    expect(window.location.search).toBe('?restoreLab=1');
    await act(() => render(<OnboardingGuide key="opt-in" variant="inline" />, container));
    await vi.waitFor(() =>
      expect(button('Choose .gigbundle'), container.textContent).toBeDefined(),
    );
    expect(container.querySelector('[data-testid="onboarding-restore-btn"]')).not.toBeNull();
    expect(prepare).not.toHaveBeenCalled();

    const file = new File(['backup'], 'private-name.gigbundle');
    await selectFile(file);
    expect(prepare).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain(file.name);
    await click('Prepare Restore');
    expect(prepare).toHaveBeenCalledWith(file);
    await vi.waitFor(() => expect(button('Continue Without File')).toBeDefined());
    expect(resume).not.toHaveBeenCalled();
  });

  it('tries without a file after mounting, then accepts only the requested reselect workflow', async () => {
    readStatus.mockResolvedValue(needsSource);
    resume
      .mockResolvedValueOnce(needsSource)
      .mockRejectedValueOnce(Object.assign(new Error('private path'), { code: 'wrong-backup' }))
      .mockResolvedValueOnce({
        phase: 'objects-ready',
        verified: 2,
        total: 2,
        written: 2,
        reused: 0,
      });
    await act(() => render(<ExperimentalRestorePanel />, container));
    await vi.waitFor(() =>
      expect(button('Continue Without File'), container.textContent).toBeDefined(),
    );
    expect(resume).not.toHaveBeenCalled();
    expect(button('Select Same Backup')).toBeUndefined();
    await click('Continue Without File');
    expect(resume).toHaveBeenNthCalledWith(1, undefined, expect.any(AbortSignal));
    await vi.waitFor(() => expect(button('Select Same Backup')).toBeDefined());

    const file = new File(['backup'], 'source.gigbundle');
    await selectFile(file);
    await click('Continue with Selected Backup');
    expect(resume).toHaveBeenNthCalledWith(2, file, expect.any(AbortSignal));
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'not the same backup',
      ),
    );
    expect(container.textContent).not.toContain('private path');
    expect(container.textContent).toContain('1 of 2 PDFs verified');
    await selectFile(file);
    await click('Continue with Selected Backup');
    await vi.waitFor(() =>
      expect(container.textContent).toContain('No library metadata has been published'),
    );
    expect(button('Select Same Backup')).toBeUndefined();
  });

  it('serializes actions across panels and waits for resume to return before start over', async () => {
    readStatus.mockResolvedValue(prepared);
    const pending = Promise.withResolvers<ExperimentalRestoreStatus>();
    resume.mockReturnValueOnce(pending.promise);
    startOver.mockResolvedValue();
    await act(() =>
      render(
        <>
          <ExperimentalRestorePanel />
          <ExperimentalRestorePanel />
        </>,
        container,
      ),
    );
    const [first, second] = container.querySelectorAll('section');
    await vi.waitFor(() => expect(button('Continue Without File', second)).toBeDefined());
    expect(readStatus).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    const stale = button('Continue Without File', second);
    await act(() => {
      button('Continue Without File', first)?.click();
      stale?.click();
    });
    expect(resume).toHaveBeenCalledTimes(1);
    await click('Pause', second);
    expect(resume.mock.calls[0][1]?.aborted).toBe(true);
    expect(button('Pause', first)?.disabled).toBe(true);
    expect(button('Start Over', second)).toBeUndefined();
    await act(() => pending.resolve({ ...prepared, phase: 'paused' }));
    await vi.waitFor(() => expect(container.textContent).toContain('Restore paused'));
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    await click('Start Over', second);
    expect(startOver).not.toHaveBeenCalled();
    await click('Start Over', second);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(startOver).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(button('Choose .gigbundle', first)).toBeDefined());
  });

  it('offers explicit reopen and no continuation when a pending pause requires reopening', async () => {
    readStatus.mockResolvedValue(prepared);
    const pending = Promise.withResolvers<ExperimentalRestoreStatus>();
    resume.mockReturnValueOnce(pending.promise);
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    await act(() => render(<ExperimentalRestorePanel />, container));
    await vi.waitFor(() => expect(button('Continue Without File')).toBeDefined());
    await click('Continue Without File');
    await click('Pause');
    expect(container.textContent).toContain('Pausing…');
    expect(button('Reopen App')).toBeUndefined();
    await act(() => pending.resolve({ ...prepared, phase: 'needs-reopen' }));
    await vi.waitFor(() => expect(button('Reopen App')).toBeDefined());
    expect(button('Start Over')).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
    expect(button('Continue Without File')).toBeUndefined();
    expect(button('Select Same Backup')).toBeUndefined();
    await click('Reopen App');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('disables new initiation in rollback builds while allowing existing session continuation', async () => {
    labModeState.canInitiate = false;
    labModeState.label = 'Rollback';
    readStatus.mockResolvedValue(null);
    await act(() => render(<ExperimentalRestorePanel />, container));
    await vi.waitFor(() =>
      expect(container.textContent).toContain('New restore sessions are disabled in this build'),
    );
    expect(container.textContent).toContain('Experimental Restore (Rollback)');
    expect(button('Choose .gigbundle')).toBeUndefined();
    expect(button('Prepare Restore')).toBeUndefined();

    render(null, container);
    readStatus.mockResolvedValue(prepared);
    await act(() => render(<ExperimentalRestorePanel />, container));
    await vi.waitFor(() => expect(button('Continue Without File')).toBeDefined());
    expect(button('Choose .gigbundle')).toBeUndefined();
    expect(button('Prepare Restore')).toBeUndefined();
    expect(button('Start Over')).toBeDefined();

    render(null, container);
    readStatus.mockResolvedValue({
      phase: 'published',
      verified: 2,
      total: 2,
      written: 2,
      reused: 0,
      missing: 0,
    });
    await act(() => render(<ExperimentalRestorePanel />, container));
    await vi.waitFor(() => expect(button('Dismiss')).toBeDefined());
    expect(button('Choose .gigbundle')).toBeUndefined();
  });
});
