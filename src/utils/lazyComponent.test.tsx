import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLazyComponent } from './lazyComponent';

describe('createLazyComponent', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    render(null, container);
    container.remove();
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

  it('retries loader on next mount after a rejected loader call', async () => {
    let attempt = 0;
    const loader = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('Chunk load failed');
      }
      return ({ title }: { title: string }) => <p data-testid="recovered">{title}</p>;
    });

    const LazyFlaky = createLazyComponent(loader, {
      fallback: <p data-testid="fallback">Loading</p>,
      registerForTestPreload: false,
    });

    // First mount fails
    render(<LazyFlaky title="Blue Monk" />, container);
    await vi.waitFor(() => {
      expect(loader).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelector('[data-testid="recovered"]')).toBeNull();

    // Unmount and remount — should retry and succeed
    render(null, container);
    render(<LazyFlaky title="Blue Monk" />, container);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="recovered"]')?.textContent).toBe('Blue Monk');
    });
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
