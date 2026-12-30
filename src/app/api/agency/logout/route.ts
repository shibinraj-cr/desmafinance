import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { AGENCY_COOKIE, agencySignOut } from "@/lib/agency-auth";
import { siteBaseUrl } from "@/lib/site-url";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  await agencySignOut(cookies().get(AGENCY_COOKIE)?.value);
  const res = NextResponse.redirect(new URL("/agency", siteBaseUrl(req)), { status: 303 });
  res.cookies.set(AGENCY_COOKIE, "", { path: "/", maxAge: 0 });
  return res;
}
