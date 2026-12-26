import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy, parseIssueExecutionState } from "./issue-execution-policy.js";
import { agents, companies } from "@paperclipai/db";
import { configuredSourceReviewTransition, prepareSourceReviewHandoff } from "./source-review-handoff.js";
import { applyIssueExecutionPolicyTransitionWithReviewerFallback } from "./review-escalation-agent.js";
import { captureEventKey, type CandidateSubmission } from "./review-candidate.js";

// R-1 X06 on the capture path, with the capture and the source-memory opt-in
// replaced by synthetic doubles. The real capture is covered by the opt-in
// source-review-handoff.test.ts suite (operator artifacts required).
const capture = vi.hoisted(() => ({ sha: "2".repeat(40), calls: 0 }));
/** The company's default review escalation agent, read by the route's fallback wrapper. */
const company = vi.hoisted(() => ({ fallbackAgentId: null as string | null }));
vi.mock("./source-memory.js", () => ({
  sourceMemoryProjectBindingEnabled: async () => true,
  sourceMemoryBindingEnabled: async () => true,
  sourceMemoryRepositoryId: () => "github.com/acme/app",
}));
vi.mock("./workspace-source-inspection.js", () => ({
  sourceReviewCaptureHold: (reason: string) => { throw Object.assign(new Error(reason), { reason }); },
  captureWorkspaceReviewCandidate: async () => {
    capture.calls += 1;
    return { candidateSha: capture.sha, workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, repositoryId: "github.com/acme/app",
      writerRunId: WRITER_RUN_ID, bindingRevision: 1 };
  },
}));

const COMPANY_ID = "c0000000-0000-4000-8000-000000000001";
const ISSUE_ID = "c0000000-0000-4000-8000-000000000002";
const PROJECT_ID = "c0000000-0000-4000-8000-000000000003";
const WORKSPACE_ID = "c0000000-0000-4000-8000-000000000004";
const WRITER_RUN_ID = "c0000000-0000-4000-8000-000000000005";
const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const archAgentId = "33333333-3333-4333-8333-333333333333";
const ctoUserId = "cto-user";
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);

// The execution workspace, the company default escalation agent and its status, by table.
const rowsFor = (table: unknown) => table === companies ? [{ agentId: company.fallbackAgentId }]
  : table === agents ? [{ status: "active" }] : [{ id: WORKSPACE_ID, repoUrl: "https://github.com/acme/app" }];
const db = { select: () => ({ from: (table: unknown) => ({ where: () => {
  const rows = rowsFor(table);
  return Object.assign(Promise.resolve(rows), { limit: async () => rows });
} }) }) } as never;

