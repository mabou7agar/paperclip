import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companies, createDb, documentRevisions, documents,
  heartbeatRuns, issueDocuments, issueExecutionDecisions, issueRelations, issues, projects,
} from "@paperclipai/db";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const stageWake = vi.hoisted(() => vi.fn(async () => ({ id: "isolated" })));
vi.mock("../services/heartbeat.js", async (original) => {
  const real = await original<typeof import("../services/heartbeat.js")>();
  return { ...real, heartbeatService: (...args: Parameters<typeof real.heartbeatService>) => ({
    ...real.heartbeatService(...args), wakeup: stageWake,
  }) };
});

const [security, lead, executive, alternate] = Array.from({ length: 4 }, () => randomUUID());
const agent = (agentId: string) => ({ type: "agent", agentId });
// R-1: every submit names a candidate and every agent approval echoes it.
const CANDIDATE_SHA = "f".repeat(40);
const REPO = "github.com/acme/app";
const SUBMIT = { kind: "git_commit", sha: CANDIDATE_SHA, repositoryId: REPO, verification: "declared" } as const;
const ECHO = { sha: CANDIDATE_SHA } as const;
const boundCandidate = {
  generation: 1, kind: "git_commit", sha: CANDIDATE_SHA, repositoryId: REPO, documentRevisionId: null,
  verification: "declared", captureRef: null, setByAgentId: lead, setByUserId: null, setByRunId: null,
  setAt: "2026-12-01T00:00:00.000Z",
};
const policy = normalizeIssueExecutionPolicy({ stages: [
  { type: "review", participants: [agent(security)] },
  { type: "approval", participants: [agent(lead)] },
  { type: "approval", participants: [agent(executive)] },
] })!;
const submit = (approver = lead) => applyIssueExecutionPolicyTransition({
  issue: { status: "in_progress", assigneeAgentId: lead },
  policy: normalizeIssueExecutionPolicy({ ...policy, stages: policy.stages.map((s, i) =>
    i === 1 ? { ...s, participants: [...s.participants, agent(approver)] } : s) }),
  actor: { agentId: lead }, requestedStatus: "in_review", requestedAssigneePatch: {},
  candidateSubmission: SUBMIT, reviewedCandidate: ECHO,
});

