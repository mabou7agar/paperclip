import { agentWakeupRequests } from "@paperclipai/db";
import { sql } from "drizzle-orm";

// The payload issue as a uuid (null when it is not one), so the issue primary
// key index serves these lookups; equivalent to comparing id::text.
const payloadIssueUuidSql = sql`case when (${agentWakeupRequests.payload}->>'issueId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${agentWakeupRequests.payload}->>'issueId')::uuid end`;

/** A saved request for the current participant, not a general recovery wake.
 * Eligibility here only selects an obligation; canonical release still owns
 * process cleanup, pauses, budgets, access, and execution admission. */
export const pendingExecutionStageReceiptSql = sql<boolean>`exists (
  select 1 from issues stage_issue
  where stage_issue.company_id = ${agentWakeupRequests.companyId}
    and stage_issue.id = ${payloadIssueUuidSql}
    and stage_issue.status not in ('done', 'cancelled')
    and stage_issue.execution_state->>'status' = 'pending'
    and stage_issue.execution_state->>'currentStageId' = ${agentWakeupRequests.payload}#>>'{executionStage,stageId}'
    and stage_issue.execution_state#>>'{currentParticipant,agentId}' = ${agentWakeupRequests.agentId}::text
    and ((${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeReason}' = 'execution_review_requested'
        and stage_issue.execution_state->>'currentStageType' = 'review')
      or (${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeReason}' = 'execution_approval_requested'
        and stage_issue.execution_state->>'currentStageType' = 'approval'))
)`;

/** A pause preserves the current obligation even while the agent cannot run.
 * Promotion separately yields to any existing execution-wait owner. */
export const currentExecutionStageReceiptSql = sql<boolean>`
  ${pendingExecutionStageReceiptSql}
  and exists (select 1 from issues dispatch_issue
    where dispatch_issue.company_id = ${agentWakeupRequests.companyId}
      and dispatch_issue.id = ${payloadIssueUuidSql}
      and dispatch_issue.status = 'in_review' and dispatch_issue.execution_run_id is null)
  and coalesce(${agentWakeupRequests.payload}->'executionWait', 'null'::jsonb) = 'null'::jsonb
  and exists (select 1 from agents stage_agent
    where stage_agent.id = ${agentWakeupRequests.agentId}
      and stage_agent.company_id = ${agentWakeupRequests.companyId}
      and stage_agent.status not in ('paused', 'terminated', 'pending_approval'))
`;
