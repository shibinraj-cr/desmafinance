/**
 * Pulling a candidate's details out of the text of an Instagram DM — and, via
 * extractWaDetails at the bottom, out of a WhatsApp details reply.
 *
 * Pure functions only — no database, no Meta — so every rule here is pinned by
 * tests/ig-extract.test.ts and tests/wa-extract.test.ts. The ingest
 * (src/lib/ig/ingest.ts) calls these on each inbound message and keeps
 * whatever is new.
 *
 * Rules over cleverness, on purpose. A candidate answering "please share your
 * name, phone number, email ID and qualification" writes one of a handful of
 * shapes ("Anjali, 9876543210, anjali@gmail.com, BSc Nursing", or the same over
 * three messages), and a rule that reads those reliably beats a model that
 * reads everything plausibly. What a rule misses stays in the message, where
 * the BDE can still read it.
 */
import { emailKeyOf, isOtherQualification, normalizePhone } from "../crm";
import {
  classifyAge,
  classifyDob,
  cutDateShapes,
  findBareIAmAge,
  findDateShapes,
  findStatedAges,
  isOtherDateContext,
  isoDay,
  readLabelledAge,
  resolveDate,
  type AgeHit,
  type DateShape,
  type DobReading,
} from "./extract-dob";
import {
  clip,
  combineYears,
  findExperienceHits,
  isContextOnly,
  judgeExperienceHit,
  readExperienceValue,
  type ExpHit,
} from "./extract-experience";
import { hasCorrectionMarker, isQuestionText, normalizeWaText, toWaChunks, type WaChunk, type WaField } from "./extract-segments";

export type { WaField } from "./extract-segments";

export type QualOption = { id: string; label: string };

export type ExtractedDetails = {
  email: string | null;
  phone: string | null;
  phoneE164: string | null;
  typedName: string | null;
  qualificationId: string | null;
};

/** The fields auto-ask chases. Name is not one: the Instagram profile already carries one. */
export type DetailField = "phone" | "email" | "qualification";

// Local part, then a dotted domain ending in a 2+ letter TLD. Anchored on a
// non-address character so "@desma.official" (a mention) never reads as one.
const EMAIL_RE = /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;

// A run of digits with the separators people type between them. Bounded so a
// whole paragraph of numbers cannot read as one phone, and kept to one line —
// a list ("4. 2\n5. 12.03.1998") is not a number.
const PHONE_RE = /(?:\+|\b)\d[\d \t\-().]{6,20}\d/g;

/** First email address in the text, trimmed of trailing punctuation. */
export function extractEmail(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = text.match(EMAIL_RE);
  if (!m) return null;
  return m[0].replace(/[.\-]+$/, "");
}

function withoutEmails(text: string): string {
  return text.replace(EMAIL_RE, " ");
}

/**
 * First phone number in the text, as typed and as E.164.
 *
 * Emails are cut out first — "anjali9876543210@gmail.com" carries a perfectly
 * good-looking mobile number that is not one — and so are dates, or
 * "12/03/1998 9876543210" reads as one 14-digit number. Fewer than 10 digits
 * is a year, a date or a pin code, never a mobile, so those runs are skipped.
 * Normalised by the CRM's own `normalizePhone` (bare 10 digits = India), so a
 * number typed here matches the same candidate typed anywhere else.
 */
export function extractPhone(text: string | null | undefined): { raw: string; e164: string } | null {
  if (!text) return null;
  for (const m of cutDateShapes(withoutEmails(text)).matchAll(PHONE_RE)) {
    const raw = m[0].trim();
    const digits = raw.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) continue;
    const e164 = normalizePhone(raw);
    if (e164) return { raw, e164 };
  }
  return null;
}

