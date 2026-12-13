import { and, eq } from "drizzle-orm";
import { type Db, agents, aiProviderDefaults } from "@paperclipai/db";
import type { AiConnectionBinding, AiProvider } from "@paperclipai/shared";

export async function hasOwnAiDefault(db: Db, companyId: string, userId: string, provider: AiProvider) {
  const [own] = await db
    .select({ grantId: aiProviderDefaults.grantId })
    .from(aiProviderDefaults)
    .where(and(eq(aiProviderDefaults.companyId, companyId), eq(aiProviderDefaults.userId, userId), eq(aiProviderDefaults.provider, provider)))
    .limit(1);
  return Boolean(own?.grantId);
}

/**
 * Whose default AI account a run uses. Normally the responsible user's. When
 * the agent runs on the responsible user's account ("responsible_user" mode)
 * and that person has no default for the provider, the agent's
 * runtimeConfig.aiAccountFallbackUserId is used instead (when that member has
 * one). The run's responsible user, and everything it authorizes, does not
 * change; account selection still checks the fallback member's membership.
 */
export async function aiAccountUserFor(
  db: Db,
  input: { companyId: string; agentId: string; responsibleUserId: string | null; binding: AiConnectionBinding },
): Promise<string | null> {
  if (input.binding.mode !== "responsible_user") return input.responsibleUserId;
  if (input.responsibleUserId && await hasOwnAiDefault(db, input.companyId, input.responsibleUserId, input.binding.provider)) {
    return input.responsibleUserId;
  }
  const [agent] = await db
    .select({ runtimeConfig: agents.runtimeConfig })
    .from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.agentId)))
    .limit(1);
  const fallback = (agent?.runtimeConfig as Record<string, unknown> | null | undefined)?.aiAccountFallbackUserId;
  if (typeof fallback !== "string" || !fallback || fallback === input.responsibleUserId) return input.responsibleUserId;
  return await hasOwnAiDefault(db, input.companyId, fallback, input.binding.provider) ? fallback : input.responsibleUserId;
}
