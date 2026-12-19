import { type JSX, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as recorder from '../diagnostics/recorder';
import type { DiagnosticReport } from '../diagnostics/reportSchema';
import { activeView, resetNavigationState } from '../state/appState';
import { RecoveryBoundary, RecoveryFallback } from './RecoveryBoundary';

const STORAGE_KEY = 'hipfolio.diagnostics';

function getButton(root: ParentNode, label: string): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button as HTMLButtonElement;
}

function throwingChild(onRender: () => void): () => JSX.Element {
  return function Broken(): JSX.Element {
    onRender();
    throw new Error('SECRET_RENDER_FAILURE /private/library/chart.pdf');
  };
}

describe('RecoveryBoundary', () => {
  let container: HTMLDivElement;

  beforeEach(async () => {
    vi.restoreAllMocks();
    resetNavigationState();
    if (recorder.diagnosticStatus.value.enabled) {
      await recorder.clearDiagnostics();
    }
    window.localStorage.removeItem(STORAGE_KEY);
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    render(null, container);
    container.remove();
    resetNavigationState();
    if (recorder.diagnosticStatus.value.enabled) {
      await recorder.clearDiagnostics();
    }
    vi.restoreAllMocks();
    window.localStorage.removeItem(STORAGE_KEY);
  });

  it('renders an accessible fallback when recording is off without exposing errors or touching storage', async () => {
    const getItem = vi.spyOn(window.localStorage, 'getItem');
    const setItem = vi.spyOn(window.localStorage, 'setItem');
    const removeItem = vi.spyOn(window.localStorage, 'removeItem');
    getItem.mockClear();
    setItem.mockClear();
    removeItem.mockClear();

    activeView.value = 'reader';
    const renderAttempts = vi.fn();
    const Broken = throwingChild(renderAttempts);

    render(
      <RecoveryBoundary subsystem="stage">
        <Broken />
      </RecoveryBoundary>,
      container,
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });

    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    const titleId = alert.getAttribute('aria-labelledby');
    const descriptionId = alert.getAttribute('aria-describedby');
    expect(titleId).toBeTruthy();
    expect(descriptionId).toBeTruthy();
    expect(document.getElementById(titleId ?? '')?.textContent).toBe(
      'This view couldn’t be displayed.',
    );
    expect(document.getElementById(descriptionId ?? '')?.textContent).toContain(
      'Leaving does not undo writes that already started.',
    );
    expect(getButton(container, 'Open Library')).toBeTruthy();
    expect(container.textContent).not.toContain('SECRET_RENDER_FAILURE');
    expect(renderAttempts).toHaveBeenCalledTimes(1);
    expect(recorder.diagnosticStatus.value.enabled).toBe(false);
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  });

  it('takes the safe route action without remounting or replaying the failed subtree', async () => {
    activeView.value = 'reader';
    const renderAttempts = vi.fn();
    const Broken = throwingChild(renderAttempts);

    render(
      <RecoveryBoundary subsystem="stage">
        <Broken />
      </RecoveryBoundary>,
      container,
    );

    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
    });

    const replaceState = vi.spyOn(window.history, 'replaceState');
    getButton(container, 'Open Library').click();

    expect(activeView.value).toBe('library');
    expect(replaceState).toHaveBeenCalled();
    expect(renderAttempts).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    render(
      <RecoveryBoundary subsystem="stage">
        <div data-testid="fresh-child">Fresh content</div>
      </RecoveryBoundary>,
      container,
    );
    expect(container.querySelector('[data-testid="fresh-child"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(renderAttempts).toHaveBeenCalledTimes(1);
  });

  it('chooses a distinct default destination for library, modal, and off-library failures', () => {
    activeView.value = 'library';
    render(<RecoveryFallback subsystem="library" />, container);
    getButton(container, 'Open Settings').click();
    expect(activeView.value).toBe('settings');

    render(null, container);
    resetNavigationState();
    activeView.value = 'library';
    render(<RecoveryFallback subsystem="stage" />, container);
    getButton(container, 'Open Settings').click();
    expect(activeView.value).toBe('settings');

    render(null, container);
    resetNavigationState();
    activeView.value = 'reader';
    render(<RecoveryFallback subsystem="stage" />, container);
    getButton(container, 'Open Library').click();
    expect(activeView.value).toBe('library');
  });

  it('honors an explicit recovery destination, label, and onRecover override', () => {
    activeView.value = 'reader';
    const onRecover = vi.fn();
    render(
      <RecoveryFallback
        subsystem="stage"
        recoveryDestination="settings"
        recoveryLabel="Stay safe"
        recoveryOverlay
        onRecover={onRecover}
      />,
      container,
    );

    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    getButton(container, 'Stay safe').click();
    expect(onRecover).toHaveBeenCalledTimes(1);
    expect(activeView.value).toBe('reader');
  });

  it('records a sanitized render failure once when recording is enabled in memory', async () => {
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
    const renderAttempts = vi.fn();
    const Broken = throwingChild(renderAttempts);

    try {
      await recorder.enableDiagnostics();
      expect(recorder.diagnosticStatus.value.enabled).toBe(true);

      render(
        <RecoveryBoundary subsystem="stage">
          <Broken />
        </RecoveryBoundary>,
        container,
      );

      await vi.waitFor(() => {
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
      });

      const reportRaw = recorder.getDiagnosticReport();
      expect(reportRaw).not.toContain('SECRET_RENDER_FAILURE');
      const report = JSON.parse(reportRaw) as DiagnosticReport;
      expect(report.events).toHaveLength(1);
      expect(report.events[0]).toMatchObject({
        subsystem: 'stage',
        phase: 'render',
        outcome: 'error',
        code: 'render-failed',
        irreversible: 'unknown',
      });
      expect(renderAttempts).toHaveBeenCalledTimes(1);
    } finally {
      await recorder.clearDiagnostics();
      if (originalLocks) {
        Object.defineProperty(navigator, 'locks', originalLocks);
      } else {
        Reflect.deleteProperty(navigator, 'locks');
      }
    }
  });
});
