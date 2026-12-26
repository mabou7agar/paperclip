import * as pullRequestMerge from "../github-pull-request-merge.js";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agentWakeupRequests, agents, companies, companyMemberships, completionContracts, createDb, heartbeatRuns, issueRecoveryActions, issueThreadInteractions, issueWorkProducts, issues, statusDecisions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { completionReviewStageEntry } from "../issue-execution-policy.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { gateDoneOnConfiguredReview, supersedeStaleOwnerCompletion, type NativeStatusDecision } from "./status-arbiter.js";
import { finalizeNativeRun } from "./native-run-finalizer.js";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../../vendor/paperclip-runner/testing.js";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("native completion with a configured review stage", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-review-stage-");
    db = createDb(temporary.connectionString);
  }, 90_000);
  afterAll(async () => { await temporary?.cleanup(); });

  type Options = { stage?: "user" | "agent"; monitor?: boolean; liveCycleWithRemovedStage?: boolean; unprovenEvidence?: boolean; earlyReview?: boolean;
    beforeFinish?: (runId: string, result: PrpStructuredRunResult) => Promise<void> };
  async function finishVerifiedDone(options: Options = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const reviewerId = `reviewer-${randomUUID()}`, reviewerAgentId = randomUUID(), stageId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Review stage", issuePrefix: `R${companyId.slice(0, 7)}` });
    await db.insert(agents).values([{ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner", status: "active" },
      { id: reviewerAgentId, companyId, name: "Reviewer", adapterType: "paperclip_runner", status: "active" }]);
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: reviewerId, status: "active", membershipRole: "operator" });
    const participant = options.stage === "agent" ? { id: randomUUID(), type: "agent", agentId: reviewerAgentId } : { id: randomUUID(), type: "user", userId: reviewerId };
    const nextCheckAt = new Date(Date.now() + 3_600_000);
    await db.insert(issues).values({ id: issueId, companyId, title: "Build the site", status: "in_progress", assigneeAgentId: agentId,
      ...(options.stage || options.liveCycleWithRemovedStage ? { executionPolicy: { mode: "normal", commentRequired: true,
        stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [participant] }],
        ...(options.monitor ? { monitor: { nextCheckAt: nextCheckAt.toISOString(), notes: "Check the deploy.", scheduledBy: "assignee" } } : {}) } } : {}),
      ...(options.monitor ? { monitorNextCheckAt: nextCheckAt } : {}),
      ...(options.liveCycleWithRemovedStage ? { executionState: { status: "changes_requested", currentStageId: randomUUID(), currentStageIndex: 0,
        currentStageType: "review", currentParticipant: { type: "user", userId: reviewerId }, returnAssignee: { type: "agent", agentId },
        completedStageIds: [], lastDecisionId: randomUUID(), lastDecisionOutcome: "changes_requested" } } : {}) });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, status: "running",
      runtimeMode: "native", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const contractId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID(), contractSha256 = `contract-${runId}`;
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "standalone-v1", objective: "Build the site", criteria: [{ id: "objective", requirement: "Build the site" }] },
      canonicalSha256: contractSha256, createdByActorType: "system", createdByActorId: "test" });
    await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractSha256,
      nativeSessionId: sessionId, runnerInstanceId: runnerId }).where(eq(heartbeatRuns.id, runId));
    const [verified] = await db.insert(issueWorkProducts).values({ companyId, issueId,
      type: "artifact", provider: "test", title: "Site check", status: "completed", reviewState: "approved" }).returning();
    const evidenceRef = `work_product:${verified!.id}`;
    // The recorded failing report: a file name and an unbound attachment ref,
    // and a passed check with no durable artifact. The worker cannot make its
    // own unreviewed work product authoritative; the configured reviewer does.
    const refs = options.unprovenEvidence ? ["website.html", `attachment:${randomUUID()}`] : [evidenceRef];
    const result: PrpStructuredRunResult = { ...CONTROL_PLANE_CONFORMANCE_RESULT,
      completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
        criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: refs }] },
      evidence: options.unprovenEvidence ? refs.map(ref => ({ ref })) : [{ kind: "work_product", ref: evidenceRef }],
      verification: [options.unprovenEvidence ? { commandOrCheck: "python3 html.parser verification of website.html", status: "passed" }
        : { commandOrCheck: "Site check", status: "passed", artifactRef: evidenceRef }] } as PrpStructuredRunResult;
    const reported: PrpStructuredRunResult = options.earlyReview ? { ...result, reportedWorkDisposition: "needs_review",
      completionClaim: { ...result.completionClaim, objectiveSatisfied: false,
        criteria: [{ criterionId: "objective", status: "not_satisfied", evidenceRefs: [] }] as never,
        remainingWork: [{ description: "Build the pages after the layout review", blocksCompletion: true }] },
      attentionRequests: [{ kind: "review", summary: "Riley: review the layout before I build the pages.", ownerClass: "human" }] } : result;
    if (options.beforeFinish) await options.beforeFinish(runId, reported);
    const identity = { companyId, agentId, issueId, runId };
    const port = new PaperclipControlPlanePort(db, { ...identity, sessionId, completionContractId: contractId,
      completionContractSha256: contractSha256, sourceInstanceId: runnerId, controlPlaneSourceInstanceId: randomUUID() });
    await port.openRun({ identity: { ...identity, sessionId }, backendKind: "mock", sourceInstanceId: runnerId });
    await port.completeRun({ result: reported, terminal: options.earlyReview ? { ...CONTROL_PLANE_CONFORMANCE_TERMINAL, reportedWorkDisposition: "needs_review" } : CONTROL_PLANE_CONFORMANCE_TERMINAL, callerResultId: randomUUID() });
    await finalizeNativeRun({ db, runId, workspaceFinalizeStatus: "succeeded" });
    const [task] = await db.select().from(issues).where(eq(issues.id, issueId));
    const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, issueId));
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    const activities = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    const recoveries = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId));
    return { task: task!, decisions, wakes, activities, recoveries, reviewerId, reviewerAgentId, stageId, agentId, companyId, issueId };
  }

  // R-1 refuses a review submit that names no candidate (candidate_required), and
  // native completion names none. The completion therefore fails closed: the task
  // stays open, no reviewer is woken and the recovery action says what is missing.
  // With unproven evidence the arbiter never maps Done to the stage gate, so the
  // stored reason is completion_evidence_incomplete and no stage recovery is written.
  function expectRefusedWithoutCandidate(r: Awaited<ReturnType<typeof finishVerifiedDone>>, options: { unprovenEvidence?: boolean } = {}) {
    expect(r.task.status).toBe("in_progress");
    expect(r.decisions.map(row => [row.toStatus, row.reasonCode])).toEqual([["in_progress",
      options.unprovenEvidence ? "completion_evidence_incomplete" : "execution_stage_transition_rejected"]]);
    expect(r.wakes.filter(wake => wake.reason === "execution_review_requested")).toEqual([]);
    if (!options.unprovenEvidence) expect(r.recoveries.map(row => row.nextAction).join("\n")).toContain("reviewRequest.candidateSha");
  }

  it("closes verified work on a task without a configured review stage", async () => {
    const r = await finishVerifiedDone();
    expect(r.task.status).toBe("done");
    expect(r.decisions.map(row => row.reasonCode)).toEqual(["completion_contract_satisfied"]);
  });

  it("does not accept an open PR as completion and starts no review without a candidate", async () => {
    const lookup = vi.fn().mockResolvedValue("open");
    const resolve = vi.spyOn(pullRequestMerge, "createPullRequestMergeStateResolver").mockReturnValue(lookup);
    try {
      const r = await finishVerifiedDone({ stage: "user", beforeFinish: async (runId, result) => {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
        await db.insert(issueWorkProducts).values({ companyId: run.companyId, issueId: run.nativeIssueId!,
          type: "pull_request", provider: "github", title: "Implementation", status: "ready_for_review",
          url: "https://github.com/example/project/pull/42" });
        // No candidate, so no review stage starts and the open PR is not accepted as a completion.
        await expect(nativeCompletionFeedback(db, runId, result)).rejects.toThrow("have not been verified as merged");
      } });
      expect(r.task.status).toBe("in_progress");
      expect(r.task.status).not.toBe("done");
      expect(r.wakes.filter(wake => wake.reason === "execution_review_requested")).toEqual([]);
    } finally { resolve.mockRestore(); }
  });

  it("refuses to start the configured human review stage without a candidate and keeps the task open", async () => {
    const r = await finishVerifiedDone({ stage: "user", monitor: true });
    expectRefusedWithoutCandidate(r);
    expect(r.task).toMatchObject({ assigneeUserId: null, assigneeAgentId: r.agentId });
    expect(r.task.executionState ?? null).toBeNull();
  });

  it("refuses a clean done claim whose evidence only the reviewer can accept when no candidate is named", async () => {
    const r = await finishVerifiedDone({ stage: "user", unprovenEvidence: true });
    expectRefusedWithoutCandidate(r, { unprovenEvidence: true });
    expect(r.task.assigneeUserId).toBeNull();
    expect(r.task.executionState ?? null).toBeNull();
  });

  it("still requires proven evidence to close a task without a configured review", async () => {
    const r = await finishVerifiedDone({ unprovenEvidence: true });
    expect(r.task.status).toBe("in_progress");
    expect(r.decisions.map(row => row.reasonCode)).toEqual(["completion_evidence_incomplete"]);
  });

  it("refuses to start a configured agent review stage without a candidate and wakes no reviewer", async () => {
    const r = await finishVerifiedDone({ stage: "agent" });
    expectRefusedWithoutCandidate(r);
    expect(r.task).toMatchObject({ assigneeAgentId: r.agentId, assigneeUserId: null });
    expect(r.wakes.filter(wake => wake.agentId === r.reviewerAgentId)).toEqual([]);
    expect(r.task.executionState ?? null).toBeNull();
  });

  it("keeps the task open when the policy refuses Done for a live review cycle", async () => {
    const r = await finishVerifiedDone({ liveCycleWithRemovedStage: true });
    expect(r.task.status).toBe("in_progress");
    expect(r.decisions.map(row => [row.toStatus, row.reasonCode])).toEqual([["in_progress", "execution_stage_transition_rejected"]]);
  });

  // Known limitation (listed in the OSA-1234 HANDOFF): with no candidate the review is
  // refused at commit, but the worker is still told "Completion report accepted". The
  // text below is what the worker hears today; the follow-up r1-native-review-candidate-entry
  // corrects it.
  it("tells the worker only that the completion report was accepted when the stage cannot start without a candidate", async () => {
    const r = await finishVerifiedDone({ stage: "user", beforeFinish: async (runId, result) => {
      const accepted = await nativeCompletionFeedback(db, runId, result);
      expect(accepted).toContain("Completion report accepted");
      expect(accepted).not.toContain("configured review stage starts after this turn");
      const review = { kind: "review" as const, summary: "Riley: please review the site.", ownerClass: "human" as const };
      await expect(nativeCompletionFeedback(db, runId, { ...result, reportedWorkDisposition: "needs_review", attentionRequests: [review] }))
        .resolves.not.toContain("configured review stage");
      await expect(nativeCompletionFeedback(db, runId, { ...result, reportedWorkDisposition: "needs_review",
        attentionRequests: [{ kind: "approval", summary: "Approve the page-service call.", ownerClass: "human" }] }))
        .resolves.not.toContain("configured review stage");
    } });
    expectRefusedWithoutCandidate(r);
  });

  it("does not start the configured stage for a needs_review report that lists only the review as blocking work", async () => {
    const r = await finishVerifiedDone({ stage: "user", unprovenEvidence: true, beforeFinish: async (runId, result) => {
      const reviewOnly = { ...result.completionClaim,
        remainingWork: [{ description: "Independent human review of the prepared website.html deliverable.", blocksCompletion: true }] };
      const review = { kind: "review" as const, summary: "Independent human review of website.html by Riley.", ownerClass: "human" as const };
      await expect(nativeCompletionFeedback(db, runId, { ...result, reportedWorkDisposition: "needs_review",
        completionClaim: reviewOnly, attentionRequests: [review] })).resolves.not.toContain("configured review stage");
    } });
    expectRefusedWithoutCandidate(r, { unprovenEvidence: true });
  });

  it("keeps the generic done rejection for unfinished work without a configured review stage", async () => {
    await finishVerifiedDone({ beforeFinish: async (runId, result) => {
      await expect(nativeCompletionFeedback(db, runId, { ...result, completionClaim: { ...result.completionClaim,
        remainingWork: [{ description: "Independent review.", blocksCompletion: true }] } }))
        .rejects.toThrow("The done report includes unfinished work");
    } });
  });

  it("keeps the review request path for a review needed before the work can continue", async () => {
    await finishVerifiedDone({ stage: "user", beforeFinish: async (runId, result) => {
      const early = { ...result, reportedWorkDisposition: "needs_review" as const,
        completionClaim: { ...result.completionClaim, objectiveSatisfied: false,
          remainingWork: [{ description: "Build the pages after the layout review", blocksCompletion: true }] },
        attentionRequests: [{ kind: "review" as const, summary: "Riley: review the layout before I build the pages.", ownerClass: "human" as const }] };
      await expect(nativeCompletionFeedback(db, runId, early)).resolves.not.toContain("configured review stage");
    } });
  });

  it("resumes the worker instead of closing when an early review card is accepted on a configured-review task", async () => {
    const r = await finishVerifiedDone({ stage: "user", earlyReview: true });
    expect(r.task.status).toBe("in_review");
    const [card] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, r.issueId));
    expect(card).toMatchObject({ kind: "request_confirmation", status: "pending" });
    await issueThreadInteractionService(db).acceptInteraction(
      { id: r.issueId, companyId: r.companyId, projectId: null, goalId: null, status: "in_review" }, card!.id, {}, { userId: r.reviewerId });
    const [after] = await db.select().from(issues).where(eq(issues.id, r.issueId));
    expect(after).toMatchObject({ status: "todo", assigneeAgentId: r.agentId });
  });

  it("gates every Done-producing decision on the configured review", () => {
    const done = { policyVersion: "test", statusAction: "done", toStatus: "done", reasonCode: "decision_superseded_by_new_evidence",
      unblockDescriptor: null, effects: [{ kind: "release_checkout" }] } as unknown as NativeStatusDecision;
    expect(gateDoneOnConfiguredReview(done, { kind: "none" }, "worker")).toBe(done);
    expect(gateDoneOnConfiguredReview(done, { kind: "starts", patch: {}, state: {} as never }, "worker"))
      .toMatchObject({ statusAction: "in_review", reasonCode: "execution_stage_review_required" });
    expect(gateDoneOnConfiguredReview(done, { kind: "rejected", message: "No eligible review participant." }, "worker"))
      .toMatchObject({ statusAction: "in_progress", reasonCode: "execution_stage_transition_rejected" });
    const open = { ...done, statusAction: "in_progress", toStatus: "in_progress" } as NativeStatusDecision;
    expect(gateDoneOnConfiguredReview(open, { kind: "starts", patch: {}, state: {} as never }, "worker")).toBe(open);
  });

  it("lets a newer run's ownership win before the review policy maps a stale Done", () => {
    const done = { policyVersion: "test", statusAction: "done", toStatus: "done", reasonCode: "decision_superseded_by_new_evidence",
      unblockDescriptor: null, effects: [{ kind: "release_checkout" }] } as unknown as NativeStatusDecision;
    const heldByNewer = { status: "in_progress", assigneeAgentId: "worker", assigneeUserId: null, executionRunId: "newer-run" };
    const superseded = supersedeStaleOwnerCompletion(done, heldByNewer, "worker", "older-run");
    expect(superseded.statusAction).toBe("preserve");
    expect(gateDoneOnConfiguredReview(superseded, { kind: "rejected", message: "No eligible review participant." }, "worker")).toBe(superseded);
  });

  it("fails closed when the stored policy cannot be read", () => {
    expect(completionReviewStageEntry({ status: "in_progress", assigneeAgentId: "worker",
      executionPolicy: { stages: "unreadable" } as unknown as Record<string, unknown> }, "worker").kind).toBe("rejected");
  });

  it("keeps ordinary completion feedback when no review stage is configured", async () => {
    await finishVerifiedDone({ beforeFinish: async (runId, result) => {
      expect(await nativeCompletionFeedback(db, runId, result)).not.toContain("configured review stage");
    } });
  });
});
