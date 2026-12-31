import { describe, expect, it } from "vitest";
import { SHEET_SOURCES, mapSheetRow } from "@/lib/crm-sheet-ingest";
import { qualificationFromForm } from "@/lib/crm-form-qualification";
import { metaAdField } from "@/lib/meta-ad-fields";
import { isTestLead, tabFor, toSheetRow, type GraphLead } from "@/lib/meta-direct";

const lead = (fields: Record<string, string>, over: Partial<GraphLead> = {}): GraphLead => ({
  id: "1234567890123456",
  created_time: "2026-12-30T05:47:32+0000",
  campaign_name: "GF | Test",
  adset_name: "Kerala",
  ad_name: "Video 1",
  field_data: Object.entries(fields).map(([name, v]) => ({ name, values: [v] })),
  ...over,
});
const map = (l: GraphLead, tab = "GF | Test") => mapSheetRow(SHEET_SOURCES.meta, tab, toSheetRow(l));

describe("toSheetRow", () => {
  const full = lead({ full_name: "Asha Test", phone_number: "+919800000001", email: "asha@example.com", "what_is_your_qualification?": "bsn" });

  it("builds the same lead as the sheet's own row, so the second copy is recognised", () => {
    const sheet = mapSheetRow(SHEET_SOURCES.meta, "GF | Test", {
      Date: "2026-12-30T05:47:32+0000",
      "Campaign name": "GF | Test",
      "Full Name": "Asha Test",
      "Phone Number": 919800000001,
      Email: "asha@example.com",
    });
    expect(map(full)?.externalKey).toBe(sheet?.externalKey);
  });

  it("carries Meta's id, the qualification answer and the ad names", () => {
    const m = map(full)!;
    expect(m.metaLeadId).toBe("1234567890123456");
    expect(qualificationFromForm(m.extra, [{ id: "q", label: "BSN" }])?.id).toBe("q");
    expect(metaAdField(m.extra, "adset")).toBe("Kerala");
    expect(metaAdField(m.extra, "ad")).toBe("Video 1");
  });

  it("joins first and last name, and falls back to a WhatsApp question for the phone", () => {
    const m = map(lead({ first_name: "Asha", last_name: "Test", enter_your_whatsapp_number: "9800000001" }))!;
    expect(m.candidateName).toBe("Asha Test");
    expect(m.phoneE164).toBe(map(full)!.phoneE164);
  });

  it("does not let a form question replace Meta's id or the date", () => {
    const m = map(lead({ full_name: "Asha", id: "999999999999999", date: "2020-01-01" }))!;
    expect(m.metaLeadId).toBe("1234567890123456");
    expect(m.createdAt?.toISOString()).toBe("2026-12-30T05:47:32.000Z");
  });

  it("spots leads from Meta's testing tool", () => {
    expect(isTestLead(lead({ full_name: "<test lead: dummy data for full_name>" }))).toBe(true);
    expect(isTestLead(full)).toBe(false);
  });
});

describe("tabFor", () => {
  const samples = [
    { formId: "1", campaign: "B", tab: "Tab B" },
    { formId: "1", campaign: "A", tab: "Tab A" },
  ];
  it("prefers the tab learned for the same form and campaign, then the form", () => {
    expect(tabFor({ formId: "1", formName: "F", campaign: "A" }, samples)).toBe("Tab A");
    expect(tabFor({ formId: "1", formName: "F", campaign: "C" }, samples)).toBe("Tab B");
  });
  it("uses the campaign, then the form, for one the sheet never had", () => {
    expect(tabFor({ formId: "2", formName: "F", campaign: "C" }, samples)).toBe("C");
    expect(tabFor({ formId: "2", formName: "F", campaign: null }, samples)).toBe("F");
  });
});
