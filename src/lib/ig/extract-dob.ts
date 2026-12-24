/**
 * Dates of birth and stated ages in a WhatsApp details reply, for
 * ./extract.ts (extractWaDetails). Pure; pinned by tests/wa-extract.test.ts.
 *
 * Indian replies write dates day-first, so every numeric date is read
 * day-first; month-first only when the second number is over 12 and the first
 * is not (the only reading that is a date). Whether a date found here IS a date
 * of birth — labelled, alone in the message, not "joined on …" — is decided by
 * the caller; this module only finds and reads them.
 */
import { ageFromDob, utcDate } from "../age";

export type DobReading = "day-first" | "month-first" | "iso" | "text";

/** A date-shaped run of text: day 1–31, month 1–12. Whether that day exists is resolveDate's call. */
export type DateShape = {
  start: number;
  end: number;
  raw: string;
  day: number;
  month: number;
  /** As typed: four digits, or two. */
  year: string;
  reading: DobReading;
  /** An unseparated "12031998" — read only where the line is labelled a date of birth. */
  bare: boolean;
};

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const MON = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?![a-z])`;
const ORD = String.raw`(?:st|nd|rd|th)?`;
const YEAR4 = String.raw`(?:19|20)\d{2}`;

type ShapeParts = Omit<DateShape, "start" | "end" | "raw" | "bare">;

/** Two numbers and a year: day-first unless only month-first is a date. */
function numeric(a: number, b: number, year: string): ShapeParts | null {
  if (a < 1 || b < 1) return null;
  if (a <= 12 && b > 12 && b <= 31) return { day: b, month: a, year, reading: "month-first" };
  if (a <= 31 && b <= 12) return { day: a, month: b, year, reading: "day-first" };
  return null;
}

function written(day: number, mon: string, year: string): ShapeParts | null {
  const month = MONTHS[mon.toLowerCase().slice(0, 3)];
  if (!month || day < 1 || day > 31) return null;
  return { day, month, year, reading: "text" };
}

const PATTERNS: ReadonlyArray<{ re: RegExp; read: (m: RegExpExecArray) => ShapeParts | null; bare?: boolean }> = [
  // ISO 1998-03-12 (also 1998/03/12)
  {
    re: new RegExp(String.raw`(?<![\d.])(${YEAR4})([\-/.])(\d{1,2})\2(\d{1,2})(?!\d)(?![./\-]\d)`, "g"),
    read: (m) => {
      const month = +m[3];
      const day = +m[4];
      return month >= 1 && month <= 12 && day >= 1 && day <= 31 ? { day, month, year: m[1], reading: "iso" } : null;
    },
  },
  // 12/03/1998, 12-03-98, 12.03.1998 — the same separator twice
  {
    re: new RegExp(String.raw`(?<![\d.])(\d{1,2})([\-/.])(\d{1,2})\2(${YEAR4}|\d{2})(?!\d)(?![./\-]\d)`, "g"),
    read: (m) => numeric(+m[1], +m[3], m[4]),
  },
  // 12 03 1998 — spaces only with a four-digit year
  {
    re: new RegExp(String.raw`(?<![\d.])(\d{1,2}) +(\d{1,2}) +(${YEAR4})(?![\d./\-])`, "g"),
    read: (m) => numeric(+m[1], +m[2], m[3]),
  },
  // 12 Mar 1998, 12th of March 98, 12-Mar-98, 12 March, 1998
  {
    re: new RegExp(String.raw`(?<![\d.])(\d{1,2})${ORD}[ \-/.,]*(?:of +)?${MON}[ \-/.,']*(${YEAR4}|\d{2})(?!\d)`, "gi"),
    read: (m) => written(+m[1], m[2], m[3]),
  },
  // March 12th, 1998 / Sept 5 98 — a separator between day and year, so "March 2019" is not one
  {
    re: new RegExp(String.raw`(?<![a-z])${MON}[ \-/.,]*(\d{1,2})${ORD}(?!\d)[ \-/.,']+(${YEAR4}|\d{2})(?!\d)`, "gi"),
    read: (m) => written(+m[2], m[1], m[3]),
  },
  // 12031998 (day-first) and 19980312 (ISO) — labelled lines only
  {
    re: new RegExp(String.raw`(?<![\d.])(\d{2})(\d{2})(${YEAR4})(?![\d.])`, "g"),
    read: (m) => (+m[2] <= 12 ? numeric(+m[1], +m[2], m[3]) : null),
    bare: true,
  },
  {
    re: new RegExp(String.raw`(?<![\d.])(${YEAR4})(\d{2})(\d{2})(?![\d.])`, "g"),
    read: (m) => {
      const month = +m[2];
      const day = +m[3];
      return month >= 1 && month <= 12 && day >= 1 && day <= 31 ? { day, month, year: m[1], reading: "iso" } : null;
    },
    bare: true,
  },
];

/**
 * Every date-shaped run in the text, in order, none overlapping. Bare
 * "12031998" only with `bare8` (a labelled date-of-birth line): anywhere else
 * eight digits are as likely a roll number as a birthday.
 */
