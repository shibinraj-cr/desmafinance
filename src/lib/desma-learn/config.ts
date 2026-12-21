/**
 * The DESMA LEARN hand-off's settings. Environment only, never AppSetting: the
 * secret is shared with another server and belongs in the two servers' settings
 * alone (CRM-HANDOFF.md, "Settings").
 *
 *   DESMA_LEARN_CRM_SECRET       the shared secret (DESMA LEARN's DESMA_CRM_SECRET),
 *                                at least 32 characters. Unset or too short: the
 *                                inbound endpoint answers 404 and nothing is sent.
 *   DESMA_LEARN_CRM_SECRET_NEXT  optional, only while the secret is being changed:
 *                                calls signed with either secret are accepted, and
 *                                DesGro's own calls carry both signatures.
 *   DESMA_LEARN_BASE_URL         DESMA LEARN's origin (https), for the outbound
 *                                withdrawal call. Unset: withdrawals wait in the
 *                                outbox until it is set.
 *
 * Fail closed throughout: a missing, short or unusable value turns the feature
 * off rather than half on.
 */

export const MIN_SECRET_LENGTH = 32;
export const WITHDRAWAL_PATH = "/api/crm/inbound/withdrawal";

/** The settings read here; `process.env` in the app, a plain object in tests. */
type Env = Readonly<Record<string, string | undefined>>;

function secretFrom(raw: string | undefined): string | null {
  const s = raw?.trim() ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

/**
 * The secrets an inbound call may be signed with, the current one first. Null
 * when DESMA_LEARN_CRM_SECRET is unset or too short: the endpoint is off. The
 * "next" secret alone never switches anything on.
 */
export function desmaLearnSecrets(env: Env = process.env): string[] | null {
  const current = secretFrom(env.DESMA_LEARN_CRM_SECRET);
  if (!current) return null;
  const next = secretFrom(env.DESMA_LEARN_CRM_SECRET_NEXT);
  return next && next !== current ? [current, next] : [current];
}

/** Why the configured secret is not used, for an operator's log line (never the value). */
export function desmaLearnSecretProblem(env: Env = process.env): string | null {
  const raw = env.DESMA_LEARN_CRM_SECRET?.trim() ?? "";
  if (!raw) return "DESMA_LEARN_CRM_SECRET is not set";
  if (raw.length < MIN_SECRET_LENGTH) return `DESMA_LEARN_CRM_SECRET is shorter than ${MIN_SECRET_LENGTH} characters`;
  return null;
}

/**
 * DESMA LEARN's withdrawal URL from its origin: https, or http for a local
 * address only (the e2e mock), with no user name or password in it. Null when
 * the value is not a usable URL.
 */
export function withdrawalUrlFrom(base: string | undefined): string | null {
  const raw = base?.trim() ?? "";
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${WITHDRAWAL_PATH}`;
}

export type WithdrawalTarget = { url: string; secrets: string[] };

/** Where outbound withdrawals go, and the secrets they are signed with. Null: off. */
export function withdrawalTarget(env: Env = process.env): WithdrawalTarget | null {
  const secrets = desmaLearnSecrets(env);
  const url = withdrawalUrlFrom(env.DESMA_LEARN_BASE_URL);
  return secrets && url ? { url, secrets } : null;
}
