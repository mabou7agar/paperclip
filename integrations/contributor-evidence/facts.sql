begin read only;
set local statement_timeout='15s';
with current_scope as (
  select i.company_id, i.id, i.assignee_agent_id, i.project_id, e.id workspace,
         e.branch_name, e.repo_url, e.cwd, t.resolved_by_run_id,
         t.result#>>'{answers,0,otherText}' answer
  from issues i
  join execution_workspaces e on e.id=i.execution_workspace_id and e.company_id=i.company_id
    and e.project_id=i.project_id and e.source_issue_id=i.id and e.status='active'
  join issue_thread_interactions t on t.company_id=i.company_id and t.issue_id=i.id
  join heartbeat_runs h on h.id=t.resolved_by_run_id and h.agent_id=t.resolved_by_agent_id
    and h.company_id=i.company_id and h.issue_id=i.id and h.status='succeeded'
  join agents reviewer on reviewer.company_id=i.company_id and reviewer.id=:'reviewer'
  where i.id=:'issue' and i.company_id=:'company' and i.status_version=:'version'
    and i.status not in ('done','cancelled') and i.hidden_at is null
    and e.id=:'workspace' and i.assignee_agent_id=:'worker'
    and t.id=:'decision' and t.status='answered' and t.addressee_agent_id=t.resolved_by_agent_id
    and h.agent_id::text=i.execution_state#>>'{currentParticipant,agentId}'
), overlapping as materialized (
  select r.id from heartbeat_runs r join current_scope s on r.company_id=s.company_id
  where exists (select 1 from unnest(string_to_array(:'times', ',')::bigint[]) u(ts)
    where r.started_at < to_timestamp(u.ts+1) and (r.finished_at is null or r.finished_at > to_timestamp(u.ts)))
), relevant as materialized (
  select r.id,r.issue_id,r.agent_id,r.company_id,r.status,r.started_at,r.finished_at,r.session_id_after,
    r.usage_json->>'provider' provider,r.usage_json->>'model' model,
    r.usage_json->>'accountingReceiptReady' accounted,
    r.context_snapshot#>>'{paperclipWorkspace,branchName}' branch,
    r.context_snapshot#>>'{paperclipWorkspace,cwd}' cwd
  from overlapping o join heartbeat_runs r on r.id=o.id
  join current_scope s on s.company_id=r.company_id and
   (r.context_snapshot->>'executionWorkspaceId'=s.workspace::text
    or r.context_snapshot#>>'{paperclipWorkspace,cwd}'=s.cwd)
), windows as (
  select r.id, r.issue_id, r.agent_id, r.status, extract(epoch from r.started_at) start_at,
    extract(epoch from r.finished_at) end_at, r.session_id_after session,
    r.provider,r.model,
    case when r.issue_id=s.id and r.agent_id=s.assignee_agent_id and r.status='succeeded'
      and r.accounted='true'
      and r.branch=s.branch_name
      and r.cwd=s.cwd
      and exists (select 1 from workspace_operations w
        where w.heartbeat_run_id=r.id and w.issue_id=s.id and w.company_id=s.company_id
          and w.execution_workspace_id=s.workspace and w.phase='workspace_finalize'
          and w.status='succeeded' and w.metadata#>>'{managedGitWorktreeBranch,valid}'='true'
          and w.metadata#>>'{managedGitWorktreeBranch,actualBranchName}'=s.branch_name
          and w.metadata#>>'{managedGitWorktreeBranch,worktreePath}'=s.cwd)
    then (select json_agg(json_build_object('id',c.id,'time',extract(epoch from c.created_at),
          'sha',substring(c.body from '^HANDOFF ([a-f0-9]{40})(?:[[:space:]]|$)')))
        from issue_comments c where c.issue_id=s.id and c.company_id=s.company_id
        and c.author_agent_id=r.agent_id and c.created_by_run_id=r.id
        and c.body ~ '^HANDOFF [a-f0-9]{40}(?:[[:space:]]|$)'
        and c.created_at=c.updated_at and c.deleted_at is null
        and c.created_at between r.started_at and r.finished_at)
    end handoffs
  from current_scope s join relevant r on r.company_id=s.company_id
  where r.started_at is not null
)
select json_build_object('cwd',cwd,'url',repo_url,'branch',branch_name,
 'decisionRun',resolved_by_run_id,'answer',answer,'windows',(select json_agg(w) from windows w))
from current_scope;
commit;
