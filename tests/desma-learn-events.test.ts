/**
 * Reading DESMA LEARN's events and the consent rules, with no database: what is
 * accepted, what is refused, and how an unreadable withdrawal is read (as a
 * withdrawal of everything — the safe side).
 */
import { describe, expect, it } from "vitest";
import { ageRule, channelList, parseEvent, readContact } from "@/lib/desma-learn/events";
import { allowedChannels, planStamps, stopsStillPending } from "@/lib/desma-learn/consent";
import { EMAIL, LEARNER, PHONE, consentChanged, consentRecord, consentWithdrawn, leadRequested, type TestEvent } from "./helpers/desma-learn-events";

const read = (ev: TestEvent, eventHeader: string | null = ev.type) => parseEvent(ev, { idempotencyKey: ev.idempotencyKey, eventHeader });
const NOW = new Date("2026-12-22T00:00:00.000Z");
const EARLIER = new Date("2026-11-01T00:00:00.000Z");

describe("parseEvent", () => {
  it("reads a lead.requested", () => {
    const r = read(leadRequested());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.event.envelope).toMatchObject({ type: "lead.requested", learnerId: LEARNER, sequence: 1 });
    expect(r.event.data).toMatchObject({
      type: "lead.requested",
      contact: { whatsapp: PHONE, email: EMAIL },
      consent: { channels: ["whatsapp", "email"], purposes: ["counsellor-call"], ageBasis: "adult" },
      coverage: { perAreaNeeded: 20, areasNeeded: 6, areasWithEnoughEvidence: 1 },
    });
  });

  it("refuses an event it cannot attribute, or whose body disagrees with what was signed", () => {
    const ev = leadRequested();
    expect(parseEvent([], { idempotencyKey: ev.idempotencyKey, eventHeader: null }).ok).toBe(false);
    expect(read({ ...ev, type: "lead.deleted" }).ok).toBe(false);
    expect(read(ev, "consent.changed").ok).toBe(false);
    expect(parseEvent(ev, { idempotencyKey: "desma-learn:other-key", eventHeader: ev.type }).ok).toBe(false);
    expect(read({ ...ev, learner: { id: "learner-1", sequence: 1 } }).ok).toBe(false);
    expect(read({ ...ev, learner: { id: LEARNER, sequence: 0 } }).ok).toBe(false);
    expect(read({ ...ev, learner: { id: LEARNER, sequence: 1.5 } }).ok).toBe(false);
    const long = { ...ev, idempotencyKey: "k".repeat(201) };
    expect(read(long).ok).toBe(false);
  });

  it("takes X-Desma-Event as optional", () => {
    expect(read(leadRequested(), null).ok).toBe(true);
  });

  it("refuses a lead it cannot act on safely", () => {
    const noChannels = leadRequested();
    (noChannels.data.consent as { channels: string[] }).channels = [];
    expect(read(noChannels).ok).toBe(false);
    const noPurpose = leadRequested();
    (noPurpose.data.consent as { purposes: string[] }).purposes = [];
    expect(read(noPurpose).ok).toBe(false);
    expect(read({ ...leadRequested(), specVersion: "2" }).ok).toBe(false);
    expect(read({ ...leadRequested(), occurredAt: "yesterday" }).ok).toBe(false);
    expect(read(leadRequested({ channels: ["email"], contact: { email: "not-an-address" } })).ok).toBe(false);
  });

  it("drops a contact detail for a channel the learner did not tick", () => {
    expect(readContact({ whatsapp: PHONE, call: PHONE, email: EMAIL }, ["call"])).toEqual({ call: PHONE });
    expect(readContact({ whatsapp: "+91 90000 00001" }, ["whatsapp"])).toEqual({ whatsapp: PHONE });
  });

  it("always takes a withdrawal; one it cannot read withdraws every channel", () => {
    const good = read(consentWithdrawn({ sequence: 2, withdrawn: ["email"], remaining: ["whatsapp"] }));
    expect(good.ok && good.event.data).toMatchObject({ withdrawnChannels: ["email"], remainingChannels: ["whatsapp"], readAsAll: false });

    const bad = consentWithdrawn({ sequence: 2, withdrawn: ["email"], remaining: ["whatsapp"] });
    bad.data = {};
    const r = read({ ...bad, specVersion: "9", occurredAt: "?" });
    expect(r.ok && r.event.data).toMatchObject({ withdrawnChannels: ["whatsapp", "call", "email"], remainingChannels: [], readAsAll: true });
  });

  it("reads the narrower list when a withdrawal's lists disagree", () => {
    // remainingChannels still names the withdrawn channel, and one the record no longer has.
    const ev = consentWithdrawn({ sequence: 2, withdrawn: ["email"], remaining: ["whatsapp", "email", "call"] });
    ev.data.consent = consentRecord(["whatsapp", "email"]);
    const r = read(ev);
    expect(r.ok && r.event.data).toMatchObject({ remainingChannels: ["whatsapp"] });
  });

  it("reads a change with no readable or empty channel list as stopping everything", () => {
    const empty = consentChanged({ sequence: 2, channels: [] });
    const r = read(empty);
    expect(r.ok && r.event.data).toMatchObject({ type: "consent.changed", consent: null, contact: {} });
  });
});

