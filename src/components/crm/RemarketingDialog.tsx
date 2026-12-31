"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  REMARKETING_NOTE_CODE,
  REMARKETING_NOTE_MAX,
  REMARKETING_NOT_READY_CODE,
  validRemarketingNote,
} from "@/lib/crm-remarketing-rule";

/** The API's answer to a move into Re-marketing: refused, or a reason is needed. */
export type RemarketingAsk = { kind: "blocked" | "note"; message: string };

export function remarketingAskFrom(j: { error?: string; message?: string } | null | undefined): RemarketingAsk | null {
  if (j?.error === REMARKETING_NOT_READY_CODE) return { kind: "blocked", message: j.message ?? "This lead can't move yet." };
  if (j?.error === REMARKETING_NOTE_CODE) return { kind: "note", message: j.message ?? "" };
  return null;
}

/**
 * Shown when a stage change into Re-marketing is refused. Either it explains
 * what is still missing, or it collects the reason and hands it back so the
 * caller can repeat the same save with `stageNote`.
 */
export function RemarketingDialog({
  ask,
  busy = false,
  onClose,
  onSubmit,
}: {
  ask: RemarketingAsk;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (note: string) => void;
}) {
  const [mounted, setMounted] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;
  const blocked = ask.kind === "blocked";
  return createPortal(
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/50 p-md" onClick={() => !busy && onClose()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={blocked ? "Not ready to move yet" : "Why are you moving this lead?"}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-surface-container-lowest border border-outline-variant rounded-xl shadow-lg p-lg space-y-md"
      >
        <h3 className="text-h3 text-on-surface">{blocked ? "Not ready to move yet" : "Why are you moving this lead?"}</h3>
        {blocked ? (
          <p className="whitespace-pre-line text-body-md text-on-surface">{ask.message}</p>
        ) : (
          <label className="block space-y-xs">
            <span className="text-label-sm text-on-surface-variant">
              Give the reason. It is saved as a note on the lead, so the next follow-up starts from it.
            </span>
            <textarea
              autoFocus
              rows={4}
              maxLength={REMARKETING_NOTE_MAX}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Wants to start after their contract ends in June; fees explained"
              className="w-full px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest outline-none focus:border-primary text-body-md resize-y"
            />
          </label>
        )}
        <div className="flex justify-end gap-base">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="h-10 px-lg rounded-lg border border-outline-variant text-label-sm font-bold text-on-surface hover:bg-surface-container-low disabled:opacity-50"
          >
            {blocked ? "OK" : "Cancel"}
          </button>
          {!blocked && (
            <button
              type="button"
              disabled={busy || !validRemarketingNote(note)}
              onClick={() => onSubmit(note.trim())}
              className="h-10 px-lg rounded-lg bg-primary text-label-sm font-bold text-on-primary hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Moving…" : "Move lead"}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
