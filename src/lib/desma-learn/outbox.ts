/**
 * DesGro → DESMA LEARN: telling the app that a learner withdrew through us (a
 * WhatsApp STOP, or a counsellor's "Stop contact"), so its record and the
 * learner's Me › Privacy page show it (CRM-HANDOFF.md, "Inbound: a withdrawal
 * from the CRM").
 *
 * A small outbox, like DESMA LEARN's own: the withdrawal is written in the same
 * transaction that stops contact here, then POSTed signed by
 * /api/cron/desma-learn every five minutes (and once at once, for a
 * counsellor's stop). Contact has already stopped in DesGro by then; this only
 * brings the app's record into step, so a slow or failed call never lets a
 * message through.
 *
 *   - The exact body is stored and resent byte for byte under the same
 *     Idempotency-Key, which DESMA LEARN requires (another body under a used key
 *     is a 409).
 *   - Any 2xx is delivered. Anything else waits 1 minute, then 2, 4, 8 … up to
 *     every 6 hours, and is never given up on (a withdrawal must arrive in the
 *     end, the same rule DESMA LEARN keeps for its own). From 17 tries it counts
 *     as stuck, and the cron says so.
 *   - No redirect is followed (it could take the body elsewhere), and an answer
 *     is waited for at most 10 seconds.
 *   - Off unless DESMA_LEARN_BASE_URL and DESMA_LEARN_CRM_SECRET are set:
 *     withdrawals then wait in the outbox until they are.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logger } from "../logger";
import { safeError } from "./log";
import { withdrawalTarget, type WithdrawalTarget } from "./config";
import { IDEMPOTENCY_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, signatureHeaderFor, unixSeconds } from "./signing";
import type { Channel } from "./events";

export const WITHDRAWAL_REASONS = ["whatsapp-stop", "counsellor-request"] as const;
export type WithdrawalReason = (typeof WITHDRAWAL_REASONS)[number];

export const STUCK_AFTER_ATTEMPTS = 17;
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 6 * 60 * 60_000;
const LEASE_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;
const BATCH = 25;
const USER_AGENT = "desgro-crm/1 (DESMA)";

/** How long to wait after the `attempts`-th failed try: 1 min, 2, 4 … capped at 6 hours. */
export function retryDelayMs(attempts: number): number {
  const n = Math.max(1, attempts);
  // 2^(n-1) overflows nothing until n is large; cap the exponent first.
  return Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(n - 1, 30));
}

/** The JSON body DESMA LEARN expects. Never holds a contact detail. */
export function withdrawalBody(input: { learnerId: string; channels: readonly Channel[] | "all"; reason: WithdrawalReason; requestedAt: Date }): string {
  return JSON.stringify({
    learnerId: input.learnerId,
    channels: input.channels === "all" ? "all" : [...input.channels],
    reason: input.reason,
    requestedAt: input.requestedAt.toISOString(),
  });
}

/** A fresh key: 8 to 200 visible ASCII characters, as the app requires. */
export function newWithdrawalKey(): string {
  return `desgro-withdrawal:${randomUUID()}`;
}

/** Queue one withdrawal, inside the caller's transaction. */
export async function enqueueWithdrawal(
  tx: Prisma.TransactionClient,
  input: {
    learnerId: string;
    leadId: string | null;
    channels: readonly Channel[] | "all";
    reason: WithdrawalReason;
    requestedById: string | null;
    /** When it is queued: due from then. */
    now: Date;
    /** When the stop was made, when not `now` (stop.ts, stopTimeOf). */
    requestedAt?: Date;
  },
): Promise<{ id: string; idempotencyKey: string }> {
  const idempotencyKey = newWithdrawalKey();
  const requestedAt = input.requestedAt ?? input.now;
  const row = await tx.desmaLearnWithdrawal.create({
    data: {
      idempotencyKey,
      learnerId: input.learnerId,
      leadId: input.leadId,
      channels: input.channels === "all" ? ["all"] : [...input.channels],
      reason: input.reason,
      requestedAt,
      requestedById: input.requestedById,
      body: withdrawalBody({ learnerId: input.learnerId, channels: input.channels, reason: input.reason, requestedAt }),
      nextAttemptAt: input.now,
    },
    select: { id: true, idempotencyKey: true },
  });
  return row;
}

export type AttemptResult = "sent" | "retry" | "busy" | "off";

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function readResult(text: string): { duplicate: boolean; withdrawn: string[] } | null {
  try {
    const v = JSON.parse(text) as { duplicate?: unknown; withdrawn?: unknown };
    return {
      duplicate: v.duplicate === true,
      withdrawn: Array.isArray(v.withdrawn) ? v.withdrawn.filter((c): c is string => typeof c === "string").slice(0, 3) : [],
    };
  } catch {
    return null;
  }
}

/** A clock: the real one, or a test's. */
export type Clock = () => Date;
const realClock: Clock = () => new Date();
/** Tests pin time by passing `now` alone; it then stands for the clock too. */
const clockFrom = (opts: { now?: Date; clock?: Clock }): Clock => opts.clock ?? (opts.now ? () => opts.now! : realClock);

