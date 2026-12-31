// "How to use the CRM" — the BDE guide under Training & Development
// (/me/sales-training/crm-guide, and /hr/sales-training/crm-guide for HR).
//
// Pure: no Prisma. Everything the guide states as a number, a name or a list —
// stage names, SLA days, the rating deadline, alarm timings, task types, call
// outcomes, scorecard weights, sidebar labels — is read from the constants and
// tables the CRM itself runs on (directly below, or as GuideFacts loaded by
// crm-guide-data.ts). Change a rule or rename a stage and the guide follows.
//
// What still needs an edit HERE is a new screen, button or workflow. Two checks
// make that hard to forget:
//  - tests/crm-guide.test.ts fails when a CRM page, sidebar item or role
//    permission is neither covered by a section nor listed in CRM_GUIDE_EXCLUDED;
//  - .github/workflows/crm-guide.yml flags a `feat(crm…)` PR that doesn't touch
//    this file (write "guide: n/a" in the PR description to skip).
// When you add or change what a section says, add a line to CRM_GUIDE_CHANGES —
// that is what BDEs see under "What's new" and what lights the "Updated" pill.
// If the change is something a BDE must know, add or adjust a crmGuideQuiz
// question too; the training module picks it up on its own.

import { COUNSELLED_RULE } from "./crm-qualified";
import { MODULES, ROLE_PERMISSIONS } from "./modules";
import { LEAD_TEMPERATURES, QUALIFICATION_OTHER_MAX, STATUS_STALE_DAYS, TASK_TYPES } from "./crm";
import { LEAD_QUALITIES, QUALITY_DUE_AFTER_DAYS, QUALITY_REMIND_EVERY_MINUTES } from "./crm-lead-quality";
import {
  REMARKETING_LATE_GAP_DAYS,
  REMARKETING_LIGHT_ATTEMPT_DAYS,
  REMARKETING_MIN_ATTEMPT_DAYS,
  REMARKETING_MIN_CALL_DAYS,
  REMARKETING_MIN_DAYS,
} from "./crm-remarketing-rule";
import { CALL_OUTCOME_LABEL } from "./crm-outcome";
import { UNCONTACTED_AFTER_MINUTES, UNCONTACTED_REMIND_EVERY_MINUTES } from "./crm-uncontacted-alarm";
import { CONVERSION_TARGET_PCT, FIRST_RESPONSE_FAST_HOURS, RESPONSE_SLA_HOURS, SCORE_BANDS, SCORE_WEIGHTS } from "./crm-score";
import { BACKDATE_DAYS } from "./lead-pulse-dates";
import { ENROLL_PREVIOUS_MONTH_OPEN_UNTIL_DAY } from "./crm-enroll-date";
import { ENROLL_BANKS, ENROLLMENT_STATUS_LABEL, INCENTIVE_VERIFY_BY_DAY, MIN_FIRST_PAYMENT } from "./crm-enroll-confirm";
import { SATURDAY_CUTOFF_MINUTES, WEEKDAY_CUTOFF_MINUTES } from "./crm-cutoff";
import { HANDOVER_REJECT_REASONS } from "./crm-handover";
import { REFERRAL_LINK_SOURCE_LABEL, REFERRAL_REWARD_AMOUNT } from "./crm-referral-link";
import { FAST_CLOSE_HOURS, NO_BONUSES, SLAB_COUNT, computeBdePay, type Slab } from "./crm-incentive";

