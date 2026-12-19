import { randomUUID } from "node:crypto";
import { pendingBlockInput } from "../services/issue-question-context.js";
import { answeredQuestionWakeKey, isSelfParkedOnAnsweredQuestion } from "../services/blocked-task-question-answer.js";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, approvals, issueApprovals, companies, companyMemberships, createDb, heartbeatRuns, issueQuestionResponseDeliveries,
  issues, issueThreadInteractions,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import {
  ANSWER_CONTINUATION_HELD, ANSWER_CONTINUATION_RELEASED, ANSWER_CONTINUATION_SUPERSEDED, settleHeldAnswerContinuations,
} from "../services/blocked-task-question-answer.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("agent self-park and held answers (synthetic events)", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-self-park-");
    db = createDb(temporary.connectionString);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  async function fixture(options: { status?: string } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), runId = randomUUID();
    const issueId = randomUUID(), interactionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Synthetic self-park", issuePrefix: `S${companyId.slice(0, 7)}`,
      defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values([agentId, otherAgentId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Synthetic worker" : "Synthetic lead", role: "engineer",
      adapterType: "process", adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: false } }, permissions: {},
    })));
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status: options.status ?? "in_progress", assigneeAgentId: agentId,
      responsibleUserId: "responsible-user" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", contextSnapshot: { issueId } });
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId, kind: "ask_user_questions", status: "answered",
      createdByAgentId: agentId, addresseeAgentId: otherAgentId, resolvedByAgentId: otherAgentId, resolvedAt: new Date(),
      sourceRunId: runId,
      payload: { version: 1, questions: [{ id: "q", prompt: "Which?", selectionMode: "single", required: true, options: [{ id: "a", label: "A" }] }] },
      result: { version: 1, answers: [{ questionId: "q", optionIds: ["a"] }] },
    });
    const app = (actor: "agent" | "board" = "agent") => {
      const server = express();
      server.use(express.json());
      server.use((req, _res, next) => {
        (req as any).actor = actor === "agent"
          ? { type: "agent", source: "agent_key", companyId, agentId, runId }
          : { type: "board", source: "session", userId: "responsible-user", companyIds: [companyId] };
        next();
      });
      server.use("/api", issueRoutes(db, {} as any, {}));
      server.use(errorHandler);
      return server;
    };
    const selfPark = { status: "blocked", unblockDescriptor: { owner: { agentId }, action: `Await the answer to ${interactionId}` } };
    return { companyId, agentId, otherAgentId, runId, issueId, interactionId, app, selfPark };
  }

  async function issueRow(issueId: string) {
    return (await db.select().from(issues).where(eq(issues.id, issueId)))[0];
  }

  async function updatedRows(issueId: string) {
    return db.select().from(activityLog).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.updated")));
  }

  async function pendingFixture(status = "in_progress") {
    const f = await fixture({status});
    await db.update(issueThreadInteractions).set({
      status: "pending", resolvedAt: null, resolvedByAgentId: null, result: null, continuationPolicy: "wake_assignee",
    }).where(eq(issueThreadInteractions.id, f.interactionId));
    return f;
  }

  it("binds a single addressed question to its own worker and accepts only its original delivery key", async () => {
    const f = await pendingFixture();
    const response = await request(f.app()).patch(`/api/issues/${f.issueId}`).send({status: "blocked"}).expect(200);
    expect(response.body).toMatchObject({ status: "blocked", id: f.issueId });
    expect((await updatedRows(f.issueId))[0].details).toMatchObject(f.selfPark);
    await db.update(heartbeatRuns).set({status: "succeeded"}).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issueThreadInteractions).set({status: "answered", resolvedAt: new Date(),
      resolvedByAgentId: f.otherAgentId, result: {version: 1, answers: [{questionId: "q", optionIds: ["a"]}]},
    }).where(eq(issueThreadInteractions.id, f.interactionId));
    const input = {companyId: f.companyId, issueId: f.issueId, agentId: f.agentId,
      contextSnapshot: {source: "issue.interaction.respond", wakeReason: "issue_commented", mutation: "interaction",
        interactionKind: "ask_user_questions", interactionStatus: "answered", interactionId: f.interactionId},
      idempotencyKey: answeredQuestionWakeKey(f.interactionId)};
    expect(await isSelfParkedOnAnsweredQuestion(db, input)).toBe(true);
    expect(await isSelfParkedOnAnsweredQuestion(db, {...input, idempotencyKey: "replay"})).toBe(false);
  });

  it("does not guess across agents, source runs, explicit waits or multiple pending interactions", async () => {
    const f = await pendingFixture();
    const read = () => pendingBlockInput(db, f.companyId, f.issueId);
    expect((await read()).selfWait(f.otherAgentId, f.runId)).toBeUndefined();
    expect((await read()).selfWait(f.agentId, randomUUID())).toBeUndefined();
    const [q] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, f.interactionId));
    await db.insert(issueThreadInteractions).values({...q, id: randomUUID(), idempotencyKey: null});
    expect((await read()).selfWait(f.agentId, f.runId)).toBeUndefined();
  });

  it("respects an explicit descriptor even when a single question is eligible", async () => {
    const f = await pendingFixture();
    const explicit = {owner: {agentId: f.agentId}, action: "Await independent validation"};
    await request(f.app()).patch(`/api/issues/${f.issueId}`).send({status: "blocked", unblockDescriptor: explicit}).expect(200);
    expect((await updatedRows(f.issueId))[0].details).toMatchObject({unblockDescriptor: explicit});
  });

  it("leaves document questions, disabled continuations and authority requests unbound", async () => {
    const f = await pendingFixture();
    for (const patch of [
      { payload: {version: 1, target: {type: "issue_document"}} },
      { payload: {version: 1, toolAction: {}} },
      { payload: {version: 1}, continuationPolicy: "none" },
    ]) {
      await db.update(issueThreadInteractions).set(patch as never).where(eq(issueThreadInteractions.id, f.interactionId));
      const input = await pendingBlockInput(db, f.companyId, f.issueId);
      expect(input.pending).toBe(true);
      expect(input.selfWait(f.agentId, f.runId)).toBeUndefined();
    }
  });

  it.each(["approval", "dependency", "board", "todo", "user", "self"])(
    "does not infer a question wait for %s", async (reason) => {
      const f = await pendingFixture(reason === "todo" ? "todo" : "in_progress");
      const {companyId, issueId, interactionId} = f;
      const body: {status: string; blockedByIssueIds?: string[]} = {status: "blocked"};
      if (reason === "approval") {
        const approvalId = randomUUID();
        await db.insert(approvals).values({id: approvalId, companyId, type: "hire_agent", payload: {}});
        await db.insert(issueApprovals).values({companyId, issueId, approvalId});
      }
      if (reason === "dependency") {
        const id = randomUUID();
        await db.insert(issues).values({id, companyId, title: "Dependency", status: "todo"});
        body.blockedByIssueIds = [id];
      }
      if (reason === "user" || reason === "self") {
        await db.update(issueThreadInteractions).set({
          addresseeUserId: reason === "user" ? "responsible-user" : null,
          addresseeAgentId: reason === "self" ? f.agentId : null,
        }).where(eq(issueThreadInteractions.id, interactionId));
      }
      await request(f.app(reason === "board" ? "board" : "agent")).patch(`/api/issues/${issueId}`).send(body).expect(200);
      expect((await updatedRows(issueId))[0].details).not.toHaveProperty("unblockDescriptor");
    });

  it("commits the self-park and its activity row, with actor, run and status version, together", async () => {
    const f = await fixture();
    const response = await request(f.app()).patch(`/api/issues/${f.issueId}`).send(f.selfPark);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const issue = await issueRow(f.issueId);
    expect(issue.status).toBe("blocked");
    const rows = await updatedRows(f.issueId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "agent", actorId: f.agentId, agentId: f.agentId, runId: f.runId });
    expect(rows[0].details).toMatchObject({ status: "blocked", statusVersion: issue.statusVersion, unblockDescriptor: f.selfPark.unblockDescriptor });
  });

  it("rolls the self-park back when its activity row can't be written", async () => {
    const f = await fixture();
    await db.execute(sql`create function reject_synthetic_self_park() returns trigger language plpgsql as $$
      begin if NEW.action = 'issue.updated' and NEW.details->>'status' = 'blocked' then
        raise exception 'synthetic activity write rejected'; end if; return NEW; end $$`);
    await db.execute(sql`create trigger reject_synthetic_self_park before insert on activity_log
      for each row execute function reject_synthetic_self_park()`);
    let response;
    try {
      response = await request(f.app()).patch(`/api/issues/${f.issueId}`).send(f.selfPark);
    } finally {
      await db.execute(sql`drop trigger reject_synthetic_self_park on activity_log`);
      await db.execute(sql`drop function reject_synthetic_self_park()`);
    }
    expect(response.status).toBe(500);
    // Intended behaviour change: the park and its record are one write.
    expect((await issueRow(f.issueId)).status).toBe("in_progress");
    expect(await updatedRows(f.issueId)).toHaveLength(0);
  });

  it("keeps the post-commit record, without a status version, when the board blocks the task", async () => {
    const f = await fixture();
    const response = await request(f.app("board")).patch(`/api/issues/${f.issueId}`)
      .send({ status: "blocked", unblockDescriptor: { owner: "board", action: "Await review" } });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const rows = await updatedRows(f.issueId);
    expect(rows).toHaveLength(1);
    expect(rows[0].details).not.toHaveProperty("statusVersion");
  });

  async function holdAnswer(f: Awaited<ReturnType<typeof fixture>>, deliveryStatus = "fallback_queued") {
    const heldRunId = randomUUID(), wakeId = randomUUID();
    await db.insert(issueQuestionResponseDeliveries).values({
      companyId: f.companyId, issueId: f.issueId, interactionId: f.interactionId, sourceRunId: f.runId,
      correlationId: `question-response:${f.interactionId}`, payloadSha256: "synthetic", status: deliveryStatus,
      deliveryMode: deliveryStatus === "fallback_queued" ? "wake_fallback" : null,
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeId, companyId: f.companyId, agentId: f.agentId, source: "automation", triggerDetail: "system",
      reason: "issue_commented", status: "cancelled", error: ANSWER_CONTINUATION_HELD,
      idempotencyKey: `question-response:${f.interactionId}`, payload: { issueId: f.issueId, interactionId: f.interactionId },
      requestedByActorType: "agent", requestedByActorId: f.otherAgentId,
    });
    await db.insert(heartbeatRuns).values({ id: heldRunId, companyId: f.companyId, agentId: f.agentId, status: "cancelled",
      errorCode: "answer_continuation_held", wakeupRequestId: wakeId, contextSnapshot: { issueId: f.issueId } });
    return wakeId;
  }

  async function wakeError(id: string) {
    return (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0].error;
  }

  async function deliveryStatus(interactionId: string) {
    return (await db.select().from(issueQuestionResponseDeliveries)
      .where(eq(issueQuestionResponseDeliveries.interactionId, interactionId)))[0];
  }

  it("keeps a held answer while the task stays blocked", async () => {
    const f = await fixture({ status: "blocked" });
    const wakeId = await holdAnswer(f);
    expect(await settleHeldAnswerContinuations(db, { companyId: f.companyId, issueId: f.issueId }))
      .toEqual({ released: [], superseded: [] });
    expect(await wakeError(wakeId)).toBe(ANSWER_CONTINUATION_HELD);
    expect((await deliveryStatus(f.interactionId)).status).toBe("fallback_queued");
  });

  it("releases a held answer exactly once when the block is released", async () => {
    const f = await fixture({ status: "blocked" });
    const wakeId = await holdAnswer(f);
    const response = await request(f.app()).patch(`/api/issues/${f.issueId}`).send({ status: "todo" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(await wakeError(wakeId)).toBe(ANSWER_CONTINUATION_RELEASED);
    expect(await deliveryStatus(f.interactionId)).toMatchObject({ status: "pending", lastErrorCode: ANSWER_CONTINUATION_RELEASED });
    // Concurrent and repeated settlement after the release find nothing left to release.
    const again = await Promise.all([0, 1].map(() => settleHeldAnswerContinuations(db, { companyId: f.companyId, issueId: f.issueId })));
    expect(again).toEqual([{ released: [], superseded: [] }, { released: [], superseded: [] }]);
  });

  it("releases one held answer once under concurrent settlement", async () => {
    const f = await fixture({ status: "blocked" });
    const wakeId = await holdAnswer(f);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));
    const results = await Promise.all([0, 1, 2].map(() => settleHeldAnswerContinuations(db, { companyId: f.companyId, issueId: f.issueId })));
    expect(results.flatMap(result => result.released)).toEqual([wakeId]);
  });

  it.each(["reassigned", "done", "cancelled", "backlog"])("supersedes a held answer when the task is %s", async change => {
    const f = await fixture({ status: "blocked" });
    const wakeId = await holdAnswer(f);
    await db.update(issues).set(change === "reassigned" ? { assigneeAgentId: f.otherAgentId } : { status: change })
      .where(eq(issues.id, f.issueId));
    expect(await settleHeldAnswerContinuations(db, { companyId: f.companyId, issueId: f.issueId }))
      .toEqual({ released: [], superseded: [wakeId] });
    expect(await wakeError(wakeId)).toBe(ANSWER_CONTINUATION_SUPERSEDED);
    expect((await deliveryStatus(f.interactionId)).status).toBe("fallback_queued");
  });

  it("keeps the hold, never drops it, when the answer has no durable delivery", async () => {
    const f = await fixture({ status: "blocked" });
    const wakeId = await holdAnswer(f);
    await db.delete(issueQuestionResponseDeliveries).where(eq(issueQuestionResponseDeliveries.interactionId, f.interactionId));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issueId));
    expect(await settleHeldAnswerContinuations(db, { companyId: f.companyId, issueId: f.issueId }))
      .toEqual({ released: [], superseded: [] });
    expect(await wakeError(wakeId)).toBe(ANSWER_CONTINUATION_HELD);
  });

  it("does not release another company's held answer", async () => {
    const f = await fixture({ status: "blocked" });
    const g = await fixture({ status: "todo" });
    const wakeId = await holdAnswer(f);
    expect(await settleHeldAnswerContinuations(db, { companyId: g.companyId, issueId: f.issueId }))
      .toEqual({ released: [], superseded: [] });
    expect(await wakeError(wakeId)).toBe(ANSWER_CONTINUATION_HELD);
  });
});
