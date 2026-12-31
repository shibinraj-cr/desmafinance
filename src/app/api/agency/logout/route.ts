import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { AGENCY_COOKIE, agencySignOut } from "@/lib/agency-auth";

export const dynamic = "force-dynamic";

export async function POST() {
  await agencySignOut(cookies().get(AGENCY_COOKIE)?.value);
  // A path, so form-action 'self' holds on www and non-www alike.
  const res = new NextResponse(null, { status: 303, headers: { Location: "/agency" } });
  res.cookies.set(AGENCY_COOKIE, "", { path: "/", maxAge: 0 });
  return res;
}
