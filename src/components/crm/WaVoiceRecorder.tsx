"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { microphoneErrorMessage } from "@/lib/wa/microphone";
import { recordVoiceNote, type VoiceNoteSession, type VoiceNoteTake } from "@/lib/wa/voice-note-session";

/**
 * Record and send a WhatsApp voice note.
 *
 * Nothing reaches the candidate until Send is pressed. While recording there is
 * a Discard button beside Send; a recording that stops for any other reason —
 * the time cap, the tab going to the background, the browser ending capture —
 * is kept for review with the same two choices; and leaving the thread throws
 * an unsent recording away. (The first version sent on every stop, so a
 * recording could not be taken back at all.)
 *
 * The container the browser hands back is not our choice and not consistent:
 * Chrome produces WebM, Firefox Ogg, Safari MP4. All that matters here is
 * getting OPUS out of it — the server republishes the packets as Ogg, which is
 * the only combination WhatsApp will show as a voice note rather than as a file
 * attachment with a music icon.
 *
 * Two capture settings are load-bearing rather than tuning. `channelCount: 1`
 * because Meta rejects stereo Ogg outright, and an explicit bitrate because
 * Chrome defaults audio-only recording to around 128 kbps — roughly eight times
 * what speech needs, enough to breach the upload limit on a long note, and well
 * past the 512 KB above which WhatsApp shows a download arrow instead of a play
 * button.
 */

/** In preference order. Ogg first: it is what the server wants and skips a step. */
const CANDIDATE_TYPES = [
  "audio/ogg;codecs=opus",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
];

/** Speech is intelligible far below music bitrates, and size is the constraint. */
const AUDIO_BITS_PER_SECOND = 24_000;

/** Long enough for a real answer, short enough to stay inside the upload limit. */
const MAX_SECONDS = 180;

function pickMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  return CANDIDATE_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

type Draft = VoiceNoteTake & { url: string };

const ROUND = "h-9 w-9 shrink-0 rounded-full grid place-items-center transition disabled:opacity-60";
const OUTLINED = `${ROUND} border border-outline-variant text-on-surface-variant hover:bg-surface-container-low`;