/** 7 → "7th", 22 → "22nd". */
function ordinal(n: number): string {
  const v = n % 100;
  const suffix = v >= 11 && v <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

/** "5:00 pm" for minutes after midnight. */
function clock(minutes: number): string {
  const h = Math.floor(minutes / 60);
  return `${h % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}
/** "₹5,000" */
const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const WEEKDAY_CUTOFF = clock(WEEKDAY_CUTOFF_MINUTES);
const SATURDAY_CUTOFF = clock(SATURDAY_CUTOFF_MINUTES);

/** The incentive example the guide and the quiz use — paid by the real engine. */
const EXAMPLE_SLABS: Slab[] = [
  { from: 10, rate: 1000 },
  { from: 16, rate: 1500 },
];
const slabPay = (enrolled: number) =>
  computeBdePay({ enrolled, fastCloses: 0, referrals: 0, target: 0, slabs: EXAMPLE_SLABS, bonuses: NO_BONUSES }).slabPay;
const EXAMPLE_TOP = EXAMPLE_SLABS[EXAMPLE_SLABS.length - 1];
const EXAMPLE_LABEL = EXAMPLE_SLABS.map((s) => `from ${s.from} at ${rupees(s.rate)}`).join(", ");

/**
 * Fixed id of the guide's knowledge-check SalesTrainingModule (created by HR).
 * Not "crm-guide": /me/sales-training/crm-guide is the guide itself, and a
 * static route would shadow the module's /me/sales-training/[moduleId] page.
 */
export const CRM_GUIDE_MODULE_ID = "how-to-use-crm";

/** A section counts as freshly "Updated" for this many days after its last change. */
export const GUIDE_FRESH_DAYS = 30;

export const GUIDE_GROUPS = ["Start here", "Your day", "Working a lead", "Rules and alerts", "Reports", "Extra permissions"] as const;
export type GuideGroup = (typeof GUIDE_GROUPS)[number];

export type GuideStage = {
  code: string;
  label: string;
  kind: "active" | "won" | "lost";
  parked: boolean;
  pacedByTask: boolean;
  isDefault: boolean;
  /** Days untouched before an SLA breach; null = stage isn't SLA-timed. */
  slaDays: number | null;
};

/** What the guide reads from the database and the server-only CRM modules. */
export type GuideFacts = {
  stages: GuideStage[];
  statusGroups: { group: string; labels: string[] }[];
  defaultStatus: string | null;
  qualityReasons: string[];
  /** Lost stages a re-inquiry revives (labels). */
  revivedFromLost: string[];
  abandonedDays: number;
  stuckDays: number;
  firstResponseHours: number;
  upcomingTaskDays: number;
  followUpCapDays: number;
  followUpReviewDays: number;
  remarketingCapDays: number;
  followUpCapOn: boolean;
  remarketingCapOn: boolean;
  /** The rule on when a consultant may park a lead (src/lib/crm-remarketing-rule.ts). */
  remarketingRuleOn: boolean;
  remarketingOn: boolean;
  remarketingOffsets: number[];
  /** WhatsApp details auto-ask (src/lib/crm-wa-chase.ts): true only when it is live. */
  waChaseOn: boolean;
  /** Details asked in the first message, lower-case labels in order ("name", "qualification", …). */
  waChaseAskFirst: string[];
  /** Details asked once they answer ("email", "date of birth"). */
  waChaseAskLater: string[];
  waChaseFollowUps: number;
  waChaseGapHours: number;
  waChaseGraceHours: number;
  /** Label of the stage a lead moves to when nobody replies; null when unset. */
  waChaseTargetStage: string | null;
};

/** `**Label**` marks an on-screen label; the renderer bolds it. */
export type GuideBlock =
  | { kind: "text"; text: string }
  | { kind: "steps"; title?: string; items: string[] }
  | { kind: "tips"; title?: string; items: string[] }
  | { kind: "warn"; title?: string; items: string[] }
  | { kind: "table"; title?: string; head: string[]; rows: string[][] };

export type GuideSection = {
  id: string;
  title: string;
  group: GuideGroup;
  /** CRM pages this section teaches. The first linkable one gets "Open in CRM". */
  pages: string[];
  /** Also documented here, but not a page to link to (a dynamic route, a role permission). */
  covers?: string[];
  /**
   * Who sees the section in the BDE view: anyone who can open one of these
   * hrefs. Defaults to `pages`; empty = everyone.
   */
  showIf?: string[];
  summary: string;
  blocks: GuideBlock[];
};

export type GuideChange = { date: string; section: string; title: string; detail: string };

/**
 * What's new, newest first. One line per change a BDE would notice; `section`
 * is the GuideSection id it updates (drives the "Updated" pill).
 */
export const CRM_GUIDE_CHANGES: GuideChange[] = [
  {
    date: "2026-12-30",
    section: "stages",
    title: "If a candidate says not to share with Meta",
    detail:
      "On the lead page, press **Edit** in the summary, tick **Don't share with Meta** and save. DesGro then stops telling Meta how that enquiry is going. It doesn't change anything else on the lead.",
  },
  {
    date: "2026-12-30",
    section: "stages",
    title: "What Counselling Done means",
    detail:
      "Use the status **Counselling Done** only after a real two-way call or chat where you confirmed the qualification, the candidate wants a service we offer, and you agreed a next step with a date. The lead page now shows what is still blank: service, qualification or next follow-up.",
  },
  {
    date: "2026-12-29",
    section: "time-limits",
    title: "When you can move a lead to Re-marketing",
    detail: `A lead now needs ${REMARKETING_MIN_DAYS} days with you, contact on ${REMARKETING_MIN_ATTEMPT_DAYS} different days (calls on at least ${REMARKETING_MIN_CALL_DAYS} of them) and a reason before it can go to Re-marketing. The lead page shows your **Touch points** so far and when the next is due. Log every call with **Log call**: opening a WhatsApp chat doesn't count.`,
  },
  {
    date: "2026-12-29",
    section: "inbox",
    title: "Need to Assign to L2",
    detail:
      "New leads from the company WhatsApp number can now go straight to one consultant your admin chooses. Once the candidate has sent their name, qualification and experience, the chat shows under **Need to Assign to L2** in the Inbox. Open the lead and assign it to an L2 counsellor; it leaves the list as soon as an L2 owns it.",
  },
  {
    date: "2026-12-29",
    section: "inbox",
    title: "The WhatsApp tab is now called Inbox",
    detail:
      "The left-bar tab that opens your chats is now **Inbox**, because it holds Instagram and Messenger as well as WhatsApp. Everything under it is where it was.",
  },
  {
    date: "2026-12-29",
    section: "notifications",
    title: "A whole lead source can come to you",
    detail:
      "Besides one campaign, an admin can now send every lead from a source (for example every Website lead) straight to one consultant. If that's you, those leads arrive already assigned with a notification, and the timeline says **auto-assign rule for all … leads**.",
  },
  {
    date: "2026-12-29",
    section: "notifications",
    title: "Meta leads are shared out in turn",
    detail:
      "When the round-robin is on, each new Meta lead goes to the next consultant in turn, so it arrives already assigned to you with a notification (**New lead assigned to you**, or **Lead reassigned to you** if it was someone else's), and its timeline says **Meta round-robin**. Leads that come in overnight or on Sunday wait for you in the morning: call those first. If you'll be away, ask your manager to pause you. If a lead isn't right for you, ask your manager to reassign it.",
  },
  {
    date: "2026-12-29",
    section: "inbox",
    title: "Instagram and Messenger in the Inbox",
    detail:
      "The Inbox now holds Instagram and Messenger chats beside WhatsApp. Use the tabs at the top — **All**, **WhatsApp**, **Instagram**, **Messenger** — and answer from the same box; you no longer need Business Suite for a normal reply. Instagram and Messenger have no templates: more than 24 hours after the candidate's last message you can't reply from DesGro, so answer early, or call.",
  },
  {
    date: "2026-12-22",
    section: "inbox",
    title: "New WhatsApp numbers are asked for their details",
    detail:
      "When a new number messages the company WhatsApp, DesGro can reply at once asking for the candidate's name, qualification and experience, then their email and date of birth, and send a few reminders if they don't answer. What they send fills the lead's empty fields, marked **WhatsApp · unverified** until you confirm it; anything that differs from the lead waits in a yellow box for you to **Use** or **Dismiss**. The reminders stop as soon as they reply, or when you reply, call or change the stage. If they never answer, the lead moves to a stage your admin chose.",
  },
  {
    date: "2026-12-09",
    section: "lead-check",
    title: "Lead Check",
    detail:
      "About a day after a lead is assigned to you, DESMA's WhatsApp asks the candidate whether you contacted them, with three buttons: **Satisfied**, **Need more info**, **Not contacted**. **Not contacted** alerts you and the managers and adds a **Call now** task. See your candidates' answers under CRM → **Inbox** → **Lead Check**, call back anyone in **Needs action**, then click **Mark handled**.",
  },
  {
    date: "2026-12-01",
    section: "lead-page",
    title: "Leads from Facebook Messenger",
    detail:
      "Messages to DESMA's Facebook Page on Messenger become leads the same way Instagram DMs do: once the candidate shares a phone number or email, a lead is created with source **Messenger**, or, if they're already a lead, it's recorded as a re-inquiry on theirs. The lead has a **Messenger** tab with the chat. Reply from Business Suite, as you do for Instagram.",
  },
  {
    date: "2026-11-28",
    section: "inbox",
    title: "Bot replied",
    detail: "When nobody has answered a candidate but an automated message (the assignment intro, a task reminder, a re-marketing message) went after theirs, the chat moves from **Needs reply** to **Bot replied**, in the Inbox and on the Reply Tracker. Open it and answer if they asked something.",
  },
  {
    date: "2026-11-27",
    section: "inbox",
    title: "Reply Tracker",
    detail: "A new page under WhatsApp shows every chat still waiting for your reply, longest wait first, and how fast you answered. Click **Reply** to open the chat.",
  },
  {
    date: "2026-11-17",
    section: "deal-enroll",
    title: "Enroll now asks for the payment",
    detail: `**Enroll** opens a short sheet: the name as on the passport, the total, where the candidate lives, then the first payment (amount, the day it landed, the account, the UTR, who paid) and the balance plan. The enrollment date is the day the money landed. A first payment under ${rupees(MIN_FIRST_PAYMENT)} needs your sales head's approval. Finance checks the payment against the bank: until then the lead shows **${ENROLLMENT_STATUS_LABEL.pending}**. If Finance sends it back, fix it on the Deal card and send it again.`,
  },
  {
    date: "2026-11-17",
    section: "incentive",
    title: "Your incentive counts verified enrolments",
    detail: `An enrolment counts toward your incentive once Finance verifies its payment, by the ${ordinal(INCENTIVE_VERIFY_BY_DAY)} of the next month. My Day shows how many are still waiting. One verified later is paid as an adjustment.`,
  },
  {
    date: "2026-11-17",
    section: "deal-enroll",
    title: "Enrollment dates have limits",
    detail: `The **Enrollment date** is the day the candidate paid, and it decides which month the enrollment counts in. It can't be in the future. You can date it back to the 1st of this month, or into last month until the ${ordinal(ENROLL_PREVIOUS_MONTH_OPEN_UNTIL_DAY)}. For an older date, ask an admin or your sales head.`,
  },
  {
    date: "2026-11-17",
    section: "deal-enroll",
    title: "Payments and invoices on the lead",
    detail:
      "Enrolled leads have a **Transactions** tab: the package, the instalment plan, the payments Finance has approved and the ones still waiting. Once Finance issues a payment's GST invoice, click its number to download the PDF. You see it on your own leads; cash, UPI and card payments don't get an invoice.",
  },
  {
    date: "2026-11-16",
    section: "notifications",
    title: "Some campaigns assign their leads to you directly",
    detail: "An admin can send every lead from one Meta campaign straight to one consultant. If that's you, each lead arrives already assigned, with a **New lead assigned to you** notification and sometimes the service filled in. Contact it like any other new lead. When someone already in the CRM enquires again through that campaign, their old lead comes to you too, with a notification, if nobody was working it or it was in Re-marketing or Not Eligible. Its timeline shows the repeat enquiry and why it moved to you.",
  },
  {
    date: "2026-11-12",
    section: "handovers",
    title: "Instagram handovers",
    detail: "Marketing can now hand you a lead from **Instagram**. Create it from the handover as usual — the lead gets the **Insta** source, the same as leads from Instagram DMs.",
  },
  {
    date: "2026-11-12",
    section: "incentive",
    title: "Your incentive on My Day",
    detail: "L2 BDEs: **My Day** now opens with your month so far — enrolments against your target, your provisional incentive, what your next slab or bonus pays, and your team's pools.",
  },
  {
    date: "2026-11-12",
    section: "referral-links",
    title: "Referral rewards",
    detail: `A candidate now earns ${rupees(REFERRAL_REWARD_AMOUNT)} when someone they referred enrols — through their link or picked under **Referred by** when you create a Candidate Referral lead. Someone already in the CRM never counts. Finance pays it; the lead shows it as due, then paid.`,
  },
  {
    date: "2026-11-11",
    section: "leads-list",
    title: "Filter leads by enrolled date",
    detail: "**Enrolled** on the Leads filter row shows leads enrolled between two dates — the enrollment date on the deal, the same date Lead Pulse counts. Use it with **Export Excel** for a month's enrollments.",
  },
  {
    date: "2026-11-11",
    section: "lead-page",
    title: "Meta leads arrive with their qualification",
    detail: "A lead from a Meta form now comes with **Qualification** already filled from the candidate's answer to *What is your qualification?* (BSN, GNM, PBSN for Post BSc, MSN or Other). Confirm it on your first call and correct it if it's wrong.",
  },
  {
    date: "2026-11-11",
    section: "extra-permissions",
    title: "Assign leads in bulk",
    detail: "If you assign leads, tick several on **Leads** (or select every lead matching the filter) and click **Assign to BDE**. Each one is assigned exactly as if you'd picked the consultant on its row.",
  },
  {
    date: "2026-11-10",
    section: "referral-links",
    title: "Referral links",
    detail: `Every lead now has a **Referral link** card. Send the candidate their link; everyone new who registers through it becomes a lead filed under their name, with source **${REFERRAL_LINK_SOURCE_LABEL}**.`,
  },
  {
    date: "2026-11-10",
    section: "my-day",
    title: "My Day: your leads against the cutoff",
    detail: `My Day now opens with today's leads by source and a **Contact before** list with what each lead still needs. A lead counts as contacted only with a call and a note, or a WhatsApp and a stage or Status change, by ${WEEKDAY_CUTOFF} (${SATURDAY_CUTOFF} on Saturdays).`,
  },
  {
    date: "2026-11-10",
    section: "handovers",
    title: "Lead Handovers",
    detail: "Leads marketing gives you outside DesGro (YouTube, your WhatsApp, a call, a walk-in, a referral) now show on My Day. Click **Create lead** to add each one before the cutoff, or **Reject** it with a reason.",
  },
  {
    date: "2026-11-10",
    section: "daily-report",
    title: "Your daily report makes itself",
    detail: `There's nothing to submit any more: your Daily Report is generated automatically at the cutoff (${WEEKDAY_CUTOFF}, ${SATURDAY_CUTOFF} on Saturdays) from what you logged. Add remarks if you want — they never change the numbers.`,
  },
  {
    date: "2026-11-09",
    section: "tasks",
    title: "Re-inquiries ring the bell",
    detail: "When a candidate enquires again — a form, an import, Instagram, or a call to the Voxbay line — the lead's owner and the Marketing Admin get a notification, on top of the **Re-inquiry** task.",
  },
  {
    date: "2026-11-09",
    section: "log-call",
    title: "New callers become Voxbay leads",
    detail: "A number the CRM has never seen that phones the Voxbay line now becomes a lead with source **Voxbay**. If you answered, it's assigned to you; a missed call waits unassigned.",
  },
  {
    date: "2026-11-09",
    section: "leads-list",
    title: "Filter leads by qualification",
    detail: "**Leads** has a qualification filter. Tick one or more qualifications, or **(Blank) — no qualification** to find leads with none set.",
  },
  {
    date: "2026-11-07",
    section: "inbox",
    title: "WhatsApp leads get source WA API",
    detail: "A lead created by a new number messaging the company WhatsApp now has source **WA API** (the source once called Wabis), so it no longer shows up with a blank source.",
  },
  {
    date: "2026-11-07",
    section: "leads-list",
    title: "Find leads with no source",
    detail: "The source filter on **Leads** has a **(Blank) — no source** option. Tick it to list leads that have no source set.",
  },
  {
    date: "2026-11-07",
    section: "log-call",
    title: "Voxbay calls on the Timeline",
    detail: "Calls made or taken on Voxbay now appear on the lead's **Timeline** by themselves, with **Play recording**. They don't replace **Log call**.",
  },
  {
    date: "2026-11-04",
    section: "basics",
    title: "CRM Guide",
    detail: "This guide now lives in Training & Development and updates itself as the CRM changes.",
  },
  {
    date: "2026-11-03",
    section: "attention",
    title: "Waiting stages judged by the task date",
    detail: "Leads in a waiting stage (such as Long Followup) stay clear while their next task is in the future, and turn **Stuck** once that date passes.",
  },
  {
    date: "2026-11-03",
    section: "leads-list",
    title: "Date filters use India time",
    detail: "**Created** and **Assigned** now cut at midnight IST, so a day's leads match the day you saw them.",
  },
  {
    date: "2026-10-26",
    section: "my-day",
    title: "My Day",
    detail: "One page that lists who to contact next, in order: WhatsApp replies owed, uncontacted new leads, tasks due, ratings due.",
  },
  {
    date: "2026-10-26",
    section: "log-call",
    title: "One-step call logging",
    detail: "**Log call** records the outcome, updates the status and books the next follow-up in one save.",
  },
  {
    date: "2026-10-26",
    section: "lead-page",
    title: "Candidate story",
    detail: "When a candidate has other records, the lead page lists them with their latest notes.",
  },
  {
    date: "2026-10-26",
    section: "dashboard",
    title: "Best Performer",
    detail: "Dashboard numbers follow the date filter, and a monthly **Best Performer** box ranks the team.",
  },
  {
    date: "2026-10-26",
    section: "partner-enrollments",
    title: "Partner fee installments",
    detail: "Record partner-programme course fees and installments in **Partner Enrollments**.",
  },
  {
    date: "2026-10-24",
    section: "quality",
    title: "Lead quality rating",
    detail: "Rating every lead **Good**, **Average**, **Poor** or **Junk** is now mandatory.",
  },
  {
    date: "2026-10-19",
    section: "campaign-reports",
    title: "Broadcast Report",
    detail: "See who replied to a WhatsApp campaign on your leads, and whether anyone has answered them.",
  },
  {
    date: "2026-10-12",
    section: "alarms",
    title: "Uncontacted-lead alarm",
    detail: "A red pop-up reminds you of new leads you haven't contacted yet.",
  },
];

/**
 * CRM pages, sidebar items and role permissions that deliberately have no BDE
 * section, with the reason. tests/crm-guide.test.ts requires every CRM href to
 * be either covered by a section or listed here.
 */
export const CRM_GUIDE_EXCLUDED: Record<string, string> = {
  "/crm/broadcasts": "Sending broadcasts is a marketing job; BDEs work the replies (Inbox, Campaign reports).",
  "/crm/templates": "Template setup is for admins/marketing; BDEs pick templates inside the lead and the Inbox.",
  "/crm/meta-reconcile": "Admin / Marketing Admin tool.",
  "/crm/voxbay-reconcile": "Admin / Marketing Admin tool.",
  "/crm/settings": "Admin setup.",
  "/crm/settings/whatsapp-connect": "Admin setup.",
  "/crm/settings/phones": "Admin setup.",
  "/crm/team/bde-enrollment": "Admin money view.",
  "/crm/team/lead-quality": "Admin / Marketing Admin report.",
};

