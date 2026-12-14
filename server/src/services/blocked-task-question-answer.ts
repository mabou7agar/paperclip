import { notifyOrphanedActiveWork } from "./recovery/orphaned-active-work-notifications.js";
import { and, eq, gte, lte, sql, isNotNull, ne, notInArray, or } from "drizzle-orm";
import { activityLog, heartbeatRuns, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { inArray } from "drizzle-orm";
import { agentWakeupRequests, agents, issueComments, issueQuestionResponseDeliveries } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

/** The key of the single wake the question-response delivery issues per answered question. */
export function answeredQuestionWakeKey(interactionId: string) {
  return `question-response:${interactionId}`;
}

/**
 * Waiting statuses in which a continuation is normally refused as "not in
 * progress", but an answer may still run its restricted turn. `in_progress`
 * and `in_review` already pass that check.
 */
export const ANSWERABLE_WAITING_TASK_STATUSES = ["blocked", "todo"];
/** A finished task, or one the board parked in the backlog, never receives the answer this way. */
const NEVER_ANSWERABLE_TASK_STATUSES = ["backlog", "done", "cancelled"];

/** The wake the question-response delivery sends to the task assignee. */
export function isAnsweredQuestionWakeContext(context: Record<string, unknown>): boolean {
  return context.source === "issue.interaction.respond" &&
    context.wakeReason === "issue_commented" &&
    context.mutation === "interaction" &&
    context.interactionKind === "ask_user_questions" &&
    context.interactionStatus === "answered" &&
    !context.retryReason;
}

/**
 * A task that waits on unresolved blockers stays idle for automatic wakes and
 * scheduled retries. An answer to a question its own assignee asked is
 * different: it is the input the assignee was waiting for, and often the
 * input a blocking child needs relayed. Dropping that wake leaves the answer
 * unread until a person passes it on by hand.
 *
 * The wake context alone never qualifies. This reads server-owned rows: an
 * answered question on this task, asked by the task's current assignee and
 * answered by someone else, on a task that is not finished and not parked in
 * `backlog` by the board. Each answer wakes the assignee once: the
 * wake must carry the delivery's own key, and the turn runs in the same restricted
 * mode as a comment on a blocked task. It does not satisfy the dependency.
 */
export async function isAnsweredQuestionForBlockedTask(
  db: Db,
  input: {
    companyId: string; issueId: string; agentId: string;
    contextSnapshot: Record<string, unknown> | null | undefined;
    /** The idempotency key of the wake request behind this run. */
    idempotencyKey: string | null | undefined;
  },
): Promise<boolean> {
  const context = input.contextSnapshot ?? {};
  if (!isAnsweredQuestionWakeContext(context)) return false;
  const interactionId = typeof context.interactionId === "string" ? context.interactionId : null;
  if (!interactionId || !isUuidLike(interactionId)) return false;
  // A question stays answered forever. Only the delivery's own wake, which is
  // issued once per question, may pass; a later wake carrying the same context does not.
  if (input.idempotencyKey !== answeredQuestionWakeKey(interactionId)) return false;
  const rows = await db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .innerJoin(issues, and(
      eq(issues.id, issueThreadInteractions.issueId),
      eq(issues.companyId, issueThreadInteractions.companyId),
    ))
    .where(and(
      eq(issueThreadInteractions.id, interactionId),
      eq(issueThreadInteractions.companyId, input.companyId),
      eq(issueThreadInteractions.issueId, input.issueId),
      eq(issueThreadInteractions.kind, "ask_user_questions"),
      eq(issueThreadInteractions.status, "answered"),
      isNotNull(issueThreadInteractions.resolvedAt),
      eq(issueThreadInteractions.createdByAgentId, input.agentId),
      eq(issues.assigneeAgentId, input.agentId),
      notInArray(issues.status, NEVER_ANSWERABLE_TASK_STATUSES),
      // A blocked-task exception cannot be manufactured by its own worker.
      or(
        isNotNull(issueThreadInteractions.resolvedByUserId),
        and(
          isNotNull(issueThreadInteractions.resolvedByAgentId),
          ne(issueThreadInteractions.resolvedByAgentId, input.agentId),
        ),
      ),
    ))
    .limit(1);
  return rows.length > 0;
}

/**
 * A worker can explicitly park on its own directed question without a child issue.
 * Bind the current hold to the originating run and its recorded transition. The
 * action text alone is never authority. This permits only an answer turn, not
 * checkout, removal of the hold, or a scheduled retry.
 */
export async function isCurrentQuestionWait(
  db: Db,
  input: Parameters<typeof isAnsweredQuestionForBlockedTask>[1],
): Promise<boolean> {
  if (!await isAnsweredQuestionForBlockedTask(db, input)) return false;
  const interactionId = input.contextSnapshot!.interactionId as string;
  const q = issueThreadInteractions;
  const [match] = await db.select({ id: q.id }).from(q)
    .innerJoin(issues, and(eq(issues.id, q.issueId), eq(issues.companyId, q.companyId)))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, q.sourceRunId), eq(heartbeatRuns.companyId, q.companyId)))
    .innerJoin(activityLog, and(
      eq(activityLog.companyId, q.companyId), eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.issueId), eq(activityLog.action, "issue.updated"),
      eq(activityLog.runId, q.sourceRunId), eq(activityLog.actorType, "agent"),
      eq(activityLog.actorId, input.agentId), eq(activityLog.agentId, input.agentId),
    ))
    .where(and(
      eq(q.id, interactionId), eq(q.issueId, input.issueId), eq(q.companyId, input.companyId),
      eq(q.status, "answered"), eq(q.continuationPolicy, "wake_assignee"),
      eq(q.addresseeAgentId, q.resolvedByAgentId), eq(q.createdByAgentId, input.agentId),
      eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.status, "succeeded"),
      eq(issues.assigneeAgentId, input.agentId), eq(issues.status, "blocked"),
      gte(issues.blockedTransitionAt, q.createdAt), lte(issues.blockedTransitionAt, q.resolvedAt),
      gte(activityLog.createdAt, issues.blockedTransitionAt), lte(activityLog.createdAt, q.resolvedAt),
      sql`${activityLog.details}->>'status' = 'blocked'`,
      sql`${activityLog.details}->'unblockDescriptor' = ${issues.unblockDescriptor}`,
      sql`${issues.unblockDescriptor}->'owner'->>'agentId' = ${input.agentId}`,
      sql`${issues.unblockDescriptor}->>'action' ~* ${"(^|[^a-z0-9-])" + interactionId + "([^a-z0-9-]|$)"}`,
    )).limit(1);
  return Boolean(match);
}

