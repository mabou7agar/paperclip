import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { adaptiveAdmissionEnabled, sampleAdmission, type AdmissionCheck } from "./admission-capacity.js";

// Called inside the claim transaction only. Count reservations across companies
// sharing this worker pool, but never return another tenant's identifiers.
export async function reserveAdmission(tx: Db, runId: string, agentLimit: number,
  fits: AdmissionCheck, onFull?: () => void, fastLane = false) {
  // Try instead of waiting: a competing transaction may already hold an issue
  // or wake lock. A miss leaves the original durable queue entry untouched.
  const [lock] = await tx.execute<{ acquired: boolean }>(
    sql`select pg_try_advisory_xact_lock(17823463, 1) as acquired`);
  if (lock?.acquired) {
    const [usage] = await tx.execute<{ total: number; starting: number; owned: number; fast: number; conflict: boolean }>(sql`
      with contenders as (
        select h.id, h.agent_id, h.company_id, h.started_at,
          coalesce(h.native_issue_id::text, h.issue_id::text, h.context_snapshot->>'issueId', h.context_snapshot->>'taskId') as task,
          h.context_snapshot #>> '{paperclipWorkspace,cwd}' as started_path
        from heartbeat_runs h where h.status='running' or h.id=${runId}
      ), slots as (
        select c.*, w.id as workspace, w.cwd,
          -- The same reading as parseHeartbeatPolicy(agent).fastLane.
          coalesce(ag.runtime_config->'heartbeat'->'fastLane' = 'true'::jsonb, false) as fast_lane
        from contenders c
        left join agents ag on ag.id=c.agent_id
        left join issues i on i.company_id=c.company_id and i.id=case
          when c.task ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then c.task::uuid
        end
        left join execution_workspaces w on w.id=i.execution_workspace_id and w.company_id=c.company_id
      )
      select count(b.id)::int as total,
        -- New starts may not have consumed their CPU or memory yet.
        count(b.id) filter(where b.started_at is null or b.started_at > clock_timestamp() - interval '10 seconds')::int as starting,
        count(b.id) filter(where b.agent_id=a.agent_id)::int as owned,
        count(b.id) filter(where b.fast_lane)::int as fast,
        coalesce(bool_or((a.company_id=b.company_id and a.task=b.task) or
          a.workspace=b.workspace or a.cwd=b.cwd or a.cwd=b.started_path),false) as conflict
      from slots a left join slots b on a.id<>b.id where a.id=${runId}
    `);
    if (usage && usage.owned < agentLimit && fits(usage.total, usage.starting, fastLane ? usage.fast : undefined)) {
      if (!usage.conflict) return true;
    } else onFull?.();
  }
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.queuedRunCapacity);
  return false;
}

export async function prepareAdmission(runId: string, agentLimit: number, onFull?: () => void, fastLane = false) {
  if (!adaptiveAdmissionEnabled()) return null;
  // Read the host before taking database locks. Missing telemetry holds work.
  const fits = await sampleAdmission().catch(() => () => false);
  return (tx: Db) => reserveAdmission(tx, runId, agentLimit, fits, onFull, fastLane);
}
