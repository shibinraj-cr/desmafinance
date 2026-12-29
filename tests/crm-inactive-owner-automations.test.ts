/**
 * No automation works for an inactive consultant: the intro retry, the
 * re-marketing drip, the task reminders, the re-inquiry task and the lifecycle
 * sweep's bell. Prisma and the
 * senders are mocked; the engines run for real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const d = {
    user: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
    lead: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    leadActivity: { create: vi.fn(), createMany: vi.fn(), findFirst: vi.fn() },
    leadPulseRole: { findUnique: vi.fn() },
    crmLeadStatus: { findUnique: vi.fn(), findMany: vi.fn() },
    crmTask: { findUnique: vi.fn(), create: vi.fn() },
    waTemplate: { findFirst: vi.fn() },
    crmNotification: { create: vi.fn(), createMany: vi.fn() },
    crmRemarketingCampaign: { findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    crmTaskReminder: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    crmWebhookDelivery: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    wabisWebhookEndpoint: { findFirst: vi.fn() },
    waMessage: { create: vi.fn() },
    waConversation: { update: vi.fn() },
    $transaction: vi.fn(),
  };
  return d;
});
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const settings = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("@/lib/app-settings", async (orig) => ({
  ...(await orig<typeof import("@/lib/app-settings")>()),
  getSetting: vi.fn(async (k: string) => settings.values[k] ?? null),
}));
const sendTemplate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/wa/cloud-provider", () => ({
  cloudProvider: {
    sendTemplate,
    listTemplates: vi.fn(async () => [
      { name: "touch1", language: "en", variableCount: 0, body: "Hi" },
      { name: "touch2", language: "en", variableCount: 0, body: "Hi" },
      { name: "named", language: "en", variableCount: 1, body: "Your consultant is {{1}}" },
    ]),
  },
  isCloudConfigured: vi.fn(async () => true),
  renderTemplatePreview: () => "Hi",
}));
vi.mock("@/lib/wa/send-policy", () => ({
  checkAutomatedSend: vi.fn(async () => ({ ok: true })),
  logAutomatedSend: vi.fn(),
  isPhoneOptedOut: vi.fn(async () => false),
}));
vi.mock("@/lib/wa/mirror", () => ({ findOrCreateConversationForLead: vi.fn(async () => ({ ok: true, conversationId: "conv1" })) }));
vi.mock("@/lib/wa/reply-state", () => ({ markAutomatedSend: vi.fn() }));
const sendWaMessage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/wa/send", () => ({ sendWaMessage }));
vi.mock("@/lib/crm-activity", () => ({ recordLeadActivity: vi.fn() }));
vi.mock("@/lib/crm-assign", () => ({ releaseLeads: vi.fn(async (l: unknown[]) => l.length) }));

import { attemptDelivery, enqueueStudyAbroadWebhook, requeueDelivery } from "@/lib/crm-webhook";
import { handleRemarketingReply, runRemarketingScheduler } from "@/lib/crm-remarketing";
import { drainTaskReminders } from "@/lib/crm-task-reminders-engine";
import { recordReInquiry } from "@/lib/crm-reinquiry";
import { runLifecycleSweep } from "@/lib/crm-lifecycle";

type Person = { isActive: boolean; leadPulseRole: { active: boolean } | null };
/** The team; a test changes who is active by changing this. */
const people: Record<string, Person> = {};
const ACTIVE: Person = { isActive: true, leadPulseRole: { active: true } };
const INACTIVE: [string, Person][] = [
  ["login off", { isActive: false, leadPulseRole: { active: true } }],
  ["roster off", { isActive: true, leadPulseRole: { active: false } }],
];
const NO_ROSTER: Person = { isActive: true, leadPulseRole: null };

