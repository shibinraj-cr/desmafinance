"use client";

import { useState } from "react";
import { dmAttachmentLabel, dmTextProblem, type DmChannelName } from "@/lib/ig/labels";

/** Instagram / Messenger message bubbles and send box for the CRM inbox. */

export type DmMessage = {
  id: string;
  direction: string;
  body: string | null;
  attachmentType: string | null;
  /** Types of the files we can still try to show, in order. */
  attachments: string[];
  sendStatus: string | null;
  sendError: string | null;
  occurredAt: string;
  sentByName: string | null;
};

export const DM_CHANNEL_NAME: Record<DmChannelName, string> = { instagram: "Instagram", messenger: "Messenger" };

const BUSINESS_SUITE_INBOX = "https://business.facebook.com/latest/inbox/all";

function DmAttachmentView({ messageId, index, type }: { messageId: string; index: number; type: string }) {
  const [gone, setGone] = useState(false);
  const src = `/api/crm/dm/media/${messageId}?i=${index}`;
  const label = dmAttachmentLabel(type);

  if (gone) {
    return <p className="text-label-sm italic text-on-surface-variant">{label}: no longer available here. Open it in Business Suite.</p>;
  }
  if (type === "audio") {
    return <audio controls preload="metadata" src={src} onError={() => setGone(true)} className="w-64 max-w-full h-10" />;
  }
  if (type === "video" || type === "ig_reel" || type === "reel") {
    return <video controls preload="metadata" src={src} onError={() => setGone(true)} className="max-h-72 max-w-full rounded-lg" />;
  }
  if (type === "image") {
    return (
      <a href={src} target="_blank" rel="noreferrer">
        {/* eslint-disable-next-line @next/next/no-img-element -- a candidate's upload of unknown size, served from our own API */}
        <img src={src} alt={label} loading="lazy" onError={() => setGone(true)} className="max-h-72 max-w-full rounded-lg" />
      </a>
    );
  }
  return (
    <a href={src} target="_blank" rel="noreferrer" className="inline-flex items-center gap-xs text-label-sm font-semibold text-primary hover:underline">
      <span className="material-symbols-outlined" style={{ fontSize: 16 }}>
        attach_file
      </span>
      {label}
    </a>
  );
}

const SEND_STATUS: Record<string, { icon: string; cls: string; label: string }> = {
  sending: { icon: "schedule", cls: "text-on-surface-variant", label: "Not confirmed by Meta yet" },
  sent: { icon: "done", cls: "text-on-surface-variant", label: "Sent" },
  failed: { icon: "error", cls: "text-error", label: "Not sent" },
};

export function DmBubble({ message, time }: { message: DmMessage; time: string }) {
  const out = message.direction === "out";
  const status = out && message.sendStatus ? SEND_STATUS[message.sendStatus] : null;
  const failed = message.sendStatus === "failed";
  return (
    <div className={"flex " + (out ? "justify-end" : "justify-start")}>
      <div
        className={
          "max-w-[78%] rounded-xl px-md py-sm space-y-xs " +
          (out ? "bg-primary/10 border border-primary/20" : "bg-surface-container-lowest border border-outline-variant")
        }
      >
        {message.attachments.map((type, i) => (
          <DmAttachmentView key={i} messageId={message.id} index={i} type={type} />
        ))}
        {message.body && <p className="text-body-md text-on-surface whitespace-pre-wrap break-words">{message.body}</p>}
        {!message.body && message.attachments.length === 0 && (
          <p className="text-body-md italic text-on-surface-variant">{dmAttachmentLabel(message.attachmentType)}</p>
        )}
        <div className="flex items-center justify-end gap-xs text-label-sm text-on-surface-variant">
          {failed && <span className="text-error font-semibold">Not sent</span>}
          {out && message.sentByName && <span>{message.sentByName}</span>}
          <span className="tabular-nums">{time}</span>
          {status && (
            <span
              className={"material-symbols-outlined " + status.cls}
              style={{ fontSize: 14 }}
              title={failed && message.sendError ? `${status.label}: ${message.sendError}` : status.label}
            >
              {status.icon}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

const footer = "px-md py-sm border-t border-outline-variant text-label-sm text-on-surface-variant";

export function DmComposer({
  conversationId,
  channel,
  sessionOpen,
  hasInbound,
  canAct,
  connected,
  onSent,
}: {
  conversationId: string;
  channel: DmChannelName;
  sessionOpen: boolean;
  hasInbound: boolean;
  canAct: boolean;
  connected: boolean;
  /** Also called after a failed or unconfirmed send: the attempt is on the thread. */
  onSent: () => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = DM_CHANNEL_NAME[channel];

  if (!canAct) {
    return <div className={footer}>Read-only — only the assigned consultant or an admin can reply in this chat.</div>;
  }
  if (!connected) {
    return <div className={footer}>{name} isn’t connected. An admin can connect it in CRM → Settings → Instagram &amp; Messenger.</div>;
  }
  if (!sessionOpen) {
    return (
      <div className={footer}>
        {hasInbound
          ? `The 24-hour reply window has closed. ${name} has no templates, so reply in `
          : `They haven’t written to us yet, so ${name} won’t accept a message from DesGro. Write to them in `}
        <a href={BUSINESS_SUITE_INBOX} target="_blank" rel="noreferrer" className="font-semibold text-primary hover:underline">
          Business Suite
        </a>
        {hasInbound ? ", or call them." : "."}
      </div>
    );
  }

  const tooLong = text.trim() ? dmTextProblem(channel, text.trim()) : null;

  async function send() {
    if (!text.trim() || sending || tooLong) return;
    setError(null);
    setSending(true);
    const res = await fetch(`/api/crm/dm/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: text }),
    }).catch(() => null);
    setSending(false);
    if (!res) {
      setError("Lost connection. Check the chat before sending this again.");
      onSent();
      return;
    }
    if (!res.ok) {
      const d = (await res.json().catch(() => null)) as { message?: string } | null;
      setError(d?.message ?? "The message could not be sent.");
    } else {
      setText("");
    }
    onSent();
  }

  return (
    <div className="px-md py-sm border-t border-outline-variant space-y-xs">
      {(error || tooLong) && <p className="text-label-sm text-error">{tooLong ?? error}</p>}
      <div className="flex items-end gap-sm">
        <textarea
          value={text}
          readOnly={sending}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // isComposing: Enter that picks a word on a Malayalam / Hindi keyboard is not Send.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          rows={2}
          aria-label={`Reply on ${name}`}
          placeholder={`Reply on ${name}… (Enter to send, Shift+Enter for a new line)`}
          className="flex-1 px-md py-sm rounded-lg border border-outline-variant bg-surface-container-lowest text-body-md resize-none focus:border-primary outline-none"
        />
        <button
          type="button"
          disabled={!text.trim() || sending || !!tooLong}
          onClick={() => void send()}
          className="h-10 px-lg rounded-lg bg-primary text-on-primary text-label-sm font-semibold disabled:opacity-40"
        >
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
    </div>
  );
}