const NAV = new Map(MODULES.flatMap((m) => m.pages).map((p) => [p.href, p]));
const PERMISSION = new Map(ROLE_PERMISSIONS.map((p) => [p.href, p]));

/** Today's sidebar label for a page, bolded — so a renamed page renames here too. */
function nav(href: string): string {
  return `**${NAV.get(href)?.label ?? href}**`;
}

/** "CRM → ACTIVITY → My Day" — where the page sits in the left bar and tabs. */
function where(href: string): string {
  const p = NAV.get(href);
  return p?.group ? `CRM → **${p.group}** → ${nav(href)}` : `CRM → ${nav(href)}`;
}

const b = (s: string) => `**${s}**`;

/** "a, b and c" (each bolded). */
function list(xs: string[], join = "and"): string {
  const parts = xs.map(b);
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} ${join} ${parts[parts.length - 1]}`;
}

function minutes(n: number): string {
  if (n % 60 === 0) return n === 60 ? "1 hour" : `${n / 60} hours`;
  return `${n} minutes`;
}

const days = (n: number) => (n === 1 ? "1 day" : `${n} days`);

/** What each role permission lets its holder do — shown in the extra-permissions section. */
const PERMISSION_HELP: Record<string, string> = {
  "/crm/assign": "Assign and reassign leads: the **Consultant** column on Leads, the lead's **Consultant** card and the Inbox **Owner** become dropdowns. To hand out many at once, tick them on Leads and click **Assign to BDE**.",
  "/crm/history": "See a lead's **History** tab — the full audit log of every change.",
  "/crm/team-all": "Switch the Dashboard between **Whole team** and **Just me** (view only).",
  "/crm/referral-leads": "Create referral leads (**New referral**) without being a BDE. They come in unassigned, with source Candidate Referral.",
  "/crm/enrolled-tasks": "Add tasks on any Enrolled lead, and complete or edit your own tasks there.",
  "/crm/notes-all": "Add notes on any lead. These notes don't reset the lead's last-update clock.",
  "/crm/leads-only": "Leads only: the Inbox, reports and notifications are hidden for your role.",
};

/**
 * The guide's sections, in reading order. `canSee` trims per-viewer rows
 * (e.g. the sidebar table); which whole sections a viewer gets is
 * visibleSections()'s job.
 */
/** "2 days", or "36 hours" when it isn't whole days. */
/** ["name", "qualification", "experience"] → "name, qualification and experience". */
function guideList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function waChaseSpan(hours: number): string {
  const d = hours / 24;
  return Number.isInteger(d) ? `${d} day${d === 1 ? "" : "s"}` : `${hours} hours`;
}

export function crmGuideSections(f: GuideFacts, canSee: (href: string) => boolean = () => true): GuideSection[] {
  const stage = (code: string, fallback: string) => b(f.stages.find((s) => s.code === code)?.label ?? fallback);
  const NEW = stage("not_yet_started", "New");
  const FU = stage("follow_up", "Follow-Up");
  const PIPE = stage("pipeline", "Pipeline");
  const ENR = stage("enrolled", "Enrolled");
  const RM = stage("re_marketing", "Re-marketing");
  const CENTRAL = b(
    f.stages.find((s) => s.code === "centralised_marketing" || /central.*market/i.test(s.label))?.label ?? "Centralised Marketing",
  );
  const parked = f.stages.filter((s) => s.parked).map((s) => s.label);
  const paced = f.stages.filter((s) => s.pacedByTask).map((s) => s.label);
  const lost = f.stages.filter((s) => s.kind === "lost" && s.code !== "duplicate").map((s) => s.label);
  const timed = f.stages.filter((s) => s.slaDays != null);
  const alarmAfter = minutes(UNCONTACTED_AFTER_MINUTES);
  const outcome = (k: keyof typeof CALL_OUTCOME_LABEL) => b(CALL_OUTCOME_LABEL[k]);

  // Rows are filled in once every section exists (see the end of this function).
  const sidebarPages = MODULES.find((m) => m.id === "crm")!.pages.filter(
    (p) => !(p.href in CRM_GUIDE_EXCLUDED) && !p.adminOnly && canSee(p.href),
  );
  const sidebarTable: GuideBlock = { kind: "table", title: "Where things are in the left bar", head: ["Page", "Left-bar group", "Covered in"], rows: [] };

  const sections: GuideSection[] = [
    // ── Start here ──────────────────────────────────────────────────────────
    {
      id: "basics",
      title: "How the CRM is organised",
      group: "Start here",
      pages: [],
      summary:
        "The CRM holds every enquiry from first contact to enrolment. You work the leads **assigned to you**: you can open anyone's lead, but only your own can be changed.",
      blocks: [
        sidebarTable,
        {
          kind: "tips",
          items: [
            `Start every day on ${nav("/crm/my-day")} and end it with your ${nav("/crm/report")}.`,
            "Log everything in the CRM — calls, WhatsApps, notes. Your Dashboard, Daily Report and scorecard are built only from what you log.",
            "A lock next to a consultant's name means the lead isn't yours. You can read it, not change it.",
          ],
        },
      ],
    },
    {
      id: "stages",
      title: "Stage, status, quality and temperature",
      group: "Start here",
      pages: [],
      summary: "Every lead carries four labels. They answer different questions, so keep all four current.",
      blocks: [
        {
          kind: "table",
          head: ["Label", "It answers", "Who sets it"],
          rows: [
            ["Stage", "Where is the lead in the pipeline?", "You, on the stage bar (a few stages only by an action)"],
            ["Status", "Where does the conversation stand? It cuts across every stage.", "You, after each contact"],
            [
              "Quality",
              `Was it a genuine enquiry? (${LEAD_QUALITIES.map((q) => q.label).join(" / ")})`,
              `You — mandatory ${days(QUALITY_DUE_AFTER_DAYS)} after the lead comes in`,
            ],
            ["Temperature", `How likely right now? (${LEAD_TEMPERATURES.map((t) => t.label).join(" / ")})`, "You, when you can judge it"],
          ],
        },
        {
          kind: "table",
          title: "Pipeline stages (as set up in the CRM today)",
          head: ["Stage", "Type", "Flagged if untouched for", "Notes"],
          rows: f.stages.map((s) => [
            s.label,
            s.kind === "won" ? "Won" : s.kind === "lost" ? "Closed (lost)" : "Working",
            s.slaDays != null ? `more than ${days(s.slaDays)}` : "—",
            [
              s.isDefault ? "New leads start here." : "",
              s.code === "pipeline" ? "Set only by **Set deal**." : "",
              s.code === "enrolled" ? "Set only by **Enroll**." : "",
              s.code === "duplicate" ? "Set only by the import's duplicate check." : "",
              s.parked ? "Parked: nurtured centrally, never flagged." : "",
              s.pacedByTask ? "Waiting stage: judged by your next task's date." : "",
            ]
              .filter(Boolean)
              .join(" "),
          ]),
        },
        ...(f.statusGroups.length
          ? [{ kind: "table" as const, title: "Statuses, by group", head: ["Group", "Statuses"], rows: f.statusGroups.map((g) => [g.group, g.labels.join(" · ")]) }]
          : []),
        {
          kind: "tips",
          title: "Counselling Done: all four must be true",
          items: [...COUNSELLED_RULE],
        },
        {
          kind: "text",
          text:
            (f.defaultStatus ? `New leads start with status ${b(f.defaultStatus)}. ` : "") +
            `The leads list shows how many days a status has stayed the same, in amber after ${days(STATUS_STALE_DAYS)}.`,
        },
      ],
    },

    // ── Your day ────────────────────────────────────────────────────────────
    {
      id: "my-day",
      title: "Start every day on My Day",
      group: "Your day",
      pages: ["/crm/my-day"],
      summary: `${where("/crm/my-day")} shows today's leads against the cutoff, then the rest of your work in order, then your day's report. Work it top to bottom.`,
      blocks: [
        {
          kind: "text",
          text: `Every lead assigned to you must be **contacted** by the day's cutoff: ${WEEKDAY_CUTOFF} Monday to Friday, ${SATURDAY_CUTOFF} on Saturday. Contacted means you did **a call and a note** (the note you type in the call sheet counts), or **a WhatsApp and a stage or Status change** — on that lead, after it was assigned to you. One of these alone is not enough.`,
        },
        {
          kind: "steps",
          items: [
            "The pill at the top counts down to the cutoff. The tiles show what you **Received**, **Contacted on time**, what's **Pending** and what you **Missed**, plus your handovers.",
            "**Assigned leads by source** — the same numbers per source. A lead given to you after the cutoff, on a Sunday or a holiday, is due at the next working day's cutoff and shows there as **carried in**.",
            "**Contact before …** — every lead still waiting, soonest deadline first, with what it still needs (for example **called, note missing**). **Call**, **Add note**, **WhatsApp** and **Open lead** are right there. A lead you missed stays on the list in orange — still contact it.",
            "**My handovers from marketing** — see the Lead Handovers section.",
            "Then **Waiting for your reply on WhatsApp**, **Tasks** and **Quality ratings due**, as before.",
            `**Day report** — generated automatically at the cutoff; there's nothing to submit. Add remarks if you want, and **Copy for WhatsApp** copies the day in the team's usual format.`,
          ],
        },
        {
          kind: "tips",
          items: [
            "Click **Start with the first** to open the top item.",
            "The list updates as you work — refresh it to watch it shrink.",
            `${nav("/crm/inbox")} counts chats where you are the chat owner; check **Needs reply** there too.`,
          ],
        },
        {
          kind: "warn",
          items: [
            "A lead not contacted by the cutoff counts as **missed** for that day, even if you contact it later.",
            "If a lead is reassigned to someone else before the cutoff, it leaves your day. Contact by anyone other than the assigned BDE doesn't count.",
          ],
        },
      ],
    },
    {
      id: "incentive",
      title: "Your incentive on My Day",
      group: "Your day",
      pages: ["/crm/my-day"],
      summary: `If you are an L2 BDE, ${where("/crm/my-day")} opens with your month so far: your enrolments against your target, your incentive at today's numbers, and what the next step pays.`,
      blocks: [
        {
          kind: "text",
          text: `Each month Marketing Admin sets your **target**, your **minimum** and up to ${SLAB_COUNT} **slabs**. A slab is a starting count and an amount per enrolment. The highest slab you reach pays on **every** enrolment in the month — not just the ones above it. The minimum pays nothing by itself; it is what you need to share a team pool.`,
        },
        {
          kind: "table",
          title: `Example — slabs ${EXAMPLE_LABEL}`,
          head: ["Enrolments", "Slab pay"],
          rows: [9, 10, 15, 16].map((n) => [String(n), rupees(slabPay(n))]),
        },
        {
          kind: "steps",
          items: [
            "**‹Month› so far** — your enrolments, your target, and whether you are ahead of or behind pace for the month. The bar marks your minimum, your target and each slab.",
            "**Your incentive so far · provisional** — what you have earned at today's numbers, line by line, and what you would have at each next step.",
            "**Your ladder this month** — every step, ticked once reached. The next one is outlined.",
            "Your team's month and quarter pools — how far the team is from its target and your share at today's split.",
          ],
        },
        {
          kind: "tips",
          items: [
            `An enrolment counts once Finance verifies its payment, by the ${ordinal(INCENTIVE_VERIFY_BY_DAY)} of the next month. Until then My Day shows it as waiting for Finance. One verified after that is paid as an adjustment. A half-weight service counts 0.5.`,
            `When Marketing Admin sets them, there are bonuses on top: for reaching your target, for each enrolment closed within ${FAST_CLOSE_HOURS} hours of assignment, and for each of your own candidate referrals that enrols.`,
            "Everyone's enrolments count toward the team target, but you share the pool only once you reach your own minimum. For the quarter, your minimum is your three monthly minimums added up.",
          ],
        },
        {
          kind: "warn",
          items: [
            "The figures are **provisional**. Finance confirms the payout after the month ends.",
            "L1 BDEs have no incentive card.",
          ],
        },
      ],
    },
    {
      id: "inbox",
      title: "Answer WhatsApp, Instagram and Messenger in the Inbox",
      group: "Your day",
      pages: ["/crm/inbox", "/crm/wa-replies"],
      summary: `${where("/crm/inbox")} holds the WhatsApp, Instagram and Messenger chats of leads assigned to you. The badge counts chats waiting on a reply.`,
      blocks: [
        {
          kind: "steps",
          items: [
            "The tabs at the top pick the channel: **All**, **WhatsApp**, **Instagram** or **Messenger**. The number under each is how many chats there need a reply.",
            "The Inbox opens on **Needs reply**: chats where the candidate wrote last. **Bot replied** holds chats nobody answered where an automated message went after theirs. **Need to Assign to L2** holds new WhatsApp leads whose name, qualification and experience are in but who have no L2 counsellor yet: assign each one to an L2. **Mine**, **Unread** and **All** are the other views.",
            "Open a chat. The pill at the top is the reply window: green **…h …m left** means you can type freely; grey **Template only** means 24 hours have passed since the candidate's last message.",
            "Inside the window, type your reply and press Enter (Shift+Enter for a new line) — or switch to **Template**.",
            "Outside the window on **WhatsApp**, pick an approved template under **Choose a template…**, fill each {{1}} box, check **This is what will be sent** and click **Send this message**.",
            "Outside the window on **Instagram** or **Messenger** (the pill says **Window closed**) there are no templates: reply in Business Suite, or call the candidate.",
            "Use the right-hand panel to update the lead without leaving the chat: stage, status, service, quality, and **+ Add task**. Select text in a message to use it as the name, country or destination.",
          ],
        },
        {
          kind: "tips",
          items: [
            "Every WhatsApp reply you send is logged on the lead's timeline as a WhatsApp contact by you, so it counts for your response time and stops the uncontacted alarm.",
            "Instagram and Messenger replies are logged on the timeline too, but don't count as a WhatsApp or a call: they don't add to your contact figures or response time, and don't stop the uncontacted alarm.",
            "**Close conversation** clears a finished chat from your list. It doesn't change the lead's stage, and the chat reopens by itself if the candidate writes again.",
            "When a number the CRM has never seen messages the company WhatsApp, a new lead is created by itself, named with the phone number and with source **WA API**. Add the candidate's name once you know it.",
          ],
        },
        ...(f.waChaseOn
          ? [
              {
                kind: "tips" as const,
                title: "Automatic ask for details (new WhatsApp numbers)",
                items: [
                  `DesGro replies to a new number at once, asking for their **${guideList(f.waChaseAskFirst)}**${
                    f.waChaseAskLater.length ? `; once they answer, for their **${guideList(f.waChaseAskLater)}**` : ""
                  }. These show in the chat as automatic messages, and the chat stays in your **Needs reply** list: a robot answering is not you answering.`,
                  f.waChaseFollowUps > 0
                    ? `If they don't answer, ${f.waChaseFollowUps} reminder${f.waChaseFollowUps === 1 ? "" : "s"} go${f.waChaseFollowUps === 1 ? "es" : ""} out, one every ${waChaseSpan(f.waChaseGapHours)}.`
                    : "No reminders are set up, so only the first message goes out.",
                  "What they send goes into the lead's **empty** fields (a name replaces the phone-number name). A value filled this way shows **WhatsApp · unverified** until you click its tick, so check it on the call. Nothing you typed is ever replaced.",
                  "A detail that differs from what the lead already has, or one your admin set to suggest only, waits in a yellow box at the top of **Summary**: click **Use** or **Dismiss**.",
                  "If they ask a question or send a voice note or file, DesGro tells them a counsellor will reply personally and notifies you: answer them yourself. If they reply **CALL**, you are notified to ring them. Once every detail is in you get **Details in — call now**.",
                  "The reminders stop as soon as the candidate replies, or when you reply on WhatsApp, log a call or change the stage. So if you reach them first, nothing more is sent.",
                  f.waChaseTargetStage
                    ? `No reply at all: ${waChaseSpan(f.waChaseGraceHours)} after the last reminder the lead moves to **${f.waChaseTargetStage}**, and its owner is notified.`
                    : "No reply at all: the lead stays where it is.",
                ],
              },
            ]
          : []),
        {
          kind: "steps",
          title: "Check nothing is left unanswered",
          items: [
            `${where("/crm/wa-replies")} lists every chat still waiting for your reply, longest wait first. Red means it has waited past the target.`,
            "Click **Reply** to open the chat in the Inbox and answer it. It leaves the list as soon as you send.",
            "**Template only** means 24 hours have passed since the candidate's last message: reply with a template.",
            "**Bot replied** lists chats where only an automated message (assignment intro, task reminder, re-marketing) went after the candidate's last message. Nobody has answered them yet: check what they asked.",
            "**Answered late** shows the messages you answered after the target, so you can see where you slipped.",
          ],
        },
        {
          kind: "warn",
          items: [
            "You can send text, templates and voice notes (the mic button, inside the window only). There is no button for sending files or images.",
            "**Read-only** means the chat belongs to another consultant's lead — only the assigned consultant or an admin can reply.",
            "No templates in the list means none are assigned to you yet. Ask an admin.",
          ],
        },
      ],
    },
    {
      id: "tasks",
      title: "Tasks and the next-step rule",
      group: "Your day",
      pages: ["/crm/tasks"],
      summary: "Every follow-up you owe is a task, and an active lead must always have a next one.",
      blocks: [
        {
          kind: "steps",
          title: "Add a task on a lead",
          items: [
            "Open the lead → **Tasks** tab.",
            `Pick the type: ${list([...TASK_TYPES], "or")}.`,
            "Set a **Due date** and **Priority**, add a note if it helps, and click **Add task**.",
          ],
        },
        {
          kind: "steps",
          title: "Work your task list",
          items: [
            `Open ${where("/crm/tasks")}. You land on your open tasks; the chips **Overdue**, **Due today** and **Re-inquiry** narrow it.`,
            "Click **Done** when a task is finished, or **Edit** to change its subject, due date, priority or assignee.",
            "A **Re-inquiry** task means the candidate enquired again — call them first. You also get a notification for it, whatever stage the lead is in.",
            "A call from your lead to the Voxbay line counts as a re-inquiry too, once a day at most, so several calls in a row raise one task.",
          ],
        },
        {
          kind: "warn",
          items: [
            `Completing the **last open task** on an active lead opens **Schedule the next step**: book the next task, then click **Complete & schedule**.${parked.length ? ` Leads in ${list(parked)} and` : ""} won or lost leads are exempt.`,
            "Pushing a task's due date later does **not** count as working the lead. Only real contact, notes, stage or status changes and completed tasks do.",
          ],
        },
        {
          kind: "text",
          text: "If automatic reminders are switched on for you, a task with a due date shows **If this isn’t done in time**: tick **WhatsApp** or **Email** and the candidate is messaged the morning after the due date if the task is still open. Completing the task cancels it.",
        },
      ],
    },
    {
      id: "daily-report",
      title: "Your Daily Report",
      group: "Your day",
      pages: ["/crm/report"],
      summary: `${where("/crm/report")} is your end-of-day report. It makes itself: at the cutoff (${WEEKDAY_CUTOFF}, ${SATURDAY_CUTOFF} on Saturdays) the CRM generates it from what you logged. There's nothing to submit.`,
      blocks: [
        {
          kind: "steps",
          items: [
            "The tiles show the day's numbers: leads touched, contacts logged, notes, tasks, new leads, enrolments, open tasks due and active CRM time. Until the cutoff they say **Live** and keep updating; at the cutoff they're frozen and the report shows **Generated**.",
            "Want to add context? Write **Remarks**, **Blockers / help needed** or **Plan for next day** and click **Save remarks**. All optional — they never change the numbers.",
          ],
        },
        {
          kind: "tips",
          items: [
            `You can add remarks for today and the ${days(BACKDATE_DAYS)} before it, until your manager reviews the report.`,
            "When your manager clicks **Mark reviewed**, their note shows on the report.",
            "No cutoff on Sundays and holidays, so no report is generated — those leads count on the next working day.",
          ],
        },
        { kind: "warn", items: ["Only what you logged in the CRM is counted. A call you didn't log isn't in your report."] },
      ],
    },
    {
      id: "handovers",
      title: "Create your handovers from marketing",
      group: "Your day",
      pages: ["/crm/handovers"],
      summary: `Leads marketing gives you outside DesGro — a YouTube comment, an Instagram message, your WhatsApp, a call, a walk-in, a referral — are **handovers**. They show on ${nav("/crm/my-day")} and in ${where("/crm/handovers")}, and each must be created in the CRM by the cutoff.`,
      blocks: [
        {
          kind: "steps",
          items: [
            "You get a notification when one is given to you.",
            "Click **Create lead**. The New lead form opens with the name, phone and source filled in; complete it and save. You land on the new lead — contact it like any other.",
            `Can't use it? Click **Reject** and pick a reason: ${HANDOVER_REJECT_REASONS.map((r) => `**${r.label}**`).join(", ")} (Other needs a note). Marketing is told and can send it back.`,
          ],
        },
        {
          kind: "table",
          head: ["Status", "Means"],
          rows: [
            ["Pending", "Waiting for you to create it."],
            ["Created", "You created the lead — the handover is linked to it."],
            ["Duplicate", "The number is already a lead in the CRM; it's linked to that lead."],
            ["Overdue", "Not created by the cutoff. You can still create or reject it, but it stays marked late."],
            ["Rejected", "You rejected it; marketing may reopen it."],
          ],
        },
        {
          kind: "tips",
          items: [
            "Created the lead from the Leads page instead? A lead with the same number links itself to the handover.",
            "A handover lead also counts on your day like any assigned lead — contact it by the cutoff too.",
          ],
        },
      ],
    },
    {
      id: "notifications",
      title: "Notifications",
      group: "Your day",
      pages: ["/crm/notifications"],
      summary: `${where("/crm/notifications")} is where the CRM tells you something changed. Its badge counts unread ones.`,
      blocks: [
        {
          kind: "table",
          head: ["Notification", "What to do"],
          rows: [
            [
              "New lead assigned to you / Lead reassigned to you",
              `The lead is yours now — contact it within ${alarmAfter}. It may come from a person, straight from a campaign or a whole lead source an admin routed to you, or from the Meta round-robin.`,
            ],
            ["Re-marketing lead replied", `The candidate answered a re-marketing message and is back in ${FU}. Call them.`],
            ["Automated reminder sent to your candidate", "A task reminder went out because the task was still open. Follow up and complete it."],
            [`N leads moved to ${CENTRAL}`, "Leads passed a time limit and were taken off you (only when the limits are switched on)."],
          ],
        },
        {
          kind: "tips",
          items: [
            "**Open ↗** takes you to the lead; **Mark read** clears it.",
            "Keep **Notify me when a lead is assigned to me** ticked under **Notification settings**.",
          ],
        },
        {
          kind: "tips",
          title: "Meta leads are shared out in turn",
          items: [
            "When the round-robin is on, new Meta leads are handed to the consultants in it one after another. Yours arrive already assigned, with a notification (**New lead assigned to you**, or **Lead reassigned to you** if it was someone else's); the timeline says **Meta round-robin**.",
            "Leads that come in overnight or on Sunday wait for you in the morning. Call them first.",
            "Going to be away? Ask your manager to pause you, so the next leads go to someone else.",
            "A lead isn't right for you? Ask your manager to reassign it.",
          ],
        },
      ],
    },

    // ── Working a lead ──────────────────────────────────────────────────────
    {
      id: "leads-list",
      title: "Find your leads",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary: `${where("/crm/leads")} lists every lead. As a BDE it opens on your own.`,
      blocks: [
        {
          kind: "steps",
          items: [
            `The chips **My leads**, **My new leads** and **All leads** switch the view. **My new leads** counts your leads still in ${NEW}.`,
            "Type a name, email or phone in **Search name, email, phone…** and press Enter. Phone search ignores spaces and dashes.",
            "Narrow it with the filters — each lets you tick several values: stage, source, service, qualification, consultant, **Any task**, **Any last update**, **Assigned**, **Created**, **Enrolled**, temperature, quality, status, country and age.",
            "In the source filter, **(Blank) — no source** finds leads that have no source set. Open one and set its source so it counts for the right channel.",
            "In the qualification filter, **(Blank) — no qualification** finds leads with no qualification set. Ask the candidate and fill it in.",
            "Click a candidate's name to open the lead. The icons at the end of a row email, WhatsApp, call or open it.",
          ],
        },
        {
          kind: "tips",
          title: "Build a chase list",
          items: [
            "**Any task → No open task** shows your leads with no next step booked.",
            "**Any last update → No update 11–20 days** (and the other ranges) shows leads going cold.",
            "**All statuses** finds every lead in, say, Details Sent and Not Responding, whatever its stage.",
            "**Export Excel** downloads exactly what you've filtered.",
          ],
        },
        {
          kind: "text",
          text: "Drag column headers to reorder them; **Reset columns** puts them back. **Assigned** and **Created** follow India time.",
        },
      ],
    },
    {
      id: "new-lead",
      title: "Add a new lead",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary: "For an enquiry that came straight to you — a call, a walk-in, a referral.",
      blocks: [
        {
          kind: "steps",
          items: [
            "On Leads, click **New lead**.",
            `Fill **Candidate name** (the only required field), phone and/or email, **Source**, **Service** and **Qualification**. If you pick **Others**, type the qualification (up to ${QUALIFICATION_OTHER_MAX} characters, e.g. MBA).`,
            `If the source is **Candidate Referral**, search for the candidate who sent them under **Referred by**. That candidate earns the ${rupees(REFERRAL_REWARD_AMOUNT)} referral reward if this lead enrols. Pick it now: it can't be added later.`,
            "Leave **Stage** and **Status** on **Default** unless you already know more. Set **Temperature** if you can judge it.",
            "Click **Create lead**. It is assigned to you.",
          ],
        },
        {
          kind: "warn",
          items: [
            "If the phone or email already belongs to a lead, **no new lead is created** — your enquiry is added to the existing lead as a re-inquiry and its owner gets a follow-up task. If your new lead doesn't show up, search the phone number.",
            `You can't create a lead straight into ${PIPE}, ${ENR} or Duplicate — those come from actions.`,
            `A lead created straight into ${CENTRAL} is left unassigned.`,
          ],
        },
      ],
    },
    {
      id: "lead-page",
      title: "The lead page",
      group: "Working a lead",
      pages: ["/crm/leads"],
      covers: ["/crm/leads/[id]"],
      summary: "Everything about one candidate, and every action you take on them.",
      blocks: [
        {
          kind: "table",
          head: ["Part", "What it's for"],
          rows: [
            ["Action bar", "**Email**, **WhatsApp**, **Call** — shown on your own leads only."],
            ["Stage bar", "The working stages. Click one to move the lead."],
            ["Status band", "One-click status pills; **More** shows every status."],
            ["Lead quality band", "Rate the enquiry."],
            ["Summary", "Contact details. The pencil edits them — and is where you close a lead to a lost stage."],
            ["Timeline", "Every call, message, note and change. Add notes here."],
            ["Deal", "**Set deal**, **Enroll**, **Reopen for another service**."],
            ["Consultant / Lead detail", "Who owns the lead and since when; source, service, qualification, linked candidate, and **Referred by** (with the referral reward) for a referred lead."],
            ["Referral link", "The candidate's own link to share, the leads it has brought in, and their referral rewards."],
            [
              "Tabs",
              "**Tasks**, **WhatsApp** (company-number chat), **Instagram** / **Messenger** (only for leads from an Instagram DM or a Facebook Messenger message — click **Open in Inbox** to reply).",
            ],
          ],
        },
        {
          kind: "tips",
          items: [
            "If the candidate has other records, a banner lists them with **Latest notes on those records**. Read it before you call — someone may already have spoken to them.",
            "On a lead from a Meta form, **Qualification** is filled from the candidate's own answer on the form. Confirm it on the call — candidates sometimes tick the wrong one.",
          ],
        },
        { kind: "warn", items: ["On a lead that isn't yours, everything is read-only."] },
      ],
    },
    {
      id: "referral-links",
      title: "Referral links",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary:
        "Every lead can have a personal link to share with friends and in WhatsApp groups. Everyone new who registers through it becomes a lead filed under that candidate.",
      blocks: [
        {
          kind: "steps",
          title: "Give a candidate their link",
          items: [
            "Open the candidate's lead. In the **Referral link** card, click **Get referral link**. You only do this once; after that the link stays on the card.",
            "Click **WhatsApp** to open a chat with the candidate with the message ready. Or use **Copy link** or **Copy message** and paste it anywhere.",
            "Ask the candidate to share it with friends and in their groups.",
          ],
        },
        {
          kind: "table",
          title: "When someone fills in the form",
          head: ["Who", "What happens"],
          rows: [
            [
              "Someone new",
              `A new lead with source **${REFERRAL_LINK_SOURCE_LABEL}**, unassigned for the Marketing Admin to hand out. Its Lead detail shows **Referred by** and the candidate's name.`,
            ],
            ["Someone already in the CRM", "No new lead and no credit. Their existing lead gets a re-inquiry, as from any other channel."],
            ["The candidate's own number or email", "Nothing happens."],
          ],
        },
        {
          kind: "table",
          title: "The referral reward",
          head: ["When", "What happens"],
          rows: [
            ["A referred lead enrols", `The candidate who referred them is owed ${rupees(REFERRAL_REWARD_AMOUNT)}. It shows as **due** on both leads.`],
            ["Finance pays the candidate", "It shows as **paid**. Finance pays it from **Referral Rewards**; you don't."],
            ["The enrollment is undone before payment", "The reward is cancelled."],
          ],
        },
        {
          kind: "tips",
          items: [
            "The card counts **Visits**, **Leads**, **Enrolled** and **In CRM** (people already in the CRM, not credited), and lists the leads the link brought in.",
            "A referral typed in by hand earns the same reward: pick the candidate under **Referred by** when you create a **Candidate Referral** lead.",
            "Anyone who can open a lead can copy its link. It doesn't have to be your lead.",
            "WhatsApp's link preview doesn't count as a visit. Only people opening the page do.",
          ],
        },
        {
          kind: "warn",
          items: [
            `**${REFERRAL_LINK_SOURCE_LABEL}** is not **Candidate Referral**. Candidate Referral is a referral someone types in by hand.`,
            "Whoever assigns leads can **Switch off this link**. The form still takes enquiries, but new leads from it aren't credited to the candidate.",
            "**Referred by** is set only when a lead is created. A lead that was already in the CRM is never counted as a referral and can't be given one later.",
            "Whoever assigns leads can **Change** or remove a wrong **Referred by**, never once its reward is paid.",
          ],
        },
      ],
    },
    {
      id: "log-call",
      title: "Log a call in one step",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary: "One save logs the call, updates the status and books your next follow-up.",
      blocks: [
        {
          kind: "steps",
          items: [
            "On the lead, click **Call**. The **Log call** sheet opens; tap **Call {number}** to dial.",
            `Pick the **Outcome**: ${list(Object.values(CALL_OUTCOME_LABEL), "or")}.`,
            "Choose **Status after this call**, or keep the current one.",
            "Under **Next follow-up**, **Book it now** is already ticked: pick **Later today**, **Tomorrow**, **In 3 days** or **Next week**, and adjust the subject.",
            "Add **Minutes** and a **Note**, then click **Log call**.",
          ],
        },
        {
          kind: "tips",
          items: [
            `${outcome("connected")} on a lead in ${NEW} moves it to ${FU} for you.`,
            `Not reached? Pick ${outcome("no_answer")} or ${outcome("busy")} — the follow-up switches to **Later today**. An unanswered call still counts as contact.`,
            "Log every attempt. Your response time and Daily Report are built from them.",
            "Calls you make or take on Voxbay appear on the lead's **Timeline** by themselves: incoming or outgoing, the result, the length, and **Play recording** when there is one. That entry is only the phone record. It doesn't count as a logged call, so still use **Log call** to record the outcome.",
            "When a number the CRM has never seen phones the Voxbay line, a new lead is created by itself, with source **Voxbay** and named with the caller's name or number. If you answered, it's assigned to you: add the candidate's name and log the call. A missed call's lead stays unassigned until someone answers that number or a manager assigns it.",
          ],
        },
        {
          kind: "warn",
          items: ["If the lead's quality rating is overdue and the call would move the stage, the call isn't saved and the rating box opens. Rate the lead, then log the call again."],
        },
      ],
    },
    {
      id: "contact",
      title: "Email, WhatsApp and notes",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary: "Message the candidate and keep notes, all from the lead.",
      blocks: [
        {
          kind: "steps",
          items: [
            "**Email** opens **Email lead**: pick a **Template** (the candidate's details are filled in), check the subject and body, and click **Send email**. If the button says **Open email**, it opens your own mail app instead.",
            "**WhatsApp** in the action bar opens your own WhatsApp (wa.me) with a template. To write from the company number, use the lead's **WhatsApp** tab or the Inbox.",
            "On the **WhatsApp** tab, reply while the window is open, or choose a template and **Start conversation**.",
            "Notes: type in **Enter a note…** on the Timeline and click **Add note**.",
          ],
        },
        {
          kind: "tips",
          items: [
            "Write notes for whoever picks the lead up next: what the candidate said, what you promised, what happens next.",
            "You can edit any note on your lead, but only delete notes you wrote.",
          ],
        },
      ],
    },
    {
      id: "stage-status",
      title: "Move the stage and set the status",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary: "Stage = where the lead is in the pipeline. Status = where the conversation stands. Update both after every real conversation.",
      blocks: [
        {
          kind: "steps",
          title: "Move the stage",
          items: [
            "Click a stage on the stage bar.",
            lost.length
              ? `To close a lead as lost (${list(lost, "or")}), open **Summary** → pencil → **Stage**.`
              : "To close a lead as lost, open **Summary** → pencil → **Stage**.",
          ],
        },
        {
          kind: "steps",
          title: "Set the status",
          items: ["Click a pill on the **Status** band, or **More** for every status, grouped.", "Changing the status restarts its day count."],
        },
        {
          kind: "table",
          title: "Stages that do something extra",
          head: ["Stage", "What happens"],
          rows: [
            [PIPE, "Only reached by saving a deal (**Set deal**)."],
            [ENR, "Only reached by **Enroll**. The stage is locked afterwards."],
            [RM, "The lead starts receiving the re-marketing message series (when it is switched on)."],
            [CENTRAL, "The lead is taken off you and goes to the central pool."],
            ...(lost.length ? [[lost.map(b).join(" / "), "Closed as lost; its forecast deal is marked lost."]] : []),
          ],
        },
        {
          kind: "warn",
          items: [
            "Closing a lead (any won or lost stage except Duplicate) asks for its quality rating in the same step.",
            "**Someone else changed this lead's stage just now** means two people edited at once — reload and try again.",
          ],
        },
      ],
    },
    {
      id: "quality",
      title: "Rate lead quality",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary: `Tell marketing whether each enquiry was genuine. Rating is mandatory ${days(QUALITY_DUE_AFTER_DAYS)} after the lead comes in (or is assigned to you, if that's later).`,
      blocks: [
        { kind: "table", head: ["Rating", "Use it when"], rows: LEAD_QUALITIES.map((q) => [q.label, q.hint]) },
        {
          kind: "steps",
          items: [
            "On the lead, click a pill on the **Lead quality** band.",
            "For **Poor** or **Junk**, pick a **Reason**. Add a note if marketing should know something.",
            "Click **Save rating**. You can change it later.",
          ],
        },
        ...(f.qualityReasons.length ? [{ kind: "text" as const, text: `Reasons to choose from: ${f.qualityReasons.join(" · ")}.` }] : []),
        {
          kind: "warn",
          items: [
            `Once a rating is overdue, that lead's stage changes, task completion, the Connected-call stage move and **Enroll** are blocked until you rate it. A pop-up lists your overdue ratings every ${minutes(QUALITY_REMIND_EVERY_MINUTES)}.`,
          ],
        },
        { kind: "tips", items: ["Rate as soon as you know — usually right after the first real conversation."] },
      ],
    },
    {
      id: "deal-enroll",
      title: "Set a deal and enroll",
      group: "Working a lead",
      pages: ["/crm/leads"],
      summary: "When the candidate is serious, set a deal. When they pay, enroll them.",
      blocks: [
        {
          kind: "steps",
          title: "Set a deal",
          items: [
            "On the **Deal** card, click **Set deal**.",
            "Fill **Service**, **Expected value (₹)** and **Expected close date** (and **Deal owner (L2 BDE)** if asked).",
            `Click **Save deal**. The lead moves to ${PIPE} and the card shows **In forecast**.`,
          ],
        },
        {
          kind: "steps",
          title: "Enroll",
          items: [
            "Click **Enroll** on the Deal card. A short sheet opens.",
            "**Who and what**: the service, the **Name as on the passport** (exactly as printed: it goes on the invoice), the total the candidate pays with GST, and the country and state they live in. The sheet shows which existing candidate it will link to: if it says **same name only**, check it is the same person. Rate quality if asked.",
            `**First payment**: the amount, the **Date the money landed**, the account it went into (${ENROLL_BANKS.join(", ")} or Other), the **UTR** from the payment screenshot, and who paid. The date is the enrollment date and decides which month it counts in. It can't be in the future. You can date it back to the 1st of this month, or into last month until the ${ordinal(ENROLL_PREVIOUS_MONTH_OPEN_UNTIL_DAY)}.`,
            "**Balance plan**: click **1**, **2** or **3 instalments** to split the balance evenly, then change any date or amount.",
            "Check the summary and click **Confirm and enroll**. An operations project starts if the service has one.",
          ],
        },
        {
          kind: "steps",
          title: "Finance checks the payment",
          items: [
            `Until Finance has checked the payment against the bank, the Deal card shows **Enrolled · ${ENROLLMENT_STATUS_LABEL.pending}**. You can still **Edit details**.`,
            `If Finance sends it back, the card shows **${ENROLLMENT_STATUS_LABEL.sent_back}** with Finance's note, and you get a notification. Click **Fix and send again**.`,
            "If Finance corrects something itself, you get a notification saying what changed.",
            `Once Finance approves it, the card shows **${ENROLLMENT_STATUS_LABEL.verified}**: the payment is in the books, the balance plan is the candidate's instalment plan, and the invoice is usually issued with it.`,
          ],
        },
        {
          kind: "steps",
          title: "A second service for an enrolled candidate",
          items: [
            `On the enrolled lead, click **Reopen for another service**, pick the new service and click **Reopen for follow-up**. A new lead in ${FU} is created for you, with a follow-up task due in 2 days.`,
          ],
        },
        {
          kind: "steps",
          title: "Payments and invoices",
          items: [
            "On an enrolled lead, open the **Transactions** tab: the package, the instalment plan, every payment Finance has approved, and payments still waiting for Finance.",
            "When Finance issues the GST invoice for a payment into Axis, HDFC or Wio, its number appears beside the payment. Click it to download the PDF for the candidate.",
          ],
        },
        {
          kind: "warn",
          items: [
            "The lead's **Source** must be set before you can set a deal or enroll.",
            `No money, no enrollment: the first payment must be at least ${rupees(MIN_FIRST_PAYMENT)}. Below that, your sales head must approve it on the lead before Finance can verify it.`,
            `If Finance finds no money, the card shows **${ENROLLMENT_STATUS_LABEL.not_received}** and your sales head decides whether to un-enroll. If the candidate did pay, fix the UTR, date or account and send it again.`,
            "Enrolled by mistake? You can't undo it yourself — ask an admin or supervisor to **Un-enroll** it.",
            "Need an older enrollment date? Ask an admin or your sales head to enroll the candidate.",
          ],
        },
      ],
    },

    // ── Rules and alerts ────────────────────────────────────────────────────
    {
      id: "alarms",
      title: "Pop-up alarms",
      group: "Rules and alerts",
      pages: [],
      summary: "Two pop-ups follow you around DesGro until the work is done. They can't be switched off — only snoozed.",
      blocks: [
        {
          kind: "table",
          head: ["Pop-up", "When it appears", "What clears it"],
          rows: [
            [
              "N leads not contacted yet (red)",
              `A ${NEW} lead assigned to you over ${alarmAfter} ago with no call, WhatsApp or email logged. Repeats every ${minutes(UNCONTACTED_REMIND_EVERY_MINUTES)}.`,
              `Contact the candidate and log it, or move the lead out of ${NEW}.`,
            ],
            [
              "N leads need a quality rating",
              `Leads past the ${days(QUALITY_DUE_AFTER_DAYS)} rating deadline. Repeats every ${minutes(QUALITY_REMIND_EVERY_MINUTES)}.`,
              "Rate each one — you can do it right in the pop-up.",
            ],
          ],
        },
        {
          kind: "tips",
          items: [
            `**Remind me in ${UNCONTACTED_REMIND_EVERY_MINUTES} min** only snoozes the alarm.`,
            "Reassigning a lead restarts its clock for the new owner.",
            "The chime plays only after you've clicked or typed on the page once.",
          ],
        },
      ],
    },
    {
      id: "lead-check",
      title: "Lead Check: candidates rate your first contact",
      group: "Rules and alerts",
      pages: ["/crm/lead-check"],
      summary: `About a day after a lead is assigned to you, DESMA's WhatsApp asks the candidate whether you have contacted them. ${where("/crm/lead-check")} shows what they answered.`,
      blocks: [
        {
          kind: "table",
          head: ["Button the candidate taps", "What happens"],
          rows: [
            ["Satisfied", "Counted toward your satisfaction score. Nothing else to do."],
            ["Need more info", "You get a notification. Call them back with the details, then click **Mark handled**."],
            [
              "Not contacted",
              "You, the Marketing Admin and the admins get a notification, and a **Call now** task due in an hour is added to the lead. Call right away, log the call, then click **Mark handled**.",
            ],
          ],
        },
        {
          kind: "steps",
          title: "Follow up an answer",
          items: [
            `Open ${where("/crm/lead-check")}. **Needs action** lists your candidates who answered **Not contacted** or **Need more info**, the most urgent first.`,
            "Click the name to open the lead, or **Open chat** to answer on WhatsApp.",
            "Once you've called them, click **Mark handled** so it leaves the list.",
          ],
        },
        {
          kind: "tips",
          items: [
            "It runs for **L2** consultants only, once the Marketing Admin has turned it on for them, and so does the automatic WhatsApp intro when a lead is assigned. L1 and inactive consultants are never included.",
            "You see only your own candidates, next to the team's numbers. Admins and the Marketing Admin see every consultant.",
            "**CRM says contacted** means the candidate answered Not contacted, but a call, WhatsApp or email was logged on the lead before that. Check that you reached the right number.",
            "The best way to score well: contact every new lead the same day, and log every call.",
          ],
        },
        {
          kind: "warn",
          items: ["The message goes only to leads that are still open and still with you. A reassigned lead is asked again about its new consultant."],
        },
      ],
    },
    {
      id: "attention",
      title: "What gets a lead flagged",
      group: "Rules and alerts",
      pages: ["/crm/team/queue"],
      showIf: ["/crm/team"],
      summary: "Your manager sees these flags on every consultant. Keep yours at zero.",
      blocks: [
        {
          kind: "table",
          head: ["Flag", "A lead gets it when"],
          rows: [
            [
              "SLA breach",
              timed.length
                ? `It's untouched longer than its stage allows: ${timed.map((s) => `${s.label} ${days(s.slaDays!)}`).join(", ")}.`
                : "It's untouched longer than its stage allows.",
            ],
            ["Abandoned", `It's untouched for more than ${days(f.abandonedDays)}, in any stage.`],
            ["No next step", "It has no open task."],
            ["Stuck", `Its stage hasn't changed for more than ${days(f.stuckDays)}.`],
            ["First-response gap", `It had no first contact within ${f.firstResponseHours} hours of being assigned.`],
            ["Re-inquiry follow-up", "The candidate enquired again and the re-inquiry task is still open."],
            ["Quality overdue", `It's unrated ${days(QUALITY_DUE_AFTER_DAYS)} after coming in.`],
          ],
        },
        {
          kind: "text",
          text: "Working a lead means: a call, email or WhatsApp you send, a note, a stage or status change, a completed task, an enrolment. These do **not** count: editing details, pushing a task's date, reassigning, automated or bulk messages.",
        },
        {
          kind: "tips",
          items: [
            `An open task due within the next ${days(f.upcomingTaskDays)} keeps a lead clear of **SLA breach** and **Stuck** (not of **Abandoned**). Always book the next step.`,
            ...(parked.length ? [`Parked stages (${list(parked)}) are never flagged.`] : []),
            ...(paced.length
              ? [`Waiting stages (${list(paced)}) are judged by your next task's date: clear while it's in the future, **Stuck** as soon as it passes.`]
              : []),
          ],
        },
        {
          kind: "text",
          text: `See your own list on ${nav("/crm/team")} → **View all →**, which opens the **Follow-up queue** (**My leads needing attention**).`,
        },
      ],
    },
    {
      id: "time-limits",
      title: "Lead time limits",
      group: "Rules and alerts",
      pages: [],
      covers: ["/crm/lifecycle"],
      summary: "A lead can't sit with one consultant forever. Past these limits it goes to the central pool.",
      blocks: [
        {
          kind: "table",
          head: ["Stage", "Limit", "Right now"],
          rows: [
            [
              FU,
              `After ${days(f.followUpCapDays)} in ${FU} the lead moves to ${CENTRAL}. From day ${f.followUpReviewDays} a supervisor reviews it and can grant an extension.`,
              f.followUpCapOn ? "**On**" : "Off",
            ],
            [RM, `After ${days(f.remarketingCapDays)} in ${RM} the lead moves to ${CENTRAL}.`, f.remarketingCapOn ? "**On**" : "Off"],
          ],
        },
        ...(f.remarketingRuleOn
          ? [
              {
                kind: "steps" as const,
                title: `Before you can move a lead to ${RM}`,
                items: [
                  `It has been with you for ${days(REMARKETING_MIN_DAYS)}.`,
                  `You contacted the candidate on ${REMARKETING_MIN_ATTEMPT_DAYS} different days, with a call on at least ${REMARKETING_MIN_CALL_DAYS} of them. Several contacts in one day count once. Two of the days must come after the first week, at least ${REMARKETING_LATE_GAP_DAYS} days apart.`,
                  `Follow the dates the lead page suggests under **Touch points**: day 1, 2, 4 and 7, then the Saturday after, then a week later. A missed day can be made up on another day.`,
                  `Log every call with **Log call**. A WhatsApp, Instagram or Messenger message sent from the Inbox counts, and so does an email sent from the CRM; opening a WhatsApp chat, a wrong number and an agreement email don't.`,
                  `Leads assigned to you before this rule started need ${REMARKETING_LIGHT_ATTEMPT_DAYS} different days instead of ${REMARKETING_MIN_ATTEMPT_DAYS}.`,
                  "You give the reason when the CRM asks. It is saved as a note on the lead.",
                ],
              },
              {
                kind: "text" as const,
                text: `The same applies to ${CENTRAL}. If the candidate refused, isn't eligible or the number is wrong, don't wait: close the lead with the right stage.`,
              },
            ]
          : []),
        {
          kind: "text",
          text: "When a lead is moved you lose it, its tasks and its WhatsApp chat, and you get a notification. A lead that comes back from the central pool always goes to a **different** consultant.",
        },
        {
          kind: "text",
          text:
            f.remarketingOn && f.remarketingOffsets.length
              ? `While a lead is in ${RM} it is sent ${f.remarketingOffsets.length} WhatsApp messages, on days ${f.remarketingOffsets.join(", ")} after it entered the stage. If the candidate replies, the lead comes back to ${FU} and you're notified.`
              : `The automatic re-marketing messages for ${RM} leads are switched off right now.`,
        },
        ...(f.revivedFromLost.length
          ? [
              {
                kind: "text" as const,
                text: `A lead closed as ${list(f.revivedFromLost, "or")} that enquires again is revived to ${RM}, with a high-priority re-inquiry task for its owner.`,
              },
            ]
          : []),
      ],
    },

    // ── Reports ─────────────────────────────────────────────────────────────
    {
      id: "dashboard",
      title: "Your Dashboard and L2 Scorecard",
      group: "Reports",
      pages: ["/crm/team", "/crm/team/scorecard-guide"],
      summary: `${where("/crm/team")} shows your numbers for any period and how you score.`,
      blocks: [
        {
          kind: "steps",
          items: [
            "It opens on this month; change the period with the date filter.",
            "The top tiles: new leads, leads assigned, contacts logged, tasks completed (and % on time).",
            "The attention strip counts your flagged leads — click through and clear them.",
            "**L2 Scorecard**: every L2 consultant's score out of 100. **Why this score →** shows what pulled yours down.",
            "**Best Performer** (pick a single month) ranks the team on enrolments against target, scorecard and conversion.",
          ],
        },
        {
          kind: "table",
          title: "How the L2 Scorecard adds up",
          head: ["Part", "Points", "Full marks when"],
          rows: [
            ["Conversion", String(SCORE_WEIGHTS.conversion), `${CONVERSION_TARGET_PCT}% or more of your assigned leads enrol`],
            ["Pipeline hygiene", String(SCORE_WEIGHTS.hygiene), "None of your leads is flagged"],
            ["Responsiveness", String(SCORE_WEIGHTS.responsiveness), `First contact within ${FIRST_RESPONSE_FAST_HOURS} hours (zero at ${RESPONSE_SLA_HOURS}+ hours)`],
            ["Task discipline", String(SCORE_WEIGHTS.discipline), "Every task completed on time"],
          ],
        },
        {
          kind: "text",
          text: `Bands: ${SCORE_BANDS.map((band, i) => (i === 0 ? `${band.label} ${band.min}+` : band.min === 0 ? `${band.label} below ${SCORE_BANDS[i - 1].min}` : `${band.label} ${band.min}–${SCORE_BANDS[i - 1].min - 1}`)).join(" · ")}. Only L2 consultants are scored.`,
        },
        { kind: "tips", items: ["**How is this score calculated?** on the Dashboard opens the full scorecard guide."] },
      ],
    },
    {
      id: "campaign-reports",
      title: "Campaign reports",
      group: "Reports",
      pages: ["/crm/broadcasts/report", "/crm/deliveries", "/crm/remarketing"],
      summary: "Follow up the marketing messages that went to your leads.",
      blocks: [
        {
          kind: "table",
          head: ["Report", "Use it to"],
          rows: (
            [
              ["/crm/broadcasts/report", "See who replied to a WhatsApp campaign on your leads. Work the **Needs reply** tab: click **Reply** on each. Target: every reply answered."],
              ["/crm/deliveries", "See re-marketing messages that didn't reach the lead (bad number, too many messages). Fix the number on the lead."],
              ["/crm/remarketing", "See each re-marketing series on your leads: what went out, what's due next, who replied."],
            ] as const
          )
            .filter(([href]) => canSee(href))
            .map(([href, use]) => [nav(href), use]),
        },
        {
          kind: "tips",
          items: ["A reply counts as answered once you send a WhatsApp or log a call after the candidate's latest message. Automated messages don't count."],
        },
      ],
    },
    {
      id: "partner-enrollments",
      title: "Partner Enrollments",
      group: "Reports",
      pages: ["/crm/partner-enrollments"],
      summary: `${where("/crm/partner-enrollments")} records course fees and installments for partner programmes.`,
      blocks: [
        {
          kind: "steps",
          items: [
            "Click **New enrollment**.",
            "Pick the **Program** and **Partner**, link the CRM lead, and fill the candidate, installment plan, intake month, course name, **Total course fee (AUD)** and the first installment.",
            "Open an enrollment to see the course fee, what's paid and the balance. Tick **Still paying only** to list who still owes.",
          ],
        },
        { kind: "warn", items: ["Details can't change once an installment is recorded — ask Finance."] },
      ],
    },

    // ── Extra permissions ───────────────────────────────────────────────────
    {
      id: "extra-permissions",
      title: "If your role has extra permissions",
      group: "Extra permissions",
      pages: [],
      covers: Object.keys(PERMISSION_HELP),
      showIf: Object.keys(PERMISSION_HELP),
      summary: "Some roles get extra rights in the CRM. If yours does, this is what each one means.",
      blocks: [
        {
          kind: "table",
          head: ["Permission", "What you can do"],
          rows: Object.entries(PERMISSION_HELP).map(([href, help]) => [PERMISSION.get(href)?.label ?? href, help]),
        },
      ],
    },
  ];

  if (sidebarTable.kind === "table") {
    sidebarTable.rows = sidebarPages.map((p) => [
      b(p.label),
      p.group ?? "",
      sections.find((s) => s.pages.includes(p.href) || s.covers?.includes(p.href))?.title ?? "",
    ]);
  }
  return sections;
}

