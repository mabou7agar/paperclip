import { and, eq, ne } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperclipai/db";
import { notifyStrandedAgentStatus } from "../live-run-recovery-notifications.js";
import { notifyExternalConversationSettlement } from "../external-conversation-settlement-notifications.js";

/** The wake-status write of setWakeupStatus, inside a caller's transaction. */
export async function writeWakeupStatusInTx(
  tx: Db,
  wakeupRequestId: string | null | undefined,
  status: string,
  patch?: Partial<typeof agentWakeupRequests.$inferInsert>,
) {
  if (!wakeupRequestId) return;
  const [current] = await tx.select({ companyId: agentWakeupRequests.companyId, agentId: agentWakeupRequests.agentId, status: agentWakeupRequests.status })
    .from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)).for("update");
  if (!current || current.status === "cancelled") return;
  if (current.status !== (patch?.status ?? status) || patch?.payload !== undefined || patch?.runId !== undefined) {
    await notifyExternalConversationSettlement(tx, { companyId: current.companyId });
  }
  await notifyStrandedAgentStatus(tx, { companyId: current.companyId, agentId: current.agentId });
  await tx.update(agentWakeupRequests)
    .set({ status, ...patch, updatedAt: new Date() })
    .where(and(eq(agentWakeupRequests.id, wakeupRequestId), ne(agentWakeupRequests.status, "cancelled")));
}