/**
 * The self-park row the assignee wrote for this question, bound by ids and by
 * the issue's `statusVersion`, never by clocks: the row's `createdAt` is the
 * database transaction time while `blockedTransitionAt` is the server's clock,
 * so time comparisons between them fail for a real atomic park. The version
 * is bumped by the database on every status or assignee change, and by the
 * issue service when the blockers or descriptor of a blocked task change, so
 * equality means no later change by any writer. `current: false` finds the
 * row whatever its version, to tell a task this question parked from one
 * that waits on blockers alone.
 */
async function selfParkOnQuestion(
  db: Db,
  input: Parameters<typeof isAnsweredQuestionForBlockedTask>[1],
  options: { current: boolean },
): Promise<boolean> {
  const interactionId = input.contextSnapshot!.interactionId as string;
  const q = issueThreadInteractions;
  const [match] = await db.select({ id: activityLog.id }).from(q)
    .innerJoin(issues, and(eq(issues.id, q.issueId), eq(issues.companyId, q.companyId)))
    .innerJoin(activityLog, and(
      eq(activityLog.companyId, q.companyId), eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.issueId), eq(activityLog.action, "issue.updated"),
      isNotNull(activityLog.runId), eq(activityLog.runId, q.sourceRunId), eq(activityLog.actorType, "agent"),
      eq(activityLog.actorId, input.agentId), eq(activityLog.agentId, input.agentId),
    ))
    .where(and(
      eq(q.id, interactionId), eq(q.issueId, input.issueId), eq(q.companyId, input.companyId),
      eq(q.createdByAgentId, input.agentId), eq(issues.assigneeAgentId, input.agentId),
      sql`${activityLog.details}->>'status' = 'blocked'`,
      sql`${activityLog.details}->'unblockDescriptor'->'owner'->>'agentId' = ${input.agentId}`,
      sql`${activityLog.details}->'unblockDescriptor'->>'action' ~* ${"(^|[^a-z0-9-])" + interactionId + "([^a-z0-9-]|$)"}`,
      ...(options.current ? [
        eq(issues.status, "blocked"),
        sql`${activityLog.details}->>'statusVersion' = ${issues.statusVersion}::text`,
        sql`${activityLog.details}->'unblockDescriptor' = ${issues.unblockDescriptor}`,
      ] : []),
    )).limit(1);
  return Boolean(match);
}