const bells = () =>
  db.crmNotification.createMany.mock.calls.flatMap((c) => (c[0] as { data: { userId: string; kind: string; title: string; body: string }[] }).data);

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(people)) delete people[k];
  people.bde1 = ACTIVE;
  people.bde2 = ACTIVE;
  db.user.findUnique.mockImplementation(async (a: { where: { id: string } }) => people[a.where.id] ?? null);
  // By id: the drip's owner lookup. Otherwise: marketingAdminUserIds.
  db.user.findMany.mockImplementation(async (a: { where: { id?: { in: string[] } } }) =>
    a.where.id ? a.where.id.in.filter((id) => people[id]).map((id) => ({ id, ...people[id] })) : [{ id: "ma1" }],
  );
  db.user.findFirst.mockImplementation(async (a: { where: { id: string } }) => {
    const p = people[a.where.id];
    return p?.isActive && p.leadPulseRole?.active !== false ? { id: a.where.id } : null;
  });
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  sendTemplate.mockResolvedValue({ ok: true, providerMessageId: "wamid.1", status: 200, body: "ok" });
  sendWaMessage.mockResolvedValue({ ok: true, providerMessageId: "wamid.2" });
  db.crmRemarketingCampaign.updateMany.mockResolvedValue({ count: 1 });
  db.leadActivity.findFirst.mockResolvedValue(null);
  db.crmTaskReminder.updateMany.mockResolvedValue({ count: 1 });
  db.crmWebhookDelivery.updateMany.mockResolvedValue({ count: 1 });
});

