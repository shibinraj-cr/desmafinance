import { describe, it, expect } from "vitest";
import { mergeInboxLists } from "@/lib/inbox-merge";
import { buildDmInboxWhere, dmDisplayName, dmOwnerWhere, parseDmAttachments } from "@/lib/ig/inbox";
import { dmAttachmentLabel, dmTextProblem } from "@/lib/ig/labels";
import { isMetaMediaUrl } from "@/lib/ig/media";
import { dmWindowExpiresAt, isDmWindowOpen } from "@/lib/ig/thread-state";
import { extractIgEvents } from "@/lib/ig/webhook";

const row = (id: string, at: string | null) => ({ id, lastMessageAt: at });
const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T00:00:00.000Z`;

describe("mergeInboxLists", () => {
  it("interleaves the channels newest first, chats with no message last", () => {
    const m = mergeInboxLists([
      { rows: [row("w1", day(9)), row("w2", day(5)), row("w3", null)], hasMore: false },
      { rows: [row("d1", day(7))], hasMore: false },
    ]);
    expect(m.rows.map((r) => r.id)).toEqual(["w1", "d1", "w2", "w3"]);
    expect(m.hasMore).toBe(false);
  });

  it("stops where a cut-off list stops, so no gap is hidden", () => {
    const m = mergeInboxLists([
      { rows: [row("w1", day(9)), row("w2", day(8))], hasMore: true },
      { rows: [row("d1", day(8)), row("d2", day(3))], hasMore: false },
    ]);
    expect(m.rows.map((r) => r.id)).toEqual(["w1", "w2", "d1"]);
    expect(m.hasMore).toBe(true);
  });
});

describe("DM inbox filters", () => {
  const visibility = { leadId: "scope" };
  it("has nothing for the L2 list, which only WhatsApp leads can be on", () => {
    expect(JSON.stringify(buildDmInboxWhere("needs_l2", { userId: "u1", visibility: {}, owner: [] }))).toContain('{"id":{"in":[]}}');
  });

  it("applies the visibility scope to every filter", () => {
    for (const f of ["mine", "unassigned", "unread", "needs_reply", "auto_replied", "all", "closed"] as const) {
      const w = buildDmInboxWhere(f, { userId: "u1", visibility });
      expect(w.AND).toContainEqual(visibility);
      expect(w.AND).toContainEqual(f === "closed" ? { status: "closed" } : { status: { not: "closed" } });
    }
  });

  it("reads the owner from the lead once there is one", () => {
    expect(dmOwnerWhere(["u1", "unassigned"])).toEqual({
      OR: [
        { OR: [{ lead: { assignedToId: { in: ["u1"] } } }, { leadId: null, assignedToId: { in: ["u1"] } }] },
        { OR: [{ lead: { assignedToId: null } }, { leadId: null, assignedToId: null }] },
      ],
    });
    expect(dmOwnerWhere([])).toBeNull();
  });

  it("searches a handle with or without the @", () => {
    const w = buildDmInboxWhere("all", { userId: "u1", visibility: {} }, { search: " @anjali_rn " });
    expect(JSON.stringify(w)).toContain('"username":{"contains":"anjali_rn"');
  });
});

describe("DM names, files and limits", () => {
  const c = { channel: "instagram", name: null, typedName: null, username: null, lead: null };
  it("prefers the lead's name, then theirs, then the handle", () => {
    expect(dmDisplayName({ ...c, lead: { candidateName: "Anjali" }, name: "x" })).toBe("Anjali");
    expect(dmDisplayName({ ...c, typedName: "Typed", name: "Profile" })).toBe("Typed");
    expect(dmDisplayName({ ...c, username: "a_rn" })).toBe("@a_rn");
    expect(dmDisplayName({ ...c, channel: "messenger" })).toBe("Messenger user");
  });

  it("only fetches files from Meta's own hosts, over https", () => {
    expect(isMetaMediaUrl("https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1")).toBe(true);
    expect(isMetaMediaUrl("https://scontent.xx.fbcdn.net/a.jpg")).toBe(true);
    for (const bad of [
      "http://scontent.fbcdn.net/a.jpg",
      "https://evilfbcdn.net/a",
      "https://fbcdn.net.evil.com/a",
      "https://169.254.169.254/latest",
      "https://user@fbcdn.net/a",
      "https://fbcdn.net:8443/a",
      "file:///etc/passwd",
      "nonsense",
    ]) {
      expect(isMetaMediaUrl(bad), bad).toBe(false);
    }
  });

  it("keeps every attachment that has a link", () => {
    const [ev] = extractIgEvents({
      object: "instagram",
      entry: [
        {
          id: "acct",
          messaging: [
            {
              sender: { id: "c1" },
              recipient: { id: "acct" },
              timestamp: 1793000000000,
              message: {
                mid: "m1",
                attachments: [
                  { type: "image", payload: { url: "https://a.fbcdn.net/1" } },
                  { type: "image", payload: { url: "https://a.fbcdn.net/2" } },
                  { type: "template", payload: {} },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(ev.attachments).toEqual([
      { type: "image", url: "https://a.fbcdn.net/1" },
      { type: "image", url: "https://a.fbcdn.net/2" },
    ]);
    expect(ev.attachmentType).toBe("image");
  });

  it("ignores a malformed attachments column", () => {
    expect(parseDmAttachments(null)).toEqual([]);
    expect(parseDmAttachments([{ type: "image" }, { type: "image", url: "u" }, 3])).toEqual([{ type: "image", url: "u" }]);
    expect(dmAttachmentLabel("something_new")).toBe("Attachment");
  });

  it("counts Instagram's limit in bytes and Messenger's in characters", () => {
    expect(dmTextProblem("instagram", "a".repeat(1000))).toBeNull();
    expect(dmTextProblem("instagram", "മ".repeat(334))).not.toBeNull();
    expect(dmTextProblem("messenger", "മ".repeat(2000))).toBeNull();
    expect(dmTextProblem("messenger", "a".repeat(2001))).not.toBeNull();
    expect(dmTextProblem("messenger", "  ")).not.toBeNull();
  });
});

describe("24-hour window", () => {
  it("runs from the candidate's last message, and is closed if they never wrote", () => {
    const at = new Date("2026-12-29T10:00:00Z");
    expect(dmWindowExpiresAt(at)?.toISOString()).toBe("2026-12-30T10:00:00.000Z");
    expect(isDmWindowOpen(at, new Date("2026-12-30T09:59:59Z"))).toBe(true);
    expect(isDmWindowOpen(at, new Date("2026-12-30T10:00:00Z"))).toBe(false);
    expect(isDmWindowOpen(null)).toBe(false);
  });
});
