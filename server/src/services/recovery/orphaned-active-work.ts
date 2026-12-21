import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  approvals,
  issueApprovals,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { subscribeDatabaseWork } from "@paperclipai/db/work-signals";
import {
  ORPHANED_ACTIVE_WORK_SIGNAL,
  isOrphanedActiveWorkDetectionEnabled,
} from "./orphaned-active-work-notifications.js";
import { logger } from "../../middleware/logger.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import type { ActivityPublication } from "../../types/activity-publication.js";
import { isProviderAccessActionRequired } from "../ai-auth-failure.js";
import { isProviderQuotaActionRequired } from "../provider-quota-reset.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import { ANSWER_CONTINUATION_HELD } from "../blocked-task-question-answer.js";
import { budgetService } from "../budgets.js";
import { parseIssueExecutionState } from "../issue-execution-policy.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { hasUnconsumedIssueMonitorPath } from "./issue-graph-liveness.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import {
  hasActiveExecutionPath,
  hasPendingProviderQuotaRecoveryMonitor,
  hasPendingWakeInteraction,
  hasPersistedDurableWaitPath,
  listUnfinishedSessionGoalBindings,
  pendingAgentCaseHandoffCondition,
  readLatestIssueRun,
} from "./active-path-reads.js";

/**
 * OSA-817 R-2: event-driven detection of orphaned active work.
 *
 * An active task is "orphaned" when nothing owns its next step: no live run or
 * wake for its effective participant, and no recorded wait. This module only
 * observes and records. It never wakes, reassigns, cancels, changes a status,
 * creates a recovery action, calls the recovery notifier or writes to the
 * Watchdog. Evaluation runs only after the transaction of a state change has
 * settled (a post-commit signal or an explicit post-commit call); there is no
 * timer, interval, deadline queue or start-up scan.
 */

export const ORPHANED_ACTIVE_WORK_DETECTED_ACTION = "issue.orphaned_active_work_detected";
export const ORPHANED_ACTIVE_WORK_CLEARED_ACTION = "issue.orphaned_active_work_cleared";
export const ORPHANED_ACTIVE_WORK_ACTOR_ID = "orphaned-active-work";

const ACTIVE_STATUSES = ["todo", "in_progress", "in_review", "blocked"] as const;
/** Bounds one dependency walk; a larger graph is reported as unreadable, never as an orphan. */
const DEPENDENCY_WALK_LIMIT = 200;
/** Bounds the agent fan-out of one agent-scoped event (N-5). */
export const AGENT_EVENT_ISSUE_LIMIT = 200;
/** Projection page size: default and hard cap (check 8). */
export const ORPHANED_ACTIVE_WORK_PAGE_DEFAULT = 50;
export const ORPHANED_ACTIVE_WORK_PAGE_MAX = 100;

export type OrphanedActiveWorkClass = "live" | "wait" | "orphan" | "ambiguous";

export type OrphanedActiveWorkParticipant =
  | { kind: "none" }
  | { kind: "user"; userId: string; source: "assignee" | "stage" }
  | {
      kind: "agent";
      agentId: string;
      source: "assignee" | "stage";
      /** Status `paused`, whatever the reason; a pause is always a wait (Q-3). */
      paused: boolean;
      pauseReason: string | null;
      budgetHold: boolean;
      /** `eligible`, or the reason the agent cannot take the work. */
      eligibility: string;
    };

/** Committed facts about one issue, read by `readOrphanedActiveWorkFacts`. */
export interface OrphanedActiveWorkFacts {
  issueId: string;
  companyId: string;
  status: string;
  hidden: boolean;
  /** Required evidence that could not be read; any entry makes the result ambiguous. */
  unreadable: string[];
  pauseHold: boolean;
  pendingInteraction: boolean;
  pendingApproval: boolean;
  dependency: "none" | "unresolved" | "cycle";
  /** Native plan, board-response, external-review or chat wait (not a dependency, not a monitor). */
  responseWait: boolean;
  answerHeld: boolean;
  /**
   * R-1 `no_eligible_reviewer` hold with its own escalation. That hold is not
   * part of this code base yet, so the loader always reports false.
   */
  reviewHoldEscalated: boolean;
  providerQuotaMonitor: boolean;
  invocationBudgetBlocked: boolean;
  caseHandoff: boolean;
  sessionGoal: boolean;
  authSuppressed: boolean;
  participant: OrphanedActiveWorkParticipant;
  participantExecutionPath: boolean;
  otherExecutionPath: boolean;
  monitor: "none" | "valid" | "invalid";
  /** Kind of an active board-owned recovery action, if any. */
  boardRecoveryActionKind: string | null;
  unblockDescriptor: boolean;
}

export interface OrphanedActiveWorkClassification {
  class: OrphanedActiveWorkClass;
  cause: string;
  /** Paths that exist but do not count (`stale_path:*`, `invalid_monitor`), sorted. */
  missingPathKinds: string[];
  effectiveParticipantId: string | null;
  eligibilityReason: string | null;
}

