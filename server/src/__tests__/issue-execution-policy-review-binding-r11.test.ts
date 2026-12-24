import { describe, expect, it } from "vitest";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy, parseIssueExecutionState } from "../services/issue-execution-policy.ts";
import { applyIssueExecutionPolicyTransitionWithReviewerFallback } from "../services/review-escalation-agent.ts";
import {
  CANDIDATE_REFUSAL_CODES,
  REVIEW_CANDIDATE_CODES,
  canonicalRepositoryId,
  candidateGenerationFor,
  captureEventKey,
  stageCovered,
  type CandidateSubmission,
} from "../services/review-candidate.ts";
import { sourceMemoryRepositoryId } from "../services/source-memory.ts";

// R-1.1 (OSA-828): follow-ups D1–D4 and OP-F1..F10 on top of R-1.
// Synthetic transitions only: no database, no wakes, no real task state.

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const archAgentId = "33333333-3333-4333-8333-333333333333";
const fallbackAgentId = "44444444-4444-4444-8444-444444444444";
const ctoUserId = "cto-user";
const boardUserId = "board-user";
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const REPO = "github.com/acme/app";

const declared = (sha: string, repositoryId: string | null = REPO): CandidateSubmission =>
  ({ kind: "git_commit", sha, repositoryId, verification: "declared" });
const captured = (sha: string): CandidateSubmission => ({
  kind: "git_commit", sha, repositoryId: REPO, verification: "server_captured",
  captureRef: { bindingRevision: 1, writerRunId: "55555555-5555-4555-8555-555555555555", eventKey: "e".repeat(64) },
});

function threeStagePolicy(): IssueExecutionPolicy {
  return normalizeIssueExecutionPolicy({
    stages: [
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "review", participants: [{ type: "agent", agentId: archAgentId }] },
      { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
    ],
  })!;
}

type Issue = {
  id?: string;
  companyId?: string;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  responsibleUserId?: string | null;
  executionPolicy: IssueExecutionPolicy | null;
  executionState: IssueExecutionState | null;
};
type Actor = { agentId?: string; userId?: string };
type Step = {
  status?: string;
  actor: Actor;
  submission?: CandidateSubmission | null;
  echo?: { sha?: string } | null;
  policy?: IssueExecutionPolicy | null;
  board?: boolean;
  assignee?: { assigneeAgentId?: string | null; assigneeUserId?: string | null };
};

function step(issue: Issue, input: Step) {
  const policy = input.policy === undefined ? issue.executionPolicy : input.policy;
  const result = applyIssueExecutionPolicyTransition({
    issue, policy, previousPolicy: issue.executionPolicy, requestedStatus: input.status,
    requestedAssigneePatch: input.assignee ?? {}, actor: input.actor, commentBody: "Decision",
    allowBoardOverride: input.board,
    ...(input.submission !== undefined ? { candidateSubmission: input.submission } : {}),
    reviewedCandidate: input.echo ?? null,
  });
  const next: Issue = {
    ...issue,
    executionPolicy: policy,
    ...(typeof result.patch.status === "string" ? { status: result.patch.status } : input.status ? { status: input.status } : {}),
    ...(result.patch.assigneeAgentId !== undefined ? { assigneeAgentId: result.patch.assigneeAgentId as string | null } : {}),
    ...(result.patch.assigneeUserId !== undefined ? { assigneeUserId: result.patch.assigneeUserId as string | null } : {}),
    ...(result.patch.executionState !== undefined ? { executionState: parseIssueExecutionState(result.patch.executionState) } : {}),
  };
  if (result.decision && next.executionState) next.executionState = { ...next.executionState, lastDecisionId: result.decision.id };
  return { result, issue: next };
}

function thrown(fn: () => unknown): { status?: number; details?: Record<string, unknown> } {
  try { fn(); } catch (error) { return error as { status?: number; details?: Record<string, unknown> }; }
  throw new Error("expected the transition to throw");
}

const draft = (policy: IssueExecutionPolicy | null = threeStagePolicy()): Issue =>
  ({ status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, responsibleUserId: ctoUserId, executionPolicy: policy, executionState: null });
const submit = (issue: Issue, submission: CandidateSubmission | null | undefined = declared(SHA1)) =>
  step(issue, { status: "in_review", actor: { agentId: coderAgentId }, submission });
