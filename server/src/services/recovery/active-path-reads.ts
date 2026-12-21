import { and, desc, eq, exists, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  agentTaskSessions,
  agentWakeupRequests,
  approvals,
  caseHandoffs,
  chatConversations,
  heartbeatRuns,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { hasCommittedNativeBoardResponseWait } from "../native-runtime/native-board-response-wait.js";
import { hasCommittedNativePlanWait } from "../native-runtime/native-plan-wait.js";
import { hasCommittedNativeResponseWakeWait } from "../native-runtime/native-response-wake-wait.js";
import { NATIVE_STATUS_COMMITTER_ACTOR_ID } from "../issue-rewake-throttle.js";
import { listExternalReviewWaits } from "../native-runtime/external-review-wait.js";
import { isExternalChatPresentationContext } from "../heartbeat-run-summary.js";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { parseIssueExecutionState } from "../issue-execution-policy.js";
import { recoveryRunContextColumn, recoveryRunVersionColumn } from "./run-context-read.js";
import { recoveryRunResultColumn } from "./run-result-read.js";

/**
 * Read-only execution and wait predicates shared by the stranded-work
 * reconciler and the orphaned-active-work detector (OSA-817 R-2). Copied
 * from the current `recoveryService` (ported onto the upstream sync) so both
 * read the same facts; keep the two in step when either changes.
 */

export const EXECUTION_PATH_HEARTBEAT_RUN_STATUSES = [
  "queued",
  "running",
  "scheduled_retry",
] as const;

export type LatestIssueRun =
  | (Pick<
      typeof heartbeatRuns.$inferSelect,
      | "id"
      | "agentId"
      | "status"
      | "error"
      | "errorCode"
      | "contextSnapshot"
      | "livenessState"
      | "startedAt"
      | "createdAt"
    > & {
      resultJson?: unknown;
      rowVersion?: string;
      finishedAt?: Date | null;
      retryOfRunId?: string | null;
      scheduledRetryReason?: string | null;
      runnerProfileJson?: unknown;
      runtimeMode?: string | null;
      controllerBootId?: string | null;
    })
  | null;

type DurableWaitIssue = Pick<
  typeof issues.$inferSelect,
  "id" | "companyId" | "status" | "assigneeAgentId" | "monitorNextCheckAt" | "executionState"
>;

export async function hasActiveExecutionPath(
  db: Db,
  companyId: string,
  issueId: string,
  agentId?: string | null,
) {
  const [run, deferredWake, nativeRecovery] = await Promise.all([
    db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, [
            ...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES,
          ]),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
          agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          or(
            eq(agentWakeupRequests.status, "deferred_issue_execution"),
            and(
              eq(agentWakeupRequests.requestedByActorType, "system"),
              eq(agentWakeupRequests.requestedByActorId, NATIVE_STATUS_COMMITTER_ACTOR_ID),
              inArray(agentWakeupRequests.status, ["queued", "claimed"]),
              isNull(agentWakeupRequests.runId),
            ),
          ),
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
          agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({ id: nativeRunFinalizations.runId })
      .from(nativeRunFinalizations)
      .innerJoin(
        heartbeatRuns,
        eq(heartbeatRuns.id, nativeRunFinalizations.runId),
      )
      .where(
        and(
          eq(nativeRunFinalizations.companyId, companyId),
          eq(nativeRunFinalizations.issueId, issueId),
          isNull(nativeRunFinalizations.resultId),
          agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
          // A person's Retry or message already replaced this stopped run;
          // the run it admitted owns the task, not this leftover state.
          sql`not (coalesce(${nativeRunFinalizations.failureDetail}->>'replacementDenied', '') = 'explicit_user_continuation'
            and ${heartbeatRuns.status} in ('failed', 'cancelled', 'timed_out', 'interrupted', 'succeeded'))`,
          or(
            inArray(nativeRunFinalizations.recoveryState, [
              "awaiting_evidence",
              "awaiting_runner_reattach",
              "resuming_session",
              "bootstrap_incomplete",
            ]),
            eq(nativeRunFinalizations.phase, "retryable_failure"),
          ),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
  ]);

  return Boolean(run || deferredWake || nativeRecovery);
}

export async function hasPendingWakeInteraction(db: Db, companyId: string, issueId: string) {
  return db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, companyId),
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.status, "pending"),
        inArray(issueThreadInteractions.continuationPolicy, [
          "wake_assignee",
          "wake_assignee_on_accept",
        ]),
      ),
    )
    .limit(1)
    .then((rows) => Boolean(rows[0]));
}

