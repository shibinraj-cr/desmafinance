// Admin-managed key/value settings (AppSetting), so integrations can be
// configured in-app instead of via environment variables.
import { prisma } from "./prisma";

export const SHEET_LEADS_SECRET_KEY = "sheet_leads_webhook_secret";

/**
 * "Import nothing dated before this" for the lead-spreadsheet webhook — an ISO
 * timestamp, or unset for no floor.
 *
 * The Apps Script already tracks a per-tab cursor, but that cursor lives in the
 * spreadsheet and is the wrong place to hold this decision: after an outage it
 * still points at the row where syncing stopped, so the moment the connection is
 * repaired the whole backlog flows in. Re-baselining the sheet fixes that only
 * if it happens BEFORE the every-minute trigger fires again, which is a race a
 * person cannot reliably win across two spreadsheets.
 *
 * So the floor is enforced here instead, where it cannot be raced and covers
 * every source at once. Same idea as ATTENDANCE_API_CUTOVER in
 * hr-attendance-ingest.ts, but admin-set rather than env-pinned: it marks a
 * moment ("start fresh from now"), so it has to be settable at that moment.
 */
export const SHEET_LEADS_DATE_FLOOR_KEY = "sheet_leads_date_floor";

/**
 * JSON list of tab rules for the lead sheets: "every lead from this tab goes
 * to this consultant". Parsed by `parseSheetRoutes` in crm-sheet-routes.ts;
 * managed on CRM → Settings → Lead capture.
 */
export const SHEET_LEADS_ROUTES_KEY = "sheet_leads_routes";

/**
 * The round-robin for sheet leads ("share new Meta leads in turn between these
 * consultants"), as JSON keyed by source. Parsed by `parseRotationConfig` in
 * crm-sheet-rotation.ts; managed on CRM → Settings → Lead capture, with pause /
 * resume also on the Leads page.
 *
 * Two keys on purpose. The CONFIG is what people change (members, on/off, the
 * tabs left out, pauses). The STATE is whose turn it is, written by every batch
 * the sheet webhook takes in. Keeping them apart means an admin's save can never
 * rewind the turn order, and a busy webhook can never overwrite an admin's
 * change — each has its own lock (see crm-sheet-rotation.ts).
 */
export const SHEET_LEADS_ROTATION_KEY = "sheet_leads_rotation";
export const SHEET_LEADS_ROTATION_STATE_KEY = "sheet_leads_rotation_state";
/** Last time a Meta sheet sent lead ids as numbers, which rounds them: JSON {at, rows, campaign}. */
export const META_LEAD_ID_PROBLEM_KEY = "meta_lead_id_problem";
/** Last run of the Qualified job: JSON {at, checked, recorded}. */
export const CRM_QUALIFIED_RUN_KEY = "crm_qualified_last_run";
/** Meta Conversions API: JSON {datasetId, enabled, liveSince}, the sealed token, and the last run. */
export const META_CAPI_CONFIG_KEY = "meta_capi_config";
export const META_CAPI_TOKEN_KEY = "meta_capi_token_sealed";
export const META_CAPI_RUN_KEY = "meta_capi_last_run";
/** Leads read straight from Meta: JSON {mode, pageId, pageName, since, liveSince}, the sealed token, and the last run. */
export const META_DIRECT_CONFIG_KEY = "meta_direct_config";
export const META_DIRECT_TOKEN_KEY = "meta_direct_token_sealed";
export const META_DIRECT_RUN_KEY = "meta_direct_last_run";

/**
 * User id of the CRM/marketing supervisor who is notified (and owns the
 * follow-up task for unassigned leads) whenever a re-inquiry is detected. Set on
 * the CRM → Settings page; falls back to the CRM_REINQUIRY_SUPERVISOR_USER_ID
 * env var. When unresolved, re-inquiry tasks on unassigned leads stay unassigned
 * and the supervisor email is skipped (the in-app task still exists).
 */
export const REINQUIRY_SUPERVISOR_KEY = "crm_reinquiry_supervisor_user_id";

