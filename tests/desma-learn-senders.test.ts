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
// The Cloud API assignment intro (crm-webhook.ts): off unless a test turns it on.
const cloud = vi.hoisted(() => ({
  configured: false,
  sendTemplate: vi.fn(async () => ({ ok: true, status: 200, body: "{}", providerMessageId: "wamid.intro", retryable: false })),
  listTemplates: vi.fn(async () => []),
}));
vi.mock("@/lib/wa/cloud-provider", async (orig) => {
  const real = await orig<typeof import("@/lib/wa/cloud-provider")>();
  return {
    ...real,
    isCloudConfigured: vi.fn(async () => cloud.configured),
    cloudProvider: { ...real.cloudProvider, sendTemplate: cloud.sendTemplate, listTemplates: cloud.listTemplates },
  };
});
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
import { recordWhatsAppStop, stopDesmaLearnContact, stopTimeOf } from "@/lib/desma-learn/stop";
import { stopConfirmMessage } from "@/lib/desma-learn/consent";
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
import { DELETE as deleteLead } from "@/app/api/crm/leads/[id]/route";
import { desmaLearnRule, desmaLearnRules } from "@/lib/desma-learn/guards";
import { loadDesmaLearnCard } from "@/lib/desma-learn/card";
import { uncontactedLeadsFor } from "@/lib/crm-uncontacted-leads";
import { forMobileApp, isMobileAppRequest } from "@/lib/desma-learn/mobile";
import { ingestInboundMessage } from "@/lib/wa/mirror";
import { EMAIL_OPTED_OUT_MESSAGE } from "@/lib/email-consent";
import { rows, type FakeDb, type FakeRow } from "./helpers/desma-learn-db";
import { EMAIL, LEARNER, NAME, PHONE, consentChanged, consentRecord, consentWithdrawn, leadRequested, type TestEvent } from "./helpers/desma-learn-events";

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

  describe("by the Cloud API", () => {
    beforeEach(() => {
      cloud.configured = true;
      db.seed("appSetting", { key: "wa_lead_assigned_cloud_enabled", value: "1" });
    });
    afterEach(() => {
      cloud.configured = false;
    });

    it("is sent to a learner who ticked WhatsApp", async () => {
      await assign(await learnerWith(["whatsapp"]));
      const intro = rows(db, "crmWebhookDelivery").filter((d) => d.event === LEAD_ASSIGNED_EVENT);
      expect(intro).toEqual([expect.objectContaining({ status: "sent", leadId: lead().id })]);
      expect(cloud.sendTemplate).toHaveBeenCalledTimes(1);
      expect((cloud.sendTemplate.mock.calls[0] as unknown[])[0]).toMatchObject({ toE164: PHONE });
      expect(skipped()).toHaveLength(0);
    });

    it("is never sent to a learner who ticked only Phone call", async () => {
      await assign(await learnerWith(["call"]));
      expect(cloud.sendTemplate).not.toHaveBeenCalled();
      expect(skipped()).toEqual([expect.stringContaining("opted out of WhatsApp")]);
    });
  });
});

describe("no marketing for a counsellor call", () => {
  it("a learner whose consent names only a counsellor call is kept out of marketing sends, not service ones", async () => {
    await learnerWith(["whatsapp", "call"]);
    // Broadcasts skip "opted_out"; the re-marketing drip stops on it.
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "marketing", quietHours: false })).toEqual({ ok: false, reason: "opted_out" });
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "service", quietHours: false })).toEqual({ ok: true });
    // Anyone else is unaffected.
    expect(await checkAutomatedSend({ phoneE164: "+919000000007", purpose: "marketing", quietHours: false })).toEqual({ ok: true });
  });

  it("holds on an existing lead the learner was matched to, by either of its numbers", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: "+919000000008", phoneE164: "+919000000008", altPhone: PHONE, altPhoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["whatsapp"] }));
    expect(await checkAutomatedSend({ phoneE164: "+919000000008", purpose: "marketing", quietHours: false })).toEqual({ ok: false, reason: "opted_out" });
  });
});

