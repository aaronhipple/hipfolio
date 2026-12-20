import Dexie, { type Table, type Transaction } from 'dexie';
import {
  type HipFolioDb,
  type LibraryTableName,
  type LibraryTables,
  libraryBank,
  readLibraryControl,
} from './db';
import { type LibraryControl, LibraryControlSchema } from './libraryPublicationSchema';

export type { LibraryTableName } from './db';

type LibraryMode = 'r' | 'rw';
interface LibraryContext {
  mode: LibraryMode;
  control: LibraryControl;
  tables: LibraryTables;
  names: ReadonlySet<LibraryTableName>;
  extras: ReadonlySet<string>;
}

const contexts = new WeakMap<Transaction, LibraryContext>();

/**
 * Pin one generation for the entire operation. Both physical banks are in
 * scope since the active bank is not known until control is read. Dexie
 * liveQuery observes actual reads, so staging in the inactive bank is silent.
 * Only use IndexedDB work in the callback (not OPFS, network, or worker calls).
 */
export async function withLibrary<T, Name extends LibraryTableName>(
  db: HipFolioDb,
  mode: LibraryMode,
  names: readonly Name[],
  callback: (tables: Pick<LibraryTables, Name>, control: Readonly<LibraryControl>) => Promise<T>,
  extras: readonly Table[] = [],
): Promise<T> {
  const current = Dexie.currentTransaction;
  if (current?.db === db) {
    const context = contexts.get(current);
    if (
      !context ||
      (mode === 'rw' && context.mode !== 'rw') ||
      names.some((name) => !context.names.has(name)) ||
      extras.some((table) => !context.extras.has(table.name))
    ) {
      throw new Error('Library operation is outside the active transaction scope');
    }
    return await callback(context.tables, context.control);
  }

  const bankA = libraryBank(db, 'A');
  const bankB = libraryBank(db, 'B');
  return await db.transaction(
    mode,
    [db.libraryControl, ...names.flatMap((name) => [bankA[name], bankB[name]]), ...extras],
    async (transaction) => {
      const control = Object.freeze(await readLibraryControl(db));
      const tables = control.bank === 'A' ? bankA : bankB;
      contexts.set(transaction, {
        mode,
        control,
        tables,
        names: new Set<LibraryTableName>(names),
        extras: new Set(extras.map((table) => table.name)),
      });
      try {
        const result = await callback(tables, control);
        if (mode === 'rw') {
          await db.libraryControl.put(
            LibraryControlSchema.parse({ ...control, revision: control.revision + 1 }),
          );
        }
        return result;
      } finally {
        contexts.delete(transaction);
      }
    },
  );
}
