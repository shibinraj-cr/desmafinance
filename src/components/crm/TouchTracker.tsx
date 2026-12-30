"use client";

import { istDayKey } from "@/lib/dates";
import { touchDayLabel, type TouchPlan } from "@/lib/crm-touch-plan";

/** "Touch points 3 of 6 · next Mon 11 Jan · day 5 of 21", on the lead page. */
export function TouchTracker({ plan }: { plan: TouchPlan }) {
  const today = istDayKey(new Date());
  const callsLeft = plan.callsNeed - plan.callsDone;
  const status = plan.ready
    ? "Can move to Re-marketing, with a reason"
    : plan.next
      ? `Next ${touchDayLabel(plan.next.date, today)}`
      : plan.done >= plan.need && plan.days < plan.daysNeed
        ? `Can move to Re-marketing from ${touchDayLabel(plan.earliestMove, today)}`
        : null;
  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest px-md py-sm shadow-sm">
      <div className="flex flex-wrap items-center gap-x-md gap-y-xs text-label-sm text-on-surface">
        <span className="font-semibold">
          Touch points {Math.min(plan.done, plan.need)} of {plan.need}
        </span>
        <span className="flex gap-xs" aria-hidden>
          {Array.from({ length: plan.need }, (_, i) => (
            <span
              key={i}
              className={"h-2.5 w-2.5 rounded-full " + (i < plan.done ? "bg-primary" : "border border-outline-variant")}
            />
          ))}
        </span>
        {status && <span className="font-bold">{status}</span>}
        <span className="text-on-surface-variant">
          Day {Math.min(plan.days, plan.daysNeed)} of {plan.daysNeed}
        </span>
        <span className="text-on-surface-variant">
          Call days {Math.min(plan.callsDone, plan.callsNeed)} of {plan.callsNeed}
        </span>
      </div>
      <p className="mt-xs text-caption text-on-surface-variant">
        Several contacts in one day count once.
        {plan.touchedToday ? " Today is already counted." : ""}
        {callsLeft > 0 ? " Log calls with the Call button." : ""} Opening a WhatsApp chat doesn&apos;t count.
      </p>
    </div>
  );
}
