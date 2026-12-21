import { prisma } from "./prisma";
import { emailKeyOf } from "./crm";
import { desmaLearnEmailBarred } from "./desma-learn/guards";

/**
 * Email consent, per ADDRESS: an address must not be emailed when any lead
 * holding it carries `emailOptedOutAt` — the email twin of the per-number
 * WhatsApp rule in wa/send-policy.ts (a person is their address here, and the
 * CRM keeps several leads per person by design) — or when a DESMA LEARN
 * learner's consent does not allow it on that address (desma-learn/guards.ts).
 * The second covers an address with no stamp, such as a learner's address
 * typed onto a lead by hand.
 *
 * Today only the DESMA LEARN hand-off sets the stamp (src/lib/desma-learn/):
 * on the lead it made for a learner who did not tick email, or on any linked
 * lead once the learner withdrew email. Every sender that emails a
 * lead asks here first: bulk email, the lead page's Email, task-reminder email
 * and agreement invites.
 */

/**
 * The match keys (lowercased, trimmed) of the given addresses that must not be
 * emailed. `purpose` "marketing" (a mass send: bulk email) also leaves out
 * every DESMA LEARN learner whose consent does not name marketing.
 */
export async function optedOutEmailKeys(
  emails: readonly (string | null | undefined)[],
  purpose: "service" | "marketing" = "service",
): Promise<Set<string>> {
  const keys = Array.from(new Set(emails.map((e) => emailKeyOf(e)).filter((k): k is string => !!k)));
  if (keys.length === 0) return new Set();
  const [rows, barred] = await Promise.all([
    prisma.lead.findMany({
      where: { emailKey: { in: keys }, emailOptedOutAt: { not: null } },
      select: { emailKey: true, emailOptedOutAt: true },
    }),
    desmaLearnEmailBarred(keys, purpose),
  ]);
  // Filtered again here, not only in the query: the stamp is what decides.
  const out = new Set(rows.filter((r) => r.emailOptedOutAt && r.emailKey).map((r) => r.emailKey!));
  barred.forEach((k) => out.add(k));
  return out;
}

/** Must this address not be emailed? */
export async function isEmailOptedOut(email: string | null | undefined): Promise<boolean> {
  const key = emailKeyOf(email);
  if (!key) return false;
  return (await optedOutEmailKeys([email])).has(key);
}

/** Said wherever an email is refused. Only DESMA LEARN sets the stamp today, so it says so. */
export const EMAIL_OPTED_OUT_MESSAGE =
  "Not emailed: this address belongs to a DESMA LEARN learner who has not agreed to email, or withdrew it. Contact them only by a channel they agreed to.";
