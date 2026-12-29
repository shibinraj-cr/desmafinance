import { getCurrentUserAndPermissions } from "@/lib/permissions";
import { canSeePage, type Permissions } from "@/lib/rbac";
import { forbidden, unauthorized } from "@/lib/http-error";
import { META_BILLS_PAGE } from "./core";

/**
 * view   → the /finance/meta-bills page grant (the bills and their PDFs)
 * upload → view + a role that posts without approval
 * manage → view + an approver: the Meta token, the ad accounts, "sync now"
 */
export type MetaBillCaps = { view: boolean; upload: boolean; manage: boolean };

export function metaBillCaps(p: Permissions | null | undefined): MetaBillCaps {
  if (!p) return { view: false, upload: false, manage: false };
  const view = canSeePage(p, META_BILLS_PAGE);
  return {
    view,
    upload: view && (p.isAdmin || p.canApprove || !p.needsApproval),
    manage: view && (p.isAdmin || p.canApprove),
  };
}

export async function requireMetaBills(cap: keyof MetaBillCaps): Promise<{ userId: string; caps: MetaBillCaps }> {
  const { userId, perms } = await getCurrentUserAndPermissions();
  if (!userId || !perms) throw unauthorized();
  const caps = metaBillCaps(perms);
  if (!caps[cap]) throw forbidden("Your role can't do that on Meta Bills");
  return { userId, caps };
}
