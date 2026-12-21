/**
 * Contact only by the channels a DESMA LEARN learner ticked, and never by one
 * they withdrew — checked sender by sender. Each test brings a learner in
 * through the real ingest, then asks the real sender (or its real guard) to
 * contact them. The database is in memory; the WhatsApp provider, SMTP and
 * fetch are spies, so a test can see that nothing went out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => {
  const { createDesmaLearnDb } = await import("./helpers/desma-learn-db");
  return { prisma: createDesmaLearnDb() };
});
const provider = vi.hoisted(() => ({
  key: "cloud",
  label: "Cloud API",
  supports: vi.fn(() => true),
  sendText: vi.fn(async () => ({ ok: true, providerMessageId: "wamid.text" })),
  sendTemplate: vi.fn(async () => ({ ok: true, providerMessageId: "wamid.tpl" })),
  sendAudio: vi.fn(async () => ({ ok: true, providerMessageId: "wamid.audio" })),
  uploadMedia: vi.fn(async () => ({ ok: true, mediaId: "media-1" })),
}));
vi.mock("@/lib/wa/registry", () => ({ getWaProvider: vi.fn(async () => provider) }));
const mail = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({ messageId: "mail-1" })) }));
vi.mock("@/lib/mailer", async (orig) => ({
  ...(await orig<typeof import("@/lib/mailer")>()),
  getEmailConfig: vi.fn(async () => ({ user: "team@example.com", pass: "x", fromName: "DESMA", fromAddress: "team@example.com", replyTo: null, dailyCap: 2000 })),
  getDailyQuota: vi.fn(async () => ({ used: 0, cap: 2000, remaining: 2000 })),
  sendEmail: mail.sendEmail,
}));
vi.mock("@/lib/permissions", () => ({
  getCurrentUserAndPermissions: vi.fn(async () => ({ userId: "counsellor-1", perms: { isAdmin: true } })),
}));
vi.mock("@/lib/crm-rbac", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-rbac")>()),
  getCrmAccess: vi.fn(async () => ({ canBulkEmail: true, isAdmin: true })),
  canEditLead: vi.fn(() => true),
}));
vi.mock("@/lib/crm-reinquiry", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-reinquiry")>()),
  recordReInquiry: vi.fn(async () => null),
  resolveReInquiryContext: vi.fn(async () => ({})),
  notifySupervisorOfReInquiries: vi.fn(async () => undefined),
}));
vi.mock("@/lib/crm-notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-notify")>()),
  marketingAdminUserIds: vi.fn(async () => []),
}));

import { prisma } from "@/lib/prisma";
import { parseEvent } from "@/lib/desma-learn/events";
import { ingestDesmaLearnEvent } from "@/lib/desma-learn/ingest";
import { recordWhatsAppStop } from "@/lib/desma-learn/stop";
import { sendWaMessage, sendWaVoiceNote } from "@/lib/wa/send";
import { checkAutomatedSend } from "@/lib/wa/send-policy";
import { skipReasonFor } from "@/lib/wa/broadcast";
import { skipReasonForChannel } from "@/lib/crm-task-reminders";
import { isEmailOptedOut } from "@/lib/email-consent";
import { attemptDelivery, enqueueLeadAssignedWebhook, enqueueStudyAbroadWebhook, LEAD_ASSIGNED_EVENT, REMARKETING_TOUCH_EVENT, STUDY_ABROAD_EVENT } from "@/lib/crm-webhook";
import { notifySigner } from "@/lib/esign/notify";
import { POST as bulkEmail } from "@/app/api/crm/leads/bulk-email/route";
import { POST as comms } from "@/app/api/crm/leads/[id]/comms/route";
import { POST as waStart } from "@/app/api/crm/leads/[id]/wa/start/route";
import { POST as stopRoute } from "@/app/api/crm/leads/[id]/desma-learn/stop/route";
import { rows, type FakeDb, type FakeRow } from "./helpers/desma-learn-db";
import { EMAIL, LEARNER, PHONE, consentWithdrawn, leadRequested, type TestEvent } from "./helpers/desma-learn-events";

const db = prisma as unknown as FakeDb;
const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));

async function ingest(ev: TestEvent) {
  const parsed = parseEvent(ev, { idempotencyKey: ev.idempotencyKey, eventHeader: ev.type });
  if (!parsed.ok) throw new Error(parsed.problem);
  return ingestDesmaLearnEvent(parsed.event);
}

/** A learner who ticked these channels; their lead. */
async function learnerWith(channels: ("whatsapp" | "call" | "email")[]): Promise<FakeRow> {
  await ingest(leadRequested({ sequence: 1, channels }));
  return lead();
}
const lead = () => rows(db, "lead")[0];
const conversationFor = (l: FakeRow) =>
  db.seed("waConversation", { phoneE164: l.phoneE164, leadId: l.id, sessionExpiresAt: new Date(Date.now() + 3_600_000) });
