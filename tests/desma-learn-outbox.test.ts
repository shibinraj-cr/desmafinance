/**
 * DesGro → DESMA LEARN withdrawals: the outbox and its cron. The database is in
 * memory; DESMA LEARN is a fetch spy that answers whatever a test needs. The
 * signature it receives is checked with the same verifier the inbound endpoint
 * uses (and the exact bytes against DESMA LEARN's own vector in
 * desma-learn-signing.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => {
  const { createDesmaLearnDb } = await import("./helpers/desma-learn-db");
  return { prisma: createDesmaLearnDb() };
});

import { prisma } from "@/lib/prisma";
import {
  STUCK_AFTER_ATTEMPTS,
  attemptWithdrawal,
  enqueueWithdrawal,
  retryDelayMs,
  sendDueWithdrawals,
} from "@/lib/desma-learn/outbox";
import { verifySignature } from "@/lib/desma-learn/signing";
import { GET as cron } from "@/app/api/cron/desma-learn/route";
import { rows, type FakeDb } from "./helpers/desma-learn-db";
import { LEARNER, SECRET } from "./helpers/desma-learn-events";

const db = prisma as unknown as FakeDb;
const URL_ = "https://learn.example.com/api/crm/inbound/withdrawal";
const target = { url: URL_, secrets: [SECRET] };
const T0 = new Date("2026-12-21T10:05:00.000Z");
const MIN = 60_000;

type Call = { url: string; init: RequestInit };
function fakeApp(answers: Array<number | Error>) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    if (next instanceof Error) throw next;
    return new Response(next < 300 ? JSON.stringify({ ok: true, duplicate: false, withdrawn: ["whatsapp"] }) : "{}", { status: next });
  });
  return { impl, calls };
}

async function queue(channels: ("whatsapp" | "call" | "email")[] | "all" = ["whatsapp"], now = T0) {
  return enqueueWithdrawal(prisma as never, {
    learnerId: LEARNER,
    leadId: "lead-1",
    channels,
    reason: "whatsapp-stop",
    requestedById: null,
    now,
  });
}
const row = (id: string) => rows(db, "desmaLearnWithdrawal").find((r) => r.id === id)!;
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

beforeEach(() => {
  db._reset();
  db.seed("desmaLearnLearner", { id: LEARNER, channels: ["email"] });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CRON_SECRET;
  delete process.env.DESMA_LEARN_CRM_SECRET;
  delete process.env.DESMA_LEARN_BASE_URL;
});

describe("sending a withdrawal", () => {
  it("POSTs the stored body to DESMA LEARN, signed, under its own key, and marks it sent", async () => {
    const { id, idempotencyKey } = await queue();
    const app = fakeApp([200]);
    expect(await attemptWithdrawal(id, { now: T0, target, fetchImpl: app.impl })).toBe("sent");

    const [{ url, init }] = app.calls;
    expect(url).toBe(URL_);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.body).toBe('{"learnerId":"0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9","channels":["whatsapp"],"reason":"whatsapp-stop","requestedAt":"2026-12-21T10:05:00.000Z"}');
    expect(header(init, "idempotency-key")).toBe(idempotencyKey);
    expect(idempotencyKey).toMatch(/^[\x21-\x7e]{8,200}$/);
    expect(header(init, "content-type")).toBe("application/json");
    expect(header(init, "user-agent")).toContain("DESMA");
    // DESMA LEARN's check passes on what was sent.
    const check = verifySignature({
      secrets: [SECRET],
      rawBody: String(init.body),
      idempotencyKey: header(init, "idempotency-key"),
      timestampHeader: header(init, "x-desma-timestamp"),
      signatureHeader: header(init, "x-desma-signature"),
      now: T0,
    });
    expect(check.ok).toBe(true);

    expect(row(id)).toMatchObject({ status: "sent", attempts: 1, lastError: null, result: { duplicate: false, withdrawn: ["whatsapp"] } });
    expect(row(id).sentAt).toBeInstanceOf(Date);
  });

  it("sends 'all' as the string DESMA LEARN expects", async () => {
    const { id } = await queue("all");
    const app = fakeApp([200]);
    await attemptWithdrawal(id, { now: T0, target, fetchImpl: app.impl });
    expect(JSON.parse(String(app.calls[0].init.body)).channels).toBe("all");
    expect(row(id).channels).toEqual(["all"]);
  });

  it("signs with both secrets while the secret is being changed", async () => {
    const { id } = await queue();
    const app = fakeApp([200]);
    const next = "desma-learn-next-secret-abcdefabcdefabcdef0123";
    await attemptWithdrawal(id, { now: T0, target: { url: URL_, secrets: [SECRET, next] }, fetchImpl: app.impl });
    const sig = header(app.calls[0].init, "x-desma-signature");
    expect(sig.split(",")).toHaveLength(2);
    for (const secret of [SECRET, next]) {
      const ok = verifySignature({
        secrets: [secret],
        rawBody: String(app.calls[0].init.body),
        idempotencyKey: header(app.calls[0].init, "idempotency-key"),
        timestampHeader: header(app.calls[0].init, "x-desma-timestamp"),
        signatureHeader: sig,
        now: T0,
      });
      expect(ok.ok).toBe(true);
    }
  });

  it("is off, and leaves the withdrawal waiting, until DESMA LEARN's address and the secret are set", async () => {
    const { id } = await queue();
    const app = fakeApp([200]);
    expect(await attemptWithdrawal(id, { now: T0, fetchImpl: app.impl })).toBe("off");
    process.env.DESMA_LEARN_BASE_URL = "https://learn.example.com";
    expect(await attemptWithdrawal(id, { now: T0, fetchImpl: app.impl })).toBe("off");
    expect(app.impl).not.toHaveBeenCalled();
    expect(row(id)).toMatchObject({ status: "pending", attempts: 0 });
    process.env.DESMA_LEARN_CRM_SECRET = SECRET;
    expect(await attemptWithdrawal(id, { now: T0, fetchImpl: app.impl })).toBe("sent");
    expect(app.calls[0].url).toBe(URL_);
  });

  it("never sends one withdrawal twice at once: a second try while one is in flight is busy", async () => {
    const { id } = await queue();
    const app = fakeApp([200]);
    let second: string | null = null;
    app.impl.mockImplementationOnce(async () => {
      second = await attemptWithdrawal(id, { now: T0, target, fetchImpl: app.impl });
      return new Response("{}", { status: 200 });
    });
    expect(await attemptWithdrawal(id, { now: T0, target, fetchImpl: app.impl })).toBe("sent");
    expect(second).toBe("busy");
    expect(app.impl).toHaveBeenCalledTimes(1);
    // And a sent one is never sent again.
    expect(await attemptWithdrawal(id, { now: new Date(T0.getTime() + 600 * MIN), target, fetchImpl: app.impl })).toBe("busy");
  });
});

describe("retries and backoff", () => {
  it("waits 1 minute, then 2, 4, 8 … and never more than 6 hours", () => {
    expect([1, 2, 3, 4, 5].map(retryDelayMs)).toEqual([1, 2, 4, 8, 16].map((m) => m * MIN));
    expect(retryDelayMs(9)).toBe(256 * MIN);
    expect(retryDelayMs(10)).toBe(6 * 60 * MIN);
    expect(retryDelayMs(500)).toBe(6 * 60 * MIN);
    expect(retryDelayMs(0)).toBe(MIN);
  });

  it("retries a failed call with the same key and body, on that schedule, until it is delivered", async () => {
    const { id, idempotencyKey } = await queue();
    const app = fakeApp([500, 503, new TypeError("fetch failed"), 429, 200]);
    let now = T0;
    const outcomes: string[] = [];
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      // Not yet due: nothing is sent.
      if (i > 0) {
        const early = await sendDueWithdrawals({ now: new Date(now.getTime() - 1), target, fetchImpl: app.impl });
        expect(early).toMatchObject({ sent: 0, retrying: 0 });
      }
      const summary = await sendDueWithdrawals({ now, target, fetchImpl: app.impl });
      outcomes.push(summary.sent ? "sent" : "retry");
      if (!summary.sent) {
        const next = row(id).nextAttemptAt as Date;
        delays.push((next.getTime() - now.getTime()) / MIN);
        now = next;
      }
    }
    expect(outcomes).toEqual(["retry", "retry", "retry", "retry", "sent"]);
    expect(delays).toEqual([1, 2, 4, 8]);
    expect(app.calls).toHaveLength(5);
    expect(new Set(app.calls.map((c) => header(c.init, "idempotency-key")))).toEqual(new Set([idempotencyKey]));
    expect(new Set(app.calls.map((c) => String(c.init.body))).size).toBe(1);
    // A fresh timestamp (and so a fresh signature) on each try, inside DESMA LEARN's window.
    expect(new Set(app.calls.map((c) => header(c.init, "x-desma-timestamp"))).size).toBe(5);
    expect(row(id)).toMatchObject({ status: "sent", attempts: 5 });
  });

  it("records only the status or the error's name, never a body", async () => {
    const { id } = await queue();
    await attemptWithdrawal(id, { now: T0, target, fetchImpl: fakeApp([401]).impl });
    expect(row(id).lastError).toBe("HTTP 401");
    const later = new Date(T0.getTime() + 2 * MIN);
    await attemptWithdrawal(id, { now: later, target, fetchImpl: fakeApp([new TypeError("connect ECONNREFUSED 10.0.0.1")]).impl });
    expect(row(id).lastError).toBe("TypeError");
  });

  it("never gives up, and reports a withdrawal stuck after 17 tries", async () => {
    const { id } = await queue();
    const app = fakeApp([500]);
    let now = T0;
    let summary = await sendDueWithdrawals({ now, target, fetchImpl: app.impl });
    for (let i = 1; i < STUCK_AFTER_ATTEMPTS + 2; i++) {
      now = row(id).nextAttemptAt as Date;
      summary = await sendDueWithdrawals({ now, target, fetchImpl: app.impl });
    }
    expect(row(id)).toMatchObject({ status: "pending", attempts: STUCK_AFTER_ATTEMPTS + 2 });
    expect(summary).toMatchObject({ configured: true, retrying: 1, waiting: 1, stuck: 1 });
    // Still tried at the 6-hour cap.
    expect((row(id).nextAttemptAt as Date).getTime() - now.getTime()).toBe(6 * 60 * MIN);
  });

  it("a crashed try holds the row for five minutes only, then it is retried", async () => {
    const { id } = await queue();
    const crash = vi.fn(async () => {
      throw new Error("instance died");
    });
    // The claim is taken, then the process dies before recording anything.
    vi.spyOn(prisma.desmaLearnWithdrawal, "update").mockRejectedValueOnce(new Error("lost connection"));
    await expect(attemptWithdrawal(id, { now: T0, target, fetchImpl: crash })).rejects.toThrow();
    expect(await attemptWithdrawal(id, { now: new Date(T0.getTime() + 4 * MIN), target, fetchImpl: fakeApp([200]).impl })).toBe("busy");
    expect(await attemptWithdrawal(id, { now: new Date(T0.getTime() + 5 * MIN), target, fetchImpl: fakeApp([200]).impl })).toBe("sent");
  });
});

describe("time in a slow run", () => {
  it("signs each try with the time it is sent, not the time the run started", async () => {
    const a = await queue(["whatsapp"]);
    const b = await queue(["email"]);
    // A run that starts at T0 whose first call takes four minutes.
    let clockAt = T0.getTime();
    const clock = () => new Date(clockAt);
    const calls: number[] = [];
    const impl = vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(Number(header(init, "x-desma-timestamp")));
      clockAt += 4 * MIN;
      return new Response("{}", { status: 503 });
    });
    const summary = await sendDueWithdrawals({ now: T0, clock, target, fetchImpl: impl });
    expect(summary).toMatchObject({ retrying: 2 });
    // The second row was signed when it went out, four minutes into the run:
    // still inside DESMA LEARN's 300-second window.
    expect(calls).toEqual([Math.floor(T0.getTime() / 1000), Math.floor(T0.getTime() / 1000) + 240]);
    // Its claim and its backoff run from the moment of its own try.
    expect(row(b.id).lastAttemptAt).toEqual(new Date(T0.getTime() + 4 * MIN));
    expect(row(b.id).nextAttemptAt).toEqual(new Date(T0.getTime() + 8 * MIN + retryDelayMs(1)));
    expect(row(a.id).nextAttemptAt).toEqual(new Date(T0.getTime() + 4 * MIN + retryDelayMs(1)));
  });

  it("a row that falls due during the run waits for the next one", async () => {
    const a = await queue(["whatsapp"]);
    const late = await queue(["email"], new Date(T0.getTime() + MIN));
    const app = fakeApp([200]);
    const summary = await sendDueWithdrawals({ now: T0, clock: () => new Date(T0.getTime() + 2 * MIN), target, fetchImpl: app.impl });
    expect(summary).toMatchObject({ sent: 1 });
    expect(row(a.id).status).toBe("sent");
    expect(row(late.id).status).toBe("pending");
  });
});

describe("the cron", () => {
  it("fails closed without CRON_SECRET and refuses a wrong one", async () => {
    expect((await cron(new Request("http://localhost/api/cron/desma-learn"))).status).toBe(503);
    process.env.CRON_SECRET = "cron-secret-for-tests";
    expect((await cron(new Request("http://localhost/api/cron/desma-learn", { headers: { authorization: "Bearer wrong" } }))).status).toBe(401);
  });

  it("drains what is due and answers counts only", async () => {
    process.env.CRON_SECRET = "cron-secret-for-tests";
    process.env.DESMA_LEARN_CRM_SECRET = SECRET;
    process.env.DESMA_LEARN_BASE_URL = "https://learn.example.com";
    await queue(["whatsapp"], new Date(Date.now() - MIN));
    await queue(["email"], new Date(Date.now() - MIN));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response('{"ok":true}', { status: 200 }));
    const res = await cron(new Request("http://localhost/api/cron/desma-learn", { headers: { authorization: "Bearer cron-secret-for-tests" } }));
    expect(await res.json()).toEqual({ ok: true, configured: true, sent: 2, retrying: 0, busy: 0, waiting: 0, stuck: 0 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("only counts, while DESMA LEARN's address is not set", async () => {
    process.env.CRON_SECRET = "cron-secret-for-tests";
    await queue();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await cron(new Request("http://localhost/api/cron/desma-learn?key=cron-secret-for-tests"));
    expect(await res.json()).toMatchObject({ ok: true, configured: false, sent: 0, waiting: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
