import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => {
  const d = {
    waDetailsChase: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
    lead: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    crmQualification: { findMany: vi.fn() },
    crmLeadStatus: { findUnique: vi.fn() },
    crmNotification: { createMany: vi.fn() },
    waMessage: { count: vi.fn(), findMany: vi.fn() },
    waConversation: { findUnique: vi.fn() },
    waTemplate: { findFirst: vi.fn() },
    leadActivity: { findMany: vi.fn() },
    $transaction: vi.fn(),
  };
  return d;
});
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const settings = vi.hoisted(() => ({ values: {} as Record<string, string> }));
const setSetting = vi.hoisted(() => vi.fn(async (k: string, v: string) => void (settings.values[k] = v)));
vi.mock("@/lib/app-settings", () => ({ getSetting: vi.fn(async (k: string) => settings.values[k] ?? null), setSetting }));
const recordLeadActivity = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crm-activity", () => ({ recordLeadActivity }));
const provider = vi.hoisted(() => ({ key: "cloud" }));
vi.mock("@/lib/wa/registry", () => ({ getWaProvider: vi.fn(async () => provider) }));
const sendWaMessage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/wa/send", () => ({ sendWaMessage }));
const policy = vi.hoisted(() => ({ checkAutomatedSend: vi.fn(), logAutomatedSend: vi.fn(async () => undefined) }));
vi.mock("@/lib/wa/send-policy", () => policy);
const cloud = vi.hoisted(() => ({ value: { phoneNumberId: "PNID_MAIN" } as { phoneNumberId: string } | null }));
vi.mock("@/lib/wa/cloud-provider", () => ({
  getCloudConfig: vi.fn(async () => cloud.value),
  renderTemplatePreview: (body: string | null, p: Record<string, string>) => (body ?? "").replace(/\{\{1\}\}/g, p["1"] ?? ""),
}));
const inactiveOwners = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/crm-notify", () => ({
  marketingAdminUserIds: vi.fn(async () => ["admin1"]),
  // The real one is tested in crm-consultant-active.test.ts.
  bellRecipients: vi.fn(async (id: string) =>
    inactiveOwners.has(id) ? { userIds: ["admin1"], note: " The consultant is not active." } : { userIds: [id], note: "" },
  ),
}));
/**
 * The per-field JSON merges run as SQL (checked against a real Postgres
 * separately); here they are recorded, and mirrored onto `store.chase` so a
 * test can read what a chase now holds.
 */
const store = vi.hoisted(() => ({
  patchChaseRecords: vi.fn(async (_id: string, _patch: Record<string, unknown>) => undefined),
  setLeadExtraIfAbsent: vi.fn(async (_leadId: string, _key: string, _value: string) => true),
}));
vi.mock("@/lib/crm-wa-chase-store", () => ({ ...store, isEmptyPatch: () => false }));
const openRemarketingCampaign = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crm-remarketing", () => ({ openRemarketingCampaign }));
const syncPipelineToLeadStatus = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/crm-enroll", () => ({ syncPipelineToLeadStatus }));

/**
 * The extractor has its own table tests (tests/wa-extract*.test.ts). Here it
 * is a lookup — text in, reading out — so these tests are about what the
 * engine does with a reading, not how the reading is made.
 */
type Reading = {
  email: string | null;
  phone: string | null;
  phoneE164: string | null;
  typedName: string | null;
  qualificationId: string | null;
  dob: { date: string; raw: string; reading: "day-first" | "month-first" | "iso" | "text" } | null;
  statedAge: { years: number; raw: string } | null;
  under18: boolean;
  experience: { years: number | null; text: string } | null;
  questionOnly: boolean;
  correction: boolean;
};
const EMPTY: Reading = {
  email: null,
  phone: null,
  phoneE164: null,
  typedName: null,
  qualificationId: null,
  dob: null,
  statedAge: null,
  under18: false,
  experience: null,
  questionOnly: false,
  correction: false,
};
const readings = vi.hoisted(() => ({ byText: new Map<string, Partial<Reading>>() }));
vi.mock("@/lib/ig/extract", () => ({
  extractWaDetails: vi.fn((input: { text: string }) => ({ ...EMPTY, ...(readings.byText.get(input.text) ?? {}) })),
}));

import {
  answeredFields,
  handleDetailsChaseReply,
  leadWaDetails,
  resolveLeadWaDetail,
  runDetailsChaseSweep,
  startDetailsChase,
} from "@/lib/crm-wa-chase-data";
import type { WaInboundMessage } from "@/lib/wa/inbound";

const H = 3_600_000;
const now = new Date("2026-12-22T08:00:00Z");
const PHONE = "+919800000000";
const QUALS = [
  { id: "q_bsc", label: "BSc Nursing" },
  { id: "q_gnm", label: "GNM" },
];
const ALL = ["name", "qualification", "experience", "email", "dob"];

function msg(body: string | null, at: Date = now, patch: Partial<WaInboundMessage> = {}): WaInboundMessage {
  return {
    from: "919800000000",
    type: "text",
    body,
    providerMessageId: `wamid.${body}`,
    occurredAt: at,
    receivedOn: "PNID_MAIN",
    ...patch,
  } as WaInboundMessage;
}

function lead(patch: Record<string, unknown> = {}) {
  return {
    id: "lead1",
    candidateName: PHONE,
    email: null,
    phone: PHONE,
    phoneE164: PHONE,
    altPhoneE164: null,
    qualificationId: null,
    dob: null,
    experienceYears: null,
    experienceText: null,
    extra: null,
    assignedToId: "bde1",
    statusId: "st_new",
    stageEnteredAt: null,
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
    filledFields: [] as string[],
    missingAskedAt: null,
    thankedAt: null,
    heldAt: null,
    answerDueAt: null,
    detailsNotifiedAt: null,
    callRequestedAt: null,
    provenance: null as unknown,
    suggestions: null as unknown,
    movedAt: null,
    movedToStatusId: null,
    createdAt: new Date(now.getTime() - 10 * 60_000),
    updatedAt: now,
    ...patch,
  };
}