describe("consultant intro retry (attemptDelivery)", () => {
  let ownerId: string | null;
  const update = () => db.crmWebhookDelivery.update.mock.calls[0][0].data as Record<string, unknown>;
  beforeEach(() => {
    ownerId = "bde1";
    settings.values = { wa_lead_assigned_cloud_enabled: "1" };
    db.lead.findUnique.mockImplementation(async () => ({ assignedToId: ownerId, whatsappOptedOutAt: null, phoneE164: "+919800000000" }));
    db.crmWebhookDelivery.findUnique.mockResolvedValue({
      id: "d1",
      event: "lead_assigned",
      dedupeKey: "lead_assigned:lead1:bde1",
      leadId: "lead1",
      assigneeUserId: "bde1",
      payload: { phone: "919800000000", agent: "BDE One", agent_phone: "+910000000000" },
      attempts: 2,
      maxAttempts: 5,
      url: "cloud:x",
      endpointLabel: null,
    });
  });

  it("sends for an active owner, but not for one no longer on the roster", async () => {
    db.leadPulseRole.findUnique.mockResolvedValue({
      role: "l2", active: true, displayName: "BDE One", sendAssignIntro: true, assignIntroPending: false, user: { isActive: true },
    });
    expect(await attemptDelivery("d1")).toBe(true);
    people.bde1 = NO_ROSTER;
    db.leadPulseRole.findUnique.mockResolvedValue(null);
    expect(await attemptDelivery("d1")).toBe(false);
    expect(sendTemplate).toHaveBeenCalledTimes(1);
  });

  it.each(INACTIVE)("finishes the row unsent when the consultant is inactive (%s)", async (_n, person) => {
    people.bde1 = person;
    expect(await attemptDelivery("d1")).toBe(false);
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(update()).toMatchObject({ status: "failed", nextAttemptAt: null, responseBody: "Not sent — the consultant is not active." });
    // The key is given up, so assigning the lead to them again can introduce them.
    expect(update().dedupeKey).not.toBe("lead_assigned:lead1:bde1");
  });

  it("finishes the row unsent when the lead moved to someone else, or to nobody", async () => {
    for (const next of ["bde2", null]) {
      db.crmWebhookDelivery.update.mockClear();
      ownerId = next;
      expect(await attemptDelivery("d1")).toBe(false);
      expect(update()).toMatchObject({ status: "failed", responseBody: "Not sent — the lead no longer belongs to this consultant." });
    }
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it("a queued re-marketing touch naming an inactive consultant is not sent, and keeps its key", async () => {
    const row = await db.crmWebhookDelivery.findUnique();
    db.crmWebhookDelivery.findUnique.mockResolvedValue({ ...row, event: "remarketing_touch", dedupeKey: "remarketing_touch:c1:1" });
    people.bde1 = INACTIVE[0][1];
    expect(await attemptDelivery("d1")).toBe(false);
    expect(update()).toEqual({ status: "failed", nextAttemptAt: null, responseBody: "Not sent — the consultant is not active." });
  });

  it("can't be re-sent by hand once given up", async () => {
    people.bde1 = INACTIVE[0][1];
    await attemptDelivery("d1");
    const row = await db.crmWebhookDelivery.findUnique();
    db.crmWebhookDelivery.findUnique.mockResolvedValue({ ...row, ...update() });
    people.bde1 = ACTIVE; // back, and with the lead: a new assignment is what introduces them
    expect(await requeueDelivery("d1")).toMatchObject({ requeued: false, reason: expect.stringContaining("Unassign the lead, then assign it again") });
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it("the study-abroad button says why instead of queueing", async () => {
    settings.values.wabis_webhook_enabled = "1";
    people.bde1 = INACTIVE[0][1];
    const r = await enqueueStudyAbroadWebhook({
      leadId: "lead1", assigneeUserId: "bde1", candidateName: "Sample Lead", phone: "9800000000", email: null,
      source: null, service: null, status: null, agentDisplayName: "BDE One", agentPhone: null,
    });
    expect(r).toEqual({ ok: false, state: "error", message: "Not sent — the consultant is not active." });
    expect(db.crmWebhookDelivery.create).not.toHaveBeenCalled();
  });
});

describe("re-marketing drip", () => {
  const campaign = (id: string, assignedToId: string | null, ownerUserId: string | null = null) => ({
    id,
    leadId: `lead-${id}`,
    ownerUserId,
    startedAt: new Date(Date.now() - 6 * 86_400_000),
    touch1SentAt: null, touch2SentAt: null, touch3SentAt: null, touch4SentAt: null,
    lead: {
      id: `lead-${id}`, candidateName: "Sample Lead", phone: `98000000${id}`, phoneE164: `+9198000000${id}`, email: null, assignedToId,
      whatsappUndeliverableAt: null, whatsappUndeliverableReason: null, whatsappOptedOutAt: null,
      status: { code: "re_marketing" }, source: null, service: null,
    },
  });
  beforeEach(() => {
    settings.values = { wabis_remarketing_enabled: "1", remarketing_transport: "cloud", remarketing_templates: "touch1:en" };
  });
  const run = async (...c: ReturnType<typeof campaign>[]) => {
    db.crmRemarketingCampaign.findMany.mockResolvedValue(c);
    return runRemarketingScheduler();
  };

  it("sends for an active owner, one with no roster row, and an unowned lead", async () => {
    people.bde2 = NO_ROSTER;
    expect(await run(campaign("01", "bde1"), campaign("02", "bde2"), campaign("03", null))).toMatchObject({ touchesSent: 3, deferred: 0 });
  });

  it.each(INACTIVE)("holds the touch, unstamped, while the owner is inactive (%s)", async (_n, person) => {
    people.bde1 = person;
    // Judged on the lead's owner now, not who had it when the campaign opened.
    expect(await run(campaign("01", "bde1"), campaign("03", "bde2", "bde1"))).toMatchObject({ touchesSent: 1, deferred: 1 });
    expect(db.crmRemarketingCampaign.update.mock.calls.map((c) => c[0].where.id)).toEqual(["03"]);
    expect(db.crmWebhookDelivery.create).toHaveBeenCalledTimes(1);
  });

  it("on an unowned lead, holds only a touch that would name the campaign's inactive owner", async () => {
    people.bde1 = INACTIVE[0][1];
    const unowned = () => campaign("02", null, "bde1");
    expect(await run(unowned())).toMatchObject({ touchesSent: 1, deferred: 0 });
    settings.values = { ...settings.values, remarketing_templates: "named:en", remarketing_template_params: "agent" };
    expect(await run(unowned())).toMatchObject({ touchesSent: 0, deferred: 1 });
    settings.values.remarketing_template_params = "first_name, agent"; // the template has one variable
    expect(await run(unowned())).toMatchObject({ touchesSent: 1, deferred: 0 });
    settings.values.remarketing_transport = "wabis"; // its payload always carries the agent
    expect(await run(unowned())).toMatchObject({ touchesSent: 0, deferred: 1 });
  });

  it("stops the clock while held, so later touches keep their gaps, and leaves other drips' dates alone", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-01T06:00:00Z") });
    try {
      const DAY = 86_400_000;
      settings.values.remarketing_templates = "touch1:en\ntouch1:en\ntouch2:en";
      const at = (d: number) => new Date(Date.parse("2026-12-01T06:00:00Z") + d * DAY);
      // Touch 1 went out on day 5; the consultant leaves, and touch 2 comes due on day 19.
      const drip = { ...campaign("01", "bde1"), startedAt: at(0), touch1SentAt: at(5) as Date | null, touch2SentAt: null as Date | null };
      db.crmRemarketingCampaign.updateMany.mockImplementation(async (a: { where: { id: { in: string[] }; startedAt: { lt: Date } }; data: { startedAt: Date } }) => {
        if (a.where.id.in.includes(drip.id) && drip.startedAt < a.where.startedAt.lt) drip.startedAt = a.data.startedAt;
      });
      db.crmRemarketingCampaign.update.mockImplementation(async (a: { data: object }) => Object.assign(drip, a.data));
      const day = async (d: number) => {
        vi.setSystemTime(at(d));
        return (await run(drip as never)).touchesSent;
      };
      people.bde1 = INACTIVE[0][1];
      for (let d = 18; d <= 40; d++) expect(await day(d)).toBe(0);
      people.bde1 = ACTIVE;
      expect(await day(41)).toBe(1);
      expect(drip.touch2SentAt).toEqual(at(41));
      // Touch 3 was due on day 33 of the old clock; it waits its 14 days instead.
      for (let d = 42; d <= 53; d++) expect(await day(d)).toBe(0);
      expect((await day(54)) + (await day(55))).toBe(1);

      db.crmRemarketingCampaign.updateMany.mockClear();
      await run(campaign("02", "bde2"));
      expect(db.crmRemarketingCampaign.updateMany).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the held touch once the lead has an active consultant", async () => {
    people.bde1 = INACTIVE[0][1];
    expect((await run(campaign("01", "bde1", "bde1"))).touchesSent).toBe(0);
    expect((await run(campaign("01", "bde2", "bde1"))).touchesSent).toBe(1);
    expect(db.crmRemarketingCampaign.update.mock.calls[0][0].data).toHaveProperty("touch1SentAt");
  });

  describe("reply bell", () => {
    beforeEach(() => {
      db.lead.findUnique.mockResolvedValue({ id: "lead1", candidateName: "Sample Lead", assignedToId: "bde1", status: { code: "re_marketing", label: "Re-marketing" } });
      db.crmLeadStatus.findUnique.mockResolvedValue({ id: "st_fu", label: "Follow-Up" });
      db.crmRemarketingCampaign.findFirst.mockResolvedValue(null);
    });
    it("rings the active owner", async () => {
      await handleRemarketingReply({ leadId: "lead1", text: "yes" });
      expect(bells()).toEqual([expect.objectContaining({ userId: "bde1", kind: "remarketing_response" })]);
      expect(bells()[0].body).toContain("your re-marketing campaign");
    });
    it.each(INACTIVE)("rings the Marketing Admin when the owner is inactive (%s)", async (_n, person) => {
      people.bde1 = person;
      await handleRemarketingReply({ leadId: "lead1", text: "yes" });
      expect(bells().map((b) => b.userId)).toEqual(["ma1"]);
      expect(bells()[0].body).toContain("not active");
    });
  });
});

describe("task reminders", () => {
  const now = new Date("2026-12-22T06:00:00Z"); // 11:30 IST, inside the send window
  const HOUR = 3_600_000;
  const ARMED_AT = new Date(now.getTime() - 48 * HOUR);
  type Row = { id: string; assignee: string | null; owner: string | null; fireAt: Date; status: string };
  let rows: Row[];
  const row = (id: string, assignee: string | null, owner: string | null = assignee, ageHours = 2): Row => ({
    id, assignee, owner, fireAt: new Date(now.getTime() - ageHours * HOUR), status: "pending",
  });
  const person = (id: string | null) => (id ? { username: id, ...people[id] } : null);
  /** The row as the drain's `where` sees it. */
  const view = (r: Row) => ({
    status: r.status,
    fireAt: r.fireAt,
    task: { assignedToId: r.assignee, assignedTo: person(r.assignee) },
    lead: { assignedToId: r.owner, assignedTo: person(r.owner) },
  });
  /** Just enough of Prisma's `where` for the drain's query. */
  const matches = (value: unknown, where: unknown): boolean => {
    if (where === null || typeof where !== "object") return value === where;
    if (value === null || value === undefined) return false;
    return Object.entries(where).every(([k, w]) => {
      if (k === "OR") return (w as unknown[]).some((x) => matches(value, x));
      if (k === "lt") return (value as Date) < (w as Date);
      if (k === "lte") return (value as Date) <= (w as Date);
      return matches((value as Record<string, unknown>)[k], w);
    });
  };
  const due = (where: unknown) => rows.filter((r) => matches(view(r), where)).sort((a, b) => +a.fireAt - +b.fireAt);
  const statuses = () => Object.fromEntries(rows.map((r) => [r.id, r.status]));

  beforeEach(() => {
    settings.values = { crm_task_reminder_enabled: "1", crm_task_reminder_wa_template: "task_reminder:en", crm_task_reminder_wa_variables: '{"1":"consultant"}', crm_task_reminder_consultants: "bde1,bde2,bde3" };
    db.crmTaskReminder.findMany.mockImplementation(async (a: { where: unknown; take: number }) =>
      due(a.where).slice(0, a.take).map((r) => ({
        id: r.id, channel: "whatsapp", leadId: `lead-${r.id}`, taskId: `task-${r.id}`, fireAt: r.fireAt,
        templateName: "task_reminder:en", templateParams: { 1: "bde1" }, subject: null, body: "Your consultant is bde1", attempts: 0,
        updatedAt: ARMED_AT,
      })),
    );
    db.crmTaskReminder.count.mockImplementation(async (a: { where: unknown }) => due(a.where).length);
    db.crmTaskReminder.findFirst.mockResolvedValue(null);
    db.waTemplate.findFirst.mockResolvedValue({ spec: { body: "Your consultant is {{1}}" } });
    db.crmTaskReminder.update.mockImplementation(async (a: { where: { id: string }; data: { status: string } }) => {
      rows.find((r) => r.id === a.where.id)!.status = a.data.status;
    });
    db.crmTask.findUnique.mockImplementation(async (a: { where: { id: string } }) => {
      const r = rows.find((x) => `task-${x.id}` === a.where.id)!;
      return {
        id: a.where.id, subject: "Send documents", dueAt: r.fireAt, status: "open", leadId: `lead-${r.id}`,
        assignedToId: r.assignee, assignedTo: person(r.assignee),
        lead: {
          id: `lead-${r.id}`, candidateName: "Sample Lead", email: null, phoneE164: "+919800000000", campaign: null,
          whatsappOptedOutAt: null, whatsappUndeliverableAt: null, status: { kind: "active" }, service: null,
          qualification: null, qualificationOther: null, assignedToId: r.owner, assignedTo: person(r.owner),
        },
      };
    });
  });

  it("sends for an active consultant, one with no roster row, and a task on an unowned lead", async () => {
    people.bde3 = NO_ROSTER;
    rows = [row("a", "bde1"), row("b", "bde3"), row("c", "bde2", null)];
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ a: "sent", b: "sent", c: "sent" });
  });

  it.each(INACTIVE)("leaves the row pending while the assignee or the lead's owner is inactive (%s)", async (_n, p) => {
    people.bde1 = p;
    rows = [row("task", "bde1", "bde2"), row("lead", "bde2", "bde1")];
    const out = await drainTaskReminders(now);
    expect(statuses()).toEqual({ task: "pending", lead: "pending" });
    expect(out).toMatchObject({ sent: 0, skipped: 0, cancelled: 0 });
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("holds a row whose consultant is switched off after the batch was read", async () => {
    rows = [row("a", "bde1")];
    db.crmTaskReminder.count.mockImplementation(async () => {
      people.bde1 = INACTIVE[0][1]; // between the read and the send
      return 1;
    });
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ a: "pending" });
    people.bde1 = ACTIVE;
    db.crmTaskReminder.count.mockImplementation(async () => {
      rows[0].assignee = rows[0].owner = null; // released to the pool instead
      return 1;
    });
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ a: "pending" });
  });

  it("held rows never keep others out of the batch", async () => {
    people.bde1 = INACTIVE[0][1];
    rows = [...Array.from({ length: 100 }, (_, i) => row(`held${i}`, i % 2 ? "bde1" : null, i % 2 ? "bde1" : null, 48)), row("live", "bde2")];
    const out = await drainTaskReminders(now);
    expect(statuses().live).toBe("sent");
    expect(out).toMatchObject({ considered: 1, remaining: 0 });
  });

  it("sends a held reminder once the lead moves to an active consultant", async () => {
    people.bde1 = INACTIVE[1][1];
    rows = [row("a", "bde1")];
    await drainTaskReminders(now);
    rows[0].assignee = rows[0].owner = "bde2";
    db.leadActivity.findFirst.mockResolvedValue({ id: "act1" });
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ a: "sent" });
    // Written again, naming the new consultant, and kept on the row for a retry.
    const fresh = { templateParams: { 1: "bde2" } };
    expect(sendWaMessage.mock.calls[0][0]).toMatchObject({ ...fresh, renderedBody: "Your consultant is bde2" });
    expect(db.crmTaskReminder.updateMany.mock.lastCall![0].data).toMatchObject({ status: "sending", ...fresh, body: "Your consultant is bde2" });
    expect(db.leadActivity.findFirst.mock.lastCall![0].where).toMatchObject({ leadId: "lead-a", occurredAt: { gt: ARMED_AT } });
  });

  it("sends the text as armed while the lead stays with the same consultant", async () => {
    rows = [row("a", "bde2")];
    await drainTaskReminders(now);
    expect(sendWaMessage.mock.calls[0][0]).toMatchObject({ templateParams: { 1: "bde1" }, renderedBody: "Your consultant is bde1" });
    expect(db.waTemplate.findFirst).not.toHaveBeenCalled();
  });

  it("skips, rather than name the last consultant, when the template is no longer configured", async () => {
    delete settings.values.crm_task_reminder_wa_template;
    db.leadActivity.findFirst.mockResolvedValue({ id: "act1" });
    rows = [row("a", "bde2")];
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ a: "skipped" });
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("holds a reminder while the lead has moved to nobody, rather than leave the name blank", async () => {
    db.leadActivity.findFirst.mockResolvedValue({ id: "act1" });
    rows = [row("a", "bde2", null)];
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ a: "pending" });
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("holds a reminder whose task lost its assignee, then sends or closes it", async () => {
    rows = [row("back", null), row("never", null)];
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ back: "pending", never: "pending" });
    rows[0].assignee = rows[0].owner = "bde2";
    rows[1].fireAt = new Date(now.getTime() - 73 * HOUR);
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ back: "sent", never: "cancelled" });
  });

  it("still closes a held reminder once it is more than three days late", async () => {
    people.bde1 = INACTIVE[0][1];
    rows = [row("a", "bde1", "bde1", 73)];
    await drainTaskReminders(now);
    expect(statuses()).toEqual({ a: "cancelled" });
    expect(sendWaMessage).not.toHaveBeenCalled();
  });
});