const ctx = (id: string) => ({ params: { id } });
const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  db._reset();
  vi.clearAllMocks();
  db.seed("crmLeadStatus", { id: "stage-new", code: "new", label: "New", isDefault: true, active: true, displayOrder: 0 });
  db.seed("leadPulseSource", { id: "source-desma-learn", code: "desma_learn", label: "DESMA LEARN", active: true });
  vi.stubGlobal("fetch", fetchSpy);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.DESMA_LEARN_CRM_SECRET;
  delete process.env.DESMA_LEARN_BASE_URL;
});

describe("the WhatsApp intro on assignment", () => {
  const assign = (l: FakeRow) =>
    enqueueLeadAssignedWebhook({
      leadId: l.id,
      assigneeUserId: "counsellor-1",
      candidateName: String(l.candidateName),
      phone: l.phoneE164 as string,
      email: l.email as string | null,
      source: "DESMA LEARN",
      service: null,
      isStudyAbroad: false,
      status: "New",
      assignedAt: new Date(),
      agentDisplayName: "Counsellor",
      agentPhone: null,
      assigneeRole: "l2",
      assigneeIntroEnabled: true,
    });
  const skipped = () => rows(db, "crmWebhookDelivery").filter((d) => d.event === "lead_assigned_skipped").map((d) => String(d.responseBody));

  it("goes ahead for a learner who ticked WhatsApp", async () => {
    db.seed("appSetting", { key: "wabis_webhook_enabled", value: "1" });
    await assign(await learnerWith(["whatsapp"]));
    // Past the consent check: what stops it here is only that no Wabis
    // workflow is mapped in this test.
    expect(skipped()).toHaveLength(1);
    expect(skipped()[0]).toContain("no Wabis workflow");
  });

  it("is never sent to a learner who ticked only Phone call", async () => {
    db.seed("appSetting", { key: "wabis_webhook_enabled", value: "1" });
    const l = await learnerWith(["call"]);
    expect(l.whatsappOptedOutAt).toBeInstanceOf(Date);
    await assign(l);
    expect(skipped()).toEqual([expect.stringContaining("opted out of WhatsApp")]);
  });

  it("is not sent once WhatsApp is withdrawn", async () => {
    db.seed("appSetting", { key: "wabis_webhook_enabled", value: "1" });
    await learnerWith(["whatsapp", "call"]);
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: ["call"] }));
    await assign(lead());
    expect(skipped()).toEqual([expect.stringContaining("opted out of WhatsApp")]);
  });
});