export function findDateShapes(text: string, opts: { bare8?: boolean } = {}): DateShape[] {
  let work = text;
  const found: DateShape[] = [];
  for (const p of PATTERNS) {
    if (p.bare && !opts.bare8) continue;
    p.re.lastIndex = 0;
    for (const m of work.matchAll(p.re)) {
      const parts = p.read(m);
      if (!parts) continue;
      const start = m.index ?? 0;
      const end = start + m[0].length;
      found.push({ ...parts, start, end, raw: text.slice(start, end).trim(), bare: !!p.bare });
      // Blank it out (same length, so offsets hold) for the patterns after.
      work = work.slice(0, start) + "\u0000".repeat(end - start) + work.slice(end);
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

/** The text with every date-shaped run replaced by `mark` — so a date is never read as a phone number. */
export function cutDateShapes(text: string, mark = " | "): string {
  const shapes = findDateShapes(text);
  let out = text;
  for (let i = shapes.length - 1; i >= 0; i--) out = out.slice(0, shapes[i].start) + mark + out.slice(shapes[i].end);
  return out;
}

/**
 * The calendar day a shape names, or null when there is none (31/02, 29/02/1999).
 * A two-digit year is 20yy if that makes the person at least 17 at `now`, else
 * 19yy — so in 2026, 00–09 read as 2000s and 10–99 as 1900s.
 */
export function resolveDate(s: DateShape, now: Date): Date | null {
  if (s.year.length === 4) return utcDate(+s.year, s.month, s.day);
  const yy = +s.year;
  const d20 = utcDate(2000 + yy, s.month, s.day);
  if (d20) {
    const age = ageFromDob(d20, now);
    if (age !== null && age >= 17) return d20;
  }
  return utcDate(1900 + yy, s.month, s.day);
}

// In the three words before a date, any of these means it is some other date:
// "passed out on 12/05/2019", "joined Aster on 01/06/2008", "IELTS exam 05/01/2027".
const NOT_A_BIRTH_DATE = new Set([
  "passed", "completed", "completion", "joined", "joining", "from", "since", "till", "until", "upto", "to", "exam",
  "interview", "ielts", "oet", "expiry", "expires", "expired", "valid", "validity", "available", "issued", "issue",
]);

/** Is the date at `start` preceded (within its own list item, three words back) by a word that makes it some other date? */
export function isOtherDateContext(text: string, start: number): boolean {
  const item = text.slice(0, start).split(/[,;|\n\u0001]/).pop() ?? "";
  const words = item.toLowerCase().match(/[a-z]+/g) ?? [];
  return words.slice(-3).some((w) => NOT_A_BIRTH_DATE.has(w));
}

// ── stated age ──────────────────────────────────────────────────────────────

export type AgeHit = { start: number; end: number; raw: string; years: number };

const YRS = String.raw`(?:years?|yrs?|y)(?![a-z])`;
const VAYASSU = String.raw`(?:vayass?u|vayas|vayassund|vayassundu|vayassayi|vayasayi)`;

// An age that says it is one: "age 26", "I am 26 years old", "26 yrs old",
// "26 years of age", "26 vayassu". "I am 26 years" too, unless experience follows.
const SELF_MARKED_AGE: readonly RegExp[] = [
  new RegExp(String.raw`\b(?:i\s*am|i'm|im)\s+(\d{1,2})\s*${YRS}(?:\s*old\b)?(?!\s*(?:of\s+)?(?:exp|experience|experienced|experiance|work|working|job|in\b|at\b|as\b))`, "gi"),
  new RegExp(String.raw`\baged?\s*(?:is\s*)?[:\-–=]?\s*(\d{1,2})(?:\s*${YRS}(?:\s*old\b)?)?(?![\d.])`, "gi"),
  new RegExp(String.raw`(?<![\w.])(\d{1,2})\s*(?:${YRS})?\s*old\b`, "gi"),
  new RegExp(String.raw`(?<![\w.])(\d{1,2})\s*${YRS}\s*of\s*age\b`, "gi"),
  new RegExp(String.raw`(?<![\w.])(\d{1,2})\s*${VAYASSU}\b`, "gi"),
];

function scan(text: string, patterns: readonly RegExp[]): AgeHit[] {
  let work = text;
  const hits: AgeHit[] = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    for (const m of work.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      hits.push({ start, end, raw: text.slice(start, end).trim(), years: +m[1] });
      work = work.slice(0, start) + "\u0000".repeat(end - start) + work.slice(end);
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

/** Ages that say they are ages, in order. */
export function findStatedAges(text: string): AgeHit[] {
  return scan(text, SELF_MARKED_AGE);
}

const BARE_I_AM = /\b(?:i\s*am|i'm|im)\s+(\d{2})(?![\d./\-]|\s*(?:\+|years?|yrs?|y\b|months?|mnths?|%))/gi;

/** "I am 26" with nothing after it — an age only where the caller has reason to think so. */
export function findBareIAmAge(text: string): AgeHit | null {
  return scan(text, [BARE_I_AM])[0] ?? null;
}

const BARE_NUMBER_AGE = new RegExp(String.raw`(?<![\d.])(\d{2})(?:\s*${YRS})?(?![\d./\-])`, "gi");

/** On a line labelled age or date of birth: "26", "26 yrs", "I am 26". */
export function readLabelledAge(text: string): AgeHit | null {
  return findBareIAmAge(text) ?? scan(text, [BARE_NUMBER_AGE])[0] ?? null;
}

/**
 * What an age says about the person: 18–60 is an age we keep; 10–17 is a
 * minor (kept only as the under-18 flag); anything else is not believable as
 * an adult applicant's age (or a typo) and is ignored.
 */
export function classifyAge(years: number | null): "ok" | "under18" | "reject" {
  if (years === null || !Number.isFinite(years)) return "reject";
  if (years >= 18 && years <= 60) return "ok";
  if (years >= 10 && years < 18) return "under18";
  return "reject";
}

export function classifyDob(date: Date, now: Date): "ok" | "under18" | "reject" {
  return classifyAge(ageFromDob(date, now));
}

export function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
