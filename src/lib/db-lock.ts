import type { Prisma } from "@prisma/client";

/**
 * Serialise everyone who takes the same `key` until the current transaction
 * ends (commit or rollback releases it — there is nothing to unlock by hand).
 *
 * Postgres advisory locks are keyed by a number, so the text key is hashed;
 * two unrelated keys colliding would only make one wait for the other, never
 * corrupt anything. Use it for read-modify-write on a single row that several
 * requests may touch at once (an invoice series, a JSON AppSetting), where a
 * plain read-then-upsert would let the second writer silently undo the first.
 */
export async function advisoryLock(tx: Prisma.TransactionClient, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}
