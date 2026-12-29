/**
 * Work experience in a WhatsApp details reply, for ./extract.ts
 * (extractWaDetails). Pure; pinned by tests/wa-extract.test.ts.
 *
 * A number of years is the most ambiguous thing a candidate types — "4 years"
 * may be her BSc, her gap, her bond or her age — so a duration only counts as
 * experience when something says so: a label, an experience word, a ward or a
 * country beside it, or a list item of its own in a message that is plainly
 * her details. When she lists several stints without a total, or a year range,
 * only her words are kept (years: null); a person can add them up.
 */

export type ExpHit = {
  /** Offsets in the list item the hit was found in. */
  start: number;
  end: number;
  raw: string;
  kind: "duration" | "fresher" | "range";
  /** Decimal years (0 = fresher); null for a year range. */
  years: number | null;
  /** "total 3 years" / "overall 3 yrs". */
  total: boolean;
};

const NUM_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const NUM = String.raw`(\d{1,2}(?:\.\d{1,2})?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`;
const YRS = String.raw`(?:years?|yrs?|yeras|yers?|y|varsh(?:am|om|angal)|varsam)(?![a-z])`;
const MOS = String.raw`(?:months?|mnths?|mths?|mons?|mos?|maasam|masam|maasom|masom|maasangal)(?![a-z])`;
// "2+", "1-2", "1 to 2" before the unit.
const SPAN = String.raw`(?:\s*\+)?(?:\s*(?:-|–|to)\s*${NUM})?\s*\+?\s*`;

const DURATION = new RegExp(
  String.raw`(?<![\w.])${NUM}${SPAN}(?:${YRS}(?:\s*(?:and|&)?\s*${NUM}${SPAN}${MOS})?|${MOS})`,
  "gi",
);
const YEARS_PART = new RegExp(String.raw`${NUM}${SPAN}${YRS}`, "i");
const MONTHS_PART = new RegExp(String.raw`${NUM}${SPAN}${MOS}`, "i");

const FRESHER = new RegExp(
  [
    String.raw`\bfreshers?\b`,
    String.raw`\bno\s+(?:work(?:ing)?\s+|job\s+|nursing\s+|clinical\s+|hospital\s+)?(?:exp|experience|experiance)\b`,
    String.raw`\b(?:zero|nil)\s*(?:exp|experience|experiance)\b`,
    String.raw`(?<![\w.])0\s*(?:exp|experience|experiance)\b`,
    String.raw`\b(?:exp|experience)\s+(?:illa|ila|ella|illya|nil|none|zero)\b`,
    String.raw`\bnot\s+experienced\b`,
    String.raw`\b(?:un|non)[\s-]?experienced\b`,
  ].join("|"),
  "gi",
);

const YEAR_RANGE =
  /\b((?:19|20)\d{2})\s*(?:-|–|to|till|until)\s*((?:19|20)\d{2}|present|now|till\s+date|till\s+now|current(?:ly)?|date)\b/gi;

function num(s: string): number {
  const w = NUM_WORDS[s.toLowerCase()];
  return w ?? Number(s);
}

/** "1 yr 6 months" → 1.5, "18 months" → 1.5, "1-2 years" → 1 (the lower bound), "2+ years" → 2. */
function durationYears(raw: string): number {
  const y = YEARS_PART.exec(raw);
  const m = MONTHS_PART.exec(raw);
  const v = (y ? num(y[1]) : 0) + (m ? num(m[1]) / 12 : 0);
  return Math.round(v * 100) / 100;
}

const TOTAL_BEFORE = /\b(?:total|totally|overall|altogether)\b[^a-z0-9]*(?:\w+\W+)?$/i;

/** Every duration, fresher phrase and year range in a list item, in order, none overlapping. */
export function findExperienceHits(text: string): ExpHit[] {
  let work = text;
  const hits: ExpHit[] = [];
  const take = (re: RegExp, make: (m: RegExpExecArray) => Pick<ExpHit, "kind" | "years">) => {
    for (const m of work.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const total = TOTAL_BEFORE.test(text.slice(Math.max(0, start - 30), start));
      hits.push({ start, end, raw: text.slice(start, end).trim(), total, ...make(m) });
      work = work.slice(0, start) + "\u0000".repeat(end - start) + work.slice(end);
    }
  };
  take(FRESHER, () => ({ kind: "fresher", years: 0 }));
  take(YEAR_RANGE, () => ({ kind: "range", years: null }));
  take(DURATION, (m) => ({ kind: "duration", years: durationYears(m[0]) }));
  return hits.sort((a, b) => a.start - b.start);
}

// ── context ─────────────────────────────────────────────────────────────────

const EXP_WORD =
  /\b(?:exp|exps|experience|experiences|experienced|experiance|expirience|expierence|work|worked|working|works|job|jobs|served|serving|total|overall)\b/i;

const DEPARTMENTS = [
  "icu", "nicu", "picu", "ccu", "micu", "sicu", "iccu", "cicu", "cvts", "ot", "er", "emergency", "casualty", "ward",
  "wards", "dialysis", "hospital", "hospitals", "clinic", "clinics", "opd", "theatre", "oncology", "cardiology",
  "labour", "maternity", "paediatric", "pediatric", "ortho", "neuro", "nephrology",
];
const COUNTRIES = [
  "uk", "ireland", "germany", "australia", "zealand", "nz", "canada", "usa", "america", "saudi", "arabia", "ksa", "uae",
  "dubai", "qatar", "oman", "kuwait", "bahrain", "singapore", "malta", "india", "abroad", "gulf", "europe", "maldives",
];
const CONTEXT = new Set([...DEPARTMENTS, ...COUNTRIES]);
// Words that may sit around a ward or a country without making it something else.
const CONTEXT_FILLER = new Set(["in", "at", "and", "of", "the", "from", "as", "a", "staff", "nurse", "nursing", "dept", "department", "unit", "new"]);

