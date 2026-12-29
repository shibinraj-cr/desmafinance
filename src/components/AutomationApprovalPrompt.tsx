"use client";

// ════════════════════════════════════════════════════════════════════════════
// AutomationApprovalPrompt — asks the Marketing Admin whether each automated
// WhatsApp message (the intro on assignment, Lead Check a day later) should run
// for each new L2 consultant. Mounted by the app layout for them only.
//
// Until they say yes or no that message is not sent for that consultant, and closing the
// pop-up only means "ask me again in 15 minutes". The list comes on the shared
// CRM attention poll. Only pressing that button hides it: reloading or moving to
// another page brings it straight back. The snooze lives in localStorage so it
// holds in every tab.
// ════════════════════════════════════════════════════════════════════════════

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { AUTOMATION_ASK_EVERY_MINUTES, AUTOMATION_LABEL, type ConsultantAutomation } from "@/lib/crm-lead-check";
import type { AutomationApproval, AutomationConsultant } from "@/lib/crm-consultant-automations";
import { subscribeAttention } from "./crm-attention-feed";

/** Fired on window after an answer, so an open Settings panel refreshes its list. */
export const AUTOMATION_DECIDED_EVENT = "desgro:automation-decided";

const WHAT: Record<ConsultantAutomation, string> = {
  intro: "Introduces the consultant to the candidate as soon as a lead is assigned.",
  leadCheck: "Asks the candidate, some time after the lead is assigned, whether the consultant contacted them.",
};

/** One question: this message, for this person. */
const keyOf = (c: AutomationApproval) => `${c.userId}:${c.automation}`;

/** What was waiting when it was snoozed, so anything new is still asked about at once. */
type Snooze = { at: number; ids: string[] };