describe("the age rule", () => {
  it("allows an adult, or a minor with a verified parent's consent, and refuses anything else", () => {
    expect(ageRule({ ageBasis: "adult", parentConsent: null })).toBe("adult");
    expect(ageRule({ ageBasis: "parent-consent", parentConsent: { verifier: "v", verifiedAt: "2026-12-20T08:00:00.000Z" } })).toBe("verified-parent");
    expect(ageRule({ ageBasis: "parent-consent", parentConsent: null })).toBe("refused");
    expect(ageRule({ ageBasis: null, parentConsent: null })).toBe("refused");
    expect(ageRule({ ageBasis: "self-declared", parentConsent: null })).toBe("refused");
  });
});

describe("the channels DesGro may use", () => {
  it("is what DESMA LEARN reports, less any stop made in DesGro and not yet confirmed", () => {
    expect(allowedChannels({ channels: ["whatsapp", "call", "email"], stoppedChannels: ["call"] })).toEqual(["whatsapp", "email"]);
    expect(allowedChannels({ channels: ["email", "whatsapp"], stoppedChannels: [] })).toEqual(["whatsapp", "email"]);
    // A stop is dropped once DESMA LEARN no longer lists the channel (it has the withdrawal).
    expect(stopsStillPending(["whatsapp", "email"], ["whatsapp"])).toEqual(["whatsapp"]);
    expect(stopsStillPending(["whatsapp"], [])).toEqual([]);
  });

  it("stamps an opt-out for each channel not allowed, and lifts only the ones it stamped", () => {
    const none = { whatsappOptedOutAt: null, emailOptedOutAt: null };
    expect(planStamps({ allowed: ["call"], held: [], lead: none, now: NOW })).toEqual({
      data: { whatsappOptedOutAt: NOW, emailOptedOutAt: NOW },
      held: ["whatsapp", "email"],
    });
    // Ours: lifted when the channel is granted again.
    expect(planStamps({ allowed: ["whatsapp"], held: ["whatsapp"], lead: { whatsappOptedOutAt: EARLIER, emailOptedOutAt: null }, now: NOW })).toEqual({
      data: { whatsappOptedOutAt: null, emailOptedOutAt: NOW },
      held: ["email"],
    });
    // Not ours (the candidate's own STOP): left alone, even though the app allows WhatsApp.
    expect(planStamps({ allowed: ["whatsapp", "email"], held: [], lead: { whatsappOptedOutAt: EARLIER, emailOptedOutAt: null }, now: NOW })).toEqual({
      data: {},
      held: [],
    });
  });

  it("names channels the way the timeline does", () => {
    expect(channelList(["whatsapp"])).toBe("WhatsApp");
    expect(channelList(["whatsapp", "email"])).toBe("WhatsApp and Email");
    expect(channelList(["whatsapp", "call", "email"])).toBe("WhatsApp, Phone call and Email");
  });
});
