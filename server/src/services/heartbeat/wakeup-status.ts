import { and, eq, ne, sql } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperclipai/db";
import { notifyStrandedAgentStatus } from "../live-run-recovery-notifications.js";
import { notifyExternalConversationSettlement } from "../external-conversation-settlement-notifications.js";
import { notifyOrphanedActiveWork } from "../recovery/orphaned-active-work-notifications.js";

const TERMINAL_WAKE_STATUSES = new Set(["cancelled", "skipped", "failed", "coalesced", "completed"]);

/** The wake-status write of setWakeupStatus, inside a caller's transaction. */
export async function writeWakeupStatusInTx(
  tx: Db,
  wakeupRequestId: string | null | undefined,
  status: string,
  patch?: Partial<typeof agentWakeupRequests.$inferInsert>,
) {
  if (!wakeupRequestId) return;
  const [current] = await tx.select({ companyId: agentWakeupRequests.companyId, agentId: agentWakeupRequests.agentId, status: agentWakeupRequests.status,
    runId: agentWakeupRequests.runId, issueId: sql<string | null>`${agentWakeupRequests.payload}->>'issueId'` })
    .from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)).for("update");
  if (!current || current.status === "cancelled") return;
  // OSA-817 R-2 hook (c): a wake reaching a terminal state is re-evaluated after commit.
  if (TERMINAL_WAKE_STATUSES.has(patch?.status ?? status)) {
    await notifyOrphanedActiveWork(tx, { companyId: current.companyId,
      issueId: current.issueId && /^[0-9a-f-]{36}$/i.test(current.issueId) ? current.issueId : null });
  }
  if (current.status !== (patch?.status ?? status) || patch?.payload !== undefined || patch?.runId !== undefined) {
    // Scope the settlement notice like setWakeupStatus (run-lifecycle.ts).
    const runId = patch?.runId ?? current.runId;
    const issueId = current.issueId && /^[0-9a-f-]{36}$/i.test(current.issueId) ? current.issueId : undefined;
    await notifyExternalConversationSettlement(tx, issueId || runId
      ? { companyId: current.companyId, issueId, runId: runId ?? undefined } : { companyId: current.companyId });
  }
  await notifyStrandedAgentStatus(tx, { companyId: current.companyId, agentId: current.agentId });
  await tx.update(agentWakeupRequests)
    .set({ status, ...patch, updatedAt: new Date() })
    .where(and(eq(agentWakeupRequests.id, wakeupRequestId), ne(agentWakeupRequests.status, "cancelled")));
}
