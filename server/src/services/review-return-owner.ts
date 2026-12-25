import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  activityLog, issueExecutionDecisions, issues, type Db,
} from "@paperclipai/db";
import { conflict, notFound } from "../errors.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { normalizeIssueExecutionPolicy, parseIssueExecutionState } from "./issue-execution-policy.js";

import { sourcePin, verifySourceCustody } from "./review-source-custody.js";

export const reviewReturnClaim = sourcePin.extend({
  expectedStatusVersion: z.number().int().nonnegative().safe(),
  stageId: z.string().uuid(),
  confirmSourceCustody: z.literal(true),
  resumeAuditId: z.string().uuid().optional(),
}).strict();

type Claim = z.infer<typeof reviewReturnClaim> & { companyId: string; issueId: string; userId: string };

// An operator who submitted the source may own returns. Never infer authorization
// from a mention, reviewer, or issue creator. A claim cannot approve a stage.
export async function claimReviewReturn(db: Db, input: Claim) {
  const result = await db.transaction(async (tx) => {
    const [issue] = await tx.select().from(issues).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId), executionIssueCondition(),
    )).for("update");
    if (!issue) throw notFound("Issue not found");
    const state = parseIssueExecutionState(issue.executionState);
    const policy = normalizeIssueExecutionPolicy(issue.executionPolicy);
    const first = policy?.stages[0];
    if (input.resumeAuditId) {
      const [receipt] = await tx.select().from(activityLog).where(and(
        eq(activityLog.companyId, issue.companyId), eq(activityLog.entityId, issue.id),
        eq(activityLog.id, input.resumeAuditId), eq(activityLog.action, "issue.review_return_claimed"),
        eq(activityLog.actorType, "user"), eq(activityLog.actorId, input.userId),
      ));
      const details = receipt?.details;
      if (!details || issue.status !== "in_review" || issue.executionRunId || issue.checkoutRunId ||
          details.previousVersion !== input.expectedStatusVersion || details.statusVersion !== issue.statusVersion ||
          state?.status !== "pending" || state.currentStageId !== input.stageId ||
          state.returnAssignee?.userId !== input.userId || state.currentParticipant?.agentId !== details.reviewer ||
          issue.assigneeAgentId !== details.reviewer ||
          !["stageId", "candidateSha", "sourceRevisionId", "sourceIssueId", "sourceDocumentId", "diffSha256"]
            .every(key => details[key] === input[key as keyof Claim])) throw conflict("Review receipt is stale");
      await verifySourceCustody(tx, issue, input);
      return { auditId: input.resumeAuditId, publication: null, statusVersion: issue.statusVersion, state };
    }
    const previous = state?.returnAssignee?.agentId;
    if (issue.statusVersion !== input.expectedStatusVersion || issue.status !== "in_review" ||
        issue.executionRunId || issue.checkoutRunId || !policy || !first || !previous ||
        state?.status !== "pending" || state.currentStageId !== input.stageId ||
        state.currentStageIndex !== 0 || first.id !== input.stageId || first.type !== "review" ||
        state.currentStageType !== "review" || state.returnAssignee?.type !== "agent" ||
        state.currentParticipant?.type !== "agent" || !issue.assigneeAgentId ||
        state.currentParticipant.agentId !== issue.assigneeAgentId || issue.assigneeAgentId === previous ||
        !first.participants.some(p => p.agentId === issue.assigneeAgentId) ||
        state.completedStageIds.length || state.lastDecisionId || state.changesRequestedCount ||
        state.reviewEscalated || state.sourceReviewCapture || state.reviewProgress ||
        (state.reviewRequest?.candidateSha && state.reviewRequest.candidateSha !== input.candidateSha) ||
        (state.candidate && state.candidate.sha !== input.candidateSha)) {
      throw conflict("Expected an idle first review without decisions or holds");
    }
    const stage = policy.stages.find(s => s.type === "approval" && s.participants.length > 0 &&
      s.participants.every(p => p.type === "agent" && p.agentId === previous));
    if (!stage || policy.stages.some(s => s.participants.some(p => p.userId === input.userId))) {
      throw conflict("No safe return-owner correction for this policy");
    }
    const [decision] = await tx.select({ id: issueExecutionDecisions.id }).from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, issue.id)).limit(1);
    if (decision) throw conflict("Existing decision history must be preserved");

    await verifySourceCustody(tx, issue, input);
    const owner = { type: "user" as const, userId: input.userId, agentId: null };
    const [saved] = await tx.update(issues).set({
      executionState: { ...issue.executionState, returnAssignee: owner },
      statusVersion: issue.statusVersion + 1, updatedAt: new Date(),
    }).where(eq(issues.id, issue.id)).returning({ statusVersion: issues.statusVersion });
    const auditId = randomUUID();
    const { publication } = await persistActivity(tx as unknown as Db, {
      actorId: input.userId, actorType: "user", companyId: issue.companyId,
      action: "issue.review_return_claimed", entityType: "issue", entityId: issue.id,
      details: { sourceIssueId: input.sourceIssueId, sourceDocumentId: input.sourceDocumentId, diffSha256: input.diffSha256,
        before: state.returnAssignee, after: owner, previousVersion: issue.statusVersion,
        statusVersion: saved.statusVersion, sourceRevisionId: input.sourceRevisionId, candidateSha: input.candidateSha,
        stageId: first.id, approvalStageId: stage.id, reviewer: issue.assigneeAgentId },
    }, { id: auditId });
    return { auditId, publication, statusVersion: saved.statusVersion, state: { ...state, returnAssignee: owner } };
  });
  if (result.publication) publishActivity(result.publication);
  return result;
}
