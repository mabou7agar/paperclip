import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { issueExecutionStateSchema } from "@paperclipai/shared";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy, parseIssueExecutionState } from "../services/issue-execution-policy.ts";
import {
  assertExecutionFence,
  canonicalRepositoryId,
  executionFence,
  stageCovered,
  stagePolicyKey,
  type CandidateSubmission,
} from "../services/review-candidate.ts";

// R-1 (OSA-826): synthesis OSA-820 §3 tests and the Tech Lead amendments A1–A6.
// Synthetic transitions only: no database, no wakes, no real task state.

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const archAgentId = "33333333-3333-4333-8333-333333333333";
const fallbackAgentId = "44444444-4444-4444-8444-444444444444";
const ctoUserId = "cto-user";
const ownerUserId = "owner-user";
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const REPO = "github.com/acme/app";
const DOC_REVISION = "dddddddd-0000-4000-8000-000000000001";

const declared = (sha: string, repositoryId: string | null = REPO): CandidateSubmission =>
  ({ kind: "git_commit", sha, repositoryId, verification: "declared" });
const captured = (sha: string): CandidateSubmission => ({
  kind: "git_commit", sha, repositoryId: REPO, verification: "server_captured",
  captureRef: { bindingRevision: 1, writerRunId: "55555555-5555-4555-8555-555555555555", eventKey: "e".repeat(64) },
});
const documentCandidate: CandidateSubmission = { kind: "document_revision", documentRevisionId: DOC_REVISION, verification: "server_verified_document" };

/** Review A (qa) → review B (arch) → approval C (cto user), the OSA-795 shape. */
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
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  responsibleUserId?: string | null;
  executionPolicy: IssueExecutionPolicy;
  executionState: IssueExecutionState | null;
};

type Actor = { agentId?: string; userId?: string };
type Step = {
  status?: string;
  actor: Actor;
  comment?: string;
  submission?: CandidateSubmission | null;
  echo?: { sha?: string; documentRevisionId?: string; scope?: { type: "whole" } | { type: "delta"; baseSha: string } } | null;
  policy?: IssueExecutionPolicy;
  fallbackReviewerAgentId?: string | null;
};