/** Sections this viewer can use: any of its `showIf` (default `pages`) is visible, or it's general. */
export function visibleSections(sections: GuideSection[], canSee: (href: string) => boolean): GuideSection[] {
  return sections.filter((s) => {
    const gate = s.showIf ?? s.pages;
    return gate.length === 0 || gate.some(canSee);
  });
}

/** The change log, newest first, limited to sections in view. */
export function changesFor(sections: GuideSection[], all: GuideChange[] = CRM_GUIDE_CHANGES): GuideChange[] {
  const ids = new Set(sections.map((s) => s.id));
  return all.filter((c) => ids.has(c.section)).sort((a, z) => z.date.localeCompare(a.date));
}

export function sectionUpdatedOn(id: string, changes: GuideChange[]): string | null {
  return changes.reduce<string | null>((acc, c) => (c.section === id && (!acc || c.date > acc) ? c.date : acc), null);
}

export function guideLastUpdated(changes: GuideChange[]): string | null {
  return changes.reduce<string | null>((acc, c) => (!acc || c.date > acc ? c.date : acc), null);
}

/** Every CRM href the guide documents. */
export function guideCoverage(sections: GuideSection[]): Set<string> {
  return new Set(sections.flatMap((s) => [...s.pages, ...(s.covers ?? [])]));
}

