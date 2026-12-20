import {
  type HipFolioDb,
  RESTORE_JOURNAL_KEY,
  RESTORE_JOURNAL_SCHEMA_VERSION,
  RESTORE_JOURNAL_STATE_KEY,
  RESTORE_RECEIPT_SCHEMA_VERSION,
  type RestoreBackupIdentity,
  RestoreJournalPayloadSchema,
  RestoreJournalPhaseSchema,
  type RestoreJournalRecord,
  RestoreJournalStateSchema,
  type RestoreReceipt,
  RestoreReceiptSchema,
} from '../../storage/db';

export interface RestoreWorkItem {
  hash: string;
  size: number | null;
}

const RESTORE_HASH = /^[a-f0-9]{64}$/;

export function isRestoreHash(hash: string): boolean {
  return RESTORE_HASH.test(hash);
}

function workLookup(journal: RestoreJournalRecord): ReadonlyMap<string, number | null> {
  const items = new Map<string, number | null>(
    journal.embedded.map(({ hash, size }) => [hash, size]),
  );
  for (const { id } of journal.manifest.pdfFiles) {
    // Normalize actual hashes only, so distinct legacy IDs remain distinct work.
    const lower = id.toLowerCase();
    const hash = isRestoreHash(lower) ? lower : id;
    if (!items.has(hash)) items.set(hash, null);
  }
  return items;
}

export function sameRestoreBackup(a: RestoreBackupIdentity, b: RestoreBackupIdentity): boolean {
  return (
    a.version === b.version &&
    a.size === b.size &&
    a.manifestSha256 === b.manifestSha256 &&
    a.descriptorsSha256 === b.descriptorsSha256
  );
}

export function isVerifiedReceipt(receipt: RestoreReceipt | undefined): boolean {
  return receipt?.disposition === 'written' || receipt?.disposition === 'reused';
}

function parseStoredReceipt(value: unknown): RestoreReceipt {
  try {
    return RestoreReceiptSchema.parse(value);
  } catch (error) {
    throw new Error('Invalid restore receipt record', { cause: error });
  }
}

interface JournalSession {
  ownerId: string;
  fence: string;
  work: ReadonlyMap<string, number | null>;
}

function assertReceiptMatches(
  receipt: RestoreReceipt,
  session: JournalSession,
  hash: string,
): void {
  if (receipt.ownerId !== session.ownerId) throw new Error('Restore receipt owner mismatch');
  if (receipt.hash !== hash) throw new Error('Restore receipt hash mismatch');
  const expected = session.work.get(hash);
  if (expected === undefined) throw new Error('Restore receipt hash is not in journal work');
  // Schema validation has already checked locator/hash and expected/proven equality
  // when a size is specified. Only archive-backed work can have a written receipt.
  if (
    receipt.expectedSize !== expected ||
    (expected === null && receipt.disposition === 'written')
  ) {
    throw new Error('Restore receipt size mismatch');
  }
}

/** One instance per execution. No external awaits inside Dexie transactions. */
export class RestoreJournal {
  private session?: JournalSession;

  constructor(
    private readonly db: HipFolioDb,
    private readonly check: () => void,
  ) {}

  // The payload has no writers after prepare. Both rows are created/removed in the
  // same transaction (including reset). Only the small state row changes in flight.
  private async load() {
    const table = this.db.restoreJournal;
    const stateRow = await table.get(RESTORE_JOURNAL_STATE_KEY);
    this.check();
    const payloadRow = await table.get(RESTORE_JOURNAL_KEY);
    this.check();
    if (stateRow === undefined && payloadRow === undefined) return undefined;
    try {
      const state = RestoreJournalStateSchema.parse(stateRow);
      const payload = RestoreJournalPayloadSchema.parse(payloadRow);
      if (state.ownerId !== payload.ownerId) throw new Error('Restore owner mismatch');
      return { state, payload };
    } catch (error) {
      throw new Error('Invalid restore journal record', { cause: error });
    }
  }

  async read(): Promise<RestoreJournalRecord | undefined> {
    this.check();
    this.session = undefined;
    const loaded = await this.db.transaction('r', this.db.restoreJournal, () => this.load());
    this.check();
    if (!loaded) return undefined;
    const row = { ...loaded.payload, phase: loaded.state.phase };
    this.session = { ownerId: row.ownerId, fence: loaded.state.fence, work: workLookup(row) };
    return row;
  }

  workItems(ownerId: string): RestoreWorkItem[] {
    return Array.from(this.requireSession(ownerId).work, ([hash, size]) => ({ hash, size }));
  }

  private requireSession(ownerId: string): JournalSession {
    this.check();
    if (this.session?.ownerId !== ownerId) throw new Error('Restore owner changed');
    return this.session;
  }

  private async assertOwner(session: JournalSession) {
    const row = await this.db.restoreJournal.get(RESTORE_JOURNAL_STATE_KEY);
    this.check();
    if (row === undefined) throw new Error('Restore owner changed');
    const state = RestoreJournalStateSchema.parse(row);
    if (state.ownerId !== session.ownerId || state.fence !== session.fence) {
      throw new Error('Restore owner changed');
    }
    // Check the immutable payload key without fetching/cloning its manifest.
    const present = await this.db.restoreJournal.where(':id').equals(RESTORE_JOURNAL_KEY).count();
    this.check();
    if (!present) throw new Error('Invalid restore journal record');
    return state;
  }