/**
 * The claim-time fact for an answer on a task its assignee parked on that
 * question, in either order of park and answer. Beyond the delivery's own key
 * and the answered question (isAnsweredQuestionForBlockedTask) it requires:
 * the answer came from the question's addressee; the asking run, which wrote
 * the park, has finished; and the park is still the latest change to the
 * task. It reads server rows only and writes nothing: the hold stays in place
 * and the turn stays restricted. The operator's isCurrentQuestionWait is no
 * longer called: it compares the activity row's database time with the
 * server-clock block time, which a real atomic park does not satisfy.
 */
export async function isSelfParkedOnAnsweredQuestion(
  db: Db,
  input: Parameters<typeof isAnsweredQuestionForBlockedTask>[1],
): Promise<boolean> {
  if (!await isAnsweredQuestionForBlockedTask(db, input)) return false;
  const interactionId = input.contextSnapshot!.interactionId as string;
  const q = issueThreadInteractions;
  const [question] = await db.select({ id: q.id }).from(q)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, q.sourceRunId), eq(heartbeatRuns.companyId, q.companyId)))
    .where(and(
      eq(q.id, interactionId), eq(q.issueId, input.issueId), eq(q.companyId, input.companyId),
      eq(q.status, "answered"), eq(q.continuationPolicy, "wake_assignee"),
      isNotNull(q.addresseeAgentId), eq(q.addresseeAgentId, q.resolvedByAgentId), eq(q.createdByAgentId, input.agentId),
      eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.status, "succeeded"),
    )).limit(1);
  return Boolean(question) && await selfParkOnQuestion(db, input, { current: true });
}

/**
 * Positive provenance for a blocked task's current block: the latest block
 * decision (the row recording the issue's current status version) was written
 * by the assignee itself, from one of its runs. The assignee's park and its
 * own blocker or descriptor changes record this atomically. Any later change
 * by another writer bumps the version, and a writer that records no row, a
 * null run or no version leaves no such row, so the provenance is unverified.
 */
async function isAssigneesCurrentBlock(
  db: Db,
  input: { companyId: string; issueId: string; agentId: string },
): Promise<boolean> {
  const [match] = await db.select({ id: activityLog.id }).from(issues)
    .innerJoin(activityLog, and(
      eq(activityLog.companyId, issues.companyId), eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.issueId), eq(activityLog.action, "issue.updated"),
      isNotNull(activityLog.runId), eq(activityLog.actorType, "agent"),
      eq(activityLog.actorId, input.agentId), eq(activityLog.agentId, input.agentId),
    ))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, activityLog.runId), eq(heartbeatRuns.companyId, issues.companyId),
      eq(heartbeatRuns.agentId, input.agentId)))
    .where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
      eq(issues.assigneeAgentId, input.agentId), eq(issues.status, "blocked"),
      sql`${activityLog.details}->>'statusVersion' = ${issues.statusVersion}::text`,
    )).limit(1);
  return Boolean(match);
}

/**
 * The answer turn for a task that waits on unresolved blockers.
 * - A task its assignee parked on this very question is held to the
 *   self-park fact.
 * - Otherwise the existing dependency-wait turn needs positive provenance
 *   that the current block is the assignee's own (isAssigneesCurrentBlock).
 *   A block another actor imposed or changed later, or one whose provenance
 *   can't be verified, refuses: the answer is held, not run through it.
 * - A `todo` task waiting on blockers is not parked and keeps the existing
 *   behaviour.
 */
