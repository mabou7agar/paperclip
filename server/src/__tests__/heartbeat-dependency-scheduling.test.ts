import { isUniqueViolation } from "../db-errors.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  costEvents,
  activityLog,
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  companySkills,
  completionContracts,
  nativeRunResults,
  nativeRunFinalizations,
  workAssessments,
  statusDecisions,
  statusDecisionEffects,
  companies,
  authUsers,
  companyMemberships,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueRelations,
  issueThreadInteractions,
  issueRecoveryActions,
  issueTreeHolds,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { taskInterruptionPresentation } from "../services/task-interruption-presentation.js";
import { listBlockerParkedWakeups } from "../services/blocker-parked-wakeups.js";
import { commitNativeStatusDecision } from "../services/native-runtime/status-decision-committer.js";
import { NATIVE_STATUS_ARBITER_POLICY_VERSION } from "../services/native-runtime/status-arbiter.js";
import { issueService } from "../services/issues.js";
import { isFamilyTaskAssignee } from "../services/unblock-owner-wake.js";
import { issueQuestionResponseDeliveries } from "@paperclipai/db";
import { ANSWER_CONTINUATION_HELD, ANSWER_CONTINUATION_RELEASED, ANSWER_CONTINUATION_SUPERSEDED } from "../services/blocked-task-question-answer.js";
import * as runControl from "../services/heartbeat/run-control.js";
import * as answerHolds from "../services/blocked-task-question-answer.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerQuestionResponseDeliveryWork } from "../services/question-response-delivery.js";
import express from "express";
import request from "supertest";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import { questionResponseDeliveryService, questionResponseDeliveryValues } from "../services/question-response-delivery.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Dependency-aware heartbeat test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