/**
 * Pure classifier, first match wins (OSA-824 synthesis §2.1). Every wait is
 * resolved before owner eligibility. Returns null when the issue is out of
 * scope (not active, or hidden).
 */
export function classifyOrphanedActiveWork(facts: OrphanedActiveWorkFacts): OrphanedActiveWorkClassification | null {
  // 1. Scope.
  if (!(ACTIVE_STATUSES as readonly string[]).includes(facts.status) || facts.hidden) return null;
  const participant = facts.participant;
  const effectiveParticipantId = participant.kind === "agent"
    ? participant.agentId
    : participant.kind === "user" ? participant.userId : null;
  const eligibilityReason = participant.kind === "agent" ? participant.eligibility : null;
  const missingPathKinds: string[] = [];
  const result = (klass: OrphanedActiveWorkClass, cause: string): OrphanedActiveWorkClassification => ({
    class: klass,
    cause,
    missingPathKinds: [...missingPathKinds].sort(),
    effectiveParticipantId,
    eligibilityReason,
  });

  // 2. Required evidence unreadable.
  if (facts.unreadable.length > 0) return result("ambiguous", `unreadable:${[...facts.unreadable].sort()[0]}`);
  // 3. Issue or tree pause hold.
  if (facts.pauseHold) return result("wait", "paused");
  // 4. Pending approval or interaction with a continuation.
  if (facts.pendingApproval) return result("wait", "approval");
  if (facts.pendingInteraction) return result("wait", "interaction");
  // 5. Dependencies; a cycle promises no leaf.
  if (facts.dependency === "cycle") return result("ambiguous", "dependency_cycle");
  if (facts.dependency === "unresolved") return result("wait", "dependency");
  if (facts.responseWait) return result("wait", "response");
  // 6. W-S1 held answer; R-1 escalated review hold.
  if (facts.answerHeld) return result("wait", "answer_held");
  if (facts.reviewHoldEscalated) return result("wait", "review_hold_escalated");
  // 7. Budget or quota.
  if (
    (participant.kind === "agent" && (participant.pauseReason === "budget" || participant.budgetHold)) ||
    facts.providerQuotaMonitor ||
    facts.invocationBudgetBlocked
  ) return result("wait", "budget_or_quota");
  // 8. Case handoff, session-goal ownership, authentication suppression.
  if (facts.caseHandoff) return result("wait", "case_handoff");
  if (facts.sessionGoal) return result("wait", "session_goal");
  if (facts.authSuppressed) return result("wait", "auth_suppressed");
  // 9-10. A run, wake or finalization for the effective participant is live.
  if (facts.participantExecutionPath && participant.kind === "agent") return result("live", "execution");
  if (facts.otherExecutionPath) missingPathKinds.push("stale_path:execution");
  // An eligible pending review-stage participant owns the next step even if
  // the ordinary assignee is unavailable.
  if (participant.kind === "agent" && participant.source === "stage" && !participant.paused &&
    participant.eligibility === "eligible") {
    return result("wait", "review_participant");
  }
  // 11. Monitor.
  if (facts.monitor === "valid") return result("wait", "monitor");
  if (facts.monitor === "invalid") missingPathKinds.push("invalid_monitor");
  // 12. Paused participant agent.
  if (participant.kind === "agent" && participant.paused) {
    return result("wait", `agent_paused:${participant.pauseReason ?? "unspecified"}`);
  }
  // 13. Human participant (scope assumption, Q-4).
  if (participant.kind === "user") return result("wait", "human_owned");
  // 14. No participant, or an ineligible one.
  if (participant.kind === "none") return result("orphan", "no_owner");
  if (participant.eligibility !== "eligible") {
    return result("orphan", `participant_ineligible:${participant.eligibility}`);
  }
  // 15. Board-owned recovery action (Q-7).
  if (facts.boardRecoveryActionKind) {
    return result("ambiguous", `recovery_unresolved:${facts.boardRecoveryActionKind}`);
  }
  // 16. Blocked with only an unblock descriptor (Q-5).
  if (facts.status === "blocked" && facts.unblockDescriptor) return result("ambiguous", "descriptor_only");
  // 17. Nothing owns the next step.
  return result("orphan", `idle_no_event:${facts.status}`);
}

/** Decides only whether an open episode is unchanged (R2-X06). */
export function orphanedActiveWorkFingerprint(
  issue: { issueId: string; status: string },
  classification: OrphanedActiveWorkClassification,
) {
  return createHash("sha256").update(JSON.stringify([
    issue.issueId,
    classification.class,
    classification.cause,
    issue.status,
    classification.effectiveParticipantId,
    classification.eligibilityReason,
    [...classification.missingPathKinds].sort(),
  ])).digest("hex");
}

