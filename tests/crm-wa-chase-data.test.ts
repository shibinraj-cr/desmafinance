import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  waDetailsChase: {
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  lead: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  crmQualification: { findMany: vi.fn() },
  crmLeadStatus: { findUnique: vi.fn() },
  crmNotification: { create: vi.fn() },
  waMessage: { count: vi.fn() },
  waConversation: { findUnique: vi.fn() },
  waTemplate: { findFirst: vi.fn() },
  leadActivity: { count: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const settings = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("@/lib/app-settings", () => ({ getSetting: vi.fn(async (k: string) => settings.values[k] ?? null) }));
const recordLeadActivity = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crm-activity", () => ({ recordLeadActivity }));
const provider = vi.hoisted(() => ({ key: "cloud" }));
vi.mock("@/lib/wa/registry", () => ({ getWaProvider: vi.fn(async () => provider) }));
const sendWaMessage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/wa/send", () => ({ sendWaMessage }));
const policy = vi.hoisted(() => ({ checkAutomatedSend: vi.fn(), logAutomatedSend: vi.fn(async () => undefined) }));
vi.mock("@/lib/wa/send-policy", () => policy);
const openRemarketingCampaign = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crm-remarketing", () => ({ openRemarketingCampaign }));
const syncPipelineToLeadStatus = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crm-enroll", () => ({ syncPipelineToLeadStatus }));

import { handleDetailsChaseReply, runDetailsChaseSweep, startDetailsChase } from "@/lib/crm-wa-chase-data";
import type { WaInboundMessage } from "@/lib/wa/inbound";

const H = 3_600_000;
const now = new Date("2026-12-09T08:00:00Z");
const PHONE = "+919800000000";
const QUALS = [
  { id: "q_bsc", label: "BSc Nursing" },
  { id: "q_gnm", label: "GNM" },
];

function msg(body: string | null, at: Date = now, patch: Partial<WaInboundMessage> = {}): WaInboundMessage {
  return { from: "919800000000", type: "text", body, providerMessageId: `wamid.${body}`, occurredAt: at, ...patch } as WaInboundMessage;
}

function placeholderLead(patch: Record<string, unknown> = {}) {
  return {
    id: "lead1",
    candidateName: PHONE,
    email: null,
    phone: PHONE,
    phoneE164: PHONE,
    altPhoneE164: null,
    qualificationId: null,
    statusId: "st_new",
    ...patch,
  };
}

function chase(patch: Record<string, unknown> = {}) {
  return {
    id: "ch1",
    leadId: "lead1",
    conversationId: "conv1",
    phoneE164: PHONE,
    startStatusId: "st_new",
    status: "running",
    stopReason: null,
    detail: null,
    sentCount: 1,
    lastSentAt: new Date(now.getTime() - 10 * 60_000),
    nextActionAt: new Date(now.getTime() + 47 * H),
    repliedAt: null,
    filledFields: [],
    missingAskedAt: null,
    thankedAt: null,
    movedAt: null,
    movedToStatusId: null,
    createdAt: new Date(now.getTime() - 10 * 60_000),
    updatedAt: now,
    ...patch,
  };
}

function sentTexts(): string[] {
  return sendWaMessage.mock.calls.map((c) => (c[0] as { body?: string; template?: string }).body ?? `[template ${(c[0] as { template?: string }).template}]`);
}

beforeEach(() => {
  vi.clearAllMocks();
  provider.key = "cloud";
  settings.values = {
    wa_chase_enabled: "1",
    wa_chase_templates: JSON.stringify(["fu1:en", "fu2:en", "fu3:en"]),
    wa_chase_target_status: "st_cnc",
  };
  db.waDetailsChase.create.mockResolvedValue({ id: "ch1" });
  db.waDetailsChase.update.mockResolvedValue({});
  db.waDetailsChase.updateMany.mockResolvedValue({ count: 1 });
  db.lead.findUnique.mockResolvedValue(placeholderLead());
  db.lead.findFirst.mockResolvedValue(null);
  db.lead.update.mockResolvedValue({});
  db.lead.updateMany.mockResolvedValue({ count: 1 });
  db.crmQualification.findMany.mockResolvedValue(QUALS);
  db.waMessage.count.mockResolvedValue(0);
  db.leadActivity.count.mockResolvedValue(0);
  db.waConversation.findUnique.mockResolvedValue({ leadId: "lead1" });
  db.waTemplate.findFirst.mockResolvedValue({ category: "MARKETING", spec: { body: "Hi {{1}}, please share your details." } });
  db.crmLeadStatus.findUnique.mockResolvedValue({ id: "st_cnc", code: "contacted_not_connected", label: "Contacted but not connected", active: true });
  db.crmNotification.create.mockResolvedValue({});
  sendWaMessage.mockResolvedValue({ ok: true, messageId: "m1", providerMessageId: "wamid.OUT" });
  policy.checkAutomatedSend.mockResolvedValue({ ok: true });
});

// ── start ────────────────────────────────────────────────────────────────────

describe("startDetailsChase", () => {
  const start = (body: string | null = "Hi") =>
    startDetailsChase({ leadId: "lead1", conversationId: "conv1", phoneE164: PHONE, msg: msg(body), now });

  it("does nothing while switched off", async () => {
    settings.values = {};
    expect(await start()).toBe("disabled");
    expect(db.waDetailsChase.create).not.toHaveBeenCalled();
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("does nothing on a provider that can't send templates", async () => {
    provider.key = "wabis";
    expect(await start()).toBe("not_cloud");
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("never answers a STOP", async () => {
    expect(await start("STOP")).toBe("opt_out");
    expect(db.waDetailsChase.create).not.toHaveBeenCalled();
  });

  it("asks for everything at once and schedules follow-up 1 two days out", async () => {
    expect(await start("Hi")).toBe("asked");
    expect(db.waDetailsChase.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ leadId: "lead1", startStatusId: "st_new" }) }),
    );
    expect(sendWaMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv1", sentById: null }));
    expect(sentTexts()[0]).toMatch(/Full name/);
    const scheduled = db.waDetailsChase.update.mock.calls[0][0].data;
    expect(scheduled.sentCount).toBe(1);
    expect(scheduled.nextActionAt.getTime() - now.getTime()).toBe(48 * H);
    // The opening goes inside the 24-hour window: a service message, no quiet hours.
    expect(policy.checkAutomatedSend).toHaveBeenCalledWith(expect.objectContaining({ purpose: "service", quietHours: false }));
    expect(policy.logAutomatedSend).toHaveBeenCalledWith(expect.objectContaining({ source: "details_ask" }));
  });

  it("fills what the first message gives and asks only for the rest", async () => {
    expect(await start("Hi, I am Anjali, BSc Nursing")).toBe("asked");
    expect(db.lead.update).toHaveBeenCalledWith({
      where: { id: "lead1" },
      data: expect.objectContaining({ candidateName: "Anjali", qualificationId: "q_bsc" }),
    });
    expect(sentTexts()[0]).toBe("Thank you Anjali! Could you also share your email ID?");
  });

  it("thanks and ends when the first message has everything", async () => {
    expect(await start("Anjali, anjali@example.com, GNM")).toBe("thanked");
    expect(sentTexts()[0]).toMatch(/received your details/);
    expect(db.waDetailsChase.update.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ status: "stopped", stopReason: "details_given" }),
    );
  });

  it("starts once per lead", async () => {
    db.waDetailsChase.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    expect(await start()).toBe("exists");
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("marks a failed opening as failed and never retries", async () => {
    sendWaMessage.mockResolvedValueOnce({ ok: false, reason: "send_failed", detail: "Graph 400" });
    expect(await start()).toBe("failed");
    expect(db.waDetailsChase.update).toHaveBeenLastCalledWith({
      where: { id: "ch1" },
      data: expect.objectContaining({ status: "failed", nextActionAt: null }),
    });
  });
});

// ── replies ──────────────────────────────────────────────────────────────────

describe("handleDetailsChaseReply", () => {
  const reply = (body: string, at = now, m: Partial<WaInboundMessage> = {}) =>
    handleDetailsChaseReply({ conversationId: "conv1", leadId: "lead1", msg: msg(body, at, m), now });

  it("ignores a thread with no chase", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(null);
    expect(await reply("hello")).toBe(false);
  });

  it("ends the chase on a reply, fills the lead and asks once for the rest", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    expect(await reply("Anjali, anjali@example.com")).toBe(true);
    expect(db.waDetailsChase.updateMany).toHaveBeenCalledWith({
      where: { id: "ch1", status: "running" },
      data: expect.objectContaining({ status: "replied", nextActionAt: null }),
    });
    expect(db.lead.update).toHaveBeenCalledWith({
      where: { id: "lead1" },
      data: expect.objectContaining({ candidateName: "Anjali", email: "anjali@example.com", emailKey: "anjali@example.com" }),
    });
    expect(sentTexts()).toEqual(["Thank you Anjali! Could you also share your qualification?"]);
  });

  it("thanks when the reply completes the details", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ status: "replied", repliedAt: now, missingAskedAt: now }));
    db.lead.findUnique.mockResolvedValue(placeholderLead({ candidateName: "Anjali", email: "a@example.com" }));
    await reply("GNM");
    expect(db.lead.update).toHaveBeenCalledWith({ where: { id: "lead1" }, data: { qualificationId: "q_gnm" } });
    expect(sentTexts()[0]).toMatch(/received your details/);
  });

  it("stops the chase but stays silent on a question", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    await reply("What are the fees for Germany?");
    expect(db.waDetailsChase.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "ch1", status: "running" } }));
    expect(db.lead.update).not.toHaveBeenCalled();
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("treats a second opening message (before our ask) as part of the opening, not a reply", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ lastSentAt: now }));
    await reply("Anjali, BSc Nursing", new Date(now.getTime() - 2000));
    expect(db.waDetailsChase.updateMany).not.toHaveBeenCalled();
    // Details are still kept…
    expect(db.lead.update).toHaveBeenCalledWith({
      where: { id: "lead1" },
      data: expect.objectContaining({ candidateName: "Anjali", qualificationId: "q_bsc" }),
    });
    // …but nothing more is said: the opening already asked.
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("says nothing automatic once the team has written", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    db.waMessage.count.mockResolvedValue(1);
    await reply("Anjali, anjali@example.com");
    expect(db.lead.update).toHaveBeenCalled();
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("ends the chase on STOP without touching the lead", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    await reply("STOP");
    expect(db.waDetailsChase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "stopped", stopReason: "opted_out" }) }),
    );
    expect(db.lead.update).not.toHaveBeenCalled();
  });

  it("keeps a name someone typed, and a second number goes in the alternate phone", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    db.lead.findUnique.mockResolvedValue(placeholderLead({ candidateName: "Anjali Mathew" }));
    await reply("Ann, call me on 9876543210");
    const data = db.lead.update.mock.calls[0][0].data;
    expect(data.candidateName).toBeUndefined();
    expect(data.altPhoneE164).toBe("+919876543210");
  });

  it("flags an email that belongs to another lead", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    db.lead.findFirst.mockResolvedValue({ id: "lead0", candidateName: "Anjali M" });
    await reply("anjali@example.com");
    expect(recordLeadActivity).toHaveBeenCalledWith(
      expect.objectContaining({ summary: expect.stringMatching(/Possible duplicate/) }),
    );
  });
});

