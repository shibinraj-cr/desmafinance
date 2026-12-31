/**
 * Turning a lead-form entry read from Meta's Graph API into the row the lead
 * sheet would have held, so the sheet ingest can take it unchanged: same
 * matching, same tab rules, same round-robin. Pure.
 */
import type { SheetRow } from "./crm-sheet-ingest";

export type GraphLead = {
  id: string;
  created_time: string;
  field_data?: { name?: unknown; values?: unknown }[];
  ad_id?: string;
  ad_name?: string;
  adset_name?: string;
  campaign_name?: string;
  platform?: string;
};

const PHONE_QUESTION = /whats ?app|phone|mobile/;

function answersOf(lead: GraphLead): [string, string][] {
  return (lead.field_data ?? []).flatMap((f): [string, string][] => {
    const name = typeof f.name === "string" ? f.name.replace(/_/g, " ").trim() : "";
    const value = Array.isArray(f.values) ? f.values.map((v) => String(v).trim()).filter(Boolean).join(", ") : "";
    return name && value ? [[name, value]] : [];
  });
}

/** Meta's testing tool fills every field with "<test lead: dummy data for …>". */
export function isTestLead(lead: GraphLead): boolean {
  return answersOf(lead).some(([, v]) => v.toLowerCase().startsWith("<test lead"));
}

export function toSheetRow(lead: GraphLead): SheetRow {
  const row: SheetRow = {
    // "l:" keeps it text, as in Meta's own export. See readMetaLeadId.
    id: `l:${lead.id}`,
    Date: lead.created_time,
    ...(lead.campaign_name ? { "Campaign Name": lead.campaign_name } : {}),
    ...(lead.adset_name ? { "Adset Name": lead.adset_name } : {}),
    ...(lead.ad_name ? { "Ad Name": lead.ad_name } : {}),
    ...(lead.platform ? { Platform: lead.platform } : {}),
  };
  const answers = answersOf(lead);
  const get = (k: string) => answers.find(([n]) => n.toLowerCase() === k)?.[1];
  const name = get("full name") ?? [get("first name"), get("last name")].filter(Boolean).join(" ");
  if (name) row["Full Name"] = name;
  const phone = get("phone number") ?? answers.find(([n]) => PHONE_QUESTION.test(n.toLowerCase()))?.[1];
  if (phone) row["Phone Number"] = phone;

  const taken = new Set(Object.keys(row).map((k) => k.toLowerCase()));
  for (const [k, v] of answers) {
    if (taken.has(k.toLowerCase())) continue;
    taken.add(k.toLowerCase());
    row[k] = v;
  }
  return row;
}

export type TabSample = { formId: string; campaign: string | null; tab: string };

/**
 * Which sheet tab an entry belongs to. The tab name is what the auto-assign
 * rules and the round-robin's exclusions go by, and it is learned from entries
 * the sheet also brought in: same form and campaign first, then same form. A
 * form the sheet never had goes under its campaign's name.
 *
 * `samples` newest first.
 */
export function tabFor(entry: { formId: string; formName: string | null; campaign: string | null }, samples: TabSample[]): string {
  const sameForm = samples.filter((s) => s.formId === entry.formId);
  return (
    sameForm.find((s) => s.campaign === entry.campaign)?.tab ??
    sameForm[0]?.tab ??
    entry.campaign ??
    entry.formName ??
    `Meta form ${entry.formId}`
  );
}
