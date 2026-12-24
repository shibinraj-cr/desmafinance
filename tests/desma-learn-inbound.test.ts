/**
 * POST /api/integrations/desma-learn end to end: the route, the event reader
 * and the ingest run for real against an in-memory database. Only the bell and
 * the re-inquiry fold (their own tested modules) are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => {
  const { createDesmaLearnDb } = await import("./helpers/desma-learn-db");
  return { prisma: createDesmaLearnDb() };
});
const reinquiry = vi.hoisted(() => ({
  recordReInquiry: vi.fn(async (ev: { leadId: string }) => ({ leadId: ev.leadId })),
  resolveReInquiryContext: vi.fn(async () => ({})),
  notifySupervisorOfReInquiries: vi.fn(async () => undefined),
}));
vi.mock("@/lib/crm-reinquiry", async (orig) => ({ ...(await orig<typeof import("@/lib/crm-reinquiry")>()), ...reinquiry }));
vi.mock("@/lib/crm-notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/crm-notify")>()),
  marketingAdminUserIds: vi.fn(async () => ["marketing-admin-1"]),
}));

import { prisma } from "@/lib/prisma";
import { setLogSink } from "@/lib/logger";
import { POST } from "@/app/api/integrations/desma-learn/route";
import { rows, type FakeDb } from "./helpers/desma-learn-db";
import {
  EMAIL,
  LEARNER,
  NAME,
  OTHER_LEARNER,
  PHONE,
  SECRET,
  consentChanged,
  consentRecord,
  consentWithdrawn,
  leadRequested,
  signedRequest,
  type TestEvent,
} from "./helpers/desma-learn-events";

const db = prisma as unknown as FakeDb;
const logs: string[] = [];

async function deliver(event: TestEvent | string, o: Parameters<typeof signedRequest>[1] = {}) {
  const res = await POST(signedRequest(event, o));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const leads = () => rows(db, "lead");
const learner = (id = LEARNER) => rows(db, "desmaLearnLearner").find((l) => l.id === id);
const activities = (type?: string) => rows(db, "leadActivity").filter((a) => !type || a.type === type);

beforeEach(() => {
  db._reset();
  vi.clearAllMocks();
  process.env.DESMA_LEARN_CRM_SECRET = SECRET;
  delete process.env.DESMA_LEARN_CRM_SECRET_NEXT;
  db.seed("crmLeadStatus", { id: "stage-new", code: "new", label: "New", isDefault: true, active: true, displayOrder: 0 });
  db.seed("leadPulseSource", { id: "source-desma-learn", code: "desma_learn", label: "DESMA LEARN", active: true });
  db.seed("leadPulseSource", { id: "source-meta", code: "meta", label: "Meta", active: true });
  logs.length = 0;
  setLogSink((_level, payload) => logs.push(JSON.stringify(payload)));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  setLogSink(null);
  vi.restoreAllMocks();
  delete process.env.DESMA_LEARN_CRM_SECRET;
});

describe("the endpoint's answers", () => {
  it("is off (404) until DESMA_LEARN_CRM_SECRET is set, or when it is too short", async () => {
    delete process.env.DESMA_LEARN_CRM_SECRET;
    expect((await deliver(leadRequested())).status).toBe(404);
    process.env.DESMA_LEARN_CRM_SECRET = "short";
    expect((await deliver(leadRequested(), { secret: "short" })).status).toBe(404);
    expect(leads()).toHaveLength(0);
  });

  it("answers 401 invalid_signature for a wrong signature, a missing key or a missing signature", async () => {
    const ev = leadRequested();
    expect(await deliver(ev, { secret: "a-different-secret-of-enough-length-000" })).toEqual({ status: 401, body: { error: "invalid_signature" } });
    expect((await deliver(ev, { key: null })).body).toEqual({ error: "invalid_signature" });
    expect((await deliver(ev, { signature: null })).body).toEqual({ error: "invalid_signature" });
    expect(leads()).toHaveLength(0);
    expect(rows(db, "desmaLearnEvent")).toHaveLength(0);
  });

  it("answers 401 stale_request for a correctly signed call outside the 300-second window", async () => {
    const ts = Math.floor(Date.now() / 1000) - 301;
    expect(await deliver(leadRequested(), { ts })).toEqual({ status: 401, body: { error: "stale_request" } });
  });

  it("refuses a replay of a captured call under a fresh key (the key is signed)", async () => {
    const ev = leadRequested();
    const ts = Math.floor(Date.now() / 1000);
    const good = signedRequest(ev, { ts });
    const signature = good.headers.get("x-desma-signature");
    expect((await deliver(ev, { ts, signature, key: `${ev.idempotencyKey}-replay` })).status).toBe(401);
  });

  it("accepts a call signed with the next secret while the secret is being changed", async () => {
    const next = "desma-learn-next-secret-abcdefabcdefabcdef0123";
    process.env.DESMA_LEARN_CRM_SECRET_NEXT = next;
    expect((await deliver(leadRequested(), { secret: next })).status).toBe(200);
  });

  it("answers 413 for a body too large to be an event, before checking anything", async () => {
    const huge = JSON.stringify({ pad: "x".repeat(300 * 1024) });
    expect((await deliver(huge)).status).toBe(413);
  });

  it("answers 400 for a signed body that disagrees with its headers or names no learner", async () => {
    const ev = leadRequested();
    expect((await deliver({ ...ev, idempotencyKey: "desma-learn:lead.requested:other" }, { key: ev.idempotencyKey })).status).toBe(400);
    expect((await deliver(ev, { eventHeader: "consent.withdrawn" })).status).toBe(400);
    expect((await deliver({ ...ev, learner: { id: "not-a-uuid", sequence: 1 } })).status).toBe(400);
    expect((await deliver("not json")).status).toBe(400);
    expect(leads()).toHaveLength(0);
  });
});

describe("lead.requested", () => {
  it("creates one unassigned DESMA LEARN lead and keeps the consent and coverage with the learner", async () => {
    const res = await deliver(leadRequested());
    expect(res).toEqual({ status: 200, body: { ok: true, duplicate: false, outcome: "applied" } });

    expect(leads()).toHaveLength(1);
    const lead = leads()[0];
    expect(lead).toMatchObject({
      candidateName: NAME,
      phoneE164: PHONE,
      email: EMAIL,
      emailKey: EMAIL,
      sourceId: "source-desma-learn",
      statusId: "stage-new",
      assignedToId: null,
      externalKey: `desma-learn:${LEARNER}`,
      whatsappOptedOutAt: null,
      emailOptedOutAt: null,
    });
    expect(learner()).toMatchObject({
      leadId: lead.id,
      lastSequence: 1,
      channels: ["whatsapp", "email"],
      ageBasis: "adult",
      noticeVersion: "2026-12-21.1",
      noticeLanguage: "en",
      track: "nclex-rn",
    });
    expect(learner()!.coverage).toMatchObject({ perAreaNeeded: 20, areasNeeded: 6, areasWithEnoughEvidence: 1 });
    expect(activities("LEAD_CREATED")).toHaveLength(1);
    expect(activities("CONSENT_CHANGED")[0].summary).toContain("Contact only by WhatsApp and Email");
    // The normal new-lead bell for the people who hand out leads.
    expect(rows(db, "crmNotification")).toEqual([
      expect.objectContaining({ userId: "marketing-admin-1", kind: "desma_learn_lead", leadId: lead.id }),
    ]);
    expect(String(rows(db, "crmNotification")[0].body)).toContain("Contact only by WhatsApp and Email");
    // Applied under the learner's lock, and stored without its body.
    expect(db._locks).toContain(`desma-learn:${LEARNER}`);
    expect(rows(db, "desmaLearnEvent")[0]).not.toHaveProperty("data");
    expect(JSON.stringify(rows(db, "desmaLearnEvent"))).not.toContain(PHONE);
  });

  it("keeps a contact detail only for a ticked channel", async () => {
    await deliver(leadRequested({ channels: ["call"], contact: { call: PHONE, email: EMAIL } }));
    expect(leads()[0]).toMatchObject({ phoneE164: PHONE, email: null });
  });

  it("applies a repeat delivery of the same key once only, and answers it 2xx", async () => {
    const ev = leadRequested();
    await deliver(ev);
    const again = await deliver(ev);
    expect(again).toEqual({ status: 200, body: { ok: true, duplicate: true, outcome: "applied" } });
    expect(leads()).toHaveLength(1);
    expect(activities()).toHaveLength(2);
    expect(rows(db, "desmaLearnEvent")).toHaveLength(1);
    expect(rows(db, "crmNotification")).toHaveLength(1);
  });

  it("updates the learner's existing lead on a second yes, never making a second lead", async () => {
    await deliver(leadRequested({ sequence: 1 }));
    await deliver(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp", "email"], remaining: [] }));
    const newPhone = "+919000000002";
    const res = await deliver(
      leadRequested({ sequence: 3, channels: ["whatsapp"], contact: { whatsapp: newPhone }, name: "Example Learner Two" }),
    );
    expect(res.body.outcome).toBe("applied");
    expect(leads()).toHaveLength(1);
    expect(leads()[0]).toMatchObject({ phoneE164: newPhone, candidateName: "Example Learner Two", whatsappOptedOutAt: null });
    expect(leads()[0].emailOptedOutAt).toBeInstanceOf(Date);
    expect(learner()!.channels).toEqual(["whatsapp"]);
    // A re-inquiry, never revived into Re-Marketing (that stage starts the marketing drip).
    expect(reinquiry.recordReInquiry).toHaveBeenCalledWith(
      expect.objectContaining({ leadId: leads()[0].id, source: "DESMA LEARN" }),
      { reMarketingStatusId: null },
    );
  });

  it("links a learner already in the CRM to their oldest lead (the normal dedupe), which keeps its source", async () => {
    const older = db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, sourceId: "source-meta", statusId: "stage-new" });
    db.seed("lead", { candidateName: "Later duplicate", phone: PHONE, phoneE164: PHONE, sourceId: "source-meta", statusId: "stage-new" });
    const res = await deliver(leadRequested());
    expect(res.body.outcome).toBe("applied");
    expect(leads()).toHaveLength(2);
    expect(learner()!.leadId).toBe(older.id);
    // Its source and name stay, and nothing from DESMA LEARN is copied onto it.
    expect(leads()[0]).toMatchObject({ sourceId: "source-meta", candidateName: "Meta enquiry", email: null });
    // A Lost lead that matches is not revived into Re-Marketing: the learner agreed to a call, not to marketing.
    expect(reinquiry.recordReInquiry).toHaveBeenCalledWith(
      expect.objectContaining({ leadId: older.id, source: "DESMA LEARN" }),
      { reMarketingStatusId: null },
    );
    expect(rows(db, "crmNotification")).toHaveLength(0);
    // The learner's own name and details are kept with them, for the card;
    // their number was on the lead already (the match), their address was not.
    expect(learner()).toMatchObject({ name: NAME, phoneE164: PHONE, email: EMAIL, emailKey: EMAIL, sharedPhoneE164: PHONE, sharedEmailKey: null });
  });

  it("on a matched lead, stamps no opt-out for a channel the learner merely did not tick, only for one they withdraw", async () => {
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, email: EMAIL, emailKey: EMAIL, sourceId: "source-meta", statusId: "stage-new" });
    await deliver(leadRequested({ sequence: 1, channels: ["call"] }));
    // The person's existing relationship stands: WhatsApp and email were never
    // part of what they gave DESMA LEARN, so DESMA LEARN takes nothing away.
    expect(leads()[0]).toMatchObject({ whatsappOptedOutAt: null, emailOptedOutAt: null });
    expect(learner()).toMatchObject({ heldChannels: [], deniedChannels: [] });
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).toContain("Linked to this existing lead");

    // A withdrawal of what they did give is a "no" to that channel everywhere.
    await deliver(consentChanged({ sequence: 2, channels: ["call", "email"], changed: ["email"] }));
    await deliver(consentWithdrawn({ sequence: 3, withdrawn: ["email"], remaining: ["call"] }));
    expect(learner()).toMatchObject({ deniedChannels: ["email"], heldChannels: ["email"] });
    expect(leads()[0].emailOptedOutAt).toBeInstanceOf(Date);
    expect(leads()[0].whatsappOptedOutAt).toBeNull();

    // Withdrawing everything stops every channel, the lead's usual ones too.
    await deliver(consentWithdrawn({ sequence: 4, withdrawn: ["call"], remaining: [] }));
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
    expect(learner()!.heldChannels).toEqual(["whatsapp", "email"]);
  });

  it("never copies a learner's DESMA LEARN details onto a matched lead, and records which were on it already", async () => {
    const familyNumber = "+919000000009";
    db.seed("lead", { candidateName: "Meta enquiry", phone: familyNumber, phoneE164: familyNumber, email: EMAIL, emailKey: EMAIL, statusId: "stage-new" });
    await deliver(leadRequested({ sequence: 1, channels: ["call", "email"], contact: { call: PHONE, email: EMAIL } }));
    // Matched on the address: the lead keeps its own details, the learner's number stays with the learner.
    expect(leads()[0]).toMatchObject({ phoneE164: familyNumber, altPhoneE164: null, email: EMAIL });
    expect(learner()).toMatchObject({ phoneE164: PHONE, sharedPhoneE164: null, sharedEmailKey: EMAIL });
    const changed = "+919000000003";
    await deliver(consentChanged({ sequence: 2, channels: ["call", "email"], contact: { call: changed, email: EMAIL }, changed: ["call"] }));
    expect(leads()[0]).toMatchObject({ phoneE164: familyNumber, altPhoneE164: null });
    expect(learner()).toMatchObject({ phoneE164: changed, sharedPhoneE164: null });
  });

  it("does not link a second learner to a lead another learner already holds", async () => {
    await deliver(leadRequested({ learnerId: LEARNER }));
    await deliver(leadRequested({ learnerId: OTHER_LEARNER }));
    expect(leads()).toHaveLength(2);
    expect(learner(OTHER_LEARNER)!.leadId).not.toBe(learner(LEARNER)!.leadId);
  });

  it("refuses a learner under 18 without a verified parent's consent: no lead, no contact", async () => {
    const consent = consentRecord(["whatsapp"], { ageBasis: "parent-consent", parentConsent: null });
    const res = await deliver(leadRequested({ channels: ["whatsapp"], consent }));
    expect(res).toEqual({ status: 200, body: { ok: true, duplicate: false, outcome: "refused_under_18" } });
    expect(leads()).toHaveLength(0);
    expect(rows(db, "desmaLearnLearner")).toHaveLength(0);
    expect(rows(db, "crmNotification")).toHaveLength(0);
    // An age basis we do not know is refused too.
    const unknown = consentRecord(["whatsapp"], { ageBasis: null });
    expect((await deliver(leadRequested({ sequence: 2, channels: ["whatsapp"], consent: unknown }))).body.outcome).toBe("refused_under_18");
  });

  it("accepts a learner under 18 whose parent's consent was verified", async () => {
    const consent = consentRecord(["call"], {
      ageBasis: "parent-consent",
      parentConsent: { verifier: "test-verifier", verifiedAt: "2026-12-20T08:00:00.000Z" },
    });
    expect((await deliver(leadRequested({ channels: ["call"], consent }))).body.outcome).toBe("applied");
    expect(learner()).toMatchObject({ ageBasis: "parent-consent", parentVerifier: "test-verifier" });
  });

  it("stops every channel on an existing lead when a later request is refused as under 18", async () => {
    await deliver(leadRequested({ sequence: 1 }));
    const consent = consentRecord(["whatsapp"], { ageBasis: "parent-consent" });
    expect((await deliver(leadRequested({ sequence: 2, channels: ["whatsapp"], consent }))).body.outcome).toBe("refused_under_18");
    expect(learner()!.channels).toEqual([]);
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
    expect(leads()[0].emailOptedOutAt).toBeInstanceOf(Date);
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).toContain("under 18");
  });

  it("refuses (400) a lead it cannot read, so DESMA LEARN keeps it and alerts", async () => {
    const ev = leadRequested();
    (ev.data.consent as { channels: string[] }).channels = [];
    expect((await deliver(ev)).status).toBe(400);
    const noContact = leadRequested({ contact: { whatsapp: "not a phone" }, channels: ["whatsapp"] });
    expect((await deliver(noContact)).status).toBe(400);
    expect(leads()).toHaveLength(0);
  });
});

describe("ordering", () => {
  it("applies a learner's events in sequence and ignores one older than what it already applied", async () => {
    await deliver(leadRequested({ sequence: 1, channels: ["whatsapp", "email"] }));
    await deliver(consentWithdrawn({ sequence: 3, withdrawn: ["whatsapp"], remaining: ["email"] }));
    // A change from before the withdrawal, delivered late (a retry): ignored.
    const late = await deliver(consentChanged({ sequence: 2, channels: ["whatsapp", "call", "email"] }));
    expect(late.body).toEqual({ ok: true, duplicate: false, outcome: "stale" });
    expect(learner()!.channels).toEqual(["email"]);
    expect(learner()!.lastSequence).toBe(3);
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
  });

  it("takes a withdrawal for an unknown learner and applies nothing — and its older lead, arriving late, is stale", async () => {
    const withdrawn = await deliver(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: [] }));
    expect(withdrawn).toEqual({ status: 200, body: { ok: true, duplicate: false, outcome: "unknown_learner" } });
    // The lead the learner then withdrew from, retried late: never created.
    expect((await deliver(leadRequested({ sequence: 1 }))).body.outcome).toBe("stale");
    expect(leads()).toHaveLength(0);
  });

  it("applies a lead that arrives after its learner withdrew one channel, without that channel (a dead-lettered lead re-sent)", async () => {
    // The lead (WhatsApp and call) was dead-lettered; the learner then withdrew WhatsApp.
    expect((await deliver(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: ["call"] }))).body.outcome).toBe("unknown_learner");
    expect(rows(db, "desmaLearnEvent")[0]).toMatchObject({ type: "consent.withdrawn", reportedChannels: ["call"] });
    // Re-sent with --retry-dead: DESMA LEARN scrubbed the WhatsApp detail, the record still lists it.
    const late = leadRequested({ sequence: 1, channels: ["call"], contact: { call: PHONE } });
    late.data.consent = consentRecord(["whatsapp", "call"]);
    expect((await deliver(late)).body.outcome).toBe("applied");
    expect(leads()).toHaveLength(1);
    expect(learner()).toMatchObject({ channels: ["call"], deniedChannels: ["whatsapp"], lastSequence: 1 });
    expect(learner()!.withdrawnAt).toBeInstanceOf(Date);
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).toContain("A withdrawal of WhatsApp reached DesGro before this request");
    // Only a withdrawal came first, so no later change is reported as missed.
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).not.toContain("A later change from DESMA LEARN");
    // The Marketing Admins are told, as for any new lead, with the channel that is left.
    expect(String(rows(db, "crmNotification")[0].body)).toContain("Contact only by Phone call");
  });

  it("holds back a withdrawn channel even when the late lead still carries its detail", async () => {
    await deliver(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: ["email"] }));
    const res = await deliver(leadRequested({ sequence: 1, channels: ["whatsapp", "email"] }));
    expect(res.body.outcome).toBe("applied");
    expect(learner()).toMatchObject({ channels: ["email"], deniedChannels: ["whatsapp"] });
    // The withdrawn channel's number is not kept: the email was all that was left.
    expect(leads()[0]).toMatchObject({ phoneE164: null, email: EMAIL });
    expect(learner()!.phoneE164).toBeNull();
  });

  it("a later change that could not be applied does not make the lead stale (a dead-lettered lead re-sent with --retry-dead)", async () => {
    // The lead was dead-lettered; the learner then added email, and that change arrived first.
    const change = await deliver(consentChanged({ sequence: 2, channels: ["whatsapp", "email"], changed: ["email"] }));
    expect(change.body.outcome).toBe("unknown_learner");
    // The lead, re-sent later, is applied: the change only added a channel.
    const lead = await deliver(leadRequested({ sequence: 1, channels: ["whatsapp"] }));
    expect(lead.body.outcome).toBe("applied");
    expect(leads()).toHaveLength(1);
    expect(learner()).toMatchObject({ channels: ["whatsapp"], lastSequence: 1 });
    // The timeline says a later change was not applied; the next one brings it up to date.
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).toContain("could not be applied");
    expect((await deliver(consentChanged({ sequence: 3, channels: ["whatsapp", "email"], changed: ["email"] }))).body.outcome).toBe("applied");
    expect(learner()!.channels).toEqual(["whatsapp", "email"]);
    // A change older than one applied is still stale.
    expect((await deliver(consentChanged({ sequence: 2, channels: ["whatsapp"] }))).body.outcome).toBe("stale");
  });

  it("a later refused event makes an older lead stale too", async () => {
    const minor = consentRecord(["whatsapp"], { ageBasis: "parent-consent" });
    expect((await deliver(leadRequested({ sequence: 2, channels: ["whatsapp"], consent: minor }))).body.outcome).toBe("refused_under_18");
    expect((await deliver(leadRequested({ sequence: 1 }))).body.outcome).toBe("stale");
    expect(leads()).toHaveLength(0);
  });
});

describe("consent.changed and consent.withdrawn", () => {
  it("updates the allowed channels at once and stamps or lifts the lead's opt-outs", async () => {
    await deliver(leadRequested({ sequence: 1, channels: ["call"] }));
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
    await deliver(consentChanged({ sequence: 2, channels: ["call", "email"], changed: ["email"] }));
    expect(learner()!.channels).toEqual(["call", "email"]);
    expect(leads()[0]).toMatchObject({ email: EMAIL, emailOptedOutAt: null });
    // WhatsApp was never ticked: its stamp stays.
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).toContain("Contact only by Phone call and Email");
  });

  it("shows a withdrawal on the timeline, with how it was made", async () => {
    await deliver(leadRequested({ sequence: 1 }));
    await deliver(consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: ["email"] }));
    const entry = activities("CONSENT_CHANGED").at(-1)!;
    expect(entry.summary).toBe("DESMA LEARN: the learner withdrew WhatsApp in DESMA LEARN (Me › Privacy). Contact only by Email.");
    expect(entry.metadata).toMatchObject({ withdrawnChannels: ["whatsapp"], remainingChannels: ["email"], via: "privacy-page" });
    expect(learner()!.withdrawnAt).toBeInstanceOf(Date);
    await deliver(consentWithdrawn({ sequence: 3, withdrawn: ["email"], remaining: [], via: "dob-correction" }));
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).toContain("Do not contact this learner by any channel");
  });

  it("reads a withdrawal whose channels cannot be read as a withdrawal of every channel", async () => {
    await deliver(leadRequested({ sequence: 1, channels: ["whatsapp", "email"] }));
    const ev = consentWithdrawn({ sequence: 2, withdrawn: ["whatsapp"], remaining: ["email"] });
    ev.data.withdrawnChannels = "everything";
    expect((await deliver(ev)).body.outcome).toBe("applied");
    expect(learner()!.channels).toEqual([]);
    expect(leads()[0].emailOptedOutAt).toBeInstanceOf(Date);
  });

  it("reads a change it cannot read as stopping every channel until the next one", async () => {
    await deliver(leadRequested({ sequence: 1, channels: ["whatsapp"] }));
    const ev = consentChanged({ sequence: 2, channels: ["whatsapp"] });
    ev.data.consent = { channels: "whatsapp" };
    expect((await deliver(ev)).status).toBe(200);
    expect(learner()!.channels).toEqual([]);
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
  });

  it("never lifts an opt-out it did not set (the candidate's own STOP on a matched lead)", async () => {
    const stopped = new Date("2026-11-01T00:00:00.000Z");
    db.seed("lead", { candidateName: "Meta enquiry", phone: PHONE, phoneE164: PHONE, statusId: "stage-new", whatsappOptedOutAt: stopped });
    await deliver(leadRequested({ sequence: 1, channels: ["whatsapp"] }));
    expect(leads()[0].whatsappOptedOutAt).toEqual(stopped);
    // Email was not ticked, but this lead was already in the CRM: not stamped.
    expect(leads()[0].emailOptedOutAt).toBeNull();
    expect(learner()!.heldChannels).toEqual([]);
  });

  it("refuses a change whose record says under 18 without a verified parent's consent, as it refuses a lead", async () => {
    await deliver(leadRequested({ sequence: 1, channels: ["whatsapp", "email"] }));
    const ev = consentChanged({ sequence: 2, channels: ["whatsapp", "email"] });
    ev.data.consent = consentRecord(["whatsapp", "email"], { ageBasis: "parent-consent", parentConsent: null, action: "changed" });
    expect((await deliver(ev)).body.outcome).toBe("refused_under_18");
    expect(learner()).toMatchObject({ channels: [], lastSequence: 2 });
    expect(learner()!.refusedAt).toBeInstanceOf(Date);
    expect(leads()[0].whatsappOptedOutAt).toBeInstanceOf(Date);
    expect(leads()[0].emailOptedOutAt).toBeInstanceOf(Date);
    expect(String(activities("CONSENT_CHANGED").at(-1)!.summary)).toContain("under 18");
  });

  it("counts a channel as agreed only when the event also carries its contact detail", async () => {
    await deliver(leadRequested({ sequence: 1, channels: ["whatsapp", "email"] }));
    // DESMA LEARN scrubbed the address (a withdrawal elsewhere) but the record still lists email.
    await deliver(consentChanged({ sequence: 2, channels: ["whatsapp", "email"], contact: { whatsapp: PHONE }, changed: ["whatsapp"] }));
    expect(learner()).toMatchObject({ channels: ["whatsapp"], deniedChannels: ["email"] });
    expect(leads()[0].emailOptedOutAt).toBeInstanceOf(Date);
  });
});

describe("privacy", () => {
  it("never logs a contact detail, a name or the body", async () => {
    await deliver(leadRequested());
    await deliver(consentChanged({ sequence: 2, channels: ["call", "email"] }));
    await deliver(leadRequested({ sequence: 3 }), { secret: "wrong-secret-wrong-secret-wrong-secret-00" });
    const ev = leadRequested({ sequence: 4 });
    (ev.data.consent as { channels: string[] }).channels = [];
    await deliver(ev);
    const all = logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [PHONE, "9000000001", EMAIL, NAME, SECRET]) expect(all).not.toContain(secret);
  });
});
