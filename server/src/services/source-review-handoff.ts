import type { Db } from "@paperclipai/db";
import { executionWorkspaces, heartbeatRuns, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import type { IssueExecutionState } from "@paperclipai/shared";
import { sourceMemoryRepositoryId, sourceMemoryBindingEnabled, sourceMemoryProjectBindingEnabled } from "./source-memory.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy, parseIssueExecutionState } from "./issue-execution-policy.js";
import { candidateGenerationFor, captureEventKey, firstUncoveredStage, stageCovered, type CandidateSubmission } from "./review-candidate.js";

import { captureWorkspaceReviewCandidate, sourceReviewCaptureHold, type NativeSourceReviewOwner } from "./workspace-source-inspection.js";

type Task = typeof issues.$inferSelect;
type Capture = NonNullable<IssueExecutionState["sourceReviewCapture"]>;
/** Re-route a submit with the candidate captured under the row lock (X06). */
export type ReviewSubmitRebind = (submission: CandidateSubmission, lockedTask: Task) => Record<string, unknown> | null;

/**
 * R13-2: the reviewer holding a review stage. A configured participant, or the
 * company fallback reviewer the transition selected for this stage (A3: the
 * only way through a self-only stage). The fallback is recorded on the state by
 * the transition, which never selects the author; it is checked again here.
 * No other non-participant is accepted.
 */
function heldByStageReviewer(stage: { participants: ReadonlyArray<{ agentId?: string | null }> }, state: IssueExecutionState,
  agentId: string): boolean {
  if (stage.participants.some(p => p.agentId === agentId)) return true;
  return state.reviewFallbackParticipant === true && state.currentParticipant?.agentId === agentId &&
    state.returnAssignee?.agentId !== agentId;
}

/** Whether a submit on this task will be captured under the row lock, so it may omit a candidate. */
export async function sourceReviewCaptureConfigured(db: Db, task: Task) {
  if (!process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG || !task.executionWorkspaceId) return false;
  if (!await sourceMemoryProjectBindingEnabled(task).catch(() => false)) return false;
  const [workspace] = await db.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.companyId, task.companyId), eq(executionWorkspaces.id, task.executionWorkspaceId)));
  return Boolean(workspace?.repoUrl && await sourceMemoryBindingEnabled({ companyId: task.companyId, projectId: task.projectId,
    repoUrl: workspace.repoUrl }).catch(() => false));
}

/** A latent configured gate is exposed to native arbitration, never persisted here. */
export function configuredSourceReviewTransition(task: Task, requestedStatus: string, agentId: string, submission?: CandidateSubmission) {
  if (parseIssueExecutionState(task.executionState)?.status === "pending") return null;
  const policy = normalizeIssueExecutionPolicy(task.executionPolicy);
  if (!policy?.stages.some(stage => stage.type === "review") || task.assigneeAgentId !== agentId) return null;
  let transition: ReturnType<typeof applyIssueExecutionPolicyTransition>;
  try {
    transition = applyIssueExecutionPolicyTransition({ issue: task, policy,
      requestedStatus, requestedAssigneePatch: {}, actor: { agentId, userId: null },
      ...(submission ? { candidateSubmission: submission } : { deferCandidateCapture: true }) });
  } catch (error) {
    // R13-1: a native finalization cannot name a candidate. Hold it rather
    // than complete at an uncaptured revision.
    if ((error as { details?: { reason?: unknown } }).details?.reason === "covered_candidate_unconfirmed") {
      sourceReviewCaptureHold("covered_candidate_unconfirmed");
    }
    throw error;
  }
  const state = parseIssueExecutionState(transition.patch.executionState);
  return state?.status === "pending" && (submission || state.currentStageType === "review") ? transition.patch : null;
}

/** Generic hook inside the issue's existing status/state transaction. The opt-in
 * only narrows behavior. Capture receipt and event are committed with the stage. */