type IssueRow = Pick<
  typeof issues.$inferSelect,
  | "id"
  | "companyId"
  | "identifier"
  | "title"
  | "status"
  | "projectId"
  | "assigneeAgentId"
  | "assigneeUserId"
  | "executionState"
  | "executionPolicy"
  | "monitorNextCheckAt"
  | "monitorAttemptCount"
  | "hiddenAt"
  | "harnessKind"
  | "unblockDescriptor"
>;

const issueRowFields = {
  id: issues.id,
  companyId: issues.companyId,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
  projectId: issues.projectId,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  executionState: issues.executionState,
  executionPolicy: issues.executionPolicy,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  hiddenAt: issues.hiddenAt,
  harnessKind: issues.harnessKind,
  unblockDescriptor: issues.unblockDescriptor,
};

function readPrincipal(value: unknown): { type: "agent"; agentId: string } | { type: "user"; userId: string } | null {
  if (!value || typeof value !== "object") return null;
  const principal = value as Record<string, unknown>;
  if (principal.type === "agent" && typeof principal.agentId === "string" && principal.agentId) {
    return { type: "agent", agentId: principal.agentId };
  }
  if (principal.type === "user" && typeof principal.userId === "string" && principal.userId) {
    return { type: "user", userId: principal.userId };
  }
  return null;
}

/**
 * True when the walked upstream graph (blocked issue -> its open blockers)
 * contains a cycle anywhere, not only one through the start issue (F1).
 * Kahn's algorithm: a node left with an unconsumed incoming edge lies on, or
 * downstream of, a cycle. An acyclic diamond drains completely.
 */
export function upstreamGraphHasCycle(blockersOf: Map<string, string[]>) {
  const pendingBlockers = new Map<string, number>();
  const blockedBy = new Map<string, string[]>();
  for (const [blocked, blockers] of blockersOf) {
    pendingBlockers.set(blocked, (pendingBlockers.get(blocked) ?? 0) + blockers.length);
    for (const blocker of blockers) {
      if (!pendingBlockers.has(blocker)) pendingBlockers.set(blocker, 0);
      blockedBy.set(blocker, [...(blockedBy.get(blocker) ?? []), blocked]);
    }
  }
  const ready = [...pendingBlockers].filter(([, count]) => count === 0).map(([id]) => id);
  let drained = 0;
  while (ready.length > 0) {
    const id = ready.pop()!;
    drained += 1;
    for (const blocked of blockedBy.get(id) ?? []) {
      const left = pendingBlockers.get(blocked)! - 1;
      pendingBlockers.set(blocked, left);
      if (left === 0) ready.push(blocked);
    }
  }
  return drained < pendingBlockers.size;
}

async function readUnresolvedDependency(db: Db, issue: IssueRow): Promise<"none" | "unresolved" | "cycle" | "unreadable"> {
  const unresolvedBlockers = async (blockedIds: string[]) => db
    .select({ blockedId: issueRelations.relatedIssueId, blockerId: issueRelations.issueId })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.issueId, issues.id))
    .where(and(
      eq(issueRelations.companyId, issue.companyId),
      inArray(issueRelations.relatedIssueId, blockedIds),
      eq(issueRelations.type, "blocks"),
      eq(issues.companyId, issue.companyId),
      notInArray(issues.status, ["done", "cancelled"]),
      isNull(issues.hiddenAt),
    ));
  let frontier = [issue.id];
  const seen = new Set<string>([issue.id]);
  // Every edge of the walked graph, so a cycle further upstream is found too.
  const blockersOf = new Map<string, string[]>();
  while (frontier.length > 0) {
    const rows = await unresolvedBlockers(frontier);
    const next: string[] = [];
    for (const row of rows) {
      blockersOf.set(row.blockedId, [...(blockersOf.get(row.blockedId) ?? []), row.blockerId]);
      if (seen.has(row.blockerId)) continue;
      seen.add(row.blockerId);
      next.push(row.blockerId);
    }
    if (seen.size > DEPENDENCY_WALK_LIMIT) return "unreadable";
    frontier = next;
  }
  if (blockersOf.size === 0) return "none";
  return upstreamGraphHasCycle(blockersOf) ? "cycle" : "unresolved";
}

async function hasPendingIssueApproval(db: Db, companyId: string, issueId: string) {
  const [row] = await db
    .select({ id: approvals.id })
    .from(issueApprovals)
    .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
    .where(and(
      eq(issueApprovals.companyId, companyId),
      eq(issueApprovals.issueId, issueId),
      eq(approvals.companyId, companyId),
      inArray(approvals.status, ["pending", "revision_requested"]),
    ))
    .limit(1);
  return Boolean(row);
}

async function hasHeldAnswer(db: Db, companyId: string, issueId: string) {
  const [row] = await db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.status, "cancelled"),
      eq(agentWakeupRequests.error, ANSWER_CONTINUATION_HELD),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
    ))
    .limit(1);
  return Boolean(row);
}

