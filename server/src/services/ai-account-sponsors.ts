import { and, eq } from "drizzle-orm";
import { type Db, aiAccountSponsors, aiProviderDefaults } from "@paperclipai/db";
import type { AiConnectionBinding, AiProvider } from "@paperclipai/shared";

/**
 * Whose default AI account a run uses. Normally the responsible user's. When
 * the agent runs on the responsible user's account ("responsible_user" mode)
 * and that person has no default for the provider, an account someone lent to
 * this agent (ai_account_sponsors, created only by the lender) is used instead.
 * The run's responsible user, and everything it authorizes, does not change.
 */
export async function aiAccountUserFor(
  db: Db,
  input: { companyId: string; agentId: string; responsibleUserId: string | null; binding: AiConnectionBinding },
): Promise<string | null> {
  if (input.binding.mode !== "responsible_user") return input.responsibleUserId;
  if (input.responsibleUserId && await hasOwnAiDefault(db, input.companyId, input.responsibleUserId, input.binding.provider)) {
    return input.responsibleUserId;
  }
  const [lent] = await db
    .select({ sponsorUserId: aiAccountSponsors.sponsorUserId })
    .from(aiAccountSponsors)
    .where(and(
      eq(aiAccountSponsors.companyId, input.companyId),
      eq(aiAccountSponsors.agentId, input.agentId),
      eq(aiAccountSponsors.provider, input.binding.provider),
    ))
    .limit(1);
  return lent?.sponsorUserId ?? input.responsibleUserId;
}

export async function listAiAccountSponsors(db: Db, companyId: string) {
  return db
    .select({ agentId: aiAccountSponsors.agentId, provider: aiAccountSponsors.provider, sponsorUserId: aiAccountSponsors.sponsorUserId, createdAt: aiAccountSponsors.createdAt })
    .from(aiAccountSponsors)
    .where(eq(aiAccountSponsors.companyId, companyId));
}

/** The caller lends their own account; they must already have a default for the provider. */
export async function lendAiAccount(db: Db, input: { companyId: string; agentId: string; provider: AiProvider; sponsorUserId: string }) {
  await db
    .insert(aiAccountSponsors)
    .values(input)
    .onConflictDoUpdate({
      target: [aiAccountSponsors.companyId, aiAccountSponsors.agentId, aiAccountSponsors.provider],
      set: { sponsorUserId: input.sponsorUserId, createdAt: new Date() },
    });
}

export async function stopLendingAiAccount(db: Db, input: { companyId: string; agentId: string; provider: AiProvider }) {
  const removed = await db
    .delete(aiAccountSponsors)
    .where(and(
      eq(aiAccountSponsors.companyId, input.companyId),
      eq(aiAccountSponsors.agentId, input.agentId),
      eq(aiAccountSponsors.provider, input.provider),
    ))
    .returning({ sponsorUserId: aiAccountSponsors.sponsorUserId });
  return removed[0] ?? null;
}

export async function hasOwnAiDefault(db: Db, companyId: string, userId: string, provider: AiProvider) {
  const [own] = await db
    .select({ grantId: aiProviderDefaults.grantId })
    .from(aiProviderDefaults)
    .where(and(eq(aiProviderDefaults.companyId, companyId), eq(aiProviderDefaults.userId, userId), eq(aiProviderDefaults.provider, provider)))
    .limit(1);
  return Boolean(own?.grantId);
}
