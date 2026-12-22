/**
 * DesGro Mobile (the Expo app) does not know the DESMA LEARN rules yet. It
 * dials `tel:` from the counsellor's own phone, and when POST /comms refuses a
 * WhatsApp (403 not_consented) it opens wa.me to the same number anyway. So,
 * until an app update honours them (DESMA_LEARN.md, "DesGro Mobile"), the API
 * leaves a DESMA LEARN lead's contact details out of what it sends the app:
 *
 *   - every number, when a learner is involved through the lead or its number
 *     (guards.ts, phoneInvolved): a call from the app is from a personal
 *     mobile, never one of DESMA's 140- or 1600-series numbers (TRAI), and a
 *     number on the screen is a wa.me away whatever the learner agreed to. A
 *     lead that only shares a learner's address keeps its numbers: they are
 *     not the learner's;
 *   - the address, unless email may be used.
 *
 * Without a number the app shows no Call or WhatsApp button for the lead (its
 * contactLead does nothing without one); replies from the app's own WhatsApp
 * thread still go through DesGro, which checks consent (wa/send.ts).
 *
 * The web is unaffected: it signs in with the session cookie and sends no
 * bearer token (src/lib/permissions.ts).
 */
import type { ContactRule } from "./guards";

/** A request from DesGro Mobile, which signs in with `Authorization: Bearer <token>`. */
export function isMobileAppRequest(req: Request): boolean {
  return /^Bearer\s/i.test(req.headers.get("authorization") ?? "");
}

type ContactFields = {
  phone?: string | null;
  phoneE164?: string | null;
  altPhone?: string | null;
  altPhoneE164?: string | null;
  email?: string | null;
};

const PHONE_FIELDS = ["phone", "phoneE164", "altPhone", "altPhoneE164"] as const;

/**
 * The row as the app may see it. `rule`: the DESMA LEARN rule for it
 * (guards.ts), or null when no learner is involved (then it is unchanged).
 */
export function forMobileApp<T extends ContactFields>(row: T, rule: ContactRule | null | undefined): T {
  if (!rule) return row;
  const out: ContactFields = { ...row };
  if (rule.phoneInvolved) for (const k of PHONE_FIELDS) if (k in out) out[k] = null;
  if ("email" in out && !rule.allowed.includes("email")) out.email = null;
  return out as T;
}