export async function isDependencyBlockedQuestionAnswer(
  db: Db,
  input: Parameters<typeof isAnsweredQuestionForBlockedTask>[1] & { issueStatus: string },
): Promise<boolean> {
  if (!await isAnsweredQuestionForBlockedTask(db, input)) return false;
  if (input.issueStatus !== "blocked") return true;
  if (await selfParkOnQuestion(db, input, { current: false })) return isSelfParkedOnAnsweredQuestion(db, input);
  return await isAddresseeAnswer(db, input) && await isAssigneesCurrentBlock(db, input);
}

/**
 * The answer came from the question's server-verified addressee: the
 * addressed agent resolved it, or the addressed user did. The same check the
 * self-park path and settlement apply.
 */
async function isAddresseeAnswer(
  db: Db,
  input: { companyId: string; issueId: string; contextSnapshot: Record<string, unknown> | null | undefined },
): Promise<boolean> {
  const interactionId = input.contextSnapshot?.interactionId;
  if (typeof interactionId !== "string" || !isUuidLike(interactionId)) return false;
  const q = issueThreadInteractions;
  const [match] = await db.select({ id: q.id }).from(q).where(and(
    eq(q.id, interactionId), eq(q.issueId, input.issueId), eq(q.companyId, input.companyId), eq(q.status, "answered"),
    or(
      and(isNotNull(q.addresseeAgentId), eq(q.addresseeAgentId, q.resolvedByAgentId)),
      and(isNotNull(q.addresseeUserId), eq(q.addresseeUserId, q.resolvedByUserId)),
    ),
  )).limit(1);
  return Boolean(match);
}

/**
 * Cause states of an answer's delivery wake, on its existing
 * `agent_wakeup_requests` row:
 * - pending: queued or deferred behind the task's execution;
 * - consumed: its run reached `startedAt`;
 * - held: cancelled with this marker in `error` because the task was blocked
 *   by something other than its assignee's verified self-park;
 * - released: a held row whose answer was handed back to the delivery once;
 * - superseded: a held row whose task was reassigned or closed.
 */
export const ANSWER_CONTINUATION_HELD = "answer_continuation_held";
export const ANSWER_CONTINUATION_RELEASED = "answer_continuation_released";
export const ANSWER_CONTINUATION_SUPERSEDED = "answer_continuation_superseded";
const RELEASING_TASK_STATUSES = ["todo", "in_progress", "in_review"];

/**
 * Settles held answers after a task's status or assignee changed. Event
 * driven only: there is no timer. When the block is released and the task is
 * still with the agent who asked, the answer's durable delivery is re-armed in
 * the same transaction that marks the held row released, so the delivery sends
 * the wake again under the same key, at most once per hold. A reassigned or
 * closed task supersedes the hold instead. A task that is still blocked keeps it.
 */
