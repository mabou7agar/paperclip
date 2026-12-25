import { forbidden } from "./errors.js";
import { parseIssueExecutionState } from "./services/issue-execution-policy.js";

export function isWorkflowReviewReturn(input: {
  previousState: unknown;
  nextState: unknown;
  reviewerAgentId: string;
  returnAgentId: string;
  status: unknown;
}) {
  const previous = parseIssueExecutionState(input.previousState);
  const next = parseIssueExecutionState(input.nextState);
  return input.status === "in_progress" && previous?.status === "pending" &&
    previous.currentParticipant?.type === "agent" && previous.currentParticipant.agentId === input.reviewerAgentId &&
    previous.returnAssignee?.type === "agent" && previous.returnAssignee.agentId === input.returnAgentId &&
    next?.status === "changes_requested" && next.lastDecisionOutcome === "changes_requested" &&
    next.currentStageId === previous.currentStageId && next.currentStageType === previous.currentStageType &&
    next.returnAssignee?.type === "agent" && next.returnAssignee.agentId === input.returnAgentId;
}

/**
 * A legacy run may hand its own task to the next owner after its final write:
 * the workflow moves it to the next stage, or the run assigns another agent.
 * The run then finishes its turn. Stopping it first would drop the
 * reassignment whenever the stop outlasts the request.
 */
export function isLegacyRunSelfHandoff(input: {
  actor: { type: string; source?: string; agentId?: string; runId?: string | null };
  issue: { id: string; companyId: string; assigneeAgentId: string | null; executionState?: unknown };
  run: { id: string; agentId: string; companyId: string; runtimeMode: string; status?: string;
    contextSnapshot?: Record<string, unknown> | null } | null;
  targetAgentId: string | null;
  targetUserId: string | null;
  workflowControlledAssignment?: boolean;
  explicitAssignee: boolean;
  status?: unknown;
  executionState?: unknown;
}) {
  const { actor, issue, run } = input;
  if (actor.type !== "agent" || actor.source !== "agent_jwt" ||
      actor.agentId !== issue.assigneeAgentId || run?.runtimeMode !== "legacy" ||
      run.id !== actor.runId || run.agentId !== actor.agentId ||
      run.companyId !== issue.companyId || run.contextSnapshot?.issueId !== issue.id) return false;
  // Preserve the existing return-to-human behavior.
  if (input.targetAgentId === null && typeof input.targetUserId === "string") return true;
  if (run.status !== "running" || typeof input.targetAgentId !== "string" ||
      input.targetAgentId === actor.agentId || input.targetUserId !== null || !actor.agentId) return false;
  if (input.explicitAssignee) return input.workflowControlledAssignment !== true;
  if (input.workflowControlledAssignment !== true) return false;
  const state = parseIssueExecutionState(input.executionState);
  if (input.status === "in_review" && state?.status === "pending" &&
      state.currentParticipant?.type === "agent" && state.currentParticipant.agentId === input.targetAgentId) return true;
  return isWorkflowReviewReturn({
    previousState: issue.executionState,
    nextState: input.executionState,
    reviewerAgentId: actor.agentId,
    returnAgentId: input.targetAgentId,
    status: input.status,
  });
}

/**
 * A run that handed its own task to a person keeps running to finish its turn,
 * but it no longer owns the task. Reject its later task mutations, legacy or
 * native, so the person's task cannot be changed by the outgoing run.
 */
export function assertHandedOffRunTaskOwnership(
  run: {
    companyId: string;
    runtimeMode: string;
    resultJson?: Record<string, unknown> | null;
    contextSnapshot?: Record<string, unknown> | null;
  } | null | undefined,
  issue: {
    id: string;
    companyId: string;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    executionState?: unknown;
  },
  actorAgentId?: string,
) {
  if (!run || (run.runtimeMode !== "legacy" && run.runtimeMode !== "native") || run.companyId !== issue.companyId ||
      run.contextSnapshot?.issueId !== issue.id) return;
  const humanHandoff = issue.assigneeAgentId === null && Boolean(issue.assigneeUserId);
  // Agent-to-agent workflow handoff revocation is recorded only by legacy runs.
  const state = parseIssueExecutionState(issue.executionState);
  const currentParticipant = state?.status === "pending" && state.currentParticipant?.type === "agent"
    ? state.currentParticipant.agentId : null;
  const handedOffIssue = run.runtimeMode === "legacy" ? run.resultJson?.legacyWorkflowHandoffIssueId : undefined;
  const agentHandoff = Boolean(handedOffIssue === issue.id && actorAgentId && issue.assigneeAgentId &&
    issue.assigneeAgentId !== actorAgentId && currentParticipant !== actorAgentId);
  if (humanHandoff || agentHandoff) {
    throw forbidden(humanHandoff
      ? "This task is assigned to a human; the outgoing run can no longer change it"
      : "This task was handed to another agent; the outgoing run can no longer change it", {
      code: "issue_handed_off",
      issueId: issue.id,
    });
  }
}

/** Former name (legacy-run-task-ownership.ts); it now also covers native human handoff. */
export const assertLegacyRunTaskOwnership = assertHandedOffRunTaskOwnership;
