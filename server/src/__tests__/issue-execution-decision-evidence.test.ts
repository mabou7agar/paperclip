import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { decisionEvidenceFromState } from "../services/review-candidate.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";

// OSA-1431: what the transition hands the insert helper. Pure; synthetic ids only.
export const SHA1 = "1".repeat(40);
export const SHA2 = "2".repeat(40);
const REPO = "github.com/acme/app";
const submission = (sha: string) => ({ kind: "git_commit" as const, sha, repositoryId: REPO, verification: "declared" as const });

type Draft = { status: string; assigneeAgentId: string | null; assigneeUserId: string | null; responsibleUserId: string;
  executionPolicy: IssueExecutionPolicy; executionState: IssueExecutionState | null };

type Seen = { id: string; stageId: string; outcome: string; stageAttemptId: string | null; reviewAttemptId: string | null;
  candidate: { sha: string | null; generation: number } | null; nextAttemptId: string | null };

function world(opts: { stages?: number; maxReviewRounds?: number; escalation?: boolean } = {}) {
  const [coder, qa, arch, esc] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const reviewers = [qa, arch].slice(0, opts.stages ?? 1);
  const policy = normalizeIssueExecutionPolicy({
    ...(opts.maxReviewRounds ? { maxReviewRounds: opts.maxReviewRounds } : {}),
    stages: reviewers.map((agentId) => ({ type: "review", participants: [{ type: "agent", agentId }] })),
  })!;
  const issue: Draft = { status: "in_progress", assigneeAgentId: coder, assigneeUserId: null, responsibleUserId: "owner-user", executionPolicy: policy, executionState: null };
  const decisions: Seen[] = [];
  function run(input: Record<string, unknown>) {
    const transition = applyIssueExecutionPolicyTransition({ issue, policy, previousPolicy: policy, requestedAssigneePatch: {},
      ...(opts.escalation ? { reviewEscalationAgentId: esc } : {}), ...input } as never);
    const before = issue.executionState;
    if (transition.patch.status) issue.status = transition.patch.status as string;
    for (const key of ["assigneeAgentId", "assigneeUserId"] as const) if (key in transition.patch) issue[key] = transition.patch[key] as string | null;
    if (transition.patch.executionState !== undefined) {
      issue.executionState = transition.patch.executionState as IssueExecutionState | null;
      if (transition.decision && issue.executionState) issue.executionState = { ...issue.executionState, lastDecisionId: transition.decision.id };
    }
    if (transition.decision) {
      const e = transition.decision.evidence;
      decisions.push({ id: transition.decision.id, stageId: transition.decision.stageId, outcome: transition.decision.outcome,
        stageAttemptId: e.stageAttemptId, reviewAttemptId: e.reviewAttemptId,
        candidate: e.candidate ? { sha: e.candidate.sha, generation: e.candidate.generation } : null,
        nextAttemptId: issue.executionState?.currentStageAttemptId ?? null });
      expect(e.stageAttemptId).toBe(before?.currentStageAttemptId ?? null);
    }
    return transition;
  }
  const submit = (sha: string) => run({ issue, requestedStatus: "in_review", actor: { agentId: coder }, candidateSubmission: submission(sha) });
  const agentDecides = (agentId: string, outcome: "approve" | "changes", sha: string) =>
    run({ requestedStatus: outcome === "approve" ? "done" : "in_progress", actor: { agentId }, commentBody: outcome === "approve" ? "Approved" : "Needs work",
      reviewedCandidate: { sha } });
  const ownerDecides = (outcome: "approve" | "changes", sha: string) =>
    run({ requestedStatus: outcome === "approve" ? "done" : "in_progress", actor: { userId: "owner-user" }, commentBody: outcome === "approve" ? "Approved" : "Needs work",
      reviewedCandidate: { sha } });
  return { coder, qa, arch, esc, policy, issue, decisions, run, submit, agentDecides, ownerDecides };
}

/** No decision may leave the same stage attempt in place, and no two saved decisions may share one. */
function assertEveryDecisionConsumesItsAttempt(decisions: Seen[]) {
  for (const decision of decisions) expect(decision.nextAttemptId === null || decision.nextAttemptId !== decision.stageAttemptId).toBe(true);
  const used = decisions.map((decision) => decision.stageAttemptId).filter((id): id is string => id !== null);
  expect(new Set(used).size).toBe(used.length);
}

