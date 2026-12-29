import { describe, it, expect } from "vitest";
import {
  CHECKIN_NEED_INFO_KIND,
  CHECKIN_NOT_CONTACTED_KIND,
  DEFAULT_LEAD_CHECK_DELAY_HOURS,
  DEFAULT_LEAD_CHECK_TEMPLATE,
  DEFAULT_LEAD_CHECK_THANKS,
  answerFromText,
  checkinAlert,
  checkinPayload,
  checkinSkipReason,
  automationsOnRosterChange,
  introDecision,
  checkinTemplateParams,
  fillThanks,
  firstName,
  isCrmMismatch,
  parseCheckinPayload,
  parseLeadCheckConfig,
  type CheckinCandidate,
} from "@/lib/crm-lead-check";
import { buildTemplateComponents } from "@/lib/wa/cloud-provider";
import { extractInboundMessages } from "@/lib/wa/inbound";

const H = 3_600_000;

describe("check-in payloads", () => {
  it("round-trips every answer", () => {
    for (const a of ["satisfied", "need_info", "not_contacted"] as const) {
      expect(parseCheckinPayload(checkinPayload("ck_1", a))).toEqual({ checkinId: "ck_1", answer: a });
    }
  });

  it("rejects anything that is not ours", () => {
    expect(parseCheckinPayload(null)).toBeNull();
    expect(parseCheckinPayload("Yes, I'm satisfied")).toBeNull();
    expect(parseCheckinPayload("lhc:ck_1:maybe")).toBeNull();
    expect(parseCheckinPayload("lhc::satisfied")).toBeNull();
    expect(parseCheckinPayload("bcast:ck_1:satisfied")).toBeNull();
  });
});

describe("answerFromText", () => {
  it("reads the three button labels", () => {
    expect(answerFromText("Yes, I'm satisfied")).toBe("satisfied");
    expect(answerFromText("Yes, need more info")).toBe("need_info");
    expect(answerFromText("Not contacted yet")).toBe("not_contacted");
  });

  it("never reads 'not contacted' or 'need info' as satisfied", () => {
    expect(answerFromText("NOT CONTACTED YET")).toBe("not_contacted");
    expect(answerFromText("yes but I need more info")).toBe("need_info");
  });

  it("returns null for anything else", () => {
    expect(answerFromText("hello")).toBeNull();
    expect(answerFromText("")).toBeNull();
    expect(answerFromText(null)).toBeNull();
  });
});

