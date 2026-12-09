import { describe, it, expect } from "vitest";
import {
  DEFAULT_WA_CHASE_GAP_HOURS,
  DEFAULT_WA_CHASE_INTRO,
  WA_CHASE_ENABLED_KEY,
  WA_CHASE_FILL_WINDOW_DAYS,
  WA_CHASE_GAP_HOURS_KEY,
  WA_CHASE_GRACE_HOURS_KEY,
  WA_CHASE_INTRO_KEY,
  WA_CHASE_STALE_HOURS,
  WA_CHASE_TARGET_STATUS_KEY,
  WA_CHASE_TEMPLATES_KEY,
  decideReply,
  decideSweep,
  describeChaseFields,
  followUpTemplateParams,
  greetingName,
  hasUnsupportedVariables,
  inFillWindow,
  isPlaceholderName,
  isReplyToAsk,
  missingChaseFields,
  nextActionAfterSend,
  openingMessage,
  parseTemplateList,
  parseWaChaseConfig,
  purposeForCategory,
  renderChaseText,
  stageChangedSince,
  waChaseConfigProblems,
} from "@/lib/crm-wa-chase";

const H = 3_600_000;
const now = new Date("2026-12-09T08:00:00Z");

describe("parseWaChaseConfig", () => {
  it("is off with defaults when nothing is saved", () => {
    const cfg = parseWaChaseConfig({});
    expect(cfg.enabled).toBe(false);
    expect(cfg.intro).toBe(DEFAULT_WA_CHASE_INTRO);
    expect(cfg.templates).toEqual([]);
    expect(cfg.gapHours).toBe(DEFAULT_WA_CHASE_GAP_HOURS);
    expect(cfg.targetStatusId).toBeNull();
  });

  it("reads saved values and rejects out-of-range hours", () => {
    const cfg = parseWaChaseConfig({
      [WA_CHASE_ENABLED_KEY]: "1",
      [WA_CHASE_INTRO_KEY]: "  Hello  ",
      [WA_CHASE_TEMPLATES_KEY]: JSON.stringify(["fu1:en", " ", "fu2:en", "fu3:en", "fu4:en"]),
      [WA_CHASE_GAP_HOURS_KEY]: "24",
      [WA_CHASE_GRACE_HOURS_KEY]: "999",
      [WA_CHASE_TARGET_STATUS_KEY]: "st_cnc",
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.intro).toBe("Hello");
    expect(cfg.templates).toEqual(["fu1:en", "fu2:en", "fu3:en"]);
    expect(cfg.gapHours).toBe(24);
    expect(cfg.graceHours).toBe(48);
    expect(cfg.targetStatusId).toBe("st_cnc");
  });

  it("survives a malformed template list", () => {
    expect(parseTemplateList("not json")).toEqual([]);
    expect(parseTemplateList('{"a":1}')).toEqual([]);
  });
});

describe("waChaseConfigProblems", () => {
  const okStage = { label: "Contacted but not connected", active: true, actionOnly: false };

  it("needs a template and a stage", () => {
    expect(waChaseConfigProblems({ templates: [], targetStatusId: null }, { targetStage: null, unapprovedTemplates: [] })).toHaveLength(2);
  });

  it("is happy with an approved template and an active stage", () => {
    expect(waChaseConfigProblems({ templates: ["fu1:en"], targetStatusId: "s" }, { targetStage: okStage, unapprovedTemplates: [] })).toEqual([]);
  });

  it("refuses an inactive or action-only stage and unapproved templates", () => {
    const p = waChaseConfigProblems(
      { templates: ["fu1:en"], targetStatusId: "s" },
      { targetStage: { ...okStage, active: false }, unapprovedTemplates: ["fu1:en"] },
    );
    expect(p.join(" ")).toMatch(/Not an approved template: fu1:en/);
    expect(p.join(" ")).toMatch(/inactive/);
    expect(
      waChaseConfigProblems({ templates: ["a:en"], targetStatusId: "s" }, { targetStage: { ...okStage, actionOnly: true }, unapprovedTemplates: [] }),
    ).toHaveLength(1);
  });
});

describe("names and missing details", () => {
  it("treats the phone-number name the mirror gives as a placeholder", () => {
    expect(isPlaceholderName("+919876543210", "+919876543210")).toBe(true);
    expect(isPlaceholderName("+91 98765 43210", "+919876543210")).toBe(true);
    expect(isPlaceholderName("9876543210", "+919876543210")).toBe(true);
    expect(isPlaceholderName("", "+919876543210")).toBe(true);
    expect(isPlaceholderName("Anjali", "+919876543210")).toBe(false);
    expect(isPlaceholderName("Anjali 2", "+919876543210")).toBe(false);
  });

  it("lists what is missing, phone never among it", () => {
    expect(missingChaseFields({ candidateName: "+919800000000", phoneE164: "+919800000000", email: null, qualificationId: null })).toEqual([
      "name",
      "email",
      "qualification",
    ]);
    expect(missingChaseFields({ candidateName: "Anjali", phoneE164: "+919800000000", email: "a@b.co", qualificationId: "q" })).toEqual([]);
  });

  it("greets by first name only once there is a real one", () => {
    expect(greetingName("+919800000000", "+919800000000")).toBeNull();
    expect(greetingName("ANJALI MATHEW", "+919800000000")).toBe("Anjali");
  });

  it("words the missing fields the way a person would", () => {
    expect(describeChaseFields(["email"])).toBe("email ID");
    expect(describeChaseFields(["name", "email"])).toBe("full name and email ID");
    expect(describeChaseFields(["name", "email", "qualification"])).toBe("full name, email ID and qualification");
  });

  it("fills wording without stray spaces when there is no name", () => {
    expect(renderChaseText("Thank you {first_name}! Could you also share your {missing}?", { firstName: null, missing: ["email"] })).toBe(
      "Thank you! Could you also share your email ID?",
    );
    expect(renderChaseText("Thank you {first_name}!", { firstName: "Anjali", missing: [] })).toBe("Thank you Anjali!");
  });
});

describe("follow-up templates", () => {
  it("passes {{1}} only when the template declares it", () => {
    expect(followUpTemplateParams("Hi {{1}}, still keen?", "Anjali")).toEqual({ "1": "Anjali" });
    expect(followUpTemplateParams("Hi {{ 1 }}, still keen?", null)).toEqual({ "1": "there" });
    expect(followUpTemplateParams("Hi, still keen?", "Anjali")).toEqual({});
    expect(followUpTemplateParams(null, "Anjali")).toEqual({});
  });

  it("flags templates with variables the chase cannot fill", () => {
    expect(hasUnsupportedVariables("Hi {{1}}")).toBe(false);
    expect(hasUnsupportedVariables("Hi {{1}}, call {{2}}")).toBe(true);
    expect(hasUnsupportedVariables(null)).toBe(false);
  });

  it("counts only UTILITY as a service message", () => {
    expect(purposeForCategory("UTILITY")).toBe("service");
    expect(purposeForCategory("utility")).toBe("service");
    expect(purposeForCategory("MARKETING")).toBe("marketing");
    expect(purposeForCategory(null)).toBe("marketing");
  });
});

describe("openingMessage", () => {
  it("asks for everything when the first message gave nothing", () => {
    expect(openingMessage({ missing: ["name", "email", "qualification"], addedField: false })).toBe("intro");
  });
  it("asks only for the rest when it gave something", () => {
    expect(openingMessage({ missing: ["email"], addedField: true })).toBe("missing");
  });
  it("thanks when it gave everything", () => {
    expect(openingMessage({ missing: [], addedField: true })).toBe("thanks");
  });
});

describe("replies", () => {
  const base = {
    status: "replied",
    repliedAt: now,
    now,
    addedField: true,
    missing: ["qualification" as const],
    missingAskedAt: null,
    thankedAt: null,
    humanReplied: false,
  };

  it("asks once for the rest after a partial answer", () => {
    expect(decideReply(base)).toEqual({ fill: true, send: "missing" });
    expect(decideReply({ ...base, missingAskedAt: now })).toEqual({ fill: true, send: null });
  });

  it("thanks once when everything is in", () => {
    expect(decideReply({ ...base, missing: [] })).toEqual({ fill: true, send: "thanks" });
    expect(decideReply({ ...base, missing: [], thankedAt: now })).toEqual({ fill: true, send: null });
  });

  it("says nothing to a reply that added nothing, or once the team has written", () => {
    expect(decideReply({ ...base, addedField: false })).toEqual({ fill: true, send: null });
    expect(decideReply({ ...base, humanReplied: true })).toEqual({ fill: true, send: null });
  });

  it("stops reading replies after the fill window or once the chase is over", () => {
    const late = new Date(now.getTime() + (WA_CHASE_FILL_WINDOW_DAYS + 1) * 24 * H);
    expect(decideReply({ ...base, now: late })).toEqual({ fill: false, send: null });
    expect(inFillWindow("moved", null, now)).toBe(false);
    expect(inFillWindow("running", null, now)).toBe(true);
  });

  it("counts only a message written after our ask as a reply", () => {
    expect(isReplyToAsk(new Date(now.getTime() + 1000), now)).toBe(true);
    expect(isReplyToAsk(new Date(now.getTime() - 1000), now)).toBe(false);
    expect(isReplyToAsk(now, null)).toBe(false);
  });
});

describe("decideSweep", () => {
  const due = {
    status: "running",
    sentCount: 1,
    nextActionAt: new Date(now.getTime() - 60_000),
    followUps: 3,
    now,
    candidateReplied: false,
    stageChanged: false,
    teamReplied: false,
    called: false,
    undeliverable: false,
  };

  it("sends the follow-ups in order, then moves", () => {
    expect(decideSweep(due)).toEqual({ action: "follow_up", step: 1, of: 3 });
    expect(decideSweep({ ...due, sentCount: 3 })).toEqual({ action: "follow_up", step: 3, of: 3 });
    expect(decideSweep({ ...due, sentCount: 4 })).toEqual({ action: "move" });
  });

  it("moves straight after the first ask when no follow-ups are set", () => {
    expect(decideSweep({ ...due, followUps: 0 })).toEqual({ action: "move" });
  });

  it("waits until due", () => {
    expect(decideSweep({ ...due, nextActionAt: new Date(now.getTime() + H) })).toEqual({ action: "wait" });
    expect(decideSweep({ ...due, status: "replied" })).toEqual({ action: "wait" });
  });

  it("puts a reply and every human step ahead of the schedule", () => {
    expect(decideSweep({ ...due, candidateReplied: true, stageChanged: true })).toEqual({ action: "replied" });
    expect(decideSweep({ ...due, stageChanged: true })).toEqual({ action: "stop", reason: "stage_changed" });
    expect(decideSweep({ ...due, teamReplied: true })).toEqual({ action: "stop", reason: "team_replied" });
    expect(decideSweep({ ...due, called: true })).toEqual({ action: "stop", reason: "called" });
    expect(decideSweep({ ...due, undeliverable: true })).toEqual({ action: "stop", reason: "undeliverable" });
    // Even before it is due: a human stepping in ends it now.
    expect(decideSweep({ ...due, teamReplied: true, nextActionAt: new Date(now.getTime() + H) })).toEqual({
      action: "stop",
      reason: "team_replied",
    });
  });

  it("drops a follow-up that went stale while switched off", () => {
    const stale = new Date(now.getTime() - (WA_CHASE_STALE_HOURS + 1) * H);
    expect(decideSweep({ ...due, nextActionAt: stale })).toEqual({ action: "stop", reason: "stale" });
  });
});

describe("schedule", () => {
  it("spaces follow-ups by the gap and the move by the grace period", () => {
    const cfg = { gapHours: 48, graceHours: 24 };
    expect(nextActionAfterSend(now, false, cfg).getTime() - now.getTime()).toBe(48 * H);
    expect(nextActionAfterSend(now, true, cfg).getTime() - now.getTime()).toBe(24 * H);
  });

  it("sees a stage change, even out and back", () => {
    const chase = { startStatusId: "nys", createdAt: now };
    expect(stageChangedSince({ statusId: "fu", stageEnteredAt: null }, chase)).toBe(true);
    expect(stageChangedSince({ statusId: "nys", stageEnteredAt: new Date(now.getTime() - 1000) }, chase)).toBe(false);
    expect(stageChangedSince({ statusId: "nys", stageEnteredAt: new Date(now.getTime() + H) }, chase)).toBe(true);
  });

  it("allows a little clock skew between the lead and the chase", () => {
    const chase = { startStatusId: "nys", createdAt: now };
    expect(stageChangedSince({ statusId: "nys", stageEnteredAt: new Date(now.getTime() + 5_000) }, chase)).toBe(false);
  });
});
