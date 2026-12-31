/**
 * Call recordings from the BDEs' work phones: the rules, without the database.
 *
 * Android doesn't let an app record a call, so the phone's own dialer does it.
 * The DesGro app reads the phone's call log, finds the file the dialer made for
 * each answered call and uploads it. The phone holds no state of its own: it
 * re-sends its recent calls and the server answers with the ones it still needs.
 */

/** How far back the phone re-sends its calls, and how long a recording may still turn up. */
export const SYNC_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

/** Hours of audio at a dialer's bitrate; anything larger isn't a phone call. */
export const MAX_RECORDING_BYTES = 200 * 1024 * 1024;

/**
 * The most audio one response carries. Vercel caps a function's response at
 * 4.5 MB, and a player asks for the next stretch by itself.
 */
export const MAX_AUDIO_CHUNK = 4 * 1024 * 1024;

export type CallStatus = "unanswered" | "waiting" | "missing" | "uploaded" | "deleted";

/** What the dialers write. The extension only makes the stored file recognisable. */
const AUDIO_TYPES: Record<string, string> = {
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/mp4a-latm": "m4a",
  "audio/aac": "aac",
  "audio/aac-adts": "aac",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/amr": "amr",
  "audio/amr-wb": "awb",
  "audio/3gpp": "3gp",
  "audio/3gp": "3gp",
};

/** Storage extension for an audio type, or null when it isn't one we accept. */
export function audioExtension(contentType: string): string | null {
  return AUDIO_TYPES[contentType.trim().toLowerCase()] ?? null;
}

/** Calls count from the later of "switched on" and "agreed"; null while either is missing. */
export function recordingSince(
  r: { enabled: boolean; enabledAt: Date | null; acceptedAt: Date | null } | null | undefined,
): Date | null {
  if (!r?.enabled || !r.enabledAt || !r.acceptedAt) return null;
  return r.enabledAt > r.acceptedAt ? r.enabledAt : r.acceptedAt;
}

/**
 * The bytes to send for a request's Range header: never more than
 * MAX_AUDIO_CHUNK. Null when the range is outside the file.
 */
export function audioRange(header: string | null, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  let start = 0;
  let end = size - 1;
  if (m && (m[1] || m[2])) {
    if (m[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(end, Number(m[2]));
    } else {
      start = Math.max(0, size - Number(m[2]));
    }
  }
  if (start > end || start >= size) return null;
  return { start, end: Math.min(end, start + MAX_AUDIO_CHUNK - 1) };
}

/** "4 min 05 s", "38 s". */
export function talkTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? `${m} min ${String(s).padStart(2, "0")} s` : `${s} s`;
}

/** One line for the lead's timeline. */
export function callSummary(c: { direction: string; durationSec: number }): string {
  const incoming = c.direction === "incoming";
  if (!c.durationSec) return incoming ? "Missed phone call from the lead" : "Phone call to the lead, not answered";
  return `${incoming ? "Phone call from" : "Phone call to"} the lead · ${talkTime(c.durationSec)}`;
}