/**
 * Outbound Wabis WhatsApp automation (CRM → Settings → Integrations). Only the
 * global switch and the shared secret live here: destinations and per-consultant
 * agent overrides are WabisWebhookEndpoint rows, since Wabis needs one workflow
 * per consultant. See src/lib/crm-webhook.ts.
 *
 * The superseded `wabis_webhook_url` and `wabis_agent_overrides` rows are read
 * once by the 20260722090000 migration to seed that table, then left in place —
 * deleting configuration during a migration is irreversible and buys nothing.
 */
export const WABIS_WEBHOOK_ENABLED_KEY = "wabis_webhook_enabled";
/** Optional shared secret, sent as the `X-Webhook-Secret` request header. */
export const WABIS_WEBHOOK_SECRET_KEY = "wabis_webhook_secret";

/**
 * "1" to send the lead-assignment intro through the Cloud API adapter (our own
 * WABA) instead of the Wabis workflow above, while `study_abroad` and the
 * re-marketing drip stay on Wabis. Deliberately its own switch rather than
 * reusing `WA_PROVIDER_KEY`: that one also carries manual inbox replies and
 * broadcasts, which are not part of this cutover yet, and coupling them would
 * mean this can't go live without those being ready too. No effect unless the
 * Cloud credentials below are also configured — see `isLeadAssignedCloudEnabled`
 * in src/lib/crm-webhook.ts.
 */
export const WA_LEAD_ASSIGNED_CLOUD_KEY = "wa_lead_assigned_cloud_enabled";

/**
 * Re-marketing nurturing engine (CRM → Settings → Integrations). Separate on/off
 * from the lead-assignment webhook above: a site can run the assignment intro
 * without the drip, or vice-versa. See src/lib/crm-remarketing.ts.
 *
 * - ENABLED_KEY: "1" to run the daily scheduler + drain remarketing touches.
 * - URLS_KEY: one Wabis Webhook-Workflow callback URL PER TOUCH — Wabis workflows
 *   are single-template (one workflow = one URL = one template, no in-flow
 *   branching), so the CRM routes by touch index. Newline-separated and positional
 *   (line 1 = touch 1, …). The consultant's name/phone ride along in the payload
 *   for the template to display. Global (not per-consultant) — re-engagement
 *   returns through our own inbound endpoint, not a per-agent Wabis inbox.
 * - OFFSETS_KEY: comma-separated calendar-day offsets from remarketingStartedAt,
 *   default "5,19,33,45".
 * - KEYWORDS_KEY: comma-separated positive-intent reply keywords that auto-advance
 *   a lead to Follow-Up. Empty = advance on ANY reply (see crm-remarketing).
 * - INBOUND_SECRET_KEY: shared secret Wabis's inbound HTTP-API block must send
 *   (header `x-wabis-secret` or `?key=`) to authenticate a candidate reply.
 */
export const WABIS_REMARKETING_ENABLED_KEY = "wabis_remarketing_enabled";
export const WABIS_REMARKETING_URLS_KEY = "wabis_remarketing_urls";
export const WABIS_REMARKETING_OFFSETS_KEY = "wabis_remarketing_offsets";
export const WABIS_REMARKETING_KEYWORDS_KEY = "wabis_remarketing_keywords";
export const WABIS_INBOUND_SECRET_KEY = "wabis_inbound_secret";

/**
 * Which transport carries a re-marketing touch — "wabis" (default) or "cloud".
 *
 * Deliberately its own switch rather than reusing `wa_provider`, which decides
 * how the INBOX sends. The two move at different times: the inbox cut over to
 * the Cloud API months before the drip could, and either must be reversible
 * without dragging the other back with it.
 *
 * Both transports must never run at once — a candidate would receive every touch
 * twice — so this is a switch, not a pair of toggles.
 */
export const REMARKETING_TRANSPORT_KEY = "remarketing_transport";

/**
 * Approved template per touch, positional and newline-separated, as
 * `name:language` — e.g. `touchpoint_two_remarketing:en_US`.
 *
 * The Cloud API addresses a template by NAME, where a Wabis workflow addressed it
 * by URL with the template welded inside. That difference is the migration: the
 * CRM never knew which template a workflow fired, and now it has to.
 *
 * Language is stored per touch rather than globally because Meta matches on the
 * exact pair and rejects a mismatch outright — and these four are not uniform.
 */
export const REMARKETING_TEMPLATES_KEY = "remarketing_templates";