// These journeys exercise queue admission and release, not disk skill import.
// Keep an unrelated asynchronous inventory scan from racing fixture teardown.
vi.mock("../services/company-skills.js", async () => {
  const actual = await vi.importActual<typeof import("../services/company-skills.js")>("../services/company-skills.js");
  return {
    ...actual,
    companySkillService: (...args: Parameters<typeof actual.companySkillService>) => ({
      ...actual.companySkillService(...args),
      listRuntimeSkillEntries: async () => [],
    }),
  };
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_DEPENDENCY_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat dependency scheduling tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

describeEmbeddedPostgres("heartbeat dependency-aware queued run selection", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-dependency-scheduling-");
    db = createDb(external ?? tempDb!.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
    await ensureIssueRelationsTable(db);
  }, 20_000);

  afterEach(async () => {
    let idlePolls = 0;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const runs = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns);
      const hasActiveRun = runs.some((run) => run.status === "queued" || run.status === "running");
      if (!hasActiveRun) {
        idlePolls += 1;
        if (idlePolls >= 3) break;
      } else {
        idlePolls = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await heartbeat.drainActiveRunExecutions();
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Dependency-aware heartbeat test run.",
      provider: "test",
      model: "test-model",
    }));
    runningProcesses.clear();
    await db.delete(environmentLeases);
    await db.delete(activityLog);
    await db.delete(companySkills);
    await db.delete(issueComments);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issueRelations);
    await db.delete(issueTreeHolds);
    await db.delete(statusDecisionEffects);
    await db.delete(statusDecisions);
    await db.delete(workAssessments);
    await db.delete(nativeRunFinalizations);
    await db.delete(nativeRunResults);
    await db.delete(completionContracts);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(environments);
    await db.delete(workspaceOperations);
    await db.delete(executionWorkspaces);
    await db.delete(environmentLeases);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await db.transaction(async (tx) => {
          await tx.delete(companySkills);
          await tx.delete(companyMemberships);
          await tx.delete(companies);
        });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  });

  afterAll(async () => {
    await db?.delete(authUsers).where(eq(authUsers.id, "responsible-user"));
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedDispositionRecoveryHold(kind = "deliberate_wait_without_target") {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), actionId = randomUUID();
    const blockedAt = new Date("2026-11-06T11:00:00Z");
    await db.insert(companies).values({ id: companyId, name: "Recovery guard", issuePrefix: `R${companyId.slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Waiting for operator repair", status: "blocked",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user", blockedTransitionAt: blockedAt });
    await db.insert(issueRecoveryActions).values({ id: actionId, companyId, sourceIssueId: issueId,
      kind, cause: kind === "stranded_assigned_issue" ? "provider_quota" : "deliberate_wait_without_target", ownerType: "board",
      fingerprint: "exhausted-episode", nextAction: "Restore API access and explicitly retry.",
      evidence: { terminalReason: "unchanged_source_state_exhausted" }, wakePolicy: { type: "board_escalation" } });
    return { companyId, agentId, issueId, actionId, blockedAt };
  }

  it.each(["deliberate_wait_without_target", "stranded_assigned_issue"])("holds repeated dependency wakes for %s until the board resolves it", async (kind) => {
    const { companyId, agentId, issueId, actionId, blockedAt } = await seedDispositionRecoveryHold(kind);
    mockAdapterExecute.mockImplementation(async () => {
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Recovered.", provider: "test", model: "test-model" };
    });
    const wake = () => heartbeat.wakeup(agentId, { source: "automation", triggerDetail: "system",
      reason: "issue_blockers_resolved", requestedByActorType: "system", requestedByActorId: "test-recovery",
      payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_blockers_resolved" } });
    for (let i = 0; i < 20; i++) expect(await wake()).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(0);
    const waits = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ reason: "issue_recovery_requires_board", status: "skipped", coalescedCount: 19 });
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]).toMatchObject({ status: "blocked", blockedTransitionAt: blockedAt });
    await db.update(issueRecoveryActions).set({ status: "resolved", resolvedAt: new Date(), outcome: "handed_back" }).where(eq(issueRecoveryActions.id, actionId));
    expect(await wake()).not.toBeNull();
    expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1)).toBe(true);
    await heartbeat.drainActiveRunExecutions();
  }, 30_000);

  it("rechecks the disposition hold before a previously queued dependency run starts", async () => {
    const { companyId, agentId, issueId, actionId } = await seedDispositionRecoveryHold();
    await db.update(issueRecoveryActions).set({ status: "resolved" }).where(eq(issueRecoveryActions.id, actionId));
    const busyIssueId = randomUUID();
    await db.insert(issues).values({ id: busyIssueId, companyId, title: "Occupy the worker", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    mockAdapterExecute.mockImplementation(async () => {
      await gate;
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, busyIssueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Finished.", provider: "test", model: "test-model" };
    });
    try {
      expect(await heartbeat.wakeup(agentId, { source: "assignment", reason: "issue_assigned", payload: { issueId: busyIssueId },
        contextSnapshot: { issueId: busyIssueId, wakeReason: "issue_assigned" } })).not.toBeNull();
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1)).toBe(true);
      const queued = await heartbeat.wakeup(agentId, { source: "automation", reason: "issue_blockers_resolved", payload: { issueId },
        contextSnapshot: { issueId, wakeReason: "issue_blockers_resolved" } });
      expect(queued?.status).toBe("queued");
      await db.update(issueRecoveryActions).set({ status: "active" }).where(eq(issueRecoveryActions.id, actionId));
      release();
      expect(await waitForCondition(async () => {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
        return run?.status === "cancelled";
      })).toBe(true);
      const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
      expect(cancelled?.errorCode).toBe("issue_recovery_requires_board");
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    } finally { release(); await heartbeat.drainActiveRunExecutions(); }
  }, 30_000);

  it("delivers a revised native child completion after the running parent blocks", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const childId = randomUUID();
    const decisionId = randomUUID();
    let finishParent!: () => void;
    const parentFinished = new Promise<void>((resolve) => { finishParent = resolve; });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await parentFinished;
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Waiting for the child revision.", provider: "test", model: "test-model" };
    });
    mockAdapterExecute.mockImplementationOnce(async () => {
      const [run] = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "running"),
      ));
      await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId,
        authorType: "agent", createdByRunId: run!.id, body: "Reviewed and delivered the revised ZIP." });
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Reviewed and delivered the revised ZIP.", provider: "test", model: "test-model" };
    });
    await db.insert(companies).values({ id: companyId, name: "Native handoff",
      issuePrefix: `N${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Parent", role: "engineer",
      status: "active", adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Deliver the revised ZIP", status: "todo",
        assigneeAgentId: agentId, responsibleUserId: "responsible-user" },
      { id: childId, companyId, parentId: issueId, title: "Revise the ZIP", status: "done",
        responsibleUserId: "responsible-user" },
    ]);
    try {
      const parentRun = await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system",
        reason: "issue_assigned", payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" } });
      expect(parentRun).not.toBeNull();
      await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId,
        authorType: "agent", createdByRunId: parentRun!.id, body: "Waiting for the child revision." });
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 30_000)).toBe(true);
      const [intent] = await db.insert(agentWakeupRequests).values({ companyId, agentId,
        source: "automation", triggerDetail: "system", reason: "issue_children_completed",
        requestedByActorType: "system", requestedByActorId: "native-status-committer",
        idempotencyKey: `issue_children_completed:${issueId}:${childId}:${decisionId}`,
        payload: { issueId, taskId: issueId, _paperclipWakeContext: {
          issueId, taskId: issueId, source: "native_status_decision",
          nativeChildCompletionDecisionId: decisionId, completedChildIssueId: childId,
          childIssueIds: [childId], childIssueSummaries: [{ id: childId, summary: "Revised ZIP: 11 tests." }],
        } },
      }).returning();
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      const deferred = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      ));
      expect(deferred).toHaveLength(1);
      expect(deferred[0]!.runId).toBeNull();
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
      finishParent();
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 2, 10_000)).toBe(true);
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
      expect(runs.map((run) => ({ id: run.id, status: run.status, context: run.contextSnapshot, error: run.error }))).toHaveLength(2);
      const continuation = runs.find((run) => run.id !== parentRun!.id)!;
      expect(continuation.contextSnapshot).toMatchObject({
        wakeReason: "issue_children_completed", nativeChildCompletionDecisionId: decisionId,
        nativeStatusWakeIntentId: intent!.id, completedChildIssueId: childId,
        childIssueSummaries: [{ id: childId, summary: "Revised ZIP: 11 tests." }],
      });
      expect(continuation.status).toBe("succeeded");
      const first = runs.find((run) => run.id === parentRun!.id)!;
      expect(continuation.startedAt!.getTime()).toBeGreaterThanOrEqual(first.finishedAt!.getTime());
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(2);
    } finally {
      finishParent();
    }
  }, 45_000);

  it("keeps a saved native continuation behind its active predecessor without retagging that run", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    let finishPredecessor!: () => void;
    const predecessorFinished = new Promise<void>(resolve => { finishPredecessor = resolve; });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await predecessorFinished;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "The repository is staged; continue on the saved admission.", provider: "test", model: "test-model" };
    });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Verified and delivered the prepared repository.", provider: "test", model: "test-model" };
    });
    await db.insert(companies).values({ id: companyId, name: "Saved repository continuation",
      issuePrefix: `N${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Repository worker", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Continue repository verification", status: "todo",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    try {
      const predecessor = await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId }, contextSnapshot: { issueId, source: "initial-repository-request" } });
      expect(predecessor).not.toBeNull();
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 30_000)).toBe(true);
      const contractId = randomUUID(), resultId = randomUUID(), assessmentId = randomUUID(), decisionId = randomUUID();
      await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
        schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
        completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
        contractJson: {}, canonicalSha256: contractId, createdByActorType: "system", createdByActorId: "test" });
      await db.update(heartbeatRuns).set({ nativeIssueId: issueId, completionContractId: contractId }).where(eq(heartbeatRuns.id, predecessor!.id));
      await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId: predecessor!.id,
        completionContractId: contractId, serverFingerprint: resultId, schemaStatus: "accepted", resultJson: {}, canonicalSha256: resultId });
      await db.insert(workAssessments).values({ id: assessmentId, companyId, issueId, runId: predecessor!.id,
        contractId, resultId, triggerKind: "turn_finished", triggerActorCompanyId: companyId,
        priorIssueStatus: "in_progress", priorStatusVersion: 0, policyVersion: "test", assessmentJson: {}, inputDigest: assessmentId });
      await db.insert(statusDecisions).values({ id: decisionId, companyId, issueId, runId: predecessor!.id,
        assessmentId, decisionVersion: 1, policyVersion: "test", fromStatus: "in_progress", toStatus: "in_progress",
        reasonCode: "live_continuation_registered", decisionJson: {}, decisionDigest: decisionId, applicationState: "applied", appliedAt: new Date() });
      const [intent] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", triggerDetail: "system",
        reason: "issue_status_changed", requestedByActorType: "system", requestedByActorId: "native-status-committer",
        idempotencyKey: `native-status:${decisionId}:continuation`, payload: { issueId, taskId: issueId, nativeDecisionId: decisionId, continuationKind: "same_agent",
          _paperclipWakeContext: { issueId, taskId: issueId, source: "native_status_decision", continuationKind: "same_agent" } } }).returning();
      await db.insert(statusDecisionEffects).values({ companyId, issueId, decisionId, ordinal: 0,
        effectKind: "enqueue_continuation", targetType: "agent_wakeup_request", targetId: intent!.id,
        idempotencyKey: `native-status:${decisionId}:continuation`, payload: { continuationKind: "same_agent" }, deliveryState: "delivered", deliveredAt: new Date() });
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      const queued = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
      expect(queued.filter(row => row.status === "deferred_issue_execution"), JSON.stringify(queued.map(row => ({ status: row.status, reason: row.reason, runId: row.runId, error: row.error })))).toHaveLength(1);
      expect(queued.find(row => row.id === intent!.id)).toMatchObject({ status: "coalesced", runId: null });
      const [unchanged] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, predecessor!.id));
      expect(unchanged!.contextSnapshot).toMatchObject({ source: "initial-repository-request" });
      expect(unchanged!.contextSnapshot?.nativeStatusWakeIntentId).toBeUndefined();
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
      finishPredecessor();
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 2, 10_000)).toBe(true);
      await heartbeat.drainActiveRunExecutions();
      const completed = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
      expect(completed).toHaveLength(2);
      const successor = completed.find(run => run.id !== predecessor!.id)!;
      expect(successor).toMatchObject({ status: "succeeded", contextSnapshot: { source: "native_status_decision", nativeStatusWakeIntentId: intent!.id } });
      expect(successor.startedAt!.getTime()).toBeGreaterThanOrEqual(completed.find(run => run.id === predecessor!.id)!.finishedAt!.getTime());
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(2);
    } finally { finishPredecessor(); }
  }, 45_000);

  it("dispatches and coalesces durable native status wake intents into one heartbeat run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `N${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "NativeWakeRunner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Resume after native child completion",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
    });
    const nativeWakePayload = {
      issueId,
      taskId: issueId,
      _paperclipWakeContext: {
        issueId,
        taskId: issueId,
        source: "native_status_decision",
      },
    };
    const intents = await db.insert(agentWakeupRequests).values([
      {
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_children_completed",
        payload: nativeWakePayload,
        requestedByActorType: "system",
        requestedByActorId: "native-status-committer",
        idempotencyKey: `native-parent:${issueId}`,
      },
      {
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        payload: nativeWakePayload,
        requestedByActorType: "system",
        requestedByActorId: "native-status-committer",
        idempotencyKey: `native-dependency:${issueId}`,
      },
    ]).returning({ id: agentWakeupRequests.id });

    const result = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(result).toMatchObject({ scanned: 2, dispatched: 1, recovered: 1 });

    await heartbeat.drainActiveRunExecutions();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const dispatchedRequests = await db.select().from(agentWakeupRequests).where(
      sql`${agentWakeupRequests.requestedByActorId} like 'native-status-wake-dispatch:%'`,
    );
    expect(dispatchedRequests).toHaveLength(1);
    const dispatchedRun = runs.find((run) => run.id === dispatchedRequests[0]!.runId);
    expect(dispatchedRun).toMatchObject({
      status: "succeeded",
      agentId,
      contextSnapshot: {
        source: "native_status_decision",
        statusDecisionSource: "native_status_decision",
      },
    });

    const persistedIntents = await db.select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      runId: agentWakeupRequests.runId,
    }).from(agentWakeupRequests).where(inArray(agentWakeupRequests.id, intents.map((intent) => intent.id)));
    expect(persistedIntents).toHaveLength(2);
    expect(persistedIntents).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "coalesced", runId: dispatchedRun!.id }),
      expect.objectContaining({ status: "coalesced", runId: dispatchedRun!.id }),
    ]));
    expect(dispatchedRequests[0]).toMatchObject({ runId: dispatchedRun!.id });
  });

  it.each(["onboarding", "ordinary", "cancelled"])("dispatches only a verified completed onboarding report: %s", async kind => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), childId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Completion", issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Lead", role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Parent", status: kind === "cancelled" ? "cancelled" : "done",
      originKind: kind === "ordinary" ? "manual" : "onboarding_first_task", assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    await db.insert(issues).values({ id: childId, companyId, title: "Saved result", parentId: issueId, status: "done", assigneeAgentId: agentId });
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", triggerDetail: "system", reason: "issue_children_completed",
      requestedByActorType: "system", requestedByActorId: "native-status-committer", idempotencyKey: `onboarding-completed:${issueId}`,
      payload: { issueId, _paperclipWakeContext: { issueId, completedChildIssueId: childId, onboardingCompletion: true } } });
    const result = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(result.dispatched).toBe(kind === "onboarding" ? 1 : 0);
    await heartbeat.drainActiveRunExecutions();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    expect(runs).toHaveLength(kind === "onboarding" ? 1 : 0);
    if (kind === "onboarding") {
      expect({ status: runs[0].status, errorCode: runs[0].errorCode, error: runs[0].error })
        .toEqual({ status: "succeeded", errorCode: null, error: null });
      expect(runs[0].contextSnapshot).toMatchObject({
        onboardingCompletion: true, chatCompletionUpdates: [expect.objectContaining({ id: childId, status: "done" })],
      });
      expect(mockAdapterExecute).toHaveBeenCalledOnce();
    }
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0].status).toBe(kind === "cancelled" ? "cancelled" : "done");
  });

  it("coalesces the native intent when dispatch admission defers behind an active issue run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const activeRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "NativeWakeRunner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "automation",
      triggerDetail: "system",
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Native wake behind active run",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      executionRunId: activeRunId,
      executionLockedAt: new Date(),
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      status: "active",
      ownerType: "board",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: activeRunId,
      evidence: { runId: activeRunId },
      nextAction: "Wait for the active execution to stop.",
    });
    const [intent] = await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_children_completed",
      payload: { issueId, taskId: issueId, _paperclipWakeContext: { issueId, taskId: issueId } },
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      idempotencyKey: `native-race:${issueId}`,
    }).returning();

    const result = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(result).toMatchObject({ scanned: 1, dispatched: 0, deferred: 1 });

    const rows = await db.select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      runId: agentWakeupRequests.runId,
      requestedByActorId: agentWakeupRequests.requestedByActorId,
    }).from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(rows.find((row) => row.id === intent!.id)).toMatchObject({
      status: "coalesced",
      runId: null,
    });
    expect(rows.filter((row) => row.status === "deferred_issue_execution")).toHaveLength(1);
    expect(rows.filter((row) => row.requestedByActorId?.startsWith("native-status-wake-dispatch:"))).toHaveLength(1);

    // Simulate the process crash window after the dispatch receipt was written
    // but before the committer intent was reconciled.
    await db.update(agentWakeupRequests).set({ status: "queued", updatedAt: new Date() })
      .where(eq(agentWakeupRequests.id, intent!.id));
    const recovered = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(recovered).toMatchObject({ scanned: 1, recovered: 1 });
    const recoveredIntent = await db.select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.id, intent!.id))
      .then((result) => result[0]);
    expect(recoveredIntent).toMatchObject({ status: "coalesced" });
  });

  it("keeps blocked descendants idle until their blockers resolve", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const blockerId = randomUUID();
    const blockedIssueId = randomUUID();
    const readyIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Mission 0",
        status: "todo",
        priority: "high",
        responsibleUserId: "responsible-user",
      },
      {
        id: blockedIssueId,
        companyId,
        title: "Mission 2",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      {
        id: readyIssueId,
        companyId,
        title: "Mission 1",
        status: "todo",
        priority: "critical",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });

    const blockedWake = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: blockedIssueId },
      contextSnapshot: { issueId: blockedIssueId, wakeReason: "issue_assigned" },
    });
    expect(blockedWake).toBeNull();

    const blockedWakeRequest = await waitForCondition(async () => {
      const wakeup = await db
        .select({
          status: agentWakeupRequests.status,
          reason: agentWakeupRequests.reason,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.agentId, agentId),
            sql`${agentWakeupRequests.payload} ->> 'issueId' = ${blockedIssueId}`,
          ),
        )
        .orderBy(agentWakeupRequests.requestedAt)
        .then((rows) => rows[0] ?? null);
      return Boolean(
        wakeup &&
        wakeup.status === "skipped" &&
        wakeup.reason === "issue_dependencies_blocked",
      );
    });
    expect(blockedWakeRequest).toBe(true);

    const blockedRunsBeforeResolution = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${blockedIssueId}`)
      .then((rows) => rows[0]?.count ?? 0);
    expect(blockedRunsBeforeResolution).toBe(0);

    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId: blockedIssueId,
      authorType: "user", authorUserId: "responsible-user",
      body: "Explain the current dependency without starting blocked work.",
    });
    const interactionWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: blockedIssueId, commentId },
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: "issue_commented",
      },
    });
    expect(interactionWake).not.toBeNull();

    // This checks dependency interaction semantics, not provider startup speed.
    // Join the admitted execution before inspecting its persisted outcome.
    await heartbeat.drainActiveRunExecutions();

    const interactionRun = await db
      .select({
        status: heartbeatRuns.status,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, interactionWake!.id))
      .then((rows) => rows[0] ?? null);

    expect(interactionRun?.status).toBe("succeeded");
    expect(interactionRun?.contextSnapshot).toMatchObject({
      dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: [blockerId],
    });

    let finishReadyRun!: () => void;
    const readyRunCanFinish = new Promise<void>((resolve) => {
      finishReadyRun = resolve;
    });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await readyRunCanFinish;
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Ready dependency scheduling run complete.",
        provider: "test",
        model: "test-model",
      };
    });

    const readyWake = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: readyIssueId },
      contextSnapshot: { issueId: readyIssueId, wakeReason: "issue_assigned" },
    });
    expect(readyWake).not.toBeNull();
    await db.insert(issueComments).values({
      companyId,
      issueId: readyIssueId,
      authorAgentId: agentId,
      authorType: "agent",
      createdByRunId: readyWake!.id,
      body: "Ready dependency scheduling run complete.",
    });
    finishReadyRun();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, readyWake!.id))
        .then((rows) => rows[0] ?? null);
      return run?.status === "succeeded";
    });

    const readyRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, readyWake!.id))
      .then((rows) => rows[0] ?? null);

    expect(readyRun?.status).toBe("succeeded");

    await db
      .update(issues)
      .set({ status: "done", updatedAt: new Date() })
      .where(eq(issues.id, blockerId));

    const promotedWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: { issueId: blockedIssueId, resolvedBlockerIssueId: blockerId },
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: "issue_blockers_resolved",
        resolvedBlockerIssueId: blockerId,
      },
    });
    expect(promotedWake).not.toBeNull();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, promotedWake!.id))
        .then((rows) => rows[0] ?? null);
      return run?.status === "succeeded";
    });

    const promotedBlockedRun = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, promotedWake!.id))
      .then((rows) => rows[0] ?? null);
    const blockedWakeRequestCount = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.agentId, agentId),
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${blockedIssueId}`,
        ),
      )
      .then((rows) => rows[0]?.count ?? 0);

    expect(promotedBlockedRun?.status).toBe("succeeded");
    expect(blockedWakeRequestCount).toBeGreaterThanOrEqual(2);

    const noActiveRuns = await waitForCondition(async () => {
      const rows = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns);
      return rows.every((run) => run.status !== "queued" && run.status !== "running");
    }, 10_000);
    expect(noActiveRuns).toBe(true);
  });

  async function seedAnsweredQuestionOnBlockedTask(options: { withSourceComment: boolean; interactionStatus?: string; issueStatus?: string;
    /** Record the asker's own current block decision, the provenance a dependency-wait answer needs. Default true. */
    assigneeBlockProvenance?: boolean }) {
    const companyId = randomUUID(), askerId = randomUUID(), answererId = randomUUID();
    const blockerId = randomUUID(), issueId = randomUUID(), interactionId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Answered question", issuePrefix: `A${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values([askerId, answererId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Delivery Lead" : "CTO", role: index === 0 ? "pm" : "cto", status: "active",
      adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Child waiting for the answer", status: "blocked", priority: "high", responsibleUserId: "responsible-user" },
      { id: issueId, companyId, title: "Parent that asked", status: options.issueStatus ?? "blocked", priority: "high", assigneeAgentId: askerId, responsibleUserId: "responsible-user",
        // Already worked on once, so the never-started exception for todo tasks does not apply.
        startedAt: new Date("2026-11-20T09:00:00.000Z") },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
    if ((options.issueStatus ?? "blocked") === "blocked" && options.assigneeBlockProvenance !== false) {
      const blockRunId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: blockRunId, companyId, agentId: askerId, status: "succeeded" });
      const [current] = await db.select({ statusVersion: issues.statusVersion }).from(issues).where(eq(issues.id, issueId));
      await db.insert(activityLog).values({
        companyId, actorType: "agent", actorId: askerId, agentId: askerId, runId: blockRunId,
        action: "issue.updated", entityType: "issue", entityId: issueId,
        details: { status: "blocked", blockedByIssueIds: [blockerId], statusVersion: current.statusVersion },
      });
    }
    const sourceCommentId = options.withSourceComment ? randomUUID() : null;
    if (sourceCommentId) {
      await db.insert(issueComments).values({
        id: sourceCommentId, companyId, issueId, authorType: "agent", authorAgentId: askerId, body: "Which option should the child task take?",
      });
    }
    const interactionStatus = options.interactionStatus ?? "answered";
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId, kind: "ask_user_questions", status: interactionStatus,
      createdByAgentId: askerId, addresseeAgentId: answererId, sourceCommentId,
      resolvedByAgentId: interactionStatus === "answered" ? answererId : null,
      resolvedAt: interactionStatus === "answered" ? new Date() : null,
      payload: { version: 1, questions: [{ id: "option", prompt: "Which option should the child task take?", selectionMode: "single", required: true,
        options: [{ id: "first", label: "First" }] }] },
      result: interactionStatus === "answered" ? { version: 1, answers: [{ questionId: "option", optionIds: ["first"] }] } : null,
    });
    // The same wake the question-response delivery sends to the task assignee.
    const wake = (overrides: { idempotencyKey?: string | null } = {}) => heartbeat.wakeup(askerId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: {
        issueId, interactionId, interactionKind: "ask_user_questions", interactionStatus: "answered",
        sourceCommentId, sourceRunId: null, externalChatContinuation: false,
        ...(sourceCommentId ? { wakeCommentId: sourceCommentId, wakeCommentIds: [sourceCommentId] } : {}),
        mutation: "interaction",
      },
      idempotencyKey: overrides.idempotencyKey === undefined ? `question-response:${interactionId}` : overrides.idempotencyKey,
      requestedByActorType: "agent", requestedByActorId: answererId,
      contextSnapshot: {
        issueId, taskId: issueId, interactionId, interactionKind: "ask_user_questions", interactionStatus: "answered",
        mutation: "interaction", sourceCommentId, sourceRunId: null, externalChatContinuation: false,
        ...(sourceCommentId ? { wakeCommentId: sourceCommentId, wakeCommentIds: [sourceCommentId] } : {}),
        wakeReason: "issue_commented", source: "issue.interaction.respond",
      },
    });
    return { companyId, askerId, answererId, blockerId, issueId, interactionId, wake };
  }

  async function seedQuestionWait() {
    const seeded = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false });
    const { companyId, askerId, issueId, interactionId, blockerId } = seeded;
    const sourceRunId = randomUUID();
    const blockedAt = new Date(Date.now() - 5000);
    const descriptor = { owner: { agentId: askerId }, action: `Await lead answer to ${interactionId}` };
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, blockerId));
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId: askerId, status: "succeeded" });
    await db.update(issueThreadInteractions).set({
      sourceRunId, createdAt: new Date(blockedAt.getTime() - 1000), resolvedAt: new Date(),
    }).where(eq(issueThreadInteractions.id, interactionId));
    const [parked] = await db.update(issues).set({ blockedTransitionAt: blockedAt, unblockDescriptor: descriptor })
      .where(eq(issues.id, issueId)).returning({ statusVersion: issues.statusVersion });
    await db.insert(activityLog).values({
      companyId, actorType: "agent", actorId: askerId, agentId: askerId, runId: sourceRunId,
      action: "issue.updated", entityType: "issue", entityId: issueId, createdAt: blockedAt,
      details: { status: "blocked", unblockDescriptor: descriptor, statusVersion: parked.statusVersion },
    });
    return seeded;
  }

  it.each(["in_progress", "todo"])("keeps deferred board evidence independent of a queued answer on %s", async (status) => {
    const s = await seedQuestionWait();
    await db.update(issues).set({ status }).where(eq(issues.id, s.issueId));
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId: s.companyId, issueId: s.issueId, authorUserId: "responsible-user", body: "New test evidence",
    });
    const [receipt] = await db.insert(agentWakeupRequests).values({
      companyId: s.companyId, agentId: s.askerId, source: "on_demand", triggerDetail: "manual",
      reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      payload: { issueId: s.issueId, commentId, _paperclipWakeContext: {
        issueId: s.issueId, wakeReason: "issue_reopened_via_comment", wakeCommentId: commentId, wakeCommentIds: [commentId],
      } },
    }).returning();
    // Finish on the evidence turn so unrelated idle recovery cannot manufacture work.
    mockAdapterExecute.mockImplementation(async () => {
      const [run] = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, s.companyId), eq(heartbeatRuns.status, "running"),
      ));
      if (run?.wakeupRequestId === receipt!.id) {
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, s.issueId));
      }
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Handled the current input.", provider: "test", model: "test-model" };
    });
    const answer = await s.wake();
    await heartbeat.drainActiveRunExecutions();
    expect(answer?.contextSnapshot?.interactionId).toBe(s.interactionId);
    expect(answer?.contextSnapshot?.wakeCommentIds ?? []).not.toContain(commentId);
    await waitForCondition(async () => {
      const [row] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, receipt!.id));
      return row?.status !== "deferred_issue_execution";
    }, 5000);
    await heartbeat.drainActiveRunExecutions();
    const [after] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, receipt!.id));
    expect(after?.runId).not.toBe(answer!.id);
    expect(after).toMatchObject({ runId: expect.any(String), status: "completed" });
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, s.companyId));
    expect(runs.filter(r => r.wakeupRequestId)).toHaveLength(2);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(status === "todo" ? 1 : 2);
    expect(runs.find(r => r.id === answer!.id)).toMatchObject(status === "todo"
      ? { status: "cancelled", errorCode: "issue_not_in_progress", startedAt: null }
      : { status: "succeeded" });
    expect(runs.find(r => r.id === after?.runId)?.contextSnapshot?.wakeCommentIds).toEqual([commentId]);
  });

  it("delivers the exact self-parked question answer once without clearing the hold", async () => {
    const seeded = await seedQuestionWait();
    // Match question-response-delivery's handling of concurrent lease holders.
    const attempts = await Promise.allSettled([seeded.wake(), seeded.wake()]);
    for (const attempt of attempts) {
      if (attempt.status === "rejected") {
        expect(isUniqueViolation(attempt.reason, "agent_wakeup_requests_question_response_delivery_idempotency_uq")).toBe(true);
      }
    }
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, seeded.companyId));
    expect(runs.filter(run => run.wakeupRequestId)).toHaveLength(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(issue).toMatchObject({ status: "blocked", checkoutRunId: null });
  });

  it.each(["repark", "board", "other question", "wrong key", "other author"])(
    "keeps an unrelated question wait parked (%s)", async change => {
      const s = await seedQuestionWait();
      // A real re-park leaves blocked and enters it again, which bumps the status version.
      if (change === "repark") {
        await db.update(issues).set({ status: "todo" }).where(eq(issues.id, s.issueId));
        await db.update(issues).set({ status: "blocked", blockedTransitionAt: new Date() }).where(eq(issues.id, s.issueId));
      }
      if (change === "board" || change === "other question") {
        await db.update(issues).set({ unblockDescriptor: {
          owner: change === "board" ? "board" : { agentId: s.askerId },
          action: change === "board" ? s.interactionId : randomUUID(),
        } }).where(eq(issues.id, s.issueId));
      }
      if (change === "other author") await db.update(activityLog).set({ actorId: s.answererId })
        .where(eq(activityLog.entityId, s.issueId));
      await s.wake(change === "wrong key" ? { idempotencyKey: randomUUID() } : {});
      await heartbeat.drainActiveRunExecutions();
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    },
  );

  // The answer arrived while the asking run was still working, and that run
  // then parked on the question without reading it.
  async function seedAnswerThenPark() {
    const seeded = await seedQuestionWait();
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    await db.update(issueThreadInteractions).set({ resolvedAt: new Date(issue.blockedTransitionAt!.getTime() - 500) })
      .where(eq(issueThreadInteractions.id, seeded.interactionId));
    return seeded;
  }

  it("delivers an answer that arrived before the asking run parked on it, once", async () => {
    const seeded = await seedAnswerThenPark();
    const attempts = await Promise.allSettled([seeded.wake(), seeded.wake()]);
    for (const attempt of attempts) {
      if (attempt.status === "rejected") {
        expect(isUniqueViolation(attempt.reason, "agent_wakeup_requests_question_response_delivery_idempotency_uq")).toBe(true);
      }
    }
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, seeded.companyId));
    expect(runs.filter(run => run.wakeupRequestId).map(run => run.errorCode)).toEqual([null]);
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(issue).toMatchObject({ status: "blocked", checkoutRunId: null });
  });

  it.each(["repark", "board", "other author", "user resolver", "other agent resolver"])(
    "keeps a task parked after the answer idle when the binding breaks (%s)", async change => {
      const s = await seedAnswerThenPark();
      if (change === "repark") {
        await db.update(issues).set({ status: "todo" }).where(eq(issues.id, s.issueId));
        await db.update(issues).set({ status: "blocked", blockedTransitionAt: new Date() }).where(eq(issues.id, s.issueId));
      }
      if (change === "board") await db.update(issues).set({ unblockDescriptor: { owner: "board", action: s.interactionId } })
        .where(eq(issues.id, s.issueId));
      if (change === "other author") await db.update(activityLog).set({ actorId: s.answererId })
        .where(eq(activityLog.entityId, s.issueId));
      if (change === "user resolver") await db.update(issueThreadInteractions)
        .set({ resolvedByAgentId: null, resolvedByUserId: "responsible-user" }).where(eq(issueThreadInteractions.id, s.interactionId));
      if (change === "other agent resolver") {
        const otherId = randomUUID();
        await db.insert(agents).values({ id: otherId, companyId: s.companyId, name: "Not the addressee", role: "engineer", status: "active",
          adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
        await db.update(issueThreadInteractions).set({ resolvedByAgentId: otherId }).where(eq(issueThreadInteractions.id, s.interactionId));
      }
      await s.wake();
      await heartbeat.drainActiveRunExecutions();
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    },
  );

  it.each(["user resolver", "other agent resolver"])(
    "keeps a question wait parked when someone other than the addressee answered (%s)", async change => {
      const s = await seedQuestionWait();
      if (change === "user resolver") await db.update(issueThreadInteractions)
        .set({ resolvedByAgentId: null, resolvedByUserId: "responsible-user" }).where(eq(issueThreadInteractions.id, s.interactionId));
      else {
        const otherId = randomUUID();
        await db.insert(agents).values({ id: otherId, companyId: s.companyId, name: "Not the addressee", role: "engineer", status: "active",
          adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
        await db.update(issueThreadInteractions).set({ resolvedByAgentId: otherId }).where(eq(issueThreadInteractions.id, s.interactionId));
      }
      await s.wake();
      await heartbeat.drainActiveRunExecutions();
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    },
  );

  async function answerWakeRows(companyId: string, interactionId: string) {
    return db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error }).from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, `question-response:${interactionId}`)));
  }

  it.each(["board re-block", "reassign and back", "no run on the park row", "park row from another path"])(
    "holds the answer, never drops it, when the self-park is not the latest change (%s)", async change => {
      const s = await seedQuestionWait();
      if (change === "board re-block") {
        // Another writer moves the task out of and back into blocked with the same descriptor.
        await db.update(issues).set({ status: "todo" }).where(eq(issues.id, s.issueId));
        await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, s.issueId));
      }
      if (change === "reassign and back") {
        await db.update(issues).set({ assigneeAgentId: s.answererId }).where(eq(issues.id, s.issueId));
        await db.update(issues).set({ assigneeAgentId: s.askerId }).where(eq(issues.id, s.issueId));
      }
      if (change === "no run on the park row") await db.update(activityLog).set({ runId: null }).where(eq(activityLog.entityId, s.issueId));
      if (change === "park row from another path") await db.update(activityLog)
        .set({ details: sql`${activityLog.details} - 'statusVersion'` }).where(eq(activityLog.entityId, s.issueId));
      await s.wake();
      await heartbeat.drainActiveRunExecutions();
      expect(mockAdapterExecute).not.toHaveBeenCalled();
      expect(await answerWakeRows(s.companyId, s.interactionId)).toEqual([{ status: "cancelled", error: ANSWER_CONTINUATION_HELD }]);
      const runs = await db.select({ errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, s.companyId), sql`${heartbeatRuns.wakeupRequestId} is not null`));
      expect(runs.map(run => run.errorCode)).toEqual(["answer_continuation_held"]);
    },
  );

  it("holds an answer resolved by someone other than the addressee instead of running it", async () => {
    const s = await seedQuestionWait();
    await db.update(issueThreadInteractions).set({ resolvedByAgentId: null, resolvedByUserId: "responsible-user" })
      .where(eq(issueThreadInteractions.id, s.interactionId));
    await s.wake();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await answerWakeRows(s.companyId, s.interactionId)).toEqual([{ status: "cancelled", error: ANSWER_CONTINUATION_HELD }]);
  });

  it("does not hold a wake without the delivery's key, or on a task that is not blocked", async () => {
    const s = await seedQuestionWait();
    await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, s.issueId));
    await s.wake();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect((await answerWakeRows(s.companyId, s.interactionId)).filter(row => row.error === ANSWER_CONTINUATION_HELD)).toEqual([]);
  });

  it("runs one continuation when the answer arrives during the asking run, which then parks on it", async () => {
    const s = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, interactionStatus: "pending", issueStatus: "in_progress" });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, s.blockerId));
    const asking = await heartbeat.wakeup(s.askerId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: s.issueId }, contextSnapshot: { issueId: s.issueId, wakeReason: "issue_assigned" },
    });
    expect(asking).not.toBeNull();
    await db.update(issueThreadInteractions).set({ sourceRunId: asking!.id, createdAt: new Date(Date.now() - 60_000) })
      .where(eq(issueThreadInteractions.id, s.interactionId));
    const base = mockAdapterExecute.getMockImplementation()!;
    mockAdapterExecute.mockImplementationOnce(async (...args: Parameters<typeof base>) => {
      // The answer arrives while the asking run still holds the task...
      await db.update(issueThreadInteractions).set({
        status: "answered", resolvedByAgentId: s.answererId, resolvedAt: new Date(),
        result: { version: 1, answers: [{ questionId: "option", optionIds: ["first"] }] },
      }).where(eq(issueThreadInteractions.id, s.interactionId));
      await s.wake();
      // ...and the run then parks on the question without reading it, recording the park atomically.
      const descriptor = { owner: { agentId: s.askerId }, action: `Await lead answer to ${s.interactionId}` };
      const parkedAt = new Date(Date.now() + 5);
      await db.transaction(async tx => {
        const [parked] = await tx.update(issues).set({ status: "blocked", blockedTransitionAt: parkedAt, unblockDescriptor: descriptor })
          .where(eq(issues.id, s.issueId)).returning({ statusVersion: issues.statusVersion });
        await tx.insert(activityLog).values({
          companyId: s.companyId, actorType: "agent", actorId: s.askerId, agentId: s.askerId, runId: asking!.id,
          action: "issue.updated", entityType: "issue", entityId: s.issueId, createdAt: parkedAt,
          details: { status: "blocked", unblockDescriptor: descriptor, statusVersion: parked.statusVersion },
        });
      });
      return base(...args);
    });
    await heartbeat.drainActiveRunExecutions();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
    const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns).where(eq(heartbeatRuns.companyId, s.companyId));
    expect(runs.filter(run => run.errorCode === "issue_not_in_progress")).toEqual([]);
    expect(await answerWakeRows(s.companyId, s.interactionId)).toHaveLength(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, s.issueId));
    expect(issue).toMatchObject({ status: "blocked", checkoutRunId: null });
  });

  it("runs one continuation for a self-park racing the answer's delivery", async () => {
    const s = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, issueStatus: "in_progress" });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, s.blockerId));
    const sourceRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId: s.companyId, agentId: s.askerId, status: "succeeded" });
    await db.update(issueThreadInteractions).set({ sourceRunId, createdAt: new Date(Date.now() - 60_000), resolvedAt: new Date(Date.now() - 30_000) })
      .where(eq(issueThreadInteractions.id, s.interactionId));
    const descriptor = { owner: { agentId: s.askerId }, action: `Await lead answer to ${s.interactionId}` };
    const park = db.transaction(async tx => {
      const parkedAt = new Date();
      const [parked] = await tx.update(issues).set({ status: "blocked", blockedTransitionAt: parkedAt, unblockDescriptor: descriptor })
        .where(eq(issues.id, s.issueId)).returning({ statusVersion: issues.statusVersion });
      await tx.insert(activityLog).values({
        companyId: s.companyId, actorType: "agent", actorId: s.askerId, agentId: s.askerId, runId: sourceRunId,
        action: "issue.updated", entityType: "issue", entityId: s.issueId, createdAt: parkedAt,
        details: { status: "blocked", unblockDescriptor: descriptor, statusVersion: parked.statusVersion },
      });
    });
    await Promise.allSettled([park, s.wake()]);
    await heartbeat.drainActiveRunExecutions();
    const runs = await db.select({ errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, s.companyId), sql`${heartbeatRuns.wakeupRequestId} is not null`));
    expect(runs.filter(run => run.errorCode === "issue_not_in_progress")).toEqual([]);
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  });

  async function realDeliveryValues(interactionId: string) {
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId));
    return questionResponseDeliveryValues({ ...row, kind: "ask_user_questions" } as never);
  }

  // The real delivery consumer, as the answer path runs it in production.
  async function deliverAnswer(interactionId: string) {
    const [existing] = await db.select({ id: issueQuestionResponseDeliveries.id }).from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.interactionId, interactionId));
    if (!existing) await db.insert(issueQuestionResponseDeliveries).values(await realDeliveryValues(interactionId));
    const outcome = await questionResponseDeliveryService(db, { heartbeat }).deliver(interactionId);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    return outcome;
  }

  async function answerRuns(companyId: string, interactionId: string) {
    return db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, wakeStatus: agentWakeupRequests.status,
      wakeError: agentWakeupRequests.error }).from(heartbeatRuns)
      .innerJoin(agentWakeupRequests, eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId))
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, `question-response:${interactionId}`)));
  }

  async function settledAnswerRuns(companyId: string, interactionId: string) {
    await waitForCondition(async () => (await answerRuns(companyId, interactionId)).every(run => !["queued", "running"].includes(run.status)));
    return answerRuns(companyId, interactionId);
  }

  // A real self-park through the issue route, with real clocks: the status and
  // its activity row commit in one transaction, as the server writes them.
  async function seedRealSelfPark() {
    const s = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, interactionStatus: "pending", issueStatus: "in_progress" });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, s.blockerId));
    const askingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: askingRunId, companyId: s.companyId, agentId: s.askerId, status: "running",
      contextSnapshot: { issueId: s.issueId } });
    await db.update(issueThreadInteractions).set({ sourceRunId: askingRunId }).where(eq(issueThreadInteractions.id, s.interactionId));
    const app = (actor: "asker" | "board") => {
      const server = express();
      server.use(express.json());
      server.use((req, _res, next) => {
        (req as any).actor = actor === "asker"
          ? { type: "agent", source: "agent_key", companyId: s.companyId, agentId: s.askerId, runId: askingRunId }
          : { type: "board", source: "session", userId: "responsible-user", companyIds: [s.companyId] };
        next();
      });
      server.use("/api", issueRoutes(db, {} as any, {}));
      server.use(errorHandler);
      return server;
    };
    const patch = async (actor: "asker" | "board", body: Record<string, unknown>) => {
      const response = await request(app(actor)).patch(`/api/issues/${s.issueId}`).send(body);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      // Isolate the answer path: the route's own side wakes (for example the
      // unblock wake to the owner the park names, here the asker itself) are
      // settled as if they had already run, so they neither check the task
      // out nor absorb the answer by coalescing.
      const side = await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "test_side_wake_suppressed", finishedAt: new Date() })
        .where(and(eq(heartbeatRuns.companyId, s.companyId), eq(heartbeatRuns.status, "queued"))).returning({ id: heartbeatRuns.id });
      if (side.length) {
        await db.update(agentWakeupRequests).set({ status: "skipped", finishedAt: new Date() })
          .where(inArray(agentWakeupRequests.runId, side.map(run => run.id)));
        await db.update(issues).set({ executionRunId: null, executionLockedAt: null, executionAgentNameKey: null })
          .where(and(eq(issues.id, s.issueId), inArray(issues.executionRunId, side.map(run => run.id))));
      }
    };
    const patchRaw = (actor: "asker" | "board", body: Record<string, unknown>) =>
      request(app(actor)).patch(`/api/issues/${s.issueId}`).send(body);
    const park = () => patch("asker", { status: "blocked",
      unblockDescriptor: { owner: { agentId: s.askerId }, action: `Await lead answer to ${s.interactionId}` } });
    const answer = (resolver: "addressee" | "user" = "addressee") => db.update(issueThreadInteractions).set({
      status: "answered", resolvedAt: new Date(),
      ...(resolver === "addressee" ? { resolvedByAgentId: s.answererId } : { resolvedByUserId: "responsible-user" }),
      result: { version: 1, answers: [{ questionId: "option", optionIds: ["first"] }] },
    }).where(eq(issueThreadInteractions.id, s.interactionId));
    const finishAskingRun = () => db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, askingRunId));
    const addQuestion = async (resolver: "addressee" | "user") => {
      const id = randomUUID();
      await db.insert(issueThreadInteractions).values({
        id, companyId: s.companyId, issueId: s.issueId, kind: "ask_user_questions", status: "answered",
        createdByAgentId: s.askerId, addresseeAgentId: s.answererId, sourceRunId: askingRunId, resolvedAt: new Date(),
        ...(resolver === "addressee" ? { resolvedByAgentId: s.answererId } : { resolvedByUserId: "responsible-user" }),
        payload: { version: 1, questions: [{ id: "option", prompt: "Second?", selectionMode: "single", required: true, options: [{ id: "first", label: "First" }] }] },
        result: { version: 1, answers: [{ questionId: "option", optionIds: ["first"] }] },
      });
      return id;
    };
    const newBlocker = async () => {
      const id = randomUUID();
      await db.insert(issues).values({ id, companyId: s.companyId, title: "Newer hold", status: "todo", priority: "high",
        responsibleUserId: "responsible-user" });
      return id;
    };
    // The held state the board's later blocker produces (both orders are covered above).
    const holdAnswer = async () => {
      await park();
      await patch("board", { blockedByIssueIds: [await newBlocker()] });
      await answer();
      await finishAskingRun();
      await deliverAnswer(s.interactionId);
      expect((await settledAnswerRuns(s.companyId, s.interactionId)).map(run => run.errorCode)).toEqual(["answer_continuation_held"]);
    };
    return { ...s, askingRunId, patch, patchRaw, park, answer, finishAskingRun, addQuestion, newBlocker, holdAnswer };
  }

  it.each(["park then answer", "answer then park"])(
    "delivers one continuation after a real route self-park (%s), and none on a second delivery", async order => {
      const s = await seedRealSelfPark();
      if (order === "park then answer") { await s.park(); await s.answer(); } else { await s.answer(); await s.park(); }
      await s.finishAskingRun();
      await deliverAnswer(s.interactionId);
      let runs = await settledAnswerRuns(s.companyId, s.interactionId);
      expect(runs.map(run => [run.status, run.errorCode])).toEqual([["succeeded", null]]);
      await deliverAnswer(s.interactionId);
      runs = await settledAnswerRuns(s.companyId, s.interactionId);
      expect(runs).toHaveLength(1);
      const all = await db.select({ errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns).where(eq(heartbeatRuns.companyId, s.companyId));
      expect(all.filter(run => run.errorCode === "issue_not_in_progress")).toEqual([]);
    },
  );

  it.each([
    { resolver: "addressee" as const, order: "answer after the new blocker" },
    { resolver: "addressee" as const, order: "answer before the new blocker" },
    { resolver: "user" as const, order: "answer after the new blocker" },
    { resolver: "user" as const, order: "answer before the new blocker" },
  ])("holds the answer when another actor adds a blocker after the self-park ($resolver, $order), then delivers it once on release",
    async ({ resolver, order }) => {
      const s = await seedRealSelfPark();
      const newBlockerId = randomUUID();
      await db.insert(issues).values({ id: newBlockerId, companyId: s.companyId, title: "Newer hold", status: "todo",
        priority: "high", responsibleUserId: "responsible-user" });
      await s.park();
      if (order === "answer before the new blocker") await s.answer(resolver);
      await s.patch("board", { blockedByIssueIds: [newBlockerId] });
      if (order === "answer after the new blocker") await s.answer(resolver);
      await s.finishAskingRun();
      await deliverAnswer(s.interactionId);
      let runs = await settledAnswerRuns(s.companyId, s.interactionId);
      expect(runs.map(run => [run.status, run.errorCode, run.wakeStatus, run.wakeError]))
        .toEqual([["cancelled", "answer_continuation_held", "cancelled", ANSWER_CONTINUATION_HELD]]);
      // While held, another delivery pass starts nothing.
      await deliverAnswer(s.interactionId);
      expect(await settledAnswerRuns(s.companyId, s.interactionId)).toHaveLength(1);
      // The board releases the hold. Settling is a claim: the addressee's answer is
      // delivered once under its own key; a non-addressee's answer is superseded.
      await s.patch("board", { status: "in_progress", blockedByIssueIds: [] });
      await deliverAnswer(s.interactionId);
      const expected = resolver === "addressee" ? 1 : 0;
      runs = await settledAnswerRuns(s.companyId, s.interactionId);
      expect(runs.filter(run => run.status === "succeeded")).toHaveLength(expected);
      if (resolver === "user") expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_SUPERSEDED]);
      await deliverAnswer(s.interactionId);
      expect((await settledAnswerRuns(s.companyId, s.interactionId)).filter(run => run.status === "succeeded")).toHaveLength(expected);
    },
  );

  it("delivers only the answer to the question the task parked on (two questions)", async () => {
    const s = await seedRealSelfPark();
    const otherId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: otherId, companyId: s.companyId, issueId: s.issueId, kind: "ask_user_questions", status: "answered",
      createdByAgentId: s.askerId, addresseeAgentId: s.answererId, resolvedByAgentId: s.answererId, resolvedAt: new Date(),
      sourceRunId: s.askingRunId,
      payload: { version: 1, questions: [{ id: "option", prompt: "Another?", selectionMode: "single", required: true, options: [{ id: "first", label: "First" }] }] },
      result: { version: 1, answers: [{ questionId: "option", optionIds: ["first"] }] },
    });
    await s.park();
    await s.answer();
    await s.finishAskingRun();
    await deliverAnswer(otherId);
    expect((await settledAnswerRuns(s.companyId, otherId)).map(run => run.errorCode)).toEqual(["answer_continuation_held"]);
    await deliverAnswer(s.interactionId);
    expect((await settledAnswerRuns(s.companyId, s.interactionId)).map(run => run.status)).toEqual(["succeeded"]);
  });

  it("holds an answer on a task parked by the native status committer instead of its assignee (limit)", async () => {
    const s = await seedQuestionWait();
    await db.update(activityLog).set({ actorType: "system", actorId: "native-status-committer", agentId: null })
      .where(eq(activityLog.entityId, s.issueId));
    await s.wake();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await answerWakeRows(s.companyId, s.interactionId)).toEqual([{ status: "cancelled", error: ANSWER_CONTINUATION_HELD }]);
  });

  it("re-presents a died answer run through the real delivery as one continuation, and none on a second pass", async () => {
    const s = await seedDiedAnswerRun();
    await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ runId: s.retryRunId, companyId: s.companyId, expectedStatus: "queued", now: new Date() });
    await deliverAnswer(s.interactionId);
    const succeeded = async () => (await settledAnswerRuns(s.companyId, s.interactionId)).filter(run => run.status === "succeeded");
    expect(await succeeded()).toHaveLength(1);
    await deliverAnswer(s.interactionId);
    expect(await succeeded()).toHaveLength(1);
  });

  const succeededAnswerRuns = async (companyId: string, interactionId: string) =>
    (await settledAnswerRuns(companyId, interactionId)).filter(run => run.status === "succeeded");
  const heldWakeError = async (companyId: string, interactionId: string) =>
    (await answerWakeRows(companyId, interactionId)).map(row => row.error);

  // R1: a second question's answer is held behind another actor's later block.
  it.each(["addressee", "user"] as const)(
    "holds a second question's answer behind another actor's later blocker on a task parked on the first (%s)", async resolver => {
      const s = await seedRealSelfPark();
      const q2 = await s.addQuestion(resolver);
      await s.park();
      await s.answer();
      await s.patch("board", { blockedByIssueIds: [await s.newBlocker()] });
      await s.finishAskingRun();
      await deliverAnswer(q2);
      expect((await settledAnswerRuns(s.companyId, q2)).map(run => run.errorCode)).toEqual(["answer_continuation_held"]);
      expect(await succeededAnswerRuns(s.companyId, q2)).toEqual([]);
    },
  );

  it.each(["no provenance row", "provenance row without a run", "another actor changed the blockers later"])(
    "holds a dependency-wait answer whose block provenance is not the assignee's own (%s)", async change => {
      const s = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, assigneeBlockProvenance: change !== "no provenance row" });
      if (change === "provenance row without a run") await db.update(activityLog).set({ runId: null }).where(eq(activityLog.entityId, s.issueId));
      if (change === "another actor changed the blockers later") {
        const newerId = randomUUID();
        await db.insert(issues).values({ id: newerId, companyId: s.companyId, title: "Newer hold", status: "todo", priority: "high",
          responsibleUserId: "responsible-user" });
        await issueService(db).update(s.issueId, { blockedByIssueIds: [s.blockerId, newerId] });
      }
      await s.wake();
      await heartbeat.drainActiveRunExecutions();
      expect(mockAdapterExecute).not.toHaveBeenCalled();
      expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_HELD]);
    },
  );

  it("runs the dependency-wait answer when the assignee itself blocked the task on a new blocker through the route", async () => {
    const s = await seedRealSelfPark();
    await s.patch("asker", { status: "blocked", blockedByIssueIds: [await s.newBlocker()] });
    await s.answer();
    await s.finishAskingRun();
    await deliverAnswer(s.interactionId);
    expect((await settledAnswerRuns(s.companyId, s.interactionId)).map(run => [run.status, run.errorCode])).toEqual([["succeeded", null]]);
  });

  // B1: durable settlement.
  it("settles a hold inside the issue update of a writer other than the PATCH route, and delivers once", async () => {
    const s = await seedRealSelfPark();
    await s.holdAnswer();
    await issueService(db).update(s.issueId, { status: "in_progress", blockedByIssueIds: [] });
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_RELEASED]);
    await deliverAnswer(s.interactionId);
    expect(await succeededAnswerRuns(s.companyId, s.interactionId)).toHaveLength(1);
    // The consumer's re-check also sees the task: no second delivery.
    await questionResponseDeliveryService(db, { heartbeat }).sweepPending();
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await succeededAnswerRuns(s.companyId, s.interactionId)).toHaveLength(1);
  });

  it("keeps the hold settled when the PATCH fails after its status commit", async () => {
    const s = await seedRealSelfPark();
    await s.holdAnswer();
    await db.execute(sql`create function reject_board_update_record() returns trigger language plpgsql as $$
      begin if NEW.action = 'issue.updated' and NEW.actor_type = 'user' then raise exception 'synthetic post-commit failure'; end if;
      return NEW; end $$`);
    await db.execute(sql`create trigger reject_board_update_record before insert on activity_log
      for each row execute function reject_board_update_record()`);
    let response;
    try {
      response = await s.patchRaw("board", { status: "in_progress", blockedByIssueIds: [] });
    } finally {
      await db.execute(sql`drop trigger reject_board_update_record on activity_log`);
      await db.execute(sql`drop function reject_board_update_record()`);
    }
    expect(response.status).toBe(500);
    expect((await db.select().from(issues).where(eq(issues.id, s.issueId)))[0].status).toBe("in_progress");
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_RELEASED]);
    await deliverAnswer(s.interactionId);
    expect(await succeededAnswerRuns(s.companyId, s.interactionId)).toHaveLength(1);
  });

  it("keeps a hold released by a raw writer held (fail-safe) until the task's next update settles it, once", async () => {
    const s = await seedRealSelfPark();
    await s.holdAnswer();
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, s.issueId));
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, s.issueId));
    // An unrelated delivery event does not scan other tasks' history.
    await questionResponseDeliveryService(db, { heartbeat }).sweepPending();
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_HELD]);
    await issueService(db).update(s.issueId, { status: "in_review" });
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_RELEASED]);
    await deliverAnswer(s.interactionId);
    expect(await succeededAnswerRuns(s.companyId, s.interactionId)).toHaveLength(1);
  });

  it("re-checks a failed in-update settlement through the real delivery consumer, without a hand-called sweep (boundary)", async () => {
    const s = await seedRealSelfPark();
    await s.holdAnswer();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => { throw error; } });
    const worker = registerQuestionResponseDeliveryWork(coordinator, questionResponseDeliveryService(db, { heartbeat }));
    await worker.ready;
    const spy = vi.spyOn(answerHolds, "settleHeldAnswerContinuations")
      .mockImplementationOnce(async () => { throw new Error("synthetic settlement failure"); });
    try {
      await issueService(db).update(s.issueId, { status: "in_progress", blockedByIssueIds: [] });
      expect((await db.select().from(issues).where(eq(issues.id, s.issueId)))[0].status).toBe("in_progress");
      // The update recorded one targeted re-check; the consumer settles and delivers on that event.
      expect(await waitForCondition(async () =>
        (await heldWakeError(s.companyId, s.interactionId)).includes(ANSWER_CONTINUATION_RELEASED), 15_000)).toBe(true);
      expect(await waitForCondition(async () => (await answerWakeRows(s.companyId, s.interactionId)).length === 2, 15_000)).toBe(true);
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect(await succeededAnswerRuns(s.companyId, s.interactionId)).toHaveLength(1);
    } finally {
      spy.mockRestore();
      await worker.stop();
    }
  });

  // Seam (b): an answer coalesced into a queued run that is cancelled before it starts.
  async function seedCoalescedIntoQueuedRun() {
    const s = await seedRealSelfPark();
    await s.park();
    await s.answer();
    await s.finishAskingRun();
    const queuedRunId = randomUUID(), queuedWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({ id: queuedWakeId, companyId: s.companyId, agentId: s.askerId, source: "automation",
      triggerDetail: "system", reason: "issue_unblock_requested", status: "queued", payload: { issueId: s.issueId } });
    await db.insert(heartbeatRuns).values({ id: queuedRunId, companyId: s.companyId, agentId: s.askerId, status: "queued",
      invocationSource: "automation", triggerDetail: "system", wakeupRequestId: queuedWakeId,
      contextSnapshot: { issueId: s.issueId, taskId: s.issueId, wakeReason: "issue_unblock_requested" } });
    await db.update(agentWakeupRequests).set({ runId: queuedRunId }).where(eq(agentWakeupRequests.id, queuedWakeId));
    await db.insert(issueQuestionResponseDeliveries).values({ ...await realDeliveryValues(s.interactionId),
      status: "delivered", deliveryMode: "coalesced", targetRunId: queuedRunId });
    const delivery = async () => (await db.select().from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.interactionId, s.interactionId)))[0];
    return { ...s, queuedRunId, delivery };
  }

  it("re-arms an answer coalesced into a queued run cancelled for blocked dependencies, exactly once", async () => {
    const s = await seedCoalescedIntoQueuedRun();
    await issueService(db).update(s.issueId, { blockedByIssueIds: [await s.newBlocker()] });
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, s.queuedRunId)))[0].errorCode).toBe("issue_dependencies_blocked");
    expect(await s.delivery()).toMatchObject({ status: "pending", lastErrorCode: "coalesced_run_cancelled", targetRunId: null });
    // Delivered again under its own key: the board-free self-park was superseded by the newer blocker, so it is held.
    await deliverAnswer(s.interactionId);
    expect((await settledAnswerRuns(s.companyId, s.interactionId)).map(run => run.errorCode)).toEqual(["answer_continuation_held"]);
    // The same cancelled run never re-arms again.
    expect(await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ runId: s.queuedRunId, companyId: s.companyId,
      expectedStatus: "queued", now: new Date() })).not.toMatchObject({ outcome: "cancelled" });
    expect((await s.delivery()).status).not.toBe("pending");
  });

  it("re-arms an answer coalesced into a queued run the dispatch gate cancels, and never into another assignee's run", async () => {
    const s = await seedCoalescedIntoQueuedRun();
    await db.update(issues).set({ assigneeAgentId: s.answererId }).where(eq(issues.id, s.issueId));
    const outcome = await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ runId: s.queuedRunId, companyId: s.companyId,
      expectedStatus: "queued", now: new Date() });
    expect(outcome).toMatchObject({ outcome: "cancelled" });
    expect(await s.delivery()).toMatchObject({ status: "delivered", targetRunId: s.queuedRunId });
  });

  it("rolls the whole cancellation back when the re-arm fails inside it (boundary)", async () => {
    const s = await seedCoalescedIntoQueuedRun();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, s.issueId));
    await db.execute(sql`create function reject_coalesced_rearm() returns trigger language plpgsql as $$
      begin raise exception 'synthetic re-arm failure'; end $$`);
    await db.execute(sql`create trigger reject_coalesced_rearm before update on issue_question_response_deliveries
      for each row execute function reject_coalesced_rearm()`);
    try {
      await expect(createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ runId: s.queuedRunId, companyId: s.companyId,
        expectedStatus: "queued", now: new Date() })).rejects.toThrow();
    } finally {
      await db.execute(sql`drop trigger reject_coalesced_rearm on issue_question_response_deliveries`);
      await db.execute(sql`drop function reject_coalesced_rearm()`);
    }
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, s.queuedRunId)))[0].status).toBe("queued");
    expect(await s.delivery()).toMatchObject({ status: "delivered", targetRunId: s.queuedRunId });
  });

  it("rolls back the queue's dependency cancellation when its re-arm fails, and re-arms exactly once on retry (boundary)", async () => {
    const s = await seedCoalescedIntoQueuedRun();
    await issueService(db).update(s.issueId, { blockedByIssueIds: [await s.newBlocker()] });
    await db.execute(sql`create function reject_queue_rearm() returns trigger language plpgsql as $$
      begin raise exception 'synthetic re-arm failure'; end $$`);
    await db.execute(sql`create trigger reject_queue_rearm before update on issue_question_response_deliveries
      for each row execute function reject_queue_rearm()`);
    try {
      await heartbeat.resumeQueuedRuns().catch(() => undefined);
      await heartbeat.drainActiveRunExecutions();
    } finally {
      await db.execute(sql`drop trigger reject_queue_rearm on issue_question_response_deliveries`);
      await db.execute(sql`drop function reject_queue_rearm()`);
    }
    const run = async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, s.queuedRunId)))[0];
    const wake = async () => (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, s.queuedRunId)))[0];
    expect((await run()).status).toBe("queued");
    expect((await wake()).status).toBe("queued");
    expect(await s.delivery()).toMatchObject({ status: "delivered", deliveryMode: "coalesced", targetRunId: s.queuedRunId });
    // Retry: one cancellation, one re-arm, and a further pass changes nothing.
    for (let pass = 0; pass < 2; pass++) {
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
    }
    expect(await run()).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked" });
    expect((await wake()).status).toBe("skipped");
    expect(await s.delivery()).toMatchObject({ status: "pending", lastErrorCode: "coalesced_run_cancelled", targetRunId: null });
  });

  // B2: the asking run after its committed self-park.
  it("defers the answer while the asking run still holds the task", async () => {
    const s = await seedRealSelfPark();
    await s.park();
    await s.answer();
    await db.update(issues).set({ executionRunId: s.askingRunId, executionLockedAt: new Date() }).where(eq(issues.id, s.issueId));
    await deliverAnswer(s.interactionId);
    // Waits behind the asking run's execution: neither run nor cancelled nor held.
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    const waiting = await answerWakeRows(s.companyId, s.interactionId);
    expect(waiting).toHaveLength(1);
    expect(["queued", "deferred_issue_execution"]).toContain(waiting[0].status);
    expect(waiting[0].error).toBeNull();
    // The asking run then dies and its execution is released: held, and escalated once, never run.
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date(), errorCode: "process_lost" })
      .where(eq(heartbeatRuns.id, s.askingRunId));
    await db.update(issues).set({ executionRunId: null, executionLockedAt: null }).where(eq(issues.id, s.issueId));
    for (let pass = 0; pass < 2; pass++) {
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
    }
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_HELD]);
    expect(await db.select().from(issueComments).where(and(eq(issueComments.issueId, s.issueId),
      sql`${issueComments.clientRequestId} like ${`answer-escalation:${s.interactionId}:%`}`))).toHaveLength(1);
  });

  it("escalates exactly once, without running, when the asking run failed after its committed self-park", async () => {
    const s = await seedQuestionWait();
    await db.update(agents).set({ reportsTo: s.answererId }).where(eq(agents.id, s.askerId));
    const [question] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, s.interactionId));
    await db.update(heartbeatRuns).set({ status: "failed" }).where(eq(heartbeatRuns.id, question.sourceRunId!));
    for (let attempt = 0; attempt < 2; attempt++) {
      await s.wake();
      await heartbeat.drainActiveRunExecutions();
    }
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect((await answerWakeRows(s.companyId, s.interactionId)).every(row => row.error === ANSWER_CONTINUATION_HELD)).toBe(true);
    const escalations = await db.select().from(issueComments).where(and(eq(issueComments.issueId, s.issueId),
      sql`${issueComments.clientRequestId} like ${`answer-escalation:${s.interactionId}:%`}`));
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ authorType: "system" });
    expect(escalations[0].body).toContain(`agent ${s.answererId}`);
  });

  const escalationComments = async (issueId: string, interactionId: string) => db.select().from(issueComments).where(and(
    eq(issueComments.issueId, issueId), sql`${issueComments.clientRequestId} like ${`answer-escalation:${interactionId}:%`}`));
  const causeOf = (comment: { clientRequestId: string | null }) => comment.clientRequestId?.split(":").pop();

  // The lead's card and the lead's wake on it, from the existing addressed-card path.
  async function leadCardAndWakes(issueId: string, leadId: string) {
    const cards = await db.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.issueId, issueId),
      eq(issueThreadInteractions.addresseeAgentId, leadId), sql`${issueThreadInteractions.idempotencyKey} like 'answer-escalation:%'`));
    // The card path's wake; it may wait behind the task's execution (deferred), as any addressed card's wake does.
    const wakes = await db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.agentId, leadId),
      sql`${agentWakeupRequests.idempotencyKey} like 'interaction-pending:%'`));
    return { cards, wakes };
  }

  it("escalates a hold behind another actor's later block once, with its cause, for the lead", async () => {
    const s = await seedQuestionWait();
    await db.update(agents).set({ reportsTo: s.answererId }).where(eq(agents.id, s.askerId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, s.issueId));
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, s.issueId));
    for (let attempt = 0; attempt < 2; attempt++) {
      await s.wake();
      await heartbeat.drainActiveRunExecutions();
    }
    const comments = await escalationComments(s.issueId, s.interactionId);
    expect(comments.map(causeOf)).toEqual(["block_not_the_assignees_own"]);
    expect(comments[0]).toMatchObject({ authorType: "system" });
    expect(comments[0].body).toContain(`agent ${s.answererId}`);
    expect(await waitForCondition(async () => (await leadCardAndWakes(s.issueId, s.answererId)).wakes.length > 0)).toBe(true);
    const { cards, wakes } = await leadCardAndWakes(s.issueId, s.answererId);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "request_confirmation", status: "pending", continuationPolicy: "none",
      idempotencyKey: `answer-escalation:${s.interactionId}:block_not_the_assignees_own` });
    expect(wakes.map(wake => wake.idempotencyKey)).toEqual([`interaction-pending:${cards[0].id}`]);
  });

  it("gives a question asked in one run and parked in another exactly one escalation, never a run", async () => {
    const s = await seedQuestionWait();
    await db.update(agents).set({ reportsTo: s.answererId }).where(eq(agents.id, s.askerId));
    const parkingRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: parkingRunId, companyId: s.companyId, agentId: s.askerId, status: "succeeded" });
    await db.update(activityLog).set({ runId: parkingRunId })
      .where(and(eq(activityLog.entityId, s.issueId), sql`${activityLog.details} ? 'unblockDescriptor'`));
    for (let attempt = 0; attempt < 2; attempt++) {
      await s.wake();
      await heartbeat.drainActiveRunExecutions();
    }
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    const comments = await escalationComments(s.issueId, s.interactionId);
    expect(comments.map(causeOf)).toEqual(["parked_in_another_run"]);
    expect(await waitForCondition(async () => (await leadCardAndWakes(s.issueId, s.answererId)).wakes.length > 0)).toBe(true);
    const { cards, wakes } = await leadCardAndWakes(s.issueId, s.answererId);
    expect(cards.map(card => card.idempotencyKey)).toEqual([`answer-escalation:${s.interactionId}:parked_in_another_run`]);
    expect(wakes).toHaveLength(1);
  });

  it("posts the escalation comment only, with no card or other agent, when the assignee has no lead", async () => {
    const s = await seedQuestionWait();
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, s.issueId));
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, s.issueId));
    await s.wake();
    await heartbeat.drainActiveRunExecutions();
    expect(await escalationComments(s.issueId, s.interactionId)).toHaveLength(1);
    await waitForCondition(async () => false, 500);
    expect(await db.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.issueId, s.issueId),
      sql`${issueThreadInteractions.idempotencyKey} like 'answer-escalation:%'`))).toEqual([]);
  });

  it("holds a dependency-wait answer from a non-addressee even with the assignee's own block provenance", async () => {
    const s = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false });
    await db.update(issueThreadInteractions).set({ resolvedByAgentId: null, resolvedByUserId: "responsible-user" })
      .where(eq(issueThreadInteractions.id, s.interactionId));
    await s.wake();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_HELD]);
  });

  it("delivers a duplicate held answer once on release", async () => {
    const s = await seedRealSelfPark();
    await s.holdAnswer();
    // A second event while blocked holds the same answer again.
    await answerHolds.requestHeldAnswerRecheck(db, { companyId: s.companyId, issueId: s.issueId });
    await deliverAnswer(s.interactionId);
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_HELD, ANSWER_CONTINUATION_HELD]);
    await issueService(db).update(s.issueId, { status: "in_progress", blockedByIssueIds: [] });
    await deliverAnswer(s.interactionId);
    await deliverAnswer(s.interactionId);
    expect(await succeededAnswerRuns(s.companyId, s.interactionId)).toHaveLength(1);
  });

  it("supersedes a held answer when the task moves to backlog", async () => {
    const s = await seedRealSelfPark();
    await s.holdAnswer();
    await issueService(db).update(s.issueId, { status: "backlog" });
    expect(await heldWakeError(s.companyId, s.interactionId)).toEqual([ANSWER_CONTINUATION_SUPERSEDED]);
    await deliverAnswer(s.interactionId);
    expect(await succeededAnswerRuns(s.companyId, s.interactionId)).toEqual([]);
  });

  it("runs one continuation when the asking run's completion is processed twice", async () => {
    const makeControl = runControl.createHeartbeatRunControl;
    const spy = vi.spyOn(runControl, "createHeartbeatRunControl").mockImplementation((...args) => {
      const owner = makeControl(...args);
      return { ...owner, releaseIssueExecutionAndPromote: async (...callArgs: Parameters<typeof owner.releaseIssueExecutionAndPromote>) => {
        const first = await owner.releaseIssueExecutionAndPromote(...callArgs);
        await owner.releaseIssueExecutionAndPromote(...callArgs);
        return first;
      } };
    });
    const original = heartbeat;
    heartbeat = heartbeatService(db);
    try {
      const s = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, interactionStatus: "pending", issueStatus: "in_progress" });
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, s.blockerId));
      const asking = await heartbeat.wakeup(s.askerId, {
        source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: s.issueId }, contextSnapshot: { issueId: s.issueId, wakeReason: "issue_assigned" },
      });
      await db.update(issueThreadInteractions).set({ sourceRunId: asking!.id }).where(eq(issueThreadInteractions.id, s.interactionId));
      const base = mockAdapterExecute.getMockImplementation()!;
      mockAdapterExecute.mockImplementationOnce(async (...args: Parameters<typeof base>) => {
        await db.update(issueThreadInteractions).set({
          status: "answered", resolvedByAgentId: s.answererId, resolvedAt: new Date(),
          result: { version: 1, answers: [{ questionId: "option", optionIds: ["first"] }] },
        }).where(eq(issueThreadInteractions.id, s.interactionId));
        await s.wake();
        const descriptor = { owner: { agentId: s.askerId }, action: `Await lead answer to ${s.interactionId}` };
        await db.transaction(async tx => {
          const [parked] = await tx.update(issues).set({ status: "blocked", blockedTransitionAt: new Date(), unblockDescriptor: descriptor })
            .where(eq(issues.id, s.issueId)).returning({ statusVersion: issues.statusVersion });
          await tx.insert(activityLog).values({
            companyId: s.companyId, actorType: "agent", actorId: s.askerId, agentId: s.askerId, runId: asking!.id,
            action: "issue.updated", entityType: "issue", entityId: s.issueId,
            details: { status: "blocked", unblockDescriptor: descriptor, statusVersion: parked.statusVersion },
          });
        });
        return base(...args);
      });
      await heartbeat.drainActiveRunExecutions();
      await heartbeat.drainActiveRunExecutions();
      expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
      expect((await answerRuns(s.companyId, s.interactionId)).map(run => run.status)).toEqual(["succeeded"]);
    } finally {
      heartbeat = original;
      spy.mockRestore();
    }
  });

  async function seedDiedAnswerRun(options: { originStatus?: string; started?: boolean; issueStatus?: string } = {}) {
    const s = await seedQuestionWait();
    const originRunId = randomUUID(), originWakeId = randomUUID(), retryRunId = randomUUID(), retryWakeId = randomUUID();
    await db.update(issues).set({ status: options.issueStatus ?? "blocked" }).where(eq(issues.id, s.issueId));
    await db.insert(issueQuestionResponseDeliveries).values({
      ...await realDeliveryValues(s.interactionId), status: "fallback_queued", deliveryMode: "wake_fallback",
    });
    const context = { issueId: s.issueId, taskId: s.issueId, interactionId: s.interactionId, interactionKind: "ask_user_questions",
      interactionStatus: "answered", mutation: "interaction", wakeReason: "issue_commented", source: "issue.interaction.respond" };
    await db.insert(agentWakeupRequests).values([
      { id: originWakeId, companyId: s.companyId, agentId: s.askerId, source: "automation", triggerDetail: "system", reason: "issue_commented",
        status: options.originStatus ?? "failed", idempotencyKey: `question-response:${s.interactionId}`, payload: { issueId: s.issueId } },
      { id: retryWakeId, companyId: s.companyId, agentId: s.askerId, source: "automation", triggerDetail: "system",
        reason: "interaction_continuation_infra_retry", status: "queued",
        idempotencyKey: `interaction-continuation:${s.companyId}:${s.issueId}:${originRunId}:1`, payload: { issueId: s.issueId } },
    ]);
    await db.insert(heartbeatRuns).values([
      { id: originRunId, companyId: s.companyId, agentId: s.askerId, status: options.originStatus ?? "failed", errorCode: "process_lost",
        wakeupRequestId: originWakeId, startedAt: options.started === false ? null : new Date(), contextSnapshot: context },
      { id: retryRunId, companyId: s.companyId, agentId: s.askerId, status: "queued", wakeupRequestId: retryWakeId, retryOfRunId: originRunId,
        scheduledRetryReason: "interaction_continuation_infra_retry", scheduledRetryAttempt: 1,
        contextSnapshot: { ...context, retryOfRunId: originRunId, retryReason: "interaction_continuation_infra_retry" } },
    ]);
    await db.update(agentWakeupRequests).set({ runId: retryRunId }).where(eq(agentWakeupRequests.id, retryWakeId));
    const delivery = async () => (await db.select().from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.interactionId, s.interactionId)))[0];
    return { ...s, retryRunId, delivery };
  }

  it("re-presents an answer whose run started and died, once, through its own delivery", async () => {
    const s = await seedDiedAnswerRun();
    const adapter = createPostgresRunDispatchAdapter(db);
    const outcome = await adapter.cancelStaleQueuedRun({ runId: s.retryRunId, companyId: s.companyId, expectedStatus: "queued", now: new Date() });
    expect(outcome).toMatchObject({ outcome: "cancelled" });
    expect(await s.delivery()).toMatchObject({ status: "pending", lastErrorCode: "answer_run_died" });
  });

  it.each([
    { name: "the origin run never started", options: { started: false } },
    { name: "the origin run finished", options: { originStatus: "succeeded" } },
    { name: "the task is done", options: { issueStatus: "done" } },
  ])("does not re-present an answer when $name", async ({ options }) => {
    const s = await seedDiedAnswerRun(options);
    await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ runId: s.retryRunId, companyId: s.companyId, expectedStatus: "queued", now: new Date() });
    expect((await s.delivery()).status).toBe("fallback_queued");
  });

  it("stops re-presenting an answer whose runs keep dying", async () => {
    const s = await seedDiedAnswerRun();
    await db.insert(agentWakeupRequests).values([1, 2].map(() => ({
      companyId: s.companyId, agentId: s.askerId, source: "automation", triggerDetail: "system", reason: "issue_commented",
      status: "failed", idempotencyKey: `question-response:${s.interactionId}`, payload: { issueId: s.issueId },
    })));
    await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ runId: s.retryRunId, companyId: s.companyId, expectedStatus: "queued", now: new Date() });
    expect((await s.delivery()).status).toBe("fallback_queued");
  });

  it.each([
    { name: "with the question's source comment", withSourceComment: true },
    { name: "without a source comment", withSourceComment: false },
  ])("runs the assignee of a blocked task when its question is answered ($name)", async ({ withSourceComment }) => {
    const seeded = await seedAnsweredQuestionOnBlockedTask({ withSourceComment });
    const answeredWake = await seeded.wake();
    expect(answeredWake).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();

    const run = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, answeredWake!.id)).then((rows) => rows[0] ?? null);
    expect(run?.errorCode ?? null).toBeNull();
    expect(run?.status).toBe("succeeded");
    // The blocker is still unresolved, so the turn stays in the restricted answer-and-triage mode.
    expect(run?.contextSnapshot).toMatchObject({
      dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: [seeded.blockerId],
    });
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  });

  it("runs the assignee of a todo task that waits on blockers when its question is answered", async () => {
    // The gate at enqueue and claim does not look at the status, so the later checks must agree with it.
    const seeded = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, issueStatus: "todo" });
    const answeredWake = await seeded.wake();
    expect(answeredWake).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const run = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, answeredWake!.id)).then((rows) => rows[0] ?? null);
    expect(run?.errorCode ?? null).toBeNull();
    expect(run?.status).toBe("succeeded");
    expect(run?.contextSnapshot).toMatchObject({ dependencyBlockedInteraction: true });
    // The task was not started: it still waits on its blocker.
    const task = await db.select({ status: issues.status, checkoutRunId: issues.checkoutRunId }).from(issues).where(eq(issues.id, seeded.issueId)).then((rows) => rows[0]);
    expect(task).toMatchObject({ status: "todo", checkoutRunId: null });
  });

  it("keeps a task the board parked in the backlog idle when its question is answered", async () => {
    const seeded = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, issueStatus: "backlog" });
    const wake = await seeded.wake();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    if (wake) {
      const run = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.id)).then((rows) => rows[0]);
      expect(run?.status).toBe("cancelled");
    }
  });

  it("lets an answer pass the blocker gate only under the delivery's own wake key", async () => {
    const seeded = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false });
    // The same context without the key, or under another key, is an ordinary wake on a blocked task.
    expect(await seeded.wake({ idempotencyKey: null })).toBeNull();
    expect(await seeded.wake({ idempotencyKey: `question-response:${randomUUID()}` })).toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    // The delivery's wake runs, once.
    expect(await seeded.wake()).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  });

  it("keeps a blocked task idle when the wake claims an answer the question does not have", async () => {
    // The card is still pending: a wake context saying "answered" is not proof.
    const seeded = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false, interactionStatus: "pending" });
    expect(await seeded.wake()).toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    const wakeup = await db.select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, seeded.askerId)).then((rows) => rows[0] ?? null);
    expect(wakeup).toMatchObject({ status: "skipped", reason: "issue_dependencies_blocked" });
  });

  it("keeps automatic wakes on a blocked task suppressed after its question was answered", async () => {
    const seeded = await seedAnsweredQuestionOnBlockedTask({ withSourceComment: false });
    const automatic = await heartbeat.wakeup(seeded.askerId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: seeded.issueId },
      contextSnapshot: { issueId: seeded.issueId, wakeReason: "issue_assigned" },
    });
    expect(automatic).toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  });

  it("wakes the assignee waiting on a task its own worker parks as blocked, once per transition", async () => {
    const companyId = randomUUID(), engineerId = randomUUID(), qaId = randomUUID();
    const blockerId = randomUUID(), waiterId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Parked blocker", issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values([engineerId, qaId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Backend Engineer" : "QA Engineer", role: index === 0 ? "engineer" : "qa", status: "active",
      adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Build the package", status: "in_progress", priority: "high", assigneeAgentId: engineerId, responsibleUserId: "responsible-user" },
      { id: waiterId, companyId, title: "Verify the package", status: "blocked", priority: "high", assigneeAgentId: qaId, responsibleUserId: "responsible-user" },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: waiterId, type: "blocks" });
    const deliver = async () => {
      const wakeups = await listBlockerParkedWakeups(db, { companyId, blockerIssueId: blockerId });
      const runs = [];
      for (const parked of wakeups) {
        runs.push(await heartbeat.wakeup(parked.agentId, { ...parked.wakeup, requestedByActorType: "agent", requestedByActorId: engineerId }));
      }
      await heartbeat.drainActiveRunExecutions();
      return { wakeups, runs };
    };

    // Nothing is owed while the blocker is still being worked on.
    expect((await deliver()).wakeups).toEqual([]);

    const firstParkedAt = new Date("2026-11-22T10:00:00.000Z");
    await db.update(issues).set({ status: "blocked", blockedTransitionAt: firstParkedAt }).where(eq(issues.id, blockerId));
    const first = await deliver();
    expect(first.wakeups.map((parked) => parked.agentId)).toEqual([qaId]);
    expect(first.runs[0]).not.toBeNull();
    const run = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, first.runs[0]!.id)).then((rows) => rows[0] ?? null);
    expect(run?.errorCode ?? null).toBeNull();
    expect(run?.status).toBe("succeeded");
    // The dependency is still unresolved, so the waiter gets the restricted turn, not its normal work.
    expect(run?.contextSnapshot).toMatchObject({
      wakeReason: "issue_blocker_parked",
      dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: [blockerId],
      blockerParked: { blockerIssueId: blockerId, blockedTransitionAt: firstParkedAt.toISOString() },
    });
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);

    // The same transition never wakes twice.
    expect((await deliver()).wakeups).toEqual([]);

    // The wake context alone is not enough: without the transition's key it stays behind the dependency gate.
    const forged = await heartbeat.wakeup(qaId, {
      source: "automation", triggerDetail: "system", reason: "issue_blocker_parked",
      payload: { issueId: waiterId }, requestedByActorType: "agent", requestedByActorId: qaId,
      contextSnapshot: { ...first.wakeups[0]!.wakeup.contextSnapshot },
    });
    expect(forged).toBeNull();

    // Resumed and parked again: a new transition wakes the waiter again.
    await db.update(issues).set({ status: "in_progress", blockedTransitionAt: null }).where(eq(issues.id, blockerId));
    expect((await deliver()).wakeups).toEqual([]);
    await db.update(issues).set({ status: "blocked", blockedTransitionAt: new Date("2026-11-22T12:30:00.000Z") }).where(eq(issues.id, blockerId));
    const second = await deliver();
    expect(second.wakeups).toHaveLength(1);
    expect(second.runs[0]).not.toBeNull();
    expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
  });

  it("runs the waiting assignee when a native status commit parks its blocker", async () => {
    const companyId = randomUUID(), engineerId = randomUUID(), qaId = randomUUID();
    const blockerId = randomUUID(), waiterId = randomUUID(), runId = randomUUID();
    const contractId = randomUUID(), resultId = randomUUID(), assessmentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Native parked blocker", issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values([engineerId, qaId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Backend Engineer" : "QA Engineer", role: index === 0 ? "engineer" : "qa", status: "active",
      adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Build the package", status: "in_progress", priority: "high", assigneeAgentId: engineerId, responsibleUserId: "responsible-user" },
      { id: waiterId, companyId, title: "Verify the package", status: "blocked", priority: "high", assigneeAgentId: qaId, responsibleUserId: "responsible-user" },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: waiterId, type: "blocks" });
    // The engineer's native run reports the task blocked; the committer records it.
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId: blockerId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "parked-test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "1", criteria: [] }, canonicalSha256: randomUUID(), createdByActorType: "system", createdByActorId: "test" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: engineerId, status: "running", runtimeMode: "native",
      nativeIssueId: blockerId, completionContractId: contractId, contextSnapshot: { issueId: blockerId } });
    await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId: blockerId, runId, completionContractId: contractId,
      serverFingerprint: randomUUID(), schemaStatus: "accepted", resultJson: {}, canonicalSha256: randomUUID() });
    const [task] = await db.select().from(issues).where(eq(issues.id, blockerId));
    await db.insert(workAssessments).values({ id: assessmentId, companyId, issueId: blockerId, runId, contractId, resultId,
      triggerKind: "native_result", triggerActorCompanyId: companyId, priorIssueStatus: task!.status,
      priorStatusVersion: task!.statusVersion, policyVersion: "parked-test", assessmentJson: {}, inputDigest: randomUUID() });
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId: blockerId, phase: "arbitrating", resultId });
    await commitNativeStatusDecision({ db, companyId, issueId: blockerId, runId, assessmentId,
      priorStatus: task!.status, priorStatusVersion: task!.statusVersion, priorDecisionId: task!.lastStatusDecisionId,
      decision: { policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION, statusAction: "blocked", toStatus: "blocked",
        reasonCode: "parked_blocker_test", unblockDescriptor: null, effects: [] } });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));

    await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    await heartbeat.drainActiveRunExecutions();
    const waiterRuns = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, qaId)));
    expect(waiterRuns).toHaveLength(1);
    expect(waiterRuns[0]!.errorCode ?? null).toBeNull();
    expect(waiterRuns[0]!.status).toBe("succeeded");
    // The dependency is still unresolved, so the waiter gets the restricted turn, not its normal work.
    expect(waiterRuns[0]!.contextSnapshot).toMatchObject({
      wakeReason: "issue_blocker_parked",
      dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: [blockerId],
      blockerParked: { blockerIssueId: blockerId },
    });
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);

    // Another dispatch pass delivers nothing new.
    await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);

    // The native source alone is not enough: without the transition's key the wake stays behind the dependency gate.
    const forged = await heartbeat.wakeup(qaId, {
      source: "automation", triggerDetail: "system", reason: "issue_blocker_parked",
      payload: { issueId: waiterId }, requestedByActorType: "agent", requestedByActorId: qaId,
      contextSnapshot: { ...(waiterRuns[0]!.contextSnapshot as Record<string, unknown>), dependencyBlockedInteraction: undefined },
    });
    expect(forged).toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    // The finalization row references the committed decision; release it before shared cleanup.
    await db.delete(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId));
  });

  it("runs the agent a blocked sibling task names as the one who must unblock it", async () => {
    // Live shape: engineer and QA tasks are siblings under one parent, with no blocks relation.
    const companyId = randomUUID(), engineerId = randomUUID(), qaId = randomUUID();
    const parentId = randomUUID(), engineerTaskId = randomUUID(), qaTaskId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Sibling hand-off", issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values([engineerId, qaId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Backend Engineer" : "QA Engineer", role: index === 0 ? "engineer" : "qa", status: "active",
      adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    })));
    const parkedAt = new Date("2026-11-22T19:31:28.000Z");
    await db.insert(issues).values([
      { id: parentId, companyId, title: "Delivery", status: "blocked", priority: "high", responsibleUserId: "responsible-user" },
      { id: engineerTaskId, companyId, parentId, title: "Correct the package", status: "blocked", blockedTransitionAt: parkedAt, priority: "high",
        assigneeAgentId: engineerId, responsibleUserId: "responsible-user",
        unblockDescriptor: { owner: { agentId: qaId }, action: "Publish the review disposition on the QA task." } },
      { id: qaTaskId, companyId, parentId, title: "Qualify the package", status: "in_review", priority: "high", assigneeAgentId: qaId, responsibleUserId: "responsible-user" },
    ]);
    // The engineer may name QA because QA holds a sibling task; an agent outside the family may not be named.
    const engineerTask = { id: engineerTaskId, parentId };
    expect(await isFamilyTaskAssignee(db, { companyId, issue: engineerTask, agentId: qaId })).toBe(true);
    expect(await isFamilyTaskAssignee(db, { companyId, issue: engineerTask, agentId: randomUUID() })).toBe(false);
    expect(await isFamilyTaskAssignee(db, { companyId, issue: { id: parentId, parentId: null }, agentId: qaId })).toBe(false);

    // A wake that only claims the reason, without the transition's key, is still refused.
    const forged = await heartbeat.wakeup(qaId, {
      source: "automation", triggerDetail: "system", reason: "issue_unblock_requested",
      payload: { issueId: engineerTaskId, action: "x" },
      contextSnapshot: { wakeReason: "issue_unblock_requested", issueId: engineerTaskId, taskId: engineerTaskId },
    });
    await heartbeat.drainActiveRunExecutions();
    if (forged) {
      const forgedRun = await db.select({ errorCode: heartbeatRuns.errorCode }).from(heartbeatRuns).where(eq(heartbeatRuns.id, forged.id)).then((rows) => rows[0]);
      expect(forgedRun?.errorCode).toBe("issue_assignee_changed");
    }
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const wake = await heartbeat.wakeup(qaId, {
      source: "automation", triggerDetail: "system", reason: "issue_unblock_requested",
      idempotencyKey: `issue-unblock:${engineerTaskId}:${parkedAt.toISOString()}`,
      payload: { issueId: engineerTaskId, action: "Publish the review disposition on the QA task." },
      contextSnapshot: { wakeReason: "issue_unblock_requested", issueId: engineerTaskId, taskId: engineerTaskId },
    });
    expect(wake).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const run = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, wake!.id)).then((rows) => rows[0] ?? null);
    expect(run?.errorCode ?? null).toBeNull();
    expect(run?.status).toBe("succeeded");
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);

    // The owner's run acted on a request. It did not take the task: no checkout, no
    // execution lock, and the assignee and status are as the engineer left them.
    const after = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId, checkoutRunId: issues.checkoutRunId,
      executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, engineerTaskId)).then((rows) => rows[0]);
    expect(after).toEqual({ status: "blocked", assigneeAgentId: engineerId, checkoutRunId: null, executionRunId: null });
    const context = (await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, wake!.id)).then((rows) => rows[0]))?.contextSnapshot as Record<string, unknown>;
    expect(Object.entries(context).filter(([key, value]) => /checkout/i.test(key) && value === true)).toEqual([]);
    // Nor can it check the task out for itself afterwards.
    await expect(issueService(db).checkout(engineerTaskId, qaId, ["blocked", "todo", "in_progress"], wake!.id)).rejects.toMatchObject({ status: 409 });
  });

  it("does not wake a waiter held by the agent that parked the blocker, or one that is finished", async () => {
    const companyId = randomUUID(), engineerId = randomUUID(), qaId = randomUUID();
    const blockerId = randomUUID(), ownWaiterId = randomUUID(), doneWaiterId = randomUUID(), backlogWaiterId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Parked blocker scope", issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values([engineerId, qaId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Backend Engineer" : "QA Engineer", role: index === 0 ? "engineer" : "qa", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Build the package", status: "blocked", blockedTransitionAt: new Date(), priority: "high", assigneeAgentId: engineerId },
      { id: ownWaiterId, companyId, title: "Engineer's own follow-up", status: "blocked", priority: "high", assigneeAgentId: engineerId },
      { id: doneWaiterId, companyId, title: "Finished check", status: "done", priority: "high", assigneeAgentId: qaId },
      { id: backlogWaiterId, companyId, title: "Parked by the board", status: "backlog", priority: "high", assigneeAgentId: qaId },
    ]);
    await db.insert(issueRelations).values([ownWaiterId, doneWaiterId, backlogWaiterId].map((relatedIssueId) => ({
      companyId, issueId: blockerId, relatedIssueId, type: "blocks" as const,
    })));
    expect(await listBlockerParkedWakeups(db, { companyId, blockerIssueId: blockerId })).toEqual([]);
  });

  it("resumes normal work once after a child completes during the parent's restricted triage turn", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), blockerId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Triage handoff", issuePrefix: "TH", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coordinator", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Child", status: "in_progress", priority: "medium" },
      { id: issueId, companyId, title: "Parent", status: "blocked", priority: "medium", assigneeAgentId: agentId, responsibleUserId: "responsible-user" },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: issueId, type: "blocks" });
    const commentId = randomUUID();
    await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorType: "user", authorUserId: "responsible-user", body: "Triage the pending child." });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await gate;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Triage finished", provider: "test", model: "test-model" };
    });
    const triage = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", reason: "issue_commented",
      payload: { issueId, commentId }, contextSnapshot: { issueId, wakeReason: "issue_commented" } });
    try {
      expect(triage).not.toBeNull();
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 10_000)).toBe(true);
      await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, blockerId));
      const request = { source: "automation" as const, triggerDetail: "system" as const, reason: "issue_children_completed",
        idempotencyKey: `child-terminal:${issueId}:${blockerId}`, payload: { issueId, completedChildIssueId: blockerId },
        contextSnapshot: { issueId, wakeReason: "issue_children_completed", completedChildIssueId: blockerId } };
      await heartbeat.wakeup(agentId, request);
      await heartbeat.wakeup(agentId, request);
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
      const deferred = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, request.idempotencyKey));
      expect(deferred).toHaveLength(1);
      expect(deferred[0]!.status).toBe("deferred_issue_execution");
      release();
      expect(await waitForCondition(async () => {
        const runs = await db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`);
        return runs.length === 2 && runs.every(r => r.status === "succeeded");
      }, 15_000)).toBe(true);
      const runs = await db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`);
      expect(runs.find(r => r.id === triage!.id)?.contextSnapshot).toMatchObject({ dependencyBlockedInteraction: true });
      const resumed = runs.find(r => r.id !== triage!.id)!;
      expect(resumed.contextSnapshot?.dependencyBlockedInteraction).not.toBe(true);
      expect(resumed.contextSnapshot?.completedChildIssueId).toBe(blockerId);
      await heartbeat.wakeup(agentId, request);
      expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, request.idempotencyKey))).toHaveLength(1);
    } finally { release(); }
  });

  it("admits an issue_blocker_stalled wake while a blocker is unresolved", async () => {
    // The waiter's blocker stalled on a board-owned recovery action. Parking
    // this wake until the blocker resolves would hide the stall again.
    const companyId = randomUUID();
    const agentId = randomUUID();
    const blockerId = randomUUID();
    const dependentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "CodexCoder", role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    await db.insert(issues).values([
      { id: blockerId, companyId, title: "Stalled blocker", status: "blocked", priority: "high", responsibleUserId: "responsible-user" },
      { id: dependentId, companyId, title: "Waiting dependent", status: "blocked", priority: "medium", assigneeAgentId: agentId,
        responsibleUserId: "responsible-user" },
    ]);
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: dependentId, type: "blocks" });
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: blockerId, kind: "run_recovery",
      status: "resolved", outcome: "blocked", ownerType: "board", cause: "native_session_retry_exhausted",
      fingerprint: "stall", nextAction: "Retry", resolvedAt: new Date() }).returning();
    const stallWake = (requestedByActorType: "system" | "agent") => heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blocker_stalled",
      payload: { issueId: dependentId, stalledIssueId: blockerId },
      idempotencyKey: `issue_blocker_stalled:${dependentId}:${blockerId}:${action.id}:${requestedByActorType}`,
      requestedByActorType,
      requestedByActorId: requestedByActorType === "system" ? "issue-blocker-stall" : agentId,
      contextSnapshot: { issueId: dependentId, wakeReason: "issue_blocker_stalled",
        blockerStall: { stalledIssueId: blockerId, relation: "blocker", recoveryAction: { id: action.id } } },
    });

    // The reason string alone is not trusted: an agent cannot use it to skip the blocker gate.
    expect(await stallWake("agent")).toBeNull();

    const stalledWake = await stallWake("system");
    expect(stalledWake).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [run] = await db.select({ status: heartbeatRuns.status, contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, stalledWake!.id));
    expect(run?.status).toBe("succeeded");
    expect(run?.contextSnapshot).toMatchObject({ dependencyBlockedInteraction: true, unresolvedBlockerIssueIds: [blockerId] });

    // A resource wait replaces the run with a server-created retry that keeps
    // the stall context but not the wake reason. The retry gate still admits it.
    const retryGate = async (contextSnapshot: Record<string, unknown>) => {
      const [retry] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "automation",
        status: "scheduled_retry", scheduledRetryAt: new Date(), scheduledRetryReason: "transient_failure",
        retryOfRunId: stalledWake!.id, contextSnapshot }).returning();
      return createPostgresRunDispatchAdapter(db).evaluateScheduledRetryGate({ companyId, runId: retry.id,
        retryReasonOverride: "transient_failure", now: new Date() });
    };
    const replacement: Record<string, unknown> = { ...(run!.contextSnapshot as Record<string, unknown>),
      wakeReason: "bounded_transient_heartbeat_retry", retryReason: "transient_failure", retryOfRunId: stalledWake!.id };
    expect(await retryGate(replacement)).toMatchObject({ allowed: true });
    const { blockerStall: _stall, ...withoutStall } = replacement;
    expect(await retryGate(withoutStall)).toMatchObject({ allowed: false, errorCode: "issue_dependencies_blocked" });
    // Once the stall's action is no longer current, the retry waits for the blocker like any other.
    await db.update(issueRecoveryActions).set({ outcome: "restored" }).where(eq(issueRecoveryActions.id, action.id));
    expect(await retryGate(replacement)).toMatchObject({ allowed: false, errorCode: "issue_dependencies_blocked" });
  });

  it.each(["issue_blockers_resolved", "issue_children_completed"])("defers %s behind running dependency triage without duplicate wakes", async (reason) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const blockerId = randomUUID();
    const blockedIssueId = randomUUID();
    const activeRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: "issue_commented",
        dependencyBlockedInteraction: true,
      },
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Completed prerequisite",
        status: "done",
        priority: "medium",
      },
      {
        id: blockedIssueId,
        companyId,
        title: "Blocked dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: agentId,
        executionRunId: activeRunId,
        executionLockedAt: new Date(),
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });
    runningProcesses.set(activeRunId, {
      child: {} as import("node:child_process").ChildProcess,
      graceSec: 1,
      processGroupId: null,
    });

    const idempotencyKey = `${reason}:${blockedIssueId}:${blockerId}`;
    const request = {
      source: "automation" as const,
      triggerDetail: "system" as const,
      reason,
      payload: {
        issueId: blockedIssueId,
        resolvedBlockerIssueId: blockerId,
      },
      idempotencyKey,
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: reason,
        completedChildIssueId: blockerId,
        resolvedBlockerIssueId: blockerId,
      },
    };
    expect(await heartbeat.wakeup(agentId, request)).toBeNull();
    expect(await heartbeat.wakeup(agentId, request)).toBeNull();

    const wakeRequests = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
        runId: agentWakeupRequests.runId,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, idempotencyKey));

    expect(wakeRequests).toEqual([
      expect.objectContaining({
        status: "deferred_issue_execution",
        reason: "issue_execution_deferred",
        idempotencyKey,
        runId: null,
      }),
    ]);

    runningProcesses.delete(activeRunId);
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, activeRunId));
  });

  it("honors maxConcurrentRuns 1 by leaving a second assignment wake queued", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const firstIssueId = randomUUID();
    const secondIssueId = randomUUID();
    let finishFirstRun!: () => void;
    const firstRunFinished = new Promise<void>((resolve) => {
      finishFirstRun = resolve;
    });

    mockAdapterExecute.mockImplementationOnce(async () => {
      await firstRunFinished;
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "First assignment run completed.",
        provider: "test",
        model: "test-model",
      };
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: firstIssueId,
        companyId,
        title: "First assignment",
        status: "todo",
        priority: "high",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      {
        id: secondIssueId,
        companyId,
        title: "Second assignment",
        status: "todo",
        priority: "high",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
    ]);

    try {
      const firstWake = await heartbeat.wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: firstIssueId },
        contextSnapshot: { issueId: firstIssueId, wakeReason: "issue_assigned" },
      });
      expect(firstWake).not.toBeNull();
      await db.insert(issueComments).values({
        companyId,
        issueId: firstIssueId,
        authorAgentId: agentId,
        authorType: "agent",
        createdByRunId: firstWake!.id,
        body: "First assignment run completed.",
      });

      const firstRunStarted = await waitForCondition(async () => {
        const run = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, firstWake!.id))
          .then((rows) => rows[0] ?? null);
        return run?.status === "running";
      });
      expect(firstRunStarted).toBe(true);
      const firstAdapterStarted = await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 30_000);
      expect(firstAdapterStarted).toBe(true);

      const secondWake = await heartbeat.wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: secondIssueId },
        contextSnapshot: { issueId: secondIssueId, wakeReason: "issue_assigned" },
      });
      expect(secondWake).not.toBeNull();
      await db.insert(issueComments).values({
        companyId,
        issueId: secondIssueId,
        authorAgentId: agentId,
        authorType: "agent",
        createdByRunId: secondWake!.id,
        body: "Second assignment run completed.",
      });

      const secondRunWhileFirstRunning = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, secondWake!.id))
        .then((rows) => rows[0] ?? null);
      expect(secondRunWhileFirstRunning?.status).toBe("queued");
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);

      finishFirstRun();

      const firstRunSucceeded = await waitForCondition(async () => {
        const run = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, firstWake!.id))
          .then((rows) => rows[0] ?? null);
        return run?.status === "succeeded";
      });
      expect(firstRunSucceeded).toBe(true);

      const secondRunSucceeded = await waitForCondition(async () => {
        const run = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, secondWake!.id))
          .then((rows) => rows[0] ?? null);
        return run?.status === "succeeded";
      }, 10_000);
      expect(secondRunSucceeded).toBe(true);
      expect(mockAdapterExecute.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      finishFirstRun();
    }
  }, 40_000);

  it("cancels stale queued runs when issue blockers are still unresolved", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const blockerId = randomUUID();
    const blockedIssueId = randomUUID();
    const readyIssueId = randomUUID();
    const blockedWakeupRequestId = randomUUID();
    const readyWakeupRequestId = randomUUID();
    const blockedRunId = randomUUID();
    const readyRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "QAChecker",
      role: "qa",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 2,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Security review",
        status: "blocked",
        priority: "high",
        responsibleUserId: "responsible-user",
      },
      {
        id: blockedIssueId,
        companyId,
        title: "QA validation",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      {
        id: readyIssueId,
        companyId,
        title: "Ready QA task",
        status: "todo",
        priority: "low",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });
    await db.insert(agentWakeupRequests).values([
      {
        id: blockedWakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "transient_failure_retry",
        payload: { issueId: blockedIssueId },
        status: "queued",
      },
      {
        id: readyWakeupRequestId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: readyIssueId },
        status: "queued",
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: blockedRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: blockedWakeupRequestId,
        contextSnapshot: {
          issueId: blockedIssueId,
          wakeReason: "transient_failure_retry",
        },
      },
      {
        id: readyRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: readyWakeupRequestId,
        contextSnapshot: {
          issueId: readyIssueId,
          wakeReason: "issue_assigned",
        },
      },
    ]);
    await db
      .update(agentWakeupRequests)
      .set({ runId: blockedRunId })
      .where(eq(agentWakeupRequests.id, blockedWakeupRequestId));
    await db
      .update(agentWakeupRequests)
      .set({ runId: readyRunId })
      .where(eq(agentWakeupRequests.id, readyWakeupRequestId));
    await db.insert(issueComments).values({
      companyId,
      issueId: readyIssueId,
      authorAgentId: agentId,
      authorType: "agent",
      createdByRunId: readyRunId,
      body: "Ready queued run completed.",
    });
    await db
      .update(issues)
      .set({
        executionRunId: blockedRunId,
        executionAgentNameKey: "qa-checker",
        executionLockedAt: new Date(),
      })
      .where(eq(issues.id, blockedIssueId));

    mockAdapterExecute.mockImplementationOnce(async () => {
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, readyIssueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Ready queued run completed.", provider: "test", model: "test-model" };
    });
    await heartbeat.resumeQueuedRuns();

    expect(await waitForCondition(async () => {
      const [ready] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, readyRunId));
      return ready?.status === "succeeded";
    }, 30_000)).toBe(true);
    await heartbeat.drainActiveRunExecutions();

    const [blockedRun, blockedWakeup, blockedIssue, readyRun] = await Promise.all([
      db
        .select({
          status: heartbeatRuns.status,
          errorCode: heartbeatRuns.errorCode,
          finishedAt: heartbeatRuns.finishedAt,
          resultJson: heartbeatRuns.resultJson,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, blockedRunId))
        .then((rows) => rows[0] ?? null),
      db
        .select({
          status: agentWakeupRequests.status,
          error: agentWakeupRequests.error,
        })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, blockedWakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db
        .select({
          executionRunId: issues.executionRunId,
          executionAgentNameKey: issues.executionAgentNameKey,
          executionLockedAt: issues.executionLockedAt,
        })
        .from(issues)
        .where(eq(issues.id, blockedIssueId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, readyRunId))
        .then((rows) => rows[0] ?? null),
    ]);

    expect(blockedRun?.status).toBe("cancelled");
    expect(blockedRun?.errorCode).toBe("issue_dependencies_blocked");
    expect(blockedRun?.finishedAt).toBeTruthy();
    expect(blockedRun?.resultJson).toMatchObject({ stopReason: "issue_dependencies_blocked" });
    expect(blockedRun?.resultJson).toMatchObject({ cancellation: { source: "control_plane", expected: true } });
    const [waitingIssue] = await db.select().from(issues).where(eq(issues.id, blockedIssueId));
    expect(await taskInterruptionPresentation(db, waitingIssue!)).toMatchObject({ state: "resolved", canRetry: false });
    await db.update(heartbeatRuns).set({ resultJson: { ...blockedRun!.resultJson, timeoutFired: true } })
      .where(eq(heartbeatRuns.id, blockedRunId));
    expect(await taskInterruptionPresentation(db, waitingIssue!)).toMatchObject({ state: "failed", canRetry: true });
    await db.update(heartbeatRuns).set({ resultJson: blockedRun!.resultJson }).where(eq(heartbeatRuns.id, blockedRunId));
    expect(blockedWakeup?.status).toBe("skipped");
    expect(blockedWakeup?.error).toContain("dependencies are still blocked");
    expect(blockedIssue).toMatchObject({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
    expect(readyRun?.status).toBe("succeeded");
    expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
  }, 40_000);

  it("suppresses normal wakeups while allowing comment interaction wakes under a pause hold", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const rootIssueId = randomUUID();
    const issueChain = Array.from({ length: 17 }, () => randomUUID());
    const deepDescendantIssueId = issueChain.at(-1)!;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SecurityEngineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: rootIssueId,
        companyId,
        title: "Paused root",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      ...issueChain.map((issueId, index) => ({
        id: issueId,
        companyId,
        parentId: index === 0 ? rootIssueId : issueChain[index - 1],
        title: `Paused desc ${index + 1}`,
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      })),
    ]);
    const [hold] = await db
      .insert(issueTreeHolds)
      .values({
        companyId,
        rootIssueId,
        mode: "pause",
        status: "active",
        reason: "security test hold",
        releasePolicy: { strategy: "manual" },
      })
      .returning();

    const blockedWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: { issueId: deepDescendantIssueId },
      contextSnapshot: { issueId: deepDescendantIssueId, wakeReason: "issue_blockers_resolved" },
    });

    expect(blockedWake).toBeNull();
    const skippedWake = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
      })
      .from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.payload} ->> 'issueId' = ${deepDescendantIssueId}`)
      .then((rows) => rows[0] ?? null);
    expect(skippedWake).toMatchObject({ status: "skipped", reason: "issue_tree_hold_active" });

    const childCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: childCommentId,
      companyId,
      issueId: deepDescendantIssueId,
      authorUserId: "board-user",
      body: "Please respond while this hold is active.",
    });

    const forgedChildCommentWake = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId: deepDescendantIssueId, commentId: childCommentId },
      requestedByActorType: "agent",
      requestedByActorId: agentId,
    });
    expect(forgedChildCommentWake).toBeNull();

    const childCommentWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: deepDescendantIssueId, commentId: childCommentId },
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      contextSnapshot: {
        issueId: deepDescendantIssueId,
        commentId: childCommentId,
        wakeCommentId: childCommentId,
        wakeReason: "issue_commented",
        source: "issue.comment",
      },
    });

    expect(childCommentWake).not.toBeNull();
    const childRun = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, childCommentWake!.id))
      .then((rows) => rows[0] ?? null);
    expect(childRun?.contextSnapshot).toMatchObject({
      treeHoldInteraction: true,
      activeTreeHold: {
        holdId: hold.id,
        rootIssueId,
        mode: "pause",
        interaction: true,
      },
    });
  });

  it("allows comment interaction wakes when a legacy hold has a full_pause note", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const rootIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SecurityEngineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: rootIssueId,
      companyId,
      title: "Paused root",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
    });
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId,
      mode: "pause",
      status: "active",
      reason: "full pause",
      releasePolicy: { strategy: "manual", note: "full_pause" },
    });

    const rootCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: rootCommentId,
      companyId,
      issueId: rootIssueId,
      authorUserId: "board-user",
      body: "Please respond while this hold is active.",
    });

    const rootCommentWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: rootIssueId, commentId: rootCommentId },
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      contextSnapshot: {
        issueId: rootIssueId,
        commentId: rootCommentId,
        wakeCommentId: rootCommentId,
        wakeReason: "issue_commented",
        source: "issue.comment",
      },
    });

    expect(rootCommentWake).not.toBeNull();
    const rootRun = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, rootCommentWake!.id))
      .then((rows) => rows[0] ?? null);
    expect(rootRun?.contextSnapshot).toMatchObject({
      treeHoldInteraction: true,
      activeTreeHold: {
        rootIssueId,
        mode: "pause",
        interaction: true,
      },
    });
  });
});