// Next to a duration, these mean it is not experience: her age, her course,
// her gap, a bond — "2 years gap", "gap of 2 years", "4 year course", "2 yrs back".
const NOT_EXPERIENCE_NEAR = new Set([
  "old", "age", "aged", "course", "courses", "gap", "back", "ago", "bond", "contract", "duration", "study", "studies",
  "studied", "studying", "program", "programme", "before",
]);
const STUDY_WORD = /\b(?:course|study|studied|studying|college|batch|school|passed|passout|graduated|graduation)\b/i;
// What may sit beside a lone duration and still leave it a list item of its own.
// A correction's framing counts too: "sorry 3 years" is a second answer, not something else.
const DURATION_FILLER = new Set([
  "about", "around", "approx", "approximately", "nearly", "almost", "only", "just", "above", "more", "than", "plus", "of",
  "sorry", "sry", "correction", "actually",
]);

function words(s: string): string[] {
  return s.toLowerCase().match(/[a-z]+/g) ?? [];
}

export function hasExpWord(s: string): boolean {
  return EXP_WORD.test(s);
}

function hasContextWord(s: string): boolean {
  return words(s).some((w) => CONTEXT.has(w));
}

/** A list item that only names a ward or a country ("Saudi", "ICU") — it belongs with the duration before it. */
export function isContextOnly(s: string): boolean {
  const ws = words(s);
  return ws.length > 0 && ws.some((w) => CONTEXT.has(w)) && ws.every((w) => CONTEXT.has(w) || CONTEXT_FILLER.has(w));
}

function nearExcluded(item: string, h: ExpHit): boolean {
  const before = item.slice(0, h.start);
  if (/\b(?:i\s*am|i'm|im)\s*$/i.test(before)) return true;
  const near = [...words(before).slice(-3), ...words(item.slice(h.end)).slice(0, 2)];
  return near.some((w) => NOT_EXPERIENCE_NEAR.has(w));
}

function isLoneDuration(item: string, h: ExpHit): boolean {
  const rest = item.slice(0, h.start) + " " + item.slice(h.end);
  return words(rest).every((w) => DURATION_FILLER.has(w)) && !/\d/.test(rest);
}

/**
 * Is this hit, in this unlabelled list item, her experience?
 * "needs-details": only if the message is otherwise plainly her details
 * ("Anjali, GNM, 2 years").
 */
export function judgeExperienceHit(
  item: string,
  h: ExpHit,
  itemHasQualification: boolean,
): "accept" | "reject" | "needs-details" {
  if (h.kind === "fresher") return "accept";
  if (nearExcluded(item, h)) return "reject";
  const expWord = hasExpWord(item);
  if (h.years !== null && h.years > 40) return "reject";
  // "BSc nursing 4 years" is the length of the course.
  if (!expWord && itemHasQualification) return "reject";
  // "26 years" on its own is far more likely her age.
  if (!expWord && h.years !== null && h.years >= 16) return "reject";
  if (expWord || hasContextWord(item)) return "accept";
  if (h.kind === "range") return STUDY_WORD.test(item) ? "reject" : "needs-details";
  return isLoneDuration(item, h) ? "needs-details" : "reject";
}

/**
 * One number of years from the hits that count: the only one, or the one
 * marked "total". Several stints and no total, or only a year range → null.
 */
export function combineYears(hits: readonly Pick<ExpHit, "kind" | "years" | "total">[]): number | null {
  const durations = hits.filter((h) => h.kind !== "range");
  if (durations.length === 1) return durations[0].years;
  const totals = durations.filter((h) => h.total);
  return totals.length === 1 ? totals[0].years : null;
}

const BARE_ZERO = /^(?:nil|nill|no|none|0|zero|na|n\/a|nothing|fresher|freshers)\.?$/i;
const BARE_NUMBER = /^(\d{1,2}(?:\.\d{1,2})?)\s*\+?$/;

/**
 * A value labelled experience ("Experience: 2 yrs ICU") — or, with
 * mode "position", the bare answer on the experience line of a numbered reply.
 * A labelled value is believed more than loose text: "nil", "no", "0" mean
 * fresher, a bare "2" means two years, and a value with no number at all
 * ("ICU at Aster") is kept as text. Over 40 years, or a gap/course/bond, is not
 * experience.
 */
export function readExperienceValue(
  value: string,
  mode: "label" | "position",
): { years: number | null; text: string } | null {
  const text = value.replace(/\s+/g, " ").trim().replace(/^[\s,;:.\-–]+|[\s,;:\-–]+$/g, "");
  if (!text || !/[a-z0-9]/i.test(text)) return null;
  if (BARE_ZERO.test(text)) return { years: 0, text };
  const bare = BARE_NUMBER.exec(text);
  if (bare) {
    const n = Number(bare[1]);
    return n <= 40 ? { years: n, text } : null;
  }
  const all = findExperienceHits(text);
  const hits = all.filter(
    (h) => h.kind === "fresher" || (!nearExcluded(text, h) && (h.years === null || h.years <= 40)),
  );
  if (hits.length) return { years: combineYears(hits), text: clip(text) };
  if (all.length) return null;
  return mode === "label" && /[a-z]/i.test(text) && !/\d/.test(text) ? { years: null, text: clip(text) } : null;
}

export function clip(s: string, max = 120): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max).replace(/\s+\S*$/, "").trim() || t.slice(0, max);
}