describe("contact links on every list carry the learner's rule", () => {
  it("the leads list, My Day, Tasks and the report mark a WhatsApp-only or WhatsApp-withdrawn learner (one query for the page)", async () => {
    await learnerWith(["whatsapp"]);
    const own = lead();
    const other = db.seed("lead", { candidateName: "Other", phone: "+919000000007", phoneE164: "+919000000007", statusId: "stage-new" });
    expect(await desmaLearnRules([own, other].map((l) => ({ id: l.id, phoneE164: l.phoneE164 as string })))).toEqual({
      [own.id]: { allowed: ["whatsapp"], phoneInvolved: true },
    });

    await ingest(consentChanged({ sequence: 2, channels: ["whatsapp", "call"], changed: ["call"] }));
    await ingest(consentWithdrawn({ sequence: 3, withdrawn: ["whatsapp"], remaining: ["call"] }));
    expect(await desmaLearnRules([{ id: own.id, phoneE164: PHONE }])).toEqual({ [own.id]: { allowed: ["call"], phoneInvolved: true } });
    // Another lead holding the learner's number is held to it too.
    const dup = db.seed("lead", { candidateName: "Duplicate", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    expect(await desmaLearnRules([{ id: dup.id, phoneE164: PHONE }])).toEqual({ [dup.id]: { allowed: ["call"], phoneInvolved: true } });
  });

  it("the uncontacted-lead pop-up says which channels a learner allows, so it shows no Call for a WhatsApp-only one", async () => {
    db.seed("crmLeadStatus", { id: "stage-nys", code: "not_yet_started", label: "Not yet started", active: true, displayOrder: 1 });
    const assignedAt = new Date(Date.now() - 3 * 3_600_000);
    await learnerWith(["whatsapp"]);
    Object.assign(rows(db, "lead")[0], { statusId: "stage-nys", assignedToId: "counsellor-1", assignedAt });
    db.seed("lead", { candidateName: "Other", phone: "+919000000007", phoneE164: "+919000000007", statusId: "stage-nys", assignedToId: "counsellor-1", assignedAt });
    const snap = await uncontactedLeadsFor("counsellor-1", "own");
    expect(snap.total).toBe(2);
    expect(snap.leads.map((l) => [l.candidateName, l.desmaLearn])).toEqual([
      [NAME, { allowed: ["whatsapp"], phoneInvolved: true }],
      ["Other", null],
    ]);
  });
});

describe("a learner's number changes", () => {
  it("their old number's WhatsApp thread can no longer be used on their own lead", async () => {
    const l = await learnerWith(["whatsapp", "call"]);
    const old = conversationFor(l);
    const changed = "+919000000003";
    await ingest(consentChanged({ sequence: 2, channels: ["whatsapp", "call"], contact: { whatsapp: changed, call: changed }, changed: ["whatsapp"] }));
    expect(lead().phoneE164).toBe(changed);
    expect(await sendWaMessage({ conversationId: old.id, sentById: "counsellor-1", body: "Hello" })).toMatchObject({ ok: false, reason: "not_consented" });
    expect(provider.sendText).not.toHaveBeenCalled();
    const fresh = db.seed("waConversation", { phoneE164: changed, leadId: l.id, sessionExpiresAt: new Date(Date.now() + 3_600_000) });
    expect(await sendWaMessage({ conversationId: fresh.id, sentById: "counsellor-1", body: "Hello" })).toMatchObject({ ok: true });
  });
});

describe("the lead card and the lead itself", () => {
  it("shows a matched learner's own name and contact, and what may be used on the lead", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"] }));
    const rule = await desmaLearnRule({ leadId: lead().id, phoneE164: PHONE });
    expect(rule).toEqual({ allowed: ["whatsapp", "call", "email"], marketing: false, phoneInvolved: true });
    const card = await loadDesmaLearnCard(lead().id, rule!);
    expect(card).toMatchObject({
      matched: true,
      learnerName: NAME,
      learnerPhone: PHONE,
      allowed: ["call"],
      usable: ["whatsapp", "call", "email"],
      // Their number was the lead's own already: it keeps the usual rules.
      tickedOnlyDetails: false,
    });
  });

  it("a lead holding a learner's consent cannot be deleted", async () => {
    const l = await learnerWith(["whatsapp"]);
    const res = await deleteLead(new Request("http://localhost/x", { method: "DELETE" }), ctx(l.id));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("desma_learn_lead");
    expect(rows(db, "lead")).toHaveLength(1);
  });

  it("a refused email gives DESMA LEARN consent as the reason, not a request the person never made", async () => {
    await learnerWith(["whatsapp", "email"]);
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["email"], remaining: ["whatsapp"] }));
    // Another lead with the learner's address, not linked to them.
    const other = db.seed("lead", { candidateName: "Other", email: EMAIL, emailKey: EMAIL, statusId: "stage-new" });
    const res = await comms(new Request("http://localhost/x", json({ channel: "email", subject: "Hi", body: "Hello" })), ctx(other.id));
    expect(res.status).toBe(403);
    // The learner is found by the address itself, so the reason is their consent.
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not_consented");
    expect(body.message).toContain("DESMA LEARN learner has not agreed to email");
    expect(await isEmailOptedOut(EMAIL)).toBe(true);
    expect(EMAIL_OPTED_OUT_MESSAGE).toContain("DESMA LEARN");
    expect(EMAIL_OPTED_OUT_MESSAGE).not.toContain("asked not to be emailed");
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
    const at = new Date("2026-12-21T09:45:00.250Z");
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
    // The STOP came from the learner's own number: their own later "yes" to WhatsApp lifts it.
    await ingest(leadRequested({ sequence: 3, channels: ["whatsapp", "email"] }));
    expect(rows(db, "lead")[0].whatsappOptedOutAt).toBeNull();
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "service", quietHours: false })).toEqual({ ok: true });
  });

  it("leaves alone a learner who gave WhatsApp again after the STOP was sent (an old STOP redelivered late)", async () => {
    await learnerWith(["whatsapp", "email"]);
    // The consent log says WhatsApp was given at 09:30 on 21 Dec; this STOP is from the day before.
    expect(await recordWhatsAppStop(PHONE, new Date("2026-12-20T09:30:00.000Z"))).toBe(0);
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(0);
    expect(rows(db, "desmaLearnLearner")[0].stoppedChannels).toEqual([]);
  });

  it("a STOP stamped to the whole second wins over a grant made within that second", async () => {
    // WhatsApp given at 09:30:00.300.
    await ingest(leadRequested({ sequence: 1, channels: ["whatsapp", "email"], consent: consentRecord(["whatsapp", "email"], { at: "2026-12-21T09:30:00.300Z" }) }));
    // A STOP from the second before is older: left alone…
    expect(await recordWhatsAppStop(PHONE, new Date("2026-12-21T09:29:59.000Z"))).toBe(0);
    // …but one Meta stamps 09:30:00 may have been sent at 09:30:00.700: honoured.
    expect(await recordWhatsAppStop(PHONE, new Date("2026-12-21T09:30:00.000Z"))).toBe(1);
    expect(rows(db, "desmaLearnLearner")[0].stoppedChannels).toEqual(["whatsapp"]);
    const [w] = rows(db, "desmaLearnWithdrawal");
    expect(JSON.parse(String(w.body)).requestedAt).toBe("2026-12-21T09:30:00.999Z");
    // Due at once all the same: never held back to the end of that second.
    expect(w.nextAttemptAt).toEqual(new Date("2026-12-21T09:30:00.000Z"));
    expect(stopTimeOf(new Date("2026-12-21T09:30:00.123Z")).toISOString()).toBe("2026-12-21T09:30:00.123Z");
  });

  it("a grant within the same second as a STOP held here does not lift it", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"] }));
    expect(await recordWhatsAppStop(PHONE, new Date("2026-12-21T09:45:00.000Z"))).toBe(1);
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ deniedChannels: ["whatsapp"], stoppedChannels: [] });
    await ingest(consentChanged({ sequence: 2, channels: ["call", "whatsapp"], changed: ["whatsapp"], at: "2026-12-21T09:45:00.400Z" }));
    // Read as made before the STOP: WhatsApp stays stopped, and DESMA LEARN is told.
    expect(rows(db, "desmaLearnLearner")[0].stoppedChannels).toEqual(["whatsapp"]);
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(1);
  });

  it("a STOP whose withdrawal could not be recorded fails the webhook, and Meta's redelivery records it", async () => {
    await learnerWith(["whatsapp", "email"]);
    const msg = {
      from: PHONE.slice(1),
      providerMessageId: "wamid.stop-1",
      type: "text" as const,
      body: "STOP",
      mediaId: null,
      mediaMime: null,
      fileName: null,
      occurredAt: new Date(),
      leadId: null,
      unsupportedType: null,
    };
    const config = { enabled: true, autoCreateLeads: false, provider: "cloud" as const };
    // The stop's write fails once (a dropped connection).
    vi.spyOn((db as unknown as { desmaLearnLearner: { update: () => Promise<unknown> } }).desmaLearnLearner, "update").mockRejectedValueOnce(
      new Error("connection reset"),
    );
    expect(await ingestInboundMessage(msg, config)).toEqual({ ok: false, reason: "error" });
    // Nothing stored, so the redelivery is not taken for a duplicate.
    expect(rows(db, "waMessage")).toHaveLength(0);
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(0);

    expect(await ingestInboundMessage(msg, config)).toMatchObject({ ok: true, action: "stored" });
    expect(rows(db, "desmaLearnLearner")[0].stoppedChannels).toEqual(["whatsapp"]);
    expect(rows(db, "desmaLearnWithdrawal")).toEqual([expect.objectContaining({ channels: ["whatsapp"], reason: "whatsapp-stop" })]);
    // A third delivery is a duplicate and queues nothing more.
    expect(await ingestInboundMessage(msg, config)).toMatchObject({ ok: true, action: "duplicate" });
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(1);
  });

  it("a stop holds even if an older event still names the channel", async () => {
    await learnerWith(["whatsapp", "email"]);
    await recordWhatsAppStop(PHONE, new Date());
    // A change made in the app before it heard of the STOP.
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

describe("a learner matched to a lead already in the CRM", () => {
  const FAMILY = "+919000000009";
  const ruleOf = async (l: FakeRow) => (await desmaLearnRule({ leadId: l.id, phoneE164: l.phoneE164 as string | null, email: l.email as string | null }))!;

  it("Stop all contact stops every channel at once, the lead's usual ones too", async () => {
    process.env.DESMA_LEARN_CRM_SECRET = "desma-learn-test-secret-0123456789abcdef0123";
    process.env.DESMA_LEARN_BASE_URL = "https://learn.example.com";
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, email: EMAIL, emailKey: EMAIL, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call", "email"] }));
    const l = lead();
    // WhatsApp was not ticked: on this lead it keeps the usual rules until stopped.
    expect((await ruleOf(l)).allowed).toEqual(["whatsapp", "call", "email"]);

    const res = await stopRoute(new Request("http://localhost/x", json({ channel: "all" })), ctx(l.id));
    expect(await res.json()).toEqual({ stopped: ["whatsapp", "call", "email"], allowed: [] });
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ stoppedChannels: ["call", "email"], deniedChannels: ["whatsapp"] });
    expect(lead().whatsappOptedOutAt).toBeInstanceOf(Date);
    expect(lead().emailOptedOutAt).toBeInstanceOf(Date);
    expect((await ruleOf(l)).allowed).toEqual([]);
    expect(String(rows(db, "leadActivity").at(-1)!.summary)).toBe(
      "A counsellor marked Stop contact: every channel stopped. DESMA LEARN is being told. Do not contact this learner by any channel.",
    );
    // Nothing gets through by hand or by an automation.
    const conv = conversationFor(l);
    expect(await sendWaMessage({ conversationId: conv.id, sentById: "counsellor-1", body: "Hi" })).toMatchObject({ reason: "not_consented" });
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "service", quietHours: false })).toEqual({ ok: false, reason: "opted_out" });
    expect(await isEmailOptedOut(EMAIL)).toBe(true);
    // DESMA LEARN is told "all", and its confirmation keeps every channel stopped.
    expect(JSON.parse(String((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body)).channels).toBe("all");
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["call", "email"], remaining: [], via: "crm" }));
    expect((await ruleOf(lead())).allowed).toEqual([]);
    // Only the learner gives a channel back, in DESMA LEARN (after the stop).
    const later = new Date(Date.now() + 60_000).toISOString();
    await ingest(leadRequested({ sequence: 3, channels: ["whatsapp"], consent: consentRecord(["whatsapp"], { at: later }) }));
    expect((await ruleOf(lead())).allowed).toEqual(["whatsapp"]);
    // DESMA LEARN was sent "all" at the time: nothing more to tell it.
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(1);
  });

  it("a Stop on a channel the learner never ticked holds it back here, and tells DESMA LEARN nothing", async () => {
    process.env.DESMA_LEARN_CRM_SECRET = "desma-learn-test-secret-0123456789abcdef0123";
    process.env.DESMA_LEARN_BASE_URL = "https://learn.example.com";
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"] }));
    const l = lead();
    const res = await stopRoute(new Request("http://localhost/x", json({ channel: "whatsapp" })), ctx(l.id));
    expect(await res.json()).toEqual({ stopped: ["whatsapp"], allowed: ["call", "email"] });
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ deniedChannels: ["whatsapp"], stoppedChannels: [] });
    expect(lead().whatsappOptedOutAt).toBeInstanceOf(Date);
    expect(String(rows(db, "leadActivity").at(-1)!.summary)).toBe(
      "A counsellor marked Stop contact: WhatsApp stopped. Contact only by Phone call and Email.",
    );
    const card = await loadDesmaLearnCard(l.id, await ruleOf(l));
    expect(card).toMatchObject({ stoppedHere: ["whatsapp"], withdrawn: [], usable: ["call", "email"] });
  });

  it("a WhatsApp STOP holds WhatsApp back even when the learner never ticked it", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"] }));
    expect(await recordWhatsAppStop(PHONE, new Date())).toBe(1);
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ deniedChannels: ["whatsapp"], stoppedChannels: [] });
    // Not part of what the learner gave DESMA LEARN, so nothing to withdraw there.
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(0);
    const conv = conversationFor(lead());
    expect(await sendWaMessage({ conversationId: conv.id, sentById: "counsellor-1", body: "Hi" })).toMatchObject({ reason: "not_consented" });
  });

  it("keeps the learner's DESMA LEARN number off the lead, and lets it serve only the channels they ticked", async () => {
    db.seed("appSetting", { key: "wabis_webhook_enabled", value: "1" });
    // Matched by the address; the lead has the family's number, not the learner's.
    db.seed("lead", { candidateName: "Meta enquiry", phone: FAMILY, phoneE164: FAMILY, email: EMAIL, emailKey: EMAIL, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call", "email"], contact: { call: PHONE, email: EMAIL } }));
    const l = lead();
    expect(l).toMatchObject({ phoneE164: FAMILY, altPhoneE164: null, whatsappOptedOutAt: null });
    // The lead's own details keep the usual rules…
    expect((await ruleOf(l)).allowed).toEqual(["whatsapp", "call", "email"]);
    // …the number the learner gave DESMA LEARN for calls is for calls only, by hand or by any automation.
    expect((await desmaLearnRule({ phoneE164: PHONE }))!.allowed).toEqual(["call", "email"]);
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "service", quietHours: false })).toEqual({ ok: false, reason: "opted_out" });
    expect(await checkAutomatedSend({ phoneE164: FAMILY, purpose: "service", quietHours: false })).toEqual({ ok: true });
    const card = await loadDesmaLearnCard(l.id, await ruleOf(l));
    expect(card).toMatchObject({ learnerPhone: PHONE, tickedOnlyDetails: true });

    // A consultant copies the learner's number onto the lead: it is still for calls only.
    Object.assign(rows(db, "lead")[0], { phone: PHONE, phoneE164: PHONE, altPhone: FAMILY, altPhoneE164: FAMILY });
    expect(await desmaLearnRules([{ id: l.id, phoneE164: PHONE, email: EMAIL }])).toEqual({ [l.id]: { allowed: ["call", "email"], phoneInvolved: true } });
    const conv = conversationFor(lead());
    expect(await sendWaMessage({ conversationId: conv.id, sentById: "counsellor-1", body: "Hi" })).toMatchObject({ reason: "not_consented" });
    const res = await waStart(new Request("http://localhost/x", json({ template: "intro:en" })), ctx(l.id));
    expect(res.status).toBe(403);
    // The assignment intro goes to the lead's number: held back.
    await enqueueLeadAssignedWebhook({
      leadId: l.id,
      assigneeUserId: "counsellor-1",
      candidateName: "Meta enquiry",
      phone: PHONE,
      email: EMAIL,
      source: "Meta",
      service: null,
      isStudyAbroad: false,
      status: "New",
      assignedAt: new Date(),
      agentDisplayName: "Counsellor",
      agentPhone: null,
      assigneeRole: "l2",
      assigneeIntroEnabled: true,
    });
    const skipped = rows(db, "crmWebhookDelivery").filter((d) => d.event === "lead_assigned_skipped");
    expect(skipped.map((d) => String(d.responseBody))).toEqual([expect.stringContaining("opted out of WhatsApp")]);
    expect(provider.sendText).not.toHaveBeenCalled();
  });

  it("keeps the learner's DESMA LEARN address off the lead, and does not email it unless they ticked email", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"], contact: { call: PHONE } }));
    expect(lead().email).toBeNull();
    // Later the learner adds email in DESMA LEARN: the address is still not copied onto the lead.
    await ingest(consentChanged({ sequence: 2, channels: ["call", "email"], contact: { call: PHONE, email: EMAIL }, changed: ["email"] }));
    expect(lead().email).toBeNull();
    expect(await isEmailOptedOut(EMAIL)).toBe(false);
    await ingest(consentWithdrawn({ sequence: 3, withdrawn: ["email"], remaining: ["call"] }));
    // A consultant types it onto the lead: still not to be emailed.
    Object.assign(rows(db, "lead")[0], { email: EMAIL, emailKey: EMAIL });
    expect(await isEmailOptedOut(EMAIL)).toBe(true);
  });

  it("a STOP from the lead's own number (not the learner's) stays that number's opt-out, whatever the learner later gives", async () => {
    // The lead has a family number and the learner's address; the learner is matched by the address.
    db.seed("lead", { candidateName: "Meta enquiry", phone: FAMILY, phoneE164: FAMILY, email: EMAIL, emailKey: EMAIL, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call", "email"], contact: { call: PHONE, email: EMAIL } }));
    // The family number replies STOP: the mirror stamps it (wa/mirror.ts), and WhatsApp is held back.
    const at = new Date("2026-12-21T09:45:00.000Z");
    rows(db, "lead")[0].whatsappOptedOutAt = at;
    expect(await recordWhatsAppStop(FAMILY, at)).toBe(1);
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ deniedChannels: ["whatsapp"], heldChannels: [] });
    // Later the learner gives WhatsApp in DESMA LEARN, for their own number.
    await ingest(
      consentChanged({
        sequence: 2,
        channels: ["call", "email", "whatsapp"],
        contact: { whatsapp: PHONE, call: PHONE, email: EMAIL },
        changed: ["whatsapp"],
        at: "2026-12-21T10:00:00.000Z",
      }),
    );
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ deniedChannels: [], heldChannels: [] });
    // The family number's own opt-out stands: that grant covers the learner's number only…
    expect(lead().whatsappOptedOutAt).toEqual(at);
    expect(await checkAutomatedSend({ phoneE164: FAMILY, purpose: "service", quietHours: false })).toEqual({ ok: false, reason: "opted_out" });
    // …which may now have WhatsApp.
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "service", quietHours: false })).toEqual({ ok: true });
  });

  it("a STOP from the learner's own DESMA LEARN number is theirs: a later grant there lifts it", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"], contact: { call: PHONE } }));
    const at = new Date("2026-12-21T09:45:00.000Z");
    rows(db, "lead")[0].whatsappOptedOutAt = at;
    expect(await recordWhatsAppStop(PHONE, at)).toBe(1);
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ deniedChannels: ["whatsapp"], heldChannels: ["whatsapp"] });
    await ingest(consentChanged({ sequence: 2, channels: ["call", "whatsapp"], changed: ["whatsapp"], at: "2026-12-21T10:00:00.000Z" }));
    expect(lead().whatsappOptedOutAt).toBeNull();
    expect(await checkAutomatedSend({ phoneE164: PHONE, purpose: "service", quietHours: false })).toEqual({ ok: true });
  });

  it("a stop on a usual-rules channel holds against an older grant that reaches DesGro late, and DESMA LEARN is told then", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"] }));
    const l = lead();
    // 10:00 the learner ticks WhatsApp in DESMA LEARN, but the change is delayed.
    const late = consentChanged({ sequence: 2, channels: ["call", "whatsapp"], changed: ["whatsapp"], at: "2026-12-21T10:00:00.000Z" });
    // 10:30 a counsellor stops the usual-rules WhatsApp chip: as far as DesGro knows it was never ticked, so DESMA LEARN is not told.
    await stopDesmaLearnContact({ leadId: l.id, channels: ["whatsapp"], reason: "counsellor-request", actorId: "counsellor-1", now: new Date("2026-12-21T10:30:00.000Z") });
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({
      deniedChannels: ["whatsapp"],
      stoppedHereAt: { whatsapp: { at: "2026-12-21T10:30:00.000Z", reason: "counsellor-request", sentAll: false } },
    });
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(0);

    // The 10:00 change arrives: WhatsApp stays stopped…
    await ingest(late);
    expect((await ruleOf(lead())).allowed).toEqual(["call", "email"]);
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ stoppedChannels: ["whatsapp"], stoppedHereAt: {} });
    expect(lead().whatsappOptedOutAt).toBeInstanceOf(Date);
    const conv = conversationFor(lead());
    expect(await sendWaMessage({ conversationId: conv.id, sentById: "counsellor-1", body: "Hi" })).toMatchObject({ reason: "not_consented" });
    // …and, now that it is one the learner ticked, DESMA LEARN is told, as it would have been had the change come first.
    const [w] = rows(db, "desmaLearnWithdrawal");
    expect(w).toMatchObject({ learnerId: LEARNER, leadId: l.id, channels: ["whatsapp"], reason: "counsellor-request", status: "pending" });
    expect(JSON.parse(String(w.body))).toEqual({ learnerId: LEARNER, channels: ["whatsapp"], reason: "counsellor-request", requestedAt: "2026-12-21T10:30:00.000Z" });
    expect(String(rows(db, "leadActivity").at(-1)!.summary)).toContain("WhatsApp stays stopped: DesGro stopped it after the learner gave it in DESMA LEARN");

    // DESMA LEARN confirms; then only a grant made after the stop gives WhatsApp back.
    await ingest(consentWithdrawn({ sequence: 3, withdrawn: ["whatsapp"], remaining: ["call"], via: "crm" }));
    expect((await ruleOf(lead())).allowed).toEqual(["call", "email"]);
    await ingest(consentChanged({ sequence: 4, channels: ["call", "whatsapp"], changed: ["whatsapp"], at: "2026-12-21T11:00:00.000Z" }));
    expect((await ruleOf(lead())).allowed).toEqual(["whatsapp", "call", "email"]);
    expect(lead().whatsappOptedOutAt).toBeNull();
  });

  it("a grant made after such a stop gives the channel back, and DESMA LEARN is told nothing", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new" });
    await ingest(leadRequested({ sequence: 1, channels: ["call"] }));
    await stopDesmaLearnContact({ leadId: lead().id, channels: ["whatsapp"], reason: "counsellor-request", actorId: "counsellor-1", now: new Date("2026-12-21T10:00:00.000Z") });
    await ingest(consentChanged({ sequence: 2, channels: ["call", "whatsapp"], changed: ["whatsapp"], at: "2026-12-21T10:30:00.000Z" }));
    expect((await ruleOf(lead())).allowed).toEqual(["whatsapp", "call", "email"]);
    expect(rows(db, "desmaLearnLearner")[0]).toMatchObject({ stoppedChannels: [], deniedChannels: [], stoppedHereAt: {} });
    expect(rows(db, "desmaLearnWithdrawal")).toHaveLength(0);
  });

  it("the Stop confirmation says whether DESMA LEARN is told", () => {
    // A channel the learner ticked.
    expect(stopConfirmMessage("email", { agreed: ["call", "email"], usual: ["whatsapp"] })).toBe(
      "Stop contact by Email? This takes effect at once. DESMA LEARN is told. Only the learner can give it back, in DESMA LEARN.",
    );
    // A "Not ticked (usual rules)" one.
    expect(stopConfirmMessage("whatsapp", { agreed: ["call", "email"], usual: ["whatsapp"] })).toBe(
      "Stop contact by WhatsApp? This takes effect at once. WhatsApp is stopped in DesGro only: the learner never ticked it in DESMA LEARN, so DESMA LEARN is not told, and it stays stopped until the learner gives it in DESMA LEARN.",
    );
    // Stop all, some of each.
    expect(stopConfirmMessage("all", { agreed: ["call"], usual: ["whatsapp", "email"] })).toBe(
      "Stop contact by every channel? This takes effect at once. DESMA LEARN is told about Phone call. Only the learner can give it back, in DESMA LEARN. WhatsApp and Email are stopped in DesGro only: the learner never ticked them in DESMA LEARN, so DESMA LEARN is not told, and they stay stopped until the learner gives them in DESMA LEARN.",
    );
    // Stop all with nothing ticked left: DesGro only.
    expect(stopConfirmMessage("all", { agreed: [], usual: ["whatsapp", "email"] })).not.toContain("DESMA LEARN is told");
    // Stop all on the learner's own lead: everything is told.
    expect(stopConfirmMessage("all", { agreed: ["whatsapp", "email"], usual: [] })).toBe(
      "Stop contact by every channel? This takes effect at once. DESMA LEARN is told. Only the learner can give them back, in DESMA LEARN.",
    );
  });
});

