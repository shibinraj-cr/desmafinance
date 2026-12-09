/**
 * Lead Handling Check dashboard — the pure arithmetic over check-in rows
 * (unit-tested in tests/crm-lead-check-view.test.ts). Loading:
 * ./crm-lead-check-dashboard-data.ts; page: /crm/lead-check.
 *
 * Everything here works on plain numbers and strings so the server and the
 * browser agree, and so a filter can be applied in the browser without a trip.
 */
import type { CheckinAnswer } from "./crm-lead-check";

export type CheckinDelivery = "sent" | "delivered" | "read" | "failed" | null;

export type CheckinRow = {
  id: string;
  leadId: string;
  candidateName: string;
  phone: string | null;
  source: string | null;
  /** The BDE asked about. */
  userId: string;
  assignedAt: number;
  /** 'sending' | 'sent' | 'failed' | 'skipped' */
  status: string;
  detail: string | null;
  sentAt: number | null;
  delivery: CheckinDelivery;
  answer: CheckinAnswer | null;
  answeredAt: number | null;
  crmContacted: boolean | null;
  handledAt: number | null;
  handledById: string | null;
  conversationId: string | null;
  createdAt: number;
};

/** One word for where a check-in stands — what the list shows and filters on. */
export type CheckinOutcome = CheckinAnswer | "waiting" | "not_delivered" | "skipped";

export const OUTCOME_LABEL: Record<CheckinOutcome, string> = {
  satisfied: "Satisfied",
  need_info: "Need more info",
  not_contacted: "Not contacted",
  waiting: "No answer yet",
  not_delivered: "Not delivered",
  skipped: "Not sent",
};

export function outcomeOf(r: Pick<CheckinRow, "status" | "answer" | "delivery">): CheckinOutcome {
  if (r.answer) return r.answer;
  if (r.status === "skipped") return "skipped";
  if (r.status === "failed" || r.delivery === "failed") return "not_delivered";
  return "waiting"; // 'sent', or 'sending' still in flight
}

export function isMismatch(r: Pick<CheckinRow, "answer" | "crmContacted">): boolean {
  return r.answer === "not_contacted" && r.crmContacted === true;
}

export type CheckinSummary = {
  /** Messages that went (or were attempted) — skips excluded. */
  sent: number;
  delivered: number;
  answered: number;
  satisfied: number;
  needInfo: number;
  notContacted: number;
  mismatch: number;
  waiting: number;
  notDelivered: number;
  skipped: number;
};

export function summarise(rows: Pick<CheckinRow, "status" | "answer" | "delivery" | "crmContacted">[]): CheckinSummary {
  const s: CheckinSummary = {
    sent: 0,
    delivered: 0,
    answered: 0,
    satisfied: 0,
    needInfo: 0,
    notContacted: 0,
    mismatch: 0,
    waiting: 0,
    notDelivered: 0,
    skipped: 0,
  };
  for (const r of rows) {
    const o = outcomeOf(r);
    if (o === "skipped") {
      s.skipped++;
      continue;
    }
    s.sent++;
    if (o === "not_delivered") {
      s.notDelivered++;
      continue;
    }
    s.delivered++;
    if (o === "waiting") s.waiting++;
    else {
      s.answered++;
      if (o === "satisfied") s.satisfied++;
      if (o === "need_info") s.needInfo++;
      if (o === "not_contacted") s.notContacted++;
      if (isMismatch(r)) s.mismatch++;
    }
  }
  return s;
}

/** Whole-number percentage, or null when there is nothing to divide by. */
export function rate(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part * 100) / whole) : null;
}

export function pctLabel(part: number, whole: number): string {
  const r = rate(part, whole);
  return r === null ? "–" : `${r}%`;
}

export type ConsultantLine = { userId: string; summary: CheckinSummary; satisfaction: number | null };

/** Per BDE, best satisfaction first; people with no answers yet go last, by name. */
export function byConsultant(rows: CheckinRow[], name: (id: string) => string): ConsultantLine[] {
  const groups = new Map<string, CheckinRow[]>();
  for (const r of rows) {
    const g = groups.get(r.userId) ?? [];
    g.push(r);
    groups.set(r.userId, g);
  }
  return [...groups.entries()]
    .map(([userId, rs]) => {
      const summary = summarise(rs);
      return { userId, summary, satisfaction: rate(summary.satisfied, summary.answered) };
    })
    .filter((l) => l.summary.sent > 0 || l.summary.skipped > 0)
    .sort((a, b) => {
      if (a.satisfaction === null && b.satisfaction !== null) return 1;
      if (b.satisfaction === null && a.satisfaction !== null) return -1;
      const d = (b.satisfaction ?? 0) - (a.satisfaction ?? 0);
      return d !== 0 ? d : name(a.userId).localeCompare(name(b.userId));
    });
}

/** Answers someone must act on: "not contacted" first, newest first within each. */
export function needsAction(rows: CheckinRow[]): CheckinRow[] {
  return rows
    .filter((r) => (r.answer === "not_contacted" || r.answer === "need_info") && !r.handledAt)
    .sort((a, b) => {
      if (a.answer !== b.answer) return a.answer === "not_contacted" ? -1 : 1;
      return (b.answeredAt ?? 0) - (a.answeredAt ?? 0);
    });
}

/** Newest first, by when the check-in was decided (sent or skipped). */
export function sortRows(rows: CheckinRow[]): CheckinRow[] {
  return [...rows].sort((a, b) => b.createdAt - a.createdAt);
}

export const OUTCOME_FILTERS: { key: CheckinOutcome | "all"; label: string }[] = [
  { key: "all", label: "All" },
  { key: "satisfied", label: "Satisfied" },
  { key: "need_info", label: "Need more info" },
  { key: "not_contacted", label: "Not contacted" },
  { key: "waiting", label: "No answer yet" },
  { key: "not_delivered", label: "Not delivered" },
  { key: "skipped", label: "Not sent" },
];
