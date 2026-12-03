/**
 * One voice-note recording, from the moment the microphone opens to the moment
 * the audio is handed on or thrown away.
 *
 * The rule this exists to enforce: a voice note reaches a candidate only because
 * someone pressed Send. The first version sent whatever had been captured
 * whenever the recorder stopped, for any reason — so there was no way to take a
 * recording back, and leaving the thread mid-recording sent it too, because
 * releasing the microphone stops the recorder and the stop handler uploaded.
 *
 * So every stop carries an intent, and a stop nobody asked for — iOS suspending
 * capture in a background tab, a microphone unplugged — keeps the audio for the
 * person to review rather than sending or losing it.
 *
 * Kept free of React so the decision can be tested without a browser.
 */

export type VoiceNoteEnd = "send" | "review" | "discard";

export type VoiceNoteTake = { blob: Blob; seconds: number };

export type VoiceNoteSession = {
  /** Whole seconds since recording started. */
  elapsed: () => number;
  /** Stop recording; what then happens to the audio is `how`. Safe to call repeatedly. */
  finish: (how: VoiceNoteEnd) => void;
};

/**
 * When more than one intent arrives before the recorder's `stop` event (which is
 * asynchronous), the stronger one wins. An explicit Send is final — it was
 * addressed to this thread when it was pressed. Discard beats review, so leaving
 * the thread a moment after the tab was hidden still throws the audio away.
 */
const STRENGTH: Record<VoiceNoteEnd, number> = { review: 0, discard: 1, send: 2 };

export function recordVoiceNote({
  stream,
  recorder,
  onEnd,
  now = Date.now,
}: {
  stream: MediaStream;
  recorder: MediaRecorder;
  /** Called exactly once. `take` is null for a discard, or when nothing was captured. */
  onEnd: (how: VoiceNoteEnd, take: VoiceNoteTake | null) => void;
  now?: () => number;
}): VoiceNoteSession {
  const chunks: Blob[] = [];
  const startedAt = now();
  let requested: VoiceNoteEnd | null = null;
  let ended = false;

  // The browser's recording indicator stays lit until every track is stopped.
  const releaseMic = () => stream.getTracks().forEach((t) => t.stop());

  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  recorder.onstop = () => {
    if (ended) return;
    ended = true;
    releaseMic();
    const seconds = Math.max(0, Math.round((now() - startedAt) / 1000));
    const how = requested ?? "review";
    if (how === "discard") {
      chunks.length = 0;
      onEnd("discard", null);
      return;
    }
    // `recorder.mimeType`, not the type we asked for: Firefox hands back Ogg
    // when asked for WebM, and the blob has to describe what it actually is or
    // the server parses the wrong container.
    const blob = new Blob(chunks, { type: recorder.mimeType });
    chunks.length = 0;
    if (blob.size === 0) onEnd("discard", null);
    else onEnd(how, { blob, seconds });
  };

  recorder.start();

  return {
    elapsed: () => Math.max(0, Math.floor((now() - startedAt) / 1000)),
    finish(how) {
      if (ended) return;
      if (requested && STRENGTH[how] <= STRENGTH[requested]) return;
      requested = how;
      if (recorder.state !== "inactive") recorder.stop();
      // Throwing the recording away should also turn the microphone off at once,
      // not after the stop event lands.
      if (how === "discard") releaseMic();
    },
  };
}