export function WaVoiceRecorder({
  conversationId,
  disabled,
  onSent,
  onError,
}: {
  conversationId: string;
  disabled: boolean;
  onSent: () => void;
  onError: (message: string) => void;
}) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<"idle" | "starting" | "recording" | "review">("idle");
  const [seconds, setSeconds] = useState(0);
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [playing, setPlaying] = useState(false);

  const sessionRef = useRef<VoiceNoteSession | null>(null);
  const playerRef = useRef<HTMLAudioElement | null>(null);
  /**
   * Bumped when the thread changes or the recorder goes away, so callbacks that
   * arrive late from an older recording (the permission prompt, the recorder's
   * stop event, an upload) can tell they no longer belong on screen.
   */
  const epochRef = useRef(0);

  // Probed once at mount rather than on click: a button that appears and then
  // fails is worse than one that never appeared. getUserMedia also needs a
  // secure context, so this is a genuine question even in a modern browser.
  useEffect(() => {
    setSupported(
      typeof window !== "undefined" &&
        !!navigator.mediaDevices?.getUserMedia &&
        typeof MediaRecorder !== "undefined" &&
        pickMimeType() !== null,
    );
  }, []);

  // Leaving the thread — another conversation, or closing it — throws away
  // anything not yet sent. It used to SEND it: releasing the microphone stops
  // the recorder, and the stop handler uploaded whatever it had.
  useEffect(() => {
    return () => {
      epochRef.current += 1;
      sessionRef.current?.finish("discard");
      sessionRef.current = null;
      setDraft(null);
      setPhase("idle");
      setSeconds(0);
    };
  }, [conversationId]);

  // A draft owns an object URL and possibly a playing <audio>; both go with it.
  useEffect(() => {
    if (!draft) return;
    return () => {
      playerRef.current?.pause();
      playerRef.current = null;
      setPlaying(false);
      URL.revokeObjectURL(draft.url);
    };
  }, [draft]);

  const upload = useCallback(
    async (blob: Blob): Promise<boolean> => {
      try {
        const form = new FormData();
        form.append("audio", blob, "voice-note");
        const res = await fetch(`/api/crm/wa/conversations/${conversationId}/audio`, {
          method: "POST",
          body: form,
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => null)) as { message?: string } | null;
          onError(payload?.message ?? "That voice note could not be sent.");
          return false;
        }
        return true;
      } catch {
        onError("That voice note could not be sent.");
        return false;
      }
    },
    [conversationId, onError],
  );

  const deliver = useCallback(
    async (take: VoiceNoteTake, epoch: number) => {
      onError(""); // a retry should not leave the last attempt's error up
      setSending(true);
      const ok = await upload(take.blob);
      setSending(false);
      if (ok) {
        onSent();
        if (epoch === epochRef.current) {
          setDraft(null);
          setPhase("idle");
        }
        return;
      }
      // A failed send keeps the recording, so it can be retried or discarded
      // rather than having to be said again.
      if (epoch !== epochRef.current) return;
      setDraft((d) => d ?? { ...take, url: URL.createObjectURL(take.blob) });
      setPhase("review");
    },
    [upload, onSent, onError],
  );

  const start = useCallback(async () => {
    if (phase !== "idle") return;
    onError("");
    const mimeType = pickMimeType();
    if (!mimeType) {
      onError("This browser cannot record audio in a format WhatsApp accepts.");
      return;
    }

    const epoch = epochRef.current;
    setPhase("starting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch (e) {
      if (epoch === epochRef.current) {
        setPhase("idle");
        onError(microphoneErrorMessage(e));
      }
      return;
    }
    // The permission prompt can sit open while someone moves to another thread.
    // A microphone granted for the old one is closed again, not recorded into.
    if (epoch !== epochRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: AUDIO_BITS_PER_SECOND });
    const session = recordVoiceNote({
      stream,
      recorder,
      onEnd: (how, take) => {
        if (sessionRef.current === session) sessionRef.current = null;
        const current = epoch === epochRef.current;
        if (how === "send" && take) {
          // Send was pressed on this thread, so it goes to this thread even if
          // the person has moved on in the moment it took to stop.
          if (current) setPhase("idle");
          void deliver(take, epoch);
          return;
        }
        if (!current) return;
        if (how === "review" && take) {
          setDraft({ ...take, url: URL.createObjectURL(take.blob) });
          setPhase("review");
          return;
        }
        setPhase("idle");
      },
    });
    sessionRef.current = session;
    setSeconds(0);
    setPhase("recording");
  }, [phase, onError, deliver]);

  // The visible clock. Read from the session's start time rather than counted
  // up, because a throttled background tab skips ticks.
  useEffect(() => {
    if (phase !== "recording") return;
    const tick = setInterval(() => setSeconds(sessionRef.current?.elapsed() ?? 0), 500);
    return () => clearInterval(tick);
  }, [phase]);

  // Stopping at the cap KEEPS what was said, for review, rather than discarding
  // it. Nobody wants to be told their three minutes went nowhere.
  useEffect(() => {
    if (phase === "recording" && seconds >= MAX_SECONDS) sessionRef.current?.finish("review");
  }, [phase, seconds]);

  // iOS suspends media capture when the tab goes to the background, which ends
  // the recording whatever we do. Finishing it deliberately keeps the part that
  // was captured — for review on return, not sent behind the person's back.
  useEffect(() => {
    if (phase !== "recording") return;
    const onHide = () => {
      if (document.visibilityState === "hidden") sessionRef.current?.finish("review");
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [phase]);

  const discard = () => {
    if (phase === "recording") {
      sessionRef.current?.finish("discard");
      return;
    }
    setDraft(null);
    setPhase("idle");
  };

  const send = () => {
    if (phase === "recording") {
      sessionRef.current?.finish("send");
      return;
    }
    if (draft) {
      playerRef.current?.pause();
      setPlaying(false);
      void deliver(draft, epochRef.current);
    }
  };

  const togglePlay = () => {
    if (!draft) return;
    if (playing) {
      playerRef.current?.pause();
      setPlaying(false);
      return;
    }
    const audio = playerRef.current ?? new Audio(draft.url);
    playerRef.current = audio;
    audio.onended = () => setPlaying(false);
    audio
      .play()
      .then(() => setPlaying(true))
      .catch(() => setPlaying(false));
  };

  if (supported === false) return null;

  if (phase === "recording" || phase === "review") {
    return (
      <div className="flex items-center gap-sm">
        <button
          type="button"
          onClick={discard}
          disabled={sending}
          aria-label="Discard voice note"
          title="Discard — nothing is sent"
          className={`${ROUND} border border-outline-variant text-error hover:bg-error-container`}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            delete
          </span>
        </button>

        {phase === "recording" ? (
          <span
            className="inline-flex items-center gap-xs text-label-sm text-error tabular-nums"
            role="timer"
            aria-live="off"
          >
            <span className="h-2 w-2 rounded-full bg-error animate-pulse" aria-hidden />
            {clock(seconds)}
            <span className="text-on-surface-variant"> / {clock(MAX_SECONDS)}</span>
          </span>
        ) : (
          <>
            <button
              type="button"
              onClick={togglePlay}
              disabled={sending}
              aria-label={playing ? "Pause" : "Play back before sending"}
              title={playing ? "Pause" : "Play back"}
              className={OUTLINED}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
                {playing ? "pause" : "play_arrow"}
              </span>
            </button>
            <span className="text-label-sm text-on-surface-variant tabular-nums">
              {sending ? "Sending…" : `${clock(draft?.seconds ?? 0)} · not sent`}
            </span>
          </>
        )}

        <button
          type="button"
          onClick={send}
          disabled={sending || disabled}
          aria-label="Send voice note"
          title={phase === "recording" ? "Stop and send" : "Send voice note"}
          className={`${ROUND} bg-primary text-on-primary`}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
            send
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-sm">
      <button
        type="button"
        onClick={() => void start()}
        disabled={sending || disabled || phase === "starting"}
        aria-label="Record a voice note"
        title="Record a voice note"
        className={OUTLINED}
      >
        <span className="material-symbols-outlined" style={{ fontSize: 18 }}>
          mic
        </span>
      </button>
      {sending && <span className="text-label-sm text-on-surface-variant">Sending…</span>}
    </div>
  );
}
