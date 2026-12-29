import type { Permissions } from "./rbac";

/**
 * HR-side capability checks. We piggyback on the existing Role.pages
 * array — any role that has access to /hr/* pages is treated as an HR
 * user; admins always pass. Approval-style actions (leave decisions,
 * salary run approval, publishing policies) additionally require
 * canApprove (HR Manager / Admin).
 */

export function isHrUser(p: Permissions | null | undefined): boolean {
  if (!p) return false;
  if (p.isAdmin) return true;
  return p.pages.some((pg) => pg.startsWith("/hr/"));
}

/** HR users with approval authority — HR Manager or Admin. */
export function canApproveHr(p: Permissions | null | undefined): boolean {
  if (!p) return false;
  if (p.isAdmin) return true;
  return isHrUser(p) && p.canApprove;
}

/** Finance Manager / Admin: download the Axis Bank bulk-upload file. */
export function canDownloadAxis(p: Permissions | null | undefined): boolean {
  if (!p) return false;
  if (p.isAdmin) return true;
  return p.canApprove && p.pages.includes("/hr/salary");
}

/**
 * Salary calculation sheet, in any run status: anyone who works on salary runs
 * (HR approvers, or a role holding the Salary Runs page). Not every HR page
 * holder, because the sheet carries everyone's pay and bank details.
 */
export function canDownloadSalaryCalculation(p: Permissions | null | undefined): boolean {
  if (!p) return false;
  return canApproveHr(p) || p.pages.includes("/hr/salary");
}

/**
 * PF (ECR) & ESI statutory returns: HR Manager or Admin ONLY — deliberately
 * narrower than canApproveHr, which Finance Manager also passes (it holds
 * /hr/salary + canApprove for the Axis download). We tell HR Manager apart
 * by approval authority over HR pages BEYOND payroll.
 */
export function canViewStatutoryReports(p: Permissions | null | undefined): boolean {
  if (!p) return false;
  if (p.isAdmin) return true;
  return (
    p.canApprove && p.pages.some((pg) => pg.startsWith("/hr/") && !pg.startsWith("/hr/salary"))
  );
}

/** Self-service: anyone signed in can hit /me/* pages. */
export function isEmployeePortalUser(p: Permissions | null | undefined): boolean {
  if (!p) return false;
  return p.pages.some((pg) => pg.startsWith("/me/")) || p.isAdmin;
}
