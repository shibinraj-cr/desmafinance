/**
 * The two writes of the WhatsApp details auto-ask that must merge in the
 * database, not in memory.
 *
 * Two of her messages are often handled at the same moment (one webhook each),
 * and a counsellor may confirm or dismiss a detail while that happens. Reading
 * a JSON column, changing it and writing it back would let the slower writer
 * drop the faster one's fields. These updates merge per key in one SQL
 * statement instead, so concurrent writers to different fields never clobber
 * each other (the same field: the later write wins, which is what it should).
 *
 * Kept apart from crm-wa-chase-data.ts so the engine's tests can stand in for
 * them; the SQL itself is checked against a real Postgres.
 */
import { prisma } from "./prisma";
import type { ChaseField, ChaseFieldRecords } from "./crm-wa-chase";

export type ChasePatch = {
  /** Per field, the record to store in `provenance` (replaces that field's record). */
  provenance?: ChaseFieldRecords;
  /** Per field, the record to store in `suggestions`. */
  suggestions?: ChaseFieldRecords;
  /** Fields whose suggestion is removed (it was written on the lead instead). */
  dropSuggestions?: ChaseField[];
  /** Added to `filledFields`, keeping order and skipping ones already there. */
  addFilled?: string[];
};

export function isEmptyPatch(p: ChasePatch): boolean {
  return (
    !Object.keys(p.provenance ?? {}).length &&
    !Object.keys(p.suggestions ?? {}).length &&
    !(p.dropSuggestions ?? []).length &&
    !(p.addFilled ?? []).length
  );
}

/** Merge per-field records into a chase row atomically. */
export async function patchChaseRecords(chaseId: string, patch: ChasePatch): Promise<void> {
  if (isEmptyPatch(patch)) return;
  const prov = JSON.stringify(patch.provenance ?? {});
  const sugg = JSON.stringify(patch.suggestions ?? {});
  const drop: string[] = patch.dropSuggestions ?? [];
  const add: string[] = patch.addFilled ?? [];
  await prisma.$executeRaw`
    UPDATE "WaDetailsChase" SET
      "provenance" =
        (CASE WHEN jsonb_typeof("provenance") = 'object' THEN "provenance" ELSE '{}'::jsonb END) || ${prov}::jsonb,
      "suggestions" =
        ((CASE WHEN jsonb_typeof("suggestions") = 'object' THEN "suggestions" ELSE '{}'::jsonb END) - ${drop}::text[])
        || ${sugg}::jsonb,
      "filledFields" = ARRAY(
        SELECT t.f FROM unnest("filledFields" || ${add}::text[]) WITH ORDINALITY AS t(f, n)
        GROUP BY t.f ORDER BY MIN(t.n)
      ),
      "updatedAt" = NOW()
    WHERE "id" = ${chaseId}`;
}

/**
 * Set one key of `Lead.extra` only when it is absent, without rewriting the
 * rest: an import or a counsellor may change another key at the same moment.
 * False when the key was already there (or the lead is gone). A lead whose
 * `extra` is not an object is left alone.
 */
export async function setLeadExtraIfAbsent(leadId: string, key: string, value: string): Promise<boolean> {
  const n = await prisma.$executeRaw`
    UPDATE "Lead" SET
      "extra" = COALESCE("extra", '{}'::jsonb) || jsonb_build_object(${key}::text, ${value}::text),
      "updatedAt" = NOW()
    WHERE "id" = ${leadId}
      AND ("extra" IS NULL OR jsonb_typeof("extra") = 'object')
      AND (COALESCE("extra", '{}'::jsonb) -> ${key}::text) IS NULL`;
  return n > 0;
}
