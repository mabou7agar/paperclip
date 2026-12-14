import { signalDatabaseWork } from "@paperclipai/db/work-signals";

/**
 * OSA-817 R-2 post-commit hook signal. Call inside the transaction that
 * changes an issue's or an agent's state; the detector evaluates only after the
 * outermost transaction settles. No table, timer or queue: a process that dies
 * before settlement loses this evaluation, and the next event on the same
 * issue re-evaluates from committed state (stated limit, Q-1).
 */
export const ORPHANED_ACTIVE_WORK_SIGNAL = "orphaned-active-work";

let detectionEnabled = true;
/** Test seam for T-9: compare counts with R-2 on and off. */
export function setOrphanedActiveWorkDetectionEnabled(enabled: boolean) {
  detectionEnabled = enabled;
}
export function isOrphanedActiveWorkDetectionEnabled() {
  return detectionEnabled;
}

export function orphanedActiveWorkIssueHint(companyId: string, issueId: string) {
  return `issue:${companyId}:${issueId}`;
}

export function orphanedActiveWorkAgentHint(companyId: string, agentId: string) {
  return `agent:${companyId}:${agentId}`;
}

/**
 * Hooks (a), (c), (d), (e), (g): an issue's state changed. Without an issue,
 * nothing is signalled. `clearOnly` marks a creation event (a wake enqueue):
 * it is evaluated only if an episode is open, so its common path is one
 * indexed read.
 */
export async function notifyOrphanedActiveWork(
  tx: object,
  scope: { companyId: string; issueId?: string | null; clearOnly?: boolean },
) {
  if (!detectionEnabled || !scope.issueId) return;
  await signalDatabaseWork(tx, ORPHANED_ACTIVE_WORK_SIGNAL, scope.clearOnly
    ? `issue-clear:${scope.companyId}:${scope.issueId}`
    : orphanedActiveWorkIssueHint(scope.companyId, scope.issueId));
}

/**
 * Hook (f): an agent's status, pause reason or lifecycle holds changed. After
 * settlement, each active issue the agent owns as assignee or pending stage
 * participant is evaluated (capped, N-5).
 */
export async function notifyOrphanedActiveWorkForAgent(tx: object, scope: { companyId: string; agentId: string }) {
  if (!detectionEnabled) return;
  await signalDatabaseWork(tx, ORPHANED_ACTIVE_WORK_SIGNAL, orphanedActiveWorkAgentHint(scope.companyId, scope.agentId));
}