// ── sweep ────────────────────────────────────────────────────────────────────

function due(patch: Record<string, unknown> = {}) {
  return {
    ...chase({ nextActionAt: new Date(now.getTime() - 60_000), lastSentAt: new Date(now.getTime() - 48 * H) }),
    lead: {
      candidateName: PHONE,
      phoneE164: PHONE,
      statusId: "st_new",
      stageEnteredAt: new Date(now.getTime() - 49 * H),
      assignedToId: "bde1",
      whatsappUndeliverableAt: null,
      status: { label: "Not Yet Started" },
    },
    createdAt: new Date(now.getTime() - 48 * H),
    ...patch,
  };
}

describe("runDetailsChaseSweep", () => {
  it("does nothing while switched off", async () => {
    settings.values = {};
    const out = await runDetailsChaseSweep(now);
    expect(out.enabled).toBe(false);
    expect(db.waDetailsChase.findMany).not.toHaveBeenCalled();
  });

  it("sends the due follow-up template, claimed first, with the name variable", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due()]);
    const out = await runDetailsChaseSweep(now);
    expect(out.sent).toBe(1);
    expect(db.waDetailsChase.updateMany).toHaveBeenCalledWith({
      where: { id: "ch1", status: "running", sentCount: 1 },
      data: expect.objectContaining({ sentCount: 2 }),
    });
    expect(sendWaMessage).toHaveBeenCalledWith(
      expect.objectContaining({ template: "fu1:en", templateParams: { "1": "there" }, sentById: null }),
    );
    // A MARKETING template is held to the marketing contact limit and quiet hours.
    expect(policy.checkAutomatedSend).toHaveBeenCalledWith(expect.objectContaining({ purpose: "marketing" }));
  });

  it("schedules the move after the last follow-up", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due({ sentCount: 3 })]);
    await runDetailsChaseSweep(now);
    const claim = db.waDetailsChase.updateMany.mock.calls[0][0];
    expect(claim.data.sentCount).toBe(4);
    expect(claim.data.nextActionAt.getTime() - now.getTime()).toBe(48 * H);
    expect(sendWaMessage).toHaveBeenCalledWith(expect.objectContaining({ template: "fu3:en" }));
  });

  it("waits out quiet hours and the contact limit", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due()]);
    policy.checkAutomatedSend.mockResolvedValue({ ok: false, reason: "quiet_hours", notBefore: new Date() });
    const out = await runDetailsChaseSweep(now);
    expect(out.deferred).toBe(1);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("stops when someone on the team has replied", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due()]);
    db.waMessage.count.mockImplementation(async (a: { where: { direction: string } }) => (a.where.direction === "out" ? 1 : 0));
    const out = await runDetailsChaseSweep(now);
    expect(out.stopped).toBe(1);
    expect(db.waDetailsChase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "stopped", stopReason: "team_replied" }) }),
    );
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("stops when a call was logged or the stage moved", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due()]);
    db.leadActivity.count.mockResolvedValue(1);
    await runDetailsChaseSweep(now);
    expect(db.waDetailsChase.updateMany.mock.calls[0][0].data.stopReason).toBe("called");

    vi.clearAllMocks();
    db.leadActivity.count.mockResolvedValue(0);
    db.waMessage.count.mockResolvedValue(0);
    db.waDetailsChase.updateMany.mockResolvedValue({ count: 1 });
    db.waDetailsChase.findMany.mockResolvedValue([due({ lead: { ...due().lead, statusId: "st_fu" } })]);
    await runDetailsChaseSweep(now);
    expect(db.waDetailsChase.updateMany.mock.calls[0][0].data.stopReason).toBe("stage_changed");
  });

  it("ends a chase as replied when a reply slipped past the mirror hook", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due()]);
    db.waMessage.count.mockImplementation(async (a: { where: { direction: string } }) => (a.where.direction === "in" ? 1 : 0));
    await runDetailsChaseSweep(now);
    expect(db.waDetailsChase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "replied" }) }),
    );
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("moves an unanswered lead to the target stage and tells its owner", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due({ sentCount: 4 })]);
    const out = await runDetailsChaseSweep(now);
    expect(out.moved).toBe(1);
    expect(db.lead.updateMany).toHaveBeenCalledWith({ where: { id: "lead1", statusId: "st_new" }, data: { statusId: "st_cnc" } });
    expect(recordLeadActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "STATUS_CHANGED",
        summary: expect.stringMatching(/Not Yet Started → Contacted but not connected/),
      }),
    );
    expect(db.crmNotification.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ userId: "bde1", kind: "wa_details_no_reply" }) }),
    );
    expect(syncPipelineToLeadStatus).toHaveBeenCalledWith({ leadId: "lead1", toCode: "contacted_not_connected" });
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("never overwrites a stage someone changed in between", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due({ sentCount: 4 })]);
    db.lead.updateMany.mockResolvedValue({ count: 0 });
    const out = await runDetailsChaseSweep(now);
    expect(out.stopped).toBe(1);
    expect(db.crmNotification.create).not.toHaveBeenCalled();
  });

  it("waits, without moving, while the target stage is missing", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due({ sentCount: 4 })]);
    db.crmLeadStatus.findUnique.mockResolvedValue(null);
    const out = await runDetailsChaseSweep(now);
    expect(out.moved).toBe(0);
    expect(db.lead.updateMany).not.toHaveBeenCalled();
  });

  it("marks a failed follow-up failed and does not move the lead later", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due()]);
    sendWaMessage.mockResolvedValue({ ok: false, reason: "send_failed", detail: "template paused" });
    const out = await runDetailsChaseSweep(now);
    expect(out.failed).toBe(1);
    expect(db.waDetailsChase.update).toHaveBeenCalledWith({
      where: { id: "ch1" },
      data: expect.objectContaining({ status: "failed", nextActionAt: null }),
    });
  });

  it("drops a follow-up that went stale while the feature was off", async () => {
    db.waDetailsChase.findMany.mockResolvedValue([due({ nextActionAt: new Date(now.getTime() - 100 * H) })]);
    const out = await runDetailsChaseSweep(now);
    expect(out.stopped).toBe(1);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });
});
