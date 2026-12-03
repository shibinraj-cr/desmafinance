import { describe, it, expect, vi } from "vitest";
import { recordVoiceNote, type VoiceNoteEnd, type VoiceNoteTake } from "@/lib/wa/voice-note-session";

/**
 * A voice note reaches a candidate only because someone pressed Send. The first
 * version uploaded whatever was captured whenever the recorder stopped, so a
 * recording could not be taken back — and leaving the thread mid-recording sent
 * it too, because releasing the microphone stops the recorder.
 */

/**
 * Behaves like the browser's: `stop()` is asynchronous (data, then the stop
 * event), and a recorder whose every track has ended stops itself — which is
 * exactly how releasing the microphone used to trigger a send.
 */
function fakeMedia({ audio = "abc" }: { audio?: string } = {}) {
  const tracks = [{ ended: false, stop: vi.fn() }];
  const recorder = {
    state: "inactive" as RecordingState,
    mimeType: "audio/webm;codecs=opus",
    ondataavailable: null as ((e: { data: Blob }) => void) | null,
    onstop: null as (() => void) | null,
    start() {
      this.state = "recording";
    },
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(audio ? [audio] : []) });
        this.onstop?.();
      });
    },
  };
  for (const t of tracks) {
    t.stop.mockImplementation(() => {
      t.ended = true;
      if (tracks.every((x) => x.ended)) recorder.stop();
    });
  }
  const stream = { getTracks: () => tracks };
  return { recorder, stream, tracks };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function start(opts?: { audio?: string; now?: () => number }) {
  const media = fakeMedia({ audio: opts?.audio });
  const ends: Array<{ how: VoiceNoteEnd; take: VoiceNoteTake | null }> = [];
  const session = recordVoiceNote({
    stream: media.stream as unknown as MediaStream,
    recorder: media.recorder as unknown as MediaRecorder,
    onEnd: (how, take) => ends.push({ how, take }),
    now: opts?.now,
  });
  return { ...media, session, ends };
}

describe("recordVoiceNote", () => {
  it("throws the recording away on Discard, and turns the microphone off at once", async () => {
    const { session, ends, tracks } = start();
    session.finish("discard");
    // Before the stop event lands — the indicator should not linger.
    expect(tracks[0].stop).toHaveBeenCalled();
    await settle();
    expect(ends).toEqual([{ how: "discard", take: null }]);
  });

  it("hands the audio over on Send, typed as what the browser actually recorded", async () => {
    let t = 1_000;
    const { session, ends, tracks } = start({ now: () => t });
    t += 7_400;
    session.finish("send");
    await settle();
    expect(ends).toHaveLength(1);
    expect(ends[0].how).toBe("send");
    expect(ends[0].take?.blob.type).toBe("audio/webm;codecs=opus");
    expect(ends[0].take?.blob.size).toBeGreaterThan(0);
    expect(ends[0].take?.seconds).toBe(7);
    expect(tracks[0].stop).toHaveBeenCalled();
  });

  it("keeps the audio for review when the browser stops recording on its own", async () => {
    // iOS suspending capture in a background tab, or the mic being unplugged.
    const { recorder, ends } = start();
    recorder.stop();
    await settle();
    expect(ends).toHaveLength(1);
    expect(ends[0].how).toBe("review");
    expect(ends[0].take).not.toBeNull();
  });

  it("does not send when the microphone is released without a Send — the original bug", async () => {
    // Releasing the tracks stops the recorder, which fires the stop event. That
    // used to upload; now leaving the thread asks for a discard first.
    const { session, tracks, ends } = start();
    session.finish("discard");
    for (const t of tracks) t.stop();
    await settle();
    expect(ends).toEqual([{ how: "discard", take: null }]);
  });

  it("honours a Send that was already pressed when the thread is left a moment later", async () => {
    const { session, ends } = start();
    session.finish("send");
    session.finish("discard");
    await settle();
    expect(ends.map((e) => e.how)).toEqual(["send"]);
  });

  it("lets a discard override an automatic stop-for-review that has not landed yet", async () => {
    const { session, ends } = start();
    session.finish("review");
    session.finish("discard");
    await settle();
    expect(ends).toEqual([{ how: "discard", take: null }]);
  });

  it("does not downgrade a discard to a review", async () => {
    const { session, ends } = start();
    session.finish("discard");
    session.finish("review");
    await settle();
    expect(ends).toEqual([{ how: "discard", take: null }]);
  });

  it("treats an empty recording as nothing to send", async () => {
    const { session, ends } = start({ audio: "" });
    session.finish("send");
    await settle();
    expect(ends).toEqual([{ how: "discard", take: null }]);
  });

  it("ends exactly once, however many times it is finished", async () => {
    const { session, recorder, ends } = start();
    session.finish("send");
    session.finish("send");
    await settle();
    recorder.onstop?.();
    session.finish("discard");
    await settle();
    expect(ends).toHaveLength(1);
  });

  it("counts elapsed whole seconds from the start", () => {
    let t = 0;
    const { session } = start({ now: () => t });
    t = 2_999;
    expect(session.elapsed()).toBe(2);
    t = 61_000;
    expect(session.elapsed()).toBe(61);
  });
});