describe("re-inquiry task", () => {
  const ctx = { reMarketingStatusId: null, supervisorUserId: "sup1", marketingAdminIds: ["ma1"] };
  const fold = async (assignedToId: string | null, c = ctx) => {
    db.lead.findUnique.mockResolvedValue({
      id: "lead1", candidateName: "Sample Lead", assignedToId, assignedTo: assignedToId ? people[assignedToId] : null,
      inquiryCount: 1, status: { code: "follow_up", label: "Follow-Up" },
    });
    db.crmTask.create.mockResolvedValue({ id: "task1" });
    await recordReInquiry({ leadId: "lead1", source: "Meta" }, c);
    return db.crmTask.create.mock.calls.map((x) => x[0].data as { assignedToId: string | null; note: string });
  };

  it("goes to an active owner (roster row or not), else the supervisor", async () => {
    expect((await fold("bde1")).map((t) => t.assignedToId)).toEqual(["bde1", "sup1"]);
    db.crmTask.create.mockClear();
    people.bde1 = NO_ROSTER;
    expect((await fold("bde1")).map((t) => t.assignedToId)).toEqual(["bde1", "sup1"]);
    db.crmTask.create.mockClear();
    expect((await fold(null)).map((t) => t.assignedToId)).toEqual(["sup1"]);
  });

  it.each(INACTIVE)("goes to nobody when the owner is inactive, and the Marketing Admin hears once (%s)", async (_n, person) => {
    people.bde1 = person;
    const tasks = await fold("bde1");
    expect(tasks.map((t) => t.assignedToId)).toEqual([null, "sup1"]);
    expect(tasks[1].note).toContain("not active");
    expect(bells().map((b) => b.userId)).toEqual(["ma1"]);
    expect(bells()[0].body).toContain("Its consultant is not active");
  });
});