describe("a WhatsApp withdrawal stops every WhatsApp sender", () => {
  let l: FakeRow;
  beforeEach(async () => {
    await learnerWith(["whatsapp", "call", "email"]);
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: ["call", "email"] }));
    l = lead();
  });

  it("a queued intro, study-abroad intro or re-marketing touch is held back at send time", async () => {
    for (const event of [LEAD_ASSIGNED_EVENT, STUDY_ABROAD_EVENT, REMARKETING_TOUCH_EVENT]) {
      const row = db.seed("crmWebhookDelivery", {
        event,
        dedupeKey: `${event}:test`,
        leadId: l.id,
        status: "pending",
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: null,
        url: "https://wabis.example.com/hook",
        payload: {},
      });
      expect(await attemptDelivery(row.id)).toBe(false);
      expect(rows(db, "crmWebhookDelivery").find((d) => d.id === row.id)).toMatchObject({ status: "failed" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the study-abroad button refuses", async () => {
    db.seed("appSetting", { key: "wabis_webhook_enabled", value: "1" });
    const res = await enqueueStudyAbroadWebhook({
      leadId: l.id,
      assigneeUserId: "counsellor-1",
      candidateName: "x",
      phone: PHONE,
      email: null,
      source: null,
      service: null,
      status: null,
      agentDisplayName: null,
      agentPhone: null,
    });
    expect(res).toMatchObject({ ok: false, state: "opted_out" });
  });

  it("broadcasts, re-marketing, task reminders and Lead Check all see the opt-out", async () => {
    expect(skipReasonFor(l as never)).toBe("opted_out");
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "marketing" })).toEqual({ ok: false, reason: "opted_out" });
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "service", quietHours: false })).toEqual({ ok: false, reason: "opted_out" });
    expect(skipReasonForChannel("whatsapp", l as never)).toBe("opted_out");
  });

  it("a consultant's message, template or voice note from the inbox is refused", async () => {
    const conv = conversationFor(l);
    const text = await sendWaMessage({ conversationId: conv.id, sentById: "counsellor-1", body: "Hello" });
    const tpl = await sendWaMessage({ conversationId: conv.id, sentById: "counsellor-1", template: "intro:en" });
    const voice = await sendWaVoiceNote({ conversationId: conv.id, sentById: "counsellor-1", bytes: new Uint8Array([1]), voice: true, mime: "audio/ogg" });
    for (const out of [text, tpl, voice]) expect(out).toMatchObject({ ok: false, reason: "not_consented" });
    expect(provider.sendText).not.toHaveBeenCalled();
    expect(provider.sendTemplate).not.toHaveBeenCalled();
    expect(provider.uploadMedia).not.toHaveBeenCalled();
  });

  it("starting a chat, or opening wa.me, from the lead page is refused", async () => {
    const start = await waStart(new Request("http://localhost/x", json({ template: "intro:en" })), ctx(l.id));
    expect(start.status).toBe(403);
    expect(((await start.json()) as { error: string }).error).toBe("not_consented");
    const wa = await comms(new Request("http://localhost/x", json({ channel: "whatsapp", body: "Hi" })), ctx(l.id));
    expect(wa.status).toBe(403);
    expect(rows(db, "waConversation")).toHaveLength(0);
  });

  it("the agreement invite's WhatsApp is not sent; its email still is (email was kept)", async () => {
    const out = await notifySigner({
      request: { id: "req-1", reference: "AG-1", expiresAt: new Date(Date.now() + 86_400_000), message: null, leadId: l.id },
      template: { name: "Agreement", emailSubject: null, emailBody: null, whatsappTemplateName: "agreement_link" },
      signer: { id: "s1", role: "Client", name: "Example Learner", email: EMAIL, phone: PHONE },
      link: "https://desgro.example.com/sign/x",
      token: "t",
      actorId: "counsellor-1",
    });
    expect(out.find((r) => r.channel === "whatsapp")).toMatchObject({ ok: false });
    expect(out.find((r) => r.channel === "email")).toMatchObject({ ok: true });
    expect(provider.sendTemplate).not.toHaveBeenCalled();
  });

  it("the channels still agreed to keep working", async () => {
    const call = await comms(new Request("http://localhost/x", json({ channel: "call", outcome: "connected" })), ctx(l.id));
    expect(((await call.json()) as { telUrl: string | null }).telUrl).toBe(`tel:${PHONE}`);
    expect(await isEmailOptedOut(EMAIL)).toBe(false);
  });
});

describe("an email withdrawal stops every email sender", () => {
  let l: FakeRow;
  beforeEach(async () => {
    await learnerWith(["whatsapp", "email"]);
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["email"], remaining: ["whatsapp"] }));
    l = lead();
  });

  it("stamps the address", async () => {
    expect(l.emailOptedOutAt).toBeInstanceOf(Date);
    expect(await isEmailOptedOut(` ${EMAIL.toUpperCase()} `)).toBe(true);
  });

  it("bulk email skips it and costs no quota", async () => {
    const other = db.seed("lead", { candidateName: "Other", email: "other@example.com", emailKey: "other@example.com", statusId: "stage-new" });
    const res = await bulkEmail(new Request("http://localhost/x", json({ leadIds: [l.id, other.id], subject: "Hello", body: "Hi {first_name}" })));
    expect(await res.json()).toMatchObject({ sent: 1, skippedOptedOut: 1, skippedCap: 0 });
    expect(mail.sendEmail).toHaveBeenCalledTimes(1);
    expect((mail.sendEmail.mock.calls[0] as unknown[])[1]).toMatchObject({ to: "other@example.com" });
  });

  it("the lead page's Email is refused", async () => {
    const res = await comms(new Request("http://localhost/x", json({ channel: "email", subject: "Hi", body: "Hello" })), ctx(l.id));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("not_consented");
    expect(mail.sendEmail).not.toHaveBeenCalled();
  });

  it("a task reminder by email is skipped", () => {
    expect(skipReasonForChannel("email", l as never)).toBe("opted_out");
    expect(skipReasonForChannel("whatsapp", l as never)).toBeNull();
  });

  it("the agreement invite's email is not sent", async () => {
    const out = await notifySigner({
      request: { id: "req-1", reference: "AG-1", expiresAt: new Date(Date.now() + 86_400_000), message: null, leadId: l.id },
      template: { name: "Agreement", emailSubject: null, emailBody: null, whatsappTemplateName: null },
      signer: { id: "s1", role: "Client", name: "Example Learner", email: EMAIL, phone: PHONE },
      link: "https://desgro.example.com/sign/x",
      token: "t",
      actorId: "counsellor-1",
    });
    expect(out).toEqual([expect.objectContaining({ channel: "email", ok: false })]);
    expect(mail.sendEmail).not.toHaveBeenCalled();
  });
});

