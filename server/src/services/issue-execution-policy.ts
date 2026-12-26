import { randomUUID } from "node:crypto";
import type {
  IssueExecutionDecision,
  IssueExecutionMonitorClearReason,
  IssueExecutionMonitorPolicy,
  IssueExecutionMonitorState,
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStagePrincipal,
  IssueExecutionState,
  IssueMonitorScheduledBy,
  IssueReviewAssessment,
  IssueReviewedCandidate,
  IssueStageCoverage,
} from "@paperclipai/shared";
import { issueExecutionPolicySchema, issueExecutionStateSchema } from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";
import { assessReviewProgress, assertReviewProgressOwner, assertCanChangeProgressReview, assertReviewProgressStateShape, type ReviewProgressSnapshot } from "./issue-review-progress.js";
import {
  applyCandidateSubmission,
  assertCandidateNotChangedWhilePending,
  buildApprovalCoverage,
  coverageReceiptLine,
  coveredStageIds,
  decisionEvidenceFromCoverage,
  decisionEvidenceFromState,
  coverageCountsInCycle,
  executionFence,
  firstUncoveredStage,
  REVIEW_CANDIDATE_CODES,
  sameCandidateIdentity,
  stageCovered,
  submissionIdentity,
  type CandidateSubmission,
  type DecisionEvidence,
  type ExecutionFence,
} from "./review-candidate.js";

type AssigneeLike = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type IssueLike = AssigneeLike & {
  status: string;
  responsibleUserId?: string | null;
  createdByUserId?: string | null;
  executionPolicy?: IssueExecutionPolicy | Record<string, unknown> | null;
  executionState?: IssueExecutionState | Record<string, unknown> | null;
  monitorNextCheckAt?: Date | null;
  monitorWakeRequestedAt?: Date | null;
  monitorLastTriggeredAt?: Date | null;
  monitorAttemptCount?: number | null;
  monitorNotes?: string | null;
  monitorScheduledBy?: string | null;
};

type ActorLike = {
  agentId?: string | null;
  userId?: string | null;
  runId?: string | null;
};

type RequestedAssigneePatch = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type TransitionInput = {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  previousPolicy?: IssueExecutionPolicy | null;
  requestedStatus?: string;
  requestedAssigneePatch: RequestedAssigneePatch;
  actor: ActorLike;
  allowBoardOverride?: boolean;
  commentBody?: string | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  monitorExplicitlyUpdated?: boolean;
  /**
   * The agent that receives a capped review before the human, already
   * resolved by the caller (`resolveReviewEscalationAgentId`): the task's
   * own setting or the company default, and only when that agent can run
   * now. Null or unset: a capped review goes to the human.
   */
  reviewEscalationAgentId?: string | null;
  /**
   * The company's default review escalation agent, already confirmed able to
   * run by the caller. Used only when a review stage has no eligible
   * participant, and never for the author under review or the acting agent.
   */
  fallbackReviewerAgentId?: string | null;
  reviewAssessment?: IssueReviewAssessment;
  /**
   * The candidate a submit names, already resolved and verified by the caller
   * (repository binding, document ownership). Undefined: a bare
   * `reviewRequest.candidateSha` is taken as declared with no repository,
   * which a submit refuses with `candidate_repository_unbound` (OP-F1).
   */
  candidateSubmission?: CandidateSubmission | null;
  /** Approve only: what the approver reviewed. */
  reviewedCandidate?: IssueReviewedCandidate | null;
  /**
   * The server will capture the writer's HEAD under the row lock and
   * recompute this submit, so a submit without a named candidate is not
   * refused here.
   */
  deferCandidateCapture?: boolean;
  now?: Date;
};

type TransitionResult = {
  patch: Record<string, unknown>;
  decision?: Pick<IssueExecutionDecision, "id" | "stageId" | "stageType" | "outcome" | "body"> & {
    /** Copied to the saved row by the one insert helper. Built here from the validated state, never from a request. */
    evidence: DecisionEvidence;
  };
  workflowControlledAssignment?: boolean;
  expectedReviewSnapshot?: ReviewProgressSnapshot;
  /** Recompared against the locked row before the write; a mismatch is a 409 with no side effects. */
  executionFence?: ExecutionFence;
  /** The submit routed without a candidate because the locked write captures one. */
  candidateCaptureDeferred?: boolean;
  /**
   * OP-F5: the fallback reviewer the transition was computed with, set by the
   * fallback wrapper even when only a later stage needed it, so the locked
   * re-route (X06) is computed with the same reviewers.
   */
  resolvedFallbackReviewerAgentId?: string;
  /** Set when the stage went to the fallback reviewer because none of its participants was eligible. */
  reviewerFallback?: { stageId: string; agentId: string };
};

export const NO_ELIGIBLE_STAGE_PARTICIPANT_CODE = "no_eligible_stage_participant";

function noEligibleParticipant(stage: IssueExecutionStage) {
  return unprocessable(`No eligible ${stage.type} participant is configured for this issue`,
    { code: NO_ELIGIBLE_STAGE_PARTICIPANT_CODE, stageId: stage.id, stageType: stage.type });
}

/**
 * The fallback reviewer for a review stage none of whose participants is
 * eligible: the given agent, unless it is the author whose work is under
 * review or the actor (who would then approve its own hand-off).
 */
export function selectReviewFallbackParticipant(input: {
  stage: Pick<IssueExecutionStage, "type">;
  fallbackAgentId: string | null | undefined;
  exclude: readonly (IssueExecutionStagePrincipal | null | undefined)[];
}): IssueExecutionStagePrincipal | null {
  const agentId = input.fallbackAgentId?.trim();
  if (!agentId || input.stage.type !== "review") return null;
  const candidate: IssueExecutionStagePrincipal = { type: "agent", agentId, userId: null };
  return input.exclude.some(principal => principalsEqual(principal ?? null, candidate)) ? null : candidate;
}

/**
 * Consecutive agent-initiated changes-requested rounds tolerated on one stage
 * before the pending review escalates to the responsible human. Policies can
 * override via `maxReviewRounds`; human decisions always reset the counter.
 */
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

const COMPLETED_STATUS: IssueExecutionState["status"] = "completed";
const PENDING_STATUS: IssueExecutionState["status"] = "pending";
const CHANGES_REQUESTED_STATUS: IssueExecutionState["status"] = "changes_requested";
const MONITOR_INVALID_MESSAGE = "Monitor can only be scheduled on issues assigned to an agent in in_progress or in_review";
const MONITOR_BOUNDS_EXHAUSTED_MESSAGE = "Monitor bounds are already exhausted";
const STAGE_DECISION_COMMENT_HINT = "Include the decision comment in the same PATCH request; prior comments are not considered.";
export const REDACTED_ISSUE_MONITOR_EXTERNAL_REF = "[redacted]";

