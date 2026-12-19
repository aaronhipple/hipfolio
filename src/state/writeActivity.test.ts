import { expect, it } from 'vitest';
import { createDb } from '../storage/db';
import { beginWriteActivity, isWriteActive } from './writeActivity';

it('waits for the last overlapping write scope and makes release idempotent', () => {
  const first = beginWriteActivity();
  const second = beginWriteActivity();
  try {
    first();
    first();
    expect(isWriteActive()).toBe(true);
    second();
    expect(isWriteActive()).toBe(false);
  } finally {
    first();
    second();
  }
});

it('tracks metadata writes through transaction completion or abort', async () => {
  const db = createDb('write-activity-test');
  try {
    await db.open();
    await db.transaction('rw', db.projects, async () => {
      await db.projects.clear();
      expect(isWriteActive()).toBe(true);
    });
    expect(isWriteActive()).toBe(false);
    await expect(
      db.transaction('rw', db.projects, async () => {
        await db.projects.clear();
        expect(isWriteActive()).toBe(true);
        throw new Error('abort synthetic transaction');
      }),
    ).rejects.toThrow('abort synthetic transaction');
    await expect.poll(isWriteActive).toBe(false);
  } finally {
    await db.delete();
  }
});
