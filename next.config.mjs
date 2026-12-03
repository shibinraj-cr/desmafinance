/** @type {import('next').NextConfig} */

/** `extra` widens individual directives for one route — see FACEBOOK_SDK below. */
const buildCsp = ({ script = [], img = [], frame = [], connect = [] } = {}) =>
  [
    "default-src 'self'",
    // YouTube's IFrame Player API (Sales Training tracks how much of each video
    // actually played) loads its script from youtube.com, which pulls the
    // player code from s.ytimg.com.
    ["script-src 'self' 'unsafe-inline' 'unsafe-eval' https://www.youtube.com https://s.ytimg.com", ...script].join(" "),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    ["img-src 'self' data: blob: https://i.ytimg.com", ...img].join(" "),
    // A WhatsApp voice note that is recorded but not yet sent is played back
    // from a `blob:` URL the page made itself. Without this, media falls back to
    // default-src 'self' and the review player cannot load it.
    "media-src 'self' blob:",
    // Training videos are unlisted YouTube embeds. Without this, frames fall
    // back to default-src 'self' and the player is blocked outright.
    ["frame-src https://www.youtube.com https://www.youtube-nocookie.com", ...frame].join(" "),
    // Finance Documents uploads go straight from the browser to Vercel Blob
    // (the only way past the 4.5 MB request cap), so the browser must be able to
    // reach the Blob API. Scoped to that path, not the whole of vercel.com; the
    // trailing slash makes it a prefix so multipart (`/mpu`) is covered too.
    ["connect-src 'self' https://vercel.com/api/blob/", ...connect].join(" "),
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");

const csp = buildCsp();

// Facebook's JS SDK, which WhatsApp Embedded Signup runs on. Allowed on the one
// page that launches it (/crm/settings/whatsapp-connect), not site-wide: the
// script comes from connect.facebook.net and talks to its popup through hidden
// facebook.com frames.
const FACEBOOK_SDK = {
  script: ["https://connect.facebook.net"],
  img: ["https://www.facebook.com"],
  frame: ["https://www.facebook.com", "https://web.facebook.com", "https://staticxx.facebook.com"],
  connect: ["https://www.facebook.com", "https://graph.facebook.com", "https://connect.facebook.net"],
};

const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // `microphone=(self)`, not `()`. An empty allowlist disables the feature for
  // EVERY origin including our own, so `getUserMedia` was refused before the
  // browser's permission prompt was even reached — a consultant clicking Allow
  // could not have made it work, and the CRM reported it as their permission
  // problem. `(self)` grants only this origin; an embedded third party still
  // gets nothing, which is the part that was worth having.
  //
  // Camera, geolocation and payment stay fully closed: nothing here asks for
  // them, and a feature nobody uses should not be reachable.
  { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=(), payment=()" },
  { key: "Content-Security-Policy", value: csp },
];

// Routes that may launch headless Chromium for Bank Statement Automation —
// each needs the packed browser binary traced into its function bundle, and
// all of playwright-core: it loads parts of itself by computed path at
// runtime, which the tracer cannot follow (only 7 of its files get traced
// otherwise, and the launch fails in production).
const CHROMIUM_BIN = ["./node_modules/@sparticuz/chromium/bin/**", "./node_modules/playwright-core/**"];
const BANK_BROWSER_ROUTES = [
  "/api/cron/bank-statements",
  "/api/finance/bank-automation/run",
  "/api/finance/bank-automation/backfill",
  "/api/finance/bank-automation/test-statement-access",
  "/api/finance/bank-statements/retry",
  "/api/finance/bank-statements/upload",
];

// Routes that stamp an agreement PDF read the font (and, when sealing, the
// DESMA logo for the certificate) from public/ on disk. public/ is served by
// the CDN, not deployed with functions, so the files are traced into these
// bundles (src/lib/esign/font.ts, src/lib/esign/signing.ts).
const ESIGN_STAMP_ROUTES = ["/api/esign/requests", "/api/sign/[token]/complete", "/api/esign/requests/[id]/sign/complete"];
const ESIGN_FONT = ["./public/fonts/esign/NotoSans-Regular.ttf", "./public/desma-logo.png"];

// The Partner Commissions invoice PDF prints the DESMA logo and falls back to
// the same Noto Sans for names Helvetica can't encode (src/lib/partner-commissions/invoice-data.ts).
const COMMISSION_PDF_ROUTES = ["/api/finance/partner-commissions/invoices/[id]/pdf"];
// Candidate invoices render their PDF once, when issued (and for the preview),
// and again only when Finance corrects an invoice's number.
const INVOICE_PDF_ROUTES = ["/api/finance/invoices", "/api/finance/invoices/preview", "/api/finance/invoices/[id]/number"];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    // Loaded at runtime from node_modules rather than bundled: the browser
    // binary is brotli-packed data webpack must not touch.
    serverComponentsExternalPackages: ["@sparticuz/chromium", "playwright-core"],
    outputFileTracingIncludes: Object.fromEntries([
      ...BANK_BROWSER_ROUTES.map((r) => [r, CHROMIUM_BIN]),
      ...ESIGN_STAMP_ROUTES.map((r) => [r, ESIGN_FONT]),
      ...COMMISSION_PDF_ROUTES.map((r) => [r, ESIGN_FONT]),
      ...INVOICE_PDF_ROUTES.map((r) => [r, ESIGN_FONT]),
    ]),
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
      // Later rules win for the same header key, so this replaces only the CSP
      // on this page and leaves the other security headers as above.
      {
        source: "/crm/settings/whatsapp-connect",
        headers: [{ key: "Content-Security-Policy", value: buildCsp(FACEBOOK_SDK) }],
      },
    ];
  },
};
export default nextConfig;
