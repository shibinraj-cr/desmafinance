import { prisma } from "./prisma";
import { emailKeyOf } from "./crm";

/**
 * Email consent, per ADDRESS: an address must not be emailed when any lead
 * holding it carries `emailOptedOutAt` — the email twin of the per-number
 * WhatsApp rule in wa/send-policy.ts (a person is their address here, and the
 * CRM keeps several leads per person by design).
 *
 * Today only the DESMA LEARN hand-off sets the stamp (src/lib/desma-learn/):
 * a learner who did not tick email, or withdrew it. Every sender that emails a
 * lead asks here first: bulk email, the lead page's Email, task-reminder email
 * and agreement invites.
 */

/** The match keys (lowercased, trimmed) of the given addresses that must not be emailed. */
export async function optedOutEmailKeys(emails: readonly (string | null | undefined)[]): Promise<Set<string>> {
  const keys = Array.from(new Set(emails.map((e) => emailKeyOf(e)).filter((k): k is string => !!k)));
  if (keys.length === 0) return new Set();
  const rows = await prisma.lead.findMany({
    where: { emailKey: { in: keys }, emailOptedOutAt: { not: null } },
    select: { emailKey: true, emailOptedOutAt: true },
  });
  // Filtered again here, not only in the query: the stamp is what decides.
  return new Set(rows.filter((r) => r.emailOptedOutAt && r.emailKey).map((r) => r.emailKey!));
}

/** Must this address not be emailed? */
export async function isEmailOptedOut(email: string | null | undefined): Promise<boolean> {
  const key = emailKeyOf(email);
  if (!key) return false;
  return (await optedOutEmailKeys([email])).has(key);
}

export const EMAIL_OPTED_OUT_MESSAGE = "This person asked not to be emailed. Contact them only by a channel they agreed to.";