/**
 * One try at one withdrawal. Claimed first with a conditional update, so the
 * inline try and a cron run can never both send it; the claim holds the row
 * for five minutes in case this instance dies mid-call.
 *
 * `dueBy` (default: now) only picks whether the row is due. The claim's lease,
 * the signed timestamp and the backoff are read from the clock at the moment
 * each happens, so a row tried late in a slow batch is never signed with the
 * batch's start time (DESMA LEARN refuses a timestamp over 300 s old).
 */
export async function attemptWithdrawal(
  id: string,
  opts: { now?: Date; dueBy?: Date; clock?: Clock; target?: WithdrawalTarget | null; fetchImpl?: FetchLike } = {},
): Promise<AttemptResult> {
  const target = opts.target === undefined ? withdrawalTarget() : opts.target;
  if (!target) return "off";
  const clock = clockFrom(opts);
  const dueBy = opts.dueBy ?? opts.now ?? clock();
  const claimedAt = clock();
  const claim = await prisma.desmaLearnWithdrawal.updateMany({
    where: { id, status: "pending", nextAttemptAt: { lte: dueBy } },
    data: { attempts: { increment: 1 }, lastAttemptAt: claimedAt, nextAttemptAt: new Date(claimedAt.getTime() + LEASE_MS) },
  });
  if (claim.count !== 1) return "busy";
  const row = await prisma.desmaLearnWithdrawal.findUnique({
    where: { id },
    select: { id: true, idempotencyKey: true, body: true, attempts: true },
  });
  if (!row) return "busy";

  // Signed just before the call goes out.
  const timestamp = unixSeconds(clock());
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  let status: number | null = null;
  let error: string | null = null;
  let resultText = "";
  try {
    const res = await fetchImpl(target.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "user-agent": USER_AGENT,
        [TIMESTAMP_HEADER]: String(timestamp),
        [IDEMPOTENCY_HEADER]: row.idempotencyKey,
        [SIGNATURE_HEADER]: signatureHeaderFor(target.secrets, timestamp, row.idempotencyKey, row.body),
      },
      body: row.body,
    });
    status = res.status;
    if (status >= 200 && status < 300) resultText = (await res.text().catch(() => "")).slice(0, 2000);
  } catch (e) {
    error = e instanceof Error ? e.name || "Error" : "Error";
  }

  const answeredAt = clock();
  if (status !== null && status >= 200 && status < 300) {
    const result = readResult(resultText);
    await prisma.desmaLearnWithdrawal.update({
      where: { id: row.id },
      data: {
        status: "sent",
        sentAt: answeredAt,
        lastError: null,
        result: result ? (result as unknown as Prisma.InputJsonValue) : undefined,
      },
    });
    return "sent";
  }

  // An HTTP status or an error name only, never a body.
  const lastError = status !== null ? `HTTP ${status}` : (error ?? "Error");
  await prisma.desmaLearnWithdrawal.update({
    where: { id: row.id },
    data: { lastError, nextAttemptAt: new Date(answeredAt.getTime() + retryDelayMs(row.attempts)) },
  });
  logger.warn("desma_learn_withdrawal_failed", { withdrawalId: row.id, attempts: row.attempts, error: lastError });
  return "retry";
}

export type DrainSummary = {
  configured: boolean;
  sent: number;
  retrying: number;
  busy: number;
  /** Still waiting to be sent (due or not). */
  waiting: number;
  /** Waiting, and tried 17 times or more: someone should look. */
  stuck: number;
};

/**
 * Send every withdrawal due at the start of the run, oldest first. Never
 * throws on one row's failure. Each try reads the clock for itself (see
 * attemptWithdrawal).
 */
export async function sendDueWithdrawals(
  opts: { now?: Date; clock?: Clock; target?: WithdrawalTarget | null; fetchImpl?: FetchLike; limit?: number } = {},
): Promise<DrainSummary> {
  const clock = clockFrom(opts);
  const now = opts.now ?? clock();
  const target = opts.target === undefined ? withdrawalTarget() : opts.target;
  const summary: DrainSummary = { configured: !!target, sent: 0, retrying: 0, busy: 0, waiting: 0, stuck: 0 };
  if (target) {
    const due = await prisma.desmaLearnWithdrawal.findMany({
      where: { status: "pending", nextAttemptAt: { lte: now } },
      orderBy: { createdAt: "asc" },
      take: opts.limit ?? BATCH,
      select: { id: true },
    });
    for (const { id } of due) {
      try {
        const r = await attemptWithdrawal(id, { dueBy: now, clock, target, fetchImpl: opts.fetchImpl });
        if (r === "sent") summary.sent++;
        else if (r === "retry") summary.retrying++;
        else summary.busy++;
      } catch (e) {
        summary.retrying++;
        logger.error("desma_learn_withdrawal_error", { withdrawalId: id, ...safeError(e) });
      }
    }
  }
  const [waiting, stuck] = await Promise.all([
    prisma.desmaLearnWithdrawal.count({ where: { status: "pending" } }),
    prisma.desmaLearnWithdrawal.count({ where: { status: "pending", attempts: { gte: STUCK_AFTER_ATTEMPTS } } }),
  ]);
  summary.waiting = waiting;
  summary.stuck = stuck;
  if (stuck > 0) logger.warn("desma_learn_withdrawals_stuck", { stuck });
  if (!target && waiting > 0) logger.warn("desma_learn_withdrawals_waiting_unconfigured", { waiting });
  return summary;
}
