import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, approvals, companies, companyMemberships, createDb, heartbeatRuns,
  heartbeatRunWatchdogDecisions, issueAccessGrants, issueApprovals, issueRecoveryActions, issueRelations, issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { orphanedActiveWorkRoutes } from "../routes/orphaned-active-work.js";
import { issueService } from "../services/issues.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { writeApprovalChange } from "../services/approval-work-notifications.js";
import { notifyIssueReviewState } from "../services/issue-review-state-notifications.js";
import { writeWakeupStatusInTx } from "../services/heartbeat/wakeup-status.js";
import {
  ANSWER_CONTINUATION_HELD, ANSWER_CONTINUATION_SUPERSEDED, settleHeldAnswerContinuations,
} from "../services/blocked-task-question-answer.js";
import { createHeartbeatRunControl } from "../services/heartbeat/run-control.js";
import { callbacks } from "../services/heartbeat/__tests__/run-control-fixtures.js";
import {
  ORPHANED_ACTIVE_WORK_CLEARED_ACTION, ORPHANED_ACTIVE_WORK_DETECTED_ACTION, drainOrphanedActiveWorkEvaluations,
  evaluateOrphanedActiveWork, installOrphanedActiveWorkDetector, readOpenOrphanedActiveWorkEpisode,
  readOrphanedActiveWorkProjection,
} from "../services/recovery/orphaned-active-work.js";
import { setOrphanedActiveWorkDetectionEnabled } from "../services/recovery/orphaned-active-work-notifications.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/local-service-supervisor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/local-service-supervisor.js")>()),
  terminateLocalService: vi.fn(async () => undefined),
}));

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type Evaluated = { companyId: string; issueId: string };

