"use client";

// ════════════════════════════════════════════════════════════════════════════
// LeadCheckApprovalPrompt — asks the Marketing Admin whether Lead Check should
// run for each new L2 consultant. Mounted by the app layout for them only.
//
// Until they say yes or no nothing is sent for that consultant, and closing the
// pop-up only means "ask me again in 15 minutes". The list comes on the shared
// CRM attention poll. Only pressing that button hides it: reloading or moving to
// another page brings it straight back. The snooze lives in localStorage so it
// holds in every tab.
// ════════════════════════════════════════════════════════════════════════════

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { LEAD_CHECK_ASK_EVERY_MINUTES } from "@/lib/crm-lead-check";
import type { LeadCheckApproval, LeadCheckConsultant } from "@/lib/crm-lead-check-consultants";
import { subscribeAttention } from "./crm-attention-feed";

/** Fired on window after an answer, so an open Settings panel refreshes its list. */
export const LEAD_CHECK_DECIDED_EVENT = "desgro:lead-check-decided";

/** Who was waiting when it was snoozed, so someone new is still asked about at once. */
type Snooze = { at: number; ids: string[] };

export function LeadCheckApprovalPrompt({ userId }: { userId: string }) {
  const storageKey = `desgro:lead-check-approval:snoozed:${userId}`;
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const [waiting, setWaiting] = useState<LeadCheckApproval[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Someone else answered first; said outright, since this click did nothing. */
  const [notice, setNotice] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const memory = useRef<Snooze | null>(null);
  // Answered here but possibly still in a poll that was already on its way.
  const answered = useRef(new Set<string>());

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
      const all = (raw as { waiting?: LeadCheckApproval[] } | null)?.waiting ?? [];
      // Once a poll no longer lists them the answer has landed; if they turn up
      // again later (made L1, then L2 again) it is a new question.
      for (const id of answered.current) if (!all.some((c) => c.userId === id)) answered.current.delete(id);
      const list = all.filter((c) => !answered.current.has(c.userId));
      setWaiting(list);
      if (list.length === 0) {
        setOpen(false);
        return;
      }
      const last = snoozed();
      const quiet = !!last && Date.now() - last.at < LEAD_CHECK_ASK_EVERY_MINUTES * 60_000 && list.every((c) => last.ids.includes(c.userId));
      // Snoozed in another tab closes it here too.
      setOpen(!quiet);
    },
    [snoozed],
  );

  useEffect(() => {
    setMounted(true);
    return subscribeAttention("leadCheck", onData);
  }, [onData]);

  const later = useCallback(() => {
    if (waiting.length > 0) snooze(waiting.map((c) => c.userId));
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

  async function decide(c: LeadCheckApproval, decision: "on" | "off") {
    setBusy(c.userId);
    setError(null);
    setNotice(null);
    const res = await fetch("/api/crm/lead-check/consultants", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: c.userId, decision, onlyIfPending: true }),
    }).catch(() => null);
    setBusy(null);
    if (!res?.ok) {
      setError("That didn't save. Please try again.");
      return;
    }
    const body = (await res.json().catch(() => null)) as { changed?: boolean; consultants?: LeadCheckConsultant[] } | null;
    if (body?.changed === false) {
      const now = body.consultants?.find((x) => x.userId === c.userId)?.decision;
      setNotice(
        now === "on" || now === "off"
          ? `Someone has already answered for ${c.name}: Lead Check is ${now}. You can change it in Lead Check › Settings.`
          : `${c.name} is no longer an L2 consultant, so there is nothing to decide.`,
      );
    }
    answered.current.add(c.userId);
    setWaiting((list) => list.filter((w) => w.userId !== c.userId));
    window.dispatchEvent(new Event(LEAD_CHECK_DECIDED_EVENT));
    dialog.current?.focus();
    router.refresh();
  }

  if (!mounted || !(notice || (open && waiting.length > 0))) return null;

  return createPortal(
    <div className="fixed inset-0 z-[71] grid place-items-center p-md">
      <div className="absolute inset-0 bg-black/50" aria-hidden="true" />
      <div
        ref={dialog}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="lead-check-approval-title"
        aria-describedby="lead-check-approval-desc"
        className="relative w-full max-w-[560px] max-h-[85vh] flex flex-col bg-surface-container-lowest border border-outline-variant rounded-xl shadow-xl outline-none"
      >
        <div className="px-lg py-md border-b border-outline-variant">
          <h3 id="lead-check-approval-title" className="text-h3 text-on-surface">
            {waiting.length === 0
              ? "Already answered"
              : `Turn on Lead Check for ${waiting.length === 1 ? waiting[0].name : `${waiting.length} new L2 consultants`}?`}
          </h3>
          <p id="lead-check-approval-desc" className="text-body-md text-on-surface-variant mt-xs">
            {waiting.length === 0
              ? notice
              : "After each lead is assigned, the candidate gets a WhatsApp message asking whether the consultant contacted them. Nothing is sent until you decide. You can change it later in Lead Check › Settings."}
          </p>
        </div>
        <ul className="flex-1 overflow-y-auto divide-y divide-outline-variant px-lg">
          {waiting.map((c) => (
            <li key={c.userId} className="py-md flex flex-wrap items-center gap-sm">
              <span className="flex-1 min-w-[140px] text-body-md font-semibold text-on-surface break-words">{c.name}</span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void decide(c, "off")}
                aria-label={`Keep Lead Check off for ${c.name}`}
                className="h-9 px-md rounded-lg border border-outline-variant text-on-surface text-label-sm font-semibold disabled:opacity-50"
              >
                Keep off
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void decide(c, "on")}
                aria-label={`Turn on Lead Check for ${c.name}`}
                className="h-9 px-md rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-50"
              >
                Turn on
              </button>
            </li>
          ))}
        </ul>
        {notice && waiting.length > 0 && <p role="status" className="px-lg pb-sm text-label-sm text-on-surface">{notice}</p>}
        {error && <p role="alert" className="px-lg pb-sm text-label-sm text-error">{error}</p>}
        <div className="px-lg py-md border-t border-outline-variant flex justify-end">
          <button type="button" onClick={later} className="h-9 px-md text-label-sm font-semibold text-on-surface-variant">
            {waiting.length === 0 ? "Close" : `Ask me again in ${LEAD_CHECK_ASK_EVERY_MINUTES} min`}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