/** Apply one transition and return the issue as the service would write it. */
function step(issue: Issue, input: Step) {
  const policy = input.policy ?? issue.executionPolicy;
  const result = applyIssueExecutionPolicyTransition({
    issue,
    policy,
    previousPolicy: issue.executionPolicy,
    requestedStatus: input.status,
    requestedAssigneePatch: {},
    actor: input.actor,
    commentBody: input.comment ?? "Decision",
    ...(input.submission !== undefined ? { candidateSubmission: input.submission } : {}),
    reviewedCandidate: input.echo ?? null,
    fallbackReviewerAgentId: input.fallbackReviewerAgentId,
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

function draft(policy = threeStagePolicy()): Issue {
  return { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, responsibleUserId: ownerUserId, executionPolicy: policy, executionState: null };
}

const submit = (issue: Issue, submission: CandidateSubmission | null | undefined = declared(SHA1), status = "in_review") =>
  step(issue, { status, actor: { agentId: coderAgentId }, submission });
const approveAs = (issue: Issue, actor: Actor, echo: Step["echo"] = { sha: SHA1 }) => step(issue, { status: "done", actor, echo });
const requestChangesAs = (issue: Issue, actor: Actor) => step(issue, { status: "in_progress", actor, comment: "Needs changes" });

/** Submit at SHA1, approve A and B; approval C is pending. */
function atApproval(policy = threeStagePolicy()) {
  let issue = submit(draft(policy)).issue;
  issue = approveAs(issue, { agentId: qaAgentId }).issue;
  issue = approveAs(issue, { agentId: archAgentId }).issue;
  return issue;
}

describe("R-1 candidate binding and coverage", () => {
  it("1. OSA-795 shape: a resubmit at a new SHA after approval requests changes routes to the first review and keeps SHA1 coverage as prior", () => {
    const policy = threeStagePolicy();
    const [A, B, C] = policy.stages;
    let issue = atApproval(policy);
    expect(issue.executionState).toMatchObject({ currentStageId: C.id, completedStageIds: [A.id, B.id] });
    issue = requestChangesAs(issue, { userId: ctoUserId }).issue;
    const { issue: resubmitted } = submit(issue, declared(SHA2));
    const state = resubmitted.executionState!;
    expect(state).toMatchObject({ status: "pending", currentStageId: A.id, completedStageIds: [], candidate: { generation: 2, sha: SHA2 } });
    expect(resubmitted.assigneeAgentId).toBe(qaAgentId);
    expect(state.stageCoverage).toEqual({});
    expect(state.priorCoverage![A.id]).toMatchObject({ sha: SHA1, candidateGeneration: 1 });
    expect(state.priorCoverage![B.id]).toMatchObject({ sha: SHA1, candidateGeneration: 1 });
  });

  it("2. an unchanged resubmit at SHA1 keeps the generation and resumes at the approval stage with A and B covered", () => {
    const policy = threeStagePolicy();
    const [A, B, C] = policy.stages;
    const issue = requestChangesAs(atApproval(policy), { userId: ctoUserId }).issue;
    const { issue: resubmitted } = submit(issue, declared(SHA1));
    expect(resubmitted.executionState).toMatchObject({
      status: "pending", currentStageId: C.id, completedStageIds: [A.id, B.id], candidate: { generation: 1 },
    });
    expect(resubmitted.assigneeUserId).toBe(ctoUserId);
  });

  it("3. a resubmit with no candidateSha, capture or document is refused with candidate_required and returns no state", () => {
    const issue = requestChangesAs(atApproval(), { userId: ctoUserId }).issue;
    expect(thrown(() => submit(issue, null))).toMatchObject({ status: 422, details: { code: "candidate_required" } });
    expect(thrown(() => step(issue, { status: "in_review", actor: { agentId: coderAgentId } }))).toMatchObject({ details: { code: "candidate_required" } });
  });

  describe("4. X01 negatives", () => {
    it("refuses a declared-SHA approve without an echo", () => {
      const issue = submit(draft()).issue;
      expect(thrown(() => approveAs(issue, { agentId: qaAgentId }, null))).toMatchObject({ status: 422, details: { code: "candidate_echo_required" } });
    });

    it("refuses an echo of a different SHA", () => {
      const issue = submit(draft()).issue;
      expect(thrown(() => approveAs(issue, { agentId: qaAgentId }, { sha: SHA2 }))).toMatchObject({ status: 422, details: { code: "candidate_echo_mismatch" } });
    });

    it("OP-F1: a declared SHA whose repository could not be derived is refused at submit, before any state is written", () => {
      const before = draft();
      expect(thrown(() => submit(before, declared(SHA1, null)))).toMatchObject({ status: 422, details: { code: "candidate_repository_unbound" } });
      expect(before.executionState).toBeNull();
    });

    it("refuses to cover an already-persisted candidate with no repository (candidate_unverifiable)", () => {
      const pending = submit(draft()).issue;
      const legacy = { ...pending, executionState: { ...pending.executionState!, candidate: { ...pending.executionState!.candidate!, repositoryId: null } } };
      expect(thrown(() => approveAs(legacy, { agentId: qaAgentId }))).toMatchObject({ status: 422, details: { code: "candidate_required", reason: "candidate_unverifiable" } });
    });

    it("OP-F1: a bare reviewRequest.candidateSha with no resolved repository is refused at submit", () => {
      expect(thrown(() => applyIssueExecutionPolicyTransition({
        issue: draft(), policy: threeStagePolicy(), requestedStatus: "in_review", requestedAssigneePatch: {},
        actor: { agentId: coderAgentId }, reviewRequest: { instructions: "Review", candidateSha: SHA1 },
      }))).toMatchObject({ status: 422, details: { code: "candidate_repository_unbound" } });
    });
  });

  describe("5. X01 positives", () => {
    it("records reviewer_attested coverage for a declared SHA with a matching echo and a server-accepted repository", () => {
      const policy = threeStagePolicy();
      const { issue } = approveAs(submit(draft(policy)).issue, { agentId: qaAgentId });
      expect(issue.executionState!.stageCoverage![policy.stages[0].id]).toMatchObject({
        trust: "reviewer_attested", sha: SHA1, repositoryId: REPO, scope: { type: "whole" }, candidateGeneration: 1,
        actorAgentId: qaAgentId, stagePolicyKey: stagePolicyKey(policy.stages[0]),
      });
    });

    it("records server_captured coverage for a captured candidate", () => {
      const policy = threeStagePolicy();
      const { issue } = approveAs(submit(draft(policy), captured(SHA1)).issue, { agentId: qaAgentId });
      expect(issue.executionState!.stageCoverage![policy.stages[0].id]).toMatchObject({ trust: "server_captured" });
    });

    it("records server_verified_document coverage; a human approver may omit the echo, an agent may not", () => {
      const policy = normalizeIssueExecutionPolicy({ stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ] })!;
      const pending = submit(draft(policy), documentCandidate).issue;
      expect(thrown(() => approveAs(pending, { agentId: qaAgentId }, null))).toMatchObject({ details: { code: "candidate_echo_required" } });
      const reviewed = approveAs(pending, { agentId: qaAgentId }, { documentRevisionId: DOC_REVISION }).issue;
      const { result, issue } = approveAs(reviewed, { userId: ctoUserId }, null);
      expect(issue.executionState).toMatchObject({ status: "completed", completedStageIds: policy.stages.map((stage) => stage.id) });
      expect(issue.executionState!.stageCoverage![policy.stages[1].id]).toMatchObject({ trust: "server_verified_document", documentRevisionId: DOC_REVISION, sha: null });
      expect(result.decision!.body).toContain(DOC_REVISION);
    });
  });

  it("6. the candidate is frozen while a stage is pending, and only the author may name one", () => {
    const pending = submit(draft()).issue;
    // The reviewer, or the author, naming a different candidate mid-review.
    expect(thrown(() => step(pending, { status: "done", actor: { agentId: qaAgentId }, submission: declared(SHA2), echo: { sha: SHA1 } })))
      .toMatchObject({ status: 422, details: { code: "candidate_frozen" } });
    expect(thrown(() => step(pending, { actor: { agentId: coderAgentId }, submission: declared(SHA2) })))
      .toMatchObject({ details: { code: "candidate_frozen" } });
    // A non-author naming a candidate at the submit boundary.
    const returned = requestChangesAs(pending, { agentId: qaAgentId }).issue;
    expect(thrown(() => step(returned, { status: "in_review", actor: { agentId: qaAgentId }, submission: declared(SHA2) })))
      .toMatchObject({ details: { code: "candidate_submitter_invalid" } });
  });

  describe("delta chains (X02, A5)", () => {
    const oneStage = () => normalizeIssueExecutionPolicy({ stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }] })!;

    /** Whole review at SHA1 by stage A, then a resubmit at `nextSha` (a new generation). */
    function reviewedThenResubmitted(policy: IssueExecutionPolicy, nextSha: string, first: CandidateSubmission = declared(SHA1)) {
      let issue = submit(draft(policy), first).issue;
      issue = requestChangesAs(issue, { agentId: qaAgentId }).issue;
      // Re-review at SHA1 whole, then the author changes the code.
      issue = submit(issue, first).issue;
      const approved = approveAs(issue, { agentId: qaAgentId }, { sha: first.kind === "git_commit" ? first.sha : undefined }).issue;
      // A completed workflow is reopened for more work by a new submit.
      return submit({ ...approved, status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null }, declared(nextSha)).issue;
    }

    it("7. a delta approve at SHA2 on a valid whole SHA1 base covers SHA2", () => {
      const policy = oneStage();
      const issue = reviewedThenResubmitted(policy, SHA2);
      const { issue: done, result } = approveAs(issue, { agentId: qaAgentId }, { sha: SHA2, scope: { type: "delta", baseSha: SHA1 } });
      expect(done.executionState).toMatchObject({ status: "completed", completedStageIds: [policy.stages[0].id] });
      expect(done.executionState!.stageCoverage![policy.stages[0].id]).toMatchObject({
        sha: SHA2, candidateGeneration: 2, scope: { type: "delta", baseSha: SHA1, headSha: SHA2 },
      });
      expect(result.decision!.body).toContain(`"scope":{"type":"delta","baseSha":"${SHA1}","headSha":"${SHA2}"`);
    });

    it("8. a delta approve with no or a wrong base is refused with delta_base_uncovered", () => {
      const policy = oneStage();
      const fresh = submit(draft(policy), declared(SHA2)).issue;
      expect(thrown(() => approveAs(fresh, { agentId: qaAgentId }, { sha: SHA2, scope: { type: "delta", baseSha: SHA1 } })))
        .toMatchObject({ status: 422, details: { code: "delta_base_uncovered" } });
      const issue = reviewedThenResubmitted(policy, SHA2);
      expect(thrown(() => approveAs(issue, { agentId: qaAgentId }, { sha: SHA2, scope: { type: "delta", baseSha: SHA3 } })))
        .toMatchObject({ details: { code: "delta_base_uncovered" } });
    });

    it("9. a three-link chain SHA1 whole → SHA2 delta → SHA3 delta is covered; a broken link is refused", () => {
      const policy = oneStage();
      let issue = reviewedThenResubmitted(policy, SHA2);
      issue = approveAs(issue, { agentId: qaAgentId }, { sha: SHA2, scope: { type: "delta", baseSha: SHA1 } }).issue;
      issue = submit({ ...issue, status: "in_progress", assigneeAgentId: coderAgentId }, declared(SHA3)).issue;
      // The base is now SHA2, so a delta from SHA1 skips a link.
      expect(thrown(() => approveAs(issue, { agentId: qaAgentId }, { sha: SHA3, scope: { type: "delta", baseSha: SHA1 } })))
        .toMatchObject({ details: { code: "delta_base_uncovered" } });
      const done = approveAs(issue, { agentId: qaAgentId }, { sha: SHA3, scope: { type: "delta", baseSha: SHA2 } }).issue;
      expect(stageCovered(policy.stages[0], done.executionState)).toBe(true);
      expect(done.executionState!.stageCoverage![policy.stages[0].id]).toMatchObject({ sha: SHA3, candidateGeneration: 3, scope: { baseSha: SHA2 } });
    });

    it("9 (A5). a stage that skipped a generation keeps its older base and can delta from its last covered SHA", () => {
      const policy = threeStagePolicy();
      const [A, B] = policy.stages;
      // Generation 1 at SHA1: A approves, B requests changes.
      let issue = submit(draft(policy), declared(SHA1)).issue;
      issue = approveAs(issue, { agentId: qaAgentId }).issue;
      issue = requestChangesAs(issue, { agentId: archAgentId }).issue;
      // Generation 2 at SHA2: A requests changes, so A has no generation-2 coverage.
      issue = submit(issue, declared(SHA2)).issue;
      expect(issue.executionState!.priorCoverage![A.id]).toMatchObject({ sha: SHA1, candidateGeneration: 1 });
      issue = requestChangesAs(issue, { agentId: qaAgentId }).issue;
      // Generation 3 at SHA3: only keys covered at generation 2 are moved aside, so A's SHA1 base survives.
      issue = submit(issue, captured(SHA3)).issue;
      expect(issue.executionState!.priorCoverage![A.id]).toMatchObject({ sha: SHA1, candidateGeneration: 1 });
      const { issue: reviewed } = approveAs(issue, { agentId: qaAgentId }, { sha: SHA3, scope: { type: "delta", baseSha: SHA1 } });
      // A delta's trust is the weaker of its own (server_captured) and its base's (reviewer_attested).
      expect(reviewed.executionState!.stageCoverage![A.id]).toMatchObject({ trust: "reviewer_attested", scope: { type: "delta", baseSha: SHA1, headSha: SHA3 } });
      expect(reviewed.executionState).toMatchObject({ currentStageId: B.id });
    });
  });

  it("10. editing one stage's participants uncovers only that stage at the same SHA", () => {
    const policy = threeStagePolicy();
    const [A, B, C] = policy.stages;
    const issue = atApproval(policy);
    const edited = normalizeIssueExecutionPolicy({ ...policy, stages: [A,
      { ...B, participants: [...B.participants, { type: "agent", agentId: fallbackAgentId }] }, C] })!;
    expect(stageCovered(edited.stages[0], issue.executionState)).toBe(true);
    expect(stageCovered(edited.stages[1], issue.executionState)).toBe(false);
    // The approval is the last pending stage; the completion gate routes to B instead of completing.
    const { issue: routed, result } = approveAs({ ...issue, executionPolicy: edited }, { userId: ctoUserId });
    expect(routed.executionState).toMatchObject({ status: "pending", currentStageId: B.id, completedStageIds: [A.id, C.id] });
    expect(result.decision!.body).toContain('"route":"uncovered_required_stage"');
  });

  describe("11. X03 fence: stale transitions conflict (pure; the locked-row path is in the persistence suite)", () => {
    for (const guarded of [false, true]) {
      it(`approve vs request_changes, duplicate approve, generation change and policy edit (reviewGuard ${guarded ? "present" : "absent"})`, () => {
        const base = threeStagePolicy();
        const policy = guarded ? normalizeIssueExecutionPolicy({ ...base, reviewGuard: { mode: "progress", maxStalledRounds: 3 } })! : base;
        const pending = submit(draft(policy)).issue;
        const approve = approveAs(pending, { agentId: qaAgentId });
        const reject = requestChangesAs(pending, { agentId: qaAgentId });
        const fenceOf = (issue: Issue) => executionFence({ status: issue.status, state: issue.executionState, policy: issue.executionPolicy });
        expect(approve.result.executionFence).toEqual(fenceOf(pending));
        expect(reject.result.executionFence).toEqual(fenceOf(pending));
        // The approve commits first; the request computed from the same state is stale.
        expect(thrown(() => assertExecutionFence(reject.result.executionFence!, fenceOf(approve.issue))))
          .toMatchObject({ status: 409, details: { code: "execution_state_changed" } });
        // A duplicate approve: currentStageId has already moved.
        expect(thrown(() => assertExecutionFence(approve.result.executionFence!, fenceOf(approve.issue))))
          .toMatchObject({ status: 409 });
        // A generation change (resubmit at a new SHA) after the approve was computed.
        const regenerated = { ...pending, executionState: { ...pending.executionState!, candidate: { ...pending.executionState!.candidate!, generation: 2 } } };
        expect(thrown(() => assertExecutionFence(approve.result.executionFence!, fenceOf(regenerated)))).toMatchObject({ status: 409, details: { changed: ["generation"] } });
        // A policy edit to the pending stage after the approve was computed.
        const editedPolicy = normalizeIssueExecutionPolicy({ ...policy, stages: [
          { ...policy.stages[0], participants: [...policy.stages[0].participants, { type: "agent", agentId: fallbackAgentId }] },
          ...policy.stages.slice(1),
        ] })!;
        expect(thrown(() => assertExecutionFence(approve.result.executionFence!, fenceOf({ ...pending, executionPolicy: editedPolicy }))))
          .toMatchObject({ status: 409, details: { changed: expect.arrayContaining(["stagePolicyKey", "policyKey"]) } });
        // Unchanged: no conflict.
        expect(() => assertExecutionFence(approve.result.executionFence!, fenceOf(pending))).not.toThrow();
      });

      it(`R1-SR-F1: a later stage added or edited, or a reject then same-SHA resubmit, still conflicts (reviewGuard ${guarded ? "present" : "absent"})`, () => {
        const base = normalizeIssueExecutionPolicy({ stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }] })!;
        const policy = guarded ? normalizeIssueExecutionPolicy({ ...base, reviewGuard: { mode: "progress", maxStalledRounds: 3 } })! : base;
        const fenceOf = (issue: Issue) => executionFence({ status: issue.status, state: issue.executionState, policy: issue.executionPolicy });
        const pending = submit(draft(policy)).issue;
        // A final-stage approval computed under [A] would complete the workflow.
        const approve = approveAs(pending, { agentId: qaAgentId });
        expect(approve.issue.executionState).toMatchObject({ status: "completed" });
        // A required approval B is added; A's id, participants and the pending state are unchanged.
        const withB = normalizeIssueExecutionPolicy({ ...policy, stages: [...policy.stages,
          { type: "approval", participants: [{ type: "user", userId: ctoUserId }] }] })!;
        expect(thrown(() => assertExecutionFence(approve.result.executionFence!, fenceOf({ ...pending, executionPolicy: withB }))))
          .toMatchObject({ status: 409, details: { code: "execution_state_changed", changed: ["policyKey"] } });
        // ABA: the reviewer rejects, the author resubmits the same SHA to the same reviewer.
        const rejected = requestChangesAs(pending, { agentId: qaAgentId }).issue;
        const resubmitted = submit(rejected, declared(SHA1)).issue;
        expect(resubmitted.executionState).toMatchObject({ status: "pending", currentStageId: pending.executionState!.currentStageId,
          currentParticipant: pending.executionState!.currentParticipant, candidate: { generation: 1 } });
        expect(thrown(() => assertExecutionFence(approve.result.executionFence!, fenceOf(resubmitted))))
          .toMatchObject({ status: 409, details: { changed: expect.arrayContaining(["lastDecisionId", "reviewAttemptId"]) } });
        // A cleared review resubmitted at the same SHA is a new attempt too.
        const resubmittedAfterClear = submit({ ...pending, status: "in_progress", assigneeAgentId: coderAgentId, executionState: null }, declared(SHA1)).issue;
        expect(thrown(() => assertExecutionFence(approve.result.executionFence!, fenceOf(resubmittedAfterClear))))
          .toMatchObject({ status: 409, details: { changed: expect.arrayContaining(["reviewAttemptId"]) } });
      });
    }
  });

  describe("12 (A2). a review with no candidate never completes and never cycles between reviewers", () => {
    const legacyAtApproval = (policy: IssueExecutionPolicy): Issue => ({
      ...draft(policy),
      status: "in_review", assigneeAgentId: null, assigneeUserId: ctoUserId,
      executionState: {
        status: "pending", currentStageId: policy.stages[2].id, currentStageIndex: 2, currentStageType: "approval",
        currentParticipant: { type: "user", agentId: null, userId: ctoUserId }, returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
        reviewRequest: null, completedStageIds: [policy.stages[0].id, policy.stages[1].id], lastDecisionId: null, lastDecisionOutcome: "approved",
      },
    });

    it("12. an approve on a legacy pending final stage with old completedStageIds and no candidate is refused with candidate_required", () => {
      const policy = threeStagePolicy();
      expect(thrown(() => approveAs(legacyAtApproval(policy), { userId: ctoUserId }, null)))
        .toMatchObject({ status: 422, details: { code: "candidate_required" } });
    });

    it("no reviewer-to-reviewer cycle: the reviewer requests changes, the work returns to the author, and the author binds a candidate", () => {
      const policy = threeStagePolicy();
      const returned = requestChangesAs(legacyAtApproval(policy), { userId: ctoUserId }).issue;
      expect(returned).toMatchObject({ status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null });
      expect(returned.executionState).toMatchObject({ status: "changes_requested" });
      // Legacy completedStageIds are not coverage: the bound resubmit starts at the first stage.
      const resubmitted = submit(returned, declared(SHA1)).issue;
      expect(resubmitted.executionState).toMatchObject({ status: "pending", currentStageId: policy.stages[0].id, completedStageIds: [] });
      // Each stage is visited exactly once, in order, then the workflow completes.
      const visited = [resubmitted.executionState!.currentStageId];
      let issue = resubmitted;
      for (const actor of [{ agentId: qaAgentId }, { agentId: archAgentId }, { userId: ctoUserId }]) {
        issue = approveAs(issue, actor).issue;
        visited.push(issue.executionState!.currentStageId);
      }
      expect(visited).toEqual([...policy.stages.map((stage) => stage.id), null]);
      expect(issue.executionState).toMatchObject({ status: "completed" });
    });
  });

  it("13. an earlier stage inserted while the final stage is pending: the approve routes there, then completes", () => {
    const policy = threeStagePolicy();
    const [A, B, C] = policy.stages;
    const issue = atApproval(policy);
    const inserted = "66666666-6666-4666-8666-666666666666";
    const withInserted = normalizeIssueExecutionPolicy({ ...policy, stages: [A,
      { id: inserted, type: "review", participants: [{ type: "agent", agentId: fallbackAgentId }] }, B, C] })!;
    const { issue: routed } = approveAs({ ...issue, executionPolicy: withInserted }, { userId: ctoUserId });
    expect(routed.executionState).toMatchObject({ status: "pending", currentStageId: inserted, completedStageIds: [A.id, B.id, C.id] });
    expect(routed.assigneeAgentId).toBe(fallbackAgentId);
    const { issue: done } = approveAs(routed, { agentId: fallbackAgentId });
    expect(done.executionState).toMatchObject({ status: "completed", completedStageIds: [A.id, inserted, B.id, C.id] });
  });

  it("18. a self-only stage selects the company fallback reviewer when one is eligible", () => {
    const policy = normalizeIssueExecutionPolicy({ stages: [{ type: "review", participants: [{ type: "agent", agentId: coderAgentId }] }] })!;
    const { issue, result } = step(draft(policy), { status: "in_review", actor: { agentId: coderAgentId }, submission: declared(SHA1), fallbackReviewerAgentId: fallbackAgentId });
    expect(issue.assigneeAgentId).toBe(fallbackAgentId);
    expect(issue.executionState).toMatchObject({ status: "pending", reviewFallbackParticipant: true });
    expect(result.reviewerFallback).toEqual({ stageId: policy.stages[0].id, agentId: fallbackAgentId });
  });

  it("19. an unbound submit on a self-only stage terminates with candidate_required (no skip loop)", () => {
    const policy = normalizeIssueExecutionPolicy({ stages: [
      { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
      { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
    ] })!;
    expect(thrown(() => submit(draft(policy), null, "done"))).toMatchObject({ status: 422, details: { code: "candidate_required" } });
  });

  it("A3 option 1. a submit with no eligible reviewer returns no_eligible_reviewer and produces no state", () => {
    const policy = normalizeIssueExecutionPolicy({ stages: [
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "approval", participants: [{ type: "agent", agentId: coderAgentId }] },
    ] })!;
    const before = draft(policy);
    expect(thrown(() => submit(before, declared(SHA1)))).toMatchObject({
      status: 422, details: { code: "no_eligible_reviewer", stageId: policy.stages[1].id, stageType: "approval" },
    });
    expect(before.executionState).toBeNull();
  });

  describe("counters (target 5)", () => {
    it("23. an approve keeps changesRequestedCount, so the cap is reached across stages", () => {
      const policy = normalizeIssueExecutionPolicy({ ...threeStagePolicy(), maxReviewRounds: 3 })!;
      let issue = submit(draft(policy)).issue;
      for (const _round of [1, 2]) {
        issue = requestChangesAs(issue, { agentId: qaAgentId }).issue;
        issue = submit(issue).issue;
      }
      issue = approveAs(issue, { agentId: qaAgentId }).issue;
      expect(issue.executionState).toMatchObject({ currentStageId: policy.stages[1].id, changesRequestedCount: 2 });
      // Round 3 on stage B reaches the cap and escalates to the responsible human.
      const { issue: escalated, result } = requestChangesAs(issue, { agentId: archAgentId });
      expect(result.decision).toMatchObject({ outcome: "changes_requested" });
      expect(escalated).toMatchObject({ status: "in_review", assigneeUserId: ownerUserId });
      expect(escalated.executionState).toMatchObject({ changesRequestedCount: 3, currentParticipant: { type: "user", userId: ownerUserId } });
    });

    it("24. a re-route for a new candidate generation neither increments nor resets the count", () => {
      let issue = submit(draft()).issue;
      issue = requestChangesAs(issue, { agentId: qaAgentId }).issue;
      expect(issue.executionState!.changesRequestedCount).toBe(1);
      issue = submit(issue, declared(SHA2)).issue;
      expect(issue.executionState).toMatchObject({ candidate: { generation: 2 }, changesRequestedCount: 1 });
    });
  });

  it("25. completed and pending builders carry the task-scoped keys; reviewProgress and escalation flags stay stage-scoped", () => {
    const policy = threeStagePolicy();
    const [A, B] = policy.stages;
    let issue = submit(draft(policy)).issue;
    issue = requestChangesAs(issue, { agentId: qaAgentId }).issue;
    issue = submit(issue, declared(SHA2)).issue;
    const flagged: Issue = { ...issue, executionState: { ...issue.executionState!, reviewEscalationAgentUsed: true,
      reviewProgress: { stageId: A.id, stalledRounds: 1, openFindingIds: [], requiredGateIds: [], creditedFindingIds: [], creditedGateIds: [], lastAssessment: null } } };
    const { issue: advanced } = approveAs(flagged, { agentId: qaAgentId }, { sha: SHA2 });
    const state = advanced.executionState!;
    expect(state).toMatchObject({
      currentStageId: B.id, changesRequestedCount: 1, returnAssignee: { type: "agent", agentId: coderAgentId },
      candidate: { generation: 2, sha: SHA2 },
    });
    expect(state.priorCoverage).toEqual({});
    expect(state.stageCoverage![A.id]).toMatchObject({ sha: SHA2 });
    expect(state.reviewProgress).toBeUndefined();
    expect(state.reviewEscalationAgentUsed).toBeUndefined();
    const done = approveAs(approveAs(advanced, { agentId: archAgentId }, { sha: SHA2 }).issue, { userId: ctoUserId }, { sha: SHA2 }).issue;
    expect(done.executionState).toMatchObject({ status: "completed", changesRequestedCount: 1, candidate: { generation: 2 }, returnAssignee: { agentId: coderAgentId } });
    expect(Object.keys(done.executionState!.stageCoverage!)).toHaveLength(3);
  });

  it("26. OSA-769 authorProviders on the one candidate record: kept on an unchanged resubmit, cleared on a new generation", () => {
    const pending = submit(draft()).issue;
    const withProviders: Issue = { ...pending, executionState: { ...pending.executionState!,
      candidate: { ...pending.executionState!.candidate!, authorProviders: ["anthropic"] } } };
    const returned = requestChangesAs(withProviders, { agentId: qaAgentId }).issue;
    expect(submit(returned, declared(SHA1)).issue.executionState!.candidate!.authorProviders).toEqual(["anthropic"]);
    expect(submit(returned, declared(SHA2)).issue.executionState!.candidate!.authorProviders).toBeUndefined();
    // One record: no second top-level identity key is written.
    expect(Object.keys(submit(returned, declared(SHA2)).issue.executionState!)).not.toContain("authorProviders");
  });

  it("27. Zod: an old state parses with no candidate; the new keys round-trip; unknown keys are still stripped", () => {
    const old = {
      status: "pending", currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", currentStageIndex: 0, currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId }, returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    };
    const parsedOld = issueExecutionStateSchema.parse(old);
    expect(parsedOld.candidate ?? null).toBeNull();
    expect(stageCovered(threeStagePolicy().stages[0], parsedOld as IssueExecutionState)).toBe(false);
    const written = atApproval().executionState!;
    const roundTripped = issueExecutionStateSchema.parse(JSON.parse(JSON.stringify({ ...written, futureKey: "dropped" })));
    expect(roundTripped.candidate).toEqual(written.candidate);
    expect(roundTripped.stageCoverage).toEqual(written.stageCoverage);
    expect("futureKey" in roundTripped).toBe(false);
    // A malformed coverage receipt is not silently accepted.
    expect(issueExecutionStateSchema.safeParse({ ...written, stageCoverage: { [written.currentStageId!]: { sha: "short" } } }).success).toBe(false);
  });

  it("28. the source-review handoff mirror uses the shared coverage predicate (one rule)", () => {
    const source = readFileSync(new URL("../services/source-review-handoff.ts", import.meta.url), "utf8");
    expect(source).toMatch(/import \{[^}]*\bstageCovered\b[^}]*\} from "\.\/review-candidate\.js"/);
    expect(source).toMatch(/import \{[^}]*\bfirstUncoveredStage\b[^}]*\} from "\.\/review-candidate\.js"/);
    expect(source).not.toMatch(/completedStageIds\.includes/);
  });

  it("29. decision bodies carry a receipt with the full SHA or document revision, the generation, scope and trust", () => {
    const { result } = approveAs(submit(draft()).issue, { agentId: qaAgentId });
    const line = result.decision!.body.split("\n").find((entry) => entry.startsWith("Review coverage receipt: "))!;
    expect(JSON.parse(line.slice("Review coverage receipt: ".length))).toMatchObject({
      generation: 1, kind: "git_commit", sha: SHA1, repositoryId: REPO, trust: "reviewer_attested", scope: { type: "whole" },
    });
    expect(result.decision!.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("canonical repository ids accept URLs, scp form and host/owner/name, and reject everything else", () => {
    for (const value of ["https://github.com/Acme/app.git", "git@github.com:Acme/app.git", "ssh://git@github.com/Acme/app.git", "github.com/Acme/app", "HTTPS://GitHub.com/Acme/app/"]) {
      expect(canonicalRepositoryId(value)).toBe("github.com/Acme/app");
    }
    for (const value of ["", "app", "acme/app", "https://github.com/acme", "https://github.com/a/b?x=1", null]) {
      expect(canonicalRepositoryId(value)).toBeNull();
    }
  });

  describe("H2: a reassignment while changes are requested hands the work to the new author", () => {
    const newCoderAgentId = "66666666-6666-4666-8666-666666666666";
    const leadUser: Actor = { userId: ownerUserId };

    /** An ordinary assignee-only PATCH by the lead (the route authorizes it). */
    function reassign(issue: Issue, agentId: string, status?: string) {
      const result = applyIssueExecutionPolicyTransition({ issue, policy: issue.executionPolicy, previousPolicy: issue.executionPolicy,
        requestedStatus: status, requestedAssigneePatch: { assigneeAgentId: agentId, assigneeUserId: null }, actor: leadUser });
      return { result, issue: { ...issue, assigneeAgentId: agentId, assigneeUserId: null, ...(status ? { status } : {}),
        ...(result.patch.executionState !== undefined ? { executionState: parseIssueExecutionState(result.patch.executionState) } : {}) } };
    }
    const submitAs = (issue: Issue, agentId: string, submission: CandidateSubmission | null = declared(SHA2), fallback?: string) =>
      step(issue, { status: "in_review", actor: { agentId }, submission, fallbackReviewerAgentId: fallback });
    const changesRequested = (policy = threeStagePolicy()) => requestChangesAs(atApproval(policy), { userId: ctoUserId }).issue;

    it("(a) the reassigned author resubmits a named candidate; the old author's submit is refused", () => {
      const policy = threeStagePolicy();
      const { issue: reassigned } = reassign(changesRequested(policy), newCoderAgentId);
      expect(reassigned.executionState).toMatchObject({ status: "changes_requested",
        returnAssignee: { type: "agent", agentId: newCoderAgentId }, priorAuthors: [{ type: "agent", agentId: coderAgentId }] });

      expect(thrown(() => submitAs(reassigned, coderAgentId))).toMatchObject({ status: 422, details: { code: "candidate_submitter_invalid" } });

      const { issue: resubmitted } = submitAs(reassigned, newCoderAgentId);
      expect(resubmitted.executionState).toMatchObject({ status: "pending", currentStageId: policy.stages[0].id,
        candidate: { generation: 2, sha: SHA2, setByAgentId: newCoderAgentId }, returnAssignee: { agentId: newCoderAgentId } });
      expect(resubmitted.assigneeAgentId).toBe(qaAgentId);
    });

    it("(b) without capture, the new author's unnamed submit keeps the existing candidate_required refusal", () => {
      const { issue: reassigned } = reassign(changesRequested(), newCoderAgentId);
      expect(thrown(() => submitAs(reassigned, newCoderAgentId, null))).toMatchObject({ status: 422, details: { code: "candidate_required" } });
    });

    it("the previous author is excluded from every stage and from the fallback for the rest of the cycle", () => {
      // The old author is also a configured reviewer of A, listed first.
      const policy = normalizeIssueExecutionPolicy({ stages: [
        { type: "review", participants: [{ type: "agent", agentId: coderAgentId }, { type: "agent", agentId: qaAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ] })!;
      const [A, B] = policy.stages;
      let issue = step(draft(policy), { status: "in_review", actor: { agentId: coderAgentId }, submission: declared(SHA1),
        fallbackReviewerAgentId: fallbackAgentId }).issue;
      expect(issue.assigneeAgentId).toBe(qaAgentId);
      issue = requestChangesAs(issue, { agentId: qaAgentId }).issue;
      issue = reassign(issue, newCoderAgentId).issue;
      // Stage B's only participant is the old author: refused without a fallback, and the old author is never one.
      expect(thrown(() => submitAs(issue, newCoderAgentId))).toMatchObject({ details: { code: "no_eligible_reviewer", stageId: B.id } });
      expect(thrown(() => submitAs(issue, newCoderAgentId, declared(SHA2), coderAgentId))).toMatchObject({ details: { code: "no_eligible_reviewer", stageId: B.id } });
      let { issue: next } = submitAs(issue, newCoderAgentId, declared(SHA2), fallbackAgentId);
      expect(next.executionState).toMatchObject({ currentStageId: A.id, currentParticipant: { agentId: qaAgentId } });
      next = step(next, { status: "done", actor: { agentId: qaAgentId }, echo: { sha: SHA2 }, fallbackReviewerAgentId: fallbackAgentId }).issue;
      expect(next.executionState).toMatchObject({ currentStageId: B.id, currentParticipant: { agentId: fallbackAgentId }, reviewFallbackParticipant: true,
        priorAuthors: [{ agentId: coderAgentId }] });
    });

    it("the new author loses its approvals of this generation and is excluded from every stage and from the fallback", () => {
      const policy = threeStagePolicy();
      const [A, B, C] = policy.stages;
      // The reviewer of B becomes the author.
      const { issue: reassigned } = reassign(changesRequested(policy), archAgentId);
      expect(Object.keys(reassigned.executionState!.stageCoverage!)).toEqual([A.id]);
      expect(reassigned.executionState!.completedStageIds).toEqual([A.id]);
      // An unchanged resubmit cannot inherit its own approval of B, or take B as the fallback.
      expect(thrown(() => submitAs(reassigned, archAgentId, declared(SHA1)))).toMatchObject({ details: { code: "no_eligible_reviewer", stageId: B.id } });
      expect(thrown(() => submitAs(reassigned, archAgentId, declared(SHA1), archAgentId))).toMatchObject({ details: { code: "no_eligible_reviewer", stageId: B.id } });
      const { issue: atB } = submitAs(reassigned, archAgentId, declared(SHA1), fallbackAgentId);
      expect(atB.executionState).toMatchObject({ status: "pending", currentStageId: B.id, currentParticipant: { agentId: fallbackAgentId },
        candidate: { generation: 1 }, completedStageIds: [A.id] });
      // A new candidate is a new generation: every stage runs again, none by the new author.
      let { issue: next } = submitAs(reassigned, archAgentId, declared(SHA2), fallbackAgentId);
      expect(next.executionState).toMatchObject({ currentStageId: A.id, currentParticipant: { agentId: qaAgentId } });
      next = step(next, { status: "done", actor: { agentId: qaAgentId }, echo: { sha: SHA2 }, fallbackReviewerAgentId: fallbackAgentId }).issue;
      expect(next.executionState).toMatchObject({ currentStageId: B.id, currentParticipant: { agentId: fallbackAgentId } });
      expect(thrown(() => step(next, { status: "done", actor: { agentId: archAgentId }, echo: { sha: SHA2 } })))
        .toMatchObject({ status: 422 });
      next = step(next, { status: "done", actor: { agentId: fallbackAgentId }, echo: { sha: SHA2 } }).issue;
      expect(next.executionState).toMatchObject({ currentStageId: C.id, currentParticipant: { userId: ctoUserId } });
    });

    describe("F1: a reviewer reassigned as author never underwrites a delta review", () => {
      // S: review by qa or arch (qa first); C: approval by the CTO.
      const sharedReview = () => normalizeIssueExecutionPolicy({ stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }, { type: "agent", agentId: archAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ] })!;

      /** qa approves S at SHA1; changes are requested at SHA2 on S; returns the state before the reassignment. */
      function qaApprovedThenChangesAtSha2(policy: IssueExecutionPolicy) {
        const [S] = policy.stages;
        let issue = submit(draft(policy), declared(SHA1)).issue;
        issue = approveAs(issue, { agentId: qaAgentId }).issue;
        issue = requestChangesAs(issue, { userId: ctoUserId }).issue;
        issue = submit(issue, declared(SHA2)).issue;
        expect(issue.executionState!.priorCoverage![S.id]).toMatchObject({ sha: SHA1, actorAgentId: qaAgentId });
        return requestChangesAs(issue, { agentId: qaAgentId }).issue;
      }
      const deltaFromSha1 = { sha: SHA3, scope: { type: "delta" as const, baseSha: SHA1 } };

      it("B approves SHA1, changes at SHA2, B becomes author at SHA3: the delta approval on B's base is refused", () => {
        const policy = sharedReview();
        const [S, C] = policy.stages;
        const { issue: reassigned } = reassign(qaApprovedThenChangesAtSha2(policy), qaAgentId);
        expect(reassigned.executionState!.priorCoverage![S.id]).toBeUndefined();
        const { issue: atS } = submitAs(reassigned, qaAgentId, declared(SHA3));
        expect(atS.executionState).toMatchObject({ currentStageId: S.id, currentParticipant: { agentId: archAgentId }, candidate: { generation: 3 } });
        expect(thrown(() => approveAs(atS, { agentId: archAgentId }, deltaFromSha1)))
          .toMatchObject({ status: 422, details: { code: "delta_base_uncovered" } });
        // A whole review by the other reviewer still covers S.
        expect(approveAs(atS, { agentId: archAgentId }, { sha: SHA3 }).issue.executionState).toMatchObject({ currentStageId: C.id });
      });

      it("a state persisted before this fix, with B's base still present, is refused at approval", () => {
        const policy = sharedReview();
        const [S] = policy.stages;
        const before = qaApprovedThenChangesAtSha2(policy);
        const { issue: reassigned } = reassign(before, qaAgentId);
        const legacy = { ...reassigned, executionState: { ...reassigned.executionState!, priorCoverage: before.executionState!.priorCoverage } };
        const { issue: atS } = submitAs(legacy, qaAgentId, declared(SHA3));
        expect(atS.executionState!.priorCoverage![S.id]).toMatchObject({ actorAgentId: qaAgentId });
        expect(thrown(() => approveAs(atS, { agentId: archAgentId }, deltaFromSha1)))
          .toMatchObject({ status: 422, details: { code: "delta_base_uncovered" } });
      });

      it("after a reassignment, a delta base that is itself a delta is refused (its chain may pass through the new author)", () => {
        const policy = sharedReview();
        const [S] = policy.stages;
        const before = qaApprovedThenChangesAtSha2(policy);
        const qaBase = before.executionState!.priorCoverage![S.id];
        // A third reviewer's delta at SHA1, whose own base the state cannot attribute.
        const chained = { [S.id]: { ...qaBase, actorAgentId: fallbackAgentId, scope: { type: "delta" as const, baseSha: SHA2, headSha: SHA1, priorCoverageDecisionId: null } } };
        const { issue: reassigned } = reassign(before, qaAgentId);
        const { issue: atS } = submitAs({ ...reassigned, executionState: { ...reassigned.executionState!, priorCoverage: chained } }, qaAgentId, declared(SHA3));
        expect(thrown(() => approveAs(atS, { agentId: archAgentId }, deltaFromSha1)))
          .toMatchObject({ status: 422, details: { code: "delta_base_uncovered" } });
        // Control: with no reassignment in the cycle, the same chained base is accepted as before.
        const unassigned = { ...atS, executionState: { ...atS.executionState!, priorAuthors: undefined, returnAssignee: { type: "agent" as const, agentId: coderAgentId, userId: null } } };
        expect(approveAs(unassigned, { agentId: archAgentId }, deltaFromSha1).issue.executionState!.stageCoverage![S.id])
          .toMatchObject({ scope: { type: "delta", baseSha: SHA1 } });
      });
    });

    describe("SR-834-2: after a reassignment only a whole review by a non-author covers a stage", () => {
      // S: review by qa (B) or arch (C); D: approval by the CTO.
      const sharedReview = () => normalizeIssueExecutionPolicy({ stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }, { type: "agent", agentId: archAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ] })!;
      /** A submit by `author` that names `preferred` as the reviewer, as the PATCH route does. */
      const submitPreferring = (issue: Issue, author: string, submission: CandidateSubmission, preferred: string) => {
        const result = applyIssueExecutionPolicyTransition({ issue, policy: issue.executionPolicy, previousPolicy: issue.executionPolicy,
          requestedStatus: "in_review", requestedAssigneePatch: { assigneeAgentId: preferred, assigneeUserId: null },
          actor: { agentId: author }, candidateSubmission: submission });
        return { ...issue, status: result.patch.status as string, assigneeAgentId: result.patch.assigneeAgentId as string,
          executionState: parseIssueExecutionState(result.patch.executionState) };
      };

      /** B whole-approves S at SHA1; C delta-approves S at SHA2 on it; D requests changes. */
      function deltaOnBsApproval(policy: IssueExecutionPolicy) {
        const [S, D] = policy.stages;
        let issue = submit(draft(policy), declared(SHA1)).issue;
        issue = approveAs(issue, { agentId: qaAgentId }).issue;
        issue = requestChangesAs(issue, { userId: ctoUserId }).issue;
        issue = submitPreferring(issue, coderAgentId, declared(SHA2), archAgentId);
        expect(issue.executionState).toMatchObject({ currentStageId: S.id, currentParticipant: { agentId: archAgentId } });
        issue = approveAs(issue, { agentId: archAgentId }, { sha: SHA2, scope: { type: "delta", baseSha: SHA1 } }).issue;
        expect(issue.executionState!.stageCoverage![S.id]).toMatchObject({ actorAgentId: archAgentId, scope: { type: "delta", baseSha: SHA1 } });
        expect(issue.executionState).toMatchObject({ currentStageId: D.id });
        return requestChangesAs(issue, { userId: ctoUserId }).issue;
      }

      it("B becomes author and resubmits SHA2 unchanged: S is uncovered, C's delta cannot cover it, C's whole review does", () => {
        const policy = sharedReview();
        const [S, D] = policy.stages;
        const { issue: reassigned } = reassign(deltaOnBsApproval(policy), qaAgentId);
        expect(reassigned.executionState!.stageCoverage).toEqual({});
        const { issue: atS } = submitAs(reassigned, qaAgentId, declared(SHA2));
        expect(atS.executionState).toMatchObject({ status: "pending", currentStageId: S.id, currentParticipant: { agentId: archAgentId },
          candidate: { generation: 2 }, completedStageIds: [] });
        expect(thrown(() => approveAs(atS, { agentId: archAgentId }, { sha: SHA2, scope: { type: "delta", baseSha: SHA1 } })))
          .toMatchObject({ status: 422, details: { code: "delta_base_uncovered", reason: "reassigned_cycle_requires_whole_review" } });
        const covered = approveAs(atS, { agentId: archAgentId }, { sha: SHA2 }).issue;
        expect(covered.executionState).toMatchObject({ currentStageId: D.id, completedStageIds: [S.id] });
      });

      it("a state persisted before this fix, with C's delta still current, does not count S as covered", () => {
        const policy = sharedReview();
        const [S] = policy.stages;
        const before = deltaOnBsApproval(policy);
        const { issue: reassigned } = reassign(before, qaAgentId);
        const legacy = { ...reassigned, executionState: { ...reassigned.executionState!, stageCoverage: before.executionState!.stageCoverage } };
        expect(stageCovered(S, legacy.executionState)).toBe(false);
        const { issue: atS } = submitAs(legacy, qaAgentId, declared(SHA2));
        expect(atS.executionState).toMatchObject({ currentStageId: S.id, currentParticipant: { agentId: archAgentId }, completedStageIds: [] });
      });

      it("control: with no reassignment, an unchanged resubmit still reuses C's delta coverage", () => {
        const policy = sharedReview();
        const [S, D] = policy.stages;
        const { issue: resubmitted } = submit(deltaOnBsApproval(policy), declared(SHA2));
        expect(resubmitted.executionState).toMatchObject({ currentStageId: D.id, completedStageIds: [S.id] });
      });
    });

    it("leaves the author alone when the assignee is unchanged, unassigned, or named on a submit (preferred reviewer)", () => {
      const issue = changesRequested();
      expect(reassign(issue, coderAgentId).result.patch.executionState).toBeUndefined();
      const unassigned = applyIssueExecutionPolicyTransition({ issue, policy: issue.executionPolicy, previousPolicy: issue.executionPolicy,
        requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: null }, actor: leadUser });
      expect(unassigned.patch.executionState).toBeUndefined();
      const named = applyIssueExecutionPolicyTransition({ issue, policy: issue.executionPolicy, previousPolicy: issue.executionPolicy,
        requestedStatus: "in_review", requestedAssigneePatch: { assigneeAgentId: archAgentId, assigneeUserId: null },
        actor: { agentId: coderAgentId }, candidateSubmission: declared(SHA1) });
      expect(parseIssueExecutionState(named.patch.executionState)).toMatchObject({ returnAssignee: { agentId: coderAgentId } });
      expect(parseIssueExecutionState(named.patch.executionState)!.priorAuthors).toBeUndefined();
    });
  });
});
