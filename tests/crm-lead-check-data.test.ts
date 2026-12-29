import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  crmLeadAssignment: { findMany: vi.fn() },
  crmLeadCheckin: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
  crmNotification: { createMany: vi.fn() },
  crmTask: { create: vi.fn() },
  user: { findMany: vi.fn(), findUnique: vi.fn() },
  waConversation: { upsert: vi.fn() },
  waTemplate: { findFirst: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const settings = vi.hoisted(() => ({ values: {} as Record<string, string> }));
const setSetting = vi.hoisted(() => vi.fn(async (k: string, v: string) => void (settings.values[k] = v)));
vi.mock("@/lib/app-settings", () => ({
  getSetting: vi.fn(async (k: string) => settings.values[k] ?? null),
  setSetting,
}));
const recordLeadActivity = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crm-activity", () => ({ recordLeadActivity }));
vi.mock("@/lib/crm-notify", () => ({ marketingAdminUserIds: vi.fn(async () => ["ma1", "bde1"]) }));
const provider = vi.hoisted(() => ({ key: "cloud" }));
vi.mock("@/lib/wa/registry", () => ({ getWaProvider: vi.fn(async () => provider) }));
const findOrCreateConversationForLead = vi.hoisted(() => vi.fn());
vi.mock("@/lib/wa/mirror", () => ({ findOrCreateConversationForLead }));
const sendWaMessage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/wa/send", () => ({ sendWaMessage }));
const policy = vi.hoisted(() => ({ checkAutomatedSend: vi.fn(), logAutomatedSend: vi.fn(async () => undefined) }));
vi.mock("@/lib/wa/send-policy", () => policy);

import { handleLeadCheckinReply, runLeadCheckSweep, sendLeadCheckTest } from "@/lib/crm-lead-check-data";
import type { WaInboundMessage } from "@/lib/wa/inbound";

const H = 3_600_000;
const now = new Date("2026-12-03T06:00:00Z");
const since = new Date("2026-12-01T00:00:00Z");

function assignment(patch: Record<string, unknown> = {}) {
  return {
    id: "as1",
    leadId: "lead1",
    userId: "bde1",
    assignedAt: new Date(now.getTime() - 25 * H),
    lead: {
      candidateName: "ANU JOSEPH",
      phoneE164: "+919800000000",
      assignedToId: "bde1",
      whatsappUndeliverableAt: null,
      status: { kind: "active", parked: false },
      service: { isStudyAbroad: false },
    },
    user: { isActive: true, username: "arya", leadPulseRole: { role: "l2", active: true, displayName: "Arya M", leadCheck: "on", leadCheckDecidedAt: null } },
    ...patch,
  };
}

function uniqueViolation() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
}

beforeEach(() => {
  vi.clearAllMocks();
  provider.key = "cloud";
  settings.values = { lead_check_enabled: "1", lead_check_since: since.toISOString() };
  db.crmLeadAssignment.findMany.mockResolvedValue([assignment()]);
  db.crmLeadCheckin.create.mockResolvedValue({ id: "ck1" });
  db.crmLeadCheckin.update.mockResolvedValue({});
  db.waTemplate.findFirst.mockResolvedValue({ spec: { body: "Hi {{1}}, has {{2}} contacted you?" } });
  findOrCreateConversationForLead.mockResolvedValue({ ok: true, conversationId: "conv1" });
  sendWaMessage.mockResolvedValue({ ok: true, messageId: "m1", providerMessageId: "wamid.CHECKIN" });
  policy.checkAutomatedSend.mockResolvedValue({ ok: true });
});