export function AutomationApprovalPrompt({ userId }: { userId: string }) {
  const storageKey = `desgro:automation-approval:snoozed:${userId}`;
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [waiting, setWaiting] = useState<AutomationApproval[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Someone else answered first; said outright, since this click did nothing. */
  const [notice, setNotice] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const memory = useRef<Snooze | null>(null);
  // Answered here but possibly still in a poll that was already on its way.
  const answered = useRef(new Map<string, number>());

  const snoozed = useCallback((): Snooze | null => {
    try {
      const v = JSON.parse(window.localStorage.getItem(storageKey) ?? "null") as Snooze | null;
      if (v && typeof v.at === "number" && Array.isArray(v.ids)) return v;
    } catch {
      /* storage blocked or unreadable — fall through to memory */
    }
    return memory.current;
  }, [storageKey]);

  const snooze = useCallback(
    (ids: string[]) => {
      memory.current = { at: Date.now(), ids };
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(memory.current));
      } catch {
        /* memory copy is enough */
      }
    },
    [storageKey],
  );

  const onData = useCallback(
    (raw: unknown) => {
      const all = (raw as { waiting?: AutomationApproval[] } | null)?.waiting ?? [];
      // Once a poll no longer lists them, or two minutes on, the answer has landed;
      // if they turn up again (made L1, then L2 again) it is a new question.
      for (const [id, at] of answered.current)
        if (Date.now() - at > 120_000 || !all.some((c) => keyOf(c) === id)) answered.current.delete(id);
      const list = all.filter((c) => !answered.current.has(keyOf(c)));
      setWaiting(list);
      if (list.length === 0) {
        setOpen(false);
        return;
      }
      const last = snoozed();
      const quiet = !!last && Date.now() - last.at < AUTOMATION_ASK_EVERY_MINUTES * 60_000 && list.every((c) => last.ids.includes(keyOf(c)));
      // Snoozed in another tab closes it here too.
      setOpen(!quiet);
    },
    [snoozed],
  );

  useEffect(() => {
    setMounted(true);
    return subscribeAttention("automations", onData);
  }, [onData]);

  const later = useCallback(() => {
    if (waiting.length > 0) snooze(waiting.map(keyOf));
    setError(null);
    setNotice(null);
    setOpen(false);
  }, [snooze, waiting]);

  // Take the focus, and Escape, from anything underneath (another pop-up can
  // open on the same poll): what's behind must not be snoozed unseen.
  const visible = open || notice !== null;
  useEffect(() => {
    if (!visible) return;
    const t = window.setTimeout(() => dialog.current?.focus(), 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      later();
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [visible, later]);

  async function decide(c: AutomationApproval, decision: "on" | "off") {
    setBusy(keyOf(c));
    setError(null);
    setNotice(null);
    const res = await fetch("/api/crm/consultant-automations", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: c.userId, automation: c.automation, decision, onlyIfPending: true }),
    }).catch(() => null);
    setBusy(null);
    if (!res?.ok) {
      setError("That didn't save. Please try again.");
      return;
    }
    const body = (await res.json().catch(() => null)) as { changed?: boolean; consultants?: AutomationConsultant[] } | null;
    if (body?.changed === false) {
      const now = body.consultants?.find((x) => x.userId === c.userId)?.[c.automation];
      setNotice(
        now === "on" || now === "off"
          ? `Someone has already answered for ${c.name}: ${AUTOMATION_LABEL[c.automation]} is ${now}. You can change it in Lead Check › Settings.`
          : `${c.name} is no longer an L2 consultant, so there is nothing to decide.`,
      );
    }
    answered.current.set(keyOf(c), Date.now());
    setWaiting((list) => list.filter((w) => keyOf(w) !== keyOf(c)));
    window.dispatchEvent(new Event(AUTOMATION_DECIDED_EVENT));
    dialog.current?.focus();
    router.refresh();
  }

  if (!mounted || !(notice || (open && waiting.length > 0))) return null;

  // The poll lists one person's questions together.
  const people = waiting.reduce<{ userId: string; name: string; asks: AutomationApproval[] }[]>((out, c) => {
    const last = out[out.length - 1];
    if (last?.userId === c.userId) last.asks.push(c);
    else out.push({ userId: c.userId, name: c.name, asks: [c] });
    return out;
  }, []);

  return createPortal(
    <div className="fixed inset-0 z-[71] grid place-items-center p-md">
      <div className="absolute inset-0 bg-black/50" aria-hidden="true" />
      <div
        ref={dialog}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="automation-approval-title"
        aria-describedby="automation-approval-desc"
        className="relative w-full max-w-[560px] max-h-[85vh] flex flex-col bg-surface-container-lowest border border-outline-variant rounded-xl shadow-xl outline-none"
      >
        <div className="px-lg py-md border-b border-outline-variant">
          <h3 id="automation-approval-title" className="text-h3 text-on-surface">
            {waiting.length === 0
              ? "Already answered"
              : `Send automatic WhatsApp messages for ${people.length === 1 ? people[0].name : `${people.length} new L2 consultants`}?`}
          </h3>
          <p id="automation-approval-desc" className="text-body-md text-on-surface-variant mt-xs">
            {waiting.length === 0
              ? notice
              : `A message stays off until you turn it on.${
                  waiting.some((c) => c.automation === "intro") ? " Leads assigned before then don't get the intro later." : ""
                } You can change your answer in Lead Check › Settings.`}
          </p>
        </div>
        <ul className="flex-1 overflow-y-auto divide-y divide-outline-variant px-lg">
          {people.map((p) => (
            <li key={p.userId} className="py-md flex flex-col gap-md">
              {people.length > 1 && <span className="text-body-md font-semibold text-on-surface break-words">{p.name}</span>}
              {p.asks.map((c) => (
                <div key={keyOf(c)} className="flex flex-wrap items-center gap-sm">
                  <span className="flex-1 min-w-[200px]">
                    <span className="block text-body-md font-semibold text-on-surface">{AUTOMATION_LABEL[c.automation]}</span>
                    <span className="block text-caption text-on-surface-variant">{WHAT[c.automation]}</span>
                  </span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void decide(c, "off")}
                    aria-label={`Keep ${AUTOMATION_LABEL[c.automation]} off for ${c.name}`}
                    className="h-9 px-md rounded-lg border border-outline-variant text-on-surface text-label-sm font-semibold disabled:opacity-50"
                  >
                    Keep off
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void decide(c, "on")}
                    aria-label={`Turn on ${AUTOMATION_LABEL[c.automation]} for ${c.name}`}
                    className="h-9 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-50"
                  >
                    Turn on
                  </button>
                </div>
              ))}
            </li>
          ))}
        </ul>
        {notice && waiting.length > 0 && <p role="status" className="px-lg pb-sm text-label-sm text-on-surface">{notice}</p>}
        {error && <p role="alert" className="px-lg pb-sm text-label-sm text-error">{error}</p>}
        <div className="px-lg py-md border-t border-outline-variant flex justify-end">
          <button type="button" onClick={later} className="h-9 px-md text-label-sm font-semibold text-on-surface-variant">
            {waiting.length === 0 ? "Close" : `Ask me again in ${AUTOMATION_ASK_EVERY_MINUTES} min`}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
