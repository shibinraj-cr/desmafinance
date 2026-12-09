import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { withApiHandler } from "@/lib/api";
import { unauthorized, forbidden, unprocessable } from "@/lib/http-error";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess } from "@/lib/crm-rbac";
import { getSetting, setSetting } from "@/lib/app-settings";
import { isActionOnlyStatus } from "@/lib/crm-leads";
import {
  DEFAULT_WA_CHASE_GAP_HOURS,
  DEFAULT_WA_CHASE_GRACE_HOURS,
  DEFAULT_WA_CHASE_INTRO,
  DEFAULT_WA_CHASE_MISSING,
  DEFAULT_WA_CHASE_THANKS,
  WA_CHASE_ENABLED_KEY,
  WA_CHASE_GAP_HOURS_KEY,
  WA_CHASE_GRACE_HOURS_KEY,
  WA_CHASE_INTRO_KEY,
  WA_CHASE_MAX_FOLLOW_UPS,
  WA_CHASE_MAX_HOURS,
  WA_CHASE_MIN_HOURS,
  WA_CHASE_MISSING_KEY,
  WA_CHASE_TARGET_STATUS_KEY,
  WA_CHASE_TEMPLATES_KEY,
  WA_CHASE_THANKS_KEY,
  hasUnsupportedVariables,
  waChaseConfigProblems,
} from "@/lib/crm-wa-chase";
import { chaseStats, getWaChaseConfig, recentChases, runDetailsChaseSweep } from "@/lib/crm-wa-chase-data";
import { getWaProvider } from "@/lib/wa/registry";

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

type TemplateOption = { ref: string; name: string; language: string; category: string; body: string | null; usable: boolean };

async function approvedTemplates(): Promise<TemplateOption[]> {
  const rows = await prisma.waTemplate.findMany({
    where: { status: "APPROVED" },
    orderBy: [{ name: "asc" }, { language: "asc" }],
    select: { name: true, language: true, category: true, spec: true },
  });
  return rows.map((t) => {
    const spec = t.spec && typeof t.spec === "object" && !Array.isArray(t.spec) ? (t.spec as Record<string, unknown>) : null;
    const body = typeof spec?.body === "string" ? spec.body : null;
    return {
      ref: `${t.name}:${t.language}`,
      name: t.name,
      language: t.language,
      category: t.category,
      body,
      usable: !hasUnsupportedVariables(body),
    };
  });
}

export const GET = withApiHandler(async () => {
  await requireSettingsAccess();
  const read = (k: string) => getSetting(k).catch(() => null);
  const [cfg, rawIntro, rawMissing, rawThanks, templates, stages, provider, stats, recent] = await Promise.all([
    getWaChaseConfig(),
    read(WA_CHASE_INTRO_KEY),
    read(WA_CHASE_MISSING_KEY),
    read(WA_CHASE_THANKS_KEY),
    approvedTemplates(),
    prisma.crmLeadStatus.findMany({
      where: { active: true },
      orderBy: [{ displayOrder: "asc" }, { label: "asc" }],
      select: { id: true, code: true, label: true, kind: true },
    }),
    getWaProvider(),
    chaseStats(),
    recentChases(),
  ]);
  return NextResponse.json({
    enabled: cfg.enabled,
    // Blank = the default wording is in use; the form shows the default as a placeholder.
    texts: { intro: rawIntro ?? "", missingAsk: rawMissing ?? "", thanks: rawThanks ?? "" },
    defaults: {
      intro: DEFAULT_WA_CHASE_INTRO,
      missingAsk: DEFAULT_WA_CHASE_MISSING,
      thanks: DEFAULT_WA_CHASE_THANKS,
      gapHours: DEFAULT_WA_CHASE_GAP_HOURS,
      graceHours: DEFAULT_WA_CHASE_GRACE_HOURS,
    },
    templates: cfg.templates,
    gapHours: cfg.gapHours,
    graceHours: cfg.graceHours,
    targetStatusId: cfg.targetStatusId,
    maxFollowUps: WA_CHASE_MAX_FOLLOW_UPS,
    templateOptions: templates,
    stageOptions: stages
      .filter((s) => !isActionOnlyStatus(s.code))
      .map((s) => ({ id: s.id, label: s.label, kind: s.kind })),
    providerIsCloud: provider.key === "cloud",
    stats,
    recent,
  });
});

