import { and, eq, inArray, isNull } from "drizzle-orm";
import { authUsers, chatIdentityLinks, companyMemberships, type Db } from "@paperclipai/db";

/**
 * Staff approval: a chat sender whose identity is linked to a Paperclip user
 * with one of the company's allowed membership roles may approve an account
 * change, as well as the account's own verified owner. The link and the role
 * are read from Paperclip's own tables; nothing the model or the customer says
 * can make someone staff.
 */
export interface StaffApprover {
  userId: string;
  name: string;
  role: string;
}

export type StaffLookup = (input: {
  companyId: string;
  principalId: string;
  roles: readonly string[];
  /**
   * The channel's chat roles (setup.roleRouting.memberRoles: Paperclip user id
   * to role), stored by an owner or admin. An allowed role may name one of
   * these as well as a membership role; the user must still be an active,
   * non-viewer member of the company.
   */
  chatRoles?: Readonly<Record<string, string>>;
}) => Promise<StaffApprover | null>;

/** The role that qualifies a member: their membership role, else their chat role; null when neither is allowed. */
export function qualifyingStaffRole(input: { membershipRole: string | null | undefined; chatRole: string | null | undefined; roles: readonly string[] }): string | null {
  if (!input.membershipRole) return null;
  if (input.roles.includes(input.membershipRole)) return input.membershipRole;
  if (input.membershipRole === "viewer") return null;
  return input.chatRole && input.roles.includes(input.chatRole) ? input.chatRole : null;
}

export function staffLookup(db: Db): StaffLookup {
  return async ({ companyId, principalId, roles, chatRoles }) => {
    if (roles.length === 0) return null;
    const links = await db
      .select({ userId: chatIdentityLinks.paperclipUserId })
      .from(chatIdentityLinks)
      .where(and(
        eq(chatIdentityLinks.companyId, companyId),
        eq(chatIdentityLinks.principalId, principalId),
        eq(chatIdentityLinks.status, "linked"),
        isNull(chatIdentityLinks.revokedAt),
      ))
      .limit(5);
    const userIds = [...new Set(links.map((link) => link.userId).filter((id): id is string => typeof id === "string" && id.length > 0))];
    // A principal linked to more than one user is not a clear identity.
    if (userIds.length !== 1) return null;
    const userId = userIds[0]!;
    const chatRole = chatRoles?.[userId] ?? null;
    const [membership] = await db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
        // Without a chat role only an allowed membership role can qualify (as before).
        ...(chatRole && roles.includes(chatRole) ? [] : [inArray(companyMemberships.membershipRole, [...roles])]),
      ))
      .limit(1);
    const role = qualifyingStaffRole({ membershipRole: membership?.role ?? null, chatRole, roles });
    if (!role) return null;
    const [user] = await db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, userId)).limit(1);
    return { userId, name: typeof user?.name === "string" && user.name.trim() ? user.name.trim() : "Staff", role };
  };
}