describe("a call withdrawal", () => {
  it("gives no dialler link, while the call itself can still be logged", async () => {
    await learnerWith(["whatsapp", "call"]);
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["call"], remaining: ["whatsapp"] }));
    const res = await comms(new Request("http://localhost/x", json({ channel: "call", outcome: "no_answer" })), ctx(lead().id));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { telUrl: string | null }).telUrl).toBeNull();
  });
});

describe("withdrawing through DesGro", () => {
  it("a WhatsApp STOP stops WhatsApp at once and queues the withdrawal for DESMA LEARN", async () => {
    const l = await learnerWith(["whatsapp", "email"]);
    // What the mirror's own opt-out does first (wa/mirror.ts optOutByPhone).
    const at = new Date();
    rows(db, "lead")[0].whatsappOptedOutAt = at;
    expect(await recordWhatsAppStop(PHONE, at)).toBe(1);
    const learner = rows(db, "desmaLearnLearner")[0];
    expect(learner.stoppedChannels).toEqual(["whatsapp"]);
    expect(learner.heldChannels).toContain("whatsapp");
    const [w] = rows(db, "desmaLearnWithdrawal");
    expect(w).toMatchObject({ learnerId: LEARNER, leadId: l.id, channels: ["whatsapp"], reason: "whatsapp-stop", status: "pending" });
    expect(JSON.parse(String(w.body))).toEqual({ learnerId: LEARNER, channels: ["whatsapp"], reason: "whatsapp-stop", requestedAt: at.toISOString() });
    expect(String(rows(db, "leadActivity").at(-1)!.summary)).toContain("replied STOP on WhatsApp");
    // A manual send is refused from now on, even before DESMA LEARN confirms…
    const conv = conversationFor(l);
    expect(await sendWaMessage({ conversationId: conv.id, sentById: "counsellor-1", body: "Hi" })).toMatchObject({ reason: "not_consented" });
    // …and a second STOP queues nothing more.
    expect(await recordWhatsAppStop(PHONE, at)).toBe(0);
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(1);
    // DESMA LEARN's confirmation clears the pending stop; WhatsApp stays withdrawn.
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: ["email"], via: "crm" }));
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ channels: ["email"], stoppedChannels: [] });
    expect(rows(db, "lead")[0].whatsappOptedOutAt).toBeInstanceOf(Date);
  });

  it("a stop holds even if an older event still names the channel", async () => {
    await learnerWith(["whatsapp", "email"]);
    await recordWhatsAppStop(PHONE, new Date());
    // A change made in the app before it heard of the STOP.
    const { consentChanged } = await import("./helpers/desma-learn-events");
    await ingest(consentChanged({ sequence: 2, channels: ["whatsapp", "email"], changed: ["email"] }));
    expect(rows(db, "desmaLearnLearner")[0].stoppedChannels).toEqual(["whatsapp"]);
    expect(rows(db, "lead")[0].whatsappOptedOutAt).toBeInstanceOf(Date);
  });

  it("a counsellor's Stop contact stops the channel, and tells DESMA LEARN at once", async () => {
    process.env.DESMA_LEARN_CRM_SECRET = "desma-learn-test-secret-0123456789abcdef0123";
    process.env.DESMA_LEARN_BASE_URL = "https://learn.example.com";
    const l = await learnerWith(["whatsapp", "call", "email"]);
    const res = await stopRoute(new Request("http://localhost/x", json({ channel: "email" })), ctx(l.id));
    expect(await res.json()).toEqual({ stopped: ["email"], allowed: ["whatsapp", "call"] });
    expect(rows(db, "lead")[0].emailOptedOutAt).toBeInstanceOf(Date);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://learn.example.com/api/crm/inbound/withdrawal");
    expect(JSON.parse(String(init.body))).toMatchObject({ learnerId: LEARNER, channels: ["email"], reason: "counsellor-request" });
    expect(rows(db, "desmaLearnWithdrawal")[0]).toMatchObject({ status: "sent", requestedById: "counsellor-1" });

    const all = await stopRoute(new Request("http://localhost/x", json({ channel: "all" })), ctx(l.id));
    expect(await all.json()).toEqual({ stopped: ["whatsapp", "call"], allowed: [] });
    expect(JSON.parse(String((fetchSpy.mock.calls[1] as unknown as [string, RequestInit])[1].body)).channels).toBe("all");
    expect(rows(db, "lead")[0].whatsappOptedOutAt).toBeInstanceOf(Date);
  });

  it("refuses Stop contact on a lead that did not come from DESMA LEARN", async () => {
    const other = db.seed("lead", { candidateName: "Other", statusId: "stage-new" });
    const res = await stopRoute(new Request("http://localhost/x", json({ channel: "all" })), ctx(other.id));
    expect(res.status).toBe(400);
  });
});
