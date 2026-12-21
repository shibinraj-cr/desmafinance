import { redirect } from "next/navigation";
import { TopBar } from "@/components/TopBar";
import { prisma } from "@/lib/prisma";
import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { getCrmAccess, visibleTasksWhere } from "@/lib/crm-rbac";
import {
  buildCrmTaskWhere,
  crmTaskListInclude,
  crmTaskListOrderBy,
  serializeCrmTaskListRow,
  getAssignableBdes,
  crmTaskFilterParamsFromQuery,
  crmTaskAssigneeScope,
  REINQUIRY_TASK_SUBJECT_NEEDLE,
} from "@/lib/crm-leads";
import { getTaskReminderConfig } from "@/lib/crm-task-reminders-engine";
import { activeQualityReasons } from "@/lib/crm-lead-quality-data";
import { desmaLearnRules } from "@/lib/desma-learn/guards";
import { TasksBoard } from "./client";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

type SP = { [k: string]: string | string[] | undefined };

function str(sp: SP, k: string): string | undefined {
  const v = sp[k];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export default async function TasksPage({ searchParams }: { searchParams: SP }) {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) redirect("/login");

  const access = await getCrmAccess(userId, perms);
  if (!access.canViewLeads) {
    return (
      <>
        <TopBar title="Tasks" subtitle="CRM" />
        <div className="p-margin">
          <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-lg text-on-surface-variant">
            You don&apos;t have access to the CRM. Ask an administrator to grant you the CRM pages.
          </div>
        </div>
      </>
    );
  }

  const now = new Date();
  // BDEs default to their own queue ("my tasks") until they pick a consultant or
  // explicitly choose "All tasks"; everyone else sees all tasks. Mirrors the
  // leads list default. An own-tasks-only user lands on "my tasks" too, and the
  // visibility filter keeps them there whatever the query string asks for.
  const filters = crmTaskFilterParamsFromQuery(searchParams, {
    isBde: access.isBde || access.ownTasksOnly,
    userId,
    now,
  });
  const visible = visibleTasksWhere(access, userId);
  const where = { AND: [buildCrmTaskWhere(filters), visible] };

  // Scope the stat chips to the same effective assignee so the counts always
  // match the visible list: a BDE sees their own open/overdue/due-today/
  // re-inquiry counts; "all" / unassigned / non-BDE keep the global figures.
  const scope = { ...crmTaskAssigneeScope(filters.assignee), ...visible };
  const sort = str(searchParams, "sort");
  const requestedPage = Math.max(1, parseInt(str(searchParams, "page") || "1", 10) || 1);

  const total = await prisma.crmTask.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages);

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(today.getTime() + 24 * 60 * 60 * 1000);

  const [rows, bdes, openCount, overdueCount, dueTodayCount, unassignedOpenCount, reinquiryCount] = await Promise.all([
    prisma.crmTask.findMany({
      where,
      orderBy: crmTaskListOrderBy(sort),
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: crmTaskListInclude,
    }),
    getAssignableBdes(),
    prisma.crmTask.count({ where: { status: "open", ...scope } }),
    prisma.crmTask.count({ where: { status: "open", dueAt: { lt: today }, ...scope } }),
    prisma.crmTask.count({ where: { status: "open", dueAt: { gte: today, lt: tomorrow }, ...scope } }),
    // The unassigned pool is intentionally global — it's the shared backlog a BDE
    // can pick from, not part of their own queue. Not theirs to see when the
    // user only sees their own tasks.
    access.ownTasksOnly ? 0 : prisma.crmTask.count({ where: { status: "open", assignedToId: null } }),
    prisma.crmTask.count({ where: { status: "open", subject: { contains: REINQUIRY_TASK_SUBJECT_NEEDLE, mode: "insensitive" }, ...scope } }),
  ]);

  const counts = {
    open: openCount,
    overdue: overdueCount,
    dueToday: dueTodayCount,
    unassignedOpen: unassignedOpenCount,
    reinquiry: reinquiryCount,
  };
  const accessProps = { isAdmin: access.isAdmin, isBde: access.isBde, ownTasksOnly: access.ownTasksOnly, userId };
  // Completing a lead's last open task forces the next-step dialog, which arms a
  // reminder on the follow-up it books. The board has to know the defaults so
  // that dialog can say so rather than doing it behind the consultant.
  const [reminderConfig, qualityReasons, contactRules] = await Promise.all([
    getTaskReminderConfig(),
    activeQualityReasons(),
    // DESMA LEARN learners on this page: a call link only if they agreed to calls.
    desmaLearnRules(rows.map((r) => r.lead)),
  ]);

  return (
    <>
      <TopBar title="Tasks" subtitle={`${total} task${total === 1 ? "" : "s"}`} />
      <div className="p-margin space-y-lg">
        <TasksBoard
          tasks={rows.map(serializeCrmTaskListRow)}
          total={total}
          page={page}
          pageSize={PAGE_SIZE}
          bdes={bdes}
          counts={counts}
          access={accessProps}
          reminders={{
            enabled: reminderConfig.enabled,
            defaultChannels: reminderConfig.defaultChannels,
            consultantIds: reminderConfig.consultantIds,
          }}
          qualityReasons={qualityReasons}
          contactRules={contactRules}
        />
      </div>
    </>
  );
}