function normalizeMonitorNotes(notes: string | null | undefined) {
  if (typeof notes !== "string") return null;
  const trimmed = notes.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeMonitorText(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function redactIssueMonitorExternalRef(value: string | null | undefined) {
  return normalizeMonitorText(value) ? REDACTED_ISSUE_MONITOR_EXTERNAL_REF : null;
}

function monitorMetadataFromPolicy(monitor: IssueExecutionMonitorPolicy) {
  return {
    kind: monitor.kind ?? null,
    serviceName: normalizeMonitorText(monitor.serviceName),
    externalRef: redactIssueMonitorExternalRef(monitor.externalRef),
    timeoutAt: monitor.timeoutAt ?? null,
    maxAttempts: monitor.maxAttempts ?? null,
    recoveryPolicy: monitor.recoveryPolicy ?? null,
  };
}

function monitorMetadataFromState(state: IssueExecutionMonitorState | null | undefined) {
  return {
    kind: state?.kind ?? null,
    serviceName: normalizeMonitorText(state?.serviceName),
    externalRef: redactIssueMonitorExternalRef(state?.externalRef),
    timeoutAt: state?.timeoutAt ?? null,
    maxAttempts: state?.maxAttempts ?? null,
    recoveryPolicy: state?.recoveryPolicy ?? null,
  };
}

function blankExecutionState(): IssueExecutionState {
  return {
    status: "idle",
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: null,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    monitor: null,
  };
}

function isoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function monitorStatesEqual(left: IssueExecutionMonitorState | null, right: IssueExecutionMonitorState | null): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function executionStateWithMonitor(
  stageState: IssueExecutionState | null,
  monitorState: IssueExecutionMonitorState | null,
): IssueExecutionState | null {
  if (!stageState && !monitorState) return null;
  const base = stageState ? { ...stageState } : blankExecutionState();
  return {
    ...base,
    monitor: monitorState,
  };
}

function derivePersistedMonitorState(input: {
  issue: IssueLike;
  state: IssueExecutionState | null;
  policy: IssueExecutionPolicy | null;
}): IssueExecutionMonitorState | null {
  const fromState = input.state?.monitor ?? null;
  const scheduledMonitor = input.policy?.monitor ?? null;
  const nextCheckAt = isoString(input.issue.monitorNextCheckAt) ?? scheduledMonitor?.nextCheckAt ?? fromState?.nextCheckAt ?? null;
  const lastTriggeredAt = isoString(input.issue.monitorLastTriggeredAt) ?? fromState?.lastTriggeredAt ?? null;
  const attemptCount = input.issue.monitorAttemptCount ?? fromState?.attemptCount ?? 0;
  const notes = scheduledMonitor?.notes ?? normalizeMonitorNotes(input.issue.monitorNotes) ?? fromState?.notes ?? null;
  const scheduledByRaw = input.issue.monitorScheduledBy ?? scheduledMonitor?.scheduledBy ?? fromState?.scheduledBy ?? null;
  const scheduledBy =
    scheduledByRaw === "assignee" || scheduledByRaw === "board" ? scheduledByRaw : null;
  const metadata = scheduledMonitor ? monitorMetadataFromPolicy(scheduledMonitor) : monitorMetadataFromState(fromState);

  if (nextCheckAt) {
    return {
      status: "scheduled",
      nextCheckAt,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      clearedAt: null,
      clearReason: null,
    };
  }

  if (fromState?.status === "cleared") {
    return {
      ...fromState,
      notes,
      scheduledBy,
      attemptCount,
      lastTriggeredAt,
      ...metadata,
    };
  }

  if (fromState?.status === "triggered" || lastTriggeredAt || attemptCount > 0) {
    return {
      status: "triggered",
      nextCheckAt: null,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      clearedAt: null,
      clearReason: null,
    };
  }

  return null;
}

function buildScheduledMonitorState(
  previous: IssueExecutionMonitorState | null,
  monitor: IssueExecutionMonitorPolicy,
): IssueExecutionMonitorState {
  return {
    status: "scheduled",
    nextCheckAt: monitor.nextCheckAt,
    lastTriggeredAt: previous?.lastTriggeredAt ?? null,
    attemptCount: previous?.attemptCount ?? 0,
    notes: monitor.notes ?? null,
    scheduledBy: monitor.scheduledBy,
    ...monitorMetadataFromPolicy(monitor),
    clearedAt: null,
    clearReason: null,
  };
}

function buildTriggeredMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  triggeredAt: Date;
}): IssueExecutionMonitorState {
  return {
    status: "triggered",
    nextCheckAt: null,
    lastTriggeredAt: input.triggeredAt.toISOString(),
    attemptCount: (input.previous?.attemptCount ?? 0) + 1,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    clearedAt: null,
    clearReason: null,
  };
}

function buildClearedMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt: Date;
}): IssueExecutionMonitorState {
  return {
    status: "cleared",
    nextCheckAt: null,
    lastTriggeredAt: input.previous?.lastTriggeredAt ?? null,
    attemptCount: input.previous?.attemptCount ?? 0,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    clearedAt: input.clearedAt.toISOString(),
    clearReason: input.clearReason,
  };
}

function issueAllowsMonitor(status: string, assigneeAgentId: string | null, assigneeUserId: string | null) {
  return Boolean(assigneeAgentId) && !assigneeUserId && (status === "in_progress" || status === "in_review");
}

function monitorClearReasonForIssue(
  status: string,
  assigneeAgentId: string | null,
  assigneeUserId: string | null,
): IssueExecutionMonitorClearReason | null {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  if (!issueAllowsMonitor(status, assigneeAgentId, assigneeUserId)) {
    if (assigneeUserId || !assigneeAgentId) return "invalid_assignee";
    return "invalid_status";
  }
  return null;
}

