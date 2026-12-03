import { describe, it, expect } from "vitest";
import { expDomParam, matchesExpDom, storedExpDom } from "../src/lib/finance-exp-dom";

describe("expDomParam", () => {
  it("reads one value or several (repeated keys)", () => {
    expect(expDomParam("DOM")).toEqual(["DOM"]);
    expect(expDomParam(["EXP", "DOM"])).toEqual(["EXP", "DOM"]);
  });

  it("is case-blind and de-dupes after upper-casing", () => {
    expect(expDomParam(["dom", "DOM", " Exp "])).toEqual(["DOM", "EXP"]);
  });

  it("drops anything that isn't EXP or DOM, and is empty when unset", () => {
    expect(expDomParam(["Domestic", "", "EXP"])).toEqual(["EXP"]);
    expect(expDomParam(undefined)).toEqual([]);
    expect(expDomParam(null)).toEqual([]);
  });
});

describe("storedExpDom", () => {
  it("keeps a Revenue row's tag, as the ledger stores it", () => {
    expect(storedExpDom("Revenue", "DOM")).toBe("DOM");
    expect(storedExpDom("Revenue", "exp")).toBe("EXP");
  });

  it("is null on Expense (the ledger clears it) and on an unknown or missing tag", () => {
    expect(storedExpDom("Expense", "DOM")).toBeNull();
    expect(storedExpDom("Revenue", null)).toBeNull();
    expect(storedExpDom("Revenue", "Export")).toBeNull();
    expect(storedExpDom(undefined, "DOM")).toBeNull();
  });
});

describe("matchesExpDom", () => {
  it("lets every row through when nothing is picked", () => {
    expect(matchesExpDom([], null)).toBe(true);
    expect(matchesExpDom([], "EXP")).toBe(true);
  });

  it("matches only the picked tags", () => {
    expect(matchesExpDom(["DOM"], "DOM")).toBe(true);
    expect(matchesExpDom(["DOM"], "EXP")).toBe(false);
    expect(matchesExpDom(["DOM", "EXP"], "EXP")).toBe(true);
  });

  it("never matches a row without a tag (expenses, untagged revenue) once a tag is picked", () => {
    expect(matchesExpDom(["DOM"], null)).toBe(false);
    expect(matchesExpDom(["DOM", "EXP"], undefined)).toBe(false);
  });
});