/** Her messages as the burst reader gets them (newest first, as the query orders them). */
function inbox(...bodies: (string | { body: string | null; type: string })[]) {
  const rows = bodies.map((b, i) => (typeof b === "string" ? { id: `m${i}`, body: b, type: "text" } : { id: `m${i}`, ...b }));
  db.waMessage.findMany.mockImplementation(async (args: { orderBy?: { occurredAt?: string } }) =>
    args?.orderBy?.occurredAt === "desc" ? [...rows].reverse() : rows,
  );
}

const sent = () => sendWaMessage.mock.calls.map((c) => c[0] as { body?: string; template?: string; keepAwaitingReply?: boolean });
const sentTexts = () => sent().map((c) => c.body ?? `[template ${c.template}]`);
const activities = () => recordLeadActivity.mock.calls.map((c) => (c as unknown as [{ type: string; summary: string; bumpLastActivity?: boolean }])[0]);
const notifications = () =>
  db.crmNotification.createMany.mock.calls.flatMap((c) => (c[0] as { data: { userId: string; kind: string; title: string }[] }).data);
const leadWrites = () => db.lead.updateMany.mock.calls.map((c) => c[0] as { where: Record<string, unknown>; data: Record<string, unknown> });
const chaseUpdates = () => db.waDetailsChase.update.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data);
type Patch = { provenance?: Record<string, Record<string, unknown>>; suggestions?: Record<string, Record<string, unknown>>; dropSuggestions?: string[]; addFilled?: string[] };
/** Every per-field merge, in order. */
const patches = () => store.patchChaseRecords.mock.calls.map((c) => c[1] as Patch);
/** What all merges stored, field by field (later wins), as the database would hold it. */
const merged = () => {
  const out = { provenance: {} as Record<string, Record<string, unknown>>, suggestions: {} as Record<string, Record<string, unknown>>, filled: [] as string[] };
  for (const p of patches()) {
    Object.assign(out.provenance, p.provenance ?? {});
    for (const f of p.dropSuggestions ?? []) delete out.suggestions[f];
    Object.assign(out.suggestions, p.suggestions ?? {});
    for (const f of p.addFilled ?? []) if (!out.filled.includes(f)) out.filled.push(f);
  }
  return out;
};
const chaseUpdateManys = () =>
  db.waDetailsChase.updateMany.mock.calls.map((c) => c[0] as { where: Record<string, unknown>; data: Record<string, unknown> });

const sweepRows = { stuck: [] as unknown[], answers: [] as unknown[], due: [] as unknown[] };
const counts = { outFromTeam: 0, inSinceLast: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  provider.key = "cloud";
  cloud.value = { phoneNumberId: "PNID_MAIN" };
  readings.byText.clear();
  inactiveOwners.clear();
  sweepRows.stuck = [];
  sweepRows.answers = [];
  sweepRows.due = [];
  counts.outFromTeam = 0;
  counts.inSinceLast = 0;
  settings.values = {
    wa_chase_mode: "live",
    wa_chase_templates: JSON.stringify(["fu1:en", "fu2:en"]),
    wa_chase_target_status: "st_cnc",
  };
  db.waDetailsChase.create.mockImplementation(async (args: { data: { status: string } }) => ({
    id: "ch1",
    leadId: "lead1",
    conversationId: "conv1",
    status: args.data.status,
    provenance: null,
    suggestions: null,
    filledFields: [],
    missingAskedAt: null,
  }));
  db.waDetailsChase.update.mockResolvedValue({});
  db.waDetailsChase.updateMany.mockResolvedValue({ count: 1 });
  db.waDetailsChase.findUnique.mockResolvedValue(null);
  db.waDetailsChase.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) => {
    if (args.where.lastSentAt === null) return sweepRows.stuck;
    if (args.where.status === "replied") return sweepRows.answers;
    if (args.where.status === "running") return sweepRows.due;
    return [];
  });
  db.lead.findUnique.mockResolvedValue(lead());
  db.lead.findFirst.mockResolvedValue(null);
  db.lead.update.mockResolvedValue({});
  db.lead.updateMany.mockResolvedValue({ count: 1 });
  db.crmQualification.findMany.mockResolvedValue(QUALS);
  db.waMessage.count.mockImplementation(async (args: { where: { direction: string } }) =>
    args.where.direction === "out" ? counts.outFromTeam : counts.inSinceLast,
  );
  inbox("Hi");
  db.leadActivity.findMany.mockResolvedValue([]);
  db.waConversation.findUnique.mockResolvedValue({ leadId: "lead1" });
  db.waTemplate.findFirst.mockResolvedValue({ category: "UTILITY", status: "APPROVED", spec: { body: "Hi {{1}}, please share your details." } });
  db.crmLeadStatus.findUnique.mockResolvedValue({ id: "st_cnc", code: "contacted_not_connected", label: "Contacted but not connected", active: true });
  db.crmNotification.createMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  sendWaMessage.mockResolvedValue({ ok: true, messageId: "out1", providerMessageId: "wamid.OUT" });
  policy.checkAutomatedSend.mockResolvedValue({ ok: true });
});

// ── start ────────────────────────────────────────────────────────────────────

