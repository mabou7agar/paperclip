import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent, AttentionItem, IssueSummary } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import type { LiveRunForIssue } from "@/api/heartbeats";
import { AgentAvatar } from "@/components/AgentAvatar";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { StatusGlyph } from "@/components/StatusGlyph";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCompanyLiveRunsQuery } from "@/hooks/useCompanyLiveRunsQuery";
import { stuckReason, stuckTasks, whoMustAct } from "@/lib/for-you";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { ForYouNote, ForYouSection } from "./ForYouSection";
import { ForYouList, ForYouTaskRow } from "./ForYouTaskRow";

const WORKING_LIMIT = 5;
const STUCK_LIMIT = 5;
/** Tasks a waiting card covers are left out below, so read some more than are shown. */
const STUCK_READ_LIMIT = 20;
const FINISHED_LIMIT = 5;
const FINISHED_READ_LIMIT = 15;

export function ListSkeleton() {
  return <Skeleton className="h-14 w-full rounded-xl" data-testid="for-you-skeleton" />;
}

/** One row for each agent and task; an agent's newest run on a task speaks for the others. */
function workingRuns(runs: readonly LiveRunForIssue[]): LiveRunForIssue[] {
  const seen = new Set<string>();
  return runs.filter((run) => {
    const key = `${run.agentId}:${run.issueId ?? ""}`;
    if (run.status !== "running" || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function HappeningNow({ companyId, currentUserId }: { companyId: string; currentUserId: string | null }) {
  const runsQuery = useCompanyLiveRunsQuery(companyId);
  const view = useQueryView(runsQuery);
  const runs = useMemo(() => workingRuns(runsQuery.data ?? []), [runsQuery.data]);
  const shown = runs.slice(0, WORKING_LIMIT);
  const issueIds = [...new Set(shown.flatMap((run) => run.issueId ? [run.issueId] : []))].sort();
  const summaries = useQuery({
    queryKey: queryKeys.issues.summaryBatch(companyId, currentUserId, issueIds),
    queryFn: ({ signal }) => issuesApi.summaries(companyId, issueIds, { signal }),
    enabled: issueIds.length > 0,
    staleTime: 30_000,
  });
  const taskById = new Map<string, IssueSummary>((summaries.data ?? []).map((task) => [task.id, task]));

  return (
    <ForYouSection
      id="for-you-now"
      title="Happening now"
      action={runs.length > WORKING_LIMIT ? (
        <Button asChild variant="ghost" size="sm" className="max-md:min-h-11"><Link to="/dashboard/live">See all {runs.length}</Link></Button>
      ) : null}
    >
      {view.kind === "loading" || view.kind === "reconnecting" ? <ListSkeleton />
        : view.kind === "error" && !view.data ? <QueryErrorState error={view.error} size="panel" action="load what agents are doing" onRetry={view.retry} retrying={view.isFetching} />
          : shown.length === 0 ? <ForYouNote>No agent is working right now.</ForYouNote> : (
            <ForYouList>
              {shown.map((run) => {
                const task = run.issueId ? taskById.get(run.issueId) : undefined;
                return (
                  <ForYouTaskRow
                    key={run.id}
                    to={run.issueId ? `/issues/${task?.identifier ?? run.issueId}` : `/agents/${run.agentId}/runs/${run.id}`}
                    leading={<AgentAvatar agent={{ id: run.agentId, name: run.agentName, appearance: run.agentAppearance }} size={20} />}
                    title={task
                      ? <><span className="font-medium">{run.agentName}</span> is working on {task.title}</>
                      : <><span className="font-medium">{run.agentName}</span> is working{run.issueId ? " on a task" : ""}</>}
                    detail={[task?.identifier, `Started ${timeAgo(run.startedAt ?? run.createdAt)}`].filter(Boolean).join(" · ")}
                  />
                );
              })}
            </ForYouList>
          )}
    </ForYouSection>
  );
}

export function StuckTasks({ companyId, currentUserId, waiting, agentMap, userLabelMap }: {
  companyId: string;
  currentUserId: string | null;
  /** The cards shown above; their tasks are not repeated here. */
  waiting: readonly AttentionItem[];
  agentMap: ReadonlyMap<string, Agent>;
  userLabelMap: ReadonlyMap<string, string>;
}) {
  const query = useQuery({
    queryKey: [...queryKeys.issues.listBlockedAttention(companyId), "for-you"],
    queryFn: ({ signal }) => issuesApi.list(companyId, {
      attention: "blocked", includeBlockedInboxAttention: true, includeAgentCreatedTasks: true,
      includeParticipatedTasks: true, includeRoutineExecutions: true,
      sortField: "updated", sortDir: "desc", limit: STUCK_READ_LIMIT,
    }, { signal }),
    staleTime: 30_000,
  });
  const view = useQueryView(query);
  const rows = useMemo(() => stuckTasks(query.data ?? [], waiting), [query.data, waiting]);
  if (view.kind === "error" && !view.data) {
    return (
      <ForYouSection id="for-you-stuck" title="Stuck">
        <QueryErrorState error={view.error} size="panel" action="load stuck tasks" onRetry={view.retry} retrying={view.isFetching} />
      </ForYouSection>
    );
  }
  // Nothing stuck is the normal case and needs no section of its own.
  if (rows.length === 0) return null;
  return (
    <ForYouSection
      id="for-you-stuck"
      title="Stuck"
      action={rows.length > STUCK_LIMIT ? (
        <Button asChild variant="ghost" size="sm" className="max-md:min-h-11"><Link to="/inbox/blocked">See all</Link></Button>
      ) : null}
    >
      <ForYouList>
        {rows.slice(0, STUCK_LIMIT).map(({ issue, attention }) => (
          <ForYouTaskRow
            key={issue.id}
            to={`/issues/${issue.identifier ?? issue.id}`}
            leading={<StatusGlyph status="blocked" size="md" />}
            title={issue.title}
            detail={<>
              {issue.identifier ? `${issue.identifier} · ` : ""}{stuckReason(attention)}.{" "}
              <span className="text-foreground">Who must act: {whoMustAct(attention, {
                currentUserId,
                agentName: (id) => agentMap.get(id)?.name ?? null,
                userName: (id) => userLabelMap.get(id) ?? null,
              })}</span>
            </>}
          />
        ))}
      </ForYouList>
    </ForYouSection>
  );
}

export function FinishedRecently({ companyId }: { companyId: string }) {
  const query = useQuery({
    queryKey: [...queryKeys.issues.list(companyId), "for-you-finished"],
    queryFn: ({ signal }) => issuesApi.listCompact(companyId, {
      status: "done", excludeChats: true, includeAgentCreatedTasks: true, includeParticipatedTasks: true,
      sortField: "updated", sortDir: "desc", limit: FINISHED_READ_LIMIT,
    }, { signal }),
    staleTime: 30_000,
  });
  const view = useQueryView(query);
  // The list is by last change; a comment on an old task must not present it as just finished.
  const finished = useMemo(() => (query.data ?? [])
    .flatMap((task) => task.completedAt ? [{ task, at: new Date(task.completedAt).getTime() }] : [])
    .sort((a, b) => b.at - a.at)
    .slice(0, FINISHED_LIMIT), [query.data]);
  return (
    <ForYouSection id="for-you-finished" title="Finished recently">
      {view.kind === "loading" || view.kind === "reconnecting" ? <ListSkeleton />
        : view.kind === "error" && !view.data ? <QueryErrorState error={view.error} size="panel" action="load finished tasks" onRetry={view.retry} retrying={view.isFetching} />
          : finished.length === 0 ? <ForYouNote>Nothing has finished yet.</ForYouNote> : (
            <ForYouList>
              {finished.map(({ task, at }) => (
                <ForYouTaskRow
                  key={task.id}
                  to={`/issues/${task.identifier ?? task.id}`}
                  leading={<StatusGlyph status="done" size="md" />}
                  title={task.title}
                  detail={[task.identifier, `Finished ${timeAgo(new Date(at))}`].filter(Boolean).join(" · ")}
                />
              ))}
            </ForYouList>
          )}
    </ForYouSection>
  );
}