/**
 * Variable values per touch, positional and newline-separated: a comma-separated
 * list of field tokens filling `{{1}}`, `{{2}}`, … in order.
 *
 * Meta rejects a send whose parameter count does not match the template, so a
 * touch whose template wants variables and has no mapping is NOT sent — the
 * alternative is discovering it as a rejection, per candidate, in production.
 */
export const REMARKETING_TEMPLATE_PARAMS_KEY = "remarketing_template_params";

/**
 * WhatsApp conversation mirror (src/lib/wa/*).
 *
 * - PROVIDER_KEY: which transport carries WhatsApp — "wabis" (default) or
 *   "cloud" once the number is migrated onto our own WABA. One setting is the
 *   whole cutover switch; nothing above the provider interface reads it.
 * - MIRROR_ENABLED_KEY: whether the ingest endpoint stores conversations at all.
 *   Off by default so deploying the tables changes no behaviour until an admin
 *   turns it on.
 * - MIRROR_SECRET_KEY: shared secret the message webhook must present, sent as
 *   `x-wa-secret` or `?key=`. Separate from the re-marketing inbound secret so
 *   rotating one never silently breaks the other.
 * - MIRROR_AUTOCREATE_KEY: create a Lead for a number we have never seen. On by
 *   default — an unknown number messaging us IS an inbound lead, and this is the
 *   gap the Wabis keyword flow could never close.
 */
export const WA_PROVIDER_KEY = "wa_provider";
export const WA_MIRROR_ENABLED_KEY = "wa_mirror_enabled";
export const WA_MIRROR_SECRET_KEY = "wa_mirror_secret";
export const WA_MIRROR_AUTOCREATE_KEY = "wa_mirror_autocreate_leads";

/**
 * Meta WhatsApp Cloud API credentials, used once `wa_provider = "cloud"`.
 *
 * Settings-first with an env fallback, matching how the SMTP credentials work —
 * an admin can configure the integration in-app, and a deployment can pin it.
 *
 * - PHONE_NUMBER_ID: the sending number's id (NOT the number itself).
 * - WABA_ID: the WhatsApp Business Account, needed only to list templates.
 * - TOKEN: a permanent System User access token. The one true secret here.
 * - APP_SECRET: verifies Meta's `X-Hub-Signature-256` on inbound webhooks. Without
 *   it the mirror falls back to the shared-secret check, which is weaker but
 *   still closed.
 * - API_VERSION: pinned (e.g. "v21.0") so a Graph API release cannot change
 *   behaviour underneath us.
 */
export const WA_CLOUD_PHONE_NUMBER_ID_KEY = "wa_cloud_phone_number_id";
export const WA_CLOUD_WABA_ID_KEY = "wa_cloud_waba_id";
export const WA_CLOUD_TOKEN_KEY = "wa_cloud_access_token";
export const WA_CLOUD_APP_SECRET_KEY = "wa_cloud_app_secret";
export const WA_CLOUD_API_VERSION_KEY = "wa_cloud_api_version";

/**
 * Embedded Signup (CRM → Settings → WhatsApp → Connect a Business app number).
 *
 * - META_APP_ID: the Meta app's id, public — the browser SDK needs it.
 * - ES_CONFIG_ID: the Facebook Login for Business configuration created from
 *   Meta's "WhatsApp embedded sign-up" template. Also public.
 * - COEXISTENCE_NUMBERS: JSON list of numbers connected through the flow, with
 *   what each follow-up step returned — see src/lib/wa/coexistence.ts.
 */
export const WA_META_APP_ID_KEY = "wa_meta_app_id";
export const WA_ES_CONFIG_ID_KEY = "wa_es_config_id";
export const WA_COEXISTENCE_NUMBERS_KEY = "wa_coexistence_numbers";

