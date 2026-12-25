import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import {
  agents, authUsers, companies, companyMemberships, createDb, documentRevisions, documents, heartbeatRuns, issueDocuments,
  inspectMigrations, applyPendingMigrations, issueExecutionDecisions, issues, projects,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY, LOW_TRUST_REVIEW_PRESET, type IssueExecutionPolicy, type IssueExecutionState } from "@paperclipai/shared";
import { insertExecutionDecision } from "../services/execution-decision-record.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { issueService } from "../services/issues.js";
import { resolveReviewCandidateSubmission } from "../services/review-candidate-resolution.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// OSA-1431 on a disposable embedded database with synthetic rows only.
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const SHA3 = "3".repeat(40);
const REPO = "github.com/acme/app";
const here = dirname(fileURLToPath(import.meta.url));
const dbRoot = join(here, "../../../packages/db");

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("OSA-1431 review decision evidence (Postgres)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-decision-evidence-");
    db = createDb(temporary.connectionString);
  }, 120_000);
  afterAll(async () => { await temporary?.cleanup(); });

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Row = typeof issues.$inferSelect;
  const read = async (issueId: string) => (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
  const rowsOf = async (issueId: string) => db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId)).orderBy(issueExecutionDecisions.createdAt, issueExecutionDecisions.id);
  const orderedRows = async (issueId: string) => (await rowsOf(issueId));

  async function fixture(opts: { stages?: number; maxReviewRounds?: number; escalation?: boolean } = {}) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Evidence", issuePrefix: `E${companyId.slice(0, 6)}` });
    const [coder, qa, arch, esc] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.insert(agents).values([coder, qa, arch, esc].map((id) => ({ id, companyId, name: `Agent ${id.slice(0, 4)}`, role: "engineer",
      status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} })));
    const policy = normalizeIssueExecutionPolicy({
      ...(opts.maxReviewRounds ? { maxReviewRounds: opts.maxReviewRounds } : {}),
      stages: [qa, arch].slice(0, opts.stages ?? 1).map((agentId) => ({ type: "review", participants: [{ type: "agent", agentId }] })),
    })!;
    const issueId = randomUUID();
    const owner = `owner-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id: owner, name: owner, email: `${owner}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, status: "active", membershipRole: "owner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Evidence review", status: "in_progress", assigneeAgentId: coder,
      createdByUserId: owner, responsibleUserId: owner, executionPolicy: policy as unknown as Record<string, unknown> });
    return { companyId, issueId, policy, coder, qa, arch, esc, owner, escalation: opts.escalation === true };
  }

  const submission = (sha: string) => ({ kind: "git_commit" as const, sha, repositoryId: REPO, verification: "declared" as const });

  /** What the PATCH route does for a submit: compute from a snapshot, write with the fence. */
  async function submit(f: Fixture, sha: string | { documentRevisionId: string }) {
    const snapshot = await read(f.issueId);
    const policy = f.policy;
    const transition = applyIssueExecutionPolicyTransition({ issue: snapshot, policy, previousPolicy: policy, requestedStatus: "in_review",
      requestedAssigneePatch: {}, actor: { agentId: f.coder },
      candidateSubmission: typeof sha === "string" ? submission(sha)
        : { kind: "document_revision", documentRevisionId: sha.documentRevisionId, verification: "server_verified_document" } });
    return issueService(db).update(f.issueId, { ...transition.patch, status: "in_review", expectedReviewSnapshot: transition.expectedReviewSnapshot,
      expectedExecutionFence: transition.executionFence, actorAgentId: f.coder } as never);
  }

  /** What the PATCH route does for a decision. `order` is where the insert sits relative to the update (route site 1 inserts first). */
  function decide(f: Fixture, snapshot: Row, who: { agentId: string } | { userId: string }, outcome: "approve" | "changes",
    echo: Record<string, unknown>, order: "after" | "before" = "after") {
    const policy = normalizeIssueExecutionPolicy(snapshot.executionPolicy) as IssueExecutionPolicy;
    const transition = applyIssueExecutionPolicyTransition({ issue: snapshot, policy, previousPolicy: policy,
      requestedStatus: outcome === "approve" ? "done" : "in_progress", requestedAssigneePatch: {}, actor: who,
      ...(f.escalation ? { reviewEscalationAgentId: f.esc } : {}), commentBody: outcome === "approve" ? "Approved" : "Needs work", reviewedCandidate: echo } as never);
    return () => db.transaction(async (tx) => {
      const actorAgentId = "agentId" in who ? who.agentId : null;
      const actorUserId = "userId" in who ? who.userId : null;
      const lastDecisionId = transition.decision!.id;
      const nextState = { ...(transition.patch.executionState as IssueExecutionState), lastDecisionId };
      const insert = () => insertExecutionDecision(tx, { id: lastDecisionId, companyId: snapshot.companyId, issueId: snapshot.id,
        stageId: transition.decision!.stageId, stageType: transition.decision!.stageType, outcome: transition.decision!.outcome,
        body: transition.decision!.body, evidence: transition.decision!.evidence, actorAgentId, actorUserId, createdByRunId: null }, nextState);
      // The route locks the issue first; the update below does it too.
      await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, snapshot.id)).for("update");
      if (order === "before") await insert();
      const updated = await issueService(db).update(snapshot.id, { ...transition.patch, executionState: nextState,
        status: typeof transition.patch.status === "string" ? transition.patch.status : (outcome === "approve" ? "done" : "in_progress"),
        expectedReviewSnapshot: transition.expectedReviewSnapshot, expectedExecutionFence: transition.executionFence,
        actorAgentId, actorUserId } as never, tx, []);
      if (order === "after") await insert();
      return updated;
    });
  }
  const approve = async (f: Fixture, agentId: string, sha: string) => decide(f, await read(f.issueId), { agentId }, "approve", { sha })();
  const reject = async (f: Fixture, agentId: string, sha: string) => decide(f, await read(f.issueId), { agentId }, "changes", { sha })();

  describe("the row is a copy of what the transition validated", () => {
    it("an approve's row equals stageCoverage for sha, repository, generation, trust, kind and decisionId", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const pending = (await read(f.issueId)).executionState as unknown as IssueExecutionState;
      await approve(f, f.qa, SHA1);
      const state = (await read(f.issueId)).executionState as unknown as IssueExecutionState;
      const coverage = state.stageCoverage![f.policy.stages[0].id];
      const [row] = await rowsOf(f.issueId);
      expect(row).toMatchObject({ id: coverage.decisionId, outcome: "approved", candidateKind: coverage.candidateKind, candidateSha: coverage.sha,
        candidateRepositoryId: coverage.repositoryId, candidateGeneration: coverage.candidateGeneration, candidateTrust: coverage.trust,
        scopeType: "whole", scopeBaseSha: null, candidateDocumentRevisionId: null, reviewRound: 1,
        reviewAttemptId: pending.reviewAttemptId, stageAttemptId: pending.currentStageAttemptId });
      expect(state.lastDecisionId).toBe(row.id);
    });

    it("a changes_requested row records the candidate under review", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      await reject(f, f.qa, SHA1);
      const [row] = await rowsOf(f.issueId);
      expect(row).toMatchObject({ outcome: "changes_requested", candidateSha: SHA1, candidateGeneration: 1, candidateTrust: "reviewer_attested", scopeType: "whole", reviewRound: 1 });
    });

    it("a document candidate stores the revision id and a null sha; a new revision is a new generation and keeps the old row", async () => {
      const f = await fixture();
      const revisionOn = async () => {
        const documentId = randomUUID(), revisionId = randomUUID();
        await db.insert(documents).values({ id: documentId, companyId: f.companyId, latestBody: "Plan" });
        await db.insert(documentRevisions).values({ id: revisionId, companyId: f.companyId, documentId, revisionNumber: 1, body: "Plan" });
        await db.insert(issueDocuments).values({ companyId: f.companyId, issueId: f.issueId, documentId, key: `plan-${documentId.slice(0, 4)}` });
        return revisionId;
      };
      const [rev1, rev2] = [await revisionOn(), await revisionOn()];
      await submit(f, { documentRevisionId: rev1 });
      await decide(f, await read(f.issueId), { agentId: f.qa }, "changes", { documentRevisionId: rev1 })();
      await submit(f, { documentRevisionId: rev2 });
      await decide(f, await read(f.issueId), { agentId: f.qa }, "approve", { documentRevisionId: rev2 })();
      const rows = await orderedRows(f.issueId);
      expect(rows.map((r) => ({ kind: r.candidateKind, sha: r.candidateSha, rev: r.candidateDocumentRevisionId, generation: r.candidateGeneration, trust: r.candidateTrust })))
        .toEqual([
          { kind: "document_revision", sha: null, rev: rev1, generation: 1, trust: "server_verified_document" },
          { kind: "document_revision", sha: null, rev: rev2, generation: 2, trust: "server_verified_document" },
        ]);
    });

    it("the CHECKs keep the two candidate shapes apart", async () => {
      const f = await fixture();
      const base = { companyId: f.companyId, issueId: f.issueId, stageId: randomUUID(), stageType: "review", outcome: "approved", body: "x" };
      await expect(db.insert(issueExecutionDecisions).values({ ...base, candidateKind: "document_revision", candidateSha: SHA1, candidateDocumentRevisionId: randomUUID() }))
        .rejects.toThrow();
      await expect(db.insert(issueExecutionDecisions).values({ ...base, candidateKind: "git_commit", candidateSha: "abc" })).rejects.toThrow();
      await expect(db.insert(issueExecutionDecisions).values({ ...base, candidateKind: "git_commit", candidateSha: SHA1, candidateDocumentRevisionId: randomUUID() })).rejects.toThrow();
      await expect(db.insert(issueExecutionDecisions).values({ ...base, candidateKind: "other" })).rejects.toThrow();
      await db.insert(issueExecutionDecisions).values({ ...base });
    });

    it("the helper throws and rolls back when an approve's row would disagree with the coverage written with it", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const snapshot = await read(f.issueId);
      const policy = f.policy;
      const t = applyIssueExecutionPolicyTransition({ issue: snapshot, policy, previousPolicy: policy, requestedStatus: "done", requestedAssigneePatch: {},
        actor: { agentId: f.qa }, commentBody: "Approved", reviewedCandidate: { sha: SHA1 } });
      const good = t.patch.executionState as IssueExecutionState;
      const stageId = f.policy.stages[0].id;
      const forged = { ...good, stageCoverage: { [stageId]: { ...good.stageCoverage![stageId], sha: SHA2 } } };
      const input = { id: t.decision!.id, companyId: f.companyId, issueId: f.issueId, stageId, stageType: t.decision!.stageType, outcome: "approved",
        body: "Approved", evidence: t.decision!.evidence, actorAgentId: f.qa, actorUserId: null, createdByRunId: null };
      await expect(db.transaction((tx) => insertExecutionDecision(tx, input, { ...forged, lastDecisionId: input.id }))).rejects.toThrow(/does not match the stage coverage/);
      await expect(db.transaction((tx) => insertExecutionDecision(tx, input, { ...good, stageCoverage: {} }))).rejects.toThrow(/does not match the stage coverage/);
      expect(await rowsOf(f.issueId)).toHaveLength(0);
      await db.transaction((tx) => insertExecutionDecision(tx, input, { ...good, lastDecisionId: input.id }));
      expect(await rowsOf(f.issueId)).toHaveLength(1);
    });

    it("route site 1 inserts before the update: a stale fence rolls its row back", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const snapshot = await read(f.issueId);
      const stale = decide(f, snapshot, { agentId: f.qa }, "approve", { sha: SHA1 }, "before");
      const state = snapshot.executionState as unknown as IssueExecutionState;
      await db.update(issues).set({ executionState: { ...state, candidate: { ...state.candidate!, generation: 2, sha: SHA2 } } }).where(eq(issues.id, f.issueId));
      await expect(stale()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed" } });
      expect(await rowsOf(f.issueId)).toHaveLength(0);
    });
  });

  describe("two decisions at the same time", () => {
    for (const order of ["after", "before"] as const) {
      it(`two approves by the same participant on one stage attempt (insert ${order} the update): one 200, one 409, one row`, async () => {
        const f = await fixture();
        await submit(f, SHA1);
        const snapshot = await read(f.issueId);
        const results = await Promise.allSettled([
          decide(f, snapshot, { agentId: f.qa }, "approve", { sha: SHA1 }, order)(),
          decide(f, snapshot, { agentId: f.qa }, "approve", { sha: SHA1 }, order)(),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
        expect(failed.reason).toMatchObject({ status: 409, details: { code: expect.stringMatching(/^execution_(state|stage)_changed$/) } });
        const rows = await rowsOf(f.issueId);
        expect(rows).toHaveLength(1);
        expect(((await read(f.issueId)).executionState as unknown as IssueExecutionState).lastDecisionId).toBe(rows[0].id);
      });
    }

    it("the unique rule alone refuses a second row on one stage attempt, and the helper turns 23505 into a 409", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const state = (await read(f.issueId)).executionState as unknown as IssueExecutionState;
      const stageId = f.policy.stages[0].id;
      const rowFor = () => ({ companyId: f.companyId, issueId: f.issueId, stageId, stageType: "review", outcome: "changes_requested",
        body: "x", stageAttemptId: state.currentStageAttemptId });
      await db.insert(issueExecutionDecisions).values(rowFor());
      await expect(db.insert(issueExecutionDecisions).values(rowFor())).rejects.toThrow();
      const evidence = { candidate: null, reviewAttemptId: state.reviewAttemptId ?? null, stageAttemptId: state.currentStageAttemptId ?? null };
      await expect(db.transaction((tx) => insertExecutionDecision(tx, { id: randomUUID(), companyId: f.companyId, issueId: f.issueId, stageId,
        stageType: "review", outcome: "changes_requested", body: "x", evidence, actorAgentId: null, actorUserId: null, createdByRunId: null }, null)))
        .rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed", changed: ["stageAttemptId"] } });
      // Null attempts never collide.
      await db.insert(issueExecutionDecisions).values({ ...rowFor(), stageAttemptId: null });
      await db.insert(issueExecutionDecisions).values({ ...rowFor(), stageAttemptId: null });
    });
  });

  describe("two decisions at the same time over HTTP", () => {
    function agentApp(companyId: string, agentId: string, runId: string) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.actor = { type: "agent", source: "agent_jwt", agentId, companyId, runId } as never; next(); });
      app.use("/api", issueRoutes(db, {} as never));
      app.use(errorHandler);
      return app;
    }
    async function runFor(f: Fixture, agentId: string) {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId, status: "running", invocationSource: "assignment",
        contextSnapshot: { issueId: f.issueId } });
      return runId;
    }
    it("two PATCH approves by the same participant sent together: one 200, one 409, one row, last_decision_id is that row", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const app = agentApp(f.companyId, f.qa, await runFor(f, f.qa));
      const send = () => request(app).patch(`/api/issues/${f.issueId}`).send({ status: "done", comment: "Approved", reviewedCandidate: { sha: SHA1 } });
      const responses = await Promise.all([send(), send()]);
      const statuses = responses.map((r) => r.status).sort();
      expect({ statuses, bodies: responses.map((r) => r.body?.details?.code ?? r.body?.error ?? null) }).toMatchObject({ statuses: [200, 409] });
      const loser = responses.find((r) => r.status === 409)!;
      expect(loser.body.details.code).toMatch(/^execution_(state|stage)_changed$/);
      const rows = await rowsOf(f.issueId);
      expect(rows).toHaveLength(1);
      expect(((await read(f.issueId)).executionState as unknown as IssueExecutionState).lastDecisionId).toBe(rows[0].id);
    });
  });

  describe("a decision on an old commit", () => {
    it("an echo of the old sha after a new candidate is bound: 422 candidate_echo_mismatch, no row", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      await reject(f, f.qa, SHA1);
      await submit(f, SHA2);
      await expect(approve(f, f.qa, SHA1)).rejects.toMatchObject({ status: 422, details: { code: "candidate_echo_mismatch" } });
      expect(await rowsOf(f.issueId)).toHaveLength(1);
    });

    it("a submit naming a new sha while a stage is pending: 422 candidate_frozen", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      await expect(submit(f, SHA2)).rejects.toMatchObject({ status: 422, details: { code: "candidate_frozen" } });
      expect(await rowsOf(f.issueId)).toHaveLength(0);
    });

    it("a decision racing a resubmit with a new commit fails the fence and leaves no row", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const stale = decide(f, await read(f.issueId), { agentId: f.qa }, "approve", { sha: SHA1 }, "before");
      await reject(f, f.qa, SHA1);
      await submit(f, SHA2);
      await expect(stale()).rejects.toMatchObject({ status: 409 });
      expect((await rowsOf(f.issueId)).map((r) => r.outcome)).toEqual(["changes_requested"]);
    });

    it("the helper never reads the request: a candidate in the transition input is not what the row stores", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const snapshot = await read(f.issueId);
      // Even a request that names another sha cannot move the row off the server's candidate.
      expect(() => decide(f, snapshot, { agentId: f.qa }, "approve", { sha: SHA2 })).toThrowError(expect.objectContaining({ status: 422, details: expect.objectContaining({ code: "candidate_echo_mismatch" }) }));
      await decide(f, snapshot, { agentId: f.qa }, "approve", { sha: SHA1 })();
      expect((await rowsOf(f.issueId))[0].candidateSha).toBe(SHA1);
    });

    it("a candidate can never be a continuation-summary revision", async () => {
      const f = await fixture();
      const documentId = randomUUID(), revisionId = randomUUID();
      await db.insert(documents).values({ id: documentId, companyId: f.companyId, latestBody: "Summary" });
      await db.insert(documentRevisions).values({ id: revisionId, companyId: f.companyId, documentId, revisionNumber: 1, body: "Summary" });
      await db.insert(issueDocuments).values({ companyId: f.companyId, issueId: f.issueId, documentId, key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY });
      await expect(resolveReviewCandidateSubmission(db, { id: f.issueId, companyId: f.companyId, projectId: null, executionWorkspaceId: null }, { documentRevisionId: revisionId }))
        .rejects.toMatchObject({ status: 422, details: { code: "candidate_document_invalid" } });
    });
  });

  describe("the round", () => {
    const rounds = async (f: Fixture) => (await orderedRows(f.issueId)).map((r) => r.reviewRound);

    it("submit, changes, resubmit, approve gives rounds 1, 2, 3 on one stage", async () => {
      const f = await fixture({ maxReviewRounds: 9 });
      await submit(f, SHA1); await reject(f, f.qa, SHA1);
      await submit(f, SHA2); await reject(f, f.qa, SHA2);
      await submit(f, SHA3); await approve(f, f.qa, SHA3);
      expect(await rounds(f)).toEqual([1, 2, 3]);
      const rows = await orderedRows(f.issueId);
      expect(new Set(rows.map((r) => r.reviewAttemptId)).size).toBe(3);
    });

    it("an escalation agent's decision shares the round of the attempt and has a different stage attempt", async () => {
      const f = await fixture({ maxReviewRounds: 1, escalation: true });
      await submit(f, SHA1);
      await reject(f, f.qa, SHA1);
      await reject(f, f.esc, SHA1);
      const rows = await orderedRows(f.issueId);
      expect(rows.map((r) => r.reviewRound)).toEqual([1, 1]);
      expect(rows[0].reviewAttemptId).toBe(rows[1].reviewAttemptId);
      expect(rows[0].stageAttemptId).not.toBe(rows[1].stageAttemptId);
    });

    it("an owner's ruling on an escalated review shares the round and takes a different stage attempt", async () => {
      const f = await fixture({ maxReviewRounds: 1 });
      await submit(f, SHA1);
      await reject(f, f.qa, SHA1);
      await decide(f, await read(f.issueId), { userId: f.owner }, "approve", { sha: SHA1 })();
      const rows = await orderedRows(f.issueId);
      expect(rows.map((r) => [r.outcome, r.reviewRound])).toEqual([["changes_requested", 1], ["approved", 1]]);
      expect(rows[0].stageAttemptId).not.toBe(rows[1].stageAttemptId);
    });

    it("a state written before R-1 has no review attempt id and gets a null round", async () => {
      const f = await fixture();
      await submit(f, SHA1);
      const state = (await read(f.issueId)).executionState as unknown as IssueExecutionState;
      const { reviewAttemptId: _drop, ...legacy } = state;
      await db.update(issues).set({ executionState: legacy as never }).where(eq(issues.id, f.issueId));
      await reject(f, f.qa, SHA1);
      expect((await rowsOf(f.issueId))[0]).toMatchObject({ reviewRound: null, reviewAttemptId: null });
    });

    it("auto-skip consumes no round: a same-commit resubmit skips the covered stage, whose coverage still names the round-1 row", async () => {
      const f = await fixture({ stages: 2, maxReviewRounds: 9 });
      await submit(f, SHA1);
      await approve(f, f.qa, SHA1);           // stage A, round 1
      await reject(f, f.arch, SHA1);           // stage B, round 1
      await submit(f, SHA1);                   // same commit: stage A is covered and skipped
      const state = (await read(f.issueId)).executionState as unknown as IssueExecutionState;
      expect(state.currentStageId).toBe(f.policy.stages[1].id);
      await approve(f, f.arch, SHA1);          // stage B, round 2
      const rows = await orderedRows(f.issueId);
      expect(rows.map((r) => [r.stageId === f.policy.stages[0].id ? "A" : "B", r.reviewRound])).toEqual([["A", 1], ["B", 1], ["B", 2]]);
      const final = (await read(f.issueId)).executionState as unknown as IssueExecutionState;
      expect(final.stageCoverage![f.policy.stages[0].id].decisionId).toBe(rows[0].id);
    });

    /** Each way the live state is nulled: the next decision is previous + 1 under a different review attempt. */
    const resets: Array<[string, (f: Fixture) => Promise<void>]> = [
      ["policy removed (iep.ts policy edit)", async (f) => {
        const snapshot = await read(f.issueId);
        const t = applyIssueExecutionPolicyTransition({ issue: snapshot, policy: null, previousPolicy: f.policy, requestedAssigneePatch: {}, actor: { userId: "owner-user" } } as never);
        expect(t.patch.executionState).toBeNull();
        await db.update(issues).set({ executionState: null }).where(eq(issues.id, f.issueId));
      }],
      ["board override by the active participant", async (f) => {
        const snapshot = await read(f.issueId);
        const t = applyIssueExecutionPolicyTransition({ issue: snapshot, policy: f.policy, previousPolicy: f.policy, requestedStatus: "blocked",
          requestedAssigneePatch: {}, actor: { agentId: f.qa }, allowBoardOverride: true } as never);
        expect(t.patch.executionState).toBeNull();
        await db.update(issues).set({ executionState: null }).where(eq(issues.id, f.issueId));
      }],
      ["a done or cancelled task reopened", async (f) => {
        await db.update(issues).set({ status: "todo", executionState: null }).where(eq(issues.id, f.issueId));
      }],
      // The four writers below each call the issue service with exactly this patch (the file and line are in the name).
      ["wake-queue reopen (wake-queue/adapters/postgres.ts, status todo, state null)", async (f) => {
        await issueService(db).update(f.issueId, { status: "todo", executionState: null } as never);
      }],
      ["heartbeat blocks the task (heartbeat/queue.ts, status blocked, state null)", async (f) => {
        await issueService(db).update(f.issueId, { status: "blocked", executionState: null } as never);
      }],
      ["heartbeat reopens on a queued comment (heartbeat/queue.ts, status todo, state null)", async (f) => {
        await issueService(db).update(f.issueId, { status: "todo", executionState: null } as never);
      }],
      ["work-intent outbox (work-intent-outbox.ts, status todo, state null)", async (f) => {
        await issueService(db).update(f.issueId, { status: "todo", executionState: null } as never);
      }],
    ];
    for (const [name, reset] of resets) {
      it(`after a reset (${name}) the next decision is previous + 1 on a new review attempt`, async () => {
        const f = await fixture({ maxReviewRounds: 9 });
        await submit(f, SHA1); await reject(f, f.qa, SHA1);
        await submit(f, SHA2);
        await reset(f);
        await db.update(issues).set({ status: "in_progress", assigneeAgentId: f.coder }).where(eq(issues.id, f.issueId));
        await submit(f, SHA2);
        await approve(f, f.qa, SHA2);
        const rows = await orderedRows(f.issueId);
        expect(rows.map((r) => r.reviewRound)).toEqual([1, 2]);
        expect(rows[0].reviewAttemptId).not.toBe(rows[1].reviewAttemptId);
      });
    }
  });

  describe("writers of execution_state", () => {
    it("lists every non-test source file that writes the state, so a new writer is reviewed against the round and attempt rules", () => {
      const root = join(here, "..");
      const pattern = /executionState:\s*null|[A-Za-z_]\.executionState\s*=[^=]|executionState:\s*(monitorDeferralExecutionStateSql|sql`|\{\s*\.\.\.|next|updated|merged)|\.set\(\{[^}]*executionState|execution_state\s*=[^=]/g;
      const found: Record<string, number> = {};
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) { if (name !== "__tests__") walk(path); continue; }
          if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
          const count = (readFileSync(path, "utf8").match(pattern) ?? []).length;
          if (count) found[relative(root, path)] = count;
        }
      };
      walk(root);
      expect(found).toEqual({
        // Nulls the state (reset paths).
        "modules/wake-queue/adapters/postgres.ts": 1,
        "services/heartbeat/queue.ts": 2,
        "services/work-intent-outbox.ts": 1,
        // The transition itself.
        "services/issue-execution-policy.ts": 14,
        // Keeps the review identity, changes unrelated fields (monitor deferral, source capture, return owner).
        "services/heartbeat/issue-monitor-deferral.ts": 1,
        "services/heartbeat/scheduling.ts": 1,
        "services/review-return-owner.ts": 1,
        "services/source-review-handoff.ts": 3,
        // Writes what the transition computed.
        "routes/issues.ts": 4,
        "services/issues.ts": 3,
      });
    });
  });

  describe("the read route", () => {
    function appFor(actor: Express.Request["actor"]) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.actor = actor; next(); });
      app.use("/api", issueRoutes(db, {} as never));
      app.use(errorHandler);
      return app;
    }
    async function member(companyId: string, userId: string) {
      const now = new Date();
      await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "operator" });
      return appFor({ type: "board", source: "session", userId, companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "operator", status: "active" }], isInstanceAdmin: false });
    }

    it("returns decisions newest first without a body, filters and limits, and shows a legacy row as candidate null", async () => {
      const f = await fixture({ maxReviewRounds: 9 });
      const app = await member(f.companyId, `u-${randomUUID()}`);
      await submit(f, SHA1); await reject(f, f.qa, SHA1);
      await submit(f, SHA2); await approve(f, f.qa, SHA2);
      const legacy = randomUUID();
      await db.insert(issueExecutionDecisions).values({ id: legacy, companyId: f.companyId, issueId: f.issueId, stageId: f.policy.stages[0].id,
        stageType: "review", outcome: "approved", body: "old", createdAt: new Date(Date.now() - 86_400_000) });
      const res = await request(app).get(`/api/issues/${f.issueId}/execution-decisions`).expect(200);
      expect(res.body).toHaveLength(3);
      expect(res.body.map((d: { outcome: string; reviewRound: number | null }) => [d.outcome, d.reviewRound])).toEqual([["approved", 2], ["changes_requested", 1], ["approved", null]]);
      expect(res.body[0].candidate).toMatchObject({ kind: "git_commit", sha: SHA2, generation: 2, trust: "reviewer_attested", scope: { type: "whole", baseSha: null } });
      expect(res.body[2]).toMatchObject({ id: legacy, candidate: null, reviewAttemptId: null, stageAttemptId: null });
      for (const d of res.body) expect(d).not.toHaveProperty("body");
      expect((await request(app).get(`/api/issues/${f.issueId}/execution-decisions`).query({ limit: "1" }).expect(200)).body).toHaveLength(1);
      const attempt = res.body[1].reviewAttemptId;
      expect((await request(app).get(`/api/issues/${f.issueId}/execution-decisions`).query({ reviewAttemptId: attempt }).expect(200)).body.map((d: { id: string }) => d.id)).toEqual([res.body[1].id]);
      expect((await request(app).get(`/api/issues/${f.issueId}/execution-decisions`).query({ stageId: randomUUID() }).expect(200)).body).toEqual([]);
      await request(app).get(`/api/issues/${f.issueId}/execution-decisions`).query({ stageId: "nope" }).expect(400);
      await request(app).get(`/api/issues/${f.issueId}/execution-decisions`).query({ limit: "x" }).expect(400);
    });

    it("another company's board user gets exactly 404 and no rows", async () => {
      const f = await fixture();
      await submit(f, SHA1); await reject(f, f.qa, SHA1);
      const other = await fixture();
      const outsider = await member(other.companyId, `u-${randomUUID()}`);
      const res = await request(outsider).get(`/api/issues/${f.issueId}/execution-decisions`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain(SHA1);
    });

    it("an agent of another company is refused, and so is an ordinary agent without read access to a private issue", async () => {
      const f = await fixture();
      await submit(f, SHA1); await reject(f, f.qa, SHA1);
      const other = await fixture();
      const foreignRun = randomUUID();
      await db.insert(heartbeatRuns).values({ id: foreignRun, companyId: other.companyId, agentId: other.coder, status: "running", invocationSource: "assignment",
        contextSnapshot: { issueId: other.issueId } });
      const foreign = appFor({ type: "agent", source: "agent_jwt", agentId: other.coder, companyId: other.companyId, runId: foreignRun } as never);
      const foreignRes = await request(foreign).get(`/api/issues/${f.issueId}/execution-decisions`);
      expect([foreignRes.status, JSON.stringify(foreignRes.body).includes(SHA1)]).toEqual([404, false]);
      // Same company, ordinary agent, no grant on this private task. (Without the privacy flag the company default is open.)
      await db.update(issues).set({ visibility: "private", privacyRootIssueId: f.issueId }).where(eq(issues.id, f.issueId));
      const stranger = randomUUID();
      await db.insert(agents).values({ id: stranger, companyId: f.companyId, name: "Stranger", role: "engineer", status: "active", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {} });
      const strangerRun = randomUUID();
      await db.insert(heartbeatRuns).values({ id: strangerRun, companyId: f.companyId, agentId: stranger, status: "running", invocationSource: "assignment",
        contextSnapshot: { issueId: randomUUID() } });
      const res = await request(appFor({ type: "agent", source: "agent_jwt", agentId: stranger, companyId: f.companyId, runId: strangerRun } as never))
        .get(`/api/issues/${f.issueId}/execution-decisions`);
      expect(JSON.stringify(res.body)).not.toContain(SHA1);
      expect(res.status).toBe(404);
    });

    it("a low-trust agent is denied", async () => {
      const f = await fixture();
      await submit(f, SHA1); await reject(f, f.qa, SHA1);
      const runId = randomUUID();
      const lowTrustAgent = randomUUID();
      await db.insert(agents).values({ id: lowTrustAgent, companyId: f.companyId, name: "Low trust", role: "engineer", status: "active", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: { trustPreset: LOW_TRUST_REVIEW_PRESET, authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId: f.companyId } } } });
      await db.insert(heartbeatRuns).values({ id: runId, companyId: f.companyId, agentId: lowTrustAgent, status: "running", invocationSource: "assignment",
        responsibleUserId: "owner-user", contextSnapshot: { issueId: f.issueId } });
      const lowTrust = appFor({ type: "agent", source: "agent_jwt", agentId: lowTrustAgent, companyId: f.companyId, runId, onBehalfOfUserId: "owner-user",
        onBehalfOfMemberships: [{ companyId: f.companyId, membershipRole: "operator", status: "active" }] });
      const denied = await request(lowTrust).get(`/api/issues/${f.issueId}/execution-decisions`);
      expect(denied.status).toBe(403);
    });
  });

  describe("migration 0584", () => {
    const up = readFileSync(join(dbRoot, "src/migrations/0584_decision_evidence.sql"), "utf8").split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
    const downSql = readFileSync(join(dbRoot, "rollbacks/0584_decision_evidence/rollback.sql"), "utf8");
    // The file is BEGIN/COMMIT for psql; the test driver supplies its own transaction.
    const runDown = () => db.transaction((tx) => tx.execute(sql.raw(downSql.replace(/^BEGIN;$/m, "").replace(/^COMMIT;$/m, ""))));
    const columns = async () => (await db.execute<{ column_name: string }>(sql`select column_name from information_schema.columns where table_name = 'issue_execution_decisions'`)).map((r) => r.column_name);
    const NEW = ["candidate_kind", "candidate_sha", "candidate_repository_id", "candidate_document_revision_id", "candidate_generation", "candidate_trust", "scope_type", "scope_base_sha", "review_attempt_id", "stage_attempt_id", "review_round"];

    it("rollback.sql removes exactly the new columns and keeps the rows; the migration then applies again to a table with rows", async () => {
      const f = await fixture();
      await submit(f, SHA1); await reject(f, f.qa, SHA1);
      expect(await columns()).toEqual(expect.arrayContaining(NEW));
      expect(downSql).toMatch(/^BEGIN;$/m);
      await runDown();
      await runDown(); // idempotent
      const after = await columns();
      for (const column of NEW) expect(after).not.toContain(column);
      expect(after).toEqual(expect.arrayContaining(["id", "issue_id", "stage_id", "outcome", "body"]));
      const kept = await db.execute<{ id: string }>(sql`select id from issue_execution_decisions where issue_id = ${f.issueId}`);
      expect(kept).toHaveLength(1);
      // The old shape takes a row; then the migration is applied on top of it.
      await db.execute(sql`insert into issue_execution_decisions (company_id, issue_id, stage_id, stage_type, outcome, body) values (${f.companyId}, ${f.issueId}, ${randomUUID()}, 'review', 'approved', 'old')`);
      for (const statement of up) await db.execute(sql.raw(statement));
      const rows = await db.execute<{ candidate_sha: string | null; stage_attempt_id: string | null; review_round: number | null }>(sql`select candidate_sha, stage_attempt_id, review_round from issue_execution_decisions where issue_id = ${f.issueId}`);
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toEqual({ candidate_sha: null, stage_attempt_id: null, review_round: null });
      expect(await columns()).toEqual(expect.arrayContaining(NEW));
      // The partial unique index ignores null attempts, and the CHECKs exist.
      await db.execute(sql`insert into issue_execution_decisions (company_id, issue_id, stage_id, stage_type, outcome, body) values (${f.companyId}, ${f.issueId}, ${randomUUID()}, 'review', 'approved', 'again')`);
      const names = (await db.execute<{ conname: string }>(sql`select conname from pg_constraint where conrelid = 'issue_execution_decisions'::regclass and conname like '%_chk'`)).map((r) => r.conname).sort();
      expect(names).toEqual(["issue_execution_decisions_candidate_doc_chk", "issue_execution_decisions_candidate_git_chk", "issue_execution_decisions_candidate_kind_chk"]);
    });

    it("after rollback the real migrator lists 0584 as waiting and applies it again", async () => {
      const f = await fixture();
      const url = temporary.connectionString;
      await runDown(); // from any earlier state, the history row for 0584 is removed with the columns
      const waiting = await inspectMigrations(url);
      expect(waiting.status).toBe("needsMigrations");
      if (waiting.status === "needsMigrations") expect(waiting.pendingMigrations).toContain("0584_decision_evidence.sql");
      await applyPendingMigrations(url);
      expect((await inspectMigrations(url)).status).toBe("upToDate");
      expect(await columns()).toEqual(expect.arrayContaining(NEW));
      await submit(f, SHA1); await reject(f, f.qa, SHA1);
      const rows = await db.execute<{ candidate_sha: string | null }>(sql`select candidate_sha from issue_execution_decisions where issue_id = ${f.issueId}`);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.candidate_sha).toBe(SHA1);
    });
  });
});
