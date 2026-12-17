import 'fake-indexeddb/auto';
import { beforeEach } from 'vitest';
import { preloadAllLazyComponents } from '../utils/lazyComponent';

beforeEach(async () => {
  await preloadAllLazyComponents();
});
