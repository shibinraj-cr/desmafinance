import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, unprocessable } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { getSetting } from "@/lib/app-settings";
import { isActionOnlyStatus } from "@/lib/crm-leads";
import {
  CHASE_FIELDS,
  CHASE_FIELD_LABELS,
  DEFAULT_WA_CHASE_GAP_HOURS,
  DEFAULT_WA_CHASE_GRACE_HOURS,
  DEFAULT_WA_CHASE_HOLDING,
  DEFAULT_WA_CHASE_INTRO,
  DEFAULT_WA_CHASE_MISSING,
  DEFAULT_WA_CHASE_THANKS,
  OPENING_FIELDS,
  WA_CHASE_AUTOFILL_KEY,
  WA_CHASE_BREAKER_NOTE_KEY,
  WA_CHASE_FIELDS_KEY,
  WA_CHASE_GAP_HOURS_KEY,
  WA_CHASE_GRACE_HOURS_KEY,
  WA_CHASE_HOLDING_KEY,
  WA_CHASE_INTRO_KEY,
  WA_CHASE_MAX_FOLLOW_UPS,
  WA_CHASE_MAX_HOURS,
  WA_CHASE_MIN_HOURS,
  WA_CHASE_MISSING_KEY,
  WA_CHASE_MODES,
  WA_CHASE_MODE_KEY,
  WA_CHASE_PILOT_PCT_KEY,
  WA_CHASE_TARGET_STATUS_KEY,
  WA_CHASE_TEMPLATES_KEY,
  WA_CHASE_THANKS_KEY,
  templateSendProblem,
  waChaseConfigProblems,
} from "@/lib/crm-wa-chase";
import { chaseStats, getWaChaseConfig, privacyLink, recentChases, runDetailsChaseSweep } from "@/lib/crm-wa-chase-data";
import { getWaProvider } from "@/lib/wa/registry";
import { WA_NEW_LEAD_OWNER_KEY, getNewLeadOwnerId, newLeadOwnerOptions } from "@/lib/wa/new-lead-owner";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Settings for the WhatsApp details auto-ask (CRM → Settings → WhatsApp
 * Auto-ask). Admin-only, like every other CRM settings route. Rules:
 * src/lib/crm-wa-chase.ts.
 */

async function requireSettingsAccess(): Promise<string> {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const access = await getCrmAccess(userId, perms);
  if (!access.canManageSettings) throw forbidden();
  return userId;
}

type TemplateOption = {
  ref: string;
  name: string;
  language: string;
  category: string;
  body: string | null;
  usable: boolean;
  /** Why the auto-ask can't send it, when it can't. */
  problem: string | null;
};

async function approvedTemplates(): Promise<TemplateOption[]> {
  const rows = await prisma.waTemplate.findMany({
    where: { status: "APPROVED" },
    orderBy: [{ name: "asc" }, { language: "asc" }],
    select: { name: true, language: true, category: true, spec: true, status: true },
  });
  return rows.map((t) => {
    const spec = t.spec && typeof t.spec === "object" && !Array.isArray(t.spec) ? (t.spec as Record<string, unknown>) : null;
    const body = typeof spec?.body === "string" ? spec.body : null;
    const problem = templateSendProblem(t.spec, t.status);
    return { ref: `${t.name}:${t.language}`, name: t.name, language: t.language, category: t.category, body, usable: !problem, problem };
  });
}

export const GET = withApiHandler(async () => {
  await requireSettingsAccess();
  const read = (k: string) => getSetting(k).catch(() => null);
  const [cfg, rawIntro, rawMissing, rawThanks, rawHolding, templates, stages, provider, stats, recent, ownerId, owners] = await Promise.all([
    getWaChaseConfig(),
    read(WA_CHASE_INTRO_KEY),
    read(WA_CHASE_MISSING_KEY),
    read(WA_CHASE_THANKS_KEY),
    read(WA_CHASE_HOLDING_KEY),
    approvedTemplates(),
    prisma.crmLeadStatus.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, code: true, label: true, kind: true },
    }),
    getWaProvider(),
    chaseStats(),
    recentChases(),
    getNewLeadOwnerId(),
    newLeadOwnerOptions(),
  ]);
  return NextResponse.json({
    mode: cfg.mode,
    newLeadOwnerId: ownerId,
    ownerOptions: owners,
    // A stored owner who is no longer active: new leads now arrive unassigned.
    ownerProblem:
      ownerId && !owners.some((o) => o.userId === ownerId)
        ? "The chosen owner is no longer an active L1/L2 (their login or Team Roster entry is off), so new numbers arrive unassigned. Pick someone else."
        : null,
    // Blank = the default wording is in use; the form shows the default as a placeholder.
    texts: { intro: rawIntro ?? "", missingAsk: rawMissing ?? "", thanks: rawThanks ?? "", holding: rawHolding ?? "" },
    defaults: {
      intro: DEFAULT_WA_CHASE_INTRO,
      missingAsk: DEFAULT_WA_CHASE_MISSING,
      thanks: DEFAULT_WA_CHASE_THANKS,
      holding: DEFAULT_WA_CHASE_HOLDING,
      gapHours: DEFAULT_WA_CHASE_GAP_HOURS,
      graceHours: DEFAULT_WA_CHASE_GRACE_HOURS,
    },
    templates: cfg.templates,
    gapHours: cfg.gapHours,
    graceHours: cfg.graceHours,
    targetStatusId: cfg.targetStatusId,
    fields: cfg.fields,
    autoFill: cfg.autoFill,
    pilotPct: cfg.pilotPct,
    breakerNote: cfg.breakerNote,
    fieldOptions: CHASE_FIELDS.map((f) => ({ id: f, label: CHASE_FIELD_LABELS[f], opening: OPENING_FIELDS.includes(f) })),
    maxFollowUps: WA_CHASE_MAX_FOLLOW_UPS,
    templateOptions: templates,
    stageOptions: stages.filter((s) => !isActionOnlyStatus(s.code)).map((s) => ({ id: s.id, label: s.label, kind: s.kind })),
    providerIsCloud: provider.key === "cloud",
    privacyLink: privacyLink(),
    stats,
    recent,
  });
});

