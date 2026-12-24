import { updateIssueSchema } from "@paperclipai/shared";
import { saveUnstartedExecutionStageReceipt } from "../services/recovery/unstarted-execution-stage.js";
import * as adapterRegistry from "../adapters/index.js";
import * as runControl from "../services/heartbeat/run-control.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { createServer } from "node:http";
import { conflict, HttpError } from "../errors.js";
import { setImmediate as immediate } from "node:timers/promises";
import { setTimeout as realTimeout } from "node:timers";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { budgetService, flushBudgetEvaluationWork } from "../services/budgets.js";
import { configureAgentLifecycle, createAgentLifecycle } from "../services/agent-lifecycle.js";
import { accessService } from "../services/access.js";
import { PersistedExecutionWaitRefusal, writeDeferredExecutionWait } from "../services/deferred-execution-wait.js";
import { createQueuedCommentIssueLockWriter } from "../modules/wake-queue/adapters/queued-comment-postgres.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, resourceLifecycleEvents, authUsers, chatActions, environmentLeases, nativeRunFinalizations, chatEndpoints, toolApplications, toolConnections, companies, companyMemberships, costEvents, createDb, projects, reconcileDatabaseWork, heartbeatRuns, issueComments, issueRelations, issues } from "@paperclipai/db";
import { notifyDeferredExecutionEligibility, notifyDeferredExecutionWork, notifyDeferredWakesForIssue, notifyNativeStatusWakeWork, notifyTaskRetrySettlement } from "../services/deferred-execution-notifications.js";
import { registerDeferredReceiptWork } from "../services/heartbeat/deferred-receipt-work.js";
import { heartbeatService, startTaskDrain, stopTaskDrain } from "../services/heartbeat.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { issueService } from "../services/issues.js";
import { environmentService } from "../services/environments.js";
import { idleWorkSnapshot } from "../services/task-admission.js";
import { setupDeferredReceiptSuite, waitForReal } from "./helpers/deferred-execution-receipt-harness.js";

vi.setConfig({ testTimeout: 90_000 });