const TEXT_MAX = 900;
const hours = z.number().int().min(WA_CHASE_MIN_HOURS).max(WA_CHASE_MAX_HOURS);

const SaveSchema = z.object({
  action: z.literal("save"),
  enabled: z.boolean(),
  intro: z.string().max(TEXT_MAX),
  missingAsk: z.string().max(TEXT_MAX),
  thanks: z.string().max(TEXT_MAX),
  templates: z.array(z.string().max(200)).max(WA_CHASE_MAX_FOLLOW_UPS),
  gapHours: hours,
  graceHours: hours,
  targetStatusId: z.string().max(64).nullable(),
});
const RunSchema = z.object({ action: z.literal("run_now") });
const BodySchema = z.discriminatedUnion("action", [SaveSchema, RunSchema]);

export const POST = withApiHandler(async (req: Request) => {
  const userId = await requireSettingsAccess();
  const data = BodySchema.parse(await req.json().catch(() => null));

  if (data.action === "run_now") {
    // The same work the 15-minute cron does, session-authed so it needs no
    // CRON_SECRET — for testing with a short gap, or checking why nothing moved.
    const summary = await runDetailsChaseSweep(new Date());
    return NextResponse.json({ ok: true, ...summary });
  }

  const templates = data.templates.map((t) => t.trim()).filter(Boolean);
  const targetStatusId = data.targetStatusId?.trim() || null;

  // Checked even while saving it switched off, so a bad template or stage is
  // caught now rather than on the day someone switches it on.
  const options = await approvedTemplates();
  const byRef = new Map(options.map((o) => [o.ref, o]));
  const unapproved = templates.filter((t) => !byRef.has(t));
  const withExtraVars = templates.filter((t) => byRef.get(t) && !byRef.get(t)!.usable);
  const stage = targetStatusId
    ? await prisma.crmLeadStatus.findUnique({ where: { id: targetStatusId }, select: { label: true, code: true, active: true } })
    : null;
  const problems = waChaseConfigProblems(
    { templates, targetStatusId },
    {
      targetStage: stage ? { label: stage.label, active: stage.active, actionOnly: isActionOnlyStatus(stage.code) } : null,
      unapprovedTemplates: unapproved,
    },
  );
  if (withExtraVars.length) {
    problems.push(`These templates use variables other than {{1}} (the first name): ${withExtraVars.join(", ")}.`);
  }
  if (data.enabled && problems.length) {
    throw unprocessable(`Can't switch on yet. ${problems.join(" ")}`, "wa_chase_not_ready");
  }

  await Promise.all([
    setSetting(WA_CHASE_ENABLED_KEY, data.enabled ? "1" : "0", userId),
    setSetting(WA_CHASE_INTRO_KEY, data.intro.trim(), userId),
    setSetting(WA_CHASE_MISSING_KEY, data.missingAsk.trim(), userId),
    setSetting(WA_CHASE_THANKS_KEY, data.thanks.trim(), userId),
    setSetting(WA_CHASE_TEMPLATES_KEY, JSON.stringify(templates), userId),
    setSetting(WA_CHASE_GAP_HOURS_KEY, String(data.gapHours), userId),
    setSetting(WA_CHASE_GRACE_HOURS_KEY, String(data.graceHours), userId),
    setSetting(WA_CHASE_TARGET_STATUS_KEY, targetStatusId ?? "", userId),
  ]);
  return NextResponse.json({ ok: true, warnings: data.enabled ? [] : problems });
});
