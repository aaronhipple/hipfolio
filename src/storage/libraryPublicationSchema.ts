import * as z from 'zod/mini';

export const LibraryBankSchema = z.enum(['A', 'B']);
const counter = z.int().check(z.nonnegative());
const owner = z.string().check(z.minLength(1), z.maxLength(512));
const fence = z.string().check(z.minLength(1), z.maxLength(512));

export const LibraryControlSchema = z.strictObject({
  id: z.literal('library'),
  bank: LibraryBankSchema,
  revision: counter,
});

export const RestoreStageSchema = z
  .strictObject({
    id: z.literal('stage'),
    ownerId: owner,
    fence,
    baseRevision: counter,
    bank: LibraryBankSchema,
    version: counter,
    next: counter,
    total: counter,
  })
  .check(z.refine(({ next, total }) => next <= total));

export const RestoreCommitSchema = z.strictObject({
  ownerId: owner,
  fence,
  bank: LibraryBankSchema,
  revision: counter,
  missing: counter,
});

export type LibraryControl = z.infer<typeof LibraryControlSchema>;
export type RestoreStage = z.infer<typeof RestoreStageSchema>;
export type RestoreCommit = z.infer<typeof RestoreCommitSchema>;
