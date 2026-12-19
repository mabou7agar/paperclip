import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { notifyDeferredExecutionWork } from "../deferred-execution-notifications.js";
import { parseIssueExecutionState } from "../issue-execution-policy.js";

// The board resolution holds the issue lock. Commit the obligation alongside
// the resolution so the sweep cannot reclassify the previous failed run.
export async function deferRestoredReview(tx: Db, input: {
  companyId: string; issueId: string; actionId: string; userId: string;
  context: Record<string, unknown>;
}) {
  const { companyId, issueId, actionId, context } = input;
  const [issue] = await tx.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("update");
  const state = parseIssueExecutionState(issue?.executionState);
  const agentId = state?.currentParticipant?.agentId;
  const stage = context.executionStage as Record<string, unknown> | undefined;
  if (!agentId || state?.status !== "pending" || !state.currentStageId || stage?.stageId !== state.currentStageId ||
      issue.status !== "in_review" || issue.executionRunId || issue.hiddenAt || issue.assigneeAgentId !== agentId ||
      context.issueId !== issueId || context.source !== "issue.execution_stage") {
    throw conflict("Review participant or stage changed before restoration");
  }
  const [action] = await tx.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.id, actionId), eq(issueRecoveryActions.companyId, companyId),
    eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.status, "resolved"),
    eq(issueRecoveryActions.outcome, "restored"), eq(issueRecoveryActions.kind, "configuration_validation"),
    eq(issueRecoveryActions.cause, "configuration_incomplete"), eq(issueRecoveryActions.returnOwnerAgentId, agentId),
  ));
  const [last] = await tx.select({ id: heartbeatRuns.id, status: heartbeatRuns.status,
    code: heartbeatRuns.errorCode, stage: sql<string>`${heartbeatRuns.contextSnapshot}#>>'{executionStage,stageId}'`,
  }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
    eq(heartbeatRuns.issueId, issueId))).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (!last || action?.evidence.previousStatus !== "in_review" || action.evidence.latestRunId !== last.id ||
      last.stage !== state.currentStageId || last.status !== "failed" || last.code !== "configuration_incomplete") {
    throw conflict("The failed review no longer matches this recovery action");
  }
  const key = "review-configuration-restored:" + last.id;
  const [existing] = await tx.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, key),
  )).limit(1).for("update");
  if (existing) {
    const payload = existing.payload;
    const savedStage = payload?.executionStage as Record<string, unknown> | undefined;
    if (existing.agentId !== agentId || existing.status !== "deferred_issue_execution" ||
        existing.runId || existing.finishedAt || payload?.issueId !== issueId ||
        payload.recoveryActionId !== actionId || savedStage?.stageId !== state.currentStageId) {
      throw conflict("Prior review delivery has changed or already finished");
    }
    return existing.id;
  }
  const [busy] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, issueId),
    inArray(heartbeatRuns.status, ["queued", "scheduled_retry", "running"]),
  )).limit(1);
  const [waiting] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
  )).limit(1);
  if (busy || waiting) throw conflict("Review already has an active delivery");
  await notifyDeferredExecutionWork(tx, { companyId });
  const [saved] = await tx.insert(agentWakeupRequests).values({
    companyId, agentId, source: "assignment", triggerDetail: "system", reason: "issue_execution_deferred",
    requestedByActorType: "user", requestedByActorId: input.userId, idempotencyKey: key,
    status: "deferred_issue_execution", payload: { issueId, mutation: "update", executionStage: stage,
      recoveryActionId: actionId, _paperclipWakeContext: context },
  }).returning({ id: agentWakeupRequests.id });
  return saved.id;
}