describe("startDetailsChase", () => {
  const start = (body: string | null = "Hi", patch: Partial<WaInboundMessage> = {}) =>
    startDetailsChase({ leadId: "lead1", conversationId: "conv1", phoneE164: PHONE, msg: msg(body, now, patch), now });

  it("does nothing while off", async () => {
    settings.values = {};
    expect(await start()).toBe("disabled");
    expect(db.waDetailsChase.create).not.toHaveBeenCalled();
  });

  it("goes live only on the Cloud API", async () => {
    provider.key = "wabis";
    expect(await start()).toBe("not_cloud");
    expect(db.waDetailsChase.create).not.toHaveBeenCalled();
  });

  it("never answers a STOP", async () => {
    expect(await start("STOP")).toBe("opt_out");
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("leaves a message to the second (Business-app) number alone", async () => {
    expect(await start("Hi", { receivedOn: "PNID_COEXIST" })).toBe("other_number");
    expect(db.waDetailsChase.create).not.toHaveBeenCalled();
    expect(await start("Hi", { receivedOn: "PNID_MAIN" })).toBe("asked");
  });

  it("asks for name, qualification and experience first, from the same thread, and keeps it in Needs reply", async () => {
    expect(await start()).toBe("asked");
    expect(sent()).toHaveLength(1);
    const body = sent()[0].body!;
    expect(body).toMatch(/1\. Full name\n2\. Qualification[^\n]*\n3\. Experience/);
    expect(body).not.toMatch(/Email ID|Date of birth/);
    expect(body).toMatch(/\/privacy-policy/);
    expect(sent()[0].keepAwaitingReply).toBe(true);
  });

  it("stamps the opening as sent only after WhatsApp took it", async () => {
    await start();
    const stamp = db.waDetailsChase.update.mock.calls.findIndex((c) => (c[0] as { data: { lastSentAt?: Date } }).data.lastSentAt);
    expect(stamp).toBeGreaterThanOrEqual(0);
    expect(db.waDetailsChase.update.mock.invocationCallOrder[stamp]).toBeGreaterThan(sendWaMessage.mock.invocationCallOrder[0]);
    const data = chaseUpdates()[stamp];
    expect(data.sentCount).toBe(1);
    expect((data.nextActionAt as Date).getTime() - (data.lastSentAt as Date).getTime()).toBe(48 * H);
  });

  it("shadow: reads into suggestions, writes nothing on the lead, sends nothing", async () => {
    settings.values.wa_chase_mode = "shadow";
    provider.key = "wabis"; // shadow needs no Cloud API
    inbox("Anu Joseph, GNM, anu@gmail.com");
    readings.byText.set("Anu Joseph, GNM, anu@gmail.com", { typedName: "Anu Joseph", qualificationId: "q_gnm", email: "anu@gmail.com" });
    expect(await start("Anu Joseph, GNM, anu@gmail.com")).toBe("shadow");
    expect((db.waDetailsChase.create.mock.calls[0][0] as { data: { status: string } }).data.status).toBe("shadow");
    expect(sendWaMessage).not.toHaveBeenCalled();
    expect(db.lead.updateMany).not.toHaveBeenCalled();
    const sugg = merged().suggestions;
    expect(sugg.email.value).toBe("anu@gmail.com");
    expect(sugg.name.value).toBe("Anu Joseph");
    expect(sugg.qualification.value).toBe("q_gnm");
  });

  it("shadow keeps a reading that matches what the lead already holds, so accuracy counts the hits", async () => {
    settings.values.wa_chase_mode = "shadow";
    db.lead.findUnique.mockResolvedValue(lead({ qualificationId: "q_gnm" }));
    inbox("GNM");
    readings.byText.set("GNM", { qualificationId: "q_gnm" });
    await start("GNM");
    expect(merged().suggestions.qualification.value).toBe("q_gnm");
  });

  it("fails closed on the receiving number: unknown, or no Cloud number set up, is left alone", async () => {
    expect(await start("Hi", { receivedOn: null })).toBe("other_number");
    cloud.value = null;
    expect(await start("Hi")).toBe("other_number");
    expect(db.waDetailsChase.create).not.toHaveBeenCalled();
  });

  it("saves experience at the precision the lead stores (1 yr 4 months → 1.3)", async () => {
    settings.values.wa_chase_autofill = JSON.stringify(["experience"]);
    inbox("1 yr 4 months");
    readings.byText.set("1 yr 4 months", { experience: { years: 4 / 3, text: "1 yr 4 months" } });
    await start("1 yr 4 months");
    const w = leadWrites().find((x) => "experienceYears" in x.data)!;
    expect(w.data.experienceYears).toBe(1.3);
    expect(merged().provenance.experience.value).toBe(1.3);
  });

  it("fills an empty alternate phone only — a typed one that didn't normalise is kept", async () => {
    inbox("my other number 9846012345");
    readings.byText.set("my other number 9846012345", { phone: "9846012345", phoneE164: "+919846012345" });
    await start("my other number 9846012345");
    const w = leadWrites().find((x) => "altPhoneE164" in x.data)!;
    expect(w.where).toEqual({ id: "lead1", altPhoneE164: null, OR: [{ altPhone: null }, { altPhone: "" }] });
  });

  it("pilot: a number outside the share is kept as a comparison and never messaged", async () => {
    settings.values.wa_chase_pilot_pct = "0";
    expect(await start()).toBe("holdout");
    expect((db.waDetailsChase.create.mock.calls[0][0] as { data: { status: string } }).data.status).toBe("holdout");
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("fills email and qualification from the first message, keeps the name as a suggestion, and asks only for the rest", async () => {
    inbox("Anu Joseph, GNM, anu@gmail.com");
    readings.byText.set("Anu Joseph, GNM, anu@gmail.com", { typedName: "Anu Joseph", qualificationId: "q_gnm", email: "anu@gmail.com" });
    expect(await start("Anu Joseph, GNM, anu@gmail.com")).toBe("asked");
    const writes = leadWrites();
    expect(writes.map((w) => Object.keys(w.data).sort().join(","))).toEqual(["qualificationId,qualificationOther", "dedupeKey,email,emailKey"]);
    // Conditional on the field still being blank: a counsellor's edit in between wins.
    expect(writes[0].where).toEqual({ id: "lead1", qualificationId: null });
    expect(writes[1].where).toEqual({ id: "lead1", OR: [{ email: null }, { email: "" }] });
    // The name she gave is not asked for again, and she is greeted by it.
    const body = sent()[0].body!;
    expect(body).toMatch(/^Thank you Anu!/);
    expect(body).toMatch(/Experience/);
    expect(body).toMatch(/Date of birth/);
    expect(body).not.toMatch(/Full name|Email ID|Qualification/);
    expect(activities().some((a) => a.type === "WA_DETAILS_FLAG" && /name "Anu Joseph"/.test(a.summary))).toBe(true);
  });

  it("thanks and ends when the first message has everything, and tells whoever assigns leads", async () => {
    settings.values.wa_chase_autofill = JSON.stringify(ALL);
    db.lead.findUnique.mockResolvedValue(lead({ assignedToId: null }));
    const text = "Anu Joseph, BSc, 2 yrs ICU, anu@gmail.com, 12/03/1998";
    inbox(text);
    readings.byText.set(text, {
      typedName: "Anu Joseph",
      qualificationId: "q_bsc",
      email: "anu@gmail.com",
      experience: { years: 2, text: "2 yrs ICU" },
      dob: { date: "1998-03-12", raw: "12/03/1998", reading: "day-first" },
    });
    expect(await start(text)).toBe("thanked");
    expect(sentTexts()[0]).toMatch(/^Thank you Anu, we have everything/);
    const final = chaseUpdates().find((d) => d.status === "stopped")!;
    expect(final.stopReason).toBe("details_given");
    expect(notifications()).toEqual([expect.objectContaining({ userId: "admin1", title: "Details in — call now" })]);
    // The timeline says the date of birth was added, never what it is.
    const filled = activities().find((a) => a.type === "FIELD_UPDATED")!;
    expect(filled.summary).toMatch(/date of birth \(added\)/);
    expect(filled.summary).not.toMatch(/1998/);
    expect(filled.bumpLastActivity).toBe(false);
  });

  const basicsStamps = () => chaseUpdateManys().filter((u) => "basicsAt" in u.data);

  it("marks the basics in once name, qualification and experience are known — a waiting suggestion counts", async () => {
    const text = "Anu Joseph, GNM, 2 years";
    inbox(text);
    readings.byText.set(text, { typedName: "Anu Joseph", qualificationId: "q_gnm", experience: { years: 2, text: "2 years" } });
    expect(await start(text)).toBe("asked");
    // Name and experience are suggestions (not filled automatically by default) and still count.
    expect(basicsStamps()).toEqual([{ where: { id: "ch1", basicsAt: null }, data: { basicsAt: now } }]);
  });

  it("does not mark the basics while one is still missing", async () => {
    const text = "Anu Joseph, GNM";
    inbox(text);
    readings.byText.set(text, { typedName: "Anu Joseph", qualificationId: "q_gnm" });
    await start(text);
    expect(basicsStamps().every((u) => u.data.basicsAt === null)).toBe(true);
  });

  it("never marks the basics in shadow — counsellors see nothing of it", async () => {
    settings.values.wa_chase_mode = "shadow";
    const text = "Anu Joseph, GNM, 2 years";
    inbox(text);
    readings.byText.set(text, { typedName: "Anu Joseph", qualificationId: "q_gnm", experience: { years: 2, text: "2 years" } });
    expect(await start(text)).toBe("shadow");
    expect(basicsStamps()).toEqual([]);
  });

  it("stores nothing of a minor and stops, telling the owner", async () => {
    inbox("I am 16");
    readings.byText.set("I am 16", { statedAge: { years: 16, raw: "16" }, under18: true });
    expect(await start("I am 16")).toBe("under_18");
    expect(sendWaMessage).not.toHaveBeenCalled();
    expect(store.setLeadExtraIfAbsent).not.toHaveBeenCalled();
    expect(leadWrites().some((w) => "dob" in w.data)).toBe(false);
    expect(chaseUpdateManys().some((u) => u.data.stopReason === "under_18")).toBe(true);
    expect(notifications()).toEqual([expect.objectContaining({ userId: "bde1", kind: "wa_details_minor" })]);
  });

  it("keeps a stated age as she said it and does not ask for the date of birth", async () => {
    inbox("Anu, 26 years old");
    readings.byText.set("Anu, 26 years old", { statedAge: { years: 26, raw: "26 years" } });
    expect(await start("Anu, 26 years old")).toBe("asked");
    // One key set in the database, only if absent — the rest of extra is never rewritten.
    expect(store.setLeadExtraIfAbsent).toHaveBeenCalledWith("lead1", "Age (stated)", "26 (WhatsApp, 22 Dec 2026)");
    expect(db.lead.update).not.toHaveBeenCalled();
    expect(leadWrites().some((w) => "dob" in w.data)).toBe(false);
  });

  it("starts once per lead", async () => {
    db.waDetailsChase.create.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    expect(await start()).toBe("exists");
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("marks a failed opening as failed and never retries", async () => {
    sendWaMessage.mockResolvedValue({ ok: false, detail: "Re-engagement required" });
    expect(await start()).toBe("failed");
    expect(chaseUpdates().at(-1)).toEqual(expect.objectContaining({ status: "failed", nextActionAt: null }));
  });

  it("sends nothing when switched off while the opening was being prepared", async () => {
    let reads = 0;
    const { getSetting } = await import("@/lib/app-settings");
    vi.mocked(getSetting).mockImplementation(async (k: string) => {
      if (k === "wa_chase_mode") return ++reads > 1 ? "off" : "live";
      return settings.values[k] ?? null;
    });
    expect(await start()).toBe("disabled");
    expect(sendWaMessage).not.toHaveBeenCalled();
    vi.mocked(getSetting).mockImplementation(async (k: string) => settings.values[k] ?? null);
  });
});

// ── replies ──────────────────────────────────────────────────────────────────

describe("handleDetailsChaseReply", () => {
  const reply = (body: string | null, at: Date = now, patch: Partial<WaInboundMessage> = {}) =>
    handleDetailsChaseReply({ conversationId: "conv1", leadId: "lead1", msg: msg(body, at, patch), now });

  it("drops our own example sent back", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    inbox("anu@gmail.com");
    readings.byText.set("anu@gmail.com", { email: "anu@gmail.com" });
    await reply("anu@gmail.com");
    expect(db.lead.updateMany).not.toHaveBeenCalled();
  });

  it("does nothing at all while off — no reading, no writing", async () => {
    settings.values.wa_chase_mode = "off";
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    expect(await reply("anju.m@gmail.com")).toBe(false);
    expect(db.waDetailsChase.findUnique).not.toHaveBeenCalled();
    expect(db.lead.updateMany).not.toHaveBeenCalled();
  });

  it("ignores a thread with no chase", async () => {
    expect(await reply("hello")).toBe(false);
  });

  it("ends the reminders, fills the lead, and leaves the answer for when she has gone quiet", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    inbox("anju.m@gmail.com");
    readings.byText.set("anju.m@gmail.com", { email: "anju.m@gmail.com" });
    expect(await reply("anju.m@gmail.com")).toBe(true);
    expect(chaseUpdateManys()[0]).toEqual({
      where: { id: "ch1", status: "running" },
      data: expect.objectContaining({ status: "replied", nextActionAt: null }),
    });
    expect(leadWrites()[0].data.email).toBe("anju.m@gmail.com");
    // No message straight away: she may still be typing.
    expect(sendWaMessage).not.toHaveBeenCalled();
    const due = chaseUpdateManys().find((u) => u.data.answerDueAt)!;
    expect((due.data.answerDueAt as Date).getTime() - now.getTime()).toBe(3 * 60_000);
  });

  it("treats a second opening message (before our ask went out) as part of the opening", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ lastSentAt: new Date(now.getTime() + 1000) }));
    expect(await reply("details about Germany?", now)).toBe(true);
    expect(chaseUpdateManys().some((u) => u.data.status === "replied")).toBe(false);
  });

  it("marks the basics in when her reply completes them", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ suggestions: { name: { value: "Anu Joseph", display: "Anu Joseph", at: now.toISOString() } } }));
    db.lead.findUnique.mockResolvedValue(lead({ qualificationId: "q_gnm" }));
    inbox("3 years");
    readings.byText.set("3 years", { experience: { years: 3, text: "3 years" } });
    await reply("3 years");
    expect(chaseUpdateManys()).toContainEqual({ where: { id: "ch1", basicsAt: null }, data: { basicsAt: now } });
  });

  it("never replaces what the lead holds: a different email waits as a suggestion", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    db.lead.findUnique.mockResolvedValue(lead({ email: "anu.office@gmail.com" }));
    inbox("anju.m@gmail.com");
    readings.byText.set("anju.m@gmail.com", { email: "anju.m@gmail.com" });
    await reply("anju.m@gmail.com");
    expect(db.lead.updateMany).not.toHaveBeenCalled();
    expect(merged().suggestions.email.value).toBe("anju.m@gmail.com");
    expect(activities().some((a) => a.type === "WA_DETAILS_FLAG")).toBe(true);
  });

  it("corrects a value it wrote itself when she says it was wrong, only if nobody changed it since", async () => {
    const wrote = { value: "anu@gmial.com", display: "anu@gmial.com", at: new Date(now.getTime() - 5 * 60_000).toISOString() };
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ status: "replied", repliedAt: now, provenance: { email: wrote } }));
    db.lead.findUnique.mockResolvedValue(lead({ email: "anu@gmial.com" }));
    inbox("sorry, email is anu@gmail.com");
    readings.byText.set("sorry, email is anu@gmail.com", { email: "anju.m@gmail.com", correction: true });
    await reply("sorry, email is anu@gmail.com");
    const w = leadWrites().find((x) => x.data.email)!;
    expect(w.where).toEqual({ id: "lead1", email: "anu@gmial.com" });
    expect(w.data.email).toBe("anju.m@gmail.com");
  });

  it("a correction never replaces a value a counsellor touched up, even when it means the same", async () => {
    const wrote = { value: 2, text: "2 yrs ICU", display: "2 yrs ICU", at: new Date(now.getTime() - 5 * 60_000).toISOString() };
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ status: "replied", repliedAt: now, provenance: { experience: wrote } }));
    // Same years, the counsellor added the hospital.
    db.lead.findUnique.mockResolvedValue(lead({ experienceYears: 2, experienceText: "2 yrs ICU, Aster Medcity" }));
    inbox("sorry, actually 3 yrs");
    readings.byText.set("sorry, actually 3 yrs", { experience: { years: 3, text: "3 yrs" }, correction: true });
    await reply("sorry, actually 3 yrs");
    expect(leadWrites().some((x) => "experienceYears" in x.data)).toBe(false);
    expect(merged().suggestions.experience.value).toBe(3);
  });

  it("steps back when she writes to the second (Business-app) number", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    inbox("anju.m@gmail.com");
    readings.byText.set("anju.m@gmail.com", { email: "anju.m@gmail.com" });
    await reply("anju.m@gmail.com", now, { receivedOn: "PNID_COEXIST" });
    expect(chaseUpdateManys().some((u) => u.data.stopReason === "other_number")).toBe(true);
    expect(db.lead.updateMany).not.toHaveBeenCalled();
    expect(store.patchChaseRecords).not.toHaveBeenCalled();
  });

  it("stops a live chase for a possible minor even while the mode is shadow", async () => {
    settings.values.wa_chase_mode = "shadow";
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ status: "replied", repliedAt: now }));
    inbox("I am 16");
    readings.byText.set("I am 16", { statedAge: { years: 16, raw: "16" }, under18: true });
    await reply("I am 16");
    expect(chaseUpdateManys().some((u) => u.data.stopReason === "under_18")).toBe(true);
    expect(notifications()).toEqual([expect.objectContaining({ kind: "wa_details_minor" })]);
  });

  it("ends everything on STOP without touching the lead", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ status: "replied" }));
    await reply("STOP");
    expect(chaseUpdateManys()[0].data).toEqual(expect.objectContaining({ status: "stopped", stopReason: "opted_out" }));
    expect(db.lead.updateMany).not.toHaveBeenCalled();
  });

  it("stops on not interested", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    await reply("Not interested");
    expect(chaseUpdateManys().some((u) => u.data.stopReason === "not_interested")).toBe(true);
  });

  it("hands a CALL to the owner, once, and the robot goes quiet", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    await reply("CALL");
    expect(chaseUpdateManys().some((u) => u.data.callRequestedAt && u.where.callRequestedAt === null)).toBe(true);
    expect(notifications()).toEqual([expect.objectContaining({ userId: "bde1", kind: "wa_details_call_request" })]);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("a shadow chase reads into suggestions and writes nothing", async () => {
    settings.values.wa_chase_mode = "shadow";
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ status: "shadow", lastSentAt: null }));
    inbox("anju.m@gmail.com");
    readings.byText.set("anju.m@gmail.com", { email: "anju.m@gmail.com" });
    await reply("anju.m@gmail.com");
    expect(db.lead.updateMany).not.toHaveBeenCalled();
    expect(merged().suggestions.email).toBeTruthy();
  });

  it("does not read a comparison-group thread at all", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase({ status: "holdout", lastSentAt: null }));
    expect(await reply("anju.m@gmail.com")).toBe(true);
    expect(db.waMessage.findMany).not.toHaveBeenCalled();
  });

  it("flags a duplicate email and steps back when another owner has that candidate", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue(chase());
    db.lead.findFirst.mockResolvedValue({ id: "lead0", candidateName: "Anu Joseph", assignedToId: "bde2" });
    inbox("anju.m@gmail.com");
    readings.byText.set("anju.m@gmail.com", { email: "anju.m@gmail.com" });
    await reply("anju.m@gmail.com");
    expect(chaseUpdateManys().some((u) => u.data.stopReason === "duplicate_lead")).toBe(true);
    expect(notifications()).toEqual([expect.objectContaining({ userId: "bde2", kind: "wa_details_duplicate" })]);
  });
});