describePostgres("orphaned active work (OSA-817 R-2, synthetic events)", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let evaluated: Evaluated[] = [];
  let failEvaluation = false;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-orphaned-active-work-");
    db = createDb(temporary.connectionString);
  }, 120_000);

  afterAll(async () => {
    await drainOrphanedActiveWorkEvaluations();
    await db?.$client.end();
    await temporary?.cleanup();
  });

  afterEach(async () => {
    await drainOrphanedActiveWorkEvaluations();
    setOrphanedActiveWorkDetectionEnabled(true);
    failEvaluation = false;
    evaluated = [];
  });

  /** The real evaluator, recording each call (the hook tests read `evaluated`). */
  function installRecordingDetector() {
    installOrphanedActiveWorkDetector(db, {
      evaluate: async (database, input) => {
        evaluated.push(input);
        if (failEvaluation) throw new Error("synthetic evaluator failure");
        return evaluateOrphanedActiveWork(database, input);
      },
    });
  }

  async function company() {
    const companyId = randomUUID(), workerId = randomUUID(), reviewerId = randomUUID(), otherId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Synthetic orphan", issuePrefix: `O${companyId.slice(0, 7)}`,
      defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values([workerId, reviewerId, otherId].map((id, index) => ({
      id, companyId, name: ["Worker", "Reviewer", "Other"][index]!, role: "engineer",
      adapterType: "process", adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: false } }, permissions: {},
    })));
    return { companyId, workerId, reviewerId, otherId };
  }

  async function issue(companyId: string, values: Partial<typeof issues.$inferInsert> = {}) {
    const id = values.id ?? randomUUID();
    await db.insert(issues).values({ id, companyId, title: "Synthetic task", status: "in_progress",
      responsibleUserId: "responsible-user", ...values });
    return id;
  }

  async function findings(issueId: string) {
    return db.select({ id: activityLog.id, action: activityLog.action, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
        inArray(activityLog.action, [ORPHANED_ACTIVE_WORK_DETECTED_ACTION, ORPHANED_ACTIVE_WORK_CLEARED_ACTION])))
      .orderBy(activityLog.createdAt);
  }

  async function classify(companyId: string, issueId: string) {
    const result = await evaluateOrphanedActiveWork(db, { companyId, issueId });
    const c = result.classification;
    return c ? `${c.class}:${c.cause}` : "out_of_scope";
  }

  async function queuedRun(companyId: string, agentId: string, issueId: string, status = "queued") {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status, contextSnapshot: { issueId } }).returning();
    return run!;
  }

  describe("acceptance check 1 and T-8: run release", () => {
    it("a run end that leaves an issue idle records one detection; an identical event adds nothing", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const run = await queuedRun(companyId, workerId, issueId, "succeeded");
      const deps = callbacks(db);
      const control = createHeartbeatRunControl(db, deps);
      await control.releaseIssueExecutionAndPromote(run);
      await drainOrphanedActiveWorkEvaluations();
      await control.releaseIssueExecutionAndPromote(run);
      await drainOrphanedActiveWorkEvaluations();
      const rows = await findings(issueId);
      expect(rows.map((row) => row.action)).toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION]);
      expect(rows[0]!.details).toMatchObject({ class: "orphan", cause: "idle_no_event:in_progress", episodeId: rows[0]!.id });
      expect(evaluated.filter((entry) => entry.issueId === issueId)).toHaveLength(2);
    });

    it("runs last, after the effects are applied, and is deferred with them (N-3)", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const run = await queuedRun(companyId, workerId, issueId, "succeeded");
      const order: string[] = [];
      const deps = callbacks(db);
      deps.wakeQueue.releaseIssueExecution = vi.fn(async () => ({ outcome: { kind: "released" as const },
        postCommitEffects: [{ kind: "conversation_retry_requested" as const, companyId, runId: run.id, reviewParticipant: false }] }));
      deps.applyWakeQueuePostCommitEffects = vi.fn(async () => { order.push("effects"); });
      installOrphanedActiveWorkDetector(db, { evaluate: async (_db, input) => { order.push(`evaluate:${input.issueId}`); } });
      const control = createHeartbeatRunControl(db, deps);

      await control.releaseIssueExecutionAndPromote(run);
      await drainOrphanedActiveWorkEvaluations();
      expect(order).toEqual(["effects", `evaluate:${issueId}`]);

      // Deferred: the evaluation is appended after the release's own effects and
      // nothing is evaluated until the caller applies them.
      order.length = 0;
      const deferred: Parameters<typeof control.releaseIssueExecutionAndPromote>[1] = { deferredPostCommitEffects: [] };
      await control.releaseIssueExecutionAndPromote(run, deferred);
      await drainOrphanedActiveWorkEvaluations();
      expect(order).toEqual([]);
      expect(deferred.deferredPostCommitEffects!.map((effect) => effect.kind))
        .toEqual(["conversation_retry_requested", "orphaned_active_work_evaluation"]);
      expect(deferred.deferredPostCommitEffects!.at(-1)).toEqual({ kind: "orphaned_active_work_evaluation", companyId, issueId });
    });

    it("a deferred evaluation applied after the follow-up wake commit records nothing", async () => {
      installOrphanedActiveWorkDetector(db);
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const run = await queuedRun(companyId, workerId, issueId, "succeeded");
      const deps = callbacks(db);
      const control = createHeartbeatRunControl(db, deps);
      const deferred = { deferredPostCommitEffects: [] as never[] };
      await control.releaseIssueExecutionAndPromote(run, deferred);
      await queuedRun(companyId, workerId, issueId, "queued"); // the follow-up wake commits first
      const { evaluateOrphanedActiveWorkAfterCommit } = await import("../services/recovery/orphaned-active-work.js");
      for (const effect of deferred.deferredPostCommitEffects as Array<{ kind: string; companyId: string; issueId: string }>) {
        if (effect.kind === "orphaned_active_work_evaluation") evaluateOrphanedActiveWorkAfterCommit(db, effect);
      }
      await drainOrphanedActiveWorkEvaluations();
      expect(await findings(issueId)).toEqual([]);
    });

    it("an evaluator failure never rolls back the owning transaction", async () => {
      installRecordingDetector();
      failEvaluation = true;
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId, status: "todo" });
      await issueService(db).update(issueId, { status: "in_progress" });
      await drainOrphanedActiveWorkEvaluations();
      const [saved] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
      expect(saved!.status).toBe("in_progress");
      expect(evaluated.some((entry) => entry.issueId === issueId)).toBe(true);
      expect(await findings(issueId)).toEqual([]);
    });

    it("a lost evaluation (process died before it) is recorded by the next event on the issue", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId, status: "todo" });
      setOrphanedActiveWorkDetectionEnabled(false); // the evaluation after this commit is lost
      await issueService(db).update(issueId, { status: "in_progress" });
      await drainOrphanedActiveWorkEvaluations();
      expect(await findings(issueId)).toEqual([]);
      setOrphanedActiveWorkDetectionEnabled(true);
      await db.transaction(async (tx) => notifyIssueReviewState(tx, { companyId, issueId }));
      await drainOrphanedActiveWorkEvaluations();
      expect((await findings(issueId)).map((row) => row.action)).toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION]);
    });
  });

  describe("T-4 stale paths", () => {
    it("a queued run for a previous assignee is not live", async () => {
      const { companyId, workerId, otherId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      await queuedRun(companyId, otherId, issueId);
      const result = await evaluateOrphanedActiveWork(db, { companyId, issueId });
      expect(result.classification).toMatchObject({ class: "orphan", missingPathKinds: ["stale_path:execution"] });
    });

    it("a run for the current participant is live", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      await queuedRun(companyId, workerId, issueId, "running");
      expect(await classify(companyId, issueId)).toBe("live:execution");
    });

    it("an invalid monitor is no path; a valid overdue monitor is a wait", async () => {
      const { companyId, workerId } = await company();
      const past = new Date(Date.now() - 60_000);
      const invalid = await issue(companyId, { assigneeAgentId: workerId, monitorNextCheckAt: past,
        executionPolicy: { monitor: { timeoutAt: past.toISOString(), nextCheckAt: past.toISOString() } } });
      const overdue = await issue(companyId, { assigneeAgentId: workerId, monitorNextCheckAt: past,
        executionPolicy: { monitor: { nextCheckAt: past.toISOString() } } });
      const result = await evaluateOrphanedActiveWork(db, { companyId, issueId: invalid });
      expect(result.classification).toMatchObject({ class: "orphan", missingPathKinds: ["invalid_monitor"] });
      expect(await classify(companyId, overdue)).toBe("wait:monitor");
    });

    it("unreadable evidence is ambiguous, never an orphan", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId, status: "in_review",
        executionState: { status: "pending", currentParticipant: { type: "agent" } } });
      expect(await classify(companyId, issueId)).toBe("ambiguous:unreadable:execution_state");
    });

    it("a failed read rolls back only its savepoint and is reported as unreadable", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      // Break one shared read for the duration of the evaluation.
      await db.execute(sql`alter table issue_tree_holds rename to issue_tree_holds_r2_test`);
      try {
        const result = await evaluateOrphanedActiveWork(db, { companyId, issueId });
        expect(result).toMatchObject({ outcome: "detected", classification: { class: "ambiguous", cause: "unreadable:facts" } });
      } finally {
        await db.execute(sql`alter table issue_tree_holds_r2_test rename to issue_tree_holds`);
      }
      expect(await classify(companyId, issueId)).toBe("orphan:idle_no_event:in_progress");
    });

    it("a dependency cycle is ambiguous; an open blocker is a wait", async () => {
      const { companyId, workerId } = await company();
      const a = await issue(companyId, { assigneeAgentId: workerId, status: "blocked" });
      const b = await issue(companyId, { assigneeAgentId: workerId, status: "blocked" });
      const c = await issue(companyId, { assigneeAgentId: workerId, status: "blocked" });
      const blocker = await issue(companyId, { assigneeAgentId: workerId, status: "todo" });
      await db.insert(issueRelations).values([
        { companyId, issueId: a, relatedIssueId: b, type: "blocks" },
        { companyId, issueId: b, relatedIssueId: a, type: "blocks" },
        { companyId, issueId: blocker, relatedIssueId: c, type: "blocks" },
      ]);
      expect(await classify(companyId, a)).toBe("ambiguous:dependency_cycle");
      expect(await classify(companyId, c)).toBe("wait:dependency");
    });

    it("a cycle further upstream is ambiguous; an acyclic diamond is a wait (F1)", async () => {
      const { companyId, workerId } = await company();
      const blocked = (values: Partial<typeof issues.$inferInsert> = {}) =>
        issue(companyId, { assigneeAgentId: workerId, status: "blocked", ...values });
      // A is blocked by B; B and C block each other. The cycle does not pass through A.
      const a = await blocked(), b = await blocked(), c = await blocked();
      // A diamond: top is blocked by left and right, which are both blocked by one open leaf.
      const top = await blocked(), left = await blocked(), right = await blocked();
      const leaf = await issue(companyId, { assigneeAgentId: workerId, status: "todo" });
      await db.insert(issueRelations).values([
        { companyId, issueId: b, relatedIssueId: a, type: "blocks" },
        { companyId, issueId: c, relatedIssueId: b, type: "blocks" },
        { companyId, issueId: b, relatedIssueId: c, type: "blocks" },
        { companyId, issueId: left, relatedIssueId: top, type: "blocks" },
        { companyId, issueId: right, relatedIssueId: top, type: "blocks" },
        { companyId, issueId: leaf, relatedIssueId: left, type: "blocks" },
        { companyId, issueId: leaf, relatedIssueId: right, type: "blocks" },
      ]);
      expect(await classify(companyId, a)).toBe("ambiguous:dependency_cycle");
      expect(await classify(companyId, top)).toBe("wait:dependency");
      expect(await classify(companyId, left)).toBe("wait:dependency");
    });
  });

  describe("T-6 episodes", () => {
    it("A x3 is one episode; A -> clear -> A is two; A -> B is clear plus a new detection", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      for (let i = 0; i < 3; i++) await evaluateOrphanedActiveWork(db, { companyId, issueId });
      expect((await findings(issueId)).map((row) => row.action)).toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION]);

      const run = await queuedRun(companyId, workerId, issueId);
      expect((await evaluateOrphanedActiveWork(db, { companyId, issueId })).outcome).toBe("cleared");
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
      expect((await evaluateOrphanedActiveWork(db, { companyId, issueId })).outcome).toBe("detected");

      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
      const replaced = await evaluateOrphanedActiveWork(db, { companyId, issueId });
      expect(replaced.outcome).toBe("replaced");
      const rows = await findings(issueId);
      expect(rows.map((row) => row.action)).toEqual([
        ORPHANED_ACTIVE_WORK_DETECTED_ACTION, ORPHANED_ACTIVE_WORK_CLEARED_ACTION,
        ORPHANED_ACTIVE_WORK_DETECTED_ACTION, ORPHANED_ACTIVE_WORK_CLEARED_ACTION, ORPHANED_ACTIVE_WORK_DETECTED_ACTION,
      ]);
      // Every cleared row closes exactly the episode before it.
      expect(rows[1]!.details!.episodeId).toBe(rows[0]!.id);
      expect(rows[3]!.details!.episodeId).toBe(rows[2]!.id);
      const open = await readOpenOrphanedActiveWorkEpisode(db, companyId, issueId);
      expect(open?.episodeId).toBe(rows[4]!.id);
    });

    it("concurrent evaluations on separate connections give one consistent sequence (N-2)", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      await Promise.all(Array.from({ length: 6 }, () => evaluateOrphanedActiveWork(db, { companyId, issueId })));
      expect((await findings(issueId)).map((row) => row.action)).toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION]);

      const run = await queuedRun(companyId, workerId, issueId);
      await Promise.all([
        evaluateOrphanedActiveWork(db, { companyId, issueId }),
        evaluateOrphanedActiveWork(db, { companyId, issueId }),
        db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id))
          .then(() => evaluateOrphanedActiveWork(db, { companyId, issueId })),
      ]);
      await evaluateOrphanedActiveWork(db, { companyId, issueId });
      const rows = await findings(issueId);
      // Alternating detected/cleared, each clear naming the episode before it,
      // and the final state matches the final classification (orphan: open).
      for (let i = 0; i < rows.length; i++) {
        expect(rows[i]!.action).toBe(i % 2 === 0 ? ORPHANED_ACTIVE_WORK_DETECTED_ACTION : ORPHANED_ACTIVE_WORK_CLEARED_ACTION);
        if (i % 2 === 1) expect(rows[i]!.details!.episodeId).toBe(rows[i - 1]!.id);
      }
      expect(rows.at(-1)!.action).toBe(ORPHANED_ACTIVE_WORK_DETECTED_ACTION);
    });
  });

  describe("T-7 hooks: each produces an evaluation for the right company and issue", () => {
    it("(a) issue create and status/assignee/blocker updates", async () => {
      installRecordingDetector();
      const { companyId, workerId, otherId } = await company();
      const created = await issueService(db).create(companyId, { title: "Hooked", status: "todo", assigneeAgentId: workerId });
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId: created.id }]);
      evaluated = [];
      await issueService(db).update(created.id, { assigneeAgentId: otherId });
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId: created.id }]);
      evaluated = [];
      await issueService(db).update(created.id, { title: "Only the title" });
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([]);
    });

    it("(b) run release", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const run = await queuedRun(companyId, workerId, issueId, "failed");
      await createHeartbeatRunControl(db, callbacks(db)).releaseIssueExecutionAndPromote(run);
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId }]);
    });

    it("(c) a wake reaching a terminal state", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId: workerId, source: "on_demand",
        status: "queued", payload: { issueId } }).returning();
      await db.transaction(async (tx) => writeWakeupStatusInTx(tx as never, wake!.id, "claimed"));
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([]);
      await db.transaction(async (tx) => writeWakeupStatusInTx(tx as never, wake!.id, "failed"));
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId }]);
    });

    it("(d) interactions and approvals, through the shared review-state notifier", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      await db.transaction(async (tx) => notifyIssueReviewState(tx, { companyId, issueId }));
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId }]);
      evaluated = [];
      await writeApprovalChange(db, companyId, async (tx) => {
        const [approval] = await tx.insert(approvals).values({ companyId, type: "request_board_approval", payload: {} }).returning();
        await tx.insert(issueApprovals).values({ companyId, issueId, approvalId: approval!.id });
      }, { issueIds: [issueId] });
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId }]);
      // A company-wide notification names no issue and never sweeps.
      evaluated = [];
      await db.transaction(async (tx) => notifyIssueReviewState(tx, { companyId }));
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([]);
    });

    it("(e) monitor set and cleared on the issue", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      await issueService(db).update(issueId, { monitorNextCheckAt: new Date(Date.now() + 3_600_000) } as never);
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId }]);
    });

    it("(f) an agent change evaluates only that agent's active issues, including stage participation (N-5)", async () => {
      installRecordingDetector();
      const { companyId, workerId, reviewerId, otherId } = await company();
      const own = await issue(companyId, { assigneeAgentId: workerId });
      const reviewing = await issue(companyId, { assigneeAgentId: otherId, status: "in_review",
        executionState: { status: "pending", currentParticipant: { type: "agent", agentId: workerId } } });
      await issue(companyId, { assigneeAgentId: workerId, status: "done" });
      await issue(companyId, { assigneeAgentId: reviewerId });
      await createAgentLifecycle(db).pauseAgent(workerId);
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated.map((entry) => entry.issueId).sort()).toEqual([own, reviewing].sort());
      expect(new Set(evaluated.map((entry) => entry.companyId))).toEqual(new Set([companyId]));
    });

    it("(g) a held answer that is released or superseded", async () => {
      installRecordingDetector();
      const { companyId, workerId, otherId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: otherId, status: "in_progress" });
      const interactionId = randomUUID();
      await db.insert(issueThreadInteractions).values({ id: interactionId, companyId, issueId, kind: "ask_user_questions",
        status: "answered", createdByAgentId: workerId, addresseeAgentId: otherId, resolvedByAgentId: otherId,
        resolvedAt: new Date(), payload: { version: 1, questions: [] }, result: { version: 1, answers: [] } });
      await db.insert(agentWakeupRequests).values({ companyId, agentId: workerId, source: "automation", status: "cancelled",
        error: ANSWER_CONTINUATION_HELD, idempotencyKey: `question-response:${interactionId}`, payload: { issueId } });
      evaluated = [];
      const settled = await settleHeldAnswerContinuations(db, { companyId, issueId });
      expect(settled.superseded).toHaveLength(1);
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId }]);
    });
  });

  describe("T-7 creation hooks only clear (R2-X05)", () => {
    it("a clear-only signal costs one lookup without an open episode, and clears an open one", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const { notifyOrphanedActiveWork } = await import("../services/recovery/orphaned-active-work-notifications.js");
      await db.transaction(async (tx) => notifyOrphanedActiveWork(tx, { companyId, issueId, clearOnly: true }));
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId, clearOnly: true }]);
      expect(await findings(issueId)).toEqual([]);

      await evaluateOrphanedActiveWork(db, { companyId, issueId });
      await queuedRun(companyId, workerId, issueId);
      evaluated = [];
      await db.transaction(async (tx) => notifyOrphanedActiveWork(tx, { companyId, issueId, clearOnly: true }));
      await drainOrphanedActiveWorkEvaluations();
      expect((await findings(issueId)).map((row) => row.action))
        .toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION, ORPHANED_ACTIVE_WORK_CLEARED_ACTION]);
    });

    it("a full signal in the same transaction supersedes a clear-only one", async () => {
      installRecordingDetector();
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const { notifyOrphanedActiveWork } = await import("../services/recovery/orphaned-active-work-notifications.js");
      await db.transaction(async (tx) => {
        await notifyOrphanedActiveWork(tx, { companyId, issueId, clearOnly: true });
        await notifyOrphanedActiveWork(tx, { companyId, issueId });
      });
      await drainOrphanedActiveWorkEvaluations();
      expect(evaluated).toEqual([{ companyId, issueId }]);
      expect((await findings(issueId)).map((row) => row.action)).toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION]);
    });

    it("a clear-only evaluation never replaces an open episode whose cause changed (F3)", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const opened = await evaluateOrphanedActiveWork(db, { companyId, issueId });
      expect(opened.outcome).toBe("detected");
      await db.update(issues).set({ status: "todo" }).where(eq(issues.id, issueId));
      // A wake enqueue (for example a stale informational alert) sees a different finding.
      const clearOnly = await evaluateOrphanedActiveWork(db, { companyId, issueId, clearOnly: true });
      expect(clearOnly).toMatchObject({ outcome: "unchanged", classification: { class: "orphan", cause: "idle_no_event:todo" } });
      expect((await findings(issueId)).map((row) => row.action)).toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION]);
      expect((await readOpenOrphanedActiveWorkEpisode(db, companyId, issueId))?.episodeId)
        .toBe((opened as { episodeId: string }).episodeId);
      // The next full event replaces it as before.
      expect((await evaluateOrphanedActiveWork(db, { companyId, issueId })).outcome).toBe("replaced");
    });

    it("a clear-only evaluation that finds the episode cleared under the lock opens none (F3)", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const opened = await evaluateOrphanedActiveWork(db, { companyId, issueId });
      expect(opened.outcome).toBe("detected");
      const lockKey = `orphan:${companyId}:${issueId}`;
      let clearOnly: Promise<unknown> | null = null;
      let sawWaiter = false;
      await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        // The clear-only evaluation passes its unlocked pre-check (an episode is open) and waits for the lock.
        clearOnly = evaluateOrphanedActiveWork(db, { companyId, issueId, clearOnly: true });
        for (let attempt = 0; attempt < 200; attempt++) {
          const [{ waiting }] = await db.execute<{ waiting: number }>(
            sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`);
          if (waiting > 0) { sawWaiter = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        // Another evaluator clears the episode while holding the lock.
        await tx.insert(activityLog).values({ companyId, actorType: "system", actorId: "orphaned-active-work",
          action: ORPHANED_ACTIVE_WORK_CLEARED_ACTION, entityType: "issue", entityId: issueId,
          details: { episodeId: (opened as { episodeId: string }).episodeId, class: "live", cause: "execution",
            reason: "path_present" } });
      });
      expect(sawWaiter).toBe(true);
      expect(await clearOnly).toMatchObject({ outcome: "none", classification: { class: "orphan" } });
      expect((await findings(issueId)).map((row) => row.action))
        .toEqual([ORPHANED_ACTIVE_WORK_DETECTED_ACTION, ORPHANED_ACTIVE_WORK_CLEARED_ACTION]);
      expect(await readOpenOrphanedActiveWorkEpisode(db, companyId, issueId)).toBeNull();
    });

    it("the wake-enqueue and monitor-consumption transactions carry their hooks", async () => {
      const { readFileSync } = await import("node:fs");
      const queue = readFileSync(new URL("../services/heartbeat/queue.ts", import.meta.url), "utf8");
      // Upstream moved the issue lock into wakeQueue.admitIssueWake, which locks the
      // issue before running this callback; the hook is the callback's first statement.
      const enqueueLock = queue.indexOf("// The admission holds the issue lock (admitIssueWake locks it first).");
      expect(enqueueLock).toBeGreaterThan(0);
      expect(queue.slice(enqueueLock, enqueueLock + 400))
        .toContain("await notifyOrphanedActiveWork(tx, { companyId: agent.companyId, issueId, clearOnly: true });");
      const scheduling = readFileSync(new URL("../services/heartbeat/scheduling.ts", import.meta.url), "utf8");
      const consumed = scheduling.indexOf("const consumed = await db.transaction(async tx => {");
      expect(scheduling.slice(consumed, consumed + 400))
        .toContain("await notifyOrphanedActiveWork(tx, { companyId: claimed.companyId, issueId: claimed.id });");
    });
  });

  describe("T-9 never acts", () => {
    async function effectCounts(companyId: string, names: Record<string, string>) {
      const count = async (table: typeof agentWakeupRequests | typeof heartbeatRuns | typeof issueRecoveryActions |
        typeof heartbeatRunWatchdogDecisions | typeof issueThreadInteractions | typeof approvals) =>
        (await db.select({ n: sql<number>`count(*)::int` }).from(table as never)
          .where(eq((table as typeof approvals).companyId, companyId)))[0]!.n;
      const issueState = await db.select({ id: issues.id, status: issues.status, a: issues.assigneeAgentId, u: issues.assigneeUserId,
        e: issues.executionState, m: issues.monitorNextCheckAt }).from(issues).where(eq(issues.companyId, companyId)).orderBy(issues.id);
      const agentState = await db.select({ id: agents.id, s: agents.status, p: agents.pauseReason }).from(agents)
        .where(eq(agents.companyId, companyId)).orderBy(agents.id);
      const named = <T extends { id: string; a?: string | null }>(rows: T[]) => rows
        .map(({ id, ...rest }) => ({ ...rest, id: names[id], ...("a" in rest ? { a: rest.a ? names[rest.a] : null } : {}) }))
        .sort((left, right) => String(left.id).localeCompare(String(right.id)));
      return {
        wakes: await count(agentWakeupRequests), runs: await count(heartbeatRuns), recoveryActions: await count(issueRecoveryActions),
        watchdog: await count(heartbeatRunWatchdogDecisions), interactions: await count(issueThreadInteractions),
        approvals: await count(approvals), issueState: named(issueState), agentState: named(agentState),
      };
    }

    async function scenario(enabled: boolean) {
      setOrphanedActiveWorkDetectionEnabled(enabled);
      installOrphanedActiveWorkDetector(db);
      const { companyId, workerId, reviewerId, otherId } = await company();
      const a = await issue(companyId, { assigneeAgentId: workerId });
      const b = await issue(companyId, { status: "todo" });
      const c = await issue(companyId, { assigneeAgentId: otherId, status: "blocked" });
      const names = { [workerId]: "worker", [reviewerId]: "reviewer", [otherId]: "other", [a]: "a", [b]: "b", [c]: "c" };
      await issueService(db).update(a, { status: "in_progress", title: "touch" });
      await issueService(db).update(b, { assigneeAgentId: workerId });
      await issueService(db).update(c, { status: "in_progress" });
      const run = await queuedRun(companyId, workerId, a, "succeeded");
      await createHeartbeatRunControl(db, callbacks(db)).releaseIssueExecutionAndPromote(run);
      await createAgentLifecycle(db).pauseAgent(otherId);
      await drainOrphanedActiveWorkEvaluations();
      const counts = await effectCounts(companyId, names);
      const recorded = (await db.select({ n: sql<number>`count(*)::int` }).from(activityLog).where(and(eq(activityLog.companyId, companyId),
        inArray(activityLog.action, [ORPHANED_ACTIVE_WORK_DETECTED_ACTION, ORPHANED_ACTIVE_WORK_CLEARED_ACTION]))))[0]!.n;
      return { counts, recorded };
    }

    it("identical wake, run, status, assignee, recovery-action, interaction and Watchdog effects with R-2 on and off", async () => {
      const off = await scenario(false);
      const on = await scenario(true);
      expect(off.recorded).toBe(0);
      expect(on.recorded).toBeGreaterThan(0);
      expect(on.counts).toEqual(off.counts);
    });
  });

  describe("T-11 W-S1 answer holds", () => {
    it("held is a wait; pending is live; superseded is no path; a late hold clears the open episode", async () => {
      const { companyId, workerId } = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId, status: "blocked" });
      expect((await evaluateOrphanedActiveWork(db, { companyId, issueId })).outcome).toBe("detected");
      const [held] = await db.insert(agentWakeupRequests).values({ companyId, agentId: workerId, source: "automation",
        status: "cancelled", error: ANSWER_CONTINUATION_HELD, idempotencyKey: `question-response:${randomUUID()}`,
        payload: { issueId } }).returning();
      const cleared = await evaluateOrphanedActiveWork(db, { companyId, issueId });
      expect(cleared).toMatchObject({ outcome: "cleared", classification: { class: "wait", cause: "answer_held" } });
      const projection = await readOrphanedActiveWorkProjection(db, { companyId, readCondition: sql`true` });
      expect(projection.items.find((row) => row.issueId === issueId)).toMatchObject({ class: "wait", recording: "not_applicable",
        episodeId: null });

      await db.update(agentWakeupRequests).set({ error: ANSWER_CONTINUATION_SUPERSEDED }).where(eq(agentWakeupRequests.id, held!.id));
      expect(await classify(companyId, issueId)).toBe("orphan:idle_no_event:blocked");
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
      await queuedRun(companyId, workerId, issueId, "queued");
      expect(await classify(companyId, issueId)).toBe("live:execution");
    });
  });

  describe("T-12/T-13 projection: authorization, visibility, read only", () => {
    function app(actor: Record<string, unknown>) {
      const server = express();
      server.use(express.json());
      server.use((req, _res, next) => { (req as any).actor = actor; next(); });
      server.use("/api", orphanedActiveWorkRoutes(db));
      server.use(errorHandler);
      return server;
    }

    it("rejects another company's actor; counts only rows the actor can read; details are enum-only", async () => {
      const first = await company();
      const second = await company();
      const visible = await issue(first.companyId, { assigneeAgentId: first.workerId });
      const hidden = await issue(first.companyId, { assigneeAgentId: first.workerId, hiddenAt: new Date() });
      await evaluateOrphanedActiveWork(db, { companyId: first.companyId, issueId: visible });

      const outsider = app({ type: "agent", source: "agent_key", companyId: second.companyId, agentId: second.workerId });
      expect((await request(outsider).get(`/api/companies/${first.companyId}/orphaned-active-work`)).status).toBe(403);

      const board = app({ type: "board", source: "session", userId: "responsible-user", companyIds: [first.companyId] });
      const res = await request(board).get(`/api/companies/${first.companyId}/orphaned-active-work`);
      expect(res.status).toBe(200);
      const ids = res.body.items.map((row: { issueId: string }) => row.issueId);
      expect(ids).toContain(visible);
      expect(ids).not.toContain(hidden);
      expect(res.body.totals.readableActiveIssues).toBe(ids.length);
      const row = res.body.items.find((item: { issueId: string }) => item.issueId === visible);
      expect(row).toMatchObject({ class: "orphan", recording: "open" });
      expect(JSON.stringify(res.body)).not.toContain("Synthetic task");

      const [detected] = await findings(visible);
      expect(Object.keys(detected!.details!).sort()).toEqual(
        ["cause", "class", "effectiveParticipantId", "episodeId", "fingerprint", "missingPathKinds", "status"]);
    });

    it("a private issue the agent cannot read is absent from its rows and totals", async () => {
      const { companyId, workerId, reviewerId } = await company();
      const open = await issue(companyId, { assigneeAgentId: workerId });
      const privateIssue = await issue(companyId, { assigneeAgentId: workerId, visibility: "private" });
      const reader = app({ type: "agent", source: "agent_key", companyId, agentId: reviewerId });
      const res = await request(reader).get(`/api/companies/${companyId}/orphaned-active-work`);
      if (res.status === 403) {
        // Agents without company-scope read are refused outright (check 10).
        expect(res.body.error).toMatch(/authorization boundary/);
        return;
      }
      expect(res.status).toBe(200);
      const ids = res.body.items.map((row: { issueId: string }) => row.issueId);
      expect(ids).toContain(open);
      expect(ids).not.toContain(privateIssue);
      expect(res.body.totals.readableActiveIssues).toBe(ids.length);
    });

    it("applies the issue read condition in SQL before classification, so revoked rows disappear from rows and totals", async () => {
      const { companyId, workerId } = await company();
      const kept = await issue(companyId, { assigneeAgentId: workerId });
      const revoked = await issue(companyId, { assigneeAgentId: workerId });
      await evaluateOrphanedActiveWork(db, { companyId, issueId: revoked });
      const projection = await readOrphanedActiveWorkProjection(db, { companyId,
        readCondition: sql`${issues.id} <> ${revoked}` });
      expect(projection.items.map((row) => row.issueId)).toEqual([kept]);
      expect(projection.totals.readableActiveIssues).toBe(1);
    });

    it("a revoked access grant removes a private issue from the actor's rows and totals, with no 403 (F4)", async () => {
      const { companyId, workerId } = await company();
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "grant-reader",
        status: "active", membershipRole: "member" });
      const open = await issue(companyId, { assigneeAgentId: workerId });
      const privateIssue = await issue(companyId, { assigneeAgentId: workerId, visibility: "private" });
      await evaluateOrphanedActiveWork(db, { companyId, issueId: privateIssue });
      const [grant] = await db.insert(issueAccessGrants).values({ issueId: privateIssue, subjectType: "user",
        subjectId: "grant-reader", source: "explicit", grantedByUserId: "responsible-user" }).returning();
      // The real actor and the route's own read condition; nothing is supplied by the test.
      const reader = app({ type: "board", source: "session", userId: "grant-reader", companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "member", status: "active" }] });
      const read = async () => {
        const res = await request(reader).get(`/api/companies/${companyId}/orphaned-active-work`);
        expect(res.status).toBe(200);
        return res.body as { items: Array<{ issueId: string; recording: string }>; totals: { readableActiveIssues: number } };
      };

      const granted = await read();
      expect(granted.items.map((row) => row.issueId).sort()).toEqual([open, privateIssue].sort());
      expect(granted.items.find((row) => row.issueId === privateIssue)).toMatchObject({ recording: "open" });
      expect(granted.totals.readableActiveIssues).toBe(2);

      // Revoke it as POST /issues/:id/access-grants/:grantId/revoke does.
      await db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.id, grant!.id));
      const revoked = await read();
      expect(revoked.items.map((row) => row.issueId)).toEqual([open]);
      expect(revoked.totals.readableActiveIssues).toBe(1);
      // The episode itself is untouched: revocation changes what this actor sees, not the record.
      expect(await readOpenOrphanedActiveWorkEpisode(db, companyId, privateIssue)).not.toBeNull();
    });

    it("shows unrecorded orphans, pages with a cursor and a hard cap, and writes nothing", async () => {
      const { companyId, workerId } = await company();
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push(await issue(companyId, { assigneeAgentId: workerId }));
      const before = (await db.select({ n: sql<number>`count(*)::int` }).from(activityLog))[0]!.n;
      const first = await readOrphanedActiveWorkProjection(db, { companyId, readCondition: sql`true`, limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.items.every((row) => row.recording === "unrecorded" && row.class === "orphan")).toBe(true);
      const rest = await readOrphanedActiveWorkProjection(db, { companyId, readCondition: sql`true`, cursor: first.nextCursor, limit: 1000 });
      expect(rest.limit).toBe(100);
      expect([...first.items, ...rest.items].map((row) => row.issueId).sort()).toEqual(ids.sort());
      expect(rest.nextCursor).toBeNull();
      expect((await db.select({ n: sql<number>`count(*)::int` }).from(activityLog))[0]!.n).toBe(before);
    });
  });

  describe("T-14 regression fixtures shaped like the planning inventory", () => {
    it.each([
      ["OSA-263 blocked, last blocker removed, no wake", "orphan:idle_no_event:blocked"],
      ["OSA-586 in progress after an accepted review, never closed", "orphan:idle_no_event:in_progress"],
      ["OSA-624 in progress after an answered question, never closed", "orphan:idle_no_event:in_progress"],
      ["OSA-472 parked only by a comment (known false positive)", "orphan:idle_no_event:blocked"],
      ["OSA-87 blocked with an operator-action descriptor", "ambiguous:descriptor_only"],
      ["OSA-617 board-owned active recovery action", "ambiguous:recovery_unresolved:stranded_assigned_issue"],
      ["OSA-130 paused assignee", "wait:agent_paused:manual"],
      ["OSA-532 human assignee", "wait:human_owned"],
    ])("%s -> %s", async (name, expected) => {
      const { companyId, workerId, otherId } = await company();
      let issueId: string;
      if (name.startsWith("OSA-263")) {
        issueId = await issue(companyId, { assigneeAgentId: workerId, status: "blocked" });
        const done = await issue(companyId, { assigneeAgentId: otherId, status: "done" });
        await db.insert(issueRelations).values({ companyId, issueId: done, relatedIssueId: issueId, type: "blocks" });
      } else if (name.startsWith("OSA-586")) {
        issueId = await issue(companyId, { assigneeAgentId: workerId });
        await queuedRun(companyId, workerId, issueId, "succeeded");
      } else if (name.startsWith("OSA-624")) {
        issueId = await issue(companyId, { assigneeAgentId: workerId });
        await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "ask_user_questions", status: "answered",
          continuationPolicy: "wake_assignee", createdByAgentId: workerId, addresseeAgentId: otherId, resolvedByAgentId: otherId,
          resolvedAt: new Date(), payload: { version: 1, questions: [] }, result: { version: 1, answers: [] } });
      } else if (name.startsWith("OSA-472")) {
        issueId = await issue(companyId, { assigneeAgentId: workerId, status: "blocked" });
      } else if (name.startsWith("OSA-87")) {
        issueId = await issue(companyId, { assigneeAgentId: workerId, status: "blocked",
          unblockDescriptor: { owner: "board", action: "Operator receipt" } });
      } else if (name.startsWith("OSA-617")) {
        issueId = await issue(companyId, { assigneeAgentId: workerId, status: "blocked" });
        await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue",
          status: "active", ownerType: "board", cause: "execution_review_participant_recovery", fingerprint: "f",
          nextAction: "Board decides" });
      } else if (name.startsWith("OSA-130")) {
        issueId = await issue(companyId, { assigneeAgentId: workerId });
        await db.update(agents).set({ status: "paused", pauseReason: "manual" }).where(eq(agents.id, workerId));
      } else {
        issueId = await issue(companyId, { assigneeUserId: "responsible-user" });
      }
      expect(await classify(companyId, issueId)).toBe(expected);
    });
  });

  describe("N-1 open-episode lookup on a long issue history (measurement, no index)", () => {
    it("reports the plan and timing of the lookup with 20,000 activity rows on one issue in a 420,000-row table", async () => {
      const { companyId, workerId } = await company();
      const other = await company();
      const issueId = await issue(companyId, { assigneeAgentId: workerId });
      const neighbours = await Promise.all(Array.from({ length: 20 }, () => issue(companyId, { assigneeAgentId: workerId })));
      await db.execute(sql`insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
        select ${companyId}, 'system', 'synthetic', 'issue.updated', 'issue', ${issueId}, '{}'::jsonb,
          now() - (g || ' seconds')::interval from generate_series(1, 20000) g`);
      // Neighbouring issues in the same company and another company's history.
      await db.execute(sql`insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
        select ${companyId}, 'system', 'synthetic', 'issue.updated', 'issue',
          (${sql.raw(`array[${neighbours.map((id) => `'${id}'`).join(",")}]`)})[1 + (g % 20)], '{}'::jsonb,
          now() - (g || ' seconds')::interval from generate_series(1, 200000) g`);
      await db.execute(sql`insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
        select ${other.companyId}, 'system', 'synthetic', 'issue.updated', 'issue', gen_random_uuid()::text, '{}'::jsonb,
          now() - (g || ' seconds')::interval from generate_series(1, 200000) g`);
      for (let i = 0; i < 50; i++) {
        await evaluateOrphanedActiveWork(db, { companyId, issueId });
        const run = await queuedRun(companyId, workerId, issueId);
        await evaluateOrphanedActiveWork(db, { companyId, issueId });
        await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
      }
      await evaluateOrphanedActiveWork(db, { companyId, issueId });
      await db.execute(sql`analyze activity_log`);
      const timings: number[] = [];
      for (let i = 0; i < 20; i++) {
        const started = performance.now();
        expect(await readOpenOrphanedActiveWorkEpisode(db, companyId, issueId)).not.toBeNull();
        timings.push(performance.now() - started);
      }
      const plan = await db.execute<{ "QUERY PLAN": string }>(sql`explain (analyze, buffers)
        select id, action, details ->> 'episodeId' from activity_log
        where company_id = ${companyId} and entity_type = 'issue' and entity_id = ${issueId}
          and action in (${ORPHANED_ACTIVE_WORK_DETECTED_ACTION}, ${ORPHANED_ACTIVE_WORK_CLEARED_ACTION})
        order by created_at desc, id desc`);
      const [{ total }] = await db.execute<{ total: number }>(sql`select count(*)::int as total from activity_log`);
      timings.sort((left, right) => left - right);
      const report = [
        `N-1 MEASUREMENT table_rows=${total} rows_on_issue=${20000 + 101} r2_rows_on_issue=101 lookups=20 median_ms=${timings[10]!.toFixed(2)} p95_ms=${timings[18]!.toFixed(2)} max_ms=${timings[19]!.toFixed(2)}`,
        "N-1 PLAN",
        ...plan.map((row) => row["QUERY PLAN"]),
      ].join("\n");
      if (process.env.R2_N1_MEASUREMENT_FILE) {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(process.env.R2_N1_MEASUREMENT_FILE, `${report}\n`);
      }
      // Bounded by the issue's own rows on an existing entity index, never a table scan.
      const planText = plan.map((row) => row["QUERY PLAN"]).join("\n");
      expect(planText).toMatch(/activity_log_(entity_type_id|company_entity_created)_idx/);
      expect(planText).not.toContain("Seq Scan");
      expect(timings[10]).toBeLessThan(1_000);
    }, 120_000);
  });
});