export async function settleHeldAnswerContinuations(
  db: Db,
  input: { companyId: string; issueId: string },
): Promise<{ released: string[]; superseded: string[] }> {
  const released: string[] = [], superseded: string[] = [];
  // Its own (sub)transaction: inside an issue update this is a savepoint, so
  // any failure here rolls back only the settlement.
  await db.transaction(async tx => {
    // Most updates have nothing held: check before taking the issue lock.
    const [anyHeld] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.status, "cancelled"),
      eq(agentWakeupRequests.error, ANSWER_CONTINUATION_HELD),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${input.issueId}`,
    )).limit(1);
    if (!anyHeld) return;
    const [issue] = await tx.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)))
      .for("update").limit(1);
    const held = await tx.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.status, "cancelled"),
      eq(agentWakeupRequests.error, ANSWER_CONTINUATION_HELD),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${input.issueId}`,
      sql`${agentWakeupRequests.idempotencyKey} LIKE 'question-response:%'`,
    )).for("update");
    if (!held.length) return;
    const now = new Date();
    for (const row of held) {
      const interactionId = row.idempotencyKey!.slice("question-response:".length);
      const q = issueThreadInteractions;
      const [question] = isUuidLike(interactionId) ? await tx.select({
        addresseeAgentId: q.addresseeAgentId, addresseeUserId: q.addresseeUserId,
        resolvedByAgentId: q.resolvedByAgentId, resolvedByUserId: q.resolvedByUserId,
        sourceRunId: q.sourceRunId, sourceRunAgentId: heartbeatRuns.agentId,
      }).from(q)
        .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, q.sourceRunId), eq(heartbeatRuns.companyId, q.companyId)))
        .where(and(
          eq(q.id, interactionId), eq(q.companyId, input.companyId), eq(q.issueId, input.issueId),
          eq(q.status, "answered"), eq(q.createdByAgentId, row.agentId),
        )).limit(1) : [];
      // Settling is a claim: the same addressee and source-run checks apply.
      const verified = Boolean(question &&
        ((question.addresseeAgentId != null && question.resolvedByAgentId === question.addresseeAgentId) ||
          (question.addresseeUserId != null && question.resolvedByUserId === question.addresseeUserId)) &&
        (question.sourceRunId == null || question.sourceRunAgentId === row.agentId));
      const owned = Boolean(issue && issue.assigneeAgentId === row.agentId);
      if (owned && verified && RELEASING_TASK_STATUSES.includes(issue!.status)) {
        const [delivery] = await tx.update(issueQuestionResponseDeliveries).set({
          status: "pending", deliveryMode: null, targetRunId: null, targetTurnId: null,
          lastErrorCode: ANSWER_CONTINUATION_RELEASED, updatedAt: now,
        }).where(and(
          eq(issueQuestionResponseDeliveries.companyId, input.companyId),
          eq(issueQuestionResponseDeliveries.interactionId, interactionId),
          eq(issueQuestionResponseDeliveries.issueId, input.issueId),
          inArray(issueQuestionResponseDeliveries.status, ["delivered", "fallback_queued", "failed", "pending"]),
        )).returning({ id: issueQuestionResponseDeliveries.id });
        // Without its durable delivery the answer stays held; it is never dropped.
        if (!delivery) continue;
        await tx.update(agentWakeupRequests).set({ error: ANSWER_CONTINUATION_RELEASED, updatedAt: now })
          .where(and(eq(agentWakeupRequests.id, row.id), eq(agentWakeupRequests.error, ANSWER_CONTINUATION_HELD)));
        released.push(row.id);
      } else if (!owned || !question || ["done", "cancelled", "backlog"].includes(issue!.status) ||
          (RELEASING_TASK_STATUSES.includes(issue!.status) && !verified)) {
        // Reassigned, closed, or released with an answer that fails the claim
        // checks: recorded explicitly, not left held and not delivered.
        await tx.update(agentWakeupRequests).set({ error: ANSWER_CONTINUATION_SUPERSEDED, updatedAt: now })
          .where(and(eq(agentWakeupRequests.id, row.id), eq(agentWakeupRequests.error, ANSWER_CONTINUATION_HELD)));
        superseded.push(row.id);
      }
    }
    if (released.length) await notifyDeliveryWork(tx, DELIVERY_QUEUES.question);
    // OSA-817 R-2 hook (g): a released or superseded hold changes the task's wait.
    if (released.length || superseded.length) await notifyOrphanedActiveWork(tx, input);
  });
  return { released, superseded };
}

/**
 * A settlement that failed inside an issue update leaves one targeted event:
 * the held answers' durable deliveries on this issue are re-armed under their
 * existing `question-response:` correlation, so the question-delivery
 * consumer processes them and settles this issue first. Fail-safe: if this
 * also fails, the answers stay held.
 */