// ── sweep ────────────────────────────────────────────────────────────────────

describe("runDetailsChaseSweep", () => {
  function dueRow(patch: Record<string, unknown> = {}) {
    return {
      ...chase({ sentCount: 1, nextActionAt: new Date(now.getTime() - 60_000), lastSentAt: new Date(now.getTime() - 48 * H), createdAt: new Date(now.getTime() - 48 * H) }),
      lead: {
        candidateName: "Anjali Mathew",
        phoneE164: PHONE,
        statusId: "st_new",
        stageEnteredAt: null,
        assignedToId: "bde1",
        whatsappUndeliverableAt: null,
        status: { label: "New" },
      },
      ...patch,
    };
  }

  function answerRow(patch: Record<string, unknown> = {}) {
    const last = new Date(now.getTime() - 10 * 60_000);
    return chase({
      status: "replied",
      repliedAt: new Date(now.getTime() - 4 * 60_000),
      lastSentAt: last,
      answerDueAt: new Date(now.getTime() - 60_000),
      ...patch,
    });
  }

  it("does nothing while off, and sends nothing in shadow", async () => {
    settings.values.wa_chase_mode = "off";
    expect((await runDetailsChaseSweep(now)).note).toMatch(/switched off/);
    settings.values.wa_chase_mode = "shadow";
    expect((await runDetailsChaseSweep(now)).note).toMatch(/Shadow/);
    expect(db.waDetailsChase.findMany).not.toHaveBeenCalled();
  });

  it("gives up an opening that was claimed but never sent", async () => {
    sweepRows.stuck = [{ id: "ch9", leadId: "lead9" }];
    const out = await runDetailsChaseSweep(now);
    expect(out.stopped).toBe(1);
    expect(chaseUpdateManys()[0].data.stopReason).toBe("never_sent");
  });

  it("answers a partial reply once she has gone quiet: just a little more", async () => {
    sweepRows.answers = [
      answerRow({ provenance: { email: { value: "anu@gmail.com", display: "anu@gmail.com", at: new Date(now.getTime() - 3 * 60_000).toISOString() } } }),
    ];
    db.lead.findUnique.mockResolvedValue(lead({ email: "anu@gmail.com" }));
    const out = await runDetailsChaseSweep(now);
    expect(out.answered).toBe(1);
    expect(sentTexts()[0]).toMatch(/^Thank you! Just a little more and you're done:\n• Full name/);
    expect(sentTexts()[0]).not.toMatch(/Email ID/);
    expect(sent()[0].keepAwaitingReply).toBe(true);
    // Claimed by its due time, then the one-off flag.
    expect(chaseUpdateManys()[0].where).toEqual(expect.objectContaining({ status: "replied", answerDueAt: expect.any(Date) }));
    expect(chaseUpdateManys()[1].where).toEqual({ id: "ch1", missingAskedAt: null });
  });

  it("says nothing once someone on the team has written in the thread", async () => {
    sweepRows.answers = [answerRow({ provenance: { email: { value: "a@b.co", display: "a@b.co", at: now.toISOString() } } })];
    counts.outFromTeam = 1;
    await runDetailsChaseSweep(now);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("still answers after her own missed incoming call", async () => {
    sweepRows.answers = [answerRow({ provenance: { email: { value: "a@b.co", display: "a@b.co", at: now.toISOString() } } })];
    db.leadActivity.findMany.mockResolvedValue([{ type: "VOXBAY_CALL", metadata: { direction: "incoming", outcome: "missed" } }]);
    await runDetailsChaseSweep(now);
    expect(sendWaMessage).toHaveBeenCalledTimes(1);
  });

  it("says nothing after a counsellor's call", async () => {
    sweepRows.answers = [answerRow({ provenance: { email: { value: "a@b.co", display: "a@b.co", at: now.toISOString() } } })];
    db.leadActivity.findMany.mockResolvedValue([{ type: "CALL_LOGGED", metadata: { outcome: "connected" } }]);
    await runDetailsChaseSweep(now);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("holds a question for a person and tells the owner", async () => {
    sweepRows.answers = [answerRow()];
    inbox("What is the fee for Germany?");
    readings.byText.set("What is the fee for Germany?", { questionOnly: true });
    await runDetailsChaseSweep(now);
    expect(sentTexts()[0]).toMatch(/counsellor will get back to you on this personally/);
    expect(notifications()).toEqual([expect.objectContaining({ userId: "bde1", kind: "wa_details_question" })]);
  });

  it("tells the Marketing Admin instead when the owner is inactive", async () => {
    inactiveOwners.add("bde1");
    sweepRows.answers = [answerRow()];
    inbox("What is the fee for Germany?");
    readings.byText.set("What is the fee for Germany?", { questionOnly: true });
    sweepRows.due = [dueRow({ sentCount: 3 })];
    await runDetailsChaseSweep(now);
    expect(notifications()).toEqual([
      expect.objectContaining({ userId: "admin1", kind: "wa_details_question", body: expect.stringContaining("not active") }),
      expect.objectContaining({ userId: "admin1", kind: "wa_details_no_reply", body: expect.stringContaining("not active") }),
    ]);
  });

  it("holds a voice note the same way", async () => {
    sweepRows.answers = [answerRow()];
    inbox({ body: null, type: "audio" });
    await runDetailsChaseSweep(now);
    expect(sentTexts()[0]).toMatch(/personally/);
  });

  it("sends the due follow-up template, claimed first, with the name", async () => {
    sweepRows.due = [dueRow()];
    const out = await runDetailsChaseSweep(now);
    expect(out.sent).toBe(1);
    expect(chaseUpdateManys()[0]).toEqual({
      where: { id: "ch1", status: "running", sentCount: 1 },
      data: expect.objectContaining({ sentCount: 2 }),
    });
    const call = sent()[0] as { template?: string; templateParams?: Record<string, string> };
    expect(call.template).toBe("fu1:en");
    expect(call.templateParams).toEqual({ "1": "Anjali" });
  });

  it("waits, rather than failing, on a template Meta paused", async () => {
    sweepRows.due = [dueRow()];
    db.waTemplate.findFirst.mockResolvedValue({ category: "UTILITY", status: "PAUSED", spec: { body: "Hi {{1}}" } });
    const out = await runDetailsChaseSweep(now);
    expect(out.deferred).toBe(1);
    expect(sendWaMessage).not.toHaveBeenCalled();
    expect(String(chaseUpdates()[0].detail)).toMatch(/PAUSED/);
  });

  it("switches itself off after three failures in a row and tells the admins", async () => {
    sweepRows.due = [dueRow({ id: "a" }), dueRow({ id: "b" }), dueRow({ id: "c" }), dueRow({ id: "d" })];
    sendWaMessage.mockResolvedValue({ ok: false, detail: "Template paused" });
    const out = await runDetailsChaseSweep(now);
    expect(out.failed).toBe(3);
    expect(out.breaker).toBe(true);
    expect(sendWaMessage).toHaveBeenCalledTimes(3);
    expect(settings.values.wa_chase_mode).toBe("off");
    expect(notifications()).toEqual([expect.objectContaining({ userId: "admin1", kind: "wa_details_breaker" })]);
  });

  it("counts failures in a row across sweeps — one follow-up per sweep still trips it", async () => {
    sendWaMessage.mockResolvedValue({ ok: false, detail: "Template paused" });
    for (const id of ["a", "b"]) {
      sweepRows.due = [dueRow({ id })];
      expect((await runDetailsChaseSweep(now)).breaker).toBe(false);
    }
    expect(settings.values.wa_chase_mode).toBe("live");
    sweepRows.due = [dueRow({ id: "c" })];
    expect((await runDetailsChaseSweep(now)).breaker).toBe(true);
    expect(settings.values.wa_chase_mode).toBe("off");
    expect(settings.values.wa_chase_fail_streak).toBe("0");
  });

  it("a send that works resets the count", async () => {
    settings.values.wa_chase_fail_streak = "2";
    sweepRows.due = [dueRow()];
    await runDetailsChaseSweep(now);
    expect(settings.values.wa_chase_fail_streak).toBe("0");
    expect(settings.values.wa_chase_mode).toBe("live");
  });

  it("drops an answer that fell due long ago instead of sending it late", async () => {
    sweepRows.answers = [
      answerRow({
        answerDueAt: new Date(now.getTime() - 2 * H),
        provenance: { email: { value: "a@b.co", display: "a@b.co", at: now.toISOString() } },
      }),
    ];
    await runDetailsChaseSweep(now);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("never answers an opted-out or undeliverable number", async () => {
    const row = () => answerRow({ provenance: { email: { value: "a@b.co", display: "a@b.co", at: now.toISOString() } } });
    sweepRows.answers = [row()];
    policy.checkAutomatedSend.mockResolvedValue({ ok: false, reason: "opted_out" });
    await runDetailsChaseSweep(now);
    expect(chaseUpdateManys().some((u) => u.data.stopReason === "opted_out")).toBe(true);
    policy.checkAutomatedSend.mockResolvedValue({ ok: true });
    sweepRows.answers = [row()];
    db.lead.findUnique.mockResolvedValue(lead({ whatsappUndeliverableAt: now }));
    await runDetailsChaseSweep(now);
    expect(chaseUpdateManys().some((u) => u.data.stopReason === "undeliverable")).toBe(true);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });

  it("moves no more leads once switched off during the sweep", async () => {
    sweepRows.due = [dueRow({ sentCount: 3 })];
    // Someone switches it off while the sweep is checking the thread.
    db.waMessage.count.mockImplementation(async () => {
      settings.values.wa_chase_mode = "off";
      return 0;
    });
    const out = await runDetailsChaseSweep(now);
    expect(out.moved).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("moves an unanswered lead in one step, without counting it as anyone working the lead", async () => {
    sweepRows.due = [dueRow({ sentCount: 3 })];
    const out = await runDetailsChaseSweep(now);
    expect(out.moved).toBe(1);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(leadWrites()[0]).toEqual({ where: { id: "lead1", statusId: "st_new" }, data: { statusId: "st_cnc" } });
    const moved = activities().find((a) => a.type === "STATUS_CHANGED")!;
    expect(moved.bumpLastActivity).toBe(false);
    expect(notifications()).toEqual([expect.objectContaining({ userId: "bde1", kind: "wa_details_no_reply" })]);
  });

  it("never overwrites a stage someone changed in between", async () => {
    sweepRows.due = [dueRow({ sentCount: 3 })];
    db.lead.updateMany.mockResolvedValue({ count: 0 });
    const out = await runDetailsChaseSweep(now);
    expect(out.moved).toBe(0);
    expect(chaseUpdates().some((d) => d.stopReason === "stage_changed")).toBe(true);
    expect(activities().some((a) => a.type === "STATUS_CHANGED")).toBe(false);
  });

  it("stops when a counsellor has called", async () => {
    sweepRows.due = [dueRow()];
    db.leadActivity.findMany.mockResolvedValue([{ type: "VOXBAY_CALL", metadata: { direction: "outgoing", outcome: "answered" } }]);
    const out = await runDetailsChaseSweep(now);
    expect(out.stopped).toBe(1);
    expect(sendWaMessage).not.toHaveBeenCalled();
  });
});

// ── lead detail ──────────────────────────────────────────────────────────────

describe("lead detail", () => {
  const at = now.toISOString();

  it("shows a fill as unverified until confirmed, and an open suggestion with what the lead has", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue({
      id: "ch1",
      conversationId: "conv1",
      status: "replied",
      provenance: { email: { value: "anu@gmail.com", display: "anu@gmail.com", at } },
      suggestions: {
        name: { value: "Anu Joseph", display: "Anu Joseph", at },
        dob: { value: "1998-03-12", display: "12 Mar 1998", at, dismissedAt: at },
      },
    });
    db.lead.findUnique.mockResolvedValue(lead({ email: "anu@gmail.com", candidateName: "Anu" }));
    const d = await leadWaDetails("lead1");
    expect(Object.keys(d!.unverified)).toEqual(["email"]);
    expect(Object.keys(d!.suggestions)).toEqual(["name"]);
    expect(d!.suggestions.name!.current).toBe("Anu");
  });

  it("dismissing a suggestion keeps it from coming back", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue({ id: "ch1", provenance: null, suggestions: { name: { value: "X", display: "X", at } }, filledFields: [] });
    expect(await resolveLeadWaDetail({ leadId: "lead1", field: "name", action: "dismiss", userId: "u1", now })).toBe(true);
    // Only that field's record changes.
    expect(patches()).toEqual([{ suggestions: { name: expect.objectContaining({ value: "X", dismissedAt: at }) } }]);
    expect(answeredFields({ suggestions: merged().suggestions, filledFields: [] })).toEqual([]);
  });

  it("dismissing a wrong name takes the lead back out of Need to Assign to L2", async () => {
    const name = { value: "Ward Five", display: "Ward Five", at };
    db.waDetailsChase.findUnique
      .mockResolvedValueOnce({ id: "ch1", provenance: null, suggestions: { name } })
      // Read again after the merge: the name is now dismissed.
      .mockResolvedValueOnce({ suggestions: { name: { ...name, dismissedAt: at } }, filledFields: [] });
    db.lead.findUnique.mockResolvedValue(lead({ qualificationId: "q_gnm", experienceYears: 2, experienceText: "2 years" }));
    await resolveLeadWaDetail({ leadId: "lead1", field: "name", action: "dismiss", userId: "u1", now });
    expect(chaseUpdateManys()).toEqual([{ where: { id: "ch1", basicsAt: { not: null } }, data: { basicsAt: null } }]);
  });

  it("using a suggestion makes it the confirmed value", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue({ id: "ch1", provenance: null, suggestions: { name: { value: "Anu Joseph", display: "Anu Joseph", at } } });
    await resolveLeadWaDetail({ leadId: "lead1", field: "name", action: "used", userId: "u1", now });
    const m = merged();
    expect(m.provenance.name.confirmedAt).toBe(at);
    // Kept and marked used, so the accuracy figures still count it — but never offered again.
    expect(m.suggestions.name.usedAt).toBe(at);
    expect(answeredFields({ suggestions: m.suggestions, filledFields: [] })).toEqual([]);
  });

  it("shows counsellors nothing of a shadow chase", async () => {
    db.waDetailsChase.findUnique.mockResolvedValue({
      id: "ch1",
      conversationId: "conv1",
      status: "shadow",
      provenance: null,
      suggestions: { name: { value: "Anu Joseph", display: "Anu Joseph", at } },
    });
    expect(await leadWaDetails("lead1")).toBeNull();
  });

  it("counts an age given instead of a date of birth as answered", () => {
    expect(answeredFields({ suggestions: null, filledFields: ["age"] })).toEqual(["dob"]);
  });
});
