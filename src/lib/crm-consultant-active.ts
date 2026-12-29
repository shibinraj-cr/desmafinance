/**
 * "Is this consultant inactive?" — the one test every CRM automation asks before
 * acting for someone.
 *
 * Two switches say it and nothing keeps them in step: HR relieving a person only
 * turns off their login (`User.isActive`), while the Team Roster has its own
 * (`LeadPulseRole.active`). Either one off means inactive. Someone with a login
 * and no roster row isn't a consultant at all, so they are never "inactive".
 */
import type { Prisma } from "@prisma/client";

/** The columns `isInactiveConsultant` reads. */
export const CONSULTANT_ACTIVE_SELECT = {
  isActive: true,
  leadPulseRole: { select: { active: true } },
} satisfies Prisma.UserSelect;

/** False for null: a lead nobody owns has no inactive consultant. */
export function isInactiveConsultant(
  user: { isActive: boolean; leadPulseRole: { active: boolean } | null } | null | undefined,
): boolean {
  return !!user && (!user.isActive || user.leadPulseRole?.active === false);
}

/** The same rule as a query: users who are NOT inactive consultants. */
export const ACTIVE_CONSULTANT_WHERE = {
  isActive: true,
  OR: [{ leadPulseRole: null }, { leadPulseRole: { active: true } }],
} satisfies Prisma.UserWhereInput;