/**
 * Instagram DMs → CRM leads (CRM → Settings → Instagram; src/lib/ig/).
 *
 * Connected through the Page the Instagram account is linked to — the
 * "Instagram API with Facebook Login" route — because that is the one that
 * takes a System User token, which does not expire. The Instagram Login route
 * hands out 60-day tokens that would need a refresh job to stay alive.
 *
 * - PAGE_ID: the Facebook Page the Instagram professional account is linked to.
 * - ACCESS_TOKEN: a System User token (or a Page token) with instagram_basic,
 *   instagram_manage_messages, pages_manage_metadata and pages_show_list. The
 *   one true secret here.
 * - PAGE_TOKEN: the Page access token derived from it by "Check connection",
 *   cached so every webhook does not re-derive it. Also secret.
 * - ACCOUNT_ID / USERNAME: the Instagram account Meta reports for the Page, so
 *   our own echoes can be told apart from a candidate's messages.
 * - VERIFY_TOKEN: what Meta's webhook handshake must present. Deliveries
 *   themselves are verified by `X-Hub-Signature-256` against the app secret
 *   (WA_CLOUD_APP_SECRET_KEY — one Meta app, one secret).
 * - CAPTURE: "1" to create/link leads from DMs. Messages are stored regardless.
 * - AUTO_ASK: "1" to reply asking for missing details. Off by default — it
 *   speaks to candidates as the business.
 * - AUTO_ASK_INTRO / FOLLOWUP / THANKS: the editable wording; blank uses the
 *   defaults in src/lib/ig/auto-ask.ts.
 * - LAST_WEBHOOK_AT: heartbeat stamped on every signed delivery, so "is Meta
 *   sending us anything at all" has an answer before any lead appears.
 *
 * Facebook Messenger DMs to the same Page ride the same connection (Page ID,
 * tokens, verify token, wording). Only these are its own:
 * - MESSENGER_CAPTURE / MESSENGER_AUTO_ASK: the two switches, per channel, so
 *   turning Messenger on never changes what Instagram does.
 * - MESSENGER_LAST_WEBHOOK_AT: the heartbeat for the Page object's deliveries
 *   — the Page and Instagram objects are subscribed separately in Meta.
 */
export const IG_PAGE_ID_KEY = "ig_page_id";
export const IG_ACCESS_TOKEN_KEY = "ig_access_token";
export const IG_PAGE_TOKEN_KEY = "ig_page_token";
export const IG_ACCOUNT_ID_KEY = "ig_account_id";
export const IG_USERNAME_KEY = "ig_username";
export const IG_VERIFY_TOKEN_KEY = "ig_webhook_verify_token";
export const IG_API_VERSION_KEY = "ig_api_version";
export const IG_CAPTURE_ENABLED_KEY = "ig_capture_enabled";
export const IG_AUTO_ASK_ENABLED_KEY = "ig_auto_ask_enabled";
export const IG_AUTO_ASK_INTRO_KEY = "ig_auto_ask_intro";
export const IG_AUTO_ASK_FOLLOWUP_KEY = "ig_auto_ask_followup";
export const IG_AUTO_ASK_THANKS_KEY = "ig_auto_ask_thanks";
export const IG_LAST_WEBHOOK_AT_KEY = "ig_last_webhook_at";
export const MESSENGER_CAPTURE_ENABLED_KEY = "messenger_capture_enabled";
export const MESSENGER_AUTO_ASK_ENABLED_KEY = "messenger_auto_ask_enabled";
export const MESSENGER_LAST_WEBHOOK_AT_KEY = "messenger_last_webhook_at";

/**
 * Wabis developer API key (avatar menu → API Developer). Used ONLY by the
 * one-off history import (src/lib/wa/wabis-import.ts) — sending still goes
 * through the provider seam. Sent as an `apiToken` request parameter, which is
 * Wabis's scheme: no header, no signing, so it is POSTed rather than put in a
 * query string where it would land in access logs.
 */
export const WABIS_API_TOKEN_KEY = "wabis_api_token";

/**
 * How far the Wabis history sweep has got — `{cursor, processed, done}` as JSON.
 *
 * A whole account cannot be imported inside one request, so the progress has to
 * outlive it: each run resumes where the last stopped. Without it every run
 * restarts at the first contact and the sweep never reaches the twenty-first,
 * while still reporting work done each time.
 */
export const WA_IMPORT_PROGRESS_KEY = "wa_import_progress";

/** Marketing broadcasts (src/lib/wa/broadcast.ts). */
export const WA_BROADCAST_ENABLED_KEY = "wa_broadcast_enabled";
/** Messages per drain run — the throttle that keeps us inside Meta's rate limits. */
export const WA_BROADCAST_BATCH_KEY = "wa_broadcast_batch_size";

