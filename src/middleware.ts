import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";

const useSecure = (process.env.NEXTAUTH_URL ?? "").startsWith("https://");
const cookieName = useSecure
  ? "__Secure-next-auth.session-token"
  : "next-auth.session-token";

export async function middleware(req: NextRequest) {
  // getToken validates BOTH the session cookie (web) and an
  // `Authorization: Bearer <jwt>` header (mobile) — it decodes the header token
  // with the same secret (next-auth/jwt), so a valid mobile token passes here
  // and a forged/expired one yields null, exactly like a bad cookie. This gate
  // is therefore unchanged; only the *unauthenticated response* differs below.
  const token = await getToken({
    req,
    secret: process.env.NEXTAUTH_SECRET,
    cookieName,
    secureCookie: useSecure,
  });

  if (!token) {
    // JSON 401 for API callers (mobile/fetch), login redirect for page loads.
    if (req.nextUrl.pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("callbackUrl", req.nextUrl.pathname + req.nextUrl.search);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    // Run on every path except: auth/health endpoints, the login page,
    // the Team Performance machine endpoints (api/performance/whatsapp/ingest
    // and api/performance/holidays — they accept a TEAM_PERF_INGEST_TOKEN
    // bearer or fall back to the session + Admin/HR Manager check themselves),
    // external integration webhooks (api/integrations, and the two Wabis
    // webhooks under api/crm/integrations/wabis — inbound replies + delivery
    // status — which authenticate with their own shared `wabis_inbound_secret`,
    // not a logged-in session; the parent wabis admin endpoints stay gated),
    // the WhatsApp conversation-mirror hook (api/crm/wa/webhook — same reason:
    // a message provider POSTs with a shared `wa_mirror_secret` and has no
    // session; every OTHER route under api/crm/wa stays gated),
    // the Instagram DM hook (api/crm/ig/webhook — Meta POSTs with no session
    // and the route accepts only a valid X-Hub-Signature-256; every OTHER
    // route under api/crm/ig stays gated),
    // the Voxbay call-record hook (api/crm/voxbay/webhook — Voxbay POSTs each
    // finished call with no session; the route accepts only a valid
    // X-Voxbay-Signature HMAC keyed with VOXBAY_SIGNING_SECRET),
    // the public privacy policy and terms pages (required to be reachable
    // without login for Meta app review, and linked from the careers site),
    // the public careers site and its apply endpoint
    // (`careers` + `api/careers` — a job applicant is by definition a stranger
    // with no Desgro login; that endpoint does its own honeypot, dwell-time and
    // rate-limit checks, and every OTHER route under api/hiring stays gated),
    // the offer signing page and its endpoint (`offer` + `api/offer` — the
    // candidate signing has no Desgro login; the single-use, expiring token in
    // the URL is the credential, and it is rate-limited and audited),
    // the external sourcing-partner portal (`partners` + `api/partners` — an
    // agency is not a Desgro user; it authenticates with its own magic-link
    // session cookie, and every query it can reach is scoped by
    // src/lib/hiring/partner-scope.ts),
    // the per-user interview calendar feed (`api/hiring/calendar` — a calendar
    // client subscribes with a URL and cannot carry a session; the URL's HMAC
    // token IS the credential and is checked in constant time),
    // uploaded WhatsApp broadcast header media (`api/wa-media` — Meta fetches
    // it with no session; the route serves only the broadcast-media prefix),
    // the scheduled jobs (`api/cron` — Vercel's scheduler calls them with
    // `Authorization: Bearer $CRON_SECRET`, which is not a session token, so
    // this gate was 401'ing EVERY scheduled run before it reached its route;
    // each cron route verifies CRON_SECRET itself and fails closed without it),
    // agreement signing and verification (`sign/` + `api/sign/` — a client
    // signing has no Desgro login; the link token plus a one-time code is the
    // credential, rate-limited and audited; `verify/` + `api/verify/` — anyone
    // may check a signed file's fingerprint, and it returns nothing personal),
    // the marketing agency portal (`agency` + `api/agency/` — an agency is not a
    // Desgro user; it signs in with its own login and session cookie, and
    // reaches only the name-free lead figures in src/lib/agency-dashboard.ts.
    // Managing those logins is under api/crm, which stays gated),
    // finance document share links (`share/` + `api/share/` — an auditor or
    // bank given a download link has no Desgro login; the random token in the
    // URL is the credential, scoped to one document or folder, time-boxed and
    // revocable, and nothing under it can write),
    // candidate referral links (`r/` + `api/referral/` — the friend filling the
    // form has no Desgro login; the endpoint runs the careers form's honeypot,
    // dwell-time and rate-limit checks, can only CREATE an unassigned lead or
    // fold onto an existing one, and answers every outcome the same way),
    // Next.js internal asset routes, and any file with
    // an extension (/desfin.png, /favicon.ico, fonts).
    "/((?!login|api/auth|api/health|api/whoami|api/performance/whatsapp/ingest|api/performance/holidays|api/integrations|api/crm/integrations/wabis/inbound|api/crm/integrations/wabis/delivery-status|api/crm/wa/webhook|api/crm/ig/webhook|api/crm/voxbay/webhook|psych/test|api/psych/test|privacy-policy|terms|careers|api/careers|offer|api/offer|partners|api/partners|agency$|api/agency/|api/hiring/calendar|api/wa-media|api/cron|share/|api/share/|sign/|api/sign/|verify/|api/verify/|r/|api/referral/|_next/static|_next/image|.*\\..*).*)",
  ],
};
