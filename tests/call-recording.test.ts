import { describe, expect, it } from "vitest";
import { MAX_AUDIO_CHUNK, audioExtension, audioRange, callSummary, recordingSince } from "@/lib/call-recording";

describe("recordingSince", () => {
  const early = new Date("2026-12-31T05:00:00Z");
  const late = new Date("2026-12-31T09:00:00Z");

  it("needs both the switch and the person's agreement", () => {
    expect(recordingSince(null)).toBeNull();
    expect(recordingSince({ enabled: true, enabledAt: early, acceptedAt: null })).toBeNull();
    expect(recordingSince({ enabled: false, enabledAt: early, acceptedAt: late })).toBeNull();
  });
  it("starts at whichever came last", () => {
    expect(recordingSince({ enabled: true, enabledAt: early, acceptedAt: late })).toEqual(late);
    expect(recordingSince({ enabled: true, enabledAt: late, acceptedAt: early })).toEqual(late);
  });
});

describe("audioRange", () => {
  const big = 20 * 1024 * 1024;
  it("caps what one response carries", () => {
    expect(audioRange(null, big)).toEqual({ start: 0, end: MAX_AUDIO_CHUNK - 1 });
    expect(audioRange("bytes=0-", big)).toEqual({ start: 0, end: MAX_AUDIO_CHUNK - 1 });
    expect(audioRange("bytes=5000000-", big)).toEqual({ start: 5000000, end: 5000000 + MAX_AUDIO_CHUNK - 1 });
  });
  it("honours short, last-part and suffix ranges", () => {
    expect(audioRange("bytes=0-1", big)).toEqual({ start: 0, end: 1 });
    expect(audioRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(audioRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
  });
  it("refuses a range outside the file", () => {
    expect(audioRange("bytes=100-", 100)).toBeNull();
    expect(audioRange(null, 0)).toBeNull();
  });
});

describe("labels", () => {
  it("accepts dialer audio only", () => {
    expect(audioExtension("audio/MP4")).toBe("m4a");
    expect(audioExtension("text/html")).toBeNull();
  });
  it("describes the call", () => {
    expect(callSummary({ direction: "outgoing", durationSec: 245 })).toBe("Phone call to the lead · 4 min 05 s");
    expect(callSummary({ direction: "incoming", durationSec: 0 })).toBe("Missed phone call from the lead");
  });
});