export async function requestHeldAnswerRecheck(
  db: Db,
  input: { companyId: string; issueId: string },
): Promise<number> {
  return db.transaction(async tx => {
    const rearmed = await tx.update(issueQuestionResponseDeliveries).set({
      status: "pending", deliveryMode: null, targetRunId: null, targetTurnId: null,
      lastErrorCode: "answer_settlement_recheck", updatedAt: new Date(),
    }).where(and(
      eq(issueQuestionResponseDeliveries.companyId, input.companyId),
      eq(issueQuestionResponseDeliveries.issueId, input.issueId),
      inArray(issueQuestionResponseDeliveries.status, ["delivered", "fallback_queued", "failed"]),
      sql`exists (select 1 from ${agentWakeupRequests} where ${agentWakeupRequests.companyId} = ${input.companyId}
        and ${agentWakeupRequests.payload} ->> 'issueId' = ${input.issueId}
        and ${agentWakeupRequests.status} = 'cancelled' and ${agentWakeupRequests.error} = ${ANSWER_CONTINUATION_HELD}
        and ${agentWakeupRequests.idempotencyKey} = 'question-response:' || ${issueQuestionResponseDeliveries.interactionId}::text)`,
    )).returning({ id: issueQuestionResponseDeliveries.id });
    if (rearmed.length) await notifyDeliveryWork(tx, DELIVERY_QUEUES.question);
    return rearmed.length;
  });
}

/**
 * The question-delivery consumer can deliver an answer by coalescing it into a
 * queued run of the same assignee on the same task. If that run is cancelled
 * before it starts, the answer was never presented. Called in the cancelling
 * transaction: the answer's durable delivery is re-armed so it sends the wake
 * again under its own `question-response:` key. At most once per (interaction,
 * cancelled run): the re-arm clears the delivery's target. Never for a run of
 * another agent than the task's current assignee.
 */
export async function rearmAnswersCoalescedIntoCancelledRun(
  tx: Db,
  run: { id: string; companyId: string; agentId: string },
): Promise<number> {
  const rearmed = await tx.update(issueQuestionResponseDeliveries).set({
    status: "pending", deliveryMode: null, targetRunId: null, targetTurnId: null,
    lastErrorCode: "coalesced_run_cancelled", updatedAt: new Date(),
  }).where(and(
    eq(issueQuestionResponseDeliveries.companyId, run.companyId),
    eq(issueQuestionResponseDeliveries.targetRunId, run.id),
    eq(issueQuestionResponseDeliveries.deliveryMode, "coalesced"),
    eq(issueQuestionResponseDeliveries.status, "delivered"),
    sql`exists (select 1 from ${issues} where ${issues.id} = ${issueQuestionResponseDeliveries.issueId}
      and ${issues.companyId} = ${run.companyId} and ${issues.assigneeAgentId} = ${run.agentId})`,
  )).returning({ id: issueQuestionResponseDeliveries.id });
  if (rearmed.length) await notifyDeliveryWork(tx, DELIVERY_QUEUES.question);
  return rearmed.length;
}

const FAILED_ASKING_RUN_STATUSES = ["failed", "cancelled", "timed_out"];
const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];

export type HeldAnswerCause =
  | "answer_not_from_addressee"
  | "asking_run_failed"
  | "asking_run_active"
  | "parked_in_another_run"
  | "block_not_the_assignees_own";

const HELD_CAUSE_TEXT: Record<HeldAnswerCause, string> = {
  answer_not_from_addressee: "the answer did not come from the question's addressee",
  asking_run_failed: "the run that asked the question ended without succeeding after the task was parked",
  asking_run_active: "the run that asked the question had not finished",
  parked_in_another_run: "the task was parked on the question by a different run from the one that asked it",
  block_not_the_assignees_own: "the task's current block is not the assignee's own latest block (another actor or an unrecorded change)",
};

export type HeldAnswerEscalation = {
  companyId: string; issueId: string; interactionId: string; cause: HeldAnswerCause;
  leadAgentId: string | null; body: string;
  /** The dedup key of this disposition: one comment and one card per (interaction, held cause). */
  clientRequestId: string;
  /** The short prompt of the lead's card. */
  cardPrompt: string;
};

/**
 * Every held answer gets one durable disposition. Admission stays strict, and
 * a held answer is never run through its hold, so recovery is not eligible:
 * the disposition is one escalation for the assignee's lead, deduplicated per
 * (interaction, held cause). This classifies the cause and checks the dedup
 * under the task's row lock; the caller posts the comment in the same
 * transaction and wakes the lead after commit.
 */
