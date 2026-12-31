import { NextResponse } from "next/server";
import { AGENCY_COOKIE, AGENCY_SESSION_SECONDS, agencySignIn } from "@/lib/agency-auth";
import { clientIp } from "@/lib/hiring/audit";
import { rateLimit } from "@/lib/hiring/rate-limit";

export const dynamic = "force-dynamic";

/** POST /api/agency/login — the sign-in form on /agency. One answer for every failure. */
export async function POST(req: Request) {
  // A path, not a full address: the site answers on www but is configured without
  // it, and form-action 'self' blocks a form that redirects from one to the other.
  const back = (error?: string) => new NextResponse(null, { status: 303, headers: { Location: error ? `/agency?error=${error}` : "/agency" } });
  if (!rateLimit(`agency:login:${clientIp() ?? "unknown"}`, 10, 10 * 60_000).ok) return back("wait");

  const form = await req.formData().catch(() => null);
  const username = String(form?.get("username") ?? "").slice(0, 100);
  // bcrypt reads 72 bytes; a longer one is not ours.
  const password = String(form?.get("password") ?? "").slice(0, 200);
  const token = username && password ? await agencySignIn(username, password) : null;
  if (!token) return back("login");

  const res = back();
  res.cookies.set(AGENCY_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: (process.env.NEXTAUTH_URL ?? "").startsWith("https://"),
    path: "/",
    maxAge: AGENCY_SESSION_SECONDS,
  });
  return res;
}