function policy(): IssueExecutionPolicy {
  return normalizeIssueExecutionPolicy({ stages: [
    { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    { type: "review", participants: [{ type: "agent", agentId: archAgentId }] },
    { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
  ] })!;
}

function task(executionPolicy: IssueExecutionPolicy, executionState: IssueExecutionState | null, overrides: Record<string, unknown> = {}) {
  return {
    id: ISSUE_ID, companyId: COMPANY_ID, projectId: PROJECT_ID, executionWorkspaceId: WORKSPACE_ID, workspaceBindingRevision: 1,
    status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, executionPolicy, executionState, ...overrides,
  } as never as Parameters<typeof prepareSourceReviewHandoff>[1]["task"];
}

/**
 * The route's submit: no named candidate, deferred to the locked capture, with
 * a rebind closure. As in routes/issues.ts, the transition goes through the
 * fallback wrapper (which reads the company default from `db`) and the rebind
 * reuses the fallback it resolved; no fallback is passed in.
 */
async function submitThroughHandoff(current: ReturnType<typeof task>, author = coderAgentId) {
  const input = {
    issue: current, policy: normalizeIssueExecutionPolicy(current.executionPolicy), requestedStatus: "in_review",
    requestedAssigneePatch: {}, actor: { agentId: author, runId: WRITER_RUN_ID }, deferCandidateCapture: true,
  } as Parameters<typeof applyIssueExecutionPolicyTransition>[0];
  const provisional = await applyIssueExecutionPolicyTransitionWithReviewerFallback(db, current, input);
  expect(provisional.candidateCaptureDeferred).toBe(true);
  return prepareSourceReviewHandoff(db, {
    task: current, patch: { status: "in_review", ...provisional.patch } as never, agentId: author, runId: WRITER_RUN_ID,
    rebindSubmit: (submission: CandidateSubmission, locked) => applyIssueExecutionPolicyTransition({ ...input, issue: locked,
      candidateSubmission: submission, deferCandidateCapture: false,
      fallbackReviewerAgentId: provisional.resolvedFallbackReviewerAgentId ?? input.fallbackReviewerAgentId }).patch,
  });
}

describe("R-1 X06: the candidate is captured at the submit boundary, before routing", () => {
  const savedConfig = process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG;
  beforeAll(() => { process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG = "/synthetic/source-memory.json"; });
  afterAll(() => { if (savedConfig === undefined) delete process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG; else process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG = savedConfig; });
  beforeEach(() => { capture.calls = 0; capture.sha = SHA2; company.fallbackAgentId = null; });

  /** Reviews A and B covered at SHA1 (captured); approval C requested changes. */
  function changesRequestedAtApproval(executionPolicy: IssueExecutionPolicy) {
    let state: IssueExecutionState | null = null;
    let current = task(executionPolicy, null);
    const apply = (input: Partial<Parameters<typeof applyIssueExecutionPolicyTransition>[0]>, status: string) => {
      const result = applyIssueExecutionPolicyTransition({ issue: current, policy: executionPolicy, requestedAssigneePatch: {}, commentBody: "Decision",
        actor: {}, ...input, requestedStatus: status } as Parameters<typeof applyIssueExecutionPolicyTransition>[0]);
      state = parseIssueExecutionState(result.patch.executionState);
      current = task(executionPolicy, state, { status: result.patch.status ?? status,
        assigneeAgentId: result.patch.assigneeAgentId ?? null, assigneeUserId: result.patch.assigneeUserId ?? null });
    };
    apply({ actor: { agentId: coderAgentId }, candidateSubmission: { kind: "git_commit", sha: SHA1, repositoryId: "github.com/acme/app",
      verification: "server_captured", captureRef: { bindingRevision: 1, writerRunId: WRITER_RUN_ID, eventKey: "a".repeat(64) } } }, "in_review");
    apply({ actor: { agentId: qaAgentId }, reviewedCandidate: { sha: SHA1 } }, "done");
    apply({ actor: { agentId: archAgentId }, reviewedCandidate: { sha: SHA1 } }, "done");
    apply({ actor: { userId: ctoUserId } }, "in_progress");
    return current;
  }

  it("20. a resubmit with no explicit SHA captures B first, starts generation 2 and routes to the first review", async () => {
    const executionPolicy = policy();
    const current = changesRequestedAtApproval(executionPolicy);
    expect(parseIssueExecutionState(current.executionState)).toMatchObject({ status: "changes_requested", currentStageId: executionPolicy.stages[2].id });
    const handoff = await submitThroughHandoff(current);
    expect(capture.calls).toBe(1);
    const state = parseIssueExecutionState(handoff!.patch.executionState)!;
    expect(state).toMatchObject({
      status: "pending", currentStageId: executionPolicy.stages[0].id, completedStageIds: [],
      candidate: { generation: 2, sha: SHA2, verification: "server_captured", captureRef: { writerRunId: WRITER_RUN_ID } },
      sourceReviewCapture: { candidateSha: SHA2, stageId: executionPolicy.stages[0].id, participantAgentId: qaAgentId },
      reviewRequest: { candidateSha: SHA2 },
    });
    expect(handoff!.patch.assigneeAgentId).toBe(qaAgentId);
    expect(handoff!.event).toMatchObject({ candidateSha: SHA2 });
    // TL-R1-D4: the event and the candidate's captureRef share one per-generation key.
    expect(handoff!.event!.eventKey).toBe(captureEventKey(ISSUE_ID, 2, SHA2));
    expect(state.candidate!.captureRef!.eventKey).toBe(handoff!.event!.eventKey);
  });

  it("20. the same HEAD captured again keeps the generation and resumes at the requesting approval stage", async () => {
    const executionPolicy = policy();
    capture.sha = SHA1;
    const handoff = await submitThroughHandoff(changesRequestedAtApproval(executionPolicy));
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      status: "pending", currentStageId: executionPolicy.stages[2].id, candidate: { generation: 1, sha: SHA1 },
    });
    expect(handoff!.patch.assigneeUserId).toBe(ctoUserId);
  });

  it("20. a submit whose first stage is an approval is captured too (no longer review-only)", async () => {
    const approvalOnly = normalizeIssueExecutionPolicy({ stages: [{ type: "approval", participants: [{ type: "user", userId: ctoUserId }] }] })!;
    const handoff = await submitThroughHandoff(task(approvalOnly, null));
    expect(capture.calls).toBe(1);
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      status: "pending", currentStageType: "approval", candidate: { sha: SHA2, verification: "server_captured" },
    });
  });

  /** The route's submit with a named candidate: resolved first, then re-routed with the capture under the lock. */
  async function submitNamedThroughHandoff(current: ReturnType<typeof task>, submission: CandidateSubmission, requestedCandidate: string | null) {
    const input = {
      issue: current, policy: normalizeIssueExecutionPolicy(current.executionPolicy), requestedStatus: "in_review",
      requestedAssigneePatch: {}, actor: { agentId: coderAgentId, runId: WRITER_RUN_ID }, candidateSubmission: submission,
    } as Parameters<typeof applyIssueExecutionPolicyTransition>[0];
    const resolved = applyIssueExecutionPolicyTransition(input);
    expect(resolved.candidateCaptureDeferred).toBeUndefined();
    return prepareSourceReviewHandoff(db, {
      task: current, patch: { status: "in_review", ...resolved.patch } as never, agentId: coderAgentId, runId: WRITER_RUN_ID,
      requestedCandidate,
      rebindSubmit: (captured: CandidateSubmission, locked) => applyIssueExecutionPolicyTransition({ ...input, issue: locked, candidateSubmission: captured }).patch,
    });
  }

  it("R1-SR-F2: an explicit matching SHA on a capture-enabled project is captured and bound as server_captured", async () => {
    const executionPolicy = policy();
    const handoff = await submitNamedThroughHandoff(task(executionPolicy, null),
      { kind: "git_commit", sha: SHA2, repositoryId: "github.com/acme/app", verification: "declared" }, SHA2);
    expect(capture.calls).toBe(1);
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      status: "pending", currentStageId: executionPolicy.stages[0].id,
      candidate: { generation: 1, sha: SHA2, verification: "server_captured" },
      sourceReviewCapture: { candidateSha: SHA2, participantAgentId: qaAgentId },
    });
    expect(handoff!.event).toMatchObject({ candidateSha: SHA2 });
  });

  it("R1-SR-F2: an explicit SHA that differs from the captured HEAD keeps the fail-closed mismatch hold", async () => {
    await expect(submitNamedThroughHandoff(task(policy(), null),
      { kind: "git_commit", sha: SHA1, repositoryId: "github.com/acme/app", verification: "declared" }, SHA1))
      .rejects.toMatchObject({ reason: "explicit_candidate_mismatch" });
  });

  it("R1-SR-F2: a document-revision submit on a capture-enabled project needs no capture", async () => {
    const documentRevisionId = "c0000000-0000-4000-8000-0000000000dd";
    const handoff = await submitNamedThroughHandoff(task(policy(), null),
      { kind: "document_revision", documentRevisionId, verification: "server_verified_document" }, null);
    expect(handoff).toBeNull();
    expect(capture.calls).toBe(0);
  });

  it("R1-SR-F3: an approval-first capture advances to its first review with a receipt derived from the frozen capture", async () => {
    const approvalFirst = normalizeIssueExecutionPolicy({ stages: [
      { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    ] })!;
    const entered = await submitThroughHandoff(task(approvalFirst, null));
    const atApproval = task(approvalFirst, parseIssueExecutionState(entered!.patch.executionState),
      { status: "in_review", assigneeAgentId: null, assigneeUserId: ctoUserId });
    expect(parseIssueExecutionState(atApproval.executionState)).toMatchObject({ currentStageType: "approval", sourceReviewCapture: null });
    capture.calls = 0;
    capture.sha = "f".repeat(40);
    const approve = applyIssueExecutionPolicyTransition({ issue: atApproval, policy: approvalFirst, requestedStatus: "done",
      requestedAssigneePatch: {}, actor: { userId: ctoUserId }, commentBody: "Approved", reviewedCandidate: { sha: SHA2 } });
    const handoff = await prepareSourceReviewHandoff(db, { task: atApproval, patch: { status: "in_review", ...approve.patch } as never,
      agentId: null, runId: null });
    expect(capture.calls).toBe(0);
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      currentStageId: approvalFirst.stages[1].id, candidate: { sha: SHA2 },
      sourceReviewCapture: { candidateSha: SHA2, stageId: approvalFirst.stages[1].id, participantAgentId: qaAgentId,
        writerRunId: WRITER_RUN_ID, bindingRevision: 1, workspaceId: WORKSPACE_ID },
    });
    // A changed workspace binding still refuses the derived receipt.
    await expect(prepareSourceReviewHandoff(db, { task: { ...atApproval, workspaceBindingRevision: 2 },
      patch: { status: "in_review", ...approve.patch } as never, agentId: null, runId: null }))
      .rejects.toMatchObject({ reason: "frozen_review_receipt_mismatch" });
  });

  it("21. review → review carries the frozen receipt and never recaptures", async () => {
    const executionPolicy = policy();
    const entered = await submitThroughHandoff(task(executionPolicy, null));
    const atA = task(executionPolicy, parseIssueExecutionState(entered!.patch.executionState), { status: "in_review", assigneeAgentId: qaAgentId });
    capture.calls = 0;
    capture.sha = "f".repeat(40);
    const approve = applyIssueExecutionPolicyTransition({ issue: atA, policy: executionPolicy, requestedStatus: "done", requestedAssigneePatch: {},
      actor: { agentId: qaAgentId }, commentBody: "Approved", reviewedCandidate: { sha: SHA2 } });
    const handoff = await prepareSourceReviewHandoff(db, { task: atA, patch: { status: "in_review", ...approve.patch } as never, agentId: qaAgentId, runId: null });
    expect(capture.calls).toBe(0);
    expect(handoff!.event).toBeNull();
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      currentStageId: executionPolicy.stages[1].id, candidate: { generation: 1, sha: SHA2 },
      sourceReviewCapture: { candidateSha: SHA2, stageId: executionPolicy.stages[1].id, participantAgentId: archAgentId },
    });
  });

  it("22. a binding-revision change keeps the existing fail-closed capture hold", async () => {
    const executionPolicy = policy();
    const entered = await submitThroughHandoff(task(executionPolicy, null));
    const atA = task(executionPolicy, parseIssueExecutionState(entered!.patch.executionState),
      { status: "in_review", assigneeAgentId: qaAgentId, workspaceBindingRevision: 2 });
    const approve = applyIssueExecutionPolicyTransition({ issue: atA, policy: executionPolicy, requestedStatus: "done", requestedAssigneePatch: {},
      actor: { agentId: qaAgentId }, commentBody: "Approved", reviewedCandidate: { sha: SHA2 } });
    await expect(prepareSourceReviewHandoff(db, { task: atA, patch: { status: "in_review", ...approve.patch } as never, agentId: qaAgentId, runId: null }))
      .rejects.toMatchObject({ reason: "frozen_review_receipt_mismatch" });
  });

  const DOCUMENT_REVISION = "c0000000-0000-4000-8000-0000000000dd";
  const documentSubmission: CandidateSubmission = { kind: "document_revision", documentRevisionId: DOCUMENT_REVISION, verification: "server_verified_document" };
  const at = (executionPolicy: IssueExecutionPolicy, patch: Record<string, unknown>) => task(executionPolicy, parseIssueExecutionState(patch.executionState),
    { status: patch.status ?? "in_review", assigneeAgentId: patch.assigneeAgentId ?? null, assigneeUserId: patch.assigneeUserId ?? null });

  it("TL-R1-D1: a document task advancing review → review on a capture-enabled project needs no capture and no receipt", async () => {
    const executionPolicy = policy();
    const submitted = applyIssueExecutionPolicyTransition({ issue: task(executionPolicy, null), policy: executionPolicy, requestedStatus: "in_review",
      requestedAssigneePatch: {}, actor: { agentId: coderAgentId }, candidateSubmission: documentSubmission });
    const atA = at(executionPolicy, submitted.patch);
    const approve = applyIssueExecutionPolicyTransition({ issue: atA, policy: executionPolicy, requestedStatus: "done", requestedAssigneePatch: {},
      actor: { agentId: qaAgentId }, commentBody: "Approved", reviewedCandidate: { documentRevisionId: DOCUMENT_REVISION } });
    expect(parseIssueExecutionState(approve.patch.executionState)).toMatchObject({ currentStageId: executionPolicy.stages[1].id, currentStageType: "review" });
    // R-1 held this advance with frozen_review_receipt_mismatch.
    await expect(prepareSourceReviewHandoff(db, { task: atA, patch: { status: "in_review", ...approve.patch } as never, agentId: qaAgentId, runId: null }))
      .resolves.toBeNull();
    expect(capture.calls).toBe(0);
  });

  it("TL-R1-D1: a document task routed approval → review (first stage an approval) needs no capture and no receipt", async () => {
    const approvalFirst = normalizeIssueExecutionPolicy({ stages: [
      { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    ] })!;
    const submitted = applyIssueExecutionPolicyTransition({ issue: task(approvalFirst, null), policy: approvalFirst, requestedStatus: "in_review",
      requestedAssigneePatch: {}, actor: { agentId: coderAgentId }, candidateSubmission: documentSubmission });
    const atApproval = at(approvalFirst, submitted.patch);
    // A human approver of a server-verified document may omit the echo.
    const approve = applyIssueExecutionPolicyTransition({ issue: atApproval, policy: approvalFirst, requestedStatus: "done",
      requestedAssigneePatch: {}, actor: { userId: ctoUserId }, commentBody: "Approved" });
    expect(parseIssueExecutionState(approve.patch.executionState)).toMatchObject({ currentStageId: approvalFirst.stages[1].id });
    await expect(prepareSourceReviewHandoff(db, { task: atApproval, patch: { status: "in_review", ...approve.patch } as never, agentId: null, runId: null }))
      .resolves.toBeNull();
    expect(capture.calls).toBe(0);
  });

  it("TL-R1-D1: a named document revision after a captured code generation drops the stale code receipt", async () => {
    const executionPolicy = policy();
    const entered = await submitThroughHandoff(task(executionPolicy, null));
    const atA = at(executionPolicy, entered!.patch);
    expect(parseIssueExecutionState(atA.executionState)!.sourceReviewCapture).toMatchObject({ candidateSha: SHA2 });
    const rejected = applyIssueExecutionPolicyTransition({ issue: atA, policy: executionPolicy, requestedStatus: "in_progress", requestedAssigneePatch: {},
      actor: { agentId: qaAgentId }, commentBody: "Needs changes" });
    const returned = at(executionPolicy, rejected.patch);
    capture.calls = 0;
    const handoff = await submitNamedThroughHandoff(returned, documentSubmission, null);
    expect(capture.calls).toBe(0);
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      status: "pending", candidate: { kind: "document_revision", documentRevisionId: DOCUMENT_REVISION, generation: 2 }, sourceReviewCapture: null,
    });
  });

  it("TL-R1-D1: an unnamed resubmit after a document generation is captured (the exemption needs a named revision)", async () => {
    const executionPolicy = policy();
    const submitted = applyIssueExecutionPolicyTransition({ issue: task(executionPolicy, null), policy: executionPolicy, requestedStatus: "in_review",
      requestedAssigneePatch: {}, actor: { agentId: coderAgentId }, candidateSubmission: documentSubmission });
    const rejected = applyIssueExecutionPolicyTransition({ issue: at(executionPolicy, submitted.patch), policy: executionPolicy, requestedStatus: "in_progress",
      requestedAssigneePatch: {}, actor: { agentId: qaAgentId }, commentBody: "Needs changes" });
    const handoff = await submitThroughHandoff(at(executionPolicy, rejected.patch));
    expect(capture.calls).toBe(1);
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      candidate: { kind: "git_commit", sha: SHA2, generation: 2, verification: "server_captured" }, sourceReviewCapture: { candidateSha: SHA2 },
    });
  });

  it("OP-F9: a human approval-first approve without an echo advances to the first review with the receipt derived from the capture", async () => {
    const approvalFirst = normalizeIssueExecutionPolicy({ stages: [
      { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    ] })!;
    const entered = await submitThroughHandoff(task(approvalFirst, null));
    const atApproval = at(approvalFirst, entered!.patch);
    const approve = applyIssueExecutionPolicyTransition({ issue: atApproval, policy: approvalFirst, requestedStatus: "done",
      requestedAssigneePatch: {}, actor: { userId: ctoUserId }, commentBody: "Approved" });
    // The server, not the submitter, attested the captured SHA; the decision receipt still names it.
    expect(approve.decision!.body).toContain(SHA2);
    const handoff = await prepareSourceReviewHandoff(db, { task: atApproval, patch: { status: "in_review", ...approve.patch } as never, agentId: null, runId: null });
    expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
      currentStageId: approvalFirst.stages[1].id,
      sourceReviewCapture: { candidateSha: SHA2, participantAgentId: qaAgentId, eventKey: captureEventKey(ISSUE_ID, 1, SHA2) },
    });
  });

  describe("R13-2: the company fallback reviewer of a self-only stage holds the capture receipt", () => {
    const fallbackAgentId = "44444444-4444-4444-8444-444444444444";
    // Review A (qa), then review B whose only participant is the author: A3 routes B to the fallback.
    const selfOnlyLater = () => normalizeIssueExecutionPolicy({ stages: [
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
    ] })!;

    async function atFallbackStage() {
      const executionPolicy = selfOnlyLater();
      const current = task(executionPolicy, null);
      const input = { issue: current, policy: executionPolicy, requestedStatus: "in_review", requestedAssigneePatch: {},
        actor: { agentId: coderAgentId, runId: WRITER_RUN_ID }, fallbackReviewerAgentId: fallbackAgentId } as Parameters<typeof applyIssueExecutionPolicyTransition>[0];
      const provisional = applyIssueExecutionPolicyTransition({ ...input, deferCandidateCapture: true });
      const entered = await prepareSourceReviewHandoff(db, {
        task: current, patch: { status: "in_review", ...provisional.patch } as never, agentId: coderAgentId, runId: WRITER_RUN_ID,
        rebindSubmit: (submission: CandidateSubmission, locked) => applyIssueExecutionPolicyTransition({ ...input, issue: locked, candidateSubmission: submission }).patch,
      });
      const atA = at(executionPolicy, entered!.patch);
      const approve = applyIssueExecutionPolicyTransition({ issue: atA, policy: executionPolicy, requestedStatus: "done", requestedAssigneePatch: {},
        actor: { agentId: qaAgentId }, commentBody: "Approved", reviewedCandidate: { sha: SHA2 }, fallbackReviewerAgentId: fallbackAgentId });
      return { executionPolicy, atA, approve };
    }

    it("submit, approve A, advance to B held by the fallback: the receipt is carried to the fallback reviewer", async () => {
      const { executionPolicy, atA, approve } = await atFallbackStage();
      expect(parseIssueExecutionState(approve.patch.executionState)).toMatchObject({ currentStageId: executionPolicy.stages[1].id,
        currentParticipant: { agentId: fallbackAgentId }, reviewFallbackParticipant: true });
      capture.calls = 0;
      const handoff = await prepareSourceReviewHandoff(db, { task: atA, patch: { status: "in_review", ...approve.patch } as never, agentId: qaAgentId, runId: null });
      expect(capture.calls).toBe(0);
      expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
        currentStageId: executionPolicy.stages[1].id,
        sourceReviewCapture: { candidateSha: SHA2, stageId: executionPolicy.stages[1].id, participantAgentId: fallbackAgentId },
      });
    });

    it("a non-participant without the fallback marker, or the author marked as fallback, is still refused", async () => {
      const { atA, approve, executionPolicy: original } = await atFallbackStage();
      const state = approve.patch.executionState as IssueExecutionState;
      const unmarked = { ...state, reviewFallbackParticipant: undefined };
      await expect(prepareSourceReviewHandoff(db, { task: atA, patch: { status: "in_review", ...approve.patch, executionState: unmarked } as never, agentId: qaAgentId, runId: null }))
        .rejects.toMatchObject({ reason: "stage_participant_mismatch" });
      // Stage A does not list the author; the fallback marker alone cannot make the author its reviewer.
      const author = { ...state, currentStageId: original.stages[0].id, currentStageIndex: 0,
        currentParticipant: { type: "agent", agentId: coderAgentId, userId: null }, reviewFallbackParticipant: true };
      await expect(prepareSourceReviewHandoff(db, { task: atA, patch: { status: "in_review", ...approve.patch, executionState: author } as never, agentId: qaAgentId, runId: null }))
        .rejects.toMatchObject({ reason: "stage_participant_mismatch" });
    });

    it("ACP-F3: an unnamed resubmit after HEAD moved keeps the company fallback through the locked rebind", async () => {
      // [A: review, B: author-only review, C: approval]; the fallback is configured on the company, never passed in.
      const executionPolicy = normalizeIssueExecutionPolicy({ stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ] })!;
      company.fallbackAgentId = fallbackAgentId;
      const decide = async (current: ReturnType<typeof task>, actor: Record<string, unknown>, status: string, sha?: string) => {
        const result = await applyIssueExecutionPolicyTransitionWithReviewerFallback(db, current, { issue: current, policy: executionPolicy,
          requestedStatus: status, requestedAssigneePatch: {}, actor, commentBody: "Decision",
          ...(sha ? { reviewedCandidate: { sha } } : {}) } as Parameters<typeof applyIssueExecutionPolicyTransition>[0]);
        return { result, next: at(executionPolicy, { status: result.patch.status ?? status, ...result.patch }) };
      };

      // Generation 1 captured at SHA1. A approves, the fallback approves B, C requests changes.
      capture.sha = SHA1;
      const first = await submitThroughHandoff(task(executionPolicy, null));
      expect(parseIssueExecutionState(first!.patch.executionState)).toMatchObject({ currentStageId: executionPolicy.stages[0].id, candidate: { generation: 1, sha: SHA1 } });
      const atB = (await decide(at(executionPolicy, first!.patch), { agentId: qaAgentId }, "done", SHA1)).next;
      expect(parseIssueExecutionState(atB.executionState)).toMatchObject({ currentStageId: executionPolicy.stages[1].id,
        currentParticipant: { agentId: fallbackAgentId }, reviewFallbackParticipant: true });
      const atC = (await decide(atB, { agentId: fallbackAgentId }, "done", SHA1)).next;
      expect(parseIssueExecutionState(atC.executionState)).toMatchObject({ currentStageId: executionPolicy.stages[2].id });
      const returned = (await decide(atC, { userId: ctoUserId }, "in_progress")).next;
      expect(parseIssueExecutionState(returned.executionState)).toMatchObject({ status: "changes_requested", currentStageId: executionPolicy.stages[2].id });

      // The defect: against generation 1 coverage (B covered) the unlocked computation needs no fallback,
      // and a rebind without one throws once the captured HEAD uncovers B.
      const plain = { issue: returned, policy: executionPolicy, requestedStatus: "in_review", requestedAssigneePatch: {},
        actor: { agentId: coderAgentId, runId: WRITER_RUN_ID } } as Parameters<typeof applyIssueExecutionPolicyTransition>[0];
      expect(applyIssueExecutionPolicyTransition({ ...plain, deferCandidateCapture: true }).candidateCaptureDeferred).toBe(true);
      const moved: CandidateSubmission = { kind: "git_commit", sha: SHA2, repositoryId: "github.com/acme/app", verification: "server_captured",
        captureRef: { bindingRevision: 1, writerRunId: WRITER_RUN_ID, eventKey: "b".repeat(64) } };
      expect(() => applyIssueExecutionPolicyTransition({ ...plain, candidateSubmission: moved }))
        .toThrow(expect.objectContaining({ status: 422, details: expect.objectContaining({ code: "no_eligible_reviewer" }) }));

      // The author resubmits unnamed after HEAD moved: generation 2 routes to A, with no 422.
      capture.sha = SHA2;
      capture.calls = 0;
      const resubmitted = await submitThroughHandoff(returned);
      expect(capture.calls).toBe(1);
      expect(parseIssueExecutionState(resubmitted!.patch.executionState)).toMatchObject({
        status: "pending", currentStageId: executionPolicy.stages[0].id, currentParticipant: { agentId: qaAgentId }, completedStageIds: [],
        candidate: { generation: 2, sha: SHA2, verification: "server_captured" },
        sourceReviewCapture: { candidateSha: SHA2, stageId: executionPolicy.stages[0].id, participantAgentId: qaAgentId },
      });
      expect(resubmitted!.patch.assigneeAgentId).toBe(qaAgentId);

      // A approves generation 2; B is reached and held by the marked fallback, which receives the receipt.
      const atA2 = at(executionPolicy, resubmitted!.patch);
      const { result: approveA } = await decide(atA2, { agentId: qaAgentId }, "done", SHA2);
      expect(parseIssueExecutionState(approveA.patch.executionState)).toMatchObject({ currentStageId: executionPolicy.stages[1].id,
        currentParticipant: { agentId: fallbackAgentId }, reviewFallbackParticipant: true, candidate: { generation: 2 } });
      expect(approveA.patch.assigneeAgentId).toBe(fallbackAgentId);
      capture.calls = 0;
      const carried = await prepareSourceReviewHandoff(db, { task: atA2, patch: { status: "in_review", ...approveA.patch } as never, agentId: qaAgentId, runId: null });
      expect(capture.calls).toBe(0);
      expect(parseIssueExecutionState(carried!.patch.executionState)).toMatchObject({
        sourceReviewCapture: { candidateSha: SHA2, stageId: executionPolicy.stages[1].id, participantAgentId: fallbackAgentId },
      });
    });
  });

  it("R13-1: a native finalization on stale full coverage is a capture hold, not a completion", () => {
    const executionPolicy = policy();
    let issue = task(executionPolicy, null);
    const step = (actor: Record<string, unknown>, status: string, extra: Record<string, unknown> = {}) => {
      const result = applyIssueExecutionPolicyTransition({ issue, policy: executionPolicy, requestedStatus: status, requestedAssigneePatch: {},
        actor, commentBody: "Decision", ...extra } as Parameters<typeof applyIssueExecutionPolicyTransition>[0]);
      issue = at(executionPolicy, { status: result.patch.status ?? status, ...result.patch });
    };
    step({ agentId: coderAgentId }, "in_review", { candidateSubmission: { kind: "git_commit", sha: SHA1, repositoryId: "github.com/acme/app", verification: "declared" } });
    step({ agentId: qaAgentId }, "done", { reviewedCandidate: { sha: SHA1 } });
    step({ agentId: archAgentId }, "done", { reviewedCandidate: { sha: SHA1 } });
    step({ userId: ctoUserId }, "done", { reviewedCandidate: { sha: SHA1 } });
    expect(parseIssueExecutionState(issue.executionState)).toMatchObject({ status: "completed" });
    const reopenedOutsideTransition = task(executionPolicy, parseIssueExecutionState(issue.executionState), { status: "in_progress", assigneeAgentId: coderAgentId });
    expect(() => configuredSourceReviewTransition(reopenedOutsideTransition, "done", coderAgentId)).toThrow(expect.objectContaining({ reason: "covered_candidate_unconfirmed" }));
  });

  it("28. the advancing-review mirror follows coverage, not completedStageIds", async () => {
    const executionPolicy = policy();
    const entered = await submitThroughHandoff(task(executionPolicy, null));
    const atA = task(executionPolicy, parseIssueExecutionState(entered!.patch.executionState), { status: "in_review", assigneeAgentId: qaAgentId });
    const approve = applyIssueExecutionPolicyTransition({ issue: atA, policy: executionPolicy, requestedStatus: "done", requestedAssigneePatch: {},
      actor: { agentId: qaAgentId }, commentBody: "Approved", reviewedCandidate: { sha: SHA2 } });
    // Forge the read model: A "completed" by id, but without its coverage receipt.
    const forged = { ...(approve.patch.executionState as IssueExecutionState), stageCoverage: {} };
    await expect(prepareSourceReviewHandoff(db, { task: atA, patch: { status: "in_review", ...approve.patch, executionState: forged } as never, agentId: qaAgentId, runId: null }))
      .rejects.toMatchObject({ reason: "frozen_review_receipt_mismatch" });
  });

  describe("H2: a reassigned author resubmits unnamed on a capture-enabled project", () => {
    const newCoderAgentId = "66666666-6666-4666-8666-666666666666";
    const fallbackAgentId = "44444444-4444-4444-8444-444444444444";

    /** The lead reassigns the task while changes are requested (an ordinary PATCH). */
    function reassign(current: ReturnType<typeof task>, agentId: string) {
      const executionPolicy = normalizeIssueExecutionPolicy(current.executionPolicy)!;
      const result = applyIssueExecutionPolicyTransition({ issue: current, policy: executionPolicy,
        requestedAssigneePatch: { assigneeAgentId: agentId }, actor: { userId: "lead-user" } });
      return task(executionPolicy, parseIssueExecutionState(result.patch.executionState), { status: "in_progress", assigneeAgentId: agentId });
    }

    it("the new author's unnamed submit is captured and routed; the old author is refused at the locked rebind", async () => {
      const executionPolicy = policy();
      const reassigned = reassign(changesRequestedAtApproval(executionPolicy), newCoderAgentId);
      expect(parseIssueExecutionState(reassigned.executionState)).toMatchObject({ status: "changes_requested",
        returnAssignee: { type: "agent", agentId: newCoderAgentId }, priorAuthors: [{ type: "agent", agentId: coderAgentId }] });

      const handoff = await submitThroughHandoff(reassigned, newCoderAgentId);
      expect(capture.calls).toBe(1);
      expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
        status: "pending", currentStageId: executionPolicy.stages[0].id,
        returnAssignee: { type: "agent", agentId: newCoderAgentId }, priorAuthors: [{ type: "agent", agentId: coderAgentId }],
        candidate: { generation: 2, sha: SHA2, verification: "server_captured", setByAgentId: newCoderAgentId },
        sourceReviewCapture: { candidateSha: SHA2, participantAgentId: qaAgentId },
      });
      expect(handoff!.patch.assigneeAgentId).toBe(qaAgentId);

      await expect(submitThroughHandoff(reassigned, coderAgentId))
        .rejects.toMatchObject({ status: 422, details: { code: "candidate_submitter_invalid" } });
    });

    it("a reassigned reviewer loses its approval and never holds a stage: the fallback takes it with the receipt, never the new author", async () => {
      const executionPolicy = policy();
      const [A, B] = executionPolicy.stages;
      // The reviewer of B becomes the author; the same HEAD keeps generation 1.
      const reassigned = reassign(changesRequestedAtApproval(executionPolicy), archAgentId);
      expect(Object.keys(parseIssueExecutionState(reassigned.executionState)!.stageCoverage!)).toEqual([A.id]);
      capture.sha = SHA1;
      // (The refusal when the new author is itself the fallback is covered in the pure transition suite.)
      company.fallbackAgentId = fallbackAgentId;
      const handoff = await submitThroughHandoff(reassigned, archAgentId);
      expect(parseIssueExecutionState(handoff!.patch.executionState)).toMatchObject({
        status: "pending", currentStageId: B.id, currentParticipant: { agentId: fallbackAgentId }, reviewFallbackParticipant: true,
        candidate: { generation: 1, sha: SHA1 }, completedStageIds: [A.id],
        sourceReviewCapture: { candidateSha: SHA1, stageId: B.id, participantAgentId: fallbackAgentId },
      });
    });
  });
});
