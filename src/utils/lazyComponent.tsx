import type { ComponentType, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';

export type LazyComponent<P> = ((props: P) => JSX.Element | null) & {
  preload: () => Promise<ComponentType<P>>;
};

export interface LazyComponentOptions {
  fallback?: JSX.Element | null;
  registerForTestPreload?: boolean;
}

const registeredPreloaders = new Set<() => Promise<unknown>>();

export async function preloadAllLazyComponents(): Promise<void> {
  await Promise.all(Array.from(registeredPreloaders, (preload) => preload()));
}

export function createLazyComponent<P extends object>(
  loader: () => Promise<ComponentType<P>>,
  options?: LazyComponentOptions,
): LazyComponent<P> {
  let Resolved: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  const preload = (): Promise<ComponentType<P>> => {
    if (Resolved) {
      return Promise.resolve(Resolved);
    }
    if (!pending) {
      pending = loader()
        .then((comp) => {
          Resolved = comp;
          pending = null;
          return comp;
        })
        .catch((err: unknown) => {
          pending = null;
          throw err;
        });
    }
    return pending;
  };

  if (options?.registerForTestPreload !== false) {
    registeredPreloaders.add(preload);
  }

  const LazyWrapper = (props: P): JSX.Element | null => {
    const [, setRevision] = useState(0);

    useEffect(() => {
      if (Resolved) {
        return;
      }
      let mounted = true;
      preload()
        .then(() => {
          if (mounted) {
            setRevision((n) => n + 1);
          }
        })
        .catch((err: unknown) => {
          console.error('Failed to load lazy component chunk:', err);
        });
      return () => {
        mounted = false;
      };
    }, []);

    if (Resolved) {
      return <Resolved {...props} />;
    }
    return options?.fallback ?? null;
  };

  LazyWrapper.preload = preload;
  return LazyWrapper;
}
