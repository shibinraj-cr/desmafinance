/**
 * The live site answers on www but APP_BASE_URL has no www. A form that
 * redirects to a full address there is blocked by form-action 'self', and the
 * button looks dead. So these two must answer with a path.
 */
import { afterEach, expect, it, vi } from "vitest";

const agencySignIn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/agency-auth", () => ({ AGENCY_COOKIE: "c", AGENCY_SESSION_SECONDS: 60, agencySignIn, agencySignOut: vi.fn() }));
vi.mock("@/lib/hiring/audit", () => ({ clientIp: () => "test" }));
vi.mock("next/headers", () => ({ cookies: () => ({ get: () => undefined }) }));

import { POST as login } from "@/app/api/agency/login/route";
import { POST as logout } from "@/app/api/agency/logout/route";

const req = () => new Request("https://www.site.test/api/agency/login", { method: "POST", body: new URLSearchParams({ username: "a", password: "b" }) });

afterEach(() => vi.unstubAllEnvs());

it("redirects to a path, whatever the site's configured address", async () => {
  vi.stubEnv("APP_BASE_URL", "https://site.test");
  agencySignIn.mockResolvedValueOnce("token");
  const ok = await login(req());
  expect([ok.status, ok.headers.get("location")]).toEqual([303, "/agency"]);
  expect(ok.headers.get("set-cookie")).toContain("c=token");
  agencySignIn.mockResolvedValueOnce(null);
  expect((await login(req())).headers.get("location")).toBe("/agency?error=login");
  expect((await logout()).headers.get("location")).toBe("/agency");
});