describe("OSA-1431: the evidence a review transition hands to the insert helper", () => {
  it("an approve records the candidate the coverage was written for, and both attempt ids", () => {
    const w = world();
    w.submit(SHA1);
    const pending = w.issue.executionState!;
    const t = w.agentDecides(w.qa, "approve", SHA1);
    const coverage = (t.patch.executionState as IssueExecutionState).stageCoverage![w.policy.stages[0].id];
    expect(t.decision!.evidence).toEqual({
      candidate: { kind: "git_commit", sha: SHA1, repositoryId: REPO, documentRevisionId: null, generation: 1, trust: "reviewer_attested",
        scopeType: "whole", scopeBaseSha: null },
      reviewAttemptId: pending.reviewAttemptId, stageAttemptId: pending.currentStageAttemptId,
    });
    expect(coverage).toMatchObject({ decisionId: t.decision!.id, sha: SHA1, candidateGeneration: 1, trust: "reviewer_attested" });
  });

  it("changes_requested records the candidate that was under review (generation 1, attested)", () => {
    const w = world();
    w.submit(SHA1);
    const t = w.agentDecides(w.qa, "changes", SHA1);
    expect(t.decision!.evidence.candidate).toMatchObject({ kind: "git_commit", sha: SHA1, generation: 1, trust: "reviewer_attested", scopeType: "whole", scopeBaseSha: null });
    expect(t.decision!.evidence.reviewAttemptId).toBeTruthy();
  });

  it("changes_requested on a state written before R-1 (no candidate, no attempt ids) stores none of it", () => {
    const w = world();
    w.submit(SHA1);
    const { candidate: _candidate, reviewAttemptId: _attempt, ...legacy } = w.issue.executionState!;
    w.issue.executionState = legacy as IssueExecutionState;
    const t = w.agentDecides(w.qa, "changes", SHA1);
    expect(t.decision!.evidence).toMatchObject({ candidate: null, reviewAttemptId: null });
  });

  it("an approve with no candidate is still refused (candidate_required) and yields no decision", () => {
    const w = world();
    w.submit(SHA1);
    w.issue.executionState = { ...w.issue.executionState!, candidate: null };
    expect(() => w.agentDecides(w.qa, "approve", SHA1)).toThrowError(expect.objectContaining({ status: 422, details: expect.objectContaining({ code: "candidate_required" }) }));
    expect(w.decisions).toEqual([]);
  });

  it("a delta approve records the scope and the base sha", () => {
    const w = world({ stages: 2 });
    w.submit(SHA1);
    w.agentDecides(w.qa, "approve", SHA1);
    w.agentDecides(w.arch, "changes", SHA1);
    w.submit(SHA2);
    const t = w.run({ requestedStatus: "done", actor: { agentId: w.qa }, commentBody: "Only the delta", reviewedCandidate: { sha: SHA2, scope: { type: "delta", baseSha: SHA1 } } });
    expect(t.decision!.evidence.candidate).toMatchObject({ sha: SHA2, generation: 2, scopeType: "delta", scopeBaseSha: SHA1 });
  });

  it("a candidate whose shape the row's CHECK would refuse is recorded as none, so a rejection is never blocked", () => {
    const w = world();
    w.submit(SHA1);
    const state = w.issue.executionState!;
    expect(decisionEvidenceFromState({ ...state, candidate: { ...state.candidate!, sha: "not-a-sha" } }).candidate).toBeNull();
    expect(decisionEvidenceFromState({ ...state, candidate: { ...state.candidate!, kind: "document_revision", sha: SHA1, documentRevisionId: null } }).candidate).toBeNull();
    expect(decisionEvidenceFromState(state).candidate).toMatchObject({ sha: SHA1 });
    expect(decisionEvidenceFromState(null)).toEqual({ candidate: null, reviewAttemptId: null, stageAttemptId: null });
  });
});