it("preflights downstream approval and accepts configured alternatives", () => {
  expect(() => submit()).toThrow(/No eligible approval/);
  const first = submit(alternate).patch;
  expect(first.assigneeAgentId).toBe(security);
  const next = applyIssueExecutionPolicyTransition({
    issue: { ...first, status: "in_review", assigneeAgentId: security },
    policy: normalizeIssueExecutionPolicy({ ...policy, stages: policy.stages.map((stage, n) =>
      n === 1 ? { ...stage, participants: [...stage.participants, agent(alternate)] } : stage) }),
    actor: { agentId: security }, requestedStatus: "done", requestedAssigneePatch: {}, commentBody: "Approved",
    reviewedCandidate: ECHO,
  });
  expect(next.patch.assigneeAgentId).toBe(alternate);
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("review return over HTTP", () => {
  let db: ReturnType<typeof createDb>;
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID(), issueId = randomUUID(), documentId = randomUUID();
  const revision = randomUUID(), userId = "operator", sha = "f".repeat(40);
  const wake = vi.fn<ReturnType<typeof createHeartbeatQueue>["enqueueWakeup"]>();
  const projectId = randomUUID(), sourceIssueId = randomUUID();
  const patch = "diff --git a/example b/example\n+example\n";
  const diffSha256 = createHash("sha256").update(patch).digest("hex");
  const packet = ["Candidate " + sha, "Diff SHA256 " + diffSha256, "```diff", patch, "```"].join("\n");
  const description = "[Source](/RT/issues/RT-2#document-source) revision " + revision + ".\n" + packet;
  const body = { sourceIssueId, sourceDocumentId: documentId, diffSha256, expectedStatusVersion: 0, stageId: policy.stages[0].id, sourceRevisionId: revision,
    candidateSha: sha, confirmSourceCustody: true };
  const state = {
    status: "pending", currentStageId: policy.stages[0].id, currentStageIndex: 0, currentStageType: "review",
    currentParticipant: { ...agent(security), userId: null }, returnAssignee: { ...agent(lead), userId: null },
    completedStageIds: [], changesRequestedCount: 0, lastDecisionId: null, lastDecisionOutcome: null,
    reviewRequest: { instructions: "Preserve this plan", candidateSha: sha },
    candidate: boundCandidate,
  };
  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("review-return-");
    db = createDb(pg.connectionString);
    await db.insert(authUsers).values({ id: userId, name: "Operator", email: "operator@example.test",
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Routing", issuePrefix: "RT" });
    await db.insert(agents).values([security, lead, executive].map(id => ({
      id, companyId, name: id, role: "engineer", status: "idle", adapterType: "process",
    })));
    await db.insert(projects).values({ id: projectId, name: "Source", companyId });
    await db.insert(issues).values({ id: sourceIssueId, companyId, title: "Source", identifier: "RT-2" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Review source", identifier: "RT-1",
      status: "in_review", responsibleUserId: userId, assigneeAgentId: security, executionState: state, executionPolicy: { ...policy },
      description });
    await db.insert(documents).values({ id: documentId, companyId, latestBody: packet, latestRevisionId: revision });
    await db.insert(documentRevisions).values({ id: revision, companyId, documentId, body: packet,
      revisionNumber: 1, createdByUserId: userId });
    await db.insert(issueDocuments).values({ companyId, documentId, issueId: sourceIssueId, key: "source" });
  }, 90000);
  afterAll(async () => { await pg?.cleanup(); });
  it("serializes claims, preserves the plan and allows each native decision once", async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const actor = req.header("test-actor")!;
      Object.assign(req, { actor: actor === "agent" ? {
        type: "agent", source: "agent_key", agentId: req.header("reviewer") || lead, companyId, runId: req.header("run"),
      } :
        { type: "board", source: "session", userId: actor, isInstanceAdmin: true, companyIds: [companyId] } });
      next();
    });
    app.use("/api", issueRoutes(db, {} as never, { stalledReviewDecisionEnqueueWakeup: wake as never }));
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Missing port");
      const url = "http://127.0.0.1:" + address.port + "/api/v1/issues/" + issueId + "/review-return";
      const claim = async (actor: string, data: typeof body & { resumeAuditId?: string } = body) => {
        const { stdout } = await promisify(execFile)("curl", ["--silent", "--show-error", "--max-time", "10",
          "-H", "test-actor: " + actor, "-H", "Content-Type: application/json", "-d", JSON.stringify(data),
          "-w", "\n%{http_code}", url]);
        const [response, status] = stdout.trim().split("\n");
        return { status: Number(status), data: JSON.parse(response) };
      };
      expect((await claim("agent")).status).toBe(403);
      const link = { companyId, issueId, relatedIssueId: sourceIssueId, type: "blocks" as const };
      await db.insert(issueRelations).values(link);
      expect((await claim(userId)).status).toBe(403); // both projectless
      await db.update(issues).set({ projectId });
      let racingClaim!: ReturnType<typeof claim>;
      await db.transaction(async tx => {
        await tx.delete(issueRelations).where(eq(issueRelations.issueId, issueId));
        racingClaim = claim(userId);
        await vi.waitFor(async () => {
          const rows = await tx.execute(sql`select exists(select 1 from pg_stat_activity
            where pg_backend_pid() = any(pg_blocking_pids(pid))) as waiting`);
          expect(rows[0].waiting).toBe(true);
        }, { timeout: 4000 });
      });
      expect((await racingClaim).status).toBe(403);
      expect((await claim(userId)).status).toBe(403); // unrelated same-project source
      await db.insert(issueRelations).values(link);
      expect((await claim("other")).status).toBe(403);
      const copyId = randomUUID(), copyRevision = randomUUID();
      await db.insert(documents).values({ id: copyId, companyId, latestBody: packet, latestRevisionId: copyRevision });
      await db.insert(documentRevisions).values({ id: copyRevision, companyId, documentId: copyId, body: packet,
        revisionNumber: 1, createdByUserId: "other" });
      await db.insert(issueDocuments).values({ companyId, issueId: sourceIssueId, documentId: copyId, key: "copy" });
      const copied = { ...body, sourceDocumentId: copyId, sourceRevisionId: copyRevision };
      await db.update(issues).set({ description: "See also " + copyRevision + "\n" + description }).where(eq(issues.id, issueId));
      expect((await claim("other", copied)).status).toBe(403);
      await db.update(issues).set({ description: "[Copy](/RT/issues/RT-2#document-copy) revision " +
        copyRevision + "\n" + description }).where(eq(issues.id, issueId));
      expect((await claim("other", copied)).status).toBe(403);
      expect((await claim(userId)).status).toBe(403);
      await db.update(issues).set({ description }).where(eq(issues.id, issueId));
      expect((await claim(userId, { ...body, diffSha256: "0".repeat(64) })).status).toBe(403);
      expect((await claim(userId, { ...body, candidateSha: "" })).status).toBe(400);
      await db.update(documentRevisions).set({ body: "Note about " + sha });
      expect((await claim(userId)).status).toBe(403);
      await db.update(documentRevisions).set({ body: packet });
      expect(await db.select().from(activityLog)).toHaveLength(0);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0])
        .toMatchObject({ statusVersion: 0, executionState: state });
      expect((await claim(userId, { ...body, expectedStatusVersion: 9 })).status).toBe(409);
      expect(wake).not.toHaveBeenCalled();
      // R-1: a claim for another commit must not change the author of a review bound to a different one,
      // even when the review request names no commit.
      const other = { ...state, reviewRequest: { instructions: "Preserve this plan" },
        candidate: { ...boundCandidate, sha: "e".repeat(40) } };
      await db.update(issues).set({ executionState: other }).where(eq(issues.id, issueId));
      expect((await claim(userId)).status).toBe(409);
      expect(await db.select().from(activityLog)).toHaveLength(0);
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0])
        .toMatchObject({ statusVersion: 0, executionState: other });
      await db.update(issues).set({ executionState: state }).where(eq(issues.id, issueId));
      wake.mockRejectedValueOnce(new Error("simulated dispatch outage"));
      const replies = await Promise.all([claim(userId), claim(userId)]);
      expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
      const success = replies.find(r => r.status === 200)!.data;
      expect(success).toMatchObject({ dispatched: false, statusVersion: 1 });
      expect(wake).toHaveBeenCalledTimes(1);
      expect(wake).toHaveBeenCalledWith(security, expect.objectContaining({ idempotencyKey: "review-return:" + success.auditId }));
      const deps = createHeartbeatQueueTestDependencies(db);
      const [reviewer] = await db.select().from(agents).where(eq(agents.id, security));
      deps.getAgent.mockResolvedValue(reviewer);
      deps.instanceSettings.getExperimental.mockResolvedValue({ enableIsolatedWorkspaces: false } as Awaited<ReturnType<typeof deps.instanceSettings.getExperimental>>);
      deps.getSchedulingSuppression.mockResolvedValue({ suppressed: true, reason: "task_drain" });
      deps.getSchedulingSuppression.mockResolvedValueOnce({ suppressed: false, reason: null });
      const queue = createHeartbeatQueue(db, deps);
      wake.mockImplementation(queue.enqueueWakeup);
      const resume = { ...body, resumeAuditId: success.auditId };
      // A delayed original delivery after stage advancement has no prior receipt to deduplicate.
      const [pending] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db.update(issues).set({ executionState: { ...pending.executionState,
        currentStageId: policy.stages[1].id } }).where(eq(issues.id, issueId));
      expect(await queue.enqueueWakeup(...wake.mock.calls[0])).toBeNull();
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
      await db.update(issues).set({ executionState: pending.executionState }).where(eq(issues.id, issueId));
      deps.getSchedulingSuppression.mockResolvedValueOnce({ suppressed: false, reason: null });
      const recovered = await claim(userId, resume);
      await wake.mock.results[1].value;
      expect(recovered.data).toMatchObject({ dispatched: true, auditId: success.auditId });
      const receipts = await db.select().from(agentWakeupRequests);
      expect(receipts).toHaveLength(1);
      expect(receipts[0].agentId).toBe(security);
      expect(deps.executeRun).not.toHaveBeenCalled();
      const [audit] = await db.select().from(activityLog).where(eq(activityLog.id, success.auditId));
      expect(audit.actorId).toBe(userId);
      const [saved] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect(saved.executionState).toEqual({ ...state, returnAssignee: { type: "user", userId, agentId: null } });
      expect(saved.executionPolicy).toEqual(policy);
      const returned = applyIssueExecutionPolicyTransition({ issue: saved, policy, requestedStatus: "in_progress",
        requestedAssigneePatch: {}, actor: { agentId: security }, commentBody: "Needs changes" });
      expect(returned.patch.assigneeUserId).toBe(userId);
      expect(() => applyIssueExecutionPolicyTransition({ issue: { ...saved, status: "in_progress",
        executionState: { ...returned.patch.executionState as object, returnAssignee: state.returnAssignee } },
        policy, requestedStatus: "in_review", requestedAssigneePatch: {}, actor: { agentId: lead },
        candidateSubmission: SUBMIT, reviewedCandidate: ECHO }))
        .toThrow(/No eligible approval/);
      expect(await db.select().from(issueExecutionDecisions)).toHaveLength(0);
      const [queued] = await db.select().from(heartbeatRuns);
      expect(queued.agentId).toBe(security);
      for (const [index, agentId] of [security, lead, executive].entries()) {
        const runId = index === 0 ? queued.id : randomUUID();
        if (index === 0) await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
        else await db.insert(heartbeatRuns).values({ id: runId, agentId, companyId, issueId,
          scopeKind: "issue", status: "running", contextSnapshot: { issueId } });
        const response = await request(server).patch("/api/issues/" + issueId)
          .set("test-actor", "agent").set("reviewer", agentId).set("run", runId)
          .send({ status: "done", comment: "Approved pinned revision", reviewedCandidate: ECHO });
        expect(response.status, JSON.stringify(response.body).slice(0, 400)).toBe(200);
        const decisions = await db.select().from(issueExecutionDecisions);
        expect(decisions).toHaveLength(index + 1);
        expect(decisions).toContainEqual(expect.objectContaining({
          stageId: policy.stages[index].id, actorAgentId: agentId, outcome: "approved",
        }));
        await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
      }
      const [finished] = await db.select().from(issues).where(eq(issues.id, issueId));
      expect((await claim(userId, resume)).status).toBe(409);
      deps.getSchedulingSuppression.mockResolvedValueOnce({ suppressed: false, reason: null });
      expect(await queue.enqueueWakeup(...wake.mock.calls[0])).toBeNull();
      expect(await db.select().from(agentWakeupRequests)).toHaveLength(1);
      expect(finished.status).toBe("done");
      expect(finished.executionState?.status).toBe("completed");
    } finally { server.close(); }
  }, 30000);
});