function parseMonitorDate(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function exhaustedMonitorClearReason(input: {
  monitor: IssueExecutionMonitorPolicy;
  attemptCount: number;
  now: Date;
}): IssueExecutionMonitorClearReason | null {
  const timeoutAt = parseMonitorDate(input.monitor.timeoutAt ?? null);
  if (timeoutAt && input.now.getTime() >= timeoutAt.getTime()) {
    return "timeout_exceeded";
  }
  const maxAttempts = input.monitor.maxAttempts ?? null;
  if (maxAttempts !== null && input.attemptCount >= maxAttempts) {
    return "max_attempts_exhausted";
  }
  return null;
}

function nextAssigneeIds(input: {
  issue: IssueLike;
  requestedAssigneePatch: RequestedAssigneePatch;
  stagePatch: Record<string, unknown>;
}) {
  const assigneeAgentId =
    input.stagePatch.assigneeAgentId !== undefined
      ? (input.stagePatch.assigneeAgentId as string | null)
      : input.requestedAssigneePatch.assigneeAgentId !== undefined
        ? input.requestedAssigneePatch.assigneeAgentId ?? null
        : input.issue.assigneeAgentId ?? null;
  const assigneeUserId =
    input.stagePatch.assigneeUserId !== undefined
      ? (input.stagePatch.assigneeUserId as string | null)
      : input.requestedAssigneePatch.assigneeUserId !== undefined
        ? input.requestedAssigneePatch.assigneeUserId ?? null
        : input.issue.assigneeUserId ?? null;
  return { assigneeAgentId, assigneeUserId };
}

export function stripMonitorFromExecutionPolicy(policy: IssueExecutionPolicy | null): IssueExecutionPolicy | null {
  if (!policy) return null;
  if (!policy.monitor) return policy;
  const { monitor: _monitor, ...remainingPolicy } = policy;
  return normalizeIssueExecutionPolicy(remainingPolicy);
}

export function setIssueExecutionPolicyMonitorScheduledBy(
  policy: IssueExecutionPolicy | null,
  scheduledBy: IssueMonitorScheduledBy,
): IssueExecutionPolicy | null {
  if (!policy?.monitor) return policy;
  return {
    ...policy,
    monitor: {
      ...policy.monitor,
      scheduledBy,
    },
  };
}

export function normalizeIssueExecutionPolicy(input: unknown): IssueExecutionPolicy | null {
  if (input == null) return null;
  const parsed = issueExecutionPolicySchema.safeParse(input);
  if (!parsed.success) {
    throw unprocessable("Invalid execution policy", parsed.error.flatten());
  }

  const stages = parsed.data.stages
    .map((stage) => {
      const participants: IssueExecutionStage["participants"] = stage.participants
        .map((participant) => ({
          id: participant.id ?? randomUUID(),
          type: participant.type,
          agentId: participant.type === "agent" ? participant.agentId ?? null : null,
          userId: participant.type === "user" ? participant.userId ?? null : null,
        }))
        .filter((participant) => (participant.type === "agent" ? Boolean(participant.agentId) : Boolean(participant.userId)));

      const dedupedParticipants: IssueExecutionStage["participants"] = [];
      const seen = new Set<string>();
      for (const participant of participants) {
        const key = participant.type === "agent" ? `agent:${participant.agentId}` : `user:${participant.userId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        dedupedParticipants.push(participant);
      }

      if (dedupedParticipants.length === 0) return null;
      return {
        id: stage.id ?? randomUUID(),
        type: stage.type,
        approvalsNeeded: 1 as const,
        participants: dedupedParticipants,
      };
    })
    .filter((stage): stage is NonNullable<typeof stage> => stage !== null);

  const monitor = parsed.data.monitor
    ? {
      nextCheckAt: parsed.data.monitor.nextCheckAt,
      notes: normalizeMonitorNotes(parsed.data.monitor.notes),
      scheduledBy: parsed.data.monitor.scheduledBy,
      kind: parsed.data.monitor.kind ?? null,
      serviceName: normalizeMonitorText(parsed.data.monitor.serviceName),
      externalRef: redactIssueMonitorExternalRef(parsed.data.monitor.externalRef),
      timeoutAt: parsed.data.monitor.timeoutAt ?? null,
      maxAttempts: parsed.data.monitor.maxAttempts ?? null,
      recoveryPolicy: parsed.data.monitor.recoveryPolicy ?? null,
    }
    : null;

  const reviewPreset = parsed.data.reviewPreset;
  const authorizationPolicy = parsed.data.authorizationPolicy;

  if (stages.length === 0 && !monitor && !reviewPreset && !authorizationPolicy
    && parsed.data.maxReviewRounds == null && !parsed.data.reviewGuard && !parsed.data.requiredQualityReview) return null;

  return {
    mode: parsed.data.mode ?? "normal",
    commentRequired: true,
    stages,
    ...(parsed.data.requiredQualityReview ? { requiredQualityReview: parsed.data.requiredQualityReview } : {}),
    ...(monitor ? { monitor } : {}),
    ...(reviewPreset ? { reviewPreset } : {}),
    ...(authorizationPolicy ? { authorizationPolicy } : {}),
    ...(parsed.data.reviewGuard ? { reviewGuard: parsed.data.reviewGuard } : {}),
    ...(parsed.data.maxReviewRounds != null ? { maxReviewRounds: parsed.data.maxReviewRounds } : {}),
    // An explicit null is kept: it means "no agent for this task", even when the company has a default.
    ...(parsed.data.reviewEscalationAgentId !== undefined ? { reviewEscalationAgentId: parsed.data.reviewEscalationAgentId } : {}),
  };
}

export function parseIssueExecutionState(input: unknown): IssueExecutionState | null {
  if (input == null) return null;
  const parsed = issueExecutionStateSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data;
}

export function assigneePrincipal(input: AssigneeLike): IssueExecutionStagePrincipal | null {
  if (input.assigneeAgentId) {
    return { type: "agent", agentId: input.assigneeAgentId, userId: null };
  }
  if (input.assigneeUserId) {
    return { type: "user", userId: input.assigneeUserId, agentId: null };
  }
  return null;
}

function actorPrincipal(actor: ActorLike): IssueExecutionStagePrincipal | null {
  if (actor.agentId) return { type: "agent", agentId: actor.agentId, userId: null };
  if (actor.userId) return { type: "user", userId: actor.userId, agentId: null };
  return null;
}

function principalsEqual(a: IssueExecutionStagePrincipal | null, b: IssueExecutionStagePrincipal | null): boolean {
  if (!a || !b) return false;
  if (a.type !== b.type) return false;
  return a.type === "agent" ? a.agentId === b.agentId : a.userId === b.userId;
}

function resolveMaxReviewRounds(policy: IssueExecutionPolicy | null): number {
  const configured = policy?.maxReviewRounds;
  return typeof configured === "number" && configured > 0 ? configured : DEFAULT_MAX_REVIEW_ROUNDS;
}

/** Progress mode never inherits the legacy default total-round cap. */
function reviewLimitReached(policy: IssueExecutionPolicy | null, state: IssueExecutionState | null): boolean {
  if (state?.reviewEscalated) return true;
  if (policy?.reviewGuard) {
    return (state?.reviewProgress?.stalledRounds ?? 0) >= policy.reviewGuard.maxStalledRounds ||
      (policy.maxReviewRounds != null && (state?.changesRequestedCount ?? 0) >= resolveMaxReviewRounds(policy));
  }
  return (state?.changesRequestedCount ?? 0) >= resolveMaxReviewRounds(policy);
}

export function isOwnerReviewHold(policy: IssueExecutionPolicy | null, state: IssueExecutionState | null): boolean {
  if (state?.status !== "pending") return false;
  if (state.reviewEscalated) return true;
  const stage = policy && findStageById(policy, state.currentStageId);
  return Boolean(stage && state.currentParticipant?.type === "user" &&
    !stageHasParticipant(stage, state.currentParticipant) && reviewLimitReached(policy, state));
}

/**
 * The human a review stage escalates to when agents exhaust their
 * changes-requested rounds. Without one the loop keeps handing back to the
 * return assignee (pre-existing behavior) rather than stalling the stage.
 */
function reviewEscalationUserId(issue: IssueLike): string | null {
  const responsible = issue.responsibleUserId?.trim();
  if (responsible) return responsible;
  const creator = issue.createdByUserId?.trim();
  if (creator) return creator;
  return null;
}

/**
 * The optional agent that receives a capped review before the human does.
 * Progress-guarded policies keep their owner-only escalation.
 */
function reviewEscalationAgent(policy: IssueExecutionPolicy | null, resolvedAgentId: string | null | undefined): IssueExecutionStagePrincipal | null {
  const agentId = policy?.reviewGuard ? null : resolvedAgentId?.trim();
  return agentId ? { type: "agent", agentId, userId: null } : null;
}

function findStageById(policy: IssueExecutionPolicy, stageId: string | null | undefined) {
  if (!stageId) return null;
  return policy.stages.find((stage) => stage.id === stageId) ?? null;
}

function selectStageParticipant(
  stage: IssueExecutionStage,
  opts?: {
    preferred?: IssueExecutionStagePrincipal | null;
    exclude?: readonly (IssueExecutionStagePrincipal | null | undefined)[];
  },
): IssueExecutionStagePrincipal | null {
  const participants = stage.participants.filter((participant) =>
    !(opts?.exclude ?? []).some((excluded) => principalsEqual(participant, excluded ?? null)));
  if (participants.length === 0) return null;
  if (opts?.preferred) {
    const preferred = participants.find((participant) => principalsEqual(participant, opts.preferred ?? null));
    if (preferred) return preferred;
  }
  const first = participants[0];
  return first ? { type: first.type, agentId: first.agentId ?? null, userId: first.userId ?? null } : null;
}

function stageHasParticipant(stage: IssueExecutionStage, participant: IssueExecutionStagePrincipal | null): boolean {
  if (!participant) return false;
  return stage.participants.some((candidate) => principalsEqual(candidate, participant));
}

/** Everyone who authored this review cycle (H2): never a reviewer of it. */
function cycleAuthors(state: IssueExecutionState | null, author: IssueExecutionStagePrincipal | null = state?.returnAssignee ?? null) {
  return [author, ...(state?.priorAuthors ?? [])];
}

/**
 * H2: an authorized reassignment while changes are requested makes the new
 * assignee the author. The replaced author stays excluded from review for the
 * rest of the cycle. No stage keeps an approval the new author gave, and
 * after a reassignment only whole reviews by non-authors count (SR-834-2).
 */
function rebindChangesRequestedAuthor(state: IssueExecutionState, author: IssueExecutionStagePrincipal): IssueExecutionState {
  const priorAuthors = cycleAuthors(state).filter((prior): prior is IssueExecutionStagePrincipal => Boolean(prior) &&
    !principalsEqual(prior, author))
    .filter((prior, index, all) => all.findIndex((other) => principalsEqual(other, prior)) === index);
  const byAuthor = (coverage: IssueStageCoverage) => author.type === "agent"
    ? coverage.actorAgentId === author.agentId
    : coverage.actorUserId === author.userId;
  const rebound = { returnAssignee: author, priorAuthors };
  return {
    ...state,
    ...rebound,
    // SR-834-2: only a whole review by none of the cycle's authors stays.
    ...(state.stageCoverage
      ? { stageCoverage: Object.fromEntries(Object.entries(state.stageCoverage)
        .filter(([, coverage]) => !byAuthor(coverage) && coverageCountsInCycle(coverage, rebound))) }
      : {}),
    // F1: nor may it underwrite a later delta review.
    ...(state.priorCoverage
      ? { priorCoverage: Object.fromEntries(Object.entries(state.priorCoverage).filter(([, coverage]) => !byAuthor(coverage))) }
      : {}),
  };
}

function patchForPrincipal(principal: IssueExecutionStagePrincipal | null) {
  if (!principal) {
    return { assigneeAgentId: null, assigneeUserId: null };
  }
  return principal.type === "agent"
    ? { assigneeAgentId: principal.agentId ?? null, assigneeUserId: null }
    : { assigneeAgentId: null, assigneeUserId: principal.userId ?? null };
}

/**
 * Task-scoped review state every builder carries (target 5): the candidate and
 * its coverage, the return assignee and the round count. Stage-scoped flags
 * (reviewProgress, escalation) are scoped by buildPendingState instead.
 */
function carryTaskScopedReviewState(previous: IssueExecutionState | null) {
  return {
    returnAssignee: previous?.returnAssignee ?? null,
    ...(previous?.priorAuthors?.length ? { priorAuthors: previous.priorAuthors } : {}),
    changesRequestedCount: previous?.changesRequestedCount ?? 0,
    ...(previous?.candidate !== undefined ? { candidate: previous.candidate } : {}),
    ...(previous?.stageCoverage !== undefined ? { stageCoverage: previous.stageCoverage } : {}),
    ...(previous?.priorCoverage !== undefined ? { priorCoverage: previous.priorCoverage } : {}),
    ...(previous?.reviewAttemptId !== undefined ? { reviewAttemptId: previous.reviewAttemptId } : {}),
  };
}

function buildCompletedState(previous: IssueExecutionState | null): IssueExecutionState {
  return {
    ...carryTaskScopedReviewState(previous),
    status: COMPLETED_STATUS,
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    reviewRequest: null,
    sourceReviewCapture: previous?.sourceReviewCapture ?? null,
    // Derived from coverage by the caller; never trusted as input.
    completedStageIds: previous?.completedStageIds ?? [],
    lastDecisionId: previous?.lastDecisionId ?? null,
    lastDecisionOutcome: "approved",
    monitor: previous?.monitor ?? null,
  };
}

function buildPendingState(input: {
  previous: IssueExecutionState | null;
  stage: IssueExecutionStage;
  stageIndex: number;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  changesRequestedCount?: number;
  fallback?: boolean;
  preserveAttemptId?: boolean;
}): IssueExecutionState {
  // A fallback reviewer re-pended on the same stage stays marked as one.
  const fallback = input.fallback || Boolean(input.previous?.reviewFallbackParticipant &&
    input.previous.currentStageId === input.stage.id && principalsEqual(input.previous.currentParticipant, input.participant));
  const preserveAttemptId =
    input.preserveAttemptId === true &&
    input.previous?.status === PENDING_STATUS &&
    input.previous.currentStageId === input.stage.id &&
    principalsEqual(input.previous.currentParticipant, input.participant);
  return {
    ...carryTaskScopedReviewState(input.previous),
    status: PENDING_STATUS,
    currentStageId: input.stage.id,
    currentStageAttemptId: preserveAttemptId
      ? (input.previous?.currentStageAttemptId ?? null)
      : randomUUID(),
    currentStageIndex: input.stageIndex,
    currentStageType: input.stage.type,
    currentParticipant: input.participant,
    returnAssignee: input.returnAssignee,
    reviewRequest: input.reviewRequest ?? null,
    sourceReviewCapture: input.previous?.sourceReviewCapture ?? null,
    completedStageIds: input.previous?.completedStageIds ?? [],
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    changesRequestedCount: input.changesRequestedCount ?? input.previous?.changesRequestedCount ?? 0,
    ...(input.previous?.reviewProgress?.stageId === input.stage.id ? { reviewProgress: input.previous.reviewProgress } : {}),
    ...(input.previous?.reviewEscalated && input.previous.currentStageId === input.stage.id ? { reviewEscalated: true } : {}),
    ...(input.previous?.reviewEscalationAgentUsed && input.previous.currentStageId === input.stage.id ? { reviewEscalationAgentUsed: true } : {}),
    ...(fallback ? { reviewFallbackParticipant: true } : {}),
  };
}

function buildChangesRequestedState(
  previous: IssueExecutionState,
  currentStage: IssueExecutionStage,
  changesRequestedCount: number,
  /**
   * Set when the deciding reviewer was an escalation target, so the next round
   * returns to a configured reviewer. Null when none is eligible: the next
   * submission then selects a reviewer the way a first submission does.
   */
  replaceParticipant?: { participant: IssueExecutionStagePrincipal | null },
): IssueExecutionState {
  return {
    ...previous,
    ...(replaceParticipant ? { currentParticipant: replaceParticipant.participant } : {}),
    status: CHANGES_REQUESTED_STATUS,
    currentStageId: currentStage.id,
    currentStageAttemptId: null,
    currentStageType: currentStage.type,
    reviewRequest: null,
    lastDecisionOutcome: "changes_requested",
    changesRequestedCount,
    ...(previous.reviewEscalated ? { reviewEscalated: false } : {}),
  };
}

function buildPendingStagePatch(input: {
  patch: Record<string, unknown>;
  previous: IssueExecutionState | null;
  policy: IssueExecutionPolicy;
  stage: IssueExecutionStage;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  changesRequestedCount?: number;
  fallback?: boolean;
  preserveAttemptId?: boolean;
}) {
  input.patch.status = "in_review";
  Object.assign(input.patch, patchForPrincipal(input.participant));
  input.patch.executionState = buildPendingState({
    previous: input.previous,
    stage: input.stage,
    stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === input.stage.id),
    participant: input.participant,
    returnAssignee: input.returnAssignee,
    reviewRequest: input.reviewRequest,
    changesRequestedCount: input.changesRequestedCount,
    fallback: input.fallback,
    preserveAttemptId: input.preserveAttemptId,
  });
}

function clearExecutionStatePatch(input: {
  patch: Record<string, unknown>;
  issueStatus: string;
  requestedStatus?: string;
  returnAssignee: IssueExecutionStagePrincipal | null;
}) {
  input.patch.executionState = null;
  if (input.requestedStatus === undefined && input.issueStatus === "in_review" && input.returnAssignee) {
    input.patch.status = "in_progress";
    Object.assign(input.patch, patchForPrincipal(input.returnAssignee));
  }
}

export function assertExpectedExecutionStageMatch(input: {
  executionState: unknown;
  expectedStageId: string;
  expectedStageAttemptId?: string | null;
  actor: ActorLike;
}): void {
  const state = parseIssueExecutionState(input.executionState);
  const currentStageAttemptId = state?.currentStageAttemptId ?? null;
  if (
    !state ||
    state.status !== PENDING_STATUS ||
    state.currentStageId !== input.expectedStageId ||
    (input.expectedStageAttemptId !== undefined && currentStageAttemptId !== input.expectedStageAttemptId)
  ) {
    throw conflict("This review or approval stage has changed. Refresh the task to see its current state.", {
      code: "execution_stage_changed",
      expectedExecutionStageId: input.expectedStageId,
      ...(input.expectedStageAttemptId !== undefined
        ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
        : {}),
      currentStageId: state?.currentStageId ?? null,
      currentStageAttemptId,
      currentStageStatus: state?.status ?? null,
    });
  }
  const actor = actorPrincipal(input.actor);
  if (!state.currentParticipant || !principalsEqual(state.currentParticipant, actor)) {
    throw conflict("You are no longer the active reviewer or approver for this stage.", {
      code: "execution_stage_participant_mismatch",
      expectedExecutionStageId: input.expectedStageId,
      ...(input.expectedStageAttemptId !== undefined
        ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
        : {}),
    });
  }
}

function applyIssueExecutionStageTransition(input: TransitionInput): TransitionResult {
  const patch: Record<string, unknown> = {};
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentAssignee = assigneePrincipal(input.issue);
  const actor = actorPrincipal(input.actor);
  const requestedAssigneePatchProvided =
    input.requestedAssigneePatch.assigneeAgentId !== undefined || input.requestedAssigneePatch.assigneeUserId !== undefined;
  const explicitAssignee = assigneePrincipal(input.requestedAssigneePatch);
  const currentStage = input.policy ? findStageById(input.policy, existingState?.currentStageId) : null;
  const requestedStatus = input.requestedStatus;
  const activeStage = currentStage && existingState?.status === PENDING_STATUS ? currentStage : null;
  const effectiveReviewRequest = input.reviewRequest === undefined
    ? existingState?.reviewRequest ?? null
    : input.reviewRequest;
  const now = input.now ?? new Date();
  const submission: CandidateSubmission | null = input.candidateSubmission !== undefined
    ? input.candidateSubmission
    : input.reviewRequest?.candidateSha
      ? { kind: "git_commit", sha: input.reviewRequest.candidateSha, repositoryId: null, verification: "declared" }
      : null;

  if (!input.policy) {
    if (existingState) {
      patch.executionState = null;
      if (input.issue.status === "in_review" && existingState.returnAssignee) {
        patch.status = "in_progress";
        Object.assign(patch, patchForPrincipal(existingState.returnAssignee));
      }
    }
    return { patch };
  }

  if (
    (input.issue.status === "done" || input.issue.status === "cancelled") &&
    requestedStatus &&
    requestedStatus !== "done" &&
    requestedStatus !== "cancelled"
  ) {
    patch.executionState = null;
    return { patch };
  }

  if (existingState?.currentStageId && !currentStage) {
    // The stored stage id no longer resolves against the (possibly just
    // replaced) policy — e.g. the caller PATCHed a brand-new executionPolicy
    // in the same request that regenerated stage ids. When a review cycle is
    // genuinely live (pending, or awaiting the assignee's response to
    // changes requested), letting `done` ride along on that request would
    // silently drop the cycle and mark the issue complete through a review
    // that never ran — so `done` is rejected. Every other requested status,
    // including a board cancellation that deliberately abandons the cycle,
    // keeps the established clear/return-to-executor behavior below, exactly
    // like a bare policy edit with no requested status.
    const hasLiveReviewCycle =
      existingState.status === PENDING_STATUS || existingState.status === CHANGES_REQUESTED_STATUS;
    if (hasLiveReviewCycle && requestedStatus === "done") {
      throw unprocessable(
        "This issue has an unexecuted review stage from a live review cycle. Resolve the review before marking it done.",
        { code: "unexecuted_review_stage" },
      );
    }
    clearExecutionStatePatch({
      patch,
      issueStatus: input.issue.status,
      requestedStatus,
      returnAssignee: existingState.returnAssignee,
    });
    return { patch };
  }

  if (activeStage) {
    assertCandidateNotChangedWhilePending(existingState!, submission);
    const configuredParticipant =
      existingState?.currentParticipant ??
      selectStageParticipant(activeStage, {
        exclude: cycleAuthors(existingState),
      });
    const activeFallback = configuredParticipant ? null : selectReviewFallbackParticipant({ stage: activeStage,
      fallbackAgentId: input.fallbackReviewerAgentId, exclude: [...cycleAuthors(existingState), actor] });
    const currentParticipant = configuredParticipant ?? activeFallback;
    if (!currentParticipant) {
      throw noEligibleParticipant(activeStage);
    }
    // The fallback reviewer holds the stage like a configured participant.
    const fallbackHeld = Boolean(activeFallback) || Boolean(existingState?.reviewFallbackParticipant &&
      principalsEqual(existingState.currentParticipant, currentParticipant));

    // An escalated review is deliberately held by a human who is not in the
    // stage's configured participants. Re-selecting a configured (agent)
    // participant would silently undo the escalation on the next unrelated
    // PATCH, so the hold is sticky until the escalated human decides — their
    // own decisions fall through to the participant decision branch below.
    const escalationAgentHold =
      currentParticipant.type === "agent" &&
      // Read from the saved state, not the current setting: an agent that
      // was handed the review keeps it if the setting changes or it is paused.
      existingState?.reviewEscalationAgentUsed === true &&
      !input.policy.reviewGuard &&
      !stageHasParticipant(activeStage, currentParticipant);
    const escalatedHold =
      (currentParticipant.type === "user" || escalationAgentHold) &&
      !stageHasParticipant(activeStage, currentParticipant) &&
      reviewLimitReached(input.policy.reviewGuard || input.previousPolicy?.reviewGuard
        ? input.previousPolicy ?? input.policy : input.policy, existingState);
    if (escalatedHold && !principalsEqual(currentParticipant, actor)) {
      // An empty patch would not override the caller's own requested fields,
      // so a status or assignee change from a non-escalated actor must be
      // rejected outright — mirroring the "only the active participant can
      // advance" rule below — and a drifted assignee must be re-asserted
      // rather than left pointing away from the escalated human.
      const attemptedAdvanceDuringHold =
        (requestedStatus !== undefined && requestedStatus !== "in_review") ||
        (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
      if (attemptedAdvanceDuringHold) {
        throw unprocessable("Only the escalated reviewer can advance the current execution stage");
      }
      const holdDrifted =
        input.issue.status !== "in_review" ||
        !principalsEqual(currentAssignee, currentParticipant);
      if (holdDrifted || (!escalationAgentHold && (input.policy.reviewGuard || input.previousPolicy?.reviewGuard) && !existingState?.reviewEscalated)) {
        patch.status = "in_review";
        Object.assign(patch, patchForPrincipal(currentParticipant));
        patch.executionState = buildPendingState({
          previous: escalationAgentHold ? existingState! : { ...existingState!, reviewEscalated: true },
          stage: activeStage,
          stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === activeStage.id),
          participant: currentParticipant,
          returnAssignee: existingState?.returnAssignee ?? null,
          reviewRequest: effectiveReviewRequest,
          preserveAttemptId: true,
        });
      }
      return { patch };
    }
    if (!escalatedHold && !fallbackHeld && !stageHasParticipant(activeStage, currentParticipant)) {
      const participant = selectStageParticipant(activeStage, {
        preferred: explicitAssignee ?? existingState?.currentParticipant ?? null,
        exclude: cycleAuthors(existingState),
      });
      if (!participant) {
        clearExecutionStatePatch({
          patch,
          issueStatus: input.issue.status,
          requestedStatus,
          returnAssignee: existingState?.returnAssignee ?? null,
        });
        return { patch };
      }

      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant,
        returnAssignee: existingState?.returnAssignee ?? currentAssignee ?? actor,
        reviewRequest: effectiveReviewRequest,
      });
      return {
        patch,
        workflowControlledAssignment: true,
      };
    }

    if (principalsEqual(currentParticipant, actor)) {
      if (requestedStatus === "done") {
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Approving a review or approval stage requires a comment. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        const decisionId = randomUUID();
        const coverage = buildApprovalCoverage({ stage: activeStage, state: existingState!, echo: input.reviewedCandidate,
          actor: { ...input.actor, agentId: actor?.type === "agent" ? actor.agentId : null }, decisionId, now,
          authors: cycleAuthors(existingState) });
        // Approval keeps the round count (target 5); only a human or escalation ruling resets it.
        const approvedState = buildCompletedState({
          ...existingState!,
          stageCoverage: { ...(existingState!.stageCoverage ?? {}), [activeStage.id]: coverage },
        });
        // Completion gate (X04): every stage must be covered at the current
        // candidate. Otherwise route to the first uncovered stage in policy
        // order, wherever it is. Coverage is keyed to the stage policy and the
        // generation, so regenerated stage ids (#7893) re-run once and then bind.
        const nextStage = firstUncoveredStage(input.policy, approvedState);
        const activeIndex = input.policy.stages.findIndex((stage) => stage.id === activeStage.id);
        const routeReason = nextStage && input.policy.stages.indexOf(nextStage) < activeIndex ? "uncovered_required_stage" : null;
        const decisionBody = `${input.commentBody.trim()}\n\n${coverageReceiptLine(coverage, { nextStageId: nextStage?.id ?? null, reason: routeReason })}`;

        if (!nextStage) {
          patch.executionState = approvedState;
          return {
            patch,
            decision: {
              id: decisionId,
              stageId: activeStage.id,
              stageType: activeStage.type,
              outcome: "approved",
              body: decisionBody,
              evidence: decisionEvidenceFromCoverage(coverage, existingState),
            },
          };
        }

        const configuredNextParticipant = selectStageParticipant(nextStage, {
          preferred: explicitAssignee,
          exclude: cycleAuthors(existingState),
        });
        const nextFallback = configuredNextParticipant ? null : selectReviewFallbackParticipant({ stage: nextStage,
          fallbackAgentId: input.fallbackReviewerAgentId, exclude: [...cycleAuthors(existingState), actor] });
        const participant = configuredNextParticipant ?? nextFallback;
        if (!participant) {
          throw noEligibleParticipant(nextStage);
        }

        buildPendingStagePatch({
          patch,
          previous: approvedState,
          policy: input.policy,
          stage: nextStage,
          participant,
          returnAssignee: existingState?.returnAssignee ?? currentAssignee ?? actor,
          reviewRequest: input.reviewRequest ?? null,
          fallback: Boolean(nextFallback),
        });
        return {
          patch,
          decision: {
            id: decisionId,
            stageId: activeStage.id,
            stageType: activeStage.type,
            outcome: "approved",
            body: decisionBody,
            evidence: decisionEvidenceFromCoverage(coverage, existingState),
          },
          workflowControlledAssignment: true,
          ...(nextFallback ? { reviewerFallback: { stageId: nextStage.id, agentId: nextFallback.agentId! } } : {}),
        };
      }

      if (
        input.allowBoardOverride &&
        requestedStatus &&
        requestedStatus !== "in_review" &&
        requestedStatus !== "in_progress"
      ) {
        patch.executionState = null;
        return { patch };
      }

      if (requestedStatus && requestedStatus !== "in_review") {
        if (!input.commentBody?.trim()) {
          throw unprocessable(`Requesting changes requires a comment. ${STAGE_DECISION_COMMENT_HINT}`);
        }
        if (!existingState?.returnAssignee) {
          throw unprocessable("This execution stage has no return assignee");
        }
        const decision = {
          id: randomUUID(),
          stageId: activeStage.id,
          stageType: activeStage.type,
          outcome: "changes_requested" as const,
          body: input.commentBody.trim(),
          evidence: decisionEvidenceFromState(existingState),
        };
        // Human decisions reset the round counter: the cap exists to stop
        // unattended agent↔agent ping-pong, not to limit human review.
        const actorIsHuman = actor?.type === "user";
        // The escalation agent's ruling does the same, once: it was asked to
        // settle the review, so the reviewer starts a fresh set of rounds. The
        // agent stays marked as used, so the next cap goes to the human.
        const escalationAgentDecided = escalationAgentHold;
        const nextRounds = actorIsHuman || escalationAgentDecided ? 0 : (existingState.changesRequestedCount ?? 0) + 1;
        const progress = input.policy.reviewGuard ? assessReviewProgress({
          state: existingState, stageId: activeStage.id, assessment: input.reviewAssessment, humanDecision: actorIsHuman,
        }) : null;
        const reviewState = progress ? { ...existingState, reviewProgress: progress } : existingState;
        if (progress) decision.body += `\n\nReview progress receipt: ${JSON.stringify({
          reviewer: actor, baselineDecisionId: existingState.lastDecisionId,
          assessment: input.reviewAssessment ?? null, stalledRounds: progress.stalledRounds,
        })}`;
        const limitReached = progress
          ? progress.stalledRounds >= input.policy.reviewGuard!.maxStalledRounds ||
            (input.policy.maxReviewRounds != null && nextRounds >= resolveMaxReviewRounds(input.policy))
          : nextRounds >= resolveMaxReviewRounds(input.policy);
        // The caller confirms the named agent exists and can run; unconfirmed
        // or unavailable falls through to the human. An agent that already
        // reviews this stage is not an independent escalation target.
        const escalationAgent = reviewEscalationAgent(input.policy, input.reviewEscalationAgentId);
        if (!actorIsHuman && limitReached && !escalationAgentDecided && escalationAgent &&
            !existingState.reviewEscalationAgentUsed &&
            !stageHasParticipant(activeStage, escalationAgent) &&
            !principalsEqual(escalationAgent, actor) &&
            !cycleAuthors(existingState).some((author) => principalsEqual(escalationAgent, author))) {
          // Rounds exhausted: the named agent gets one decision before the human.
          buildPendingStagePatch({
            patch,
            previous: { ...reviewState, reviewEscalationAgentUsed: true },
            policy: input.policy,
            stage: activeStage,
            participant: escalationAgent,
            returnAssignee: existingState.returnAssignee,
            reviewRequest: effectiveReviewRequest,
            changesRequestedCount: nextRounds,
          });
          return { patch, decision, workflowControlledAssignment: true };
        }
        if (!actorIsHuman && limitReached && !escalationAgentDecided) {
          const escalationUserId = reviewEscalationUserId(input.issue);
          if (!escalationUserId && progress) {
            throw unprocessable("Review progress limit reached without an escalation owner", { code: "review_progress_owner_required" });
          }
          if (escalationUserId) {
            // Rounds exhausted: keep the stage pending but hand it to the
            // responsible human instead of bouncing back to the implementer.
            // The recorded changes-requested decision carries the reviewer's
            // reasoning; the human approves, requests changes (resetting the
            // counter), or re-scopes.
            buildPendingStagePatch({
              patch,
              previous: progress ? { ...reviewState, reviewEscalated: true } : reviewState,
              policy: input.policy,
              stage: activeStage,
              participant: { type: "user", agentId: null, userId: escalationUserId },
              returnAssignee: existingState.returnAssignee,
              reviewRequest: effectiveReviewRequest,
              changesRequestedCount: nextRounds,
            });
            return {
              patch,
              decision,
              workflowControlledAssignment: true,
            };
          }
        }
        patch.status = "in_progress";
        Object.assign(patch, patchForPrincipal(existingState.returnAssignee));
        // An escalation target is not the stage's reviewer. Once it has decided,
        // the next round belongs to a configured reviewer again.
        const nextReviewer = stageHasParticipant(activeStage, currentParticipant) ? undefined
          : { participant: selectStageParticipant(activeStage, { exclude: cycleAuthors(existingState) }) };
        patch.executionState = buildChangesRequestedState(
          actorIsHuman && reviewState.reviewEscalationAgentUsed ? { ...reviewState, reviewEscalationAgentUsed: false } : reviewState,
          activeStage, nextRounds, nextReviewer);
        return {
          patch,
          decision,
          workflowControlledAssignment: true,
        };
      }
    }

    const attemptedStageAdvance =
      (requestedStatus !== undefined && requestedStatus !== "in_review") ||
      (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
    const stageStateDrifted =
      input.issue.status !== "in_review" ||
      !principalsEqual(currentAssignee, currentParticipant) ||
      !principalsEqual(existingState?.currentParticipant ?? null, currentParticipant);

    if (input.allowBoardOverride && attemptedStageAdvance) {
      if (requestedStatus !== undefined && requestedStatus !== "in_review") {
        patch.executionState = null;
        return { patch };
      }
      // Assignee-only override: the issue stays in_review, so clearing the
      // execution state would strand it with no participant or return
      // assignment. Re-pend the stage when the board's chosen assignee is an
      // eligible stage participant; otherwise (unassign or a non-participant)
      // dissolve the review — storing an ineligible participant would be
      // silently replaced by the stage-membership repair on the next
      // transition.
      if (explicitAssignee && stageHasParticipant(activeStage, explicitAssignee)) {
        buildPendingStagePatch({
          patch,
          previous: existingState,
          policy: input.policy,
          stage: activeStage,
          participant: explicitAssignee,
          returnAssignee: existingState?.returnAssignee ?? currentAssignee ?? actor,
          reviewRequest: effectiveReviewRequest,
        });
        return { patch };
      }
      patch.executionState = null;
      if (input.issue.status === "in_review") {
        patch.status = "in_progress";
      }
      return { patch };
    }

    if (attemptedStageAdvance && !stageStateDrifted) {
      throw unprocessable("Only the active reviewer or approver can advance the current execution stage");
    }

    if (stageStateDrifted) {
      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant: currentParticipant,
        returnAssignee: existingState?.returnAssignee ?? currentAssignee ?? actor,
        reviewRequest: effectiveReviewRequest,
        fallback: Boolean(activeFallback),
        preserveAttemptId: true,
      });
      return {
        patch,
        workflowControlledAssignment: true,
        ...(activeFallback ? { reviewerFallback: { stageId: activeStage.id, agentId: activeFallback.agentId! } } : {}),
      };
    }

    return { patch };
  }

  const shouldStartWorkflow =
    requestedStatus === "done" ||
    requestedStatus === "in_review";

  // H2: reassigning a task whose changes were requested hands the work to a
  // new author, so the submitter check and reviewer exclusion follow it. The
  // caller authorizes the assignment. With a submit, the assignee names the
  // preferred reviewer instead, so the author is not rebound there.
  if (existingState?.status === CHANGES_REQUESTED_STATUS && !shouldStartWorkflow && explicitAssignee &&
      !principalsEqual(explicitAssignee, existingState.returnAssignee)) {
    patch.executionState = rebindChangesRequestedAuthor(existingState, explicitAssignee);
  }

  if (!shouldStartWorkflow || input.policy.stages.length === 0) {
    return { patch };
  }

  // A workflow whose execution already completed is terminal for approve/done:
  // closing the issue must not restart the chain at the first stage (#7893).
  // A6: only while the issue is already done, or the candidate is unchanged
  // and still covered, so no path can close the issue at a new revision here.
  if (requestedStatus === "done" && existingState?.status === COMPLETED_STATUS && (
    input.issue.status === "done" || (
      (submission ? sameCandidateIdentity(existingState.candidate, submissionIdentity(submission)) : !input.deferCandidateCapture) &&
      !firstUncoveredStage(input.policy, existingState)
    )
  )) {
    return { patch };
  }

  const returnAssignee = existingState?.returnAssignee ?? currentAssignee;
  const authors = cycleAuthors(existingState, returnAssignee);
  // A declared candidate is a request from the author, never from a reviewer.
  if (submission && !input.allowBoardOverride && !principalsEqual(actor, returnAssignee)) {
    throw unprocessable("Only the author of the work under review can name its candidate.", {
      code: REVIEW_CANDIDATE_CODES.submitter,
    });
  }
  // OP-F1/TL-R1-D3: a commit with no repository the server accepted can never
  // be covered. Refuse it here, before the generation moves, so no review
  // round is spent on it and an unchanged candidate keeps its identity.
  if (submission?.kind === "git_commit" && !submission.repositoryId) {
    throw unprocessable("The submitted commit has no repository bound to this task. Name it with candidateRepository, or bind the repository to the task's project or workspace.", {
      code: REVIEW_CANDIDATE_CODES.repositoryUnbound,
    });
  }
  // X06: resolve the candidate before routing. A new identity starts a new
  // generation; the same identity keeps every stage's coverage (target 3).
  // Every submit is a new review attempt (part of the write fence).
  let submittedState: IssueExecutionState = { ...(existingState ?? blankExecutionState()), reviewAttemptId: randomUUID() };
  if (submission) {
    const bound = applyCandidateSubmission({ previous: existingState, submission, actor: input.actor, now });
    submittedState = {
      ...submittedState,
      candidate: bound.candidate,
      stageCoverage: bound.stageCoverage,
      priorCoverage: bound.priorCoverage,
    };
  } else if (!input.deferCandidateCapture) {
    throw unprocessable("Submitting for review needs a candidate: reviewRequest.candidateSha (and candidateRepository when the task has several repositories) for code, or documentRevisionId for a document on this task.", {
      code: REVIEW_CANDIDATE_CODES.required,
    });
  }

  // Routing goes to the first uncovered stage in policy order (target 2). An
  // unchanged resubmit therefore resumes at the requesting stage (OSA-666).
  const pendingStage = firstUncoveredStage(input.policy, submittedState);
  if (!pendingStage) {
    // R13-1: an unnamed submit deferred to the locked capture cannot rely on
    // the old candidate's coverage: HEAD may have moved. Refuse rather than
    // complete or close at an uncaptured revision.
    if (!submission && input.deferCandidateCapture) {
      throw unprocessable("Every stage is covered at the bound candidate, so the server cannot tell whether your work changed. Name the candidate (reviewRequest.candidateSha, or documentRevisionId) to resubmit.", {
        code: REVIEW_CANDIDATE_CODES.required,
        reason: "covered_candidate_unconfirmed",
      });
    }
    return { patch };
  }

  // The requesting stage's participant is preferred only on that same stage.
  const preferredParticipant = (stage: IssueExecutionStage) =>
    existingState?.status === CHANGES_REQUESTED_STATUS && stage.id === existingState.currentStageId
      ? explicitAssignee ?? existingState.currentParticipant ?? null
      : explicitAssignee;
  const selectSubmitParticipant = (stage: IssueExecutionStage) => {
    const configured = selectStageParticipant(stage, { preferred: preferredParticipant(stage), exclude: authors });
    const fallback = configured ? null : selectReviewFallbackParticipant({ stage,
      fallbackAgentId: input.fallbackReviewerAgentId, exclude: [...authors, actor] });
    return { participant: configured ?? fallback, fallback };
  };
  // Q4 and A3 option 1: a stage whose only participant is the author is never
  // skipped and never counts. When any uncovered stage has no eligible
  // reviewer the submit is refused and nothing is persisted.
  for (const stage of input.policy.stages) {
    if (stage.id !== pendingStage.id && stageCovered(stage, submittedState)) continue;
    if (!selectSubmitParticipant(stage).participant) {
      throw unprocessable(`No eligible ${stage.type} participant other than the author is configured for this issue`, {
        code: REVIEW_CANDIDATE_CODES.noEligibleReviewer, stageId: stage.id, stageType: stage.type,
      });
    }
  }
  const { participant, fallback: pendingFallback } = selectSubmitParticipant(pendingStage);

  buildPendingStagePatch({
    patch,
    previous: submittedState,
    policy: input.policy,
    stage: pendingStage,
    participant: participant!,
    returnAssignee,
    reviewRequest: input.reviewRequest ?? null,
    fallback: Boolean(pendingFallback),
  });
  return {
    patch,
    workflowControlledAssignment: true,
    ...(pendingFallback ? { reviewerFallback: { stageId: pendingStage.id, agentId: pendingFallback.agentId! } } : {}),
    ...(!submission && input.deferCandidateCapture ? { candidateCaptureDeferred: true } : {}),
  };
}

function applyMonitorTransition(input: TransitionInput, stagePatch: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  const previousPolicy = input.previousPolicy ?? normalizeIssueExecutionPolicy(input.issue.executionPolicy ?? null);
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: previousPolicy,
  });
  const nextStatus =
    typeof stagePatch.status === "string"
      ? (stagePatch.status as string)
      : input.requestedStatus ?? input.issue.status;
  const { assigneeAgentId, assigneeUserId } = nextAssigneeIds({
    issue: input.issue,
    requestedAssigneePatch: input.requestedAssigneePatch,
    stagePatch,
  });
  const stageState =
    stagePatch.executionState !== undefined
      ? parseIssueExecutionState(stagePatch.executionState)
      : existingState;
  const invalidReason = input.policy?.monitor
    ? monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId)
    : null;

  let targetMonitorState = currentMonitorState;

  if (input.policy?.monitor) {
    if (invalidReason) {
      if (input.monitorExplicitlyUpdated) {
        throw unprocessable(MONITOR_INVALID_MESSAGE);
      }
      patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy);
      patch.monitorNextCheckAt = null;
      patch.monitorWakeRequestedAt = null;
      targetMonitorState = buildClearedMonitorState({
        previous: currentMonitorState,
        clearReason: invalidReason,
        clearedAt: new Date(),
      });
    } else {
      const exhaustedReason = exhaustedMonitorClearReason({
        monitor: input.policy.monitor,
        attemptCount: currentMonitorState?.attemptCount ?? 0,
        now: new Date(),
      });
      if (exhaustedReason) {
        if (input.monitorExplicitlyUpdated) {
          throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
        }
        patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy);
        patch.monitorNextCheckAt = null;
        patch.monitorWakeRequestedAt = null;
        targetMonitorState = buildClearedMonitorState({
          previous: currentMonitorState,
          clearReason: exhaustedReason,
          clearedAt: new Date(),
        });
      } else {
        patch.monitorNextCheckAt = new Date(input.policy.monitor.nextCheckAt);
        patch.monitorWakeRequestedAt = null;
        patch.monitorNotes = input.policy.monitor.notes ?? null;
        patch.monitorScheduledBy = input.policy.monitor.scheduledBy;
        targetMonitorState = buildScheduledMonitorState(currentMonitorState, input.policy.monitor);
      }
    }
  } else if (previousPolicy?.monitor) {
    patch.monitorNextCheckAt = null;
    patch.monitorWakeRequestedAt = null;
    targetMonitorState = buildClearedMonitorState({
      previous: currentMonitorState,
      clearReason:
        input.monitorExplicitlyUpdated
          ? "manual"
          : monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId) ?? "manual",
      clearedAt: new Date(),
    });
  }

  if (stagePatch.executionState !== undefined || !monitorStatesEqual(currentMonitorState, targetMonitorState)) {
    const nextExecutionState = executionStateWithMonitor(stageState, targetMonitorState);
    const previousDeferral =
      !input.monitorExplicitlyUpdated &&
      targetMonitorState?.status === "scheduled" &&
      currentMonitorState?.status === "scheduled" &&
      currentMonitorState.nextCheckAt === targetMonitorState.nextCheckAt &&
      input.issue.executionState &&
      typeof input.issue.executionState === "object" &&
      !Array.isArray(input.issue.executionState) &&
      "monitorDeferral" in input.issue.executionState
        ? (input.issue.executionState as Record<string, unknown>).monitorDeferral
        : undefined;
    patch.executionState =
      nextExecutionState && previousDeferral !== undefined
        ? { ...nextExecutionState, monitorDeferral: previousDeferral }
        : nextExecutionState;
  }

  return patch;
}

export function buildInitialIssueMonitorFields(input: {
  policy: IssueExecutionPolicy | null;
  status: string;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
}) {
  if (!input.policy?.monitor) return {};
  if (!issueAllowsMonitor(input.status, input.assigneeAgentId ?? null, input.assigneeUserId ?? null)) {
    throw unprocessable(MONITOR_INVALID_MESSAGE);
  }
  const exhaustedReason = exhaustedMonitorClearReason({
    monitor: input.policy.monitor,
    attemptCount: 0,
    now: new Date(),
  });
  if (exhaustedReason) {
    throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
  }

  const monitorState = buildScheduledMonitorState(null, input.policy.monitor);
  return {
    monitorNextCheckAt: new Date(input.policy.monitor.nextCheckAt),
    monitorWakeRequestedAt: null,
    monitorNotes: input.policy.monitor.notes ?? null,
    monitorScheduledBy: input.policy.monitor.scheduledBy,
    executionState: executionStateWithMonitor(null, monitorState) as Record<string, unknown> | null,
  };
}

export function buildIssueMonitorTriggeredPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  triggeredAt: Date;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildTriggeredMonitorState({
    previous: currentMonitorState,
    triggeredAt: input.triggeredAt,
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
    monitorLastTriggeredAt: input.triggeredAt,
    monitorAttemptCount: nextMonitorState.attemptCount,
    monitorNotes: nextMonitorState.notes,
    monitorScheduledBy: nextMonitorState.scheduledBy,
  };
}

export function buildIssueMonitorClearedPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt?: Date;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildClearedMonitorState({
    previous: currentMonitorState,
    clearReason: input.clearReason,
    clearedAt: input.clearedAt ?? new Date(),
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
  };
}

export function applyIssueExecutionPolicyTransition(input: TransitionInput): TransitionResult {
  const previousPolicy = input.previousPolicy ?? normalizeIssueExecutionPolicy(input.issue.executionPolicy);
  assertReviewProgressStateShape(Boolean(input.policy?.reviewGuard || previousPolicy?.reviewGuard), input.issue.executionState, input.requestedStatus ?? input.issue.status);
  const previousState = parseIssueExecutionState(input.issue.executionState);
  const priorOwnerHold = isOwnerReviewHold(previousPolicy, previousState);
  if (priorOwnerHold && previousPolicy?.reviewGuard && !input.policy?.reviewGuard && input.requestedStatus !== "cancelled") {
    throw unprocessable("Resolve the owner review hold before disabling its progress guard", { code: "review_progress_owner_hold" });
  }
  if (priorOwnerHold && (previousPolicy?.reviewGuard || input.policy?.reviewGuard) &&
      (!input.policy || !findStageById(input.policy, previousState?.currentStageId)) &&
      input.requestedStatus !== "cancelled") {
    throw unprocessable("Resolve the owner review hold before removing or replacing its stage", { code: "review_progress_owner_hold" });
  }
  assertCanChangeProgressReview({ before: previousPolicy, after: input.policy, actorAgentId: input.actor.agentId, allowConfiguration: input.allowBoardOverride === true });
  assertReviewProgressOwner({ policy: input.policy, responsibleUserId: input.issue.responsibleUserId,
    createdByUserId: input.issue.createdByUserId, status: input.requestedStatus ?? input.issue.status });
  if (input.reviewAssessment) {
    const state = parseIssueExecutionState(input.issue.executionState);
    const principal = actorPrincipal(input.actor);
    if (!input.policy?.reviewGuard || state?.status !== "pending" || !principalsEqual(principal, state.currentParticipant) ||
        !input.commentBody?.trim() || input.requestedStatus !== "in_progress") {
      throw unprocessable("A review assessment requires the current reviewer's changes-requested decision on a progress-enabled stage", { code: "review_progress_actor_or_decision_invalid" });
    }
  }
  const stageResult = applyIssueExecutionStageTransition(input);
  const monitorPatch = applyMonitorTransition(input, stageResult.patch);
  Object.assign(stageResult.patch, monitorPatch);
  // completedStageIds is a read model of coverage, recomputed on every write.
  const writtenState = stageResult.patch.executionState as IssueExecutionState | null | undefined;
  if (writtenState && input.policy) {
    stageResult.patch.executionState = { ...writtenState, completedStageIds: coveredStageIds(input.policy, writtenState) };
  }
  // The fence covers writes to review state and edits to a live review cycle.
  if (stageResult.patch.executionState !== undefined || previousState?.status === PENDING_STATUS || previousState?.status === CHANGES_REQUESTED_STATUS) {
    stageResult.executionFence = executionFence({ status: input.issue.status, state: previousState, policy: previousPolicy });
  }
  // Opting into progress mode must not silently release an existing legacy owner hold.
  if (priorOwnerHold && (input.policy?.reviewGuard || previousPolicy?.reviewGuard) &&
      !stageResult.decision && input.requestedStatus !== "cancelled" && !previousState?.reviewEscalated) {
    const pending = (stageResult.patch.executionState ?? previousState) as IssueExecutionState | null;
    if (pending?.status === "pending") stageResult.patch.executionState = { ...pending, reviewEscalated: true };
  }
  if ((input.policy?.reviewGuard || previousPolicy?.reviewGuard) && stageResult.patch.executionState !== undefined) {
    // Partial producers must not invent null attribution/policy values that can
    // never match the persisted row. Full repository rows fence every field.
    stageResult.expectedReviewSnapshot = { status: input.issue.status };
    for (const key of ["assigneeAgentId", "assigneeUserId", "executionPolicy", "executionState", "responsibleUserId", "createdByUserId"] as const) {
      if (Object.hasOwn(input.issue, key)) Object.assign(stageResult.expectedReviewSnapshot, { [key]: input.issue[key] });
    }
  }
  return stageResult;
}

/** Status decision reason when verified native work enters a configured review stage. */
export const COMPLETION_REVIEW_STAGE_REASON = "execution_stage_review_required";
/** Status decision reason when the configured review policy refuses the completion, as the route would. */
export const COMPLETION_REVIEW_STAGE_REJECTED_REASON = "execution_stage_transition_rejected";

export type CompletionReviewStageEntry =
  | { kind: "none" }
  | { kind: "starts"; patch: Record<string, unknown>; state: IssueExecutionState }
  | { kind: "rejected"; message: string };

/**
 * What a worker's completion does to the task's configured execution policy,
 * exactly as the issue route would apply `status: "done"`: start the next
 * pending stage (with the monitor transition for the new assignee), leave the
 * task free to close, or refuse the transition. Refusals fail closed.
 */
export function completionReviewStageEntry(issue: IssueLike, actorAgentId: string): CompletionReviewStageEntry {
  let patch: Record<string, unknown>;
  try {
    const policy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
    if (!policy) return { kind: "none" };
    ({ patch } = applyIssueExecutionPolicyTransition({
      issue, policy, previousPolicy: policy, requestedStatus: "done",
      requestedAssigneePatch: {}, actor: { agentId: actorAgentId, userId: null },
    }));
  } catch (error) {
    return { kind: "rejected", message: error instanceof Error ? error.message : String(error) };
  }
  const state = patch.executionState as IssueExecutionState | null | undefined;
  if (patch.status !== "in_review" || state?.status !== "pending" || !state.currentParticipant) return { kind: "none" };
  return { kind: "starts", patch, state };
}

export function applyIssueMonitorPolicyTransition(input: TransitionInput): TransitionResult {
  return { patch: applyMonitorTransition(input, {}) };
}