export async function hasPersistedDurableWaitPath(
  db: Db,
  issue: DurableWaitIssue,
  latestRun: LatestIssueRun,
) {
  if (issue.monitorNextCheckAt) return true;
  if (issue.status === "in_review" && latestRun?.status === "succeeded" &&
    (await listExternalReviewWaits(db, issue.companyId, [issue.id])).length > 0) return true;
  if (issue.status === "in_progress" && latestRun?.status === "succeeded" && latestRun.agentId === issue.assigneeAgentId &&
    await hasCommittedNativePlanWait(db, { companyId: issue.companyId, issueId: issue.id, runId: latestRun.id, agentId: latestRun.agentId })) return true;
  if (issue.status === "in_progress" && latestRun?.status === "succeeded" && latestRun.agentId === issue.assigneeAgentId &&
    await hasCommittedNativeResponseWakeWait(db, { companyId: issue.companyId, issueId: issue.id, runId: latestRun.id, agentId: latestRun.agentId })) return true;
  if (
    issue.status === "in_progress" &&
    latestRun?.status === "succeeded" &&
    latestRun.agentId === issue.assigneeAgentId &&
    (await hasCommittedNativeBoardResponseWait(db, {
      companyId: issue.companyId,
      issueId: issue.id,
      runId: latestRun.id,
      agentId: latestRun.agentId,
    }))
  )
    return true;

  // A provider thread owns the next wake for a successful external-chat
  // turn. The Paperclip issue intentionally remains in progress so the next
  // message can reuse it; that idle state is not stranded execution. Keep
  // this scoped to the run that actually came from chat so an unrelated
  // board/internal run on the same issue retains normal recovery semantics.
  if (
    issue.status === "in_progress" &&
    latestRun?.status === "succeeded" &&
    isExternalChatPresentationContext(latestRun.contextSnapshot)
  ) {
    const activeConversation = await db
      .select({ id: chatConversations.id })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, issue.companyId),
          eq(chatConversations.issueId, issue.id),
          inArray(chatConversations.state, ["active", "waiting"]),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (activeConversation) return true;
  }

  if (issue.status !== "in_review") {
    const rawExecutionState = parseObject(issue.executionState);
    if (
      parseIssueExecutionState(issue.executionState)?.status === "pending" ||
      rawExecutionState.status === "pending" ||
      Boolean(rawExecutionState.reviewRequest)
    ) {
      return true;
    }
    const pendingApproval = await db
      .select({ id: approvals.id })
      .from(issueApprovals)
      .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
      .where(
        and(
          eq(issueApprovals.companyId, issue.companyId),
          eq(issueApprovals.issueId, issue.id),
          eq(approvals.companyId, issue.companyId),
          inArray(approvals.status, ["pending", "revision_requested"]),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (pendingApproval) return true;
  }

  return db
    .select({ id: issueRelations.issueId })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.issueId, issues.id))
    .where(
      and(
        eq(issueRelations.companyId, issue.companyId),
        eq(issueRelations.relatedIssueId, issue.id),
        eq(issueRelations.type, "blocks"),
        eq(issues.companyId, issue.companyId),
        notInArray(issues.status, ["done", "cancelled"]),
        isNull(issues.hiddenAt),
      ),
    )
    .limit(1)
    .then((rows) => Boolean(rows[0]));
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export async function readLatestIssueRun(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<LatestIssueRun> {
  return db
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      contextSnapshot: recoveryRunContextColumn,
      rowVersion: recoveryRunVersionColumn,
      livenessState: heartbeatRuns.livenessState,
      resultJson: recoveryRunResultColumn,
      startedAt: heartbeatRuns.startedAt,
      createdAt: heartbeatRuns.createdAt,
      finishedAt: heartbeatRuns.finishedAt,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
      runnerProfileJson: heartbeatRuns.runnerProfileJson,
      runtimeMode: heartbeatRuns.runtimeMode,
      controllerBootId: heartbeatRuns.controllerBootId,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

export function hasPendingProviderQuotaRecoveryMonitor(
  issue: Pick<typeof issues.$inferSelect, "monitorNextCheckAt" | "executionPolicy">,
  latestRun: LatestIssueRun,
  now: Date,
) {
  if (
    !latestRun ||
    !issue.monitorNextCheckAt ||
    issue.monitorNextCheckAt.getTime() <= now.getTime()
  )
    return false;
  const monitor = parseObject(parseObject(issue.executionPolicy).monitor);
  return (
    readNonEmptyString(monitor.serviceName) ===
      PROVIDER_QUOTA_MONITOR_SERVICE_NAME &&
    readNonEmptyString(monitor.externalRef) === latestRun.id
  );
}

/** A case handoff to an agent that has not been released or dispatched yet owns the task's next step. */
export function pendingAgentCaseHandoffCondition(
  db: Db,
  companyId: AnyPgColumn | SQL | string,
  issueId: AnyPgColumn | SQL | string,
) {
  return exists(db.select({ id: caseHandoffs.id }).from(caseHandoffs).where(and(
    eq(caseHandoffs.companyId, companyId as AnyPgColumn),
    eq(caseHandoffs.issueId, issueId as AnyPgColumn),
    eq(caseHandoffs.destinationKind, "agent"),
    inArray(caseHandoffs.state, ["awaiting_release", "pending_dispatch"]),
  )));
}

/**
 * An unfinished durable session goal owns its continuation lifecycle. Returns
 * `companyId:issueId:agentId` bindings for the given issues.
 */
export async function listUnfinishedSessionGoalBindings(db: Db, issueIds: string[]) {
  const unfinishedGoalBindings = new Set<string>();
  if (issueIds.length > 0) {
    const pausedGoals = await db
      .select({
        companyId: agentTaskSessions.companyId,
        agentId: agentTaskSessions.agentId,
        taskKey: agentTaskSessions.taskKey,
      })
      .from(agentTaskSessions)
      .where(
        and(
          inArray(agentTaskSessions.taskKey, issueIds),
          sql`${agentTaskSessions.goalStatus} is not null`,
          sql`${agentTaskSessions.goalStatus} <> 'complete'`,
        ),
      );
    for (const goal of pausedGoals) {
      unfinishedGoalBindings.add(
        `${goal.companyId}:${goal.taskKey}:${goal.agentId}`,
      );
    }
  }
  return unfinishedGoalBindings;
}