describe("parseLeadCheckConfig", () => {
  it("defaults to off with the standard template, delay and texts", () => {
    expect(parseLeadCheckConfig({})).toEqual({
      enabled: false,
      since: null,
      template: DEFAULT_LEAD_CHECK_TEMPLATE,
      delayHours: DEFAULT_LEAD_CHECK_DELAY_HOURS,
      thanks: DEFAULT_LEAD_CHECK_THANKS,
      callTask: true,
    });
  });

  it("reads stored values and ignores bad ones", () => {
    const cfg = parseLeadCheckConfig({
      lead_check_enabled: "1",
      lead_check_since: "2026-12-02T00:00:00.000Z",
      lead_check_template: "my_check:en_US",
      lead_check_delay_hours: "500",
      lead_check_thanks: JSON.stringify({ satisfied: "Great!", need_info: "", other: "x" }),
      lead_check_call_task: "0",
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.since?.toISOString()).toBe("2026-12-02T00:00:00.000Z");
    expect(cfg.template).toBe("my_check:en_US");
    expect(cfg.delayHours).toBe(24);
    expect(cfg.thanks.satisfied).toBe("Great!");
    expect(cfg.thanks.need_info).toBe(DEFAULT_LEAD_CHECK_THANKS.need_info);
    expect(cfg.callTask).toBe(false);
  });

  it("survives malformed JSON and dates", () => {
    const cfg = parseLeadCheckConfig({ lead_check_thanks: "{oops", lead_check_since: "not a date" });
    expect(cfg.thanks).toEqual(DEFAULT_LEAD_CHECK_THANKS);
    expect(cfg.since).toBeNull();
  });
});

describe("checkinSkipReason", () => {
  const now = new Date("2026-12-03T06:00:00Z");
  const ok: CheckinCandidate = {
    assignedAt: new Date(now.getTime() - 25 * H),
    assignmentUserId: "bde1",
    leadAssignedToId: "bde1",
    phoneE164: "+919800000000",
    whatsappUndeliverable: false,
    isStudyAbroad: false,
    stageKind: "active",
    stageParked: false,
    bdeUserActive: true,
    bdeRosterActive: true,
    bdeRosterRole: "l2",
    bdeDecision: "on" as const,
    bdeDecidedAt: null,
  };

  it("asks an ordinary lead of an active L2 BDE", () => {
    expect(checkinSkipReason(ok, now, 24)).toBeNull();
    // Due after the consultant was turned on.
    expect(checkinSkipReason({ ...ok, bdeDecidedAt: ok.assignedAt }, now, 24)).toBeNull();
  });

  it.each([
    ["moved to someone else", { leadAssignedToId: "bde2" }, /no longer with/],
    ["no phone", { phoneE164: null }, /no phone/],
    ["dead number", { whatsappUndeliverable: true }, /not on WhatsApp/],
    ["enrolled", { stageKind: "won" }, /enrolled/],
    ["lost", { stageKind: "lost" }, /closed/],
    ["parked", { stageParked: true }, /parked/],
    ["study abroad", { isStudyAbroad: true }, /Study Abroad/],
    ["inactive user", { bdeUserActive: false }, /no longer active/],
    ["off the roster", { bdeRosterActive: null }, /no longer active/],
    ["supervisor", { bdeRosterRole: "supervisor" }, /not an L2/],
    ["L1 consultant", { bdeRosterRole: "l1" }, /not an L2/],
    ["still waiting for the Marketing Admin", { bdeDecision: "pending" as const }, /not turned on/],
    ["turned off for them", { bdeDecision: "off" as const }, /not turned on/],
    ["due before they were turned on", { bdeDecidedAt: now }, /before Lead Check was turned on/],
    ["three days late", { assignedAt: new Date(now.getTime() - 73 * H) }, /more than 2 days/],
  ] as const)("skips when %s", (_label, patch, reason) => {
    expect(checkinSkipReason({ ...ok, ...patch } as CheckinCandidate, now, 24)).toMatch(reason);
  });
});

describe("message content", () => {
  it("tidies first names and falls back when there is none", () => {
    expect(firstName("ANU  JOSEPH", "there")).toBe("Anu");
    expect(firstName("  ", "there")).toBe("there");
    expect(firstName(null, "our consultant")).toBe("our consultant");
  });

  it("builds body variables and one payload per button", () => {
    expect(checkinTemplateParams({ checkinId: "ck_9", candidateName: "anu joseph", consultantName: "Arya M" })).toEqual({
      "1": "Anu",
      "2": "Arya",
      "button.0.payload": "lhc:ck_9:satisfied",
      "button.1.payload": "lhc:ck_9:need_info",
      "button.2.payload": "lhc:ck_9:not_contacted",
    });
  });

  it("sends the payloads as quick-reply buttons, after the body", () => {
    const components = buildTemplateComponents(
      checkinTemplateParams({ checkinId: "ck_9", candidateName: "Anu", consultantName: "Arya" }),
    );
    expect(components).toEqual([
      { type: "body", parameters: [{ type: "text", text: "Anu" }, { type: "text", text: "Arya" }] },
      { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: "lhc:ck_9:satisfied" }] },
      { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: "lhc:ck_9:need_info" }] },
      { type: "button", sub_type: "quick_reply", index: "2", parameters: [{ type: "payload", payload: "lhc:ck_9:not_contacted" }] },
    ]);
  });

  it("leaves URL buttons as they were", () => {
    expect(buildTemplateComponents({ "button.0.1": "abc" })).toEqual([
      { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "abc" }] },
    ]);
  });

  it("fills the thank-you placeholders", () => {
    expect(fillThanks(DEFAULT_LEAD_CHECK_THANKS.satisfied, { candidateName: "ANU", consultantName: "Arya M" })).toBe(
      "Thank you, Anu! Glad Arya could help. Reply here anytime if you have more questions.",
    );
  });
});