describe("runLeadCheckSweep", () => {
  it("does nothing while switched off", async () => {
    settings.values = {};
    const out = await runLeadCheckSweep(now);
    expect(out.enabled).toBe(false);
    expect(db.crmLeadAssignment.findMany).not.toHaveBeenCalled();
  });

  it("stamps the start time on its first run and asks nobody from before", async () => {
    settings.values = { lead_check_enabled: "1" };
    const out = await runLeadCheckSweep(now);
    expect(setSetting).toHaveBeenCalledWith("lead_check_since", now.toISOString());
    expect(db.crmLeadAssignment.findMany).not.toHaveBeenCalled();
    expect(out.sent).toBe(0);
  });

  it("refuses to run on a provider that cannot send templates with buttons", async () => {
    provider.key = "wabis";
    const out = await runLeadCheckSweep(now);
    expect(out.note).toMatch(/Cloud API/);
    expect(db.crmLeadAssignment.findMany).not.toHaveBeenCalled();
  });

  it("looks only at open assignments since go-live whose time has come", async () => {
    await runLeadCheckSweep(now);
    const where = db.crmLeadAssignment.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      endedAt: null,
      checkin: null,
      assignedAt: { gte: since, lte: new Date(now.getTime() - 24 * H) },
      // L2 only, active in both places, and turned on by the Marketing Admin.
      user: { isActive: true, leadPulseRole: { is: { role: "l2", active: true, leadCheck: "on" } } },
    });
  });

  it("doesn't dig up months of old assignments when a consultant is turned back on", async () => {
    settings.values.lead_check_since = "2026-06-01T00:00:00.000Z";
    await runLeadCheckSweep(now);
    const { gte, lte } = db.crmLeadAssignment.findMany.mock.calls[0][0].where.assignedAt;
    expect((lte.getTime() - gte.getTime()) / H).toBe(48 + 7 * 24);
  });

  it("asks only about leads falling due after the consultant was turned on", async () => {
    const turnedOn = (at: Date) => ({ ...assignment().user, leadPulseRole: { ...assignment().user.leadPulseRole, leadCheckDecidedAt: at } });
    db.crmLeadAssignment.findMany.mockResolvedValue([assignment({ user: turnedOn(new Date(now.getTime() - 2 * H)) })]);
    expect(await runLeadCheckSweep(now)).toMatchObject({ sent: 1, skipped: 0 }); // due an hour ago
    vi.clearAllMocks();
    db.crmLeadAssignment.findMany.mockResolvedValue([assignment({ user: turnedOn(now) })]);
    expect(await runLeadCheckSweep(now)).toMatchObject({ sent: 0, skipped: 1 });
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("claims the row, sends the template with button payloads, and records it", async () => {
    const out = await runLeadCheckSweep(now);
    expect(out).toMatchObject({ sent: 1, skipped: 0, failed: 0, deferred: 0 });
    expect(db.crmLeadCheckin.create).toHaveBeenCalledWith({
      data: { assignmentId: "as1", leadId: "lead1", userId: "bde1", status: "sending" },
      select: { id: true },
    });
    expect(sendWaMessage).toHaveBeenCalledWith({
      conversationId: "conv1",
      sentById: null,
      template: "lead_check_24h:en",
      templateParams: {
        "1": "Anu",
        "2": "Arya",
        "button.0.payload": "lhc:ck1:satisfied",
        "button.1.payload": "lhc:ck1:need_info",
        "button.2.payload": "lhc:ck1:not_contacted",
      },
      renderedBody: "Hi Anu, has Arya contacted you?",
      recordActivity: false,
    });
    expect(db.crmLeadCheckin.update).toHaveBeenLastCalledWith({
      where: { id: "ck1" },
      data: { status: "sent", sentAt: now, conversationId: "conv1", providerMessageId: "wamid.CHECKIN" },
    });
    expect(policy.logAutomatedSend).toHaveBeenCalledWith(expect.objectContaining({ source: "checkin", purpose: "service" }));
    expect(recordLeadActivity).toHaveBeenCalledWith(expect.objectContaining({ type: "LEAD_CHECKIN_SENT", leadId: "lead1" }));
  });

  it("records a skip with its reason and sends nothing", async () => {
    db.crmLeadAssignment.findMany.mockResolvedValue([
      assignment({ lead: { ...assignment().lead, status: { kind: "won", parked: false } } }),
    ]);
    const out = await runLeadCheckSweep(now);
    expect(out.skipped).toBe(1);
    expect(db.crmLeadCheckin.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "skipped", detail: "The lead is already enrolled." }),
    });
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("waits out quiet hours without writing a row", async () => {
    policy.checkAutomatedSend.mockResolvedValue({ ok: false, reason: "quiet_hours", notBefore: now });
    const out = await runLeadCheckSweep(now);
    expect(out.deferred).toBe(1);
    expect(db.crmLeadCheckin.create).not.toHaveBeenCalled();
  });

  it("never messages an opted-out number", async () => {
    policy.checkAutomatedSend.mockResolvedValue({ ok: false, reason: "opted_out" });
    const out = await runLeadCheckSweep(now);
    expect(out.skipped).toBe(1);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("sends nothing when another sweep already claimed the assignment", async () => {
    db.crmLeadCheckin.create.mockRejectedValue(uniqueViolation());
    const out = await runLeadCheckSweep(now);
    expect(out.sent).toBe(0);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("marks a refused send as failed with Meta's reason", async () => {
    sendWaMessage.mockResolvedValue({ ok: false, reason: "send_failed", detail: "Template not approved" });
    const out = await runLeadCheckSweep(now);
    expect(out.failed).toBe(1);
    expect(db.crmLeadCheckin.update).toHaveBeenLastCalledWith({
      where: { id: "ck1" },
      data: { status: "failed", detail: "Template not approved" },
    });
  });

  it("fails cleanly when the number's thread belongs to another lead", async () => {
    findOrCreateConversationForLead.mockResolvedValue({ ok: false, reason: "linked_elsewhere", otherLeadId: "lead9" });
    const out = await runLeadCheckSweep(now);
    expect(out.failed).toBe(1);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });
});

describe("handleLeadCheckinReply", () => {
  const tap = (patch: Partial<WaInboundMessage> = {}): WaInboundMessage => ({
    from: "919800000000",
    providerMessageId: "wamid.TAP",
    type: "button",
    body: "Not contacted yet",
    mediaId: null,
    mediaMime: null,
    fileName: null,
    occurredAt: now,
    leadId: null,
    unsupportedType: null,
    buttonPayload: "lhc:ck1:not_contacted",
    contextId: "wamid.CHECKIN",
    ...patch,
  });
  const checkin = (patch: Record<string, unknown> = {}) => ({
    id: "ck1",
    leadId: "lead1",
    userId: "bde1",
    conversationId: "conv1",
    answer: null,
    assignment: { firstContactedAt: new Date(now.getTime() - 20 * H) },
    lead: { candidateName: "Anu Joseph" },
    user: { isActive: true, username: "arya", leadPulseRole: { displayName: "Arya M", active: true } },
    ...patch,
  });

  beforeEach(() => {
    db.crmLeadCheckin.findUnique.mockResolvedValue(checkin());
    db.crmLeadCheckin.findFirst.mockResolvedValue(null);
    db.crmLeadCheckin.updateMany.mockResolvedValue({ count: 1 });
    db.user.findMany.mockResolvedValue([{ id: "adm1" }]);
    sendWaMessage.mockResolvedValue({ ok: true, messageId: "m2", providerMessageId: "wamid.THANKS" });
  });

  it("ignores anything that is not a button tap", async () => {
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg: tap({ type: "text" }), now })).toBe(false);
    expect(db.crmLeadCheckin.findUnique).not.toHaveBeenCalled();
  });

  it("records 'not contacted', flags the CRM mismatch, thanks, alerts and raises a call task", async () => {
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg: tap(), now })).toBe(true);
    expect(db.crmLeadCheckin.updateMany).toHaveBeenCalledWith({
      where: { id: "ck1", answer: null },
      data: { answer: "not_contacted", answerText: "Not contacted yet", answeredAt: now, crmContactedAtAnswer: true },
    });
    expect(recordLeadActivity).toHaveBeenCalledWith(
      expect.objectContaining({ type: "LEAD_CHECKIN_ANSWER", summary: expect.stringMatching(/CRM shows contact/) }),
    );
    expect(sendWaMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv1", sentById: null, body: expect.stringMatching(/^Sorry about that, Anu\./) }),
    );
    const recipients = db.crmNotification.createMany.mock.calls[0][0].data.map((d: { userId: string }) => d.userId);
    // The owner once, the Marketing Admin, and the Admin — the owner is not also alerted as a manager.
    expect(recipients.sort()).toEqual(["adm1", "bde1", "ma1"]);
    expect(db.crmTask.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ leadId: "lead1", assignedToId: "bde1", priority: "high", dueAt: new Date(now.getTime() + H) }),
    });
  });

  it("asks nothing more of anyone on 'satisfied'", async () => {
    const msg = tap({ body: "Yes, I'm satisfied", buttonPayload: "lhc:ck1:satisfied" });
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg, now })).toBe(true);
    expect(sendWaMessage).toHaveBeenCalledTimes(1); // the thank-you only
    expect(db.crmNotification.createMany).not.toHaveBeenCalled();
    expect(db.crmTask.create).not.toHaveBeenCalled();
  });

  it("alerts only the owner on 'need more info'", async () => {
    const msg = tap({ body: "Yes, need more info", buttonPayload: "lhc:ck1:need_info" });
    await handleLeadCheckinReply({ conversationId: "conv1", msg, now });
    const data = db.crmNotification.createMany.mock.calls[0][0].data;
    expect(data.map((d: { userId: string }) => d.userId)).toEqual(["bde1"]);
    expect(db.crmTask.create).not.toHaveBeenCalled();
  });

  it.each([
    ["login", { isActive: false, username: "arya", leadPulseRole: { displayName: "Arya M", active: true } }],
    ["roster entry", { isActive: true, username: "arya", leadPulseRole: { displayName: "Arya M", active: false } }],
  ])("tells the managers instead when the consultant's %s has been switched off since", async (_what, user) => {
    db.crmLeadCheckin.findUnique.mockResolvedValue(checkin({ userId: "bde9", user }));
    const msg = tap({ body: "Yes, need more info", buttonPayload: "lhc:ck1:need_info" });
    await handleLeadCheckinReply({ conversationId: "conv1", msg, now });
    const data = db.crmNotification.createMany.mock.calls[0][0].data;
    expect(data.map((d: { userId: string }) => d.userId).sort()).toEqual(["adm1", "bde1", "ma1"]); // bde1 is a Marketing Admin here
    expect(sendWaMessage.mock.calls[0][0].body).not.toMatch(/Arya/);
    await handleLeadCheckinReply({ conversationId: "conv1", msg: tap(), now });
    expect(db.crmTask.create).not.toHaveBeenCalled();
  });

  it("keeps the first answer and swallows a second tap", async () => {
    db.crmLeadCheckin.findUnique.mockResolvedValue(checkin({ answer: "satisfied" }));
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg: tap(), now })).toBe(true);
    expect(db.crmLeadCheckin.updateMany).not.toHaveBeenCalled();
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("never lets a tap on one thread answer another thread's check-in", async () => {
    expect(await handleLeadCheckinReply({ conversationId: "convX", msg: tap(), now })).toBe(false);
    expect(db.crmLeadCheckin.updateMany).not.toHaveBeenCalled();
  });

  it("matches by the replied-to message, then by button text, when the payload is missing", async () => {
    const msg = tap({ buttonPayload: "Not contacted yet" });
    db.crmLeadCheckin.findUnique.mockImplementation(async ({ where }: { where: Record<string, string> }) =>
      where.providerMessageId === "wamid.CHECKIN" ? checkin() : null,
    );
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg, now })).toBe(true);
    expect(db.crmLeadCheckin.updateMany.mock.calls[0][0].data.answer).toBe("not_contacted");
  });

  it("falls back to the thread's open check-in only when the tap names no message", async () => {
    db.crmLeadCheckin.findUnique.mockResolvedValue(null);
    db.crmLeadCheckin.findFirst.mockResolvedValue(checkin());
    const bare = tap({ buttonPayload: null, contextId: null, body: "Yes, need more info" });
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg: bare, now })).toBe(true);
    expect(db.crmLeadCheckin.updateMany.mock.calls[0][0].data.answer).toBe("need_info");

    vi.clearAllMocks();
    db.crmLeadCheckin.findUnique.mockResolvedValue(null);
    const otherMessage = tap({ buttonPayload: "Need more info", body: "Need more info", contextId: "wamid.BROADCAST" });
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg: otherMessage, now })).toBe(false);
    expect(db.crmLeadCheckin.findFirst).not.toHaveBeenCalled();
  });

  it("does not mistake an unrelated tap for an answer", async () => {
    db.crmLeadCheckin.findUnique.mockResolvedValue(null);
    const msg = tap({ buttonPayload: "Interested", body: "Interested", contextId: "wamid.BROADCAST" });
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg, now })).toBe(false);
  });

  it("does nothing when a redelivery already recorded the answer", async () => {
    db.crmLeadCheckin.updateMany.mockResolvedValue({ count: 0 });
    expect(await handleLeadCheckinReply({ conversationId: "conv1", msg: tap(), now })).toBe(true);
    expect(sendWaMessage).not.toHaveBeenCalled();
    expect(db.crmNotification.createMany).not.toHaveBeenCalled();
  });
});

