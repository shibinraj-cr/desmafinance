/**
 * /api/cron/crm-qualified — the hourly Qualified recording.
 * Fail-closed like the other crons: no CRON_SECRET, no sweep.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runQualifiedSweep = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crm-qualified-data", () => ({ runQualifiedSweep }));

import { GET, POST } from "@/app/api/cron/crm-qualified/route";

const URL_BASE = "http://local/api/cron/crm-qualified";
const req = (opts: { auth?: string; key?: string; method?: string } = {}) =>
  new Request(opts.key !== undefined ? `${URL_BASE}?key=${encodeURIComponent(opts.key)}` : URL_BASE, {
    method: opts.method ?? "GET",
    headers: opts.auth ? { authorization: opts.auth } : undefined,
  });

beforeEach(() => {
  vi.clearAllMocks();
  runQualifiedSweep.mockResolvedValue({ checked: 2, recorded: 1 });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET/POST /api/cron/crm-qualified", () => {
  it("is closed (503) when CRON_SECRET isn't set — whatever is sent", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await GET(req({ auth: "Bearer " }))).status).toBe(503);
    expect((await GET(req({ key: "" }))).status).toBe(503);
    expect((await POST(req({ auth: "Bearer anything", method: "POST" }))).status).toBe(503);
    expect(runQualifiedSweep).not.toHaveBeenCalled();
  });

  it("refuses (401) a missing or wrong bearer or key", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret");
    for (const r of [req(), req({ auth: "Bearer wrong" }), req({ auth: "s3cret" }), req({ key: "wrong" }), req({ key: "" })]) {
      const res = await GET(r);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    expect(runQualifiedSweep).not.toHaveBeenCalled();
  });

  it("runs the sweep with the bearer", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret");
    const res = await GET(req({ auth: "Bearer s3cret" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, checked: 2, recorded: 1 });
    expect(runQualifiedSweep).toHaveBeenCalledTimes(1);
    expect(runQualifiedSweep.mock.calls[0][0]).toBeInstanceOf(Date);
  });

  it("runs the sweep with ?key= (manual trigger), and on POST", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret");
    expect((await GET(req({ key: "s3cret" }))).status).toBe(200);
    expect((await POST(req({ key: "s3cret", method: "POST" }))).status).toBe(200);
    expect(runQualifiedSweep).toHaveBeenCalledTimes(2);
  });
});