describe("alerts", () => {
  it("flags a mismatch only on 'not contacted' with CRM contact", () => {
    expect(isCrmMismatch("not_contacted", true)).toBe(true);
    expect(isCrmMismatch("not_contacted", false)).toBe(false);
    expect(isCrmMismatch("satisfied", true)).toBe(false);
  });

  it("words the not-contacted alert for the owner and for managers", () => {
    const base = { answer: "not_contacted" as const, candidateName: "Anu Joseph", consultantName: "Arya M" };
    expect(checkinAlert({ ...base, crmContacted: false, forOwner: true })).toEqual({
      kind: CHECKIN_NOT_CONTACTED_KIND,
      title: "Candidate says not contacted",
      body: "Anu Joseph says you have not contacted them yet.",
    });
    expect(checkinAlert({ ...base, crmContacted: true, forOwner: false })?.body).toBe(
      "Anu Joseph says Arya M has not contacted them yet. The CRM shows contact was made, so please check the number and the call log.",
    );
  });

  it("alerts on need-info and stays quiet on satisfied", () => {
    const base = { candidateName: "Anu", consultantName: "Arya", crmContacted: true, forOwner: true };
    expect(checkinAlert({ ...base, answer: "need_info" })?.kind).toBe(CHECKIN_NEED_INFO_KIND);
    expect(checkinAlert({ ...base, answer: "satisfied" })).toBeNull();
  });
});

describe("inbound taps", () => {
  it("keeps a template quick reply's payload and the message it answers", () => {
    const [msg] = extractInboundMessages({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: "919800000000",
                    id: "wamid.TAP",
                    timestamp: "1764748800",
                    type: "button",
                    context: { from: "15550000000", id: "wamid.CHECKIN" },
                    button: { text: "Not contacted yet", payload: "lhc:ck_1:not_contacted" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(msg.type).toBe("button");
    expect(msg.body).toBe("Not contacted yet");
    expect(msg.buttonPayload).toBe("lhc:ck_1:not_contacted");
    expect(msg.contextId).toBe("wamid.CHECKIN");
  });

  it("reads an interactive reply's id and leaves plain text alone", () => {
    const [tap, text] = extractInboundMessages({
      messages: [
        { from: "919800000000", id: "w1", type: "interactive", interactive: { button_reply: { id: "x1", title: "Yes" } } },
        { from: "919800000000", id: "w2", type: "text", text: { body: "hi" } },
      ],
    });
    expect(tap.buttonPayload).toBe("x1");
    expect(text.buttonPayload).toBeNull();
    expect(text.contextId).toBeNull();
  });
});

describe("automationsOnRosterChange", () => {
  const now = new Date("2026-12-29T08:00:00Z");
  const base = { previousRole: null, nextRole: "l2", choices: {}, byApprover: false, now };
  const asked = { leadCheck: "pending", leadCheckDecidedAt: null, assignIntroPending: true };

  it("asks about both messages for anyone who becomes L2, new or promoted", () => {
    expect(automationsOnRosterChange(base)).toEqual(asked);
    expect(automationsOnRosterChange({ ...base, previousRole: "l1", byApprover: true })).toEqual(asked);
  });

  it("takes the Marketing Admin's choices on the form, and nobody else's", () => {
    const choices = { intro: "off", leadCheck: "on" } as const;
    expect(automationsOnRosterChange({ ...base, choices, byApprover: true })).toEqual({
      leadCheck: "on", leadCheckDecidedAt: now, assignIntroPending: false, sendAssignIntro: false,
    });
    expect(automationsOnRosterChange({ ...base, choices, byApprover: false })).toEqual(asked);
  });

  it("still asks about the one left unanswered", () => {
    expect(automationsOnRosterChange({ ...base, choices: { intro: "on" }, byApprover: true })).toEqual({
      leadCheck: "pending", leadCheckDecidedAt: null, assignIntroPending: false, sendAssignIntro: true,
    });
  });

  it("leaves the decisions alone for an L2 who stays L2, and for L1s and supervisors", () => {
    expect(automationsOnRosterChange({ ...base, previousRole: "l2" })).toEqual({});
    expect(automationsOnRosterChange({ ...base, nextRole: "l1", choices: { intro: "on" }, byApprover: true })).toEqual({});
    expect(automationsOnRosterChange({ ...base, nextRole: "supervisor", previousRole: "l2" })).toEqual({});
  });

  it("reads the intro's two columns as one answer", () => {
    expect(introDecision({ assignIntroPending: true, sendAssignIntro: true })).toBe("pending");
    expect(introDecision({ assignIntroPending: false, sendAssignIntro: true })).toBe("on");
    expect(introDecision({ assignIntroPending: false, sendAssignIntro: false })).toBe("off");
  });
});
