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

export type StaffLookup = (input: { companyId: string; principalId: string; roles: readonly string[] }) => Promise<StaffApprover | null>;

export function staffLookup(db: Db): StaffLookup {
  return async ({ companyId, principalId, roles }) => {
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
    const [membership] = await db
      .select({ role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
        inArray(companyMemberships.membershipRole, [...roles]),
      ))
      .limit(1);
    if (!membership?.role) return null;
    const [user] = await db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, userId)).limit(1);
    return { userId, name: typeof user?.name === "string" && user.name.trim() ? user.name.trim() : "Staff", role: membership.role };
  };
}