async function hasPendingCaseHandoff(db: Db, companyId: string, issueId: string) {
  const [row] = await db.execute<{ found: boolean }>(
    sql`select ${pendingAgentCaseHandoffCondition(db, companyId, issueId)} as found`,
  );
  return row?.found === true;
}

async function readParticipant(db: Db, issue: IssueRow, unreadable: string[]): Promise<OrphanedActiveWorkParticipant> {
  let principal: { type: "agent"; agentId: string } | { type: "user"; userId: string } | null = null;
  let source: "assignee" | "stage" = "assignee";
  if (issue.status === "in_review") {
    const raw = issue.executionState as Record<string, unknown> | null;
    if (raw && raw.status === "pending") {
      const state = parseIssueExecutionState(raw);
      principal = readPrincipal(state?.currentParticipant ?? raw.currentParticipant);
      if (!principal) unreadable.push("execution_state");
      source = "stage";
    }
  }
  if (!principal && source === "assignee") {
    if (issue.assigneeUserId) principal = { type: "user", userId: issue.assigneeUserId };
    else if (issue.assigneeAgentId) principal = { type: "agent", agentId: issue.assigneeAgentId };
  }
  if (!principal) return { kind: "none" };
  if (principal.type === "user") return { kind: "user", userId: principal.userId, source };

  const [agent] = await db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      reportsTo: agents.reportsTo,
      status: agents.status,
      pauseReason: agents.pauseReason,
      lifecycleState: agents.lifecycleState,
      lifecycleHolds: agents.lifecycleHolds,
    })
    .from(agents)
    .where(eq(agents.id, principal.agentId))
    .limit(1);
  if (!agent || agent.companyId !== issue.companyId) {
    return { kind: "agent", agentId: principal.agentId, source, paused: false, pauseReason: null, budgetHold: false,
      eligibility: "missing" };
  }
  const holds = Array.isArray(agent.lifecycleHolds) ? agent.lifecycleHolds.map(String) : [];
  const paused = agent.status === "paused";
  let eligibility = "eligible";
  if (isAgentAwaitingSetup(agent)) eligibility = "awaiting_setup";
  else if (!paused) {
    const invokability = await evaluateAgentInvokabilityFromDb(db, agent);
    if (!invokability.invokable) eligibility = invokability.reason;
  }
  return {
    kind: "agent",
    agentId: agent.id,
    source,
    paused,
    pauseReason: agent.pauseReason ?? null,
    budgetHold: holds.includes("budget"),
    eligibility,
  };
}

function emptyFacts(issue: IssueRow, unreadable: string[] = []): OrphanedActiveWorkFacts {
  return {
    issueId: issue.id,
    companyId: issue.companyId,
    status: issue.status,
    hidden: issue.hiddenAt !== null || issue.harnessKind !== null,
    unreadable,
    pauseHold: false,
    pendingInteraction: false,
    pendingApproval: false,
    dependency: "none",
    responseWait: false,
    answerHeld: false,
    reviewHoldEscalated: false,
    providerQuotaMonitor: false,
    invocationBudgetBlocked: false,
    caseHandoff: false,
    sessionGoal: false,
    authSuppressed: false,
    participant: { kind: "none" },
    participantExecutionPath: false,
    otherExecutionPath: false,
    monitor: "none",
    boardRecoveryActionKind: null,
    unblockDescriptor: false,
  };
}