// ── Knowledge check ──────────────────────────────────────────────────────────

export type GuideQuizQuestion = {
  /** Stable id — keeps a question's row (and its history) across rewordings. */
  key: string;
  prompt: string;
  options: string[];
  correct: number[];
  explanation: string;
};

/** Stable pseudo-random order per question, so the right answer isn't always A. */
function arrange(key: string, right: string[], wrong: string[]): { options: string[]; correct: number[] } {
  const all = [...right.map((t) => ({ t, ok: true })), ...wrong.filter((w) => !right.includes(w)).map((t) => ({ t, ok: false }))];
  let h = 2166136261;
  for (const ch of key) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const order = all
    .map((o, i) => ({ o, w: (Math.imul(h ^ (i + 1), 2654435761) >>> 0) % 1000 }))
    .sort((x, y) => x.w - y.w)
    .map((x) => x.o);
  return { options: order.map((o) => o.t), correct: order.flatMap((o, i) => (o.ok ? [i] : [])) };
}

/**
 * The guide's quiz. Synced into the CRM_GUIDE_MODULE_ID training module by
 * syncCrmGuideQuiz, so it changes with the facts it quotes.
 */
export function crmGuideQuiz(f: GuideFacts): GuideQuizQuestion[] {
  const label = (code: string, fallback: string) => f.stages.find((s) => s.code === code)?.label ?? fallback;
  const NEW = label("not_yet_started", "New");
  const FU = label("follow_up", "Follow-Up");
  const PIPE = label("pipeline", "Pipeline");
  const parked = f.stages.filter((s) => s.parked).map((s) => s.label);
  const alarmAfter = minutes(UNCONTACTED_AFTER_MINUTES);
  const scoreParts = [
    { name: "Conversion", pts: SCORE_WEIGHTS.conversion },
    { name: "Pipeline hygiene", pts: SCORE_WEIGHTS.hygiene },
    { name: "Responsiveness", pts: SCORE_WEIGHTS.responsiveness },
    { name: "Task discipline", pts: SCORE_WEIGHTS.discipline },
  ];
  const top = scoreParts.reduce((a, z) => (z.pts > a.pts ? z : a));

  const q = (key: string, prompt: string, right: string[], wrong: string[], explanation: string): GuideQuizQuestion => ({
    key,
    prompt,
    explanation,
    ...arrange(key, right, wrong),
  });

  return [
    q(
      "stage-vs-status",
      "What is the difference between a lead's Stage and its Status?",
      ["Stage is where the lead is in the pipeline; Status is where the conversation stands"],
      ["They are the same thing with two names", "Stage is set by marketing; Status is set by Finance", "Status is only used after the lead is enrolled"],
      "A lead has both. The Status cuts across every stage — e.g. Details Sent and Not Responding can happen in Qualify or Follow-Up.",
    ),
    q(
      "voxbay-call-entry",
      "A call you made on Voxbay already shows on the lead's Timeline. What else do you need to do?",
      ["Log the call with Log call, so the outcome and your follow-up are recorded"],
      ["Nothing — the Voxbay entry counts as a logged call", "Delete the Voxbay entry and log it again", "Ask an admin to approve the Voxbay entry"],
      "The Voxbay entry is the phone system's record. It doesn't count towards your response time or Daily Report — Log call does, and it books your next follow-up.",
    ),
    q(
      "uncontacted-alarm",
      "A new lead is assigned to you. If you don't call, WhatsApp or email them, when does the red “not contacted yet” pop-up start?",
      [`${alarmAfter} after it was assigned`],
      ["Straight away", "After 24 hours", "Never — it only shows on My Day"],
      `The alarm lists ${NEW} leads assigned to you over ${alarmAfter} ago with no contact logged, and repeats every ${minutes(UNCONTACTED_REMIND_EVERY_MINUTES)}.`,
    ),
    q(
      "alarm-clears",
      "Which of these take a lead off the “not contacted yet” pop-up? (Tick all that apply.)",
      ["Logging a call, WhatsApp or email to the candidate", `Moving the lead out of ${NEW}`],
      [`Clicking “Remind me in ${UNCONTACTED_REMIND_EVERY_MINUTES} min”`, "Opening the lead page"],
      "Snoozing only hides the pop-up for a while. Real contact, or a stage move, clears the lead.",
    ),
    q(
      "quality-overdue",
      `A lead came in more than ${days(QUALITY_DUE_AFTER_DAYS)} ago and you haven't rated its quality. What happens?`,
      ["Its stage changes and task completion are blocked until you rate it"],
      ["Nothing — the rating is optional", "The lead is reassigned to another BDE", "The lead is closed automatically"],
      `Rating is mandatory ${days(QUALITY_DUE_AFTER_DAYS)} after the lead comes in. Until then you can rate it any time.`,
    ),
    q(
      "poor-junk-reason",
      "You rate a lead Poor or Junk. What else must you give?",
      ["A reason from the list"],
      ["A manager's approval", "The candidate's documents", "Nothing else"],
      "Marketing uses the reasons to fix campaigns, so Poor and Junk always need one.",
    ),
    q(
      "last-task",
      "You mark the last open task done on an active lead. What does the CRM do?",
      ["Asks you to book the next follow-up before it completes the task"],
      ["Closes the lead as lost", "Completes it and leaves the lead with no task", "Sends it to a supervisor for approval"],
      `An active lead must always have a next step.${parked.length ? ` Leads in ${parked.join(", ")} and` : ""} won or lost leads are exempt.`,
    ),
    q(
      "connected-new",
      `You log a call with outcome “Connected” on a lead in ${NEW}. What happens to its stage?`,
      [`It moves to ${FU}`],
      ["It stays where it is", `It moves to ${PIPE}`, "The lead is enrolled"],
      "Log call does it in one save: the call, the status, the next follow-up and this stage move.",
    ),
    q(
      "wa-window",
      "The candidate's last WhatsApp message was more than 24 hours ago. What can you send from the Inbox?",
      ["Only an approved template"],
      ["Any free-text message", "Nothing — the chat is closed for good", "Only a photo"],
      "WhatsApp allows free text for 24 hours after the candidate's last message. After that, start again with a template.",
    ),
    q(
      "wa-reply-counts",
      "A candidate messages on WhatsApp. What counts as answering them on the Reply Tracker?",
      ["You send them a WhatsApp reply"],
      ["You open the chat and read it", "An automated reminder goes out to them", "You close the conversation without replying"],
      "Only a reply a person sends counts as an answer. An automated message moves the chat to **Bot replied**, still unanswered. Closing a chat hides it, but the tracker counts it as closed without a reply.",
    ),
    q(
      "pipeline-how",
      `How does a lead get to the ${PIPE} stage?`,
      ["By saving a deal with “Set deal” on the lead's Deal card"],
      ["By clicking it on the stage bar", "Marketing moves it there", "Automatically after three calls"],
      `${PIPE} means there is a deal in the forecast, so only Set deal puts a lead there.`,
    ),
    q(
      "duplicate-create",
      "You add a new lead but it doesn't appear in your list. What is the most likely reason?",
      ["Its phone or email matched an existing lead, so the CRM added your enquiry to that lead instead"],
      ["New leads only appear the next day", "Leads without a source are deleted", "It went to Finance for approval"],
      "Search the phone number to find the existing lead. Its owner gets a re-inquiry task.",
    ),
    q(
      "enroll-revenue",
      "After you enroll a candidate, who approves the revenue?",
      ["Finance checks the first payment against the bank and approves it"],
      ["You approve it on the Deal card", "The candidate confirms it", "Nobody — it's approved automatically"],
      `Enroll sends Finance your enrollment to verify. Until Finance approves it the lead shows **${ENROLLMENT_STATUS_LABEL.pending}**; you don't approve revenue yourself.`,
    ),
    q(
      "second-service",
      "An enrolled candidate now wants a second service. What do you do?",
      ["Use “Reopen for another service” on the Deal card"],
      ["Create a new lead by hand", "Change the service on the enrolled lead", "Un-enroll the lead and enroll it again"],
      `Reopening creates a new lead in ${FU} for the new service and keeps the original enrolment untouched.`,
    ),
    q(
      "wrong-enroll",
      "You enrolled a lead by mistake. What do you do?",
      ["Ask an admin or supervisor to Un-enroll it"],
      ["Move it back on the stage bar", "Delete the lead", "Leave it — Finance will fix it"],
      "Un-enroll also withdraws the enrollment from Finance and reverses the operations project, so only admins and supervisors have it.",
    ),
    q(
      "touch-clock",
      "Which of these count as working a lead (they reset its “last touched” clock)? (Tick all that apply.)",
      ["A call you log", "A note you add", "A stage or status change"],
      ["Pushing a task's due date later", "An automated or bulk message"],
      "Only real work counts. Moving a date or an automated message doesn't.",
    ),
    ...(parked.length
      ? [
          q(
            "parked",
            `Your lead is in ${parked[0]}. Why does it never show as an SLA breach or Stuck?`,
            ["It's a parked stage: those leads are nurtured centrally and never flagged"],
            ["Because its temperature is Hot", "Because it's enrolled", "Because it has a note"],
            `Parked stages (${parked.join(", ")}) rest on their own schedule and need no next task.`,
          ),
        ]
      : []),
    q(
      "scorecard",
      "Which part of the L2 Scorecard carries the most points?",
      [`${top.name} (${top.pts} points)`],
      scoreParts.filter((p) => p !== top).map((p) => `${p.name} (${p.pts} points)`),
      `The scorecard is ${scoreParts.map((p) => `${p.name} ${p.pts}`).join(", ")} — out of 100.`,
    ),
    q(
      "contacted-rule",
      "For the daily lead report, which of these count as contacting a lead assigned to you? (Tick all that apply.)",
      ["A call you log with a note", "A WhatsApp plus a stage or Status change"],
      ["A call with no note", "A stage change on its own", "A note your team lead adds"],
      "It takes one full pair, done by you after the lead was assigned: a call and a note, or a WhatsApp and a stage or Status change.",
    ),
    q(
      "cutoff",
      `A lead is assigned to you on Saturday at 4:00 pm (after the ${SATURDAY_CUTOFF} cutoff). When must it be contacted?`,
      [`By ${WEEKDAY_CUTOFF} on Monday — the next working day's cutoff`],
      [`By ${SATURDAY_CUTOFF} the same Saturday`, "By midnight on Sunday", "There is no deadline for late leads"],
      "Leads arriving after a cutoff, on a Sunday or a holiday are due at the next working day's cutoff.",
    ),
    ...(f.remarketingRuleOn
      ? [
          q(
            "remarketing-entry",
            "When can you move a lead to Re-marketing?",
            [
              `After ${REMARKETING_MIN_DAYS} days, contact on ${REMARKETING_MIN_ATTEMPT_DAYS} different days (calls on at least ${REMARKETING_MIN_CALL_DAYS}) and a reason`,
            ],
            ["As soon as the first call isn't answered", "After opening a WhatsApp chat with the candidate", "Any time, as long as the lead is yours"],
            "The CRM checks this from what you logged. Opening a WhatsApp chat doesn't count, because it can't see whether a message was sent.",
          ),
        ]
      : []),
    q(
      "daily-report",
      "When is your Daily Report made?",
      [`Automatically at the cutoff (${WEEKDAY_CUTOFF}, ${SATURDAY_CUTOFF} on Saturdays) — there's nothing to submit`],
      ["When you click Submit report", "At midnight, if you remembered to fill it in", "Only when your manager asks for it"],
      "The CRM generates it from what you logged. Remarks are optional and don't change the numbers.",
    ),
    q(
      "referral-link-existing",
      "Someone who is already in the CRM fills in a candidate's referral-link form. What happens?",
      ["Their existing lead gets a re-inquiry, and the candidate isn't credited"],
      [
        "A new lead is created and credited to the candidate",
        "The form refuses to take their details",
        "Their lead moves to the candidate's consultant",
      ],
      "Only someone new is credited to the candidate. People already in the CRM show on the card as In CRM.",
    ),
    q(
      "referral-reward",
      "When does a candidate earn the referral reward?",
      ["When someone they referred enrols"],
      ["As soon as their friend fills in the form", "When their friend's lead is assigned to a consultant", "Only for referrals through their link, never hand-typed ones"],
      `The ${rupees(REFERRAL_REWARD_AMOUNT)} is owed when the referred lead enrols — whether it came through the link or was typed in with Referred by. Finance pays it.`,
    ),
    q(
      "incentive-all-units",
      `Your slabs are ${EXAMPLE_LABEL}. You have ${EXAMPLE_TOP.from} enrolments this month. What is your slab pay?`,
      [`${rupees(slabPay(EXAMPLE_TOP.from))} — all ${EXAMPLE_TOP.from} pay ${rupees(EXAMPLE_TOP.rate)}`],
      [
        `${rupees(slabPay(EXAMPLE_TOP.from - 1) + EXAMPLE_TOP.rate)} — ${EXAMPLE_TOP.from - 1} at ${rupees(EXAMPLE_SLABS[0].rate)} and the last one at ${rupees(EXAMPLE_TOP.rate)}`,
        `${rupees(EXAMPLE_TOP.rate)} — only the enrolment that reached the slab pays`,
        "Nothing until the month ends",
      ],
      "The highest slab you reach pays on every enrolment in the month. My Day shows it as your provisional incentive; Finance confirms it after the month ends.",
    ),
    q(
      "enroll-min-first-payment",
      `A candidate wants to enroll today but can only pay ${rupees(MIN_FIRST_PAYMENT / 2)} now. What happens?`,
      [`You can enroll them, but your sales head must approve the smaller first payment before Finance can verify it`],
      ["Enroll them as usual: any amount is fine", "You can't enroll them until they pay the full package", "Enroll them with a first payment of ₹0 and add the money later"],
      `No money, no enrollment: the first payment must be at least ${rupees(MIN_FIRST_PAYMENT)}. Under that, the sales head decides.`,
    ),
    q(
      "enroll-incentive-verified",
      "When does an enrolment count towards your incentive?",
      [`Once Finance verifies its payment, by the ${ordinal(INCENTIVE_VERIFY_BY_DAY)} of the next month`],
      ["As soon as you click Enroll", "Only when the candidate has paid the full package", "When the operations project is finished"],
      `The enrolment counts in your numbers from the day the money landed, but the incentive waits for Finance. One verified after the ${ordinal(INCENTIVE_VERIFY_BY_DAY)} is paid as an adjustment.`,
    ),
  ];
}
