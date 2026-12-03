import { listParam } from "@/lib/filter-params";

/**
 * EXP (export) / DOM (domestic): the tag on a Revenue ledger row that decides
 * whether GST is inside it (src/lib/finance-gst.ts). Expense rows carry none.
 * Pure and client-safe.
 */
export const EXP_DOM_VALUES = ["DOM", "EXP"] as const;
export type ExpDom = (typeof EXP_DOM_VALUES)[number];

export const EXP_DOM_LABEL: Record<ExpDom, string> = {
  DOM: "Domestic (DOM)",
  EXP: "Export (EXP)",
};

/** The `?expdom=` filter as a clean list: case-blind, de-duped, unknown values dropped. */
export function expDomParam(v: string | string[] | undefined | null): ExpDom[] {
  const out: ExpDom[] = [];
  for (const raw of listParam(v)) {
    const s = raw.toUpperCase();
    if ((EXP_DOM_VALUES as readonly string[]).includes(s) && !out.includes(s as ExpDom)) out.push(s as ExpDom);
  }
  return out;
}

/**
 * The EXP/DOM a ledger row ends up with, the way every ledger write stores it
 * (src/lib/approval.ts): Revenue keeps its tag, anything else has none. Used
 * on pending entries, whose payload may still carry a tag on an Expense.
 */
export function storedExpDom(type: string | null | undefined, expDom: string | null | undefined): ExpDom | null {
  if (type !== "Revenue") return null;
  const s = (expDom ?? "").toUpperCase();
  return (EXP_DOM_VALUES as readonly string[]).includes(s) ? (s as ExpDom) : null;
}

/** Does a row pass the EXP/DOM filter? An empty filter passes everything; rows without a tag never match one. */
export function matchesExpDom(filter: readonly ExpDom[], rowExpDom: string | null | undefined): boolean {
  if (!filter.length) return true;
  return !!rowExpDom && (filter as readonly string[]).includes(rowExpDom);
}