export async function prepareHeldAnswerEscalation(
  tx: Db,
  input: { companyId: string; issueId: string; agentId: string; interactionId: string; runId: string },
): Promise<HeldAnswerEscalation | null> {
  if (!isUuidLike(input.interactionId)) return null;
  const q = issueThreadInteractions;
  const [question] = await tx.select({
    addresseeAgentId: q.addresseeAgentId, addresseeUserId: q.addresseeUserId,
    resolvedByAgentId: q.resolvedByAgentId, resolvedByUserId: q.resolvedByUserId,
    sourceRunId: q.sourceRunId, sourceRunAgentId: heartbeatRuns.agentId, sourceRunStatus: heartbeatRuns.status,
  }).from(q)
    .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, q.sourceRunId), eq(heartbeatRuns.companyId, q.companyId)))
    .where(and(
      eq(q.id, input.interactionId), eq(q.issueId, input.issueId), eq(q.companyId, input.companyId),
      eq(q.status, "answered"), eq(q.createdByAgentId, input.agentId),
    )).limit(1);
  if (!question) return null;
  const addressee = (question.addresseeAgentId != null && question.resolvedByAgentId === question.addresseeAgentId) ||
    (question.addresseeUserId != null && question.resolvedByUserId === question.addresseeUserId);
  const ownRun = question.sourceRunAgentId === input.agentId;
  let cause: HeldAnswerCause;
  if (!addressee) cause = "answer_not_from_addressee";
  else if (ownRun && FAILED_ASKING_RUN_STATUSES.includes(question.sourceRunStatus ?? "")) cause = "asking_run_failed";
  else if (ownRun && ACTIVE_RUN_STATUSES.includes(question.sourceRunStatus ?? "")) cause = "asking_run_active";
  else if (await isParkedInAnotherRun(tx, input, question.sourceRunId)) cause = "parked_in_another_run";
  else cause = "block_not_the_assignees_own";
  // Serialize the dedup check with any other holder of this answer.
  await tx.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).for("update");
  const clientRequestId = `answer-escalation:${input.interactionId}:${cause}`;
  const [existing] = await tx.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId),
    eq(issueComments.clientRequestId, clientRequestId),
  )).limit(1);
  if (existing) return null;
  const [assignee] = await tx.select({ reportsTo: agents.reportsTo }).from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).limit(1);
  const leadAgentId = assignee?.reportsTo ?? null;
  const body = [
    `**Answer held, not run** (for ${leadAgentId ? `agent ${leadAgentId}` : "the task's responsible owner"}).`,
    "",
    `- Question \`${input.interactionId}\` is answered, but the answer can't run on this blocked task: ${HELD_CAUSE_TEXT[cause]}.`,
    "- The admission checks are not relaxed, so the answer stays held. It is never dropped.",
    "- To deliver it: move the task out of `blocked` (it is then delivered once, if it came from the addressee), or reassign the task.",
  ].join("\n");
  return { companyId: input.companyId, issueId: input.issueId, interactionId: input.interactionId, cause, leadAgentId, body,
    clientRequestId,
    cardPrompt: `An answer on this task is held, not run: ${HELD_CAUSE_TEXT[cause]}. Release the block or reassign the task to deliver it.` };
}

/** The assignee's current park names this question, but was written by a run other than the asking run. */
async function isParkedInAnotherRun(
  tx: Db,
  input: { companyId: string; issueId: string; agentId: string; interactionId: string },
  sourceRunId: string | null,
): Promise<boolean> {
  const [match] = await tx.select({ id: activityLog.id }).from(issues)
    .innerJoin(activityLog, and(
      eq(activityLog.companyId, issues.companyId), eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.issueId), eq(activityLog.action, "issue.updated"),
      eq(activityLog.actorType, "agent"), eq(activityLog.actorId, input.agentId), eq(activityLog.agentId, input.agentId),
      isNotNull(activityLog.runId),
    ))
    .where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId), eq(issues.status, "blocked"),
      sql`${activityLog.details}->>'statusVersion' = ${issues.statusVersion}::text`,
      sql`${activityLog.details}->'unblockDescriptor'->>'action' ~* ${"(^|[^a-z0-9-])" + input.interactionId + "([^a-z0-9-]|$)"}`,
      sourceRunId ? sql`${activityLog.runId} is distinct from ${sourceRunId}` : sql`true`,
    )).limit(1);
  return Boolean(match);
}

