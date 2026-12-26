import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  documentRevisions,
  documents,
  executionWorkspaceRepositories,
  executionWorkspaces,
  issueDocuments,
  issueExecutionDecisions,
  issues,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import type { IssueExecutionPolicy } from "@paperclipai/shared";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { issueService } from "../services/issues.js";
import { resolveReviewCandidateSubmission } from "../services/review-candidate-resolution.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// R-1 (OSA-826) on a disposable embedded database with synthetic rows only.
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("R-1 review binding persistence", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-review-binding-");
    db = createDb(temporary.connectionString);
  }, 120_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function company() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "R-1 fixture", issuePrefix: `R${companyId.slice(0, 6)}` });
    return companyId;
  }

  async function project(companyId: string, repoUrls: string[]) {
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: `Project ${projectId.slice(0, 4)}` });
    for (const repoUrl of repoUrls) {
      await db.insert(projectWorkspaces).values({ id: randomUUID(), companyId, projectId, name: repoUrl, repoUrl });
    }
    return projectId;
  }

  describe("A1. the candidate repository is named by the submitter and accepted only if bound to the task", () => {
    it("multi-repository project: unnamed → refused with the bound ids (OP-F1); a bound name → accepted; an execution-workspace repository → accepted", async () => {
      const companyId = await company();
      const projectId = await project(companyId, ["https://github.com/acme/x.git", "git@github.com:acme/y.git"]);
      const issueId = randomUUID(), workspaceId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Multi-repository task" });
      await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, projectId, sourceIssueId: issueId,
        mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree", name: "ws", repoUrl: "https://github.com/acme/x" });
      await db.insert(executionWorkspaceRepositories).values({ companyId, executionWorkspaceId: workspaceId, repositoryIdentity: "https://github.com/acme/w",
        repoUrl: "https://github.com/acme/w", relativePath: "w", requestKey: randomUUID() });
      await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, issueId));
      const task = { id: issueId, companyId, projectId, executionWorkspaceId: workspaceId };

      await expect(resolveReviewCandidateSubmission(db, task, { candidateSha: SHA1 })).rejects.toMatchObject({
        status: 422, details: { code: "candidate_repository_required", boundRepositories: ["github.com/acme/w", "github.com/acme/x", "github.com/acme/y"] },
      });
      for (const [named, repositoryId] of [["github.com/acme/y", "github.com/acme/y"], ["https://github.com/acme/x", "github.com/acme/x"], ["git@github.com:acme/w.git", "github.com/acme/w"]]) {
        expect(await resolveReviewCandidateSubmission(db, task, { candidateSha: SHA1, candidateRepository: named }))
          .toMatchObject({ repositoryId, verification: "declared" });
      }
    });

    it("a repository of another project, or not a repository at all, is refused with candidate_repository_unbound", async () => {
      const companyId = await company();
      const projectId = await project(companyId, ["https://github.com/acme/x"]);
      await project(companyId, ["https://github.com/mabou7agar/paperclip"]);
      const otherCompanyId = await company();
      await project(otherCompanyId, ["https://github.com/acme/secret"]);
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Single-repository task" });
      const task = { id: issueId, companyId, projectId, executionWorkspaceId: null };

      // The only bound repository is derived when none is named.
      expect(await resolveReviewCandidateSubmission(db, task, { candidateSha: SHA1 })).toMatchObject({ repositoryId: "github.com/acme/x" });
      for (const named of ["github.com/mabou7agar/paperclip", "https://github.com/acme/secret", "not a repository"]) {
        await expect(resolveReviewCandidateSubmission(db, task, { candidateSha: SHA1, candidateRepository: named }))
          .rejects.toMatchObject({ status: 422, details: { code: "candidate_repository_unbound" } });
      }
    });
  });

  it("OP-F1: a SHA on a task with no bound repository is refused with candidate_repository_unbound", async () => {
    const companyId = await company();
    const projectId = await project(companyId, []);
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Repository-less task" });
    for (const task of [{ id: issueId, companyId, projectId, executionWorkspaceId: null }, { id: issueId, companyId, projectId: null, executionWorkspaceId: null }]) {
      await expect(resolveReviewCandidateSubmission(db, task, { candidateSha: SHA1 }))
        .rejects.toMatchObject({ status: 422, details: { code: "candidate_repository_unbound", boundRepositories: [] } });
    }
  });

  it("4. a document revision must belong to a document on this task in this company", async () => {
    const companyId = await company();
    const otherCompanyId = await company();
    const [issueId, otherIssueId, foreignIssueId] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Document task" },
      { id: otherIssueId, companyId, title: "Another task" },
      { id: foreignIssueId, companyId: otherCompanyId, title: "Another company's task" },
    ]);
    const revisionOn = async (owner: string, ownerIssueId: string) => {
      const documentId = randomUUID(), revisionId = randomUUID();
      await db.insert(documents).values({ id: documentId, companyId: owner, latestBody: "Plan" });
      await db.insert(documentRevisions).values({ id: revisionId, companyId: owner, documentId, revisionNumber: 1, body: "Plan" });
      await db.insert(issueDocuments).values({ companyId: owner, issueId: ownerIssueId, documentId, key: `plan-${documentId.slice(0, 4)}` });
      return revisionId;
    };
    const task = { id: issueId, companyId, projectId: null, executionWorkspaceId: null };
    const own = await revisionOn(companyId, issueId);
    expect(await resolveReviewCandidateSubmission(db, task, { documentRevisionId: own }))
      .toEqual({ kind: "document_revision", documentRevisionId: own, verification: "server_verified_document" });
    for (const revision of [await revisionOn(companyId, otherIssueId), await revisionOn(otherCompanyId, foreignIssueId), randomUUID()]) {
      await expect(resolveReviewCandidateSubmission(db, task, { documentRevisionId: revision }))
        .rejects.toMatchObject({ status: 422, details: { code: "candidate_document_invalid" } });
    }
    await expect(resolveReviewCandidateSubmission(db, task, { documentRevisionId: own, candidateSha: SHA1 }))
      .rejects.toMatchObject({ status: 422, details: { code: "candidate_ambiguous" } });
  });

  describe("R12-1. a submit deferred to the locked capture is refused when no capture happens under the lock", () => {
    async function deferredSubmit(previous: "none" | "changes_requested") {
      const companyId = await company();
      const projectId = await project(companyId, ["https://github.com/acme/app"]);
      const [coderId, qaId] = [randomUUID(), randomUUID()];
      await db.insert(agents).values([coderId, qaId].map((id) => ({
        id, companyId, name: `Agent ${id.slice(0, 4)}`, role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      })));
      const policy = normalizeIssueExecutionPolicy({ stages: [{ type: "review", participants: [{ type: "agent", agentId: qaId }] }] })!;
      const draft = { status: "in_progress", assigneeAgentId: coderId, assigneeUserId: null, responsibleUserId: "owner-user",
        executionPolicy: policy, executionState: null as Record<string, unknown> | null };
      if (previous === "changes_requested") {
        // Reviewed once at SHA1, then sent back: a stale candidate is on the row.
        const submitted = applyIssueExecutionPolicyTransition({ issue: draft, policy, requestedStatus: "in_review", requestedAssigneePatch: {},
          actor: { agentId: coderId }, candidateSubmission: { kind: "git_commit", sha: SHA1, repositoryId: "github.com/acme/app", verification: "declared" } });
        const pending = { ...draft, status: "in_review", assigneeAgentId: qaId, executionState: submitted.patch.executionState as Record<string, unknown> };
        const rejected = applyIssueExecutionPolicyTransition({ issue: pending, policy, requestedStatus: "in_progress", requestedAssigneePatch: {},
          actor: { agentId: qaId }, commentBody: "Needs work" });
        draft.executionState = rejected.patch.executionState as Record<string, unknown>;
      }
      const issueId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Deferred capture", status: "in_progress", assigneeAgentId: coderId,
        createdByUserId: "owner-user", responsibleUserId: "owner-user",
        executionPolicy: policy as unknown as Record<string, unknown>, executionState: draft.executionState });
      // The route's provisional transition when its pre-check saw capture enabled.
      const transition = applyIssueExecutionPolicyTransition({ issue: draft, policy, requestedStatus: "in_review", requestedAssigneePatch: {},
        actor: { agentId: coderId }, deferCandidateCapture: true });
      expect(transition.candidateCaptureDeferred).toBe(true);
      const before = (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
      const write = (candidateCaptureRequired: boolean) => issueService(db).update(issueId, { ...transition.patch, status: "in_review",
        expectedExecutionFence: transition.executionFence, actorAgentId: coderId, candidateCaptureRequired } as never);
      return { issueId, before, write };
    }

    const saved = process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG;
    afterAll(() => { if (saved === undefined) delete process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG; else process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG = saved; });

    for (const previous of ["none", "changes_requested"] as const) {
      it(`capture configuration removed before the lock (previous state: ${previous}): 409, nothing written`, async () => {
        delete process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG;
        const f = await deferredSubmit(previous);
        await expect(f.write(true)).rejects.toMatchObject({ status: 409, details: { code: "review_candidate_capture_unavailable", reason: "capture_unavailable_at_lock" } });
        const after = (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
        expect({ status: after.status, assigneeAgentId: after.assigneeAgentId, executionState: after.executionState })
          .toEqual({ status: f.before.status, assigneeAgentId: f.before.assigneeAgentId, executionState: f.before.executionState });
      });
    }

    it("project binding removed from the capture configuration before the lock: 409, nothing written", async () => {
      const dir = await mkdtemp(join(tmpdir(), "r12-capture-"));
      try {
        const config = join(dir, "source-memory.json");
        await writeFile(config, JSON.stringify({ version: 1, bindings: [] }));
        process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG = config;
        const f = await deferredSubmit("none");
        await expect(f.write(true)).rejects.toMatchObject({ status: 409, details: { reason: "capture_unavailable_at_lock" } });
        expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!.executionState).toEqual(f.before.executionState);
      } finally {
        delete process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG;
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("control: without the R12-1 flag the same write persists a pending stage with no candidate (the defect)", async () => {
      delete process.env.PAPERCLIP_SOURCE_MEMORY_CONFIG;
      const f = await deferredSubmit("none");
      const written = await f.write(false);
      expect(written!.executionState).toMatchObject({ status: "pending" });
      expect((written!.executionState as Record<string, unknown>).candidate ?? null).toBeNull();
    });
  });

  describe("11. X03 fence under the row lock: a stale transition is a 409 with no decision row and no state change", () => {
    async function pendingReview(guarded: boolean) {
      const companyId = await company();
      const [coderId, qaId, archId, extraId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await db.insert(agents).values([coderId, qaId, archId, extraId].map((id) => ({
        id, companyId, name: `Agent ${id.slice(0, 4)}`, role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      })));
      const policy = normalizeIssueExecutionPolicy({
        ...(guarded ? { reviewGuard: { mode: "progress", maxStalledRounds: 3 } } : {}),
        stages: [
          { type: "review", participants: [{ type: "agent", agentId: qaId }] },
          { type: "review", participants: [{ type: "agent", agentId: archId }] },
        ],
      })!;
      const issueId = randomUUID();
      const submitted = applyIssueExecutionPolicyTransition({
        issue: { status: "in_progress", assigneeAgentId: coderId, responsibleUserId: "owner-user", executionPolicy: policy, executionState: null },
        policy, requestedStatus: "in_review", requestedAssigneePatch: {}, actor: { agentId: coderId },
        candidateSubmission: { kind: "git_commit", sha: SHA1, repositoryId: "github.com/acme/app", verification: "declared" },
      });
      await db.insert(issues).values({ id: issueId, companyId, title: "Fenced review", status: "in_review", assigneeAgentId: qaId,
        createdByUserId: "owner-user", responsibleUserId: "owner-user",
        executionPolicy: policy as unknown as Record<string, unknown>, executionState: submitted.patch.executionState as Record<string, unknown> });
      return { companyId, issueId, policy, coderId, qaId, archId, extraId };
    }

    const read = async (issueId: string) => (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
    const decisionsOf = async (issueId: string) => db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));

    /** What the PATCH route does: compute from a snapshot, then update and record the decision in one transaction. */
    function decide(snapshot: Awaited<ReturnType<typeof read>>, actorAgentId: string, requestedStatus: "done" | "in_progress") {
      const policy = normalizeIssueExecutionPolicy(snapshot.executionPolicy) as IssueExecutionPolicy;
      const transition = applyIssueExecutionPolicyTransition({
        issue: snapshot, policy, previousPolicy: policy, requestedStatus, requestedAssigneePatch: {},
        actor: { agentId: actorAgentId }, commentBody: requestedStatus === "done" ? "Approved" : "Needs work",
        reviewedCandidate: { sha: SHA1 },
      });
      return () => db.transaction(async (tx) => {
        const updated = await issueService(db).update(snapshot.id, {
          ...transition.patch,
          status: typeof transition.patch.status === "string" ? transition.patch.status : requestedStatus,
          expectedReviewSnapshot: transition.expectedReviewSnapshot,
          expectedExecutionFence: transition.executionFence,
          actorAgentId,
        }, tx);
        await tx.insert(issueExecutionDecisions).values({ id: transition.decision!.id, companyId: snapshot.companyId, issueId: snapshot.id,
          stageId: transition.decision!.stageId, stageType: transition.decision!.stageType, actorAgentId,
          outcome: transition.decision!.outcome, body: transition.decision!.body });
        return updated;
      });
    }

    for (const guarded of [false, true]) {
      const label = `reviewGuard ${guarded ? "present" : "absent"}`;

      it(`approve vs request_changes from the same state, then a duplicate approve (${label})`, async () => {
        const f = await pendingReview(guarded);
        const snapshot = await read(f.issueId);
        const approve = decide(snapshot, f.qaId, "done");
        const reject = decide(snapshot, f.qaId, "in_progress");
        const approved = await approve();
        expect(approved).toMatchObject({ assigneeAgentId: f.archId, status: "in_review" });
        const afterApprove = await read(f.issueId);
        await expect(reject()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed" } });
        await expect(approve()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed" } });
        expect(await decisionsOf(f.issueId)).toHaveLength(1);
        expect((await read(f.issueId)).executionState).toEqual(afterApprove.executionState);
      });

      it(`approve racing a candidate generation change (${label})`, async () => {
        const f = await pendingReview(guarded);
        const snapshot = await read(f.issueId);
        const approve = decide(snapshot, f.qaId, "done");
        const state = snapshot.executionState as Record<string, unknown> & { candidate: Record<string, unknown> };
        const changed = { ...state, candidate: { ...state.candidate, generation: 2, sha: SHA2 } };
        await db.update(issues).set({ executionState: changed }).where(eq(issues.id, f.issueId));
        await expect(approve()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed", changed: ["generation"] } });
        expect(await decisionsOf(f.issueId)).toHaveLength(0);
        expect((await read(f.issueId)).executionState).toEqual(changed);
      });

      it(`R1-SR-F1: approve racing a later-stage insertion that keeps the pending stage unchanged (${label})`, async () => {
        const f = await pendingReview(guarded);
        const snapshot = await read(f.issueId);
        const approve = decide(snapshot, f.qaId, "done");
        // A new required stage is added after the others; the pending stage's id and participants are unchanged.
        const extended = normalizeIssueExecutionPolicy({ ...f.policy, stages: [...f.policy.stages,
          { type: "approval", participants: [{ type: "user", userId: "owner-user" }] }] });
        await db.update(issues).set({ executionPolicy: extended as unknown as Record<string, unknown> }).where(eq(issues.id, f.issueId));
        await expect(approve()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed", changed: ["policyKey"] } });
        expect(await decisionsOf(f.issueId)).toHaveLength(0);
        expect((await read(f.issueId)).executionState).toEqual(snapshot.executionState);
      });

      it(`R1-SR-F1: a delayed approval after reject → same-SHA resubmit is refused (${label})`, async () => {
        const f = await pendingReview(guarded);
        const snapshot = await read(f.issueId);
        const staleApprove = decide(snapshot, f.qaId, "done");
        await decide(snapshot, f.qaId, "in_progress")();
        // The author resubmits the same SHA, which returns to the same reviewer at the same stage and generation.
        const returned = await read(f.issueId);
        const policy = normalizeIssueExecutionPolicy(returned.executionPolicy) as IssueExecutionPolicy;
        const resubmit = applyIssueExecutionPolicyTransition({ issue: returned, policy, previousPolicy: policy,
          requestedStatus: "in_review", requestedAssigneePatch: {}, actor: { agentId: f.coderId },
          candidateSubmission: { kind: "git_commit", sha: SHA1, repositoryId: "github.com/acme/app", verification: "declared" } });
        await issueService(db).update(f.issueId, { ...resubmit.patch, expectedReviewSnapshot: resubmit.expectedReviewSnapshot,
          expectedExecutionFence: resubmit.executionFence, actorAgentId: f.coderId });
        const current = await read(f.issueId);
        expect(current).toMatchObject({ status: "in_review", assigneeAgentId: f.qaId });
        expect(current.executionState).toMatchObject({ status: "pending", currentStageId: f.policy.stages[0].id, candidate: { generation: 1 } });
        await expect(staleApprove()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed" } });
        // Only the request-changes decision exists; the stale approval wrote nothing.
        expect((await decisionsOf(f.issueId)).map((decision) => decision.outcome)).toEqual(["changes_requested"]);
        expect((await read(f.issueId)).executionState).toEqual(current.executionState);
      });

      it(`approve racing a policy edit to the pending stage (${label})`, async () => {
        const f = await pendingReview(guarded);
        const snapshot = await read(f.issueId);
        const approve = decide(snapshot, f.qaId, "done");
        const edited = normalizeIssueExecutionPolicy({ ...f.policy, stages: [
          { ...f.policy.stages[0], participants: [...f.policy.stages[0].participants, { type: "agent", agentId: f.extraId }] },
          f.policy.stages[1],
        ] });
        await db.update(issues).set({ executionPolicy: edited as unknown as Record<string, unknown> }).where(eq(issues.id, f.issueId));
        await expect(approve()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed", changed: expect.arrayContaining(["stagePolicyKey", "policyKey"]) } });
        expect(await decisionsOf(f.issueId)).toHaveLength(0);
        expect((await read(f.issueId)).executionState).toEqual(snapshot.executionState);
      });

      describe(`SR-834-1: reassignments while changes are requested (${label})`, () => {
        /** A approved by qa, then B (arch) requested changes: author coder, qa's approval of A on the row. */
        async function changesRequested() {
          const f = await pendingReview(guarded);
          await decide(await read(f.issueId), f.qaId, "done")();
          await decide(await read(f.issueId), f.archId, "in_progress")();
          const snapshot = await read(f.issueId);
          expect(snapshot.executionState).toMatchObject({ status: "changes_requested", returnAssignee: { agentId: f.coderId },
            stageCoverage: { [f.policy.stages[0].id]: { actorAgentId: f.qaId } } });
          return { ...f, snapshot };
        }
        /** What the PATCH route does for an assignee-only change by the lead. */
        function reassign(snapshot: Awaited<ReturnType<typeof read>>, agentId: string) {
          const policy = normalizeIssueExecutionPolicy(snapshot.executionPolicy) as IssueExecutionPolicy;
          const transition = applyIssueExecutionPolicyTransition({ issue: snapshot, policy, previousPolicy: policy,
            requestedAssigneePatch: { assigneeAgentId: agentId, assigneeUserId: null }, actor: { userId: "owner-user" } });
          expect(transition.patch.executionState).toBeDefined();
          return () => issueService(db).update(snapshot.id, { ...transition.patch, assigneeAgentId: agentId,
            expectedReviewSnapshot: transition.expectedReviewSnapshot, expectedExecutionFence: transition.executionFence });
        }

        it("two reassignments computed from the same snapshot: the second conflicts and the first's author history and dropped approval stay", async () => {
          const f = await changesRequested();
          const toQa = reassign(f.snapshot, f.qaId);
          const toExtra = reassign(f.snapshot, f.extraId);
          await toQa();
          const afterFirst = await read(f.issueId);
          expect(afterFirst.executionState).toMatchObject({ returnAssignee: { agentId: f.qaId }, priorAuthors: [{ agentId: f.coderId }], stageCoverage: {} });
          await expect(toExtra()).rejects.toMatchObject({ status: 409,
            details: { code: "execution_state_changed", changed: expect.arrayContaining(["authorsKey", "coverageKey"]) } });
          const after = await read(f.issueId);
          expect({ assigneeAgentId: after.assigneeAgentId, executionState: after.executionState })
            .toEqual({ assigneeAgentId: f.qaId, executionState: afterFirst.executionState });
        });

        it("A→B→A: a reassignment computed before the round trip still conflicts", async () => {
          const f = await changesRequested();
          const stale = reassign(f.snapshot, f.extraId);
          await reassign(f.snapshot, f.qaId)();
          await reassign(await read(f.issueId), f.coderId)();
          const roundTrip = await read(f.issueId);
          expect(roundTrip.executionState).toMatchObject({ returnAssignee: { agentId: f.coderId }, priorAuthors: [{ agentId: f.qaId }], stageCoverage: {} });
          await expect(stale()).rejects.toMatchObject({ status: 409, details: { code: "execution_state_changed", changed: expect.arrayContaining(["authorsKey"]) } });
          expect((await read(f.issueId)).executionState).toEqual(roundTrip.executionState);
        });
      });
    }
  });
});