/** Reads every fact the classifier needs from committed state. Read only. */
export async function readOrphanedActiveWorkFacts(
  db: Db,
  issue: IssueRow,
  now: Date = new Date(),
): Promise<OrphanedActiveWorkFacts> {
  const base = emptyFacts(issue);
  if (!(ACTIVE_STATUSES as readonly string[]).includes(issue.status) || base.hidden) return base;

  const unreadable = base.unreadable;
  // Missing evidence is never read as "no path": it makes the result ambiguous.
  const read = async <T>(fact: string, fallback: T, reader: () => Promise<T>): Promise<T> => {
    try {
      return await reader();
    } catch (error) {
      logger.warn({ err: error, issueId: issue.id, fact }, "orphaned-active-work fact unreadable");
      unreadable.push(fact);
      return fallback;
    }
  };

  const facts = base;
  facts.participant = await read("participant", { kind: "none" } as OrphanedActiveWorkParticipant,
    () => readParticipant(db, issue, unreadable));
  const participantAgentId = facts.participant.kind === "agent" ? facts.participant.agentId : null;
  const latestRun = await read("latest_run", null, () => readLatestIssueRun(db, issue.companyId, issue.id));

  facts.pauseHold = await read("pause_hold", false,
    () => isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id));
  facts.pendingApproval = await read("approval", false, () => hasPendingIssueApproval(db, issue.companyId, issue.id));
  facts.pendingInteraction = await read("interaction", false,
    () => hasPendingWakeInteraction(db, issue.companyId, issue.id));
  const dependency = await read("dependency", "none" as const, () => readUnresolvedDependency(db, issue));
  if (dependency === "unreadable") unreadable.push("dependency_graph");
  else facts.dependency = dependency;
  // The shared durable-wait predicate covers native/chat waits and dependencies;
  // the monitor is judged separately with the validity test (rule 11).
  const durableWait = await read("durable_wait", false,
    () => hasPersistedDurableWaitPath(db, { ...issue, monitorNextCheckAt: null }, latestRun));
  facts.responseWait = durableWait && facts.dependency === "none" && dependency !== "unreadable";
  facts.answerHeld = await read("answer_hold", false, () => hasHeldAnswer(db, issue.companyId, issue.id));
  facts.providerQuotaMonitor = hasPendingProviderQuotaRecoveryMonitor(issue, latestRun, now);
  if (participantAgentId) {
    facts.invocationBudgetBlocked = await read("budget", false, async () => Boolean(
      await budgetService(db).getInvocationBlock(issue.companyId, participantAgentId,
        { issueId: issue.id, projectId: issue.projectId }),
    ));
    facts.sessionGoal = await read("session_goal", false, async () =>
      (await listUnfinishedSessionGoalBindings(db, [issue.id])).has(`${issue.companyId}:${issue.id}:${participantAgentId}`));
    facts.participantExecutionPath = await read("execution_path", false,
      () => hasActiveExecutionPath(db, issue.companyId, issue.id, participantAgentId));
  }
  facts.caseHandoff = await read("case_handoff", false, () => hasPendingCaseHandoff(db, issue.companyId, issue.id));
  facts.authSuppressed = Boolean(latestRun && (!participantAgentId || latestRun.agentId === participantAgentId) &&
    // Same test as recovery's continuation classifier: the user must reconnect
    // or grant access, or the provider quota needs action.
    (isProviderAccessActionRequired(latestRun) || isProviderQuotaActionRequired(latestRun)));
  if (!facts.participantExecutionPath) {
    facts.otherExecutionPath = await read("execution_path", false,
      () => hasActiveExecutionPath(db, issue.companyId, issue.id, null));
  }
  if (issue.monitorNextCheckAt) {
    facts.monitor = hasUnconsumedIssueMonitorPath({ ...issue, title: issue.title ?? "" }, now) ? "valid" : "invalid";
  }
  const recoveryAction = await read("recovery_action", null,
    () => issueRecoveryActionService(db).getActiveForIssue(issue.companyId, issue.id));
  facts.boardRecoveryActionKind = recoveryAction?.ownerType === "board" ? recoveryAction.kind : null;
  facts.unblockDescriptor = issue.unblockDescriptor !== null && issue.unblockDescriptor !== undefined;
  return facts;
}

/**
 * Reads the facts in a savepoint. A failed SQL read aborts its transaction, so
 * after a failure the savepoint is rolled back and the issue is reported as
 * `ambiguous:unreadable:facts`; the caller's transaction stays usable.
 */
async function readFactsIsolated(db: Db, issue: IssueRow, now: Date): Promise<OrphanedActiveWorkFacts> {
  try {
    return await db.transaction(async (savepoint) => readOrphanedActiveWorkFacts(savepoint as unknown as Db, issue, now));
  } catch (error) {
    logger.warn({ err: error, issueId: issue.id }, "orphaned-active-work facts unreadable");
    return emptyFacts(issue, ["facts"]);
  }
}

async function readIssueRow(db: Db, companyId: string, issueId: string): Promise<IssueRow | null> {
  const [row] = await db
    .select(issueRowFields)
    .from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
    .limit(1);
  return row ?? null;
}

/**
 * The latest detected row that no cleared row closes (at most one under the
 * lock). One range read of the issue's R-2 rows on the existing
 * `(company_id, entity_type, entity_id, created_at)` index; no new index (N-1).
 */
export async function readOpenOrphanedActiveWorkEpisode(db: Db, companyId: string, issueId: string) {
  const rows = await db
    .select({
      id: activityLog.id,
      action: activityLog.action,
      episodeId: sql<string | null>`${activityLog.details} ->> 'episodeId'`,
      fingerprint: sql<string | null>`${activityLog.details} ->> 'fingerprint'`,
      class: sql<string | null>`${activityLog.details} ->> 'class'`,
      cause: sql<string | null>`${activityLog.details} ->> 'cause'`,
      createdAt: activityLog.createdAt,
    })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, issueId),
      inArray(activityLog.action, [ORPHANED_ACTIVE_WORK_DETECTED_ACTION, ORPHANED_ACTIVE_WORK_CLEARED_ACTION]),
    ))
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id));
  const closed = new Set(rows.filter((row) => row.action === ORPHANED_ACTIVE_WORK_CLEARED_ACTION).map((row) => row.episodeId));
  const open = rows.find((row) => row.action === ORPHANED_ACTIVE_WORK_DETECTED_ACTION && !closed.has(row.id));
  return open
    ? { episodeId: open.id, fingerprint: open.fingerprint, class: open.class, cause: open.cause, detectedAt: open.createdAt }
    : null;
}

