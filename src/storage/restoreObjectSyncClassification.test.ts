// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RestoreRecovery } from '../services/restore/restoreRecovery';
import { createDb, type HipFolioDb } from './db';
import { isOpfsConnectionLost } from './opfsFailure';
import { openPrivateOpfsSyncWriter, type PrivateOpfsWorkerPort } from './restoreObjectSync';
import type { PrivateOpfsAck, PrivateOpfsCommand } from './restoreObjectSyncProtocol';

const databases: HipFolioDb[] = [];
function freshDb() {
  const db = createDb(`sync-classification-${crypto.randomUUID()}`);
  databases.push(db);
  return db;
}

afterEach(async () => {
  for (const db of databases.splice(0)) await db.delete();
});

function fakePort(reply: (command: PrivateOpfsCommand) => PrivateOpfsAck): PrivateOpfsWorkerPort {
  const port: PrivateOpfsWorkerPort = {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    terminate: vi.fn(),
    postMessage(command: PrivateOpfsCommand) {
      const ack = reply(command);
      queueMicrotask(() => {
        port.onmessage?.call(port as Worker, { data: ack } as MessageEvent<PrivateOpfsAck>);
      });
    },
  };
  return port;
}

describe('private OPFS sync failure classification', () => {
  it('reconstitutes settled connection loss as retryable standard disconnect', async () => {
    const id = crypto.randomUUID();
    const port = fakePort((command) =>
      command.op === 'write'
        ? { id: command.id, seq: command.seq, result: 'failed', reason: 'connection-lost' }
        : { id: command.id, seq: command.seq, result: 'ok' },
    );
    const writer = await openPrivateOpfsSyncWriter(id, vi.fn(), () => port);
    if (!writer) throw new Error('Expected sync writer');
    let failure: unknown;
    try {
      await writer.writeAt(0, Uint8Array.of(1, 2, 3));
    } catch (error) {
      failure = error;
    }
    expect(isOpfsConnectionLost(failure)).toBe(true);

    const recovery = new RestoreRecovery(undefined, {
      backoffsMs: [0, 0, 0],
      random: () => 0.5,
    });
    try {
      let attempts = 0;
      const result = await recovery.retry(freshDb(), async () => {
        attempts++;
        if (attempts === 1) throw failure;
        return 'retried';
      });
      expect(result).toBe('retried');
      expect(attempts).toBe(2);
    } finally {
      recovery.settle();
    }
  });

  it('keeps an unsettled worker outcome ambiguous and non-retryable', async () => {
    const id = crypto.randomUUID();
    const port = fakePort((command) =>
      command.op === 'write'
        ? { id: command.id, seq: command.seq, result: 'unsettled' }
        : { id: command.id, seq: command.seq, result: 'ok' },
    );
    const markUnsettled = vi.fn();
    const writer = await openPrivateOpfsSyncWriter(id, markUnsettled, () => port);
    if (!writer) throw new Error('Expected sync writer');
    let failure: unknown;
    try {
      await writer.writeAt(0, Uint8Array.of(1, 2, 3));
    } catch (error) {
      failure = error;
    }
    expect(markUnsettled).toHaveBeenCalledOnce();
    expect(failure).toMatchObject({
      message: 'Private OPFS worker command outcome is unknown',
    });
    expect(isOpfsConnectionLost(failure)).toBe(false);

    const recovery = new RestoreRecovery(undefined, {
      backoffsMs: [0, 0, 0],
      random: () => 0.5,
    });
    try {
      let attempts = 0;
      await expect(
        recovery.retry(freshDb(), async () => {
          attempts++;
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(attempts).toBe(1);
    } finally {
      recovery.settle();
    }
  });
});
