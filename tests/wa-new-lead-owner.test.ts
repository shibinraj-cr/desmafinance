import { describe, it, expect, vi, beforeEach } from "vitest";

const settings = vi.hoisted(() => ({ values: {} as Record<string, string | null> }));
vi.mock("@/lib/app-settings", () => ({ getSetting: vi.fn(async (k: string) => settings.values[k] ?? null) }));
const cloud = vi.hoisted(() => ({ value: { phoneNumberId: "PNID_MAIN" } as { phoneNumberId: string } | null }));
vi.mock("@/lib/wa/cloud-provider", () => ({ getCloudConfig: vi.fn(async () => cloud.value) }));
const assignLeadTo = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crm-assign", () => ({ assignLeadTo }));
const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger }));
const db = vi.hoisted(() => ({ leadPulseRole: { findMany: vi.fn() }, user: { findUnique: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
const notifyAutoAssignBlocked = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crm-notify", () => ({ notifyAutoAssignBlocked }));

import { WA_NEW_LEAD_OWNER_KEY, assignNewWaLead, isMainNumberMessage, newLeadOwnerOptions } from "@/lib/wa/new-lead-owner";

beforeEach(() => {
  vi.clearAllMocks();
  settings.values = { [WA_NEW_LEAD_OWNER_KEY]: "u_l1" };
  cloud.value = { phoneNumberId: "PNID_MAIN" };
  assignLeadTo.mockResolvedValue({ assignedToId: "u_l1" });
  db.user.findUnique.mockResolvedValue({ isActive: true, leadPulseRole: { active: true } });
});

describe("isMainNumberMessage", () => {
  it("is true only when both numbers are known and equal", () => {
    expect(isMainNumberMessage("PNID_MAIN", "PNID_MAIN")).toBe(true);
    expect(isMainNumberMessage("PNID_OTHER", "PNID_MAIN")).toBe(false);
    expect(isMainNumberMessage(null, "PNID_MAIN")).toBe(false);
    expect(isMainNumberMessage("PNID_MAIN", null)).toBe(false);
    expect(isMainNumberMessage(undefined, undefined)).toBe(false);
  });
});

describe("assignNewWaLead", () => {
  it("assigns a new lead from the main number to the chosen owner, as the system", async () => {
    expect(await assignNewWaLead({ leadId: "lead1", receivedOn: "PNID_MAIN" })).toBe("u_l1");
    expect(assignLeadTo).toHaveBeenCalledWith("lead1", "u_l1", null, { via: "new WhatsApp number rule" });
  });

  it("does nothing when no owner is chosen", async () => {
    settings.values[WA_NEW_LEAD_OWNER_KEY] = "  ";
    expect(await assignNewWaLead({ leadId: "lead1", receivedOn: "PNID_MAIN" })).toBeNull();
    expect(assignLeadTo).not.toHaveBeenCalled();
  });

  it("leaves leads from the second (Business-app) number alone", async () => {
    expect(await assignNewWaLead({ leadId: "lead1", receivedOn: "PNID_OTHER" })).toBeNull();
    expect(assignLeadTo).not.toHaveBeenCalled();
  });

  it("fails closed when the receiving number or the Cloud number is unknown", async () => {
    expect(await assignNewWaLead({ leadId: "lead1", receivedOn: null })).toBeNull();
    cloud.value = null;
    expect(await assignNewWaLead({ leadId: "lead1", receivedOn: "PNID_MAIN" })).toBeNull();
    expect(assignLeadTo).not.toHaveBeenCalled();
  });

  it.each([
    ["login off", { isActive: false, leadPulseRole: { active: true } }],
    ["roster off", { isActive: true, leadPulseRole: { active: false } }],
  ])("gives an inactive owner nothing and tells the Marketing Admin (%s)", async (_n, owner) => {
    db.user.findUnique.mockResolvedValue(owner);
    expect(await assignNewWaLead({ leadId: "lead1", receivedOn: "PNID_MAIN" })).toBeNull();
    expect(assignLeadTo).not.toHaveBeenCalled();
    expect(notifyAutoAssignBlocked).toHaveBeenCalledTimes(1);
  });

  it("never throws: an owner who left the roster leaves the lead unassigned and is logged", async () => {
    assignLeadTo.mockRejectedValue(new Error("Assignee must be an active L1/L2 BDE"));
    expect(await assignNewWaLead({ leadId: "lead1", receivedOn: "PNID_MAIN" })).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith("wa_new_lead_assign_failed", expect.objectContaining({ leadId: "lead1" }));
  });
});

describe("newLeadOwnerOptions", () => {
  it("offers active L1 and L2 consultants who can sign in", async () => {
    db.leadPulseRole.findMany.mockResolvedValue([]);
    await newLeadOwnerOptions();
    expect(db.leadPulseRole.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { active: true, role: { in: ["l1", "l2"] }, user: { isActive: true } } }));
  });
});