export async function prepareSourceReviewHandoff(db: Db, input: {
  task: Task; patch: Partial<Task>; agentId?: string | null; runId?: string | null; nativeOwner?: NativeSourceReviewOwner; requestedCandidate?: string | null;
  rebindSubmit?: ReviewSubmitRebind;
}) {
  const { task, patch } = input;
  if (!process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG || !["in_review", "done"].includes(patch.status ?? "")) return null;
  const [workspace] = task.executionWorkspaceId ? await db.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.companyId, task.companyId), eq(executionWorkspaces.id, task.executionWorkspaceId))) : [];
  if (!await sourceMemoryProjectBindingEnabled(task).catch(() => sourceReviewCaptureHold("configuration_unverifiable"))) return null;
  let nextPatch = patch;
  let rebind = input.rebindSubmit;
  if (input.nativeOwner && patch.executionState === undefined && input.agentId) {
    const agentId = input.agentId;
    const transition = configuredSourceReviewTransition(task, patch.status!, agentId);
    if (transition) {
      nextPatch = { ...patch, ...transition };
      rebind ??= (submission) => configuredSourceReviewTransition(task, patch.status!, agentId, submission);
    }
  }
  const previous = parseIssueExecutionState(task.executionState);
  let state = parseIssueExecutionState(nextPatch.executionState ?? task.executionState);
  // X06: the writer's HEAD is captured at the submit boundary, whatever the
  // first stage is, and the submit is routed again with that candidate.
  const submit = previous?.status !== "pending" && state?.status === "pending";
  if (state?.status !== "pending" || (!submit && state.currentStageType !== "review")) return null;
  // TL-R1-D1: a document revision is verified natively, on the submit that
  // names it and on every later advance (review → review, approval → review):
  // there is no code HEAD to capture or carry. A code receipt left from an
  // earlier generation is dropped. An unnamed submit keeps the previous record
  // unchanged (a named one is always a new record), so it is captured below.
  const namedHere = !submit || !previous?.candidate || JSON.stringify(previous.candidate) !== JSON.stringify(state.candidate);
  if (state.candidate?.kind === "document_revision" && namedHere) {
    return state.sourceReviewCapture && nextPatch.executionState !== undefined
      ? { patch: { ...nextPatch, executionState: { ...state, sourceReviewCapture: null } }, event: null }
      : null;
  }
  const policy = normalizeIssueExecutionPolicy(nextPatch.executionPolicy ?? task.executionPolicy);
  const constraint = input.nativeOwner ? input.requestedCandidate ?? null
    : input.requestedCandidate === undefined ? state.reviewRequest?.candidateSha : input.requestedCandidate;
  if (submit) {
    if (!workspace?.repoUrl || !await sourceMemoryBindingEnabled({ companyId: task.companyId, projectId: task.projectId,
      repoUrl: workspace.repoUrl }).catch(() => sourceReviewCaptureHold("configuration_unverifiable"))) sourceReviewCaptureHold("workspace_unbound");
    if (!input.agentId || !input.runId) sourceReviewCaptureHold("writer_missing");
    // Only the caller that computed the submit can route it again.
    if (!rebind) sourceReviewCaptureHold("candidate_rebind_unavailable");
    const captured = await captureWorkspaceReviewCandidate(db, task, { agentId: input.agentId, runId: input.runId, native: input.nativeOwner });
    if (constraint && constraint !== captured.candidateSha) sourceReviewCaptureHold("explicit_candidate_mismatch");
    const submission: CandidateSubmission = { kind: "git_commit", sha: captured.candidateSha, repositoryId: captured.repositoryId,
      verification: "server_captured", captureRef: { bindingRevision: captured.bindingRevision, writerRunId: captured.writerRunId, eventKey: "" } };
    // TL-R1-D4: one capture event per candidate generation (see captureEventKey).
    const eventKey = captureEventKey(task.id, candidateGenerationFor(previous?.candidate, submission), captured.candidateSha);
    submission.captureRef!.eventKey = eventKey;
    const rebound = rebind(submission, task);
    if (!rebound) sourceReviewCaptureHold("candidate_rebind_unavailable");
    nextPatch = { ...nextPatch, ...rebound };
    state = parseIssueExecutionState(nextPatch.executionState);
    const stage = policy?.stages.find(candidate => candidate.id === state?.currentStageId);
    const participant = state?.currentParticipant;
    // Only a pending review stage gets the reviewer-workspace receipt; any
    // other outcome keeps the candidate (with its captureRef) alone.
    if (state?.status !== "pending" || stage?.type !== "review") return { patch: nextPatch, event: null, captured: true };
    if (participant?.type !== "agent" || !participant.agentId || !heldByStageReviewer(stage, state, participant.agentId)) {
      sourceReviewCaptureHold("stage_participant_mismatch");
    }
    const capture: Capture = { schema: 1, companyId: task.companyId, issueId: task.id, ...captured,
      stageId: stage.id, participantAgentId: participant.agentId, eventKey };
    return { patch: { ...nextPatch, executionState: { ...state, sourceReviewCapture: capture,
      reviewRequest: { instructions: state.reviewRequest?.instructions ?? "Review the frozen source candidate.", candidateSha: captured.candidateSha } } }, event: capture, captured: true };
  }
  // Review runs never recapture: they carry the frozen receipt to the next review stage.
  const stage = policy?.stages.find(stage => stage.id === state!.currentStageId && stage.type === "review");
  const participant = state.currentParticipant;
  if (!stage || participant?.type !== "agent" || !participant.agentId || !heldByStageReviewer(stage, state, participant.agentId)) {
    sourceReviewCaptureHold("stage_participant_mismatch");
  }
  if (!workspace?.repoUrl || !await sourceMemoryBindingEnabled({ companyId: task.companyId, projectId: task.projectId,
    repoUrl: workspace.repoUrl }).catch(() => sourceReviewCaptureHold("configuration_unverifiable"))) sourceReviewCaptureHold("workspace_unbound");
  // An approval-first submit froze the capture on the candidate only; the
  // first review stage after it gets that frozen capture as its receipt.
  const frozen = previous?.candidate;
  const receipt = previous?.sourceReviewCapture ?? (previous?.currentStageType === "approval" && frozen?.verification === "server_captured" &&
    frozen.captureRef && frozen.sha && frozen.repositoryId && task.projectId && task.executionWorkspaceId ? {
      schema: 1 as const, companyId: task.companyId, issueId: task.id, projectId: task.projectId, repositoryId: frozen.repositoryId,
      workspaceId: task.executionWorkspaceId, bindingRevision: frozen.captureRef.bindingRevision, writerRunId: frozen.captureRef.writerRunId,
      stageId: stage.id, participantAgentId: participant.agentId, candidateSha: frozen.sha, eventKey: frozen.captureRef.eventKey,
    } : null);
  // Only the persisted receipt may deduplicate, and only for the same candidate generation.
  // A legacy state with no candidate keeps the receipt alone (it cannot be approved, A2).
  const sameCandidate = Boolean(receipt && (state.candidate
    ? previous?.candidate?.generation === state.candidate.generation && state.candidate.sha === receipt.candidateSha
    : !previous?.candidate));
  const priorReviewBound = previous?.currentStageId === receipt?.stageId &&
    previous?.currentParticipant?.agentId === receipt?.participantAgentId;
  // A participant change does not return the task to a writer. Keep the saved
  // candidate even if the old reviewer has been removed from the same stage.
  const sameReview = priorReviewBound && previous?.currentStageType === "review" && stage.id === receipt?.stageId;
  // The same coverage rule as routing (one shared predicate): the previous
  // stage is covered and this stage is the first uncovered one.
  const previousStage = policy!.stages.find(candidate => candidate.id === previous?.currentStageId) ?? null;
  // From an approval stage the completion gate can route back to an uncovered
  // review; the receipt is then bound by the candidate generation alone.
  const advancingReview = (priorReviewBound || previous?.currentStageType === "approval") &&
    Boolean(previousStage && stageCovered(previousStage, state)) &&
    firstUncoveredStage(policy!, state)?.id === stage.id && state.lastDecisionOutcome === "approved";
  if (receipt && sameCandidate && (sameReview || advancingReview) && receipt.companyId === task.companyId && receipt.issueId === task.id &&
      receipt.workspaceId === task.executionWorkspaceId && receipt.bindingRevision === task.workspaceBindingRevision &&
      receipt.projectId === task.projectId && receipt.repositoryId === sourceMemoryRepositoryId(workspace!.repoUrl!)) {
    if (constraint && constraint !== receipt.candidateSha) sourceReviewCaptureHold("explicit_candidate_mismatch");
    const carried = { ...receipt, stageId: stage.id, participantAgentId: participant.agentId };
    return { patch: { ...nextPatch, executionState: { ...state, sourceReviewCapture: carried,
      reviewRequest: { instructions: state.reviewRequest?.instructions ?? "Review the frozen source candidate.", candidateSha: receipt.candidateSha } } }, event: null };
  }
  sourceReviewCaptureHold("frozen_review_receipt_mismatch");
}

/** Native arbitration advertises a latent gate; only the locked handoff may
 * authorize/capture/persist it. This read never grants execution authority. */
export async function hasConfiguredSourceReviewGate(db: Db, input: { companyId: string; issueId: string; runId: string }) {
  if (!process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG) return false;
  const [task] = await db.select().from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.issueId)));
  const [run] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId)));
  if (!task || !run || run.runtimeMode !== "native" || run.nativeIssueId !== task.id || task.executionRunId !== run.id ||
      task.assigneeAgentId !== run.agentId) return false;
  if (!await sourceMemoryProjectBindingEnabled(task).catch(() => sourceReviewCaptureHold("configuration_unverifiable"))) return false;
  return Boolean(configuredSourceReviewTransition(task, "done", run.agentId));
}