const INTERACTION_CONTINUATION_INFRA_RETRY_REASON = "interaction_continuation_infra_retry";
/** Deaths of an answer's run after which the answer is no longer re-presented. */
const MAX_DIED_ANSWER_RUNS = 2;

/**
 * A run that started on an answer and died before finishing (process loss and
 * similar infrastructure failures) gets the existing interaction-continuation
 * retry. That retry carries its own key and a retry reason, so on a blocked
 * task it is cancelled as "not in progress" and the answer would be lost.
 * When that happens, hand the answer back to its durable delivery, in the same
 * transaction as the cancellation, so the delivery wakes the assignee again
 * under the answer's own key and the usual claim-time checks decide. Bounded
 * by the number of the answer's runs that have died; no timer.
 */
export async function representDiedAnswerRun(
  tx: Db,
  input: { companyId: string; issueId: string; retryRun: typeof heartbeatRuns.$inferSelect; now: Date },
): Promise<boolean> {
  const context = (input.retryRun.contextSnapshot ?? {}) as Record<string, unknown>;
  const interactionId = typeof context.interactionId === "string" ? context.interactionId : null;
  if (context.retryReason !== INTERACTION_CONTINUATION_INFRA_RETRY_REASON || !interactionId || !isUuidLike(interactionId)) return false;
  const key = answeredQuestionWakeKey(interactionId);
  // Walk the retry chain back to the run the answer's own delivery started.
  let runId = input.retryRun.retryOfRunId;
  let origin: { agentId: string } | null = null;
  for (let hop = 0; runId && hop < 4 && !origin; hop++) {
    const [prior] = await tx.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, retryOfRunId: heartbeatRuns.retryOfRunId,
      startedAt: heartbeatRuns.startedAt, status: heartbeatRuns.status, key: agentWakeupRequests.idempotencyKey })
      .from(heartbeatRuns)
      .leftJoin(agentWakeupRequests, and(eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId),
        eq(agentWakeupRequests.companyId, heartbeatRuns.companyId)))
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, input.companyId))).limit(1);
    if (!prior || prior.agentId !== input.retryRun.agentId) return false;
    if (prior.key === key) origin = prior.startedAt && prior.status === "failed" ? prior : null;
    if (prior.key === key && !origin) return false;
    runId = prior.retryOfRunId;
  }
  if (!origin) return false;
  const [{ died }] = await tx.select({ died: sql<number>`count(*)::int` }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId), eq(agentWakeupRequests.idempotencyKey, key),
    eq(agentWakeupRequests.status, "failed"),
  ));
  if (died > MAX_DIED_ANSWER_RUNS) return false;
  const [issue] = await tx.select({ assigneeAgentId: issues.assigneeAgentId, status: issues.status }).from(issues)
    .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).limit(1);
  if (!issue || issue.assigneeAgentId !== origin.agentId || ["done", "cancelled", "backlog"].includes(issue.status)) return false;
  const [delivery] = await tx.update(issueQuestionResponseDeliveries).set({
    status: "pending", deliveryMode: null, targetRunId: null, targetTurnId: null,
    lastErrorCode: "answer_run_died", updatedAt: input.now,
  }).where(and(
    eq(issueQuestionResponseDeliveries.companyId, input.companyId),
    eq(issueQuestionResponseDeliveries.interactionId, interactionId),
    eq(issueQuestionResponseDeliveries.issueId, input.issueId),
    inArray(issueQuestionResponseDeliveries.status, ["delivered", "fallback_queued"]),
  )).returning({ id: issueQuestionResponseDeliveries.id });
  if (!delivery) return false;
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.question);
  return true;
}
