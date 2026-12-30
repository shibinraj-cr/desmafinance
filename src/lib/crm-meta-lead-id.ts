/**
 * Meta's own id for a lead-form entry, kept beside the lead it landed on.
 *
 * It is the one thing that ties a CRM lead back to the exact form entry in Meta.
 * One lead can hold several: each time a candidate enquires again, Meta issues a
 * new id. This file only stores them; nothing is sent to Meta.
 */
import type { Prisma } from "@prisma/client";
import { META_LEAD_ID_PROBLEM_KEY, setSetting } from "./app-settings";
import { phoneMatchKeys } from "./crm";
import { logger } from "./logger";
import { prisma } from "./prisma";

/** Sheet columns that can hold the id, lower-cased. "id" is what Meta's own export calls it. */
const ID_COLUMNS = ["id", "lead_id", "lead id", "leadgen_id", "leadgen id", "meta lead id", "meta_lead_id"];

export type MetaLeadIdCell = {
  id: string | null;
  /** The cell held a number: Sheets has already rounded it, so it can't be trusted. */
  wasNumber: boolean;
};

/**
 * The Meta lead id in one sheet row. Only TEXT cells count, as "l:1234…" (Meta's
 * export) or bare digits. The ids run to 17 digits and Sheets keeps 15, so a
 * number cell would silently point at somebody else's lead.
 */
export function readMetaLeadId(row: Record<string, unknown>): MetaLeadIdCell {
  let wasNumber = false;
  for (const key of Object.keys(row)) {
    if (!ID_COLUMNS.includes(key.trim().toLowerCase())) continue;
    const v = row[key];
    if (typeof v === "number") {
      if (v >= 1e14) wasNumber = true;
      continue;
    }
    if (typeof v !== "string") continue;
    const m = /^(?:l:)?(\d{15,17})$/.exec(v.trim());
    if (m) return { id: m[1], wasNumber: false };
  }
  return { id: null, wasNumber };
}

export type MetaLeadIdRow = {
  metaLeadId: string | null;
  externalKey: string;
  emailKey: string | null;
  phoneE164: string | null;
  createdAt: Date | null;
};

/**
 * Tie each row's Meta id to the lead the ingest put it on: the lead made from
 * that very row, else the oldest lead with the same email, else the same phone —
 * the order the ingest itself uses to fold a repeat enquiry.
 *
 * Runs after the leads are saved and never throws: a failure here must not fail
 * the batch, or the sheet would stop sending leads. A re-sent row links again
 * harmlessly, and an id already stored keeps its first lead.
 */
export async function linkMetaLeadIds(rows: MetaLeadIdRow[], campaign: string): Promise<number> {
  const withId = rows.filter((r): r is MetaLeadIdRow & { metaLeadId: string } => !!r.metaLeadId);
  if (withId.length === 0) return 0;
  try {
    const emails = withId.flatMap((r) => (r.emailKey ? [r.emailKey] : []));
    const phones = withId.flatMap((r) => (r.phoneE164 ? [r.phoneE164] : []));
    const or: Prisma.LeadWhereInput[] = [{ externalKey: { in: withId.map((r) => r.externalKey) } }];
    if (emails.length) or.push({ emailKey: { in: emails } });
    if (phones.length) or.push({ phoneE164: { in: phones } }, { altPhoneE164: { in: phones } });
    const leads = await prisma.lead.findMany({
      where: { OR: or },
      select: { id: true, externalKey: true, emailKey: true, phoneE164: true, altPhoneE164: true },
      orderBy: { createdAt: "asc" },
    });

    const byKey = new Map<string, string>();
    const byEmail = new Map<string, string>();
    const byPhone = new Map<string, string>();
    for (const l of leads) {
      if (l.externalKey) byKey.set(l.externalKey, l.id);
      if (l.emailKey && !byEmail.has(l.emailKey)) byEmail.set(l.emailKey, l.id);
      for (const p of phoneMatchKeys(l.phoneE164, l.altPhoneE164)) if (!byPhone.has(p)) byPhone.set(p, l.id);
    }

    const data = withId.flatMap((r) => {
      const leadId =
        byKey.get(r.externalKey) ??
        (r.emailKey ? byEmail.get(r.emailKey) : undefined) ??
        (r.phoneE164 ? byPhone.get(r.phoneE164) : undefined);
      return leadId ? [{ metaLeadId: r.metaLeadId, leadId, submittedAt: r.createdAt, campaign }] : [];
    });
    if (data.length === 0) return 0;
    return (await prisma.metaLeadLink.createMany({ data, skipDuplicates: true })).count;
  } catch (e) {
    logger.error("meta_lead_id_link_failed", { rows: withId.length, error: e instanceof Error ? e.message : String(e) });
    return 0;
  }
}

/** Remember that a sheet sent ids as numbers, so the settings card can say how to fix it. Never throws. */
export async function noteNumericMetaLeadIds(rows: number, campaign: string): Promise<void> {
  if (rows === 0) return;
  try {
    await setSetting(META_LEAD_ID_PROBLEM_KEY, JSON.stringify({ at: new Date().toISOString(), rows, campaign }));
  } catch (e) {
    logger.error("meta_lead_id_note_failed", { error: e instanceof Error ? e.message : String(e) });
  }
}