const TEXT_MAX = 900;
const hours = z.number().int().min(WA_CHASE_MIN_HOURS).max(WA_CHASE_MAX_HOURS);
const field = z.enum(CHASE_FIELDS);

const SaveSchema = z.object({
  action: z.literal("save"),
  mode: z.enum(WA_CHASE_MODES),
  intro: z.string().max(TEXT_MAX),
  missingAsk: z.string().max(TEXT_MAX),
  thanks: z.string().max(TEXT_MAX),
  holding: z.string().max(TEXT_MAX),
  templates: z.array(z.string().max(200)).max(WA_CHASE_MAX_FOLLOW_UPS),
  gapHours: hours,
  graceHours: hours,
  targetStatusId: z.string().max(64).nullable(),
  fields: z.array(field).min(1, "Ask for at least one detail."),
  autoFill: z.array(field),
  pilotPct: z.number().int().min(0).max(100),
  /** Who new API-number leads go to; null = nobody. Omitted = keep what is stored. */
  newLeadOwnerId: z.string().max(64).nullable().optional(),
});
const RunSchema = z.object({ action: z.literal("run_now") });
const BodySchema = z.discriminatedUnion("action", [SaveSchema, RunSchema]);

export const POST = withApiHandler(async (req: Request) => {
  const userId = await requireSettingsAccess();
  const data = BodySchema.parse(await req.json().catch(() => null));

  if (data.action === "run_now") {
    // The same work the 5-minute cron does, session-authed so it needs no
    // CRON_SECRET — for testing with a short gap, or checking why nothing moved.
    const summary = await runDetailsChaseSweep(new Date());
    return NextResponse.json({ ok: true, ...summary });
  }

  const templates = data.templates.map((t) => t.trim()).filter(Boolean);
  const targetStatusId = data.targetStatusId?.trim() || null;

  // Checked whatever the mode, so a bad template or stage is caught now rather
  // than on the day someone goes live.
  const options = await approvedTemplates();
  const byRef = new Map(options.map((o) => [o.ref, o]));
  const unapproved = templates.filter((t) => !byRef.has(t));
  const unsendable = templates
    .map((t) => byRef.get(t))
    .filter((o): o is TemplateOption => !!o && !!o.problem)
    .map((o) => `${o.ref} — ${o.problem}`);
  const stage = targetStatusId
    ? await prisma.crmLeadStatus.findUnique({ where: { id: targetStatusId }, select: { label: true, code: true, active: true } })
    : null;
  const problems = waChaseConfigProblems(
    { templates, targetStatusId },
    {
      targetStage: stage ? { label: stage.label, active: stage.active, actionOnly: isActionOnlyStatus(stage.code) } : null,
      unapprovedTemplates: unapproved,
      unsendableTemplates: unsendable,
    },
  );
  // Shadow sends nothing, so it needs neither templates nor a stage.
  if (data.mode === "live" && problems.length) {
    throw unprocessable(`Can't go live yet. ${problems.join(" ")}`, "wa_chase_not_ready");
  }

  const ownerId = data.newLeadOwnerId === undefined ? undefined : data.newLeadOwnerId?.trim() || null;
  if (ownerId && !(await newLeadOwnerOptions()).some((o) => o.userId === ownerId)) {
    throw unprocessable("The owner for new numbers must be an active L1/L2 in the Team Roster who can sign in.", "wa_new_lead_owner_invalid");
  }

  const values: [string, string][] = [
    ...(ownerId === undefined ? [] : [[WA_NEW_LEAD_OWNER_KEY, ownerId ?? ""] as [string, string]]),
    [WA_CHASE_MODE_KEY, data.mode],
    [WA_CHASE_INTRO_KEY, data.intro.trim()],
    [WA_CHASE_MISSING_KEY, data.missingAsk.trim()],
    [WA_CHASE_THANKS_KEY, data.thanks.trim()],
    [WA_CHASE_HOLDING_KEY, data.holding.trim()],
    [WA_CHASE_TEMPLATES_KEY, JSON.stringify(templates)],
    [WA_CHASE_GAP_HOURS_KEY, String(data.gapHours)],
    [WA_CHASE_GRACE_HOURS_KEY, String(data.graceHours)],
    [WA_CHASE_TARGET_STATUS_KEY, targetStatusId ?? ""],
    [WA_CHASE_FIELDS_KEY, JSON.stringify(CHASE_FIELDS.filter((f) => data.fields.includes(f)))],
    [WA_CHASE_AUTOFILL_KEY, JSON.stringify(CHASE_FIELDS.filter((f) => data.autoFill.includes(f)))],
    [WA_CHASE_PILOT_PCT_KEY, String(data.pilotPct)],
    // Saving is an admin looking at it: the breaker's note has been read.
    [WA_CHASE_BREAKER_NOTE_KEY, ""],
  ];
  // All or nothing: half a saved configuration is worse than none.
  await prisma.$transaction(
    values.map(([key, value]) =>
      prisma.appSetting.upsert({
        where: { key },
        create: { key, value, updatedById: userId },
        update: { value, updatedById: userId },
      }),
    ),
  );
  return NextResponse.json({ ok: true, warnings: data.mode === "live" ? [] : problems });
});
