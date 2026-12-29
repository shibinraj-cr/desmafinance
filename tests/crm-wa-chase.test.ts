import { describe, it, expect } from "vitest";
import {
  basicChaseFields,
  hasChaseBasics,
  CHASE_FIELDS,
  DEFAULT_WA_CHASE_GAP_HOURS,
  DEFAULT_WA_CHASE_INTRO,
  WA_CHASE_AUTOFILL_KEY,
  WA_CHASE_FIELDS_KEY,
  WA_CHASE_FILL_WINDOW_DAYS,
  WA_CHASE_GAP_HOURS_KEY,
  WA_CHASE_GRACE_HOURS_KEY,
  WA_CHASE_INTRO_KEY,
  WA_CHASE_MODE_KEY,
  WA_CHASE_PILOT_PCT_KEY,
  WA_CHASE_STALE_HOURS,
  WA_CHASE_TARGET_STATUS_KEY,
  WA_CHASE_TEMPLATES_KEY,
  callCountsAsContact,
  decideAnswer,
  decideSweep,
  describeChaseFields,
  followUpTemplateParams,
  greetingName,
  hasUnsupportedVariables,
  inFillWindow,
  inPilot,
  isCallRequest,
  isExampleEcho,
  isMediaMessage,
  isNotInterestedReply,
  isPlaceholderName,
  isReplyToAsk,
  isUnverifiedFill,
  holdsExactly,
  roundYears,
  leadFieldKey,
  missingChaseFields,
  nextActionAfterSend,
  openingAsk,
  openingMessage,
  parseFieldRecords,
  parseTemplateList,
  parseWaChaseConfig,
  pilotBucket,
  purposeForCategory,
  recordFieldKey,
  renderChaseText,
  stageChangedSince,
  suggestionMatches,
  templateSendProblem,
  waChaseConfigProblems,
  type ChaseLeadFields,
} from "@/lib/crm-wa-chase";

const H = 3_600_000;
const now = new Date("2026-12-22T08:00:00Z");
const PHONE = "+919800000000";

function lead(patch: Partial<ChaseLeadFields> = {}): ChaseLeadFields {
  return {
    candidateName: PHONE,
    phoneE164: PHONE,
    email: null,
    qualificationId: null,
    dob: null,
    experienceYears: null,
    experienceText: null,
    ...patch,
  };
}