const approveAs = (issue: Issue, actor: Actor, echo: Step["echo"] = { sha: SHA1 }) => step(issue, { status: "done", actor, echo });
const requestChangesAs = (issue: Issue, actor: Actor) => step(issue, { status: "in_progress", actor });

function atApproval(policy = threeStagePolicy()) {
  let issue = submit(draft(policy)).issue;
  issue = approveAs(issue, { agentId: qaAgentId }).issue;
  return approveAs(issue, { agentId: archAgentId }).issue;
}

describe("R-1.1 follow-ups", () => {
  it("TL-R1-D3/OP-F1: a same-SHA resubmit whose repository resolves to null is refused and the candidate keeps its identity", () => {
    const policy = threeStagePolicy();
    const returned = requestChangesAs(atApproval(policy), { userId: ctoUserId }).issue;
    const before = structuredClone(returned.executionState);
    expect(thrown(() => submit(returned, declared(SHA1, null)))).toMatchObject({ status: 422, details: { code: "candidate_repository_unbound" } });
    // Nothing moved: the generation did not bump, the coverage is intact.
    expect(returned.executionState).toEqual(before);
    const resumed = submit(returned, declared(SHA1)).issue;
    expect(resumed.executionState).toMatchObject({ status: "pending", currentStageId: policy.stages[2].id, candidate: { generation: 1 } });
  });

  describe("OP-F5: the locked re-route uses the fallback reviewer resolved for any stage", () => {
    const selfReviewedSecond = () => normalizeIssueExecutionPolicy({ stages: [
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
    ] })!;
    // Company default escalation agent, active (both lookups read one row shape).
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ agentId: fallbackAgentId, status: "active" }] }) }) }) } as never;

    it("a fallback needed only by a later stage is carried to the rebind, which then routes instead of throwing no_eligible_reviewer", async () => {
      const policy = selfReviewedSecond();
      const issue = { ...draft(policy), id: "66666666-6666-4666-8666-666666666666", companyId: "77777777-7777-4777-8777-777777777777" };
      const input = { issue, policy, requestedStatus: "in_review", requestedAssigneePatch: {}, actor: { agentId: coderAgentId },
        deferCandidateCapture: true } as Parameters<typeof applyIssueExecutionPolicyTransition>[0];
      expect(thrown(() => applyIssueExecutionPolicyTransition(input))).toMatchObject({ details: { code: "no_eligible_reviewer", stageId: policy.stages[1].id } });
      const transition = await applyIssueExecutionPolicyTransitionWithReviewerFallback(db, issue, input);
      // The pending stage has its own reviewer, so reviewerFallback is unset; the resolved id is still reported.
      expect(transition.reviewerFallback).toBeUndefined();
      expect(transition.resolvedFallbackReviewerAgentId).toBe(fallbackAgentId);
      const rebind = (fallbackReviewerAgentId: string | undefined) => applyIssueExecutionPolicyTransition({ ...input,
        candidateSubmission: captured(SHA1), deferCandidateCapture: false, fallbackReviewerAgentId }).patch;
      // What R-1 carried (reviewerFallback only) loses it; the resolved id routes.
      expect(thrown(() => rebind(transition.reviewerFallback?.agentId))).toMatchObject({ details: { code: "no_eligible_reviewer" } });
      expect(parseIssueExecutionState(rebind(transition.resolvedFallbackReviewerAgentId).executionState))
        .toMatchObject({ status: "pending", currentStageId: policy.stages[0].id, candidate: { sha: SHA1, verification: "server_captured" } });
    });
  });

  describe("OP-F6: reset semantics for candidate, stageCoverage, priorCoverage and reviewAttemptId", () => {
    const resetKeys = (state: IssueExecutionState | null) => state
      ? { candidate: state.candidate, stageCoverage: state.stageCoverage, priorCoverage: state.priorCoverage, reviewAttemptId: state.reviewAttemptId }
      : null;
    const done = () => {
      const issue = approveAs(atApproval(), { userId: ctoUserId }).issue;
      expect(issue).toMatchObject({ status: "done", executionState: { status: "completed" } });
      return issue;
    };

    it("reopen: done → todo, in_progress or in_review clears the whole state; the next submit starts at generation 1 with no coverage", () => {
      for (const status of ["todo", "in_progress", "in_review"]) {
        const reopened = step(done(), { status, actor: { userId: ctoUserId } }).issue;
        expect(reopened.executionState).toBeNull();
        const resubmitted = submit({ ...reopened, assigneeAgentId: coderAgentId, assigneeUserId: null }).issue;
        expect(resubmitted.executionState).toMatchObject({ currentStageId: resubmitted.executionPolicy!.stages[0].id, candidate: { generation: 1 }, stageCoverage: {}, priorCoverage: {} });
      }
    });

    it("cancel: a board cancel of a pending stage clears everything; a cancel between rounds keeps it until reopen clears it", () => {
      const pending = submit(draft()).issue;
      expect(step(pending, { status: "cancelled", actor: { userId: boardUserId }, board: true }).issue.executionState).toBeNull();
      // A non-board actor cannot cancel a pending stage.
      expect(thrown(() => step(pending, { status: "cancelled", actor: { agentId: coderAgentId } }))).toMatchObject({ status: 422 });
      const returned = requestChangesAs(approveAs(pending, { agentId: qaAgentId }).issue, { agentId: archAgentId }).issue;
      const cancelled = step(returned, { status: "cancelled", actor: { agentId: coderAgentId } }).issue;
      expect(resetKeys(cancelled.executionState)).toEqual(resetKeys(returned.executionState));
      // While cancelled no stage can complete: done on a changes-requested state is a submit and needs a candidate.
      expect(thrown(() => step(cancelled, { status: "done", actor: { agentId: coderAgentId } }))).toMatchObject({ details: { code: "candidate_required" } });
      expect(step(cancelled, { status: "todo", actor: { agentId: coderAgentId } }).issue.executionState).toBeNull();
    });

    it("policy reset or replacement: removing the policy, or replacing it with new stage ids, clears the state", () => {
      const pending = submit(draft()).issue;
      expect(step(pending, { actor: { userId: boardUserId }, policy: null }).issue.executionState).toBeNull();
      const replaced = normalizeIssueExecutionPolicy({ stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }] })!;
      const cleared = step(pending, { actor: { userId: boardUserId }, policy: replaced }).issue;
      expect(cleared.executionState).toBeNull();
      expect(cleared).toMatchObject({ status: "in_progress", assigneeAgentId: coderAgentId });
    });

    it("policy edit that keeps the stage ids: the state is kept, and only the edited stage's coverage stops counting (stagePolicyKey)", () => {
      const policy = threeStagePolicy();
      const issue = atApproval(policy);
      const edited = normalizeIssueExecutionPolicy({ ...policy, stages: [policy.stages[0],
        { ...policy.stages[1], participants: [{ type: "agent", agentId: fallbackAgentId }] }, policy.stages[2]] })!;
      expect(stageCovered(edited.stages[0], issue.executionState)).toBe(true);
      expect(stageCovered(edited.stages[1], issue.executionState)).toBe(false);
    });

    it("board override: a decision or an assignee move to a non-participant clears the state; a move to a participant re-pends it unchanged", () => {
      const pending = submit(draft()).issue;
      expect(step(pending, { status: "done", actor: { userId: boardUserId }, board: true }).issue.executionState).toBeNull();
      expect(step(pending, { actor: { userId: boardUserId }, board: true, assignee: { assigneeAgentId: fallbackAgentId } }).issue.executionState).toBeNull();
      const moved = step({ ...pending, executionPolicy: normalizeIssueExecutionPolicy({ ...pending.executionPolicy!, stages: [
        { ...pending.executionPolicy!.stages[0], participants: [{ type: "agent", agentId: qaAgentId }, { type: "agent", agentId: fallbackAgentId }] },
        ...pending.executionPolicy!.stages.slice(1)] })! }, { actor: { userId: boardUserId }, board: true, assignee: { assigneeAgentId: fallbackAgentId } }).issue;
      expect(moved.assigneeAgentId).toBe(fallbackAgentId);
      expect(resetKeys(moved.executionState)).toEqual(resetKeys(pending.executionState));
    });

    it("changes requested is not a reset: the candidate and coverage stay, and every submit is a new reviewAttemptId", () => {
      const pending = submit(draft()).issue;
      const approved = approveAs(pending, { agentId: qaAgentId }).issue;
      const returned = requestChangesAs(approved, { agentId: archAgentId }).issue;
      expect(resetKeys(returned.executionState)).toEqual(resetKeys(approved.executionState));
      const resubmitted = submit(returned).issue;
      expect(resubmitted.executionState!.reviewAttemptId).not.toBe(returned.executionState!.reviewAttemptId);
      expect(resubmitted.executionState!.stageCoverage).toEqual(returned.executionState!.stageCoverage);
    });
  });

  describe("OP-F7: pre-R-1 in-flight reviews reach the author with an actionable error", () => {
    const legacyPendingReview = (policy: IssueExecutionPolicy): Issue => ({
      ...draft(policy), status: "in_review", assigneeAgentId: qaAgentId,
      // The exact pre-R-1 shape: no candidate, no coverage, no review attempt.
      executionState: issueStateFromJson({
        status: "pending", currentStageId: policy.stages[0].id, currentStageIndex: 0, currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId }, returnAssignee: { type: "agent", agentId: coderAgentId },
        reviewRequest: { instructions: "Review it" }, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
      }),
    });
    const legacyChangesRequested = (policy: IssueExecutionPolicy): Issue => ({
      ...draft(policy),
      executionState: issueStateFromJson({
        status: "changes_requested", currentStageId: policy.stages[2].id, currentStageIndex: 2, currentStageType: "approval",
        currentParticipant: { type: "user", userId: ctoUserId }, returnAssignee: { type: "agent", agentId: coderAgentId },
        reviewRequest: null, completedStageIds: [policy.stages[0].id, policy.stages[1].id], lastDecisionId: null,
        lastDecisionOutcome: "changes_requested", changesRequestedCount: 1,
      }),
    });

    it("pending review stage: the agent reviewer's approve is refused, its request for changes returns the work to the author, who binds a candidate", () => {
      const policy = threeStagePolicy();
      const legacy = legacyPendingReview(policy);
      expect(thrown(() => approveAs(legacy, { agentId: qaAgentId }))).toMatchObject({ status: 422, details: { code: "candidate_required" } });
      // Another reviewer cannot take it over: only the active participant may decide.
      expect(thrown(() => approveAs(legacy, { agentId: archAgentId }))).toMatchObject({ status: 422 });
      const returned = requestChangesAs(legacy, { agentId: qaAgentId }).issue;
      expect(returned).toMatchObject({ status: "in_progress", assigneeAgentId: coderAgentId, executionState: { status: "changes_requested" } });
      expect(thrown(() => submit(returned, null))).toMatchObject({ status: 422, details: { code: "candidate_required" } });
      const resubmitted = submit(returned).issue;
      expect(resubmitted).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId,
        executionState: { status: "pending", currentStageId: policy.stages[0].id, candidate: { generation: 1, sha: SHA1 } } });
    });

    it("changes requested before the deploy: the author's unnamed resubmit is refused; a named one restarts at the first stage", () => {
      const policy = threeStagePolicy();
      const legacy = legacyChangesRequested(policy);
      expect(thrown(() => submit(legacy, null))).toMatchObject({ status: 422, details: { code: "candidate_required" } });
      const resubmitted = submit(legacy).issue;
      // Legacy completedStageIds are not coverage, so every stage re-runs once, in order.
      expect(resubmitted.executionState).toMatchObject({ status: "pending", currentStageId: policy.stages[0].id, completedStageIds: [], candidate: { generation: 1 } });
    });
  });

  it("TL-R1-D4: the capture event key is per candidate generation", () => {
    const taskId = "66666666-6666-4666-8666-666666666666";
    const gen1 = candidateGenerationFor(null, captured(SHA1));
    const first = submit(draft(), captured(SHA1)).issue.executionState!.candidate!;
    expect(first.generation).toBe(gen1);
    // An unchanged resubmit (or a retried submit) keeps the generation, so the key repeats and the event deduplicates.
    expect(candidateGenerationFor(first, captured(SHA1))).toBe(1);
    // SHA1 → SHA2 → SHA1: the return to SHA1 is a new generation with its own event.
    const second = { ...first, sha: SHA2, generation: 2 };
    const third = candidateGenerationFor(second, captured(SHA1));
    expect(third).toBe(3);
    expect(captureEventKey(taskId, third, SHA1)).not.toBe(captureEventKey(taskId, 1, SHA1));
    expect(captureEventKey(taskId, 1, SHA1)).toBe(captureEventKey(taskId, candidateGenerationFor(first, captured(SHA1)), SHA1));
    expect(captureEventKey(taskId, 1, SHA1)).toMatch(/^[a-f0-9]{64}$/);
  });

  it("R12-3: the candidate-refusal set excludes no_eligible_reviewer and execution_state_changed, and keeps every candidate code", () => {
    expect(CANDIDATE_REFUSAL_CODES.has("no_eligible_reviewer")).toBe(false);
    expect(CANDIDATE_REFUSAL_CODES.has("execution_state_changed")).toBe(false);
    for (const code of ["candidate_required", "candidate_echo_required", "candidate_echo_mismatch", "candidate_frozen", "candidate_submitter_invalid",
      "candidate_ambiguous", "candidate_repository_unbound", "candidate_repository_required", "candidate_document_invalid", "delta_base_uncovered"]) {
      expect(CANDIDATE_REFUSAL_CODES.has(code)).toBe(true);
    }
    expect(CANDIDATE_REFUSAL_CODES.size).toBe(Object.keys(REVIEW_CANDIDATE_CODES).length - 2);
    // The one source of no_eligible_reviewer is the submit (A3), which a comment approval and the recovery route reach only through a refusal it now keeps.
    const policy = normalizeIssueExecutionPolicy({ stages: [{ type: "review", participants: [{ type: "agent", agentId: coderAgentId }] }] })!;
    const code = thrown(() => submit(draft(policy))).details?.code;
    expect(code).toBe("no_eligible_reviewer");
    expect(CANDIDATE_REFUSAL_CODES.has(code)).toBe(false);
  });

  describe("R13-1: an unnamed deferred submit never completes on stale coverage", () => {
    // Completed at SHA1 with every stage covered, but the issue is not done:
    // reachable only through a status write that bypasses the transition
    // (a done → open reopen through the transition clears the state, OP-F6).
    const completedNotDone = () => {
      const issue = approveAs(atApproval(), { userId: ctoUserId }).issue;
      expect(issue.executionState).toMatchObject({ status: "completed" });
      return { ...issue, status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null };
    };
    const deferred = (issue: Issue, status: string) => applyIssueExecutionPolicyTransition({ issue, policy: issue.executionPolicy,
      previousPolicy: issue.executionPolicy, requestedStatus: status, requestedAssigneePatch: {}, actor: { agentId: coderAgentId },
      commentBody: "Resubmit", deferCandidateCapture: true });

    it.each(["in_review", "done"])("requested %s: refused with candidate_required (covered_candidate_unconfirmed), no patch", (status) => {
      const issue = completedNotDone();
      expect(thrown(() => deferred(issue, status))).toMatchObject({ status: 422,
        details: { code: "candidate_required", reason: "covered_candidate_unconfirmed" } });
    });

    it("naming the candidate is the way through: the same SHA stays covered, a new SHA re-runs the stages", () => {
      const issue = completedNotDone();
      expect(submit(issue, declared(SHA1)).result.patch.executionState).toBeUndefined();
      expect(submit(issue, declared(SHA2)).issue.executionState).toMatchObject({ status: "pending", candidate: { generation: 2, sha: SHA2 },
        currentStageId: issue.executionPolicy!.stages[0].id });
    });

    it("a deferred submit with an uncovered stage still defers to the lock (R12-1 path unchanged)", () => {
      const returned = requestChangesAs(atApproval(), { userId: ctoUserId }).issue;
      expect(deferred(returned, "in_review").candidateCaptureDeferred).toBe(true);
    });
  });

  it("OP-F10: canonical repository ids agree with the source-memory id for every https URL it accepts, and across URL forms", () => {
    for (const url of ["https://github.com/acme/app", "https://github.com/acme/app.git", "https://GitHub.com/Acme/App.git",
      "https://github.com/acme/app/", "https://github.com/acme/App.GIT", "https://gitlab.example.com/group/project.git"]) {
      expect(canonicalRepositoryId(url)).toBe(sourceMemoryRepositoryId(url));
    }
    const forms = ["https://github.com/acme/app.git", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app", "github.com/acme/app", "HTTPS://GITHUB.COM/acme/app/"];
    expect(new Set(forms.map(canonicalRepositoryId))).toEqual(new Set([REPO]));
    // Owner and name keep their case: two spellings stay distinct, so a mismatch fails closed.
    expect(canonicalRepositoryId("https://github.com/Acme/App")).not.toBe(canonicalRepositoryId("https://github.com/acme/app"));
  });
});

function issueStateFromJson(value: Record<string, unknown>): IssueExecutionState {
  return parseIssueExecutionState(JSON.parse(JSON.stringify(value)))!;
}