describe("lifecycle sweep bell", () => {
  it("tells released consultants who are active, not the inactive ones", async () => {
    settings.values = { crm_lifecycle_remarketing_cap_enabled: "1" };
    const old = new Date(Date.now() - 90 * 86_400_000);
    db.crmLeadStatus.findMany.mockResolvedValue([
      { id: "rm", code: "re_marketing", label: "Re-marketing", active: true },
      { id: "pool", code: "centralised_marketing", label: "Centralised Marketing", active: true },
    ]);
    const leads = ["bde1", "bde2"].map((assignedToId, i) => ({
      id: `lead${i}`, candidateName: "Sample Lead", createdAt: old, stageEnteredAt: old, followUpExtendedUntil: null, assignedToId, assignedTo: null, statusId: "rm",
    }));
    db.lead.findMany.mockResolvedValue(leads);
    db.crmRemarketingCampaign.findMany.mockResolvedValue([]);
    db.user.findMany.mockImplementation(async (a: { where: { id: { in: string[] }; isActive?: boolean } }) =>
      a.where.id.in.filter((id) => !a.where.isActive || people[id].isActive).map((id) => ({ id })),
    );
    people.bde1 = INACTIVE[0][1];
    expect((await runLifecycleSweep()).moved).toBe(2);
    expect(bells().map((b) => [b.userId, b.title])).toEqual([["bde2", "1 lead moved to Centralised Marketing"]]);
  });
});
