import { describe, it, expect } from "vitest";
import {
  byConsultant,
  needsAction,
  outcomeOf,
  pctLabel,
  rate,
  summarise,
  type CheckinRow,
} from "@/lib/crm-lead-check-view";
import { checkinTemplateProblems } from "@/lib/crm-lead-check";

function row(patch: Partial<CheckinRow> = {}): CheckinRow {
  return {
    id: "c1",
    leadId: "l1",
    candidateName: "Anu",
    phone: "+919800000000",
    source: "Meta",
    userId: "bde1",
    assignedAt: 0,
    status: "sent",
    detail: null,
    sentAt: 1,
    delivery: "delivered",
    answer: null,
    answeredAt: null,
    crmContacted: null,
    handledAt: null,
    handledById: null,
    conversationId: "conv1",
    createdAt: 1,
    ...patch,
  };
}

describe("outcomeOf", () => {
  it("prefers the answer, then skip, then failure, else waiting", () => {
    expect(outcomeOf(row({ answer: "satisfied", delivery: "failed" }))).toBe("satisfied");
    expect(outcomeOf(row({ status: "skipped", delivery: null }))).toBe("skipped");
    expect(outcomeOf(row({ status: "failed" }))).toBe("not_delivered");
    expect(outcomeOf(row({ delivery: "failed" }))).toBe("not_delivered");
    expect(outcomeOf(row({ status: "sending", delivery: null }))).toBe("waiting");
    expect(outcomeOf(row())).toBe("waiting");
  });
});

describe("summarise", () => {
  it("keeps skips out of the sent count and failures out of delivered", () => {
    const s = summarise([
      row({ answer: "satisfied" }),
      row({ answer: "satisfied" }),
      row({ answer: "need_info" }),
      row({ answer: "not_contacted", crmContacted: true }),
      row({ answer: "not_contacted", crmContacted: false }),
      row(),
      row({ status: "failed", delivery: null }),
      row({ status: "skipped", delivery: null }),
    ]);
    expect(s).toEqual({
      sent: 7,
      delivered: 6,
      answered: 5,
      satisfied: 2,
      needInfo: 1,
      notContacted: 2,
      mismatch: 1,
      waiting: 1,
      notDelivered: 1,
      skipped: 1,
    });
  });
});

describe("rate / pctLabel", () => {
  it("rounds and shows a dash with nothing to divide by", () => {
    expect(rate(2, 3)).toBe(67);
    expect(rate(1, 0)).toBeNull();
    expect(pctLabel(0, 0)).toBe("–");
    expect(pctLabel(1, 4)).toBe("25%");
  });
});

describe("byConsultant", () => {
  it("ranks by satisfaction, people with no answers last by name", () => {
    const names: Record<string, string> = { a: "Asha", b: "Bindu", c: "Chitra", d: "Deepa" };
    const lines = byConsultant(
      [
        row({ userId: "a", answer: "need_info" }),
        row({ userId: "b", answer: "satisfied" }),
        row({ userId: "d" }),
        row({ userId: "c" }),
        row({ userId: "a", answer: "satisfied" }),
      ],
      (id) => names[id],
    );
    expect(lines.map((l) => [l.userId, l.satisfaction])).toEqual([
      ["b", 100],
      ["a", 50],
      ["c", null],
      ["d", null],
    ]);
  });
});

describe("needsAction", () => {
  it("lists unhandled not-contacted first, then need-info, newest first", () => {
    const list = needsAction([
      row({ id: "n1", answer: "need_info", answeredAt: 30 }),
      row({ id: "x1", answer: "not_contacted", answeredAt: 10 }),
      row({ id: "x2", answer: "not_contacted", answeredAt: 20 }),
      row({ id: "done", answer: "not_contacted", answeredAt: 40, handledAt: 41 }),
      row({ id: "ok", answer: "satisfied", answeredAt: 50 }),
    ]);
    expect(list.map((r) => r.id)).toEqual(["x2", "x1", "n1"]);
  });
});

describe("checkinTemplateProblems", () => {
  const good = {
    status: "APPROVED",
    spec: {
      headerText: null,
      body: "Hi {{1}}, did {{2}} from DESMA contact you?",
      buttons: [
        { type: "QUICK_REPLY", text: "Yes, satisfied" },
        { type: "QUICK_REPLY", text: "Need more info" },
        { type: "QUICK_REPLY", text: "Not contacted yet" },
      ],
    },
  };

  it("passes the template the engine expects", () => {
    expect(checkinTemplateProblems(good)).toEqual([]);
  });

  it("explains a missing or unapproved template", () => {
    expect(checkinTemplateProblems(null)[0]).toMatch(/No template/);
    expect(checkinTemplateProblems({ ...good, status: "PENDING" })).toEqual([expect.stringMatching(/not approved.*PENDING/)]);
  });

  it("catches the wrong variables, buttons or order", () => {
    expect(checkinTemplateProblems({ ...good, spec: { ...good.spec, body: "Hi {{1}}" } })[0]).toMatch(/exactly two variables/);
    expect(
      checkinTemplateProblems({ ...good, spec: { ...good.spec, buttons: good.spec.buttons.slice(0, 2) } })[0],
    ).toMatch(/three quick-reply/);
    const swapped = [good.spec.buttons[2], good.spec.buttons[1], good.spec.buttons[0]];
    expect(checkinTemplateProblems({ ...good, spec: { ...good.spec, buttons: swapped } })).toHaveLength(2);
    expect(checkinTemplateProblems({ ...good, spec: { ...good.spec, headerText: "Hi {{1}}" } })[0]).toMatch(/header/);
  });
});