describe("waitForReal", () => {
  const later = (ms: number) => new Promise(resolve => realTimeout(resolve, ms));
  it("resolves an attempt that passes after its deadline", async () => {
    await expect(waitForReal(() => later(60), { timeout: 10 })).resolves.toBeUndefined();
  });
  it("rejects with the error of an attempt that fails after its deadline", async () => {
    const failure = new Error("still missing");
    await expect(waitForReal(async () => { await later(60); throw failure; }, { timeout: 10 })).rejects.toBe(failure);
  });
  it("stops retrying a failing assertion at its deadline", async () => {
    let attempts = 0;
    await expect(waitForReal(() => { attempts++; throw new Error("absent"); }, { timeout: 120 })).rejects.toThrow("absent");
    const settled = attempts;
    await later(150);
    expect(settled).toBeGreaterThan(1);
    expect(attempts).toBe(settled);
  });
});
describe("deferred receipt durable dispatch", () => {
  const ctx = setupDeferredReceiptSuite();
  const { errors, errorTimes, statements, passes, extraStops, createCoordinator, fixture, quiet, finish, blockedRetry } = ctx;
  async function stageReceiptFixture(type: "review" | "approval") {
    const f = await fixture(), stageId = randomUUID();
    await ctx.db.update(heartbeatRuns).set({ status: "cancelled", startedAt: null,
      errorCode: "issue_assignee_changed", resultJson: { stopReason: "issue_assignee_changed" },
      contextSnapshot: { issueId: f.issue.id, wakeReason: "issue_assigned" } }).where(eq(heartbeatRuns.id, f.source.id));
    await ctx.db.update(issues).set({ status: "in_review", executionRunId: null, checkoutRunId: null,
      executionPolicy: { mode: "normal", stages: [{ id: stageId, type,
        participants: [{ id: randomUUID(), type: "agent", agentId: f.agent.id, userId: null }], approvalsNeeded: 1 }], commentRequired: true },
      executionState: { status: "pending", currentStageId: stageId, currentStageType: type,
        currentStageIndex: 0, currentParticipant: { type: "agent", agentId: f.agent.id, userId: null },
        returnAssignee: null, completedStageIds: [], changesRequestedCount: 0,
        // R-1: the stage reviews a bound candidate.
        candidate: { generation: 1, kind: "git_commit", sha: "1".repeat(40), repositoryId: "github.com/acme/app", documentRevisionId: null,
          verification: "declared", captureRef: null, setByAgentId: null, setByUserId: null, setByRunId: null, setAt: "2026-12-01T00:00:00.000Z" },
        stageCoverage: {}, lastDecisionId: null, lastDecisionOutcome: null, monitor: null, reviewRequest: null },
    }).where(eq(issues.id, f.issue.id));
    const payload = (id: string) => ({ issueId: f.issue.id, executionStage: { stageId: id, stageType: type,
      wakeRole: type === "review" ? "reviewer" : "approver", currentParticipant: { type: "agent", agentId: f.agent.id, userId: null },
      returnAssignee: null, allowedActions: ["approve", "request_changes"], lastDecisionOutcome: null, reviewRequest: null },
      _paperclipWakeContext: { issueId: f.issue.id, wakeSource: "assignment",
        wakeReason: type === "review" ? "execution_review_requested" : "execution_approval_requested" } });
    const [current, obsolete] = await ctx.db.insert(agentWakeupRequests).values([stageId, randomUUID()].map(id => ({
      companyId: f.companyId, agentId: f.agent.id, source: "assignment", status: "deferred_issue_execution",
      reason: "issue_execution_deferred", payload: payload(id),
    }))).returning();
    return { f, stageId, current, obsolete, payload };
  }
  async function oldPauseCancellation(f: Awaited<ReturnType<typeof fixture>>, current: typeof agentWakeupRequests.$inferSelect,
    others: string[] = []) {
    await ctx.db.insert(resourceLifecycleEvents).values({ companyId: f.companyId, resourceType: "agent", resourceId: f.agent.id,
      action: "pause", createdAt: current.createdAt });
    // Use the database clock: this suite deliberately fakes Date independently
    // of PostgreSQL. The saved historical receipt must have a valid interval.
    await ctx.db.update(agentWakeupRequests).set({ status: "cancelled", error: "Agent lifecycle stop requested", finishedAt: sql`now()` })
      .where(inArray(agentWakeupRequests.id, [current.id, ...others]));
    const [saved] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id));
    expect(saved.finishedAt!.getTime()).toBeGreaterThanOrEqual(saved.createdAt.getTime());
  }
  function approveStageWithFakeProvider(f: Awaited<ReturnType<typeof fixture>>) {
    const adapter = adapterRegistry.getServerAdapter("process");
    const execute = vi.fn(async (runCtx: Parameters<typeof adapter.execute>[0]) => {
      const [issue] = await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id));
      const transition = applyIssueExecutionPolicyTransition({ issue, policy: normalizeIssueExecutionPolicy(issue.executionPolicy),
        requestedStatus: "done", requestedAssigneePatch: {}, actor: { agentId: f.agent.id }, reviewedCandidate: { sha: "1".repeat(40) }, commentBody: "Accept frozen fixture" });
      expect(transition.decision?.outcome).toBe("approved");
      await issueService(ctx.db).update(issue.id, { status: "done", ...transition.patch,
        actorAgentId: f.agent.id, actorRunId: runCtx.runId, companyGuard: f.companyId });
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Frozen fixture accepted", provider: "test", model: "test-model" };
    });
    vi.spyOn(adapterRegistry, "getServerAdapter").mockReturnValue({ ...adapter, execute });
    return execute;
  }
  it.each(["review", "approval"] as const)("reconstructs a current %s receipt, retries delivery failure and becomes quiet", async type => {
    const { f, current, obsolete, payload } = await stageReceiptFixture(type);
    const checked: string[] = [];
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, {
      resume: async scope => {
        checked.push(scope.requestId!);
        if (checked.length === 1) throw new Error("Transient fixture receipt delivery failure");
        await ctx.db.update(agentWakeupRequests).set({ status: "coalesced" }).where(eq(agentWakeupRequests.id, scope.requestId!));
      },
      settleTaskChat: async () => {}, createNativeBatch: () => async () => {}, schedulingSuppressed: async () => false,
    }, () => !ctx.drain).ready;
    await waitForReal(() => expect(errors).toHaveLength(1));
    expect(checked).toEqual([current.id]);
    expect(String(errors[0])).toContain("could not settle");
    errors.splice(0); // This injected failure was asserted; later failures remain errors.
    await vi.advanceTimersByTimeAsync(Math.max(1, ctx.coordinator.nextWakeAt()! - Date.now()));
    await waitForReal(async () => expect((await ctx.db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, current.id)))[0].status).toBe("coalesced"));
    expect(checked).toEqual([current.id, current.id]);
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, obsolete.id)))[0])
      .toMatchObject({ status: "deferred_issue_execution", runId: null, payload: obsolete.payload });
    await quiet();
    expect(checked).toEqual([current.id, current.id]);
  });

  it.each(["review", "approval"] as const)("reconstructs an old pause-cancelled unstarted %s through native recovery exactly once", async type => {
    const { f, current, obsolete, stageId } = await stageReceiptFixture(type);
    // A finished worker precedes the first reviewer turn. Keep the real
    // release predecessor; only the current participant has never invoked.
    const [worker] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Previous worker", adapterType: "process" }).returning();
    await ctx.db.update(heartbeatRuns).set({ agentId: worker.id }).where(eq(heartbeatRuns.id, f.source.id));
    await ctx.db.update(issues).set({ description: "Frozen plan and accepted candidate remain attached" }).where(eq(issues.id, f.issue.id));
    await oldPauseCancellation(f, current, [obsolete.id]);
    const original = (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0];
    const execute = approveStageWithFakeProvider(f);
    const outcomes = await Promise.all([ctx.heartbeat.reconcileStrandedAssignedIssues({ issueId: f.issue.id }),
      ctx.heartbeat.reconcileStrandedAssignedIssues({ issueId: f.issue.id })]);
    expect(outcomes.reduce((n, o) => n + o.reviewParticipantRequeued, 0)).toBe(1);
    const [saved] = await ctx.db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.idempotencyKey} like 'execution-stage-resume:%'`);
    expect(saved).toMatchObject({ status: "deferred_issue_execution", runId: null,
      payload: { recoveredUnstartedReceiptId: current.id, executionStage: { stageId } } });
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await waitForReal(() => expect(execute).toHaveBeenCalledTimes(1), { timeout: 40_000 });
    const read = async () => (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, saved.id)))[0];
    await ctx.heartbeat.waitForRunExecutionDrain((await read()).runId!, { timeoutMs: 30_000 });
    await quiet();
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0]).toEqual(original);
    const [task] = await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(task).toMatchObject({ description: "Frozen plan and accepted candidate remain attached",
      executionState: { status: "completed", completedStageIds: [stageId] } });
    expect(await saveUnstartedExecutionStageReceipt(ctx.db, { companyId: f.companyId, issueId: f.issue.id, agentId: f.agent.id })).toBeNull();
  });
  it("automatically restores an old unstarted approval on shared-worker startup and stays quiet", async () => {
    const { f, current, obsolete, stageId } = await stageReceiptFixture("approval");
    const [worker] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Completed predecessor", adapterType: "process" }).returning();
    await ctx.db.update(heartbeatRuns).set({ agentId: worker.id }).where(eq(heartbeatRuns.id, f.source.id));
    await oldPauseCancellation(f, current, [obsolete.id]);
    const execute = approveStageWithFakeProvider(f);
    await ctx.heartbeat.registerIssueStateRecoveryWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await waitForReal(() => expect(execute).toHaveBeenCalledTimes(1), { timeout: 40_000 });
    const [saved] = await ctx.db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.idempotencyKey} like 'execution-stage-resume:%'`);
    expect(saved.payload).toMatchObject({ recoveredUnstartedReceiptId: current.id, executionStage: { stageId } });
    await ctx.heartbeat.waitForRunExecutionDrain(saved.runId!, { timeoutMs: 30_000 });
    await quiet();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await ctx.db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.idempotencyKey} like 'execution-stage-resume:%'`)).toHaveLength(1);
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0]).toMatchObject({ status: "cancelled", runId: null });
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].executionState)
      .toMatchObject({ status: "completed", completedStageIds: [stageId] });
  });
  it("leaves the reconstruction key unused under an ancestor tree hold and recovers after release", async () => {
    const { f, current } = await stageReceiptFixture("approval");
    const [parent] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Held parent", status: "todo" }).returning();
    await ctx.db.update(issues).set({ parentId: parent.id }).where(eq(issues.id, f.issue.id));
    await oldPauseCancellation(f, current);
    const tree = issueTreeControlService(ctx.db), actor = { actorType: "user" as const, actorId: f.actorId, userId: f.actorId };
    const { hold } = await tree.createHold(f.companyId, parent.id, { mode: "pause", actor });
    const before = await ctx.db.select().from(agentWakeupRequests);
    expect(await saveUnstartedExecutionStageReceipt(ctx.db, { companyId: f.companyId, issueId: f.issue.id, agentId: f.agent.id })).toBeNull();
    expect(await ctx.db.select().from(agentWakeupRequests)).toEqual(before);
    await tree.releaseHold(f.companyId, parent.id, hold.id, { actor });
    expect(await saveUnstartedExecutionStageReceipt(ctx.db, { companyId: f.companyId, issueId: f.issue.id, agentId: f.agent.id })).toEqual(expect.any(String));
    expect(await ctx.db.select().from(agentWakeupRequests).where(sql`${agentWakeupRequests.idempotencyKey} like 'execution-stage-resume:%'`)).toHaveLength(1);
  });
  it("removing coordinator blockers persists the accepted PATCH fields and emits one native continuation", async () => {
    const f = await fixture(), service = issueService(ctx.db);
    await ctx.db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, f.source.id));
    const [waiting, done] = await ctx.db.insert(issues).values([
      { companyId: f.companyId, title: "Worker acceptance remains pending", status: "blocked", assigneeUserId: f.actorId },
      { companyId: f.companyId, title: "CTO decision completed", status: "done" },
    ]).returning();
    await service.update(f.issue.id, { status: "blocked", description: "Original frozen plan", blockedByIssueIds: [waiting.id, done.id],
      unblockDescriptor: { owner: { agentId: f.agent.id }, action: "Wait for decision before admitting existing worker" },
      actorUserId: f.actorId, companyGuard: f.companyId });
    const parsed = updateIssueSchema.parse({ blockedByIssueIds: [done.id],
      unblockDescriptor: { owner: { agentId: f.agent.id }, action: "Read accepted decision and admit existing worker once" } });
    expect(parsed.unblockDescriptor?.action).toBe("Read accepted decision and admit existing worker once");
    const adapter = adapterRegistry.getServerAdapter("process"), runs: string[] = [];
    const execute = vi.fn(async (runCtx: Parameters<typeof adapter.execute>[0]) => {
      runs.push(runCtx.runId);
      expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0])
        .toMatchObject({ description: "Original frozen plan", unblockDescriptor: parsed.unblockDescriptor });
      await service.update(f.issue.id, { status: "done",
        actorAgentId: f.agent.id, actorRunId: runCtx.runId, companyGuard: f.companyId });
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Decision consumed; bounded coordination completed" };
    });
    vi.spyOn(adapterRegistry, "getServerAdapter").mockReturnValue({ ...adapter, execute });
    await ctx.heartbeat.registerIssueStateRecoveryWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    // Keep the clock on wall time while the native dependency workers finish
    // their first pass; advancing it here would expire real PostgreSQL leases.
    await waitForReal(async () => {
      await Promise.allSettled([...passes]);
      expect(passes.size).toBe(0); expect(idleWorkSnapshot().active).toBe(0);
    }, { timeout: 15_000 });
    expect(execute).not.toHaveBeenCalled();
    // The real service's relation update is the producer; no manual wake,
    // recovery call or queue sweep occurs after it.
    await service.update(f.issue.id, { blockedByIssueIds: parsed.blockedByIssueIds, unblockDescriptor: parsed.unblockDescriptor,
      actorUserId: f.actorId, companyGuard: f.companyId });
    await waitForReal(() => expect(execute).toHaveBeenCalledTimes(1), { timeout: 40_000 });
    await ctx.heartbeat.waitForRunExecutionDrain(runs[0], { timeoutMs: 30_000 });
    await quiet();
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await ctx.db.select().from(issues).where(eq(issues.id, waiting.id)))[0].status).toBe("blocked");
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0])
      .toMatchObject({ status: "done", description: "Original frozen plan" });
  });
  it.each(["operator_stop", "stale_stage", "wrong_company", "paused_agent", "closed_task", "invoked", "completed_receipt", "repair_already_cancelled", "later_operator_stop", "later_failed_receipt", "invoked_context_only", "invoked_native_only", "missing_pause_marker", "terminated_marker", "cascade_terminated", "invalid_reporting_chain"])(
    "does not reconstruct an old cancelled stage when %s", async kind => {
      const { f, current, stageId } = await stageReceiptFixture("approval");
      await oldPauseCancellation(f, current);
      if (kind === "operator_stop") await ctx.db.update(agentWakeupRequests).set({ error: "Cancelled by operator" }).where(eq(agentWakeupRequests.id, current.id));
      if (kind === "stale_stage") await ctx.db.update(issues).set({ executionState: { ...((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].executionState!), currentStageId: randomUUID() } }).where(eq(issues.id, f.issue.id));
      if (kind === "paused_agent") await ctx.db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"] }).where(eq(agents.id, f.agent.id));
      if (kind === "closed_task") await ctx.db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issue.id));
      if (kind === "invoked") await ctx.db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id, issueId: f.issue.id, status: "failed", responsibleUserId: f.actorId });
      if (["completed_receipt", "repair_already_cancelled"].includes(kind)) await ctx.db.insert(agentWakeupRequests).values({
        companyId: f.companyId, agentId: f.agent.id, source: "assignment", payload: current.payload,
        status: kind === "completed_receipt" ? "completed" : "cancelled",
        idempotencyKey: kind === "repair_already_cancelled" ? `execution-stage-resume:${f.issue.id}:${stageId}:${f.agent.id}` : null,
      });
      if (["later_operator_stop", "later_failed_receipt"].includes(kind)) await ctx.db.insert(agentWakeupRequests).values({
        companyId: f.companyId, agentId: f.agent.id, source: "assignment", payload: current.payload,
        status: kind === "later_operator_stop" ? "cancelled" : "failed", error: "Cancelled by operator", finishedAt: new Date(),
      });
      if (["invoked_context_only", "invoked_native_only"].includes(kind)) await ctx.db.insert(heartbeatRuns).values({
        companyId: f.companyId, agentId: f.agent.id, status: "failed", issueId: null, responsibleUserId: f.actorId,
        ...(kind === "invoked_context_only" ? { contextSnapshot: { issueId: f.issue.id } } : { nativeIssueId: f.issue.id }),
      });
      if (kind === "missing_pause_marker") await ctx.db.delete(resourceLifecycleEvents).where(eq(resourceLifecycleEvents.companyId, f.companyId));
      if (["terminated_marker", "cascade_terminated"].includes(kind)) await ctx.db.insert(resourceLifecycleEvents).values({
        companyId: f.companyId, resourceType: "agent", resourceId: kind === "terminated_marker" ? f.agent.id : randomUUID(),
        action: "terminate", createdAt: current.createdAt,
      });
      if (kind === "invalid_reporting_chain") {
        const [manager] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Terminated manager", status: "terminated", lifecycleState: "terminated" }).returning();
        await ctx.db.update(agents).set({ reportsTo: manager.id }).where(eq(agents.id, f.agent.id));
      }
      // Obsolete work must not make a refused repair look like a live path.
      const before = await ctx.db.select().from(agentWakeupRequests);
      expect(await saveUnstartedExecutionStageReceipt(ctx.db, { companyId: kind === "wrong_company" ? randomUUID() : f.companyId,
        issueId: f.issue.id, agentId: f.agent.id })).toBeNull();
      expect(await ctx.db.select().from(agentWakeupRequests)).toEqual(before);
    });
  it.each(["queued", "deferred_issue_execution"])("temporary pause preserves a %s current-stage request behind another guard", async status => {
    const { f, current, obsolete } = await stageReceiptFixture("approval");
    const [worker] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Worker still settling", adapterType: "process" }).returning();
    await ctx.db.update(heartbeatRuns).set({ agentId: worker.id, status: "running", startedAt: new Date(), finishedAt: null }).where(eq(heartbeatRuns.id, f.source.id));
    await ctx.db.update(issues).set({ executionRunId: f.source.id, checkoutRunId: f.source.id }).where(eq(issues.id, f.issue.id));
    await ctx.db.update(agents).set({ status: "paused", lifecycleState: "paused", lifecycleHolds: ["manual"] }).where(eq(agents.id, f.agent.id));
    await ctx.db.update(agentWakeupRequests).set({ status, payload: { ...current.payload,
      executionWait: { reason: "physical_cleanup", trigger: "lock_released" } } }).where(eq(agentWakeupRequests.id, current.id));
    const before = (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0];
    await ctx.heartbeat.stopInvocationsForAgents([f.agent.id], "Agent lifecycle stop requested", { preservePauseDeferred: true });
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0]).toEqual(before);
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, obsolete.id)))[0].status).toBe("cancelled");
    // Hard Stop has different authority from a temporary pause.
    await ctx.heartbeat.stopInvocationsForAgents([f.agent.id], "Explicit operator Stop");
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0]).toMatchObject({ status: "cancelled", runId: null });
  });
  it("does not poll or revive a stage cancelled by an operator Stop", async () => {
    const { f, current, stageId } = await stageReceiptFixture("review"), tree = issueTreeControlService(ctx.db);
    const actor = { actorType: "user" as const, actorId: f.actorId, userId: f.actorId };
    const hold = await tree.createHold(f.companyId, f.issue.id, { mode: "pause", actor });
    expect((await ctx.db.select().from(agents).where(eq(agents.id, f.agent.id)))[0].status).toBe("idle");
    const makeControl = runControl.createHeartbeatRunControl, releases = vi.fn();
    vi.spyOn(runControl, "createHeartbeatRunControl").mockImplementation((...args) => {
      const owner = makeControl(...args);
      return { ...owner, releaseIssueExecutionAndPromote: async (...callArgs: Parameters<typeof owner.releaseIssueExecutionAndPromote>) => {
        releases(); return owner.releaseIssueExecutionAndPromote(...callArgs);
      } };
    });
    ctx.heartbeat = heartbeatService(ctx.db);
    const execute = approveStageWithFakeProvider(f);
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    const read = async () => (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0];
    await waitForReal(() => expect(releases).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    await quiet();
    expect(releases).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: "cancelled", runId: null });
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].executionState)
      .toMatchObject({ status: "pending", currentStageId: stageId, changesRequestedCount: 0 });
  });
  it("keeps a current stage behind physical cleanup without recurring SQL or release attempts", async () => {
    const { f, current } = await stageReceiptFixture("review");
    await ctx.db.insert(environmentLeases).values({ companyId: f.companyId, heartbeatRunId: f.source.id, issueId: f.issue.id,
      provider: "daytona", providerLeaseId: "stage-finalizing", status: "active", leasePolicy: "reuse_by_environment" });
    const makeControl = runControl.createHeartbeatRunControl, releases = vi.fn();
    vi.spyOn(runControl, "createHeartbeatRunControl").mockImplementation((...args) => {
      const owner = makeControl(...args);
      return { ...owner, releaseIssueExecutionAndPromote: async (...callArgs: Parameters<typeof owner.releaseIssueExecutionAndPromote>) => {
        releases(); return owner.releaseIssueExecutionAndPromote(...callArgs);
      } };
    });
    ctx.heartbeat = heartbeatService(ctx.db);
    const execute = approveStageWithFakeProvider(f);
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await waitForReal(() => expect(releases).toHaveBeenCalledTimes(1), { timeout: 15_000 });
    await quiet();
    expect(releases).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0])
      .toMatchObject({ status: "deferred_issue_execution", runId: null, payload: current.payload });
    expect((await ctx.db.select().from(agents).where(eq(agents.id, f.agent.id)))[0].status).toBe("idle");
  });
  it("delivers a saved stage on live agent resume without a restart or manual queue sweep", async () => {
    const { f, current, stageId } = await stageReceiptFixture("approval"), lifecycle = createAgentLifecycle(ctx.db);
    const lifecycleWorker = configureAgentLifecycle(ctx.db, { requiredPluginIds: async () => [],
      runHost: async () => "complete", runPlugin: async () => "complete" });
    ctx.lifecycleWorkers.add(lifecycleWorker);
    await lifecycle.pauseAgent(f.agent.id);
    // Exercise the real Stop used by company/agent pause, not a fake host ACK.
    await ctx.heartbeat.stopInvocationsForAgents([f.agent.id], "Agent lifecycle stop requested", { preservePauseDeferred: true });
    await lifecycleWorker.process(f.agent.id);
    const execute = approveStageWithFakeProvider(f);
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    const read = async () => (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, current.id)))[0];
    // Settle idle registration without advancing PostgreSQL controller leases
    // ahead of wall time before the real execution below.
    await waitForReal(async () => {
      await Promise.allSettled([...passes]);
      expect(ctx.coordinator.nextWakeAt()).toBeNull(); expect(idleWorkSnapshot().active).toBe(0);
    }, { timeout: 15_000 });
    expect(execute).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ status: "deferred_issue_execution", runId: null, payload: current.payload });
    await lifecycle.resumeAgent(f.agent.id); await lifecycleWorker.process(f.agent.id);
    await waitForReal(() => expect(execute).toHaveBeenCalledTimes(1), { timeout: 40_000 });
    await ctx.heartbeat.waitForRunExecutionDrain((await read()).runId!);
    await quiet();
    const result = await ctx.heartbeat.getRun((await read()).runId!);
    expect(execute, JSON.stringify({ status: result?.status, code: result?.errorCode, error: result?.error })).toHaveBeenCalledTimes(1);
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].executionState)
      .toMatchObject({ status: "completed", completedStageIds: [stageId], changesRequestedCount: 0 });
  });
  it("is quiet after empty reconstruction and terminal receipt history", async () => {
    const f = await fixture();
    await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", status: "completed", reason: "task_retry", payload: { issueId: f.issue.id } });
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready; await quiet();
  });
  async function strandedDependency() {
    const f = await fixture();
    await ctx.db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: f.issue.id,
      status: "succeeded", errorCode: null, contextSnapshot: { issueId: f.issue.id,
        wakeReason: "issue_commented", dependencyBlockedInteraction: true } }).where(eq(heartbeatRuns.id, f.source.id));
    await ctx.db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id,
      runId: f.source.id, phase: "committed" });
    await ctx.db.update(issues).set({ status: "blocked", executionRunId: null, checkoutRunId: null }).where(eq(issues.id, f.issue.id));
    const [blocker] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Completed review",
      status: "done", completedAt: new Date() }).returning();
    await ctx.db.insert(issueRelations).values({ companyId: f.companyId, issueId: blocker.id,
      relatedIssueId: f.issue.id, type: "blocks" });
    const [intent] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "automation", reason: "issue_blockers_resolved", status: "coalesced",
      requestedByActorType: "system", requestedByActorId: "native-status-committer",
      payload: { issueId: f.issue.id, resolvedBlockerIssueId: blocker.id },
    }).returning();
    const [receipt] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "automation", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "system", requestedByActorId: `native-status-wake-dispatch:${intent.id}`,
      payload: { issueId: f.issue.id, resolvedBlockerIssueId: blocker.id, _paperclipWakeContext: {
        issueId: f.issue.id, wakeReason: "issue_blockers_resolved", statusDecisionSource: "native_status_decision",
        nativeStatusWakeIntentId: intent.id } },
    }).returning();
    return { ...f, receipt, blocker };
  }

  it("starts a deferred children-completed wake left behind when its parent's run blocked the parent (restart chaos t06)", async () => {
    const f = await fixture();
    await ctx.db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: f.issue.id, status: "succeeded",
      errorCode: null, contextSnapshot: { issueId: f.issue.id, wakeReason: "issue_assigned" } }).where(eq(heartbeatRuns.id, f.source.id));
    await ctx.db.insert(nativeRunFinalizations).values({ companyId: f.companyId, issueId: f.issue.id, runId: f.source.id, phase: "committed" });
    await ctx.db.update(issues).set({ status: "blocked", executionRunId: null, checkoutRunId: null }).where(eq(issues.id, f.issue.id));
    const [child] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Part 1", parentId: f.issue.id,
      status: "done", completedAt: new Date() }).returning();
    const [receipt] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "automation", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "system", idempotencyKey: `issue_children_completed:${f.issue.id}`,
      payload: { issueId: f.issue.id, childIssueIds: [child.id], _paperclipWakeContext: { issueId: f.issue.id,
        taskId: f.issue.id, wakeReason: "issue_children_completed", source: "native_status_decision", childIssueIds: [child.id] } },
    }).returning();
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await waitForReal(async () => {
      await Promise.allSettled([...passes]); await ctx.heartbeat.drainActiveRunExecutions();
      const [saved] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, receipt.id));
      expect(saved.status, JSON.stringify({ errors })).toBe("completed");
      expect(saved.runId).not.toBeNull();
    }, { timeout: 15_000 });
    await finish(f.issue.id);
    const runs = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(runs.filter(run => run.contextSnapshot?.wakeReason === "issue_children_completed")).toHaveLength(1);
    await quiet();
  });

  it.each(["restart", "cleanup"] as const)("recovers a dependency wake after native audit %s into one continuation", async event => {
    const f = await strandedDependency();
    const { receipt } = f;
    const [lease] = event === "cleanup" ? await ctx.db.insert(environmentLeases).values({ companyId: f.companyId,
      heartbeatRunId: f.source.id, issueId: f.issue.id, provider: "daytona", providerLeaseId: "dependency-finalizing",
      status: "active", leasePolicy: "reuse_by_environment" }).returning() : [];
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    if (lease) {
      await waitForReal(async () => {
        await Promise.allSettled([...passes]);
        expect(ctx.coordinator.nextWakeAt()).toBeNull(); expect(idleWorkSnapshot().active).toBe(0);
      }, { timeout: 10_000 });
      expect((await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, receipt.id)))[0])
        .toMatchObject({ status: "deferred_issue_execution", runId: null });
      await environmentService(ctx.db).releaseLease(lease.id, "retained", { cleanupStatus: "success" });
    }
    await waitForReal(async () => {
      await Promise.allSettled([...passes]); await ctx.heartbeat.drainActiveRunExecutions();
      const [saved] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, receipt.id));
      const pending = saved.runId ? (await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, saved.runId)))[0] : null;
      expect(saved.status, JSON.stringify({ status: pending?.status, error: pending?.error, errors })).toBe("completed");
      expect(saved.runId).not.toBeNull();
    }, { timeout: 15_000 });
    await finish(f.issue.id);
    const runs = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    const dependencyRuns = runs.filter(run => run.contextSnapshot?.wakeReason === "issue_blockers_resolved");
    expect(dependencyRuns).toHaveLength(1);
    const [resumed] = dependencyRuns;
    expect(resumed).toMatchObject({ status: "succeeded", stdoutExcerpt: expect.stringContaining("receipt-proof"),
      contextSnapshot: { wakeReason: "issue_blockers_resolved" } });
    expect(resumed.contextSnapshot?.dependencyBlockedInteraction).not.toBe(true);
    await ctx.heartbeat.resumeQueuedRuns();
    const after = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(after.filter(run => run.contextSnapshot?.wakeReason === "issue_blockers_resolved")).toHaveLength(1);
    expect(after.find(run => run.id === f.source.id)?.status).toBe("succeeded");
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0])
      .toMatchObject({ status: "done", executionRunId: null, checkoutRunId: null });
    await quiet();
  });
  it.each(["paused", "cleanup", "cancelled"] as const)("keeps the %s gate when recovering a dependency wake", async gate => {
    const f = await strandedDependency();
    if (gate === "paused") await ctx.db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agent.id));
    if (gate === "cancelled") await ctx.db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, f.issue.id));
    if (gate === "cleanup") await ctx.db.insert(environmentLeases).values({ companyId: f.companyId,
      heartbeatRunId: f.source.id, issueId: f.issue.id, provider: "daytona", providerLeaseId: "dependency-cleanup",
      status: "active", leasePolicy: "reuse_by_environment" });
    await ctx.heartbeat.resumeQueuedRuns();
    const [saved] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.receipt.id));
    expect(saved).toMatchObject({ status: gate === "cancelled" ? "cancelled" : "deferred_issue_execution", runId: null });
    expect(await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toHaveLength(1);
  });
  it("checks unresolved blockers before a recovered dependency wake can execute", async () => {
    const f = await strandedDependency();
    await ctx.db.update(issues).set({ status: "blocked", completedAt: null }).where(eq(issues.id, f.blocker.id));
    await ctx.heartbeat.resumeQueuedRuns();
    await ctx.heartbeat.drainActiveRunExecutions();
    const [receipt] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, f.receipt.id));
    expect(receipt).toMatchObject({ status: "skipped", runId: expect.any(String) });
    const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, receipt.runId!));
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked", stdoutExcerpt: null });
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].status).toBe("blocked");
  });
  it.each([false, true])("reconsiders every saved receipt during repeated company eligibility changes (expired wait: %s)", async expiredWait => {
    const f = await fixture();
    const ids = Array.from({ length: 178 }, (_, index) => `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`);
    await ctx.db.insert(agentWakeupRequests).values(ids.map(id => ({ id, companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", status: "deferred_issue_execution",
      updatedAt: new Date(Date.now() - 60_000),
      payload: { issueId: f.issue.id, _paperclipWakeContext: { wakeCommentIds: [randomUUID()] },
        ...(expiredWait ? { executionWait: { reason: "recovery" } } : {}) },
    })));
    const checked = new Set<string>();
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, {
      resume: async scope => { checked.add(scope.requestId!); },
      settleTaskChat: async () => {}, createNativeBatch: () => async () => {}, schedulingSuppressed: async () => false,
    }, () => !ctx.drain).ready;
    for (let pass = 0; pass < 12; pass++) {
      await ctx.db.transaction(tx => notifyDeferredExecutionEligibility(tx, { companyId: f.companyId }));
      await vi.advanceTimersByTimeAsync(31_000);
      await Promise.allSettled([...passes]);
      await immediate();
    }
    expect(checked.size).toBe(ids.length);
    await quiet();
  });
  it("dispatches task Retry past a repeatedly invalidated backlog into real process output", async () => {
    const f = await fixture();
    // Hold executor capacity while queue time advances; reconstruct the saved
    // run with fresh workers at PostgreSQL time before real process execution.
    const [occupant] = await ctx.db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id,
      status: "running", startedAt: new Date() }).returning();
    await ctx.db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0,
      wakeOnDemand: true, maxConcurrentRuns: 1 } } }).where(eq(agents.id, f.agent.id));
    const [closed] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Closed task history",
      status: "done", assigneeAgentId: f.agent.id }).returning();
    await ctx.db.insert(agentWakeupRequests).values(Array.from({ length: 178 }, (_, index) => ({
      id: `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
      companyId: f.companyId, agentId: f.agent.id, source: "on_demand", status: "deferred_issue_execution",
      payload: { issueId: closed.id, _paperclipWakeContext: { wakeCommentIds: [randomUUID()] } },
    })));
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerScheduledRetryCancellationWork(ctx.coordinator, () => !ctx.drain).ready;
    const retry = await requestTaskRetry({ db: ctx.db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
      observedRunId: f.source.id, idempotencyKey: randomUUID() });
    const read = async () => (await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, retry.requestId!)))[0];
    for (let pass = 0; pass < 12 && !(await read()).runId; pass++) {
      await ctx.db.transaction(tx => notifyDeferredExecutionEligibility(tx, { companyId: f.companyId }));
      await vi.advanceTimersByTimeAsync(31_000);
      await Promise.allSettled([...passes]);
      await immediate();
    }
    const receipt = await read();
    expect(receipt.runId).toBeTruthy();
    expect((await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, receipt.runId!)))[0].status).toBe("queued");
    await ctx.coordinator.stop();
    await ctx.heartbeat.drainActiveRunExecutions();
    vi.setSystemTime(vi.getRealSystemTime());
    ctx.heartbeat = heartbeatService(ctx.db);
    ctx.coordinator = createCoordinator();
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerScheduledRetryCancellationWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, occupant.id));
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await waitForReal(async () => {
      await ctx.heartbeat.drainActiveRunExecutions();
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, receipt.runId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
      expect(run.stdoutExcerpt).toContain("receipt-proof");
    }, { timeout: 15_000 });
    expect(await ctx.db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${retry.requestId}`)).toHaveLength(1);
    await finish(f.issue.id);
    await quiet();
  });
  it("dispatches an ordinary committed task Retry into saved process output", async () => {
    const f = await fixture();
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerScheduledRetryCancellationWork(ctx.coordinator, () => !ctx.drain).ready;
    const receipt = await requestTaskRetry({ db: ctx.db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
      observedRunId: f.source.id, idempotencyKey: randomUUID() });
    expect(receipt.accepted).toBe(true);
    let runId: string | undefined;
    await waitForReal(async () => {
      const [wake] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, receipt.requestId!));
      expect(wake.runId, JSON.stringify(wake)).toBeTruthy(); runId = wake.runId!;
    }, { timeout: 15_000 });
    await waitForReal(async () => {
      await ctx.heartbeat.drainActiveRunExecutions();
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
      expect(run.stdoutExcerpt).toContain("receipt-proof");
    }, { timeout: 15_000 });
    await finish(f.issue.id);
    const linked = await ctx.db.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.reason, "task_retry"), sql`${agentWakeupRequests.runId} is not null`));
    expect(linked).toHaveLength(2);
    expect(new Set(linked.map(row => row.runId))).toEqual(new Set([runId]));
    expect(linked.map(row => row.idempotencyKey)).toContain(`task-retry-dispatch:${receipt.requestId}`);
    expect(linked.find(row => row.id === receipt.requestId)?.status).toBe("coalesced");
    expect(await ctx.db.select().from(heartbeatRuns).where(sql`${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId' = ${receipt.requestId}`)).toHaveLength(1);
    await quiet();
  });
  it("dispatches a task Retry held by a deploy drain as soon as the drain stops", async () => {
    const f = await fixture();
    await ctx.heartbeat.registerDeferredReceiptWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerRunDispatchWork(ctx.coordinator, () => !ctx.drain).ready;
    await ctx.heartbeat.registerScheduledRetryCancellationWork(ctx.coordinator, () => !ctx.drain).ready;
    startTaskDrain({ ttlMs: 20 * 60_000 });
    let requestId: string;
    try {
      const receipt = await requestTaskRetry({ db: ctx.db, companyId: f.companyId, issueId: f.issue.id, actorId: f.actorId,
        observedRunId: f.source.id, idempotencyKey: randomUUID() });
      expect(receipt.accepted).toBe(true);
      requestId = receipt.requestId!;
      await ctx.heartbeat.resumeTaskRetry(f.companyId, requestId);
      await vi.advanceTimersByTimeAsync(1000);
      const [held] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, requestId));
      expect(held).toMatchObject({ status: "deferred_issue_execution", runId: null });
    } finally { stopTaskDrain(); }
    let runId: string | undefined;
    await waitForReal(async () => {
      const [wake] = await ctx.db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, requestId));
      expect(wake.runId, JSON.stringify(wake)).toBeTruthy(); runId = wake.runId!;
    }, { timeout: 5_000 });
    await waitForReal(async () => {
      await ctx.heartbeat.drainActiveRunExecutions();
      const [run] = await ctx.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
      expect(run.status, JSON.stringify({ error: run.error, code: run.errorCode })).toBe("succeeded");
    }, { timeout: 15_000 });
    await finish(f.issue.id);
    await quiet();
  });
  it("dispatches an operator Retry ahead of a backlog of passive waits", async () => {
    const f = await fixture();
    await ctx.db.insert(agentWakeupRequests).values(Array.from({ length: 120 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: "deferred_issue_execution", requestedByActorType: "system",
      payload: { executionWait: { reason: "recovery" } }, updatedAt: new Date(Date.now() - 60_000),
    })));
    const [retry] = await ctx.db.insert(agentWakeupRequests).values({ id: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      companyId: f.companyId, agentId: f.agent.id, source: "on_demand", status: "deferred_issue_execution",
      reason: "task_retry", requestedByActorType: "user", requestedByActorId: f.actorId,
      payload: { issueId: f.issue.id } }).returning();
    const order: string[] = [];
    const resume = vi.fn(async (scope: { requestId?: string }) => {
      order.push(scope.requestId!);
      await ctx.db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.id, scope.requestId!));
    });
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => vi.fn(),
      schedulingSuppressed: async () => false }, () => !ctx.drain).ready;
    expect(order[0]).toBe(retry.id);
    await waitForReal(() => expect(order).toHaveLength(121), { timeout: 30_000 });
    await quiet();
  });
  it("dispatches a targeted executionWait wake immediately ahead of passive backlog while keeping unscoped waits delayed", async () => {
    const f = await fixture();
    const backlogIds = Array.from({ length: 30 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    await ctx.db.insert(agentWakeupRequests).values(backlogIds.map(id => ({
      id, companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: "deferred_issue_execution", requestedByActorType: "system",
      payload: { executionWait: { reason: "execution_recovery" } }, updatedAt: new Date(Date.now() - 60_000),
    })));
    const [targeted] = await ctx.db.insert(agentWakeupRequests).values({
      id: "ffffffff-ffff-4fff-bfff-fffffffffff1", companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: "deferred_issue_execution", reason: "issue_commented",
      requestedByActorType: "user", requestedByActorId: f.actorId,
      payload: { issueId: f.issue.id, executionWait: { reason: "execution_recovery" } }, updatedAt: new Date(),
    }).returning();
    const [unscopedRecent] = await ctx.db.insert(agentWakeupRequests).values({
      id: "ffffffff-ffff-4fff-bfff-fffffffffff2", companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: "deferred_issue_execution", reason: "issue_commented",
      requestedByActorType: "user", requestedByActorId: f.actorId,
      payload: { executionWait: { reason: "execution_recovery" } }, updatedAt: new Date(),
    }).returning();
    const order: string[] = [];
    const resume = vi.fn(async (scope: { requestId?: string }) => {
      order.push(scope.requestId!);
      await ctx.db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.id, scope.requestId!));
    });
    const worker = registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => vi.fn(),
      schedulingSuppressed: async () => false }, () => !ctx.drain);
    await worker.ready;
    // Notify the specifically-unblocked wake via notifyDeferredWakesForIssue (the real gate-cleared path)
    // and also send a non-immediate hint for unscopedRecent (simulating initial deferral) to prove
    // newly-deferred executionWait rows still respect their 30s wait.
    await ctx.db.transaction(async tx => {
      await notifyDeferredWakesForIssue(tx, { companyId: f.companyId, issueId: f.issue.id });
      await notifyDeferredExecutionWork(tx, { companyId: f.companyId, requestId: unscopedRecent.id });
    });
    await waitForReal(() => expect(order).toContain(targeted.id), { timeout: 5_000 });
    // Targeted wake must run immediately without waiting 30s and ahead of remaining passive backlog;
    // the unscoped recent wait must still respect its 30s delay.
    expect(order).not.toContain(unscopedRecent.id);
    expect(order.indexOf(targeted.id)).toBeLessThan(backlogIds.length);
    await vi.advanceTimersByTimeAsync(31_000);
    await waitForReal(() => expect(order).toContain(unscopedRecent.id), { timeout: 5_000 });
    await quiet();
  });
  it("preserves gateCleared promotion across an unscoped reload while the promoted receipt is still pending", async () => {
    const f = await fixture();
    const backlogIds = Array.from({ length: 30 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    await ctx.db.insert(agentWakeupRequests).values(backlogIds.map(id => ({
      id, companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: "deferred_issue_execution", requestedByActorType: "system",
      payload: { executionWait: { reason: "execution_recovery" } }, updatedAt: new Date(Date.now() - 60_000),
    })));
    const [targeted] = await ctx.db.insert(agentWakeupRequests).values({
      id: "ffffffff-ffff-4fff-bfff-fffffffffff3", companyId: f.companyId, agentId: f.agent.id,
      source: "automation", status: "deferred_issue_execution", reason: "issue_commented",
      requestedByActorType: "user", requestedByActorId: f.actorId,
      payload: { issueId: f.issue.id, executionWait: { reason: "execution_recovery" } }, updatedAt: new Date(),
    }).returning();
    let releaseFirstCheck!: () => void;
    let firstCheckStarted!: () => void;
    const firstCheckGate = new Promise<void>(resolve => { releaseFirstCheck = resolve; });
    const firstCheckEntered = new Promise<void>(resolve => { firstCheckStarted = resolve; });
    const order: string[] = [];
    const resume = vi.fn(async (scope: { requestId?: string }) => {
      if (order.length === 0) {
        firstCheckStarted();
        await firstCheckGate;
      }
      order.push(scope.requestId!);
      await ctx.db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.id, scope.requestId!));
    });
    const worker = registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => vi.fn(),
      schedulingSuppressed: async () => false }, () => !ctx.drain);
    await firstCheckEntered;
    // Queue the targeted gate-cleared hint first, then an unscoped company reload before the
    // promoted receipt has run, so mergeEntry must keep gateCleared: true instead of restoring
    // the 30-second passive delay.
    await ctx.db.transaction(async tx => {
      await notifyDeferredWakesForIssue(tx, { companyId: f.companyId, issueId: f.issue.id });
    });
    await ctx.db.transaction(async tx => {
      await notifyDeferredExecutionWork(tx, { companyId: f.companyId });
    });
    releaseFirstCheck();
    await worker.ready;
    await waitForReal(() => expect(order).toContain(targeted.id), { timeout: 5_000 });
    expect(order.indexOf(targeted.id)).toBeLessThan(backlogIds.length);
    await quiet();
  });
  it("reloads a held Retry without a pending notification as soon as a drain ends, right after a full scan", async () => {
    const f = await fixture();
    let refresh: (() => void) | undefined;
    const resume = vi.fn(async (scope: { requestId?: string }) => {
      await ctx.db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.id, scope.requestId!));
    });
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume, settleTaskChat: vi.fn(), createNativeBatch: () => vi.fn(),
      schedulingSuppressed: async () => false, subscribeRefresh: listener => { refresh = listener; return () => {}; } },
    () => !ctx.drain).ready;
    const [retry] = await ctx.db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agent.id,
      source: "on_demand", status: "deferred_issue_execution", reason: "task_retry", requestedByActorType: "user",
      requestedByActorId: f.actorId, payload: { issueId: f.issue.id } }).returning();
    refresh!();
    await waitForReal(() => expect(resume).toHaveBeenCalledWith(expect.objectContaining({ requestId: retry.id })),
      { timeout: 5_000 });
    await quiet();
  });
  it("removes its task-drain refresh listener when the coordinator stops", async () => {
    let refresh: (() => void) | undefined;
    const unsubscribe = vi.fn();
    await registerDeferredReceiptWork(ctx.db, ctx.coordinator, { resume: vi.fn(), settleTaskChat: vi.fn(),
      createNativeBatch: () => vi.fn(), schedulingSuppressed: async () => false,
      subscribeRefresh: listener => { refresh = listener; return unsubscribe; } }, () => !ctx.drain).ready;
    expect(refresh).toBeTypeOf("function");
    await ctx.coordinator.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