describe("parseWaChaseConfig", () => {
  it("is off, asks for all five and fills only email and qualification when nothing is saved", () => {
    const cfg = parseWaChaseConfig({});
    expect(cfg.mode).toBe("off");
    expect(cfg.intro).toBe(DEFAULT_WA_CHASE_INTRO);
    expect(cfg.templates).toEqual([]);
    expect(cfg.gapHours).toBe(DEFAULT_WA_CHASE_GAP_HOURS);
    expect(cfg.targetStatusId).toBeNull();
    expect(cfg.fields).toEqual([...CHASE_FIELDS]);
    expect(cfg.autoFill).toEqual(["qualification", "email"]);
    expect(cfg.pilotPct).toBe(100);
  });

  it("reads saved values and rejects out-of-range hours and unknown modes", () => {
    const cfg = parseWaChaseConfig({
      [WA_CHASE_MODE_KEY]: "live",
      [WA_CHASE_INTRO_KEY]: "  Hello  ",
      [WA_CHASE_TEMPLATES_KEY]: JSON.stringify(["fu1:en", " ", "fu2:en", "fu3:en", "fu4:en"]),
      [WA_CHASE_GAP_HOURS_KEY]: "24",
      [WA_CHASE_GRACE_HOURS_KEY]: "999",
      [WA_CHASE_TARGET_STATUS_KEY]: "st_cnc",
      [WA_CHASE_FIELDS_KEY]: JSON.stringify(["email", "name", "bogus", "email"]),
      [WA_CHASE_AUTOFILL_KEY]: JSON.stringify([]),
      [WA_CHASE_PILOT_PCT_KEY]: "250",
    });
    expect(cfg.mode).toBe("live");
    expect(cfg.intro).toBe("Hello");
    expect(cfg.templates).toEqual(["fu1:en", "fu2:en", "fu3:en"]);
    expect(cfg.gapHours).toBe(24);
    expect(cfg.graceHours).toBe(48);
    expect(cfg.targetStatusId).toBe("st_cnc");
    // Known fields only, once each, in the order a person asks.
    expect(cfg.fields).toEqual(["name", "email"]);
    // An empty saved list means "fill nothing automatically" — not the default.
    expect(cfg.autoFill).toEqual([]);
    expect(cfg.pilotPct).toBe(100);
    expect(parseWaChaseConfig({ [WA_CHASE_MODE_KEY]: "on" }).mode).toBe("off");
    expect(parseWaChaseConfig({ [WA_CHASE_MODE_KEY]: "shadow" }).mode).toBe("shadow");
  });

  it("never asks for nothing", () => {
    expect(parseWaChaseConfig({ [WA_CHASE_FIELDS_KEY]: "[]" }).fields).toEqual([...CHASE_FIELDS]);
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

  it("refuses an inactive or action-only stage, and unapproved or unsendable templates", () => {
    const p = waChaseConfigProblems(
      { templates: ["fu1:en"], targetStatusId: "s" },
      { targetStage: { ...okStage, active: false }, unapprovedTemplates: ["fu1:en"], unsendableTemplates: ["fu2:en — its header has a variable"] },
    );
    expect(p.join(" ")).toMatch(/Not an approved template: fu1:en/);
    expect(p.join(" ")).toMatch(/header has a variable/);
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

  it("lists what is missing in asking order, phone never among it", () => {
    expect(missingChaseFields(lead(), { asked: CHASE_FIELDS })).toEqual(["name", "qualification", "experience", "email", "dob"]);
    expect(
      missingChaseFields(
        lead({ candidateName: "Anjali", email: "a@b.co", qualificationId: "q", dob: new Date("1998-03-12T00:00:00Z"), experienceYears: 0 }),
        { asked: CHASE_FIELDS },
      ),
    ).toEqual([]);
  });

  it("does not ask again for what she gave but was kept as a suggestion", () => {
    expect(missingChaseFields(lead(), { asked: CHASE_FIELDS, answered: ["name", "dob"] })).toEqual(["qualification", "experience", "email"]);
  });

  it("asks only for the fields switched on", () => {
    expect(missingChaseFields(lead(), { asked: ["email", "qualification"] })).toEqual(["qualification", "email"]);
  });

  it("counts a fresher (0 years) and words-only experience as known", () => {
    expect(missingChaseFields(lead({ experienceYears: 0 }), { asked: ["experience"] })).toEqual([]);
    expect(missingChaseFields(lead({ experienceText: "ICU, Aster" }), { asked: ["experience"] })).toEqual([]);
  });

  it("opens with name, qualification and experience; the rest come after", () => {
    expect(openingAsk(["name", "qualification", "experience", "email", "dob"])).toEqual(["name", "qualification", "experience"]);
    // When she already gave those, the opening asks for what is left.
    expect(openingAsk(["email", "dob"])).toEqual(["email", "dob"]);
  });

  it("counts the basics an L2 needs: name, qualification and experience, as far as they are asked", () => {
    expect(basicChaseFields(CHASE_FIELDS)).toEqual(["name", "qualification", "experience"]);
    expect(basicChaseFields(["email", "experience", "name"])).toEqual(["name", "experience"]);
    expect(basicChaseFields(["email", "dob"])).toEqual([]);
  });

  it("has the basics once each is on the lead or waiting as a suggestion — email and DOB not needed", () => {
    expect(hasChaseBasics(lead(), { asked: CHASE_FIELDS })).toBe(false);
    expect(hasChaseBasics(lead({ qualificationId: "q" }), { asked: CHASE_FIELDS, answered: ["name", "experience"] })).toBe(true);
    expect(hasChaseBasics(lead({ qualificationId: "q", experienceYears: 0 }), { asked: CHASE_FIELDS })).toBe(false); // no name yet
    expect(hasChaseBasics(lead({ candidateName: "Anjali", qualificationId: "q", experienceText: "ICU" }), { asked: CHASE_FIELDS })).toBe(true);
    // Nothing basic asked: never "in", rather than always.
    expect(hasChaseBasics(lead(), { asked: ["email"] })).toBe(false);
  });

  it("greets by first name only once there is a real one", () => {
    expect(greetingName(PHONE, PHONE)).toBeNull();
    expect(greetingName("ANJALI MATHEW", PHONE)).toBe("Anjali");
  });

  it("words the missing fields the way a person would", () => {
    expect(describeChaseFields(["email"])).toBe("email ID");
    expect(describeChaseFields(["name", "email"])).toBe("full name and email ID");
    expect(describeChaseFields(["name", "email", "dob"])).toBe("full name, email ID and date of birth");
  });
});

describe("renderChaseText", () => {
  it("fills wording without stray spaces when there is no name", () => {
    expect(renderChaseText("Thank you {first_name}! Could you also share your {missing}?", { firstName: null, missing: ["email"] })).toBe(
      "Thank you! Could you also share your email ID?",
    );
    expect(renderChaseText("Thank you {first_name}!", { firstName: "Anjali", missing: [] })).toBe("Thank you Anjali!");
  });

  it("numbers the opening's questions, gives a matching example and the privacy link", () => {
    const text = renderChaseText(DEFAULT_WA_CHASE_INTRO, {
      firstName: null,
      missing: ["name", "qualification", "experience", "email", "dob"],
      ask: ["name", "qualification", "experience"],
      privacyLink: "https://desgro.in/privacy-policy",
    });
    expect(text).toMatch(/1\. Full name\n2\. Qualification/);
    expect(text).toMatch(/3\. Experience/);
    expect(text).not.toMatch(/Email ID|Date of birth/);
    expect(text).toMatch(/e\.g\. Anu Joseph, BSc Nursing, 2 yrs ICU/);
    expect(text).toMatch(/Reply CALL/);
    expect(text).toMatch(/https:\/\/desgro\.in\/privacy-policy/);
  });

  it("bullets what is still missing, with the reason for the date of birth", () => {
    const text = renderChaseText("{missing_list}", { firstName: null, missing: ["email", "dob"] });
    expect(text).toBe("• Email ID\n• Date of birth (DD/MM/YYYY) – used only to check age limits for licensing and visas");
  });
});

describe("isExampleEcho", () => {
  it("drops our own example sent back, not real details", () => {
    expect(isExampleEcho("e.g. Anu Joseph, BSc Nursing, 2 yrs ICU", ["name", "qualification", "experience"])).toBe(true);
    expect(isExampleEcho("Anu Joseph", ["name"])).toBe(true);
    expect(isExampleEcho("Anu Mathew, GNM, fresher", ["name", "qualification", "experience"])).toBe(false);
    expect(isExampleEcho("", ["name"])).toBe(false);
  });
});

describe("follow-up templates", () => {
  it("passes {{1}} only when the template declares it", () => {
    expect(followUpTemplateParams("Hi {{1}}, still keen?", "Anjali")).toEqual({ "1": "Anjali" });
    expect(followUpTemplateParams("Hi {{ 1 }}, still keen?", null)).toEqual({ "1": "there" });
    expect(followUpTemplateParams("Hi, still keen?", "Anjali")).toEqual({});
    expect(followUpTemplateParams(null, "Anjali")).toEqual({});
  });

  it("flags body variables the chase cannot fill", () => {
    expect(hasUnsupportedVariables("Hi {{1}}")).toBe(false);
    expect(hasUnsupportedVariables("Hi {{1}}, call {{2}}")).toBe(true);
    expect(hasUnsupportedVariables(null)).toBe(false);
  });

  it("refuses a paused template, and variables in the header or a button link", () => {
    const ok = { body: "Hi {{1}}, still keen?", buttons: [{ type: "URL", text: "Apply", url: "https://desma.in/apply" }] };
    expect(templateSendProblem(ok, "APPROVED")).toBeNull();
    expect(templateSendProblem(ok, "PAUSED")).toMatch(/PAUSED/);
    expect(templateSendProblem({ ...ok, headerText: "Hello {{1}}" }, "APPROVED")).toMatch(/header/);
    expect(templateSendProblem({ ...ok, buttons: [{ type: "URL", text: "Go", url: "https://x.in/{{1}}" }] }, "APPROVED")).toMatch(/button/);
    expect(templateSendProblem({ body: "Hi {{2}}" }, "APPROVED")).toMatch(/variables/);
    expect(templateSendProblem(null, "APPROVED")).toMatch(/no copy/);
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

describe("pilot", () => {
  it("puts the same number in the same group every time", () => {
    expect(pilotBucket("+919800000000")).toBe(pilotBucket("919800000000"));
    expect(inPilot(PHONE, 100)).toBe(true);
    expect(inPilot(PHONE, 0)).toBe(false);
  });

  it("splits numbers roughly by the share asked", () => {
    let inside = 0;
    for (let i = 0; i < 2000; i++) if (inPilot(`+9198${String(10_000_000 + i * 7919).padStart(8, "0")}`, 30)) inside++;
    expect(inside / 2000).toBeGreaterThan(0.22);
    expect(inside / 2000).toBeLessThan(0.38);
  });
});

describe("replies", () => {
  it("stops reading replies after the fill window or once the chase is over", () => {
    const late = new Date(now.getTime() + (WA_CHASE_FILL_WINDOW_DAYS + 1) * 24 * H);
    expect(inFillWindow("replied", now, late)).toBe(false);
    expect(inFillWindow("replied", now, now)).toBe(true);
    expect(inFillWindow("moved", null, now)).toBe(false);
    expect(inFillWindow("holdout", null, now)).toBe(false);
    expect(inFillWindow("running", null, now)).toBe(true);
    expect(inFillWindow("shadow", null, late, now)).toBe(false);
    expect(inFillWindow("shadow", null, now, now)).toBe(true);
  });

  it("counts only a message written after our ask as a reply", () => {
    expect(isReplyToAsk(new Date(now.getTime() + 1000), now)).toBe(true);
    expect(isReplyToAsk(new Date(now.getTime() - 1000), now)).toBe(false);
    expect(isReplyToAsk(now, null)).toBe(false);
  });

  it("hears CALL, typed or tapped, but not a sentence that mentions calling", () => {
    expect(isCallRequest("CALL")).toBe(true);
    expect(isCallRequest("call me")).toBe(true);
    expect(isCallRequest("Please call me back")).toBe(true);
    expect(isCallRequest("pls call")).toBe(true);
    expect(isCallRequest(null, "Please call me")).toBe(true);
    expect(isCallRequest("I will call you tomorrow")).toBe(false);
    expect(isCallRequest("Anu, GNM, call centre experience")).toBe(false);
  });

  it("hears not interested", () => {
    expect(isNotInterestedReply("Not interested")).toBe(true);
    expect(isNotInterestedReply("I'm not interested now")).toBe(true);
    expect(isNotInterestedReply("interested")).toBe(false);
    expect(isNotInterestedReply(null, "Not interested")).toBe(true);
  });

  it("knows a voice note or a file has nothing to read", () => {
    expect(isMediaMessage("audio")).toBe(true);
    expect(isMediaMessage("document")).toBe(true);
    expect(isMediaMessage("text")).toBe(false);
  });
});

describe("decideAnswer", () => {
  const base = {
    added: true,
    asked: false,
    missing: ["email" as const],
    missingAskedAt: null,
    thankedAt: null,
    heldAt: null,
    humanReplied: false,
    called: false,
    stageChanged: false,
    callRequested: false,
  };

  it("asks once for the rest after a partial answer", () => {
    expect(decideAnswer(base)).toBe("missing");
    expect(decideAnswer({ ...base, missingAskedAt: now })).toBeNull();
  });

  it("thanks once when everything is in", () => {
    expect(decideAnswer({ ...base, missing: [] })).toBe("thanks");
    expect(decideAnswer({ ...base, missing: [], thankedAt: now })).toBeNull();
  });

  it("holds a question for a person, once — never answers it", () => {
    expect(decideAnswer({ ...base, added: false, asked: true })).toBe("holding");
    expect(decideAnswer({ ...base, added: false, asked: true, heldAt: now })).toBeNull();
    // Details with a question: the details are answered; the question waits for the counsellor.
    expect(decideAnswer({ ...base, asked: true })).toBe("missing");
  });

  it("says nothing to a reply that added nothing", () => {
    expect(decideAnswer({ ...base, added: false })).toBeNull();
  });

  it("says nothing at all once a person stepped in or she asked for a call", () => {
    expect(decideAnswer({ ...base, humanReplied: true })).toBeNull();
    expect(decideAnswer({ ...base, called: true })).toBeNull();
    expect(decideAnswer({ ...base, stageChanged: true })).toBeNull();
    expect(decideAnswer({ ...base, callRequested: true })).toBeNull();
    expect(decideAnswer({ ...base, missing: [], called: true })).toBeNull();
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

describe("schedule and stop signals", () => {
  it("spaces follow-ups by the gap and the move by the grace period", () => {
    const cfg = { gapHours: 48, graceHours: 24 };
    expect(nextActionAfterSend(now, false, cfg).getTime() - now.getTime()).toBe(48 * H);
    expect(nextActionAfterSend(now, true, cfg).getTime() - now.getTime()).toBe(24 * H);
  });

  it("sees a stage change, even out and back, but not clock skew", () => {
    const chase = { startStatusId: "nys", createdAt: now };
    expect(stageChangedSince({ statusId: "fu", stageEnteredAt: null }, chase)).toBe(true);
    expect(stageChangedSince({ statusId: "nys", stageEnteredAt: new Date(now.getTime() - 1000) }, chase)).toBe(false);
    expect(stageChangedSince({ statusId: "nys", stageEnteredAt: new Date(now.getTime() + H) }, chase)).toBe(true);
    expect(stageChangedSince({ statusId: "nys", stageEnteredAt: new Date(now.getTime() + 5_000) }, chase)).toBe(false);
  });

  it("does not take her own missed call for a counsellor reaching her", () => {
    expect(callCountsAsContact("CALL_LOGGED", { outcome: "no_answer" })).toBe(true);
    expect(callCountsAsContact("VOXBAY_CALL", { direction: "outgoing", outcome: "missed" })).toBe(true);
    expect(callCountsAsContact("VOXBAY_CALL", { direction: "incoming", outcome: "answered" })).toBe(true);
    expect(callCountsAsContact("VOXBAY_CALL", { direction: "incoming", outcome: "missed" })).toBe(false);
    expect(callCountsAsContact("NOTE_ADDED", {})).toBe(false);
  });
});

describe("provenance and suggestions", () => {
  const rec = (value: string | number | null, extra: Record<string, unknown> = {}) => ({
    value,
    display: String(value),
    at: now.toISOString(),
    ...extra,
  });

  it("parses stored records and drops junk", () => {
    const parsed = parseFieldRecords({
      email: rec("anu@gmail.com"),
      bogus: rec("x"),
      name: "not an object",
      experience: { value: null, text: "ICU", display: "ICU", at: now.toISOString() },
      dob: { value: null, display: "" },
    });
    expect(Object.keys(parsed).sort()).toEqual(["email", "experience"]);
    expect(parsed.email?.confirmedAt).toBeNull();
    expect(parseFieldRecords(null)).toEqual({});
    expect(parseFieldRecords([1, 2])).toEqual({});
  });

  it("compares a reading with the lead the same way on both sides", () => {
    expect(recordFieldKey("email", rec(" Anu@Gmail.com "))).toBe(leadFieldKey("email", lead({ email: "anu@gmail.com" })));
    expect(recordFieldKey("name", rec("Anu  Joseph"))).toBe(leadFieldKey("name", lead({ candidateName: "anu joseph" })));
    expect(leadFieldKey("name", lead())).toBeNull();
    expect(recordFieldKey("dob", rec("1998-03-12"))).toBe(leadFieldKey("dob", lead({ dob: new Date("1998-03-12T00:00:00Z") })));
    expect(recordFieldKey("experience", rec(2, { text: "2 yrs ICU" }))).toBe(leadFieldKey("experience", lead({ experienceYears: "2" })));
  });

  it("shows the unverified chip only while the lead still holds the unconfirmed fill", () => {
    const r = rec("anu@gmail.com");
    expect(isUnverifiedFill("email", r, lead({ email: "anu@gmail.com" }))).toBe(true);
    expect(isUnverifiedFill("email", { ...r, confirmedAt: now.toISOString() }, lead({ email: "anu@gmail.com" }))).toBe(false);
    expect(isUnverifiedFill("email", r, lead({ email: "anu.j@gmail.com" }))).toBe(false);
    expect(isUnverifiedFill("email", undefined, lead({ email: "anu@gmail.com" }))).toBe(false);
  });

  it("scores a shadow reading against what the counsellor entered", () => {
    expect(suggestionMatches("email", rec("anu@gmail.com"), lead({ email: "ANU@gmail.com" }))).toBe(true);
    expect(suggestionMatches("email", rec("anu@gmail.com"), lead({ email: "other@gmail.com" }))).toBe(false);
    expect(suggestionMatches("email", rec("anu@gmail.com"), lead())).toBeNull();
    // Years against years, even when the counsellor's words differ.
    expect(suggestionMatches("experience", rec(2, { text: "2 yrs" }), lead({ experienceYears: 2, experienceText: "ICU, Aster" }))).toBe(true);
    // Months read as 1.33 match the 1.3 the lead stores.
    expect(suggestionMatches("experience", rec(4 / 3, { text: "1 yr 4 months" }), lead({ experienceYears: "1.3" }))).toBe(true);
  });

  it("rounds years to what the lead stores", () => {
    expect(roundYears(4 / 3)).toBe(1.3);
    expect(roundYears(1.5)).toBe(1.5);
    expect(roundYears(0)).toBe(0);
    expect(recordFieldKey("experience", rec(4 / 3))).toBe(leadFieldKey("experience", lead({ experienceYears: "1.3" })));
  });

  it("treats a value as still the robot's only while the lead holds it exactly", () => {
    const exp = rec(2, { text: "2 yrs ICU" });
    expect(holdsExactly("experience", exp, lead({ experienceYears: "2", experienceText: "2 yrs ICU" }))).toBe(true);
    // A counsellor's touch-up makes it theirs, though it means the same years.
    expect(holdsExactly("experience", exp, lead({ experienceYears: 2, experienceText: "2 yrs ICU, Aster Medcity" }))).toBe(false);
    expect(holdsExactly("name", rec("anu joseph"), lead({ candidateName: "Anu Joseph" }))).toBe(false);
    expect(holdsExactly("name", rec("Anu Joseph"), lead({ candidateName: "Anu Joseph" }))).toBe(true);
    expect(holdsExactly("dob", rec("1998-03-12"), lead({ dob: new Date("1998-03-12T00:00:00Z") }))).toBe(true);
    // And the chip goes with the touch-up.
    expect(isUnverifiedFill("experience", exp, lead({ experienceYears: 2, experienceText: "2 yrs ICU, Aster Medcity" }))).toBe(false);
  });
});