describe("runLeadCheckSweep resilience", () => {
  it("fails one check-in on an unexpected error and carries on with the next", async () => {
    db.crmLeadAssignment.findMany.mockResolvedValue([assignment(), assignment({ id: "as2", leadId: "lead2" })]);
    db.crmLeadCheckin.create.mockResolvedValueOnce({ id: "ck1" }).mockResolvedValueOnce({ id: "ck2" });
    findOrCreateConversationForLead.mockRejectedValueOnce(new Error("db hiccup"));
    const out = await runLeadCheckSweep(now);
    expect(out).toMatchObject({ sent: 1, failed: 1 });
    expect(db.crmLeadCheckin.update).toHaveBeenCalledWith({
      where: { id: "ck1" },
      data: { status: "failed", detail: "Unexpected error: db hiccup" },
    });
  });
});

describe("test send from Settings", () => {
  const thanks = { satisfied: "Thanks {first_name} from {consultant}", need_info: "Info soon, {first_name}", not_contacted: "Sorry" };

  beforeEach(() => {
    settings.values.lead_check_thanks = JSON.stringify(thanks);
    db.user.findUnique.mockResolvedValue({ username: "admin", leadPulseRole: null });
    db.waConversation.upsert.mockResolvedValue({ id: "convT" });
  });

  it("goes through the number's chat, with buttons that name the sender and no check-in row", async () => {
    const out = await sendLeadCheckTest({ toE164: "+919800000009", template: "lead_check_24h:en", userId: "u_admin" });
    expect(out.ok).toBe(true);
    expect(db.waConversation.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { phoneE164: "+919800000009" }, update: {} }));
    expect(sendWaMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "convT",
        sentById: null,
        recordActivity: false,
        renderedBody: "Hi Test, has Admin contacted you?",
        templateParams: expect.objectContaining({ "button.1.payload": "lhc:test-u_admin:need_info" }),
      }),
    );
    expect(db.crmLeadCheckin.create).not.toHaveBeenCalled();
    expect(policy.logAutomatedSend).not.toHaveBeenCalled();
  });

  it("passes on Meta's reason when the send is refused", async () => {
    sendWaMessage.mockResolvedValue({ ok: false, reason: "send_failed", detail: "132001: does not exist in en" });
    expect(await sendLeadCheckTest({ toE164: "+919800000009", template: "x:en", userId: "u_admin" })).toEqual({
      ok: false,
      detail: "132001: does not exist in en",
    });
  });

  it("answers a tap with the thank-you and records, alerts and raises nothing", async () => {
    const msg = { type: "button", body: "Not contacted yet", buttonPayload: "lhc:test-u_admin:satisfied", contextId: "wamid.T" } as WaInboundMessage;
    expect(await handleLeadCheckinReply({ conversationId: "convT", msg, now })).toBe(true);
    expect(sendWaMessage).toHaveBeenCalledWith({
      conversationId: "convT",
      sentById: null,
      body: "Thanks Test from Admin",
      recordActivity: false,
    });
    expect(db.crmLeadCheckin.findUnique).not.toHaveBeenCalled();
    expect(db.crmLeadCheckin.updateMany).not.toHaveBeenCalled();
    expect(db.crmNotification.createMany).not.toHaveBeenCalled();
    expect(db.crmTask.create).not.toHaveBeenCalled();
    expect(recordLeadActivity).not.toHaveBeenCalled();
  });
});