/**
 * Task auto-reminders (src/lib/crm-task-reminders-engine.ts) — the candidate-facing
 * safety net behind an overdue CRM task. Managed on CRM → Settings by anyone who
 * can author templates, since choosing the default wording IS the decision here.
 *
 * - ENABLED_KEY: "1" to arm new reminders and let the drain send them. Turning it
 *   off stops the drain dead; reminders already armed stay pending rather than
 *   being destroyed, so switching back on does not lose them.
 * - WA_TEMPLATE_KEY: `name:language` of the default APPROVED WhatsApp template.
 *   Deliberately not validated against the locally cached status — that cache is
 *   only as fresh as the last sync, and gating on it would hide a template Meta
 *   approved days ago. See the drain for who gets the final say (Meta does).
 * - WA_VARS_KEY: JSON, WhatsApp `{{n}}` slot → merge token, e.g. {"1": "first_name"}.
 *   Empty today (the approved `task_follow_up` has no variables); it exists so
 *   moving to a variables-carrying UTILITY template is a settings change.
 * - EMAIL_TEMPLATE_KEY: CrmMessageTemplate id (channel `email`).
 * - OVERRIDES_KEY: JSON, task subject → { waTemplate, emailTemplateId }, so a
 *   payment chase can read differently from a document request.
 * - COOLDOWN_KEY: hours between automated reminders to the SAME candidate,
 *   default 24. The guard against a lead with four overdue tasks getting four
 *   messages in one morning.
 * - CHANNELS_KEY: comma-separated channels ticked by default in the composer.
 */
export const CRM_TASK_REMINDER_ENABLED_KEY = "crm_task_reminder_enabled";
export const CRM_TASK_REMINDER_WA_TEMPLATE_KEY = "crm_task_reminder_wa_template";
export const CRM_TASK_REMINDER_WA_VARS_KEY = "crm_task_reminder_wa_variables";
export const CRM_TASK_REMINDER_EMAIL_TEMPLATE_KEY = "crm_task_reminder_email_template_id";
export const CRM_TASK_REMINDER_OVERRIDES_KEY = "crm_task_reminder_overrides";
export const CRM_TASK_REMINDER_COOLDOWN_KEY = "crm_task_reminder_cooldown_hours";
export const CRM_TASK_REMINDER_CHANNELS_KEY = "crm_task_reminder_default_channels";
/**
 * Comma-separated user ids of the consultants whose tasks may send automatic
 * reminders. AN ALLOW-LIST: empty means NOBODY, so switching the feature on
 * cannot start messaging every consultant's candidates at once. Matched against
 * the TASK's assignee — see `consultantIds` in src/lib/crm-task-reminders.ts.
 */
export const CRM_TASK_REMINDER_CONSULTANTS_KEY = "crm_task_reminder_consultants";

export async function getSetting(key: string): Promise<string | null> {
  const row = await prisma.appSetting.findUnique({ where: { key }, select: { value: true } });
  return row?.value ?? null;
}

export async function setSetting(key: string, value: string, userId?: string | null): Promise<void> {
  await prisma.appSetting.upsert({
    where: { key },
    create: { key, value, updatedById: userId ?? null },
    update: { value, updatedById: userId ?? null },
  });
}

/**
 * Rows dated before this are never imported. Invalid/absent → no floor, and a
 * parse failure is treated as no floor rather than as a floor of the epoch:
 * losing leads silently is worse than importing one that is already on file.
 */
export async function getSheetLeadsDateFloor(): Promise<Date | null> {
  const raw = await getSetting(SHEET_LEADS_DATE_FLOOR_KEY).catch(() => null);
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : new Date(t);
}

/**
 * The shared secret for the lead-spreadsheet webhook. Prefers the in-app value
 * (AppSetting, managed on the CRM Integrations page); falls back to the
 * SHEET_LEADS_WEBHOOK_SECRET env var so an env-only setup keeps working.
 */
export async function getSheetLeadsSecret(): Promise<string | null> {
  const fromDb = await getSetting(SHEET_LEADS_SECRET_KEY).catch(() => null);
  if (fromDb) return fromDb;
  return process.env.SHEET_LEADS_WEBHOOK_SECRET || null;
}
