/**
 * Cutting a WhatsApp details reply into the pieces the rules in
 * ./extract.ts (extractWaDetails) read. Pure; pinned by tests/wa-extract.test.ts.
 *
 * In a fixed order:
 *   1. list ordinals are stripped and their number kept: line-start "1." "1)"
 *      "(1)" "1-", keycap emoji 1️⃣–9️⃣, and an inline run of three or more
 *      ascending "1. … 2. … 3. …" ("2.5" and "12.03" have no space after the
 *      dot, so they survive);
 *   2. each piece is cut into clauses at "?", "!" and a sentence full stop, and a
 *      clause that is a question is marked;
 *   3. labels ("Name:", "DOB -", "Experience (years, or Fresher):", "my age is")
 *      split a clause, mid-line too. A labelled value runs to the next label or
 *      the end of the line.
 */

export type WaField = "name" | "email" | "qualification" | "experience" | "dob";
/** What a label can name. "other" is a label we know is NOT one of ours ("Place:", "Father's name:"). */
export type LabelField = WaField | "age" | "phone" | "other";

export type WaChunk = {
  text: string;
  /** The label typed in front of this value, if any. */
  label: LabelField | null;
  /** The field our ask listed at this line's number — only for an unlabelled line of a numbered reply. */
  soft: WaField | null;
  question: boolean;
};

/**
 * Tidy what WhatsApp hands us: one newline style, keycap ordinals as "1) " on a
 * line of their own, emoji and zero-width joiners gone, WhatsApp bold/strike
 * markers (* ~) gone, curly quotes straight.
 */
export function normalizeWaText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/([1-9])️?⃣/g, "\n$1) ")
    .replace(/[​-‍⁠﻿️⃣]/g, "")
    .replace(/\p{Extended_Pictographic}/gu, " ")
    .replace(/[   \t]/g, " ")
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[*~]/g, " ");
}

// ── 1. ordinals ─────────────────────────────────────────────────────────────

type Piece = { text: string; ordinal: number | null };

const INLINE_ORDINAL = /(?<![\w.])(?:\(([1-9])\)|([1-9])[.)])[ ]+/g;
const LINE_ORDINAL = /^\s*(?:\(([1-9])\)|([1-9])\s*[.)](?!\d)|([1-9])\s*[-–](?!\s*\d))\s*/;
// Only inside a list already counting (see toWaChunks): "3- 2 yrs", "3)2 yrs".
const LOOSE_LINE_ORDINAL = /^\s*([1-9])\s*[-–)]\s*(?=\d)/;

type OrdinalHit = { n: number; start: number; end: number };

/** The longest run of hits numbered k, k+1, k+2… in reading order. */
function longestAscendingRun(hits: OrdinalHit[]): OrdinalHit[] {
  let best: OrdinalHit[] = [];
  for (let i = 0; i < hits.length; i++) {
    const run = [hits[i]];
    for (let j = i + 1; j < hits.length; j++) {
      if (hits[j].n === run[run.length - 1].n + 1) run.push(hits[j]);
    }
    if (run.length > best.length) best = run;
  }
  return best;
}

