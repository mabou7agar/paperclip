import type { RunDispatchScope } from "../run-dispatch-notifications.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { registerDeadlineWork } from "../deadline-work.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";

export function registerRunDispatchWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: {
    promoteDueScheduledRetries(): Promise<unknown>;
    nextScheduledRetryAt(): Promise<number | null>;
    resumeQueuedRunsAfterDrain(scope?: RunDispatchScope): Promise<unknown>;
    staleQueuedRuns?(ageMs: number): Promise<Array<{ id: string; companyId: string }>>;
    schedulingSuppressed(): Promise<boolean>;
  },
  canRun: () => boolean,
  reconcileMs?: number,
) {
  let suppressed = false;
  const retries = registerDeadlineWork(coordinator, DELIVERY_QUEUES.scheduledRetryDispatch, {
    retryMs: 30_000,
    continuationMs: 1_000,
    notificationCoalesceMs: 1_000,
    canRun,
    run: async signal => {
      suppressed = await owner.schedulingSuppressed();
      if (!signal.aborted && !suppressed && canRun()) await owner.promoteDueScheduledRetries();
    },
    next: () => suppressed ? Promise.resolve(null) : owner.nextScheduledRetryAt(),
  });
  const scopes = new Set<string>(["*"]);
  // Standalone producers may have no shared LISTEN channel. Recover a missed
  // hint once per unstarted run. Real capacity/hold changes still signal normally.
  const interval = reconcileMs && owner.staleQueuedRuns ? Math.max(30_000, reconcileMs) : null;
  let checkAt = interval ? Date.now() + interval : null;
  let observed = new Set<string>();
  const queue = registerDeadlineWork(coordinator, DELIVERY_QUEUES.queuedRunDispatch, {
    retryMs: 30_000,
    notificationCoalesceMs: 1_000,
    canRun,
    onSettled: hints => { for (const hint of hints ?? ["*"]) scopes.add(hint); },
    run: async signal => {
      if (interval && checkAt !== null && Date.now() >= checkAt && owner.staleQueuedRuns) {
        if (!signal.aborted && canRun() && !await owner.schedulingSuppressed()) {
          const rows = await owner.staleQueuedRuns(interval);
          if (signal.aborted || !canRun()) return;
          for (const row of rows) {
            if (!observed.has(row.id)) scopes.add(JSON.stringify({ companyId: row.companyId }));
          }
          observed = new Set(rows.map(row => row.id));
        }
        checkAt = Date.now() + interval;
      }
      const requested = scopes.has("*") ? ["*"] : [...scopes];
      if (requested[0] === "*") scopes.clear();
      else for (const hint of requested) scopes.delete(hint);
      for (let index = 0; index < requested.length; index++) {
        if (signal.aborted || !canRun()) {
          for (const hint of requested.slice(index)) scopes.add(hint);
          return;
        }
        try {
          await owner.resumeQueuedRunsAfterDrain(requested[index] === "*" ? undefined : JSON.parse(requested[index]) as RunDispatchScope);
        } catch (error) {
          for (const hint of requested.slice(index)) scopes.add(hint);
          throw error;
        }
      }
    },
    next: async () => checkAt,
  });
  // Use a distinct topic: PostgreSQL notifications omit local hint payloads.
  // A capacity hold must never signal immediate re-dispatch on another server.
  let due: number | null = null;
  const capacity = registerDeadlineWork(coordinator, DELIVERY_QUEUES.queuedRunCapacity, {
    canRun,
    retryMs: 30_000,
    onSettled: () => { due ??= Date.now() + 5000; },
    run: async signal => {
      if (signal.aborted || due === null || Date.now() < due) return;
      due = null;
      scopes.add("*");
      queue.wake();
    },
    next: async () => due,
  });
  return {
    retries,
    ready: Promise.all([retries.ready, queue.ready, capacity.ready]),
    wake() { scopes.add("*"); retries.wake(); queue.wake(); },
    async stop() { await Promise.all([retries.stop(), queue.stop(), capacity.stop()]); },
  };
}