export type OrphanedActiveWorkEvaluation =
  | { outcome: "unchanged" | "none"; classification: OrphanedActiveWorkClassification | null }
  | { outcome: "detected"; episodeId: string; classification: OrphanedActiveWorkClassification }
  | { outcome: "cleared"; episodeId: string; classification: OrphanedActiveWorkClassification | null }
  | { outcome: "replaced"; clearedEpisodeId: string; episodeId: string; classification: OrphanedActiveWorkClassification };

function recordInput(companyId: string, issueId: string, action: string, details: Record<string, unknown>) {
  return {
    companyId,
    actorType: "system" as const,
    actorId: ORPHANED_ACTIVE_WORK_ACTOR_ID,
    action,
    entityType: "issue",
    entityId: issueId,
    details,
  };
}

/**
 * Evaluates one issue from committed state in its own short transaction and
 * records a detected/cleared activity row when the open episode changes.
 * Serialised among R-2 evaluators by a per-(company, issue) advisory lock (N-2).
 */
export async function evaluateOrphanedActiveWork(
  db: Db,
  input: { companyId: string; issueId: string; now?: Date; clearOnly?: boolean },
): Promise<OrphanedActiveWorkEvaluation> {
  // A creation event (a wake enqueue) can only end an episode. Without an open
  // episode its cost is this one indexed read (R2-X05). The read is repeated
  // under the lock, because another evaluator may clear the episode first.
  if (input.clearOnly && !(await readOpenOrphanedActiveWorkEpisode(db, input.companyId, input.issueId))) {
    return { outcome: "none", classification: null };
  }
  const publications: ActivityPublication[] = [];
  const evaluation = await db.transaction(async (tx) => {
    const database = tx as unknown as Db;
    await database.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${"orphan:" + input.companyId + ":" + input.issueId}, 0))`,
    );
    const issue = await readIssueRow(database, input.companyId, input.issueId);
    const facts = issue ? await readFactsIsolated(database, issue, input.now ?? new Date()) : null;
    const classification = facts ? classifyOrphanedActiveWork(facts) : null;
    const open = await readOpenOrphanedActiveWorkEpisode(database, input.companyId, input.issueId);
    const finding = classification && (classification.class === "orphan" || classification.class === "ambiguous")
      ? classification
      : null;
    const fingerprint = finding && issue
      ? orphanedActiveWorkFingerprint({ issueId: issue.id, status: issue.status }, finding)
      : null;

    if (open && fingerprint && open.fingerprint === fingerprint) {
      return { outcome: "unchanged", classification } as const;
    }
    // A clear-only evaluation (a creation event such as a wake enqueue, which
    // may be a stale informational alert) never opens or replaces an episode:
    // with no open episode, or with a finding that differs from the open one,
    // it leaves the record as it is for the next full event (F3).
    if (input.clearOnly && (!open || finding)) {
      return open
        ? { outcome: "unchanged", classification } as const
        : { outcome: "none", classification } as const;
    }
    let clearedEpisodeId: string | null = null;
    if (open) {
      const cleared = await persistActivity(database, recordInput(input.companyId, input.issueId,
        ORPHANED_ACTIVE_WORK_CLEARED_ACTION, {
          episodeId: open.episodeId,
          class: classification?.class ?? "out_of_scope",
          cause: classification?.cause ?? "out_of_scope",
          ...(finding ? { reason: "cause_changed" } : { reason: "path_present" }),
        }));
      publications.push(cleared.publication);
      clearedEpisodeId = open.episodeId;
    }
    if (!finding || !fingerprint || !issue) {
      return clearedEpisodeId
        ? { outcome: "cleared", episodeId: clearedEpisodeId, classification } as const
        : { outcome: "none", classification } as const;
    }
    const episodeId = randomUUID();
    const detected = await persistActivity(database, recordInput(input.companyId, input.issueId,
      ORPHANED_ACTIVE_WORK_DETECTED_ACTION, {
        episodeId,
        class: finding.class,
        cause: finding.cause,
        fingerprint,
        status: issue.status,
        missingPathKinds: finding.missingPathKinds,
        ...(finding.effectiveParticipantId && facts?.participant.kind === "agent"
          ? { effectiveParticipantId: finding.effectiveParticipantId }
          : {}),
      }), { id: episodeId });
    publications.push(detected.publication);
    return clearedEpisodeId
      ? { outcome: "replaced", clearedEpisodeId, episodeId, classification: finding } as const
      : { outcome: "detected", episodeId, classification: finding } as const;
  });
  for (const publication of publications) {
    try {
      publishActivity(publication);
    } catch (error) {
      logger.warn({ err: error, issueId: input.issueId }, "orphaned-active-work activity publication failed");
    }
  }
  return evaluation;
}

/** The active issues an agent owns as assignee or as the pending review-stage participant (N-5). */
export async function listAgentActiveIssueIds(db: Db, companyId: string, agentId: string) {
  const rows = await db
    .select({ id: issues.id })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      inArray(issues.status, [...ACTIVE_STATUSES]),
      visibleIssueCondition(),
      or(
        eq(issues.assigneeAgentId, agentId),
        and(
          eq(issues.status, "in_review"),
          sql`${issues.executionState} ->> 'status' = 'pending'`,
          sql`${issues.executionState} -> 'currentParticipant' ->> 'type' = 'agent'`,
          sql`${issues.executionState} -> 'currentParticipant' ->> 'agentId' = ${agentId}`,
        ),
      ),
    ))
    .orderBy(asc(issues.id))
    .limit(AGENT_EVENT_ISSUE_LIMIT + 1);
  if (rows.length > AGENT_EVENT_ISSUE_LIMIT) {
    logger.warn({ companyId, agentId, limit: AGENT_EVENT_ISSUE_LIMIT },
      "orphaned-active-work agent event exceeds its fan-out cap; the remaining issues are evaluated on their own next event");
  }
  return rows.slice(0, AGENT_EVENT_ISSUE_LIMIT).map((row) => row.id);
}

// ---------------------------------------------------------------------------
// Post-commit hooks

type Evaluate = (db: Db, input: { companyId: string; issueId: string; clearOnly?: boolean }) => Promise<unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `full` stays false while every event so far was clear-only. */
type Pending = { running: boolean; again: boolean; full: boolean };
const pendingEvaluations = new Map<string, Pending>();
const inFlight = new Set<Promise<void>>();

function track(promise: Promise<void>) {
  inFlight.add(promise);
  void promise.finally(() => inFlight.delete(promise));
}

/** Resolves once every scheduled evaluation has finished (tests and shutdown). */
export async function drainOrphanedActiveWorkEvaluations() {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

function scheduleIssueEvaluation(db: Db, evaluate: Evaluate, companyId: string, issueId: string, clearOnly = false) {
  const key = `${companyId}:${issueId}`;
  const pending = pendingEvaluations.get(key);
  if (pending) {
    // A running evaluation may have read state before this event committed.
    if (pending.running) pending.again = true;
    if (!clearOnly) pending.full = true;
    return;
  }
  const state: Pending = { running: false, again: false, full: !clearOnly };
  pendingEvaluations.set(key, state);
  track((async () => {
    try {
      do {
        const full = state.full;
        state.again = false;
        state.full = false;
        state.running = true;
        try {
          await evaluate(db, full ? { companyId, issueId } : { companyId, issueId, clearOnly: true });
        } catch (error) {
          logger.warn({ err: error, companyId, issueId }, "orphaned-active-work evaluation failed; the next event re-evaluates");
        }
      } while (state.again);
    } finally {
      pendingEvaluations.delete(key);
    }
  })());
}

function scheduleAgentEvaluation(db: Db, evaluate: Evaluate, companyId: string, agentId: string) {
  track((async () => {
    try {
      const issueIds = await listAgentActiveIssueIds(db, companyId, agentId);
      for (const issueId of issueIds) scheduleIssueEvaluation(db, evaluate, companyId, issueId);
    } catch (error) {
      logger.warn({ err: error, companyId, agentId }, "orphaned-active-work agent event could not list its issues");
    }
  })());
}

/**
 * Explicit post-commit evaluation for a caller that is already past its
 * commit (the run-release hook, N-3). Never throws.
 */
export function evaluateOrphanedActiveWorkAfterCommit(db: Db, scope: { companyId: string; issueId: string }) {
  if (!isOrphanedActiveWorkDetectionEnabled() || !UUID_RE.test(scope.issueId) || !UUID_RE.test(scope.companyId)) return;
  // Only where the detector is installed (the server, or a test that opts in).
  const installation = installedEvaluators.has(db)
    ? { db, evaluate: installedEvaluators.get(db)! }
    : defaultInstallation;
  if (!installation) return;
  scheduleIssueEvaluation(installation.db, installation.evaluate, scope.companyId, scope.issueId);
}

const installedEvaluators = new WeakMap<object, Evaluate>();
let defaultInstallation: { db: Db; evaluate: Evaluate } | null = null;

/**
 * Subscribes the evaluator to the post-commit signal. Idempotent per database.
 * Only settled events that name an issue or an agent are evaluated; a signal
 * without hints (reconnect reconstruction, a cross-process notification) is
 * ignored, so the listener can never act as a sweep.
 */
export function installOrphanedActiveWorkDetector(db: Db, options: { evaluate?: Evaluate } = {}) {
  const evaluate = options.evaluate ?? evaluateOrphanedActiveWork;
  if (installedEvaluators.has(db)) {
    installedEvaluators.set(db, evaluate);
    if (defaultInstallation?.db === db) defaultInstallation = { db, evaluate };
    return () => undefined;
  }
  installedEvaluators.set(db, evaluate);
  defaultInstallation ??= { db, evaluate };
  const unsubscribe = subscribeDatabaseWork(db, ORPHANED_ACTIVE_WORK_SIGNAL, (event, hints) => {
    if (event !== "settled" || !hints || !isOrphanedActiveWorkDetectionEnabled()) return;
    const current = installedEvaluators.get(db) ?? evaluate;
    // One evaluation per issue per settlement; a full hint supersedes a clear-only one.
    const issueEvents = new Map<string, { companyId: string; issueId: string; clearOnly: boolean }>();
    for (const hint of hints) {
      const [kind, companyId, id] = hint.split(":");
      if (!companyId || !id || !UUID_RE.test(companyId) || !UUID_RE.test(id)) continue;
      if (kind === "agent") {
        scheduleAgentEvaluation(db, current, companyId, id);
      } else if (kind === "issue" || kind === "issue-clear") {
        const key = `${companyId}:${id}`;
        const clearOnly = kind === "issue-clear" && (issueEvents.get(key)?.clearOnly ?? true);
        issueEvents.set(key, { companyId, issueId: id, clearOnly });
      }
    }
    for (const event of issueEvents.values()) {
      scheduleIssueEvaluation(db, current, event.companyId, event.issueId, event.clearOnly);
    }
  });
  return () => {
    unsubscribe();
    installedEvaluators.delete(db);
    if (defaultInstallation?.db === db) defaultInstallation = null;
  };
}

// ---------------------------------------------------------------------------
// Read-only projection (GET /api/companies/:companyId/orphaned-active-work)

export interface OrphanedActiveWorkProjectionRow {
  issueId: string;
  identifier: string | null;
  status: string;
  class: OrphanedActiveWorkClass;
  cause: string;
  missingPathKinds: string[];
  effectiveParticipantId: string | null;
  /** `open`: a detected episode is open; `unrecorded`: orphan/ambiguous with no open episode. */
  recording: "open" | "unrecorded" | "not_applicable";
  episodeId: string | null;
  detectedAt: string | null;
}

export interface OrphanedActiveWorkProjection {
  items: OrphanedActiveWorkProjectionRow[];
  nextCursor: string | null;
  limit: number;
  totals: { readableActiveIssues: number };
}

/**
 * Classifies the actor's readable active issues, one page at a time, in a
 * read-only transaction. It writes nothing and has no server-side caller.
 * `readCondition` is the actor's `issueReadSqlCondition`, applied in SQL
 * before any classification.
 */
export async function readOrphanedActiveWorkProjection(
  db: Db,
  input: { companyId: string; readCondition: SQL; cursor?: string | null; limit?: number; now?: Date },
): Promise<OrphanedActiveWorkProjection> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? ORPHANED_ACTIVE_WORK_PAGE_DEFAULT)),
    ORPHANED_ACTIVE_WORK_PAGE_MAX);
  const scope = and(
    eq(issues.companyId, input.companyId),
    inArray(issues.status, [...ACTIVE_STATUSES]),
    visibleIssueCondition(),
    input.readCondition,
  );
  return db.transaction(async (tx) => {
    const database = tx as unknown as Db;
    const page = await database
      .select(issueRowFields)
      .from(issues)
      .where(and(scope, input.cursor ? gt(issues.id, input.cursor) : undefined))
      .orderBy(asc(issues.id))
      .limit(limit + 1);
    const [{ count }] = await database
      .select({ count: sql<number>`count(*)::int` })
      .from(issues)
      .where(scope);
    const rows = page.slice(0, limit);
    const items: OrphanedActiveWorkProjectionRow[] = [];
    const now = input.now ?? new Date();
    for (const issue of rows) {
      const facts = await readFactsIsolated(database, issue, now);
      const classification = classifyOrphanedActiveWork(facts);
      if (!classification) continue;
      const finding = classification.class === "orphan" || classification.class === "ambiguous";
      const open = await readOpenOrphanedActiveWorkEpisode(database, issue.companyId, issue.id);
      items.push({
        issueId: issue.id,
        identifier: issue.identifier,
        status: issue.status,
        class: classification.class,
        cause: classification.cause,
        missingPathKinds: classification.missingPathKinds,
        effectiveParticipantId: classification.effectiveParticipantId,
        recording: open ? "open" : finding ? "unrecorded" : "not_applicable",
        episodeId: open?.episodeId ?? null,
        detectedAt: open?.detectedAt ? new Date(open.detectedAt).toISOString() : null,
      });
    }
    return {
      items,
      nextCursor: page.length > limit ? rows[rows.length - 1]!.id : null,
      limit,
      totals: { readableActiveIssues: count },
    };
  }, { accessMode: "read only" });
}