describe("OSA-1431: every path that saves a decision leaves a new stage attempt id, or none", () => {
  it("approve of the last stage (completed state, no attempt)", () => {
    const w = world();
    w.submit(SHA1);
    w.agentDecides(w.qa, "approve", SHA1);
    expect(w.decisions.map((d) => d.nextAttemptId)).toEqual([null]);
    assertEveryDecisionConsumesItsAttempt(w.decisions);
  });

  it("approve that routes to the next stage mints a new attempt", () => {
    const w = world({ stages: 2 });
    w.submit(SHA1);
    w.agentDecides(w.qa, "approve", SHA1);
    expect(w.decisions[0].nextAttemptId).toBeTruthy();
    expect(w.decisions[0].nextAttemptId).not.toBe(w.decisions[0].stageAttemptId);
    w.agentDecides(w.arch, "approve", SHA1);
    assertEveryDecisionConsumesItsAttempt(w.decisions);
    expect(w.decisions).toHaveLength(2);
  });

  it("changes_requested (no escalation) clears the attempt; the resubmit mints a new one", () => {
    const w = world({ maxReviewRounds: 5 });
    w.submit(SHA1);
    w.agentDecides(w.qa, "changes", SHA1);
    w.submit(SHA2);
    w.agentDecides(w.qa, "changes", SHA2);
    w.submit(SHA2.replace(/2/g, "3"));
    w.agentDecides(w.qa, "approve", SHA2.replace(/2/g, "3"));
    expect(w.decisions.map((d) => d.nextAttemptId)).toEqual([null, null, null]);
    assertEveryDecisionConsumesItsAttempt(w.decisions);
  });

  it("an escalated review that the owner then decides: agent escalation, human escalation, then the owner's own ruling", () => {
    const w = world({ maxReviewRounds: 1, escalation: true });
    w.submit(SHA1);
    // Cap reached: the named escalation agent gets one decision, on a new attempt.
    w.agentDecides(w.qa, "changes", SHA1);
    expect(w.issue.executionState).toMatchObject({ status: "pending", currentParticipant: { agentId: w.esc }, reviewEscalationAgentUsed: true });
    expect(w.decisions[0].nextAttemptId).toBeTruthy();
    w.agentDecides(w.esc, "changes", SHA1);
    w.submit(SHA2);
    // Cap reached again with the agent used: the owner holds the review, on a new attempt.
    w.agentDecides(w.qa, "changes", SHA2);
    expect(w.issue.executionState).toMatchObject({ status: "pending", currentParticipant: { userId: "owner-user" } });
    const owned = w.issue.executionState!.currentStageAttemptId;
    expect(owned).toBeTruthy();
    expect(owned).not.toBe(w.decisions[2].stageAttemptId);
    w.ownerDecides("approve", SHA2);
    expect(w.decisions.map((d) => d.outcome)).toEqual(["changes_requested", "changes_requested", "changes_requested", "approved"]);
    expect(w.decisions[3].stageAttemptId).toBe(owned);
    assertEveryDecisionConsumesItsAttempt(w.decisions);
  });

  it("the owner requests changes on an escalated review, then the next escalation is a new attempt too", () => {
    const w = world({ maxReviewRounds: 1 });
    w.submit(SHA1);
    w.agentDecides(w.qa, "changes", SHA1);
    expect(w.issue.executionState).toMatchObject({ status: "pending", currentParticipant: { userId: "owner-user" } });
    w.ownerDecides("changes", SHA1);
    w.submit(SHA2);
    w.agentDecides(w.qa, "changes", SHA2);
    w.ownerDecides("approve", SHA2);
    expect(w.decisions.map((d) => d.outcome)).toEqual(["changes_requested", "changes_requested", "changes_requested", "approved"]);
    assertEveryDecisionConsumesItsAttempt(w.decisions);
  });

  it("a hold that keeps the attempt (preserveAttemptId) saves no decision, so the owner's ruling is the only one on it", () => {
    const w = world({ maxReviewRounds: 1 });
    w.submit(SHA1);
    w.agentDecides(w.qa, "changes", SHA1);
    const held = w.issue.executionState!.currentStageAttemptId;
    // The task drifts out of in_review while the owner holds it; a touch by the author re-asserts the hold.
    w.issue.status = "in_progress";
    const touched = w.run({ actor: { agentId: w.coder } });
    expect(touched.decision).toBeUndefined();
    expect(w.issue.executionState!.currentStageAttemptId).toBe(held);
    w.ownerDecides("approve", SHA1);
    expect(w.decisions.filter((d) => d.stageAttemptId === held)).toHaveLength(1);
    assertEveryDecisionConsumesItsAttempt(w.decisions);
  });
});