describe("matching a learner by address", () => {
  it("a lead that only shares the learner's address keeps its own numbers: no calling rule, and DesGro Mobile still gets them", async () => {
    await learnerWith(["whatsapp", "email"]);
    const OTHER = "+919000000008";
    const dup = db.seed("lead", { candidateName: "Duplicate", phone: OTHER, phoneE164: OTHER, email: EMAIL, emailKey: EMAIL, statusId: "stage-new" });
    const rule = (await desmaLearnRule({ leadId: dup.id, phoneE164: OTHER, email: EMAIL }))!;
    expect(rule).toEqual({ allowed: ["whatsapp", "call", "email"], marketing: false, phoneInvolved: false });
    const row = { id: dup.id, phone: OTHER, phoneE164: OTHER, altPhone: null, altPhoneE164: null, email: EMAIL };
    expect(forMobileApp(row, rule)).toEqual(row);
    // Once the learner withdraws email, only the address is held back.
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["email"], remaining: ["whatsapp"] }));
    const after = (await desmaLearnRule({ leadId: dup.id, phoneE164: OTHER, email: EMAIL }))!;
    expect(after).toMatchObject({ allowed: ["whatsapp", "call"], phoneInvolved: false });
    expect(forMobileApp(row, after)).toEqual({ ...row, email: null });
    // The learner's own lead, and any lead with their number, are theirs to rule.
    expect((await desmaLearnRule({ leadId: rows(db, "lead")[0].id, phoneE164: PHONE, email: EMAIL }))!.phoneInvolved).toBe(true);
    expect((await desmaLearnRule({ phoneE164: PHONE }))!.phoneInvolved).toBe(true);
  });

  it("a duplicate lead with the learner's address but another number has no Email link once email is withdrawn", async () => {
    await learnerWith(["whatsapp", "email"]);
    const dup = db.seed("lead", { candidateName: "Duplicate", phone: "+919000000008", phoneE164: "+919000000008", email: EMAIL, emailKey: EMAIL, statusId: "stage-new" });
    // Before: the learner allows email, and the other number is not theirs to rule.
    // Matched by the address only: its number is not the learner's (no calling rule, numbers kept for the app).
    expect(await desmaLearnRules([{ id: dup.id, phoneE164: "+919000000008", email: EMAIL }])).toEqual({
      [dup.id]: { allowed: ["whatsapp", "call", "email"], phoneInvolved: false },
    });
    await ingest(consentWithdrawn({ sequence: 2, withdrawn: ["email"], remaining: ["whatsapp"] }));
    expect(await desmaLearnRules([{ id: dup.id, phoneE164: "+919000000008", email: ` ${EMAIL.toUpperCase()} ` }])).toEqual({
      [dup.id]: { allowed: ["whatsapp", "call"], phoneInvolved: false },
    });
  });
});