function splitOrdinals(line: string): Piece[] {
  const hits: OrdinalHit[] = [...line.matchAll(INLINE_ORDINAL)].map((m) => ({
    n: Number(m[1] ?? m[2]),
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));
  const run = longestAscendingRun(hits);
  if (run.length >= 3) {
    const pieces: Piece[] = [];
    const head = line.slice(0, run[0].start).trim();
    if (head) pieces.push({ text: head, ordinal: null });
    run.forEach((h, i) => {
      const end = i + 1 < run.length ? run[i + 1].start : line.length;
      pieces.push({ text: line.slice(h.end, end).trim(), ordinal: h.n });
    });
    return pieces;
  }
  const m = LINE_ORDINAL.exec(line);
  if (m) return [{ text: line.slice(m[0].length).trim(), ordinal: Number(m[1] ?? m[2] ?? m[3]) }];
  return [{ text: line.trim(), ordinal: null }];
}

// ── 2. clauses and questions ────────────────────────────────────────────────

// A full stop after one of these is not the end of a sentence.
const NO_BREAK_BEFORE_DOT = new Set([
  "dr", "mr", "mrs", "ms", "st", "sr", "jr", "no", "exp", "qual", "yrs", "yr", "approx", "sc", "dob", "ph", "mob", "vs",
]);

const QUESTION_START = new Set([
  "is", "are", "can", "could", "will", "would", "shall", "should", "do", "does", "did", "what", "whats", "how", "any",
  "when", "where", "which", "who", "whom", "whose", "why",
  // Manglish: how much / how many / where / when / how / is there / is it
  "entha", "enthu", "ethra", "evide", "eppol", "eppo", "engane", "undo", "ano", "aano",
]);
// Manglish question particles that close a sentence: "Germany job undo", "GNM ano".
const QUESTION_END = new Set(["undo", "ano", "aano", "alle"]);
const QUESTION_ANYWHERE = /\b(?:entha|enthu|ethra|ethrayanu|ennanu)\b/i;

/** Is this clause (or comma-part) a question? Ends in "?", or opens with a question word. */
export function isQuestionText(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (/\?["')\s]*$/.test(t)) return true;
  const words: string[] = t.toLowerCase().match(/[a-z']+/g) ?? [];
  if (!words.length) return false;
  if (QUESTION_START.has(words[0].replace(/'/g, ""))) return true;
  if (QUESTION_END.has(words[words.length - 1])) return true;
  return QUESTION_ANYWHERE.test(t);
}

function isSentenceDot(text: string, i: number): boolean {
  if (!/^\s+[A-Za-z0-9]/.test(text.slice(i + 1, i + 3))) return false;
  const token = /[A-Za-z.]*$/.exec(text.slice(0, i))?.[0] ?? "";
  if (token.includes(".")) return false; // "B.Sc." "D.O.B."
  const letters = token.toLowerCase();
  if (letters.length <= 1) return false; // an initial: "Anjali K. Joseph"
  return !NO_BREAK_BEFORE_DOT.has(letters);
}

function splitClauses(text: string): { text: string; question: boolean }[] {
  const out: { text: string; question: boolean }[] = [];
  let start = 0;
  const push = (end: number) => {
    const t = text.slice(start, end).trim();
    if (t) out.push({ text: t, question: isQuestionText(t) });
    start = end;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "?" || c === "!") {
      while (i + 1 < text.length && (text[i + 1] === "?" || text[i + 1] === "!")) i++;
      push(i + 1);
    } else if (c === "." && isSentenceDot(text, i)) {
      push(i + 1);
    }
  }
  push(text.length);
  return out;
}

// ── 3. labels ───────────────────────────────────────────────────────────────

// After the label: ":" "-" "=" ":-" "=>", or "is" ("my age is 26").
const SEP = String.raw`(?:\s*[:\-–—=>]+|\s+is\b(?:\s*[:\-–—=]+)?)`;
// Our own ask, pasted back, carries a hint: "Experience (years, or Fresher):".
const HINT = String.raw`(?:\s*\([^)\n]{0,60}\))?`;

// Every group inside `words` is non-capturing: the field is read off which
// alternative's single group matched. Order matters only at one position:
// "Father's name:" must be read as "other" before "name:" can be.
const LABELS: ReadonlyArray<{ field: LabelField; words: string; sepOptional?: boolean }> = [
  {
    field: "other",
    words: String.raw`(?:father|mother|husband|spouse|guardian|parents?|college|school|hospital|institution|company)(?:'?s)?\s*name|native(?:\s+place)?|place|location|address|district|city|state|(?:preferred\s+)?country|gender|sex|religion|caste|marital\s+status|passport(?:\s*(?:no|number))?|height|weight|ielts|oet|score|year\s+of\s+passing|passing\s+year|passed\s+out(?:\s+year)?|course`,
  },
  { field: "name", words: String.raw`(?:full\s*|first\s+|your\s+|candidate'?s?\s+)?name` },
  { field: "email", words: String.raw`e[\s-]?mail(?:\s*(?:id|address))?|mail\s*id|gmail(?:\s*id)?` },
  { field: "qualification", words: String.raw`(?:educational\s+|highest\s+)?qualifications?|qual|education` },
  {
    field: "experience",
    words: String.raw`(?:total\s+|work\s+|working\s+|nursing\s+|clinical\s+|years\s+of\s+)?(?:experience|experiance|expirience|exp)s?`,
  },
  {
    field: "dob",
    words: String.raw`d\.?\s?o\.?\s?b\.?|date\s+of\s+birth|birth\s*date|birthday|born(?:\s+on)?`,
    // "DOB 12/03/1998" is as common as "DOB: 12/03/1998".
    sepOptional: true,
  },
  { field: "age", words: String.raw`age` },
  {
    field: "phone",
    words: String.raw`(?:alt(?:ernate|ernative)?\s+|another\s+|other\s+|second\s+)?(?:phone|mobile|mob|ph|contact|whats\s*app|number)(?:\s*(?:no|num|number))?\.?`,
  },
];

const LABEL_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?:` +
    LABELS.map((l) => `(${l.words})${HINT}${l.sepOptional ? String.raw`(?:${SEP}|(?=\s+\S))` : SEP}`).join("|") +
    String.raw`)\s*`,
  "gi",
);

const FIRST_ITEM_END =
  /[,;|]|\s[-–—]\s|\s+(?=(?:and|my|i\s*am|i'm|im|from|having|with|completed|working|currently)\b)/i;

// Trim the separators and list punctuation a value is wrapped in.
function trimValue(s: string): string {
  return s.replace(/^[\s:;,|\-–—=>]+|[\s:;,|\-–—=]+$/g, "");
}

function splitLabels(text: string): { label: LabelField | null; text: string }[] {
  const hits = [...text.matchAll(LABEL_RE)].map((m) => {
    const gi = m.slice(1).findIndex((g) => g !== undefined);
    return { field: LABELS[gi].field, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length };
  });
  if (!hits.length) return [{ label: null, text: text.trim() }];

  const out: { label: LabelField | null; text: string }[] = [];
  const head = trimValue(text.slice(0, hits[0].start));
  if (head) out.push({ label: null, text: head });
  hits.forEach((h, i) => {
    const value = trimValue(text.slice(h.end, i + 1 < hits.length ? hits[i + 1].start : text.length));
    if (h.field === "name" || h.field === "qualification" || h.field === "other") {
      // "Name: Anjali, GNM, 2 years" / "my name is Anjali and I am GNM" /
      // "Place: Kochi, GNM": the value is the first item; the rest is
      // unlabelled and read like any other list. (Not for a date — "12 March,
      // 1998" — nor experience — "2 yrs ICU, Saudi".)
      const cut = FIRST_ITEM_END.exec(value);
      out.push({ label: h.field, text: cut ? value.slice(0, cut.index).trim() : value });
      const rest = cut ? trimValue(value.slice(cut.index)).replace(/^(?:and|&)\s+/i, "") : "";
      if (rest) out.push({ label: null, text: rest });
    } else {
      out.push({ label: h.field, text: value });
    }
  });
  return out;
}

/**
 * The reply, cut into labelled / numbered / plain pieces in reading order.
 *
 * `askedOrder` — the fields in the order our ask listed them — gives an
 * unlabelled line of a numbered reply (two or more numbered lines) a `soft`
 * field: line k answers askedOrder[k-1]. That lets a bare "2" on the
 * experience line, or a bare date on the date-of-birth line, be read.
 */
export function toWaChunks(text: string, askedOrder?: readonly WaField[]): WaChunk[] {
  const pieces: Piece[] = [];
  let lastOrdinal = 0;
  for (const line of text.split("\n")) {
    let ps = splitOrdinals(line);
    // "3- 2 yrs" right after "2- GNM": the next number of the list, even with a digit after it.
    const loose = ps.length === 1 && ps[0].ordinal === null && lastOrdinal > 0 ? LOOSE_LINE_ORDINAL.exec(line) : null;
    if (loose && Number(loose[1]) === lastOrdinal + 1) {
      ps = [{ text: line.slice(loose[0].length).trim(), ordinal: lastOrdinal + 1 }];
    }
    for (const p of ps) if (p.ordinal !== null) lastOrdinal = p.ordinal;
    pieces.push(...ps);
  }
  const numbered = pieces.filter((p) => p.ordinal !== null).length >= 2;
  const chunks: WaChunk[] = [];
  for (const p of pieces) {
    if (!p.text) continue;
    const parts = splitClauses(p.text).map((c) => ({ ...c, labelled: splitLabels(c.text) }));
    const anyLabel = parts.some((c) => c.labelled.some((l) => l.label !== null));
    const soft =
      numbered && !anyLabel && askedOrder && p.ordinal !== null ? (askedOrder[p.ordinal - 1] ?? null) : null;
    for (const c of parts) {
      for (const l of c.labelled) {
        if (!l.text && l.label === null) continue;
        chunks.push({ text: l.text, label: l.label, soft, question: c.question });
      }
    }
  }
  return chunks;
}

// ── corrections ─────────────────────────────────────────────────────────────

const CORRECTION_WORD =
  /\b(?:sorry|sry|soory|correction|corrected|correct\s+one|correct\s+is|actually|actualy|wrong|typo|mistake|mistakenly|alla|allaa)\b/i;
// "not 1998, 1999" / "not GNM" / a clause opening with "not" — but "not
// interested" and friends are an answer, not a correction.
const NOT_OPENING =
  /(?:^|[\n,.;:!(\-–])\s*(?:it'?s\s+|its\s+|is\s+)?not\s+(?!interested|now|sure|needed|required|available|possible|working|eligible|ready|yet|clear)\S/i;
const NOT_DIGIT = /\bnot\s+\d/i;
const NOT_CAPS = /\bnot\s+[A-Z]{2,}\b/;

/** Does the text mark itself as correcting something said before? Only a flag: the caller decides. */
export function hasCorrectionMarker(text: string): boolean {
  return CORRECTION_WORD.test(text) || NOT_OPENING.test(text) || NOT_DIGIT.test(text) || NOT_CAPS.test(text);
}