/** Lowercase, drop dots and apostrophes ("B.Sc" → "bsc", "Bachelor's" → "bachelors"), collapse the rest to spaces. */
export function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[.'’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * The qualification the text names, from the CRM's own list.
 *
 * Whole-word containment of each label, longest label first — so "Post BSc
 * Nursing" wins over "BSc Nursing" when both are in the list and the candidate
 * wrote the longer one. A plural label also matches its singular ("Master's" ↔
 * "master"). The catch-all "Others" is never matched from text: it means "not
 * on the list", which no sentence can tell us.
 */
export function matchQualification(text: string | null | undefined, options: QualOption[]): QualOption | null {
  if (!text) return null;
  const hay = ` ${normalizeForMatch(text)} `;
  if (!hay.trim()) return null;

  const candidates = options
    .filter((o) => !isOtherQualification(o.label))
    .map((o) => ({ option: o, norm: normalizeForMatch(o.label) }))
    .filter((c) => c.norm.length > 0)
    .sort((a, b) => b.norm.length - a.norm.length);

  for (const c of candidates) {
    const forms = [c.norm];
    if (c.norm.endsWith("s") && c.norm.length > 3) forms.push(c.norm.slice(0, -1));
    if (forms.some((f) => hay.includes(` ${f} `))) return c.option;
  }
  return null;
}

/** Quick-reply payload carried by the qualification buttons auto-ask offers. */
export const QUAL_PAYLOAD_PREFIX = "desgro_qual:";

export function qualificationPayload(id: string): string {
  return `${QUAL_PAYLOAD_PREFIX}${id}`;
}

/** The qualification a tapped button names — only if it is still on the list. */
export function qualificationFromPayload(payload: string | null | undefined, options: QualOption[]): QualOption | null {
  if (!payload || !payload.startsWith(QUAL_PAYLOAD_PREFIX)) return null;
  const id = payload.slice(QUAL_PAYLOAD_PREFIX.length);
  return options.find((o) => o.id === id) ?? null;
}

// Words that are a message's framing, not a name. A segment made ONLY of these
// ("Hi sir", "I want details") is skipped over; a segment that contains any of
// them is never a name — "my friend's number is …" is not a person called
// Friend's. Deliberately generous: a missed name falls back to the Instagram
// profile name, while a wrong one becomes the lead's name.
const NOT_A_NAME = new Set([
  // greetings and address
  "hi", "hii", "hiii", "hello", "hey", "dear", "sir", "madam", "mam", "maam", "good", "morning", "evening",
  "afternoon", "ok", "okay", "yes", "no", "sure", "thanks", "thank", "you", "please", "pls", "plz", "kindly",
  // the labels people type in front of a value
  "name", "full", "my", "is", "phone", "mobile", "number", "contact", "email", "mail", "id", "whatsapp",
  "qualification", "qualifications", "details", "detail", "here", "are", "the", "and", "i", "am", "im", "iam", "this",
  "myself", "me", "friend", "friends", "numbers",
  // what the message is about
  "nurse", "nursing", "interested", "want", "need", "info", "information", "know", "more", "about", "for", "to",
  "a", "an", "of", "in", "on", "at", "job", "jobs", "work", "apply", "applying", "course", "fees", "fee",
  "call", "back", "send", "share",
  // the other details a reply carries — a field word is never part of a name
  "qual", "education", "fresher", "freshers", "experience", "experienced", "exp", "years", "year", "yrs", "yr",
  "months", "month", "varsham", "maasam", "vayassu", "dob", "birth", "born", "date", "age", "old", "total", "nil",
  "none", "gap", "bond", "contract", "service", "ago", "duration", "period", "internship", "training", "trainee",
  "working", "worked", "have", "has", "having", "completed", "passed", "done", "from", "with",
  "staff", "student", "male", "female", "single", "married",
  // a correction's framing ("Sorry, DOB is …")
  "sorry", "sry", "correction", "correct", "actually", "wrong", "typo", "mistake", "not", "alla", "only",
  // qualifications a CRM list may not carry ("Plus Two" is not a person)
  "gnm", "anm", "bsc", "msc", "pbbsc", "post", "basic", "plus", "two", "diploma", "degree", "sslc",
  // wards
  "icu", "nicu", "picu", "ccu", "micu", "ot", "er", "emergency", "casualty", "ward", "dialysis", "hospital", "clinic",
  // places: Kerala's districts, the states, the destinations
  "alappuzha", "alleppey", "ernakulam", "kochi", "cochin", "kottayam", "thrissur", "trichur", "kollam", "quilon",
  "thiruvananthapuram", "trivandrum", "kozhikode", "calicut", "kannur", "palakkad", "palghat", "malappuram",
  "pathanamthitta", "idukki", "wayanad", "kasaragod", "kasargod", "kerala", "tamil", "nadu", "tamilnadu",
  "karnataka", "bangalore", "bengaluru", "chennai", "mumbai", "delhi", "india", "uk", "ireland", "germany",
  "australia", "new", "zealand", "canada", "usa", "america", "saudi", "arabia", "ksa", "uae", "dubai", "qatar",
  "oman", "kuwait", "bahrain", "singapore", "malta", "abroad", "gulf", "europe",
]);

const LABEL_PREFIX = /^(?:my\s+)?(?:full\s+)?(?:name|phone(?:\s*(?:no|number))?|mobile(?:\s*(?:no|number))?|mob|ph|contact(?:\s*(?:no|number))?|whatsapp(?:\s*(?:no|number))?|e-?mail(?:\s*id)?|mail\s*id|qualification)\s*(?:is\s*)?[:\-–=]?\s*/i;

// What may sit in front of a name without being part of it: "Hi, I am Anjali",
// "Hello sir, this is Anjali", "Myself Anjali". Nothing else is stripped.
const LEADING_FRAMING =
  /^(?:(?:hi+|hello|hey|dear|good\s+(?:morning|afternoon|evening))[\s,!.]*)*(?:(?:sir|madam|ma['’]?am|mam)[\s,!.]*)?(?:(?:i\s*am|i['’]?m|this\s+is|myself|my\s*name\s+is)\s+)?/i;
const TRAILING_FRAMING = /[\s,!.]*(?:here|sir|madam|ma['’]?am|mam)$/i;

function titleCase(s: string): string {
  return s
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

function asName(segment: string, options: QualOption[]): string | null {
  const whole = segment.replace(/\s+/g, " ").trim();
  // A qualification is checked on the WHOLE segment, before anything is cut
  // off it — "BSc Nursing" minus "nursing" would otherwise be a person called
  // Bsc.
  if (!whole || matchQualification(whole, options)) return null;
  const s = whole
    .replace(LEADING_FRAMING, "")
    .replace(TRAILING_FRAMING, "")
    .trim()
    .replace(/^[\s.:\-–]+|[\s.:\-–]+$/g, "");
  if (s.length < 2 || s.length > 40) return null;
  // Letters, spaces, dots and apostrophes only — a digit or an @ means this
  // segment is something else.
  if (!/^[A-Za-z][A-Za-z .'’]*$/.test(s)) return null;
  const words = s.split(" ").filter(Boolean);
  if (words.length > 4) return null;
  if (words.some((w) => NOT_A_NAME.has(normalizeForMatch(w)))) return null;
  return titleCase(s);
}

function isFramingOnly(segment: string): boolean {
  return normalizeForMatch(segment)
    .split(" ")
    .every((w) => !w || NOT_A_NAME.has(w));
}

/**
 * The name a candidate typed, if they typed one.
 *
 * Two shapes are read: an explicit "name: Anjali" / "my name is Anjali", and
 * the bare first item of a details message ("Anjali, 9876543210, …"). The
 * second only counts when the message also carries a phone or an email — on
 * its own, "Thomas Cook" is as likely a question as a name. For the same
 * reason a bare "I am …" is never read as one: "I am interested" and "I am a
 * nurse" are far more common than "I am Anjali". Inside a details message the
 * greeting is trimmed ("Hi, I am Anjali, 98765…" → Anjali).
 *
 * `qualificationMarksDetails` lets a named qualification count as the sign of a
 * details message too. WhatsApp uses it: the phone is already known there, so
 * an answer to "please share your name, email and qualification" is often just
 * "Anjali, BSc Nursing", with no number or email to anchor it.
 */
export function extractTypedName(
  text: string | null | undefined,
  options: QualOption[] = [],
  opts: { qualificationMarksDetails?: boolean } = {},
): string | null {
  if (!text) return null;

  const explicit = text.match(/(?:my\s+name\s+is|\bname\s*(?:is)?\s*[:\-–=])\s*([A-Za-z][A-Za-z .'’]{1,40})/i);
  if (explicit) {
    // Stop at the first connective, so "my name is Anjali and my number is…"
    // keeps only the name.
    const cut = explicit[1].split(
      /\s+(?:and|my|phone|mobile|number|email|from|qualification|qual|education|experience|exp|dob|age|date|born)\b/i,
    )[0];
    const name = asName(cut, options);
    if (name) return name;
  }

  const hasContact =
    !!extractEmail(text) ||
    !!extractPhone(text) ||
    (!!opts.qualificationMarksDetails && !!matchQualification(text, options));
  if (!hasContact) return null;

  // Only the FIRST segment that says anything is a name candidate: in
  // "Anjali, Kerala, 9876543210" the place is not the person. A segment that
  // is only framing ("Hi,", "I want details") or a qualification is skipped
  // over, not counted.
  const stripped = withoutEmails(text).replace(PHONE_RE, " ");
  for (const raw of stripped.split(/[,\n;|/]+/)) {
    const seg = raw.replace(LABEL_PREFIX, "").trim();
    if (!seg) continue;
    const name = asName(seg, options);
    if (name) return name;
    if (!isFramingOnly(seg) && !matchQualification(seg, options)) return null;
  }
  return null;
}

/** Everything one message tells us. A tapped qualification button beats the text. */
export function extractDetails(
  input: { text: string | null | undefined; quickReplyPayload?: string | null },
  options: QualOption[],
  opts: { qualificationMarksDetails?: boolean } = {},
): ExtractedDetails {
  const phone = extractPhone(input.text);
  // Emails cut first: "gnm_anjali@gmail.com" names no qualification.
  const qual =
    qualificationFromPayload(input.quickReplyPayload, options) ??
    matchQualification(input.text ? withoutEmails(input.text) : input.text, options);
  return {
    email: extractEmail(input.text),
    phone: phone?.raw ?? null,
    phoneE164: phone?.e164 ?? null,
    typedName: extractTypedName(input.text, options, opts),
    qualificationId: qual?.id ?? null,
  };
}

export type ContactDetails = {
  typedName: string | null;
  email: string | null;
  phone: string | null;
  phoneE164: string | null;
  qualificationId: string | null;
};

/**
 * What to write onto the contact: blanks only.
 *
 * A candidate who gave their number in message two and mentions a friend's in
 * message five has still given theirs — the first answer stands. Returns an
 * empty object when the message adds nothing.
 */
export function newDetails(current: ContactDetails, found: ExtractedDetails): Partial<ContactDetails> {
  const patch: Partial<ContactDetails> = {};
  if (!current.typedName && found.typedName) patch.typedName = found.typedName;
  if (!emailKeyOf(current.email) && found.email) patch.email = found.email;
  if (!current.phoneE164 && found.phoneE164) {
    patch.phone = found.phone;
    patch.phoneE164 = found.phoneE164;
  }
  if (!current.qualificationId && found.qualificationId) patch.qualificationId = found.qualificationId;
  return patch;
}

/** Which of phone / email / qualification are still unknown, in the order a person would ask. */
export function missingDetails(d: { phoneE164: string | null; email: string | null; qualificationId: string | null }): DetailField[] {
  const missing: DetailField[] = [];
  if (!d.phoneE164) missing.push("phone");
  if (!emailKeyOf(d.email)) missing.push("email");
  if (!d.qualificationId) missing.push("qualification");
  return missing;
}

/** Did this patch add one of the fields auto-ask is chasing? (A name alone does not.) */
export function addsChasedDetail(patch: Partial<ContactDetails>): boolean {
  return !!(patch.phoneE164 || patch.email || patch.qualificationId);
}

// ── WhatsApp details auto-ask ───────────────────────────────────────────────
//
// A brand-new number on the WhatsApp API line is asked for name, qualification
// and experience, then email and date of birth; extractWaDetails reads the
// reply. Same philosophy as above — rules over cleverness, and what a rule
// misses stays in the message for a person — with a fixed pipeline:
//
//   1. list ordinals stripped        (./extract-segments)
//   2. labels split, mid-line too    (./extract-segments) — a labelled value is
//      authoritative for its field; a blank one ("Experience (years, or
//      Fresher):" pasted back) gives nothing
//   3. emails cut      4. dates cut (./extract-dob)      5. stated age cut
//   6. experience cut (./extract-experience)           7. a second phone read
//   8. qualification   9. the name is what is left
//
// A clause that is a question ("What are the fees for GNM?") is read for its
// email and phone only.

export type WaDetailsExtract = {
  email: string | null;
  /** A SECOND number she typed (raw), never a date. */
  phone: string | null;
  phoneE164: string | null;
  typedName: string | null;
  qualificationId: string | null;
  /** ISO YYYY-MM-DD, plus what she typed and how it was read. */
  dob: { date: string; raw: string; reading: DobReading } | null;
  /** She gave an age, not a date ("I am 26", "age 26", "26 yrs old", "26 vayassu"). Never turned into a dob. */
  statedAge: { years: number; raw: string } | null;
  /** A dob or stated age under 18 (that value is then NOT returned in dob/statedAge). */
  under18: boolean;
  /** years: decimal (0 = fresher), null when only text is reliable. text: her phrase, <= 120 chars, e.g. "2 yrs ICU, Saudi". */
  experience: { years: number | null; text: string } | null;
  /** The whole text is a question / questions with no details (e.g. "What are the fees for GNM?"). */
  questionOnly: boolean;
  /** The newest message is a marked correction ("sorry", "correction", "actually", "wrong", "typo", "not X"). */
  correction: boolean;
};

/**
 * matchQualification, plus the short forms candidates type: a bare "BSc" /
 * "B.Sc" for "BSc Nursing", "MSc" for "MSc Nursing", "Post BSc" / "PBBSc" for
 * "Post BSc Nursing" — each only when exactly ONE option on the list starts
 * with that word. Two candidates ("BSc Nursing", "BSc MLT") is a guess, so none.
 */
export function matchQualificationLoose(text: string | null | undefined, options: QualOption[]): QualOption | null {
  return matchQualification(text, options) ?? qualificationFromShortForm(text, options);
}

function qualificationFromShortForm(text: string | null | undefined, options: QualOption[]): QualOption | null {
  if (!text) return null;
  const hay = normalizeForMatch(text)
    .replace(/\bp ?b ?b ?sc\b/g, "pbbsc")
    .replace(/\bb sc\b/g, "bsc")
    .replace(/\bm sc\b/g, "msc");
  const usable = options
    .filter((o) => !isOtherQualification(o.label))
    .map((o) => ({ o, norm: normalizeForMatch(o.label) }));
  const onlyOneStartingWith = (...prefixes: string[]): QualOption | null => {
    const hits = usable.filter((u) => prefixes.some((p) => u.norm === p || u.norm.startsWith(`${p} `)));
    return hits.length === 1 ? hits[0].o : null;
  };
  // "Post BSc" is checked first, and never falls back to plain BSc.
  if (/\b(?:post (?:basic )?bsc|pbbsc)\b/.test(hay)) return onlyOneStartingWith("post bsc", "post basic bsc", "pbbsc");
  if (/\bbsc\b/.test(hay)) return onlyOneStartingWith("bsc");
  if (/\bmsc\b/.test(hay)) return onlyOneStartingWith("msc");
  return null;
}

// What a recognised value leaves behind in the text: a list break, so
// "GNM, 2 yr, 12/3/98, anjali" still reaches the name.
const CUT = "\u0001";
const CUT_RE = /\u0001/g;
// Each email becomes one private-use character that says which.
const EMAIL_MARK_BASE = 0xe000;
const EMAIL_MARK_RE = /[-]/g;
// The items of a list: commas, semicolons, pipes, " / ", " - ", and cuts.
const ITEM_SPLIT = /[,;|\n\u0001]|\s\/\s|\s[-–—]\s/g;

type Item = { text: string; start: number };

function itemsOf(text: string): Item[] {
  const items: Item[] = [];
  let last = 0;
  for (const m of text.matchAll(ITEM_SPLIT)) {
    const at = m.index ?? 0;
    items.push({ text: text.slice(last, at), start: last });
    last = at + m[0].length;
  }
  items.push({ text: text.slice(last), start: last });
  return items;
}

/** The list item a span sits in. */
function itemAround(text: string, start: number, end: number): string {
  const before = text.slice(0, start);
  const from = Math.max(...[",", ";", "|", "\n", CUT].map((ch) => before.lastIndexOf(ch))) + 1;
  const to = text.slice(end).search(/[,;|\n\u0001]/);
  return text.slice(from, to === -1 ? text.length : end + to);
}

function cutSpans(text: string, spans: readonly { start: number; end: number }[]): string {
  let out = text;
  for (const s of [...spans].sort((a, b) => b.start - a.start)) out = out.slice(0, s.start) + CUT + out.slice(s.end);
  return out;
}

function plain(s: string): string {
  return s.replace(CUT_RE, " ").replace(EMAIL_MARK_RE, " ").replace(/\s+/g, " ").trim();
}

/** Only framing, field words, places and numbers ("Kerala", "Hi sir", "I am 26") — skipped on the way to a name. */
function isFramingOnlyWa(s: string): boolean {
  return normalizeForMatch(s)
    .split(" ")
    .every((w) => !w || /^\d+$/.test(w) || NOT_A_NAME.has(w));
}

type WorkChunk = WaChunk & { cut: string };

const SOMEONE_ELSE =
  /\b(?:son|daughter|kid|kids|child|children|baby|brother|sister|husband|wife|father|mother|friend|friends|relative)\b/i;

function isDobLine(c: WaChunk): boolean {
  return c.label === "dob" || c.label === "age" || (c.label === null && c.soft === "dob");
}

// "Name Anjali" (no colon), "I am Anjali from Alappuzha", "Anjali here." —
// the label, the place and the closing full stop are not part of the name.
function waName(item: string, options: QualOption[]): string | null {
  const s = item
    .trim()
    .replace(LABEL_PREFIX, "")
    .replace(/[\s.,!]+$/, "")
    .replace(/\s+(?:from|frm)\s+[A-Za-z .']+$/i, "");
  return asName(s, options);
}

/** A labelled (or numbered-line) name: its first list item, if that is a name. */
function nameOnLine(c: WorkChunk, options: QualOption[]): string | null {
  const first = itemsOf(c.cut).find((it) => /[a-z]/i.test(it.text));
  return first ? waName(first.text, options) : null;
}

/**
 * The first list item that says anything, if it is a name. Framing ("Hi
 * sir"), places, field words and qualifications are passed over; anything
 * else ends the search — in "Anjali, Kerala" the place is not the person, and
 * in "Working at Aster, Anjali" nothing is certain.
 */
function firstTypedName(work: WorkChunk[], options: QualOption[]): string | null {
  for (const c of work) {
    if (c.question || c.label !== null) continue;
    for (const it of itemsOf(c.cut)) {
      const s = it.text.trim();
      if (!/[a-z]/i.test(s) || isQuestionText(s)) continue;
      const name = waName(s, options);
      if (name) return name;
      if (isFramingOnlyWa(s) || matchQualificationLoose(s, options)) continue;
      return null;
    }
  }
  return null;
}

type DateFound = { c: WorkChunk; shape: DateShape; date: Date | null; otherDate: boolean; inQuestion: boolean };
type ExpFound = { ci: number; ii: number; items: Item[]; hit: ExpHit; verdict: "accept" | "reject" | "needs-details" };

/**
 * Everything a WhatsApp details reply tells us. See the pipeline above; the
 * rules for each field are in the extract-* module that reads it, and every
 * one is pinned by tests/wa-extract.test.ts.
 *
 * `ctx.now` resolves two-digit years and ages. `ctx.askedOrder` — the fields
 * in the order our last ask listed them — lets a numbered reply's bare value
 * map by position: a bare "2" on the experience line is two years.
 */
export function extractWaDetails(
  input: { text: string | null | undefined; quickReplyPayload?: string | null },
  options: QualOption[],
  ctx: { now: Date; askedOrder?: WaField[] },
): WaDetailsExtract {
  const out: WaDetailsExtract = {
    email: null,
    phone: null,
    phoneE164: null,
    typedName: null,
    qualificationId: null,
    dob: null,
    statedAge: null,
    under18: false,
    experience: null,
    questionOnly: false,
    correction: false,
  };
  // A tapped qualification button beats the text, as on Instagram.
  const tapped = qualificationFromPayload(input.quickReplyPayload, options);
  if (tapped) out.qualificationId = tapped.id;
  if (!input.text || !input.text.trim()) return out;

  let text = normalizeWaText(input.text);
  out.correction = hasCorrectionMarker(text);

  // Emails are marked before anything else, so no label or number is read inside one.
  const emails: string[] = [];
  text = text.replace(EMAIL_RE, (m) => {
    emails.push(m.replace(/[.\-]+$/, ""));
    return ` ${String.fromCharCode(EMAIL_MARK_BASE + Math.min(emails.length - 1, 0x18ff))} `;
  });

  const work: WorkChunk[] = toWaChunks(text, ctx.askedOrder).map((c) => ({ ...c, cut: c.text }));

  // ── 3. email (read in questions too) ──
  let firstEmail: string | null = null;
  let labelledEmail: string | null = null;
  for (const c of work) {
    for (const m of c.text.matchAll(EMAIL_MARK_RE)) {
      const e = emails[m[0].charCodeAt(0) - EMAIL_MARK_BASE];
      if (!e || c.label === "other") continue;
      firstEmail ??= e;
      if (c.label === "email" || (c.label === null && c.soft === "email")) labelledEmail = e;
    }
    c.cut = c.cut.replace(EMAIL_MARK_RE, CUT);
  }
  out.email = labelledEmail ?? firstEmail;

  // ── 4. dates ──
  const dates: DateFound[] = [];
  for (const c of work) {
    const shapes = findDateShapes(c.cut, { bare8: isDobLine(c) });
    for (const s of shapes) {
      dates.push({
        c,
        shape: s,
        date: resolveDate(s, ctx.now),
        otherDate: isOtherDateContext(c.cut, s.start),
        inQuestion: c.question || isQuestionText(itemAround(c.cut, s.start, s.end)),
      });
    }
    c.cut = cutSpans(c.cut, shapes);
  }
  const realDates = dates.filter((d) => d.date);
  // Labelled: the last labelled date stands. Unlabelled: only the one date in
  // the whole text, not "joined on …", not in a question, not on a line
  // labelled something else.
  const labelledDates = realDates.filter((d) => isDobLine(d.c) && !d.inQuestion);
  let dobPick: DateFound | undefined = labelledDates[labelledDates.length - 1];
  if (!dobPick && realDates.length === 1) {
    const d = realDates[0];
    const lineOk = d.c.label === null || d.c.label === "name" || d.c.label === "qualification";
    if (lineOk && !d.inQuestion && !d.otherDate && !d.shape.bare) dobPick = d;
  }
  if (dobPick?.date) {
    const verdict = classifyDob(dobPick.date, ctx.now);
    if (verdict === "ok") out.dob = { date: isoDay(dobPick.date), raw: dobPick.shape.raw, reading: dobPick.shape.reading };
    else if (verdict === "under18") out.under18 = true;
  }

  // ── 5. stated age ──
  const applyAge = (h: AgeHit | null) => {
    if (!h) return;
    const verdict = classifyAge(h.years);
    if (verdict === "ok") out.statedAge = { years: h.years, raw: h.raw };
    else if (verdict === "under18") out.under18 = true;
  };
  let labelledAge: AgeHit | null = null;
  let markedAge: AgeHit | null = null;
  for (const c of work) {
    if (c.question || c.label === "other" || c.label === "email" || c.label === "phone") continue;
    // "my son is 10 years old" is not her age.
    const hits = findStatedAges(c.cut).filter((h) => {
      const item = itemAround(c.cut, h.start, h.end);
      return !isQuestionText(item) && !SOMEONE_ELSE.test(item);
    });
    markedAge ??= hits[0] ?? null;
    c.cut = cutSpans(c.cut, hits);
    if (isDobLine(c)) {
      const bare = readLabelledAge(c.cut);
      if (bare) {
        labelledAge = bare;
        c.cut = cutSpans(c.cut, [bare]);
      } else if (hits.length) {
        labelledAge = hits[0];
      }
    }
  }
  applyAge(labelledAge ?? markedAge);

  // ── 6. experience ──
  let labelledExp: { years: number | null; text: string } | null = null;
  let positionExp: { years: number | null; text: string } | null = null;
  const expFound: ExpFound[] = [];
  for (let ci = 0; ci < work.length; ci++) {
    const c = work[ci];
    if (c.question) continue;
    if (c.label === "experience") {
      labelledExp = readExperienceValue(plain(c.cut), "label") ?? labelledExp;
      c.cut = cutSpans(c.cut, findExperienceHits(c.cut));
      continue;
    }
    if (c.label !== null && c.label !== "name" && c.label !== "qualification") continue;
    if (c.label === null && c.soft === "experience") {
      const r = readExperienceValue(plain(c.cut), "position");
      if (r) {
        positionExp = r;
        c.cut = cutSpans(c.cut, findExperienceHits(c.cut));
        continue;
      }
    }
    const items = itemsOf(c.cut);
    const spans: { start: number; end: number }[] = [];
    for (let ii = 0; ii < items.length; ii++) {
      const it = items[ii];
      if (isQuestionText(it.text)) continue;
      const hits = findExperienceHits(it.text);
      if (!hits.length) continue;
      const hasQual = !!matchQualificationLoose(it.text, options);
      for (const hit of hits) {
        expFound.push({ ci, ii, items, hit, verdict: judgeExperienceHit(it.text, hit, hasQual) });
        // Every duration is cut, kept or not: "26 years" is not part of a name either.
        spans.push({ start: it.start + hit.start, end: it.start + hit.end });
      }
    }
    c.cut = cutSpans(c.cut, spans);
  }

  // ── 7. a second phone (read in questions too) ──
  let labelledPhone: { raw: string; e164: string } | null = null;
  let anyPhone: { raw: string; e164: string } | null = null;
  for (const c of work) {
    if (c.label === "other") continue;
    const p = extractPhone(c.cut.replace(CUT_RE, " | "));
    if (!p) continue;
    if (c.label === "phone") labelledPhone = p;
    else anyPhone ??= p;
  }
  const phone = labelledPhone ?? anyPhone;
  out.phone = phone?.raw ?? null;
  out.phoneE164 = phone?.e164 ?? null;

  // ── 8. qualification: a labelled one, else the first named in her answer, else anywhere ──
  if (!out.qualificationId) {
    const qualIn = (c: WorkChunk) =>
      matchQualificationLoose(
        itemsOf(c.cut)
          .filter((it) => !isQuestionText(it.text))
          .map((it) => it.text)
          .join(" , "),
        options,
      );
    const readable = work.filter((c) => !c.question);
    let q: QualOption | null = null;
    for (const c of readable) {
      if (c.label === "qualification" || (c.label === null && c.soft === "qualification")) q = qualIn(c) ?? q;
    }
    q ??= readable.filter((c) => c.label === null || c.label === "name").map(qualIn).find(Boolean) ?? null;
    q ??= readable.filter((c) => c.label !== "email" && c.label !== "phone").map(qualIn).find(Boolean) ?? null;
    out.qualificationId = q?.id ?? null;
  }

  // ── 9. name, and the reads that need to know this IS a details message ──
  let labelledName: string | null = null;
  let positionName: string | null = null;
  for (const c of work) {
    if (c.question) continue;
    if (c.label === "name") labelledName = nameOnLine(c, options) ?? labelledName;
    else if (c.label === null && c.soft === "name") positionName ??= nameOnLine(c, options);
  }

  // Any field found is the sign of a details message ("Anjali, GNM, 2 years").
  const details = !!(
    out.email ||
    out.phoneE164 ||
    out.qualificationId ||
    out.dob ||
    out.statedAge ||
    out.under18 ||
    labelledExp ||
    positionExp ||
    labelledName ||
    expFound.some((f) => f.verdict === "accept")
  );

  for (const f of expFound) if (f.verdict === "needs-details") f.verdict = details ? "accept" : "reject";
  out.experience = labelledExp ?? positionExp ?? experienceFromItems(expFound);

  // "I am 26" alone is an age only in a details message that answers a date-of-birth ask.
  if (!out.statedAge && !out.under18 && !out.dob && details && ctx.askedOrder?.includes("dob")) {
    for (const c of work) {
      if (c.question || (c.label !== null && c.label !== "name")) continue;
      const h = findBareIAmAge(c.cut);
      if (h && !isQuestionText(itemAround(c.cut, h.start, h.end))) {
        applyAge(h);
        c.cut = cutSpans(c.cut, [h]);
        break;
      }
    }
  }

  out.typedName = labelledName ?? positionName ?? (details ? firstTypedName(work, options) : null);

  const asked = work.some((c) => c.question || itemsOf(c.cut).some((it) => isQuestionText(it.text)));
  const found = !!(
    out.email ||
    out.phoneE164 ||
    out.typedName ||
    out.qualificationId ||
    out.dob ||
    out.statedAge ||
    out.under18 ||
    out.experience
  );
  out.questionOnly = asked && !found;
  return out;
}

/** Unlabelled experience: one number of years if the hits that count agree on one, and her words. */
function experienceFromItems(found: ExpFound[]): { years: number | null; text: string } | null {
  const kept = found.filter((f) => f.verdict === "accept");
  if (!kept.length) return null;
  const parts: string[] = [];
  const seen = new Set<string>();
  const add = (f: ExpFound, ii: number, phrase?: string) => {
    const key = `${f.ci}:${ii}`;
    if (seen.has(key)) return;
    seen.add(key);
    const t = plain(phrase ?? f.items[ii].text).replace(/[\s.,;:!]+$/, "");
    if (t) parts.push(t);
  };
  for (const f of kept) {
    // "Sir I am GNM fresher": the phrase is what matters, not the item around it.
    add(f, f.ii, f.hit.kind === "fresher" ? f.hit.raw : undefined);
    // "2 yrs ICU, Saudi": a ward or a country right after belongs with it.
    for (let j = f.ii + 1; j < f.items.length && isContextOnly(f.items[j].text); j++) add(f, j);
  }
  return { years: combineYears(kept.map((f) => f.hit)), text: clip(parts.join(", ")) };
}