describe("no marketing email for a counsellor call", () => {
  it("bulk email skips a learner who ticked email for a counsellor call, and costs no quota", async () => {
    const l = await learnerWith(["whatsapp", "email"]);
    const other = db.seed("lead", { candidateName: "Other", email: "other@example.com", emailKey: "other@example.com", statusId: "stage-new" });
    const res = await bulkEmail(new Request("http://localhost/x", json({ leadIds: [l.id, other.id], subject: "Hello", body: "Hi {first_name}" })));
    expect(await res.json()).toMatchObject({ sent: 1, skippedOptedOut: 1, skippedCap: 0 });
    expect((mail.sendEmail.mock.calls[0] as unknown[])[1]).toMatchObject({ to: "other@example.com" });
    // A one-to-one email the learner agreed to still goes.
    expect(await isEmailOptedOut(EMAIL)).toBe(false);
    // Marketing would be allowed once their consent names it.
    rows(db, "desmaLearnLearner")[0].purposes = ["counsellor-call", "marketing"];
    mail.sendEmail.mockClear();
    const again = await bulkEmail(new Request("http://localhost/x", json({ leadIds: [l.id], subject: "Hello again", body: "Hi" })));
    expect(await again.json()).toMatchObject({ sent: 1, skippedOptedOut: 0 });
  });

  it("the lead's rule says whether marketing is allowed (the referral WhatsApp share is hidden without it)", async () => {
    const l = await learnerWith(["whatsapp"]);
    expect(await desmaLearnRule({ leadId: l.id, phoneE164: PHONE })).toEqual({ allowed: ["whatsapp"], marketing: false, phoneInvolved: true });
  });
});

describe("DesGro Mobile", () => {
  it("gets a DESMA LEARN lead without its numbers, and without the address unless email may be used", () => {
    const row = { id: "l1", candidateName: "x", phone: PHONE, phoneE164: PHONE, altPhone: null, altPhoneE164: null, email: EMAIL };
    expect(forMobileApp(row, { allowed: ["call", "email"], phoneInvolved: true })).toEqual({ ...row, phone: null, phoneE164: null, email: EMAIL });
    expect(forMobileApp(row, { allowed: ["whatsapp"], phoneInvolved: true })).toEqual({ ...row, phone: null, phoneE164: null, email: null });
    // Any other lead is unchanged.
    expect(forMobileApp(row, null)).toBe(row);
    expect(isMobileAppRequest(new Request("http://localhost/x", { headers: { authorization: "Bearer abc" } }))).toBe(true);
    expect(isMobileAppRequest(new Request("http://localhost/x"))).toBe(false);
  });
});
