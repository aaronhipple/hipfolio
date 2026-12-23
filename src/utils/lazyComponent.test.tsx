import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIALOG_PENDING_DELAY_MS } from '../components/LazyDialogPending';
import { createLazyComponent } from './lazyComponent';

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
}

describe('createLazyComponent', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
    vi.useRealTimers();
  });

  it('renders fallback before resolution, then resolves asynchronously and forwards props', async () => {
    let resolveLoader!: (comp: (props: { label: string }) => preact.JSX.Element) => void;
    const loader = vi.fn(
      () =>
        new Promise<(props: { label: string }) => preact.JSX.Element>((resolve) => {
          resolveLoader = resolve;
        }),
    );

    const LazyWidget = createLazyComponent(loader, {
      fallback: <div data-testid="fallback">Loading...</div>,
      registerForTestPreload: false,
    });

    render(<LazyWidget label="Take Five" />, container);
    expect(container.querySelector('[data-testid="fallback"]')?.textContent).toBe('Loading...');
    await vi.waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(1);
    });

    resolveLoader(({ label }) => <div data-testid="resolved">{label}</div>);

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="resolved"]')?.textContent).toBe('Take Five');
    });
    expect(container.querySelector('[data-testid="fallback"]')).toBeNull();
  });

  it('renders synchronously on subsequent mounts once cached', async () => {
    const loader = vi.fn(async () => {
      return ({ count }: { count: number }) => <span data-testid="sync-child">{count}</span>;
    });

    const LazyCounter = createLazyComponent(loader, {
      fallback: <span data-testid="fallback">Wait</span>,
      registerForTestPreload: false,
    });

    render(<LazyCounter count={1} />, container);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="sync-child"]')?.textContent).toBe('1');
    });

    // Unmount and remount in a fresh container — should render synchronously without fallback
    render(null, container);
    const secondContainer = document.createElement('div');
    document.body.appendChild(secondContainer);
    try {
      render(<LazyCounter count={42} />, secondContainer);
      expect(secondContainer.querySelector('[data-testid="fallback"]')).toBeNull();
      expect(secondContainer.querySelector('[data-testid="sync-child"]')?.textContent).toBe('42');
      expect(loader).toHaveBeenCalledTimes(1);
    } finally {
      render(null, secondContainer);
      secondContainer.remove();
    }
  });

  it('shows a recovery action after a rejected chunk without replaying the loader', async () => {
    const loader = vi.fn(async () => {
      throw new Error('Chunk load failed');
    });

    const LazyFlaky = createLazyComponent(loader, {
      fallback: <p data-testid="fallback">Loading</p>,
      registerForTestPreload: false,
    });

    render(<LazyFlaky />, container);
    await vi.waitFor(() => {
      expect(container.textContent).toContain('This part of the app could not be loaded.');
    });
    expect(container.querySelector('button')).not.toBeNull();
    expect(container.querySelector('[data-testid="fallback"]')).toBeNull();

    render(null, container);
    render(<LazyFlaky />, container);
    expect(container.textContent).toContain('This part of the app could not be loaded.');
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('mounts an empty live status immediately, fills it after the delay, then clears it', async () => {
    vi.useFakeTimers();
    let resolveLoader!: (comp: (props: { label: string }) => preact.JSX.Element) => void;
    const loader = vi.fn(
      () =>
        new Promise<(props: { label: string }) => preact.JSX.Element>((resolve) => {
          resolveLoader = resolve;
        }),
    );

    const LazyDialog = createLazyComponent(loader, {
      dialogPending: true,
      registerForTestPreload: false,
    });

    await act(() => render(<LazyDialog label="Import" />, container));
    await flushMicrotasks();

    expect(loader).toHaveBeenCalledTimes(1);
    const initialStatus = container.querySelector('[data-testid="lazy-dialog-pending"]');
    expect(initialStatus).not.toBeNull();
    expect(initialStatus?.textContent).toBe('');
    expect(initialStatus?.getAttribute('role')).toBe('status');
    expect(initialStatus?.getAttribute('aria-live')).toBe('polite');

    await act(() => {
      vi.advanceTimersByTime(DIALOG_PENDING_DELAY_MS - 1);
    });
    const statusBeforeDelay = container.querySelector('[data-testid="lazy-dialog-pending"]');
    expect(statusBeforeDelay).toBe(initialStatus);
    expect(statusBeforeDelay?.textContent).toBe('');

    await act(() => {
      vi.advanceTimersByTime(1);
    });
    const status = container.querySelector('[data-testid="lazy-dialog-pending"]');
    expect(status).toBe(initialStatus);
    expect(status?.textContent).toBe('Loading…');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');

    await act(async () => {
      resolveLoader(({ label }) => <div data-testid="resolved-dialog">{label}</div>);
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="resolved-dialog"]')?.textContent).toBe('Import');
    expect(container.querySelector('[data-testid="lazy-dialog-pending"]')).toBeNull();
  });

  it('cleans up the pending dialog live status when the module resolves before the delay', async () => {
    vi.useFakeTimers();
    const loader = vi.fn(async () => {
      return () => <div data-testid="fast-dialog">Ready</div>;
    });

    const LazyDialog = createLazyComponent(loader, {
      dialogPending: true,
      registerForTestPreload: false,
    });

    await act(() => render(<LazyDialog />, container));
    await act(flushMicrotasks);

    expect(container.querySelector('[data-testid="fast-dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="lazy-dialog-pending"]')).toBeNull();

    await act(() => {
      vi.advanceTimersByTime(DIALOG_PENDING_DELAY_MS + 100);
    });
    expect(container.querySelector('[data-testid="lazy-dialog-pending"]')).toBeNull();
    expect(container.querySelector('[data-testid="fast-dialog"]')).not.toBeNull();
  });

  it('replaces the pending dialog live status with the recovery overlay when loading fails', async () => {
    vi.useFakeTimers();
    let rejectLoader!: (error: Error) => void;
    const loader = vi.fn(
      () =>
        new Promise<() => preact.JSX.Element>((_resolve, reject) => {
          rejectLoader = reject;
        }),
    );

    const LazyDialog = createLazyComponent(loader, {
      dialogPending: true,
      registerForTestPreload: false,
    });

    await act(() => render(<LazyDialog />, container));
    const initialStatus = container.querySelector('[data-testid="lazy-dialog-pending"]');
    expect(initialStatus).not.toBeNull();
    expect(initialStatus?.textContent).toBe('');

    await act(() => {
      vi.advanceTimersByTime(DIALOG_PENDING_DELAY_MS);
    });
    const status = container.querySelector('[data-testid="lazy-dialog-pending"]');
    expect(status).toBe(initialStatus);
    expect(status?.textContent).toBe('Loading…');

    await act(async () => {
      rejectLoader(new Error('Chunk load failed'));
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="lazy-dialog-pending"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'This part of the app could not be loaded.',
    );
  });
});