  private async readReceipts(session: JournalSession): Promise<RestoreReceipt[]> {
    const rows = await this.db.restoreReceipts.where('ownerId').equals(session.ownerId).toArray();
    this.check();
    return rows.map((row) => {
      const receipt = parseStoredReceipt(row);
      assertReceiptMatches(receipt, session, receipt.hash);
      return receipt;
    });
  }

  async receipts(ownerId: string): Promise<RestoreReceipt[]> {
    const session = this.requireSession(ownerId);
    const receipts = await this.db.transaction(
      'r',
      [this.db.restoreJournal, this.db.restoreReceipts],
      async () => {
        await this.assertOwner(session);
        return await this.readReceipts(session);
      },
    );
    this.check();
    return receipts;
  }

  private async readReceipt(
    session: JournalSession,
    hash: string,
  ): Promise<RestoreReceipt | undefined> {
    if (!session.work.has(hash)) throw new Error('Restore receipt hash is not in journal work');
    const row = await this.db.restoreReceipts.get([session.ownerId, hash]);
    this.check();
    if (row === undefined) return undefined;
    const receipt = parseStoredReceipt(row);
    assertReceiptMatches(receipt, session, hash);
    return receipt;
  }

  async receipt(ownerId: string, hash: string): Promise<RestoreReceipt | undefined> {
    const session = this.requireSession(ownerId);
    const receipt = await this.db.transaction(
      'r',
      [this.db.restoreJournal, this.db.restoreReceipts],
      async () => {
        await this.assertOwner(session);
        return await this.readReceipt(session, hash);
      },
    );
    this.check();
    return receipt;
  }

  async prepare(row: RestoreJournalRecord): Promise<void> {
    this.check();
    const { phase, ...input } = row;
    const payload = RestoreJournalPayloadSchema.parse({
      ...input,
      schemaVersion: input.schemaVersion ?? RESTORE_JOURNAL_SCHEMA_VERSION,
    });
    const state = RestoreJournalStateSchema.parse({
      key: RESTORE_JOURNAL_STATE_KEY,
      schemaVersion: RESTORE_JOURNAL_SCHEMA_VERSION,
      ownerId: payload.ownerId,
      fence: crypto.randomUUID(),
      phase,
    });
    const accepted = await this.db.transaction('rw', this.db.restoreJournal, async () => {
      const current = await this.load();
      if (current?.state.ownerId === payload.ownerId) return current; // Lost add acknowledgement.
      if (current) throw new Error('Restore journal already exists');
      await this.db.restoreJournal.bulkAdd([payload, state]);
      this.check();
      return { payload, state };
    });
    this.check();
    this.session = {
      ownerId: accepted.state.ownerId,
      fence: accepted.state.fence,
      work: workLookup({ ...accepted.payload, phase: accepted.state.phase }),
    };
  }

  async phase(ownerId: string, phase: RestoreJournalRecord['phase']): Promise<void> {
    const session = this.requireSession(ownerId);
    RestoreJournalPhaseSchema.parse(phase);
    await this.db.transaction('rw', this.db.restoreJournal, async () => {
      const state = await this.assertOwner(session);
      if (state.phase !== phase) await this.db.restoreJournal.put({ ...state, phase });
      this.check();
    });
    this.check();
  }

  async checkpoint(ownerId: string, hash: string, receipt?: RestoreReceipt): Promise<void> {
    const session = this.requireSession(ownerId);
    await this.db.transaction('rw', [this.db.restoreJournal, this.db.restoreReceipts], async () => {
      await this.assertOwner(session);
      // Never silently overwrite/delete a malformed stored receipt.
      await this.readReceipt(session, hash);
      if (receipt) {
        const parsed = parseStoredReceipt({
          ...receipt,
          schemaVersion: receipt.schemaVersion ?? RESTORE_RECEIPT_SCHEMA_VERSION,
        });
        assertReceiptMatches(parsed, session, hash);
        await this.db.restoreReceipts.put(parsed);
      } else {
        await this.db.restoreReceipts.delete([ownerId, hash]);
      }
      this.check();
    });
    this.check();
  }

  async abandon(ownerId: string): Promise<void> {
    const session = this.requireSession(ownerId);
    const { restoreJournal, restoreReceipts, restoreObjects } = this.db;
    await this.db.transaction('rw', [restoreJournal, restoreReceipts, restoreObjects], async () => {
      const current = await this.load();
      if (!current) return; // Lost delete acknowledgement.
      if (current.state.ownerId !== ownerId || current.state.fence !== session.fence) {
        throw new Error('Restore owner changed');
      }
      await this.readReceipts(session);
      await restoreObjects.where('ownerId').equals(ownerId).modify({ ownerId: undefined });
      this.check();
      await restoreReceipts.where('ownerId').equals(ownerId).delete();
      this.check();
      await restoreJournal.bulkDelete([RESTORE_JOURNAL_KEY, RESTORE_JOURNAL_STATE_KEY]);
      this.check();
    });
    this.check();
  }
}
