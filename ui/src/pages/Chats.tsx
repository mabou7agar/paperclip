import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, MessagesSquare } from "lucide-react";
import type { ChatSummaryRow } from "@paperclipai/shared";
import { chatEndpointsApi } from "../api/chatEndpoints";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { Link } from "@/lib/router";
import { EmptyState } from "../components/EmptyState";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { timeAgo } from "../lib/timeAgo";

const PROVIDER_NAMES: Record<string, string> = {
  slack: "Slack",
  github: "GitHub",
  discord: "Discord",
  "microsoft-teams": "Teams",
  telegram: "Telegram",
  speko: "Voice",
  agentmail: "Email",
  "imessage-photon": "iMessage",
  whatsapp: "WhatsApp",
};

function stateLabel(state: string): string {
  if (state === "completed") return "Closed";
  if (state === "waiting") return "Waiting";
  if (state === "active") return "Open";
  return state.replace(/_/g, " ");
}

function taskHref(identifier: string | null, id: string) {
  return `/issues/${identifier ?? id}`;
}

/**
 * Chats: one row per chat (a group, a thread or a direct contact). Each chat
 * is made of short sessions, one task each; opening a row lists them with the
 * requests filed from the chat. Chat tasks stay off the default task board.
 */
export function Chats() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [openKey, setOpenKey] = useState<string | null>(null);
  useEffect(() => {
    setBreadcrumbs([{ label: "Tasks", href: "/issues" }, { label: "Chats" }]);
  }, [setBreadcrumbs]);
  const chatsQuery = useQuery({
    queryKey: queryKeys.chatEndpoints.chats(selectedCompanyId ?? "none"),
    queryFn: () => chatEndpointsApi.listChats(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const view = useQueryView(chatsQuery);
  if (!selectedCompanyId) return <EmptyState icon={MessagesSquare} message="Select a company to view chats." />;
  if (view.kind === "error") return <QueryErrorState size="page" error={view.error} action="load chats" onRetry={view.retry} retrying={view.isFetching} />;
  const chats = chatsQuery.data ?? [];
  return (
    <section className="mx-auto w-full max-w-6xl space-y-4 px-4 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">Chats</h1>
          <p className="text-sm text-muted-foreground">Conversations from your chat channels. Each chat is made of short sessions; quiet ones close on their own.</p>
        </div>
        <Link to="/issues?chats=show" className="text-sm text-muted-foreground underline-offset-4 hover:underline">Show chats on the task board</Link>
      </div>
      {view.kind === "loading" || view.kind === "reconnecting" ? (
        <p className="text-sm text-muted-foreground">Loading chats…</p>
      ) : chats.length === 0 ? (
        <EmptyState icon={MessagesSquare} message="No chats yet." />
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th className="w-8 px-2 py-2" aria-label="Expand" />
                <th className="px-2 py-2 font-medium">Chat</th>
                <th className="px-2 py-2 font-medium">Channel</th>
                <th className="px-2 py-2 font-medium">Agent</th>
                <th className="px-2 py-2 font-medium">Last activity</th>
                <th className="px-2 py-2 font-medium">State</th>
                <th className="px-2 py-2 text-right font-medium">Sessions</th>
                <th className="px-2 py-2 text-right font-medium">Open requests</th>
                <th className="px-2 py-2 font-medium">Task</th>
              </tr>
            </thead>
            <tbody>
              {chats.map((chat) => (
                <ChatRow
                  key={chat.key}
                  chat={chat}
                  companyId={selectedCompanyId}
                  open={openKey === chat.key}
                  onToggle={() => setOpenKey((current) => current === chat.key ? null : chat.key)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ChatRow({ chat, companyId, open, onToggle }: { chat: ChatSummaryRow; companyId: string; open: boolean; onToggle: () => void }) {
  return (
    <>
      <tr className="border-t border-border align-top hover:bg-accent/30">
        <td className="px-2 py-2">
          <button type="button" aria-expanded={open} aria-label={open ? "Hide sessions" : "Show sessions"} onClick={onToggle} className="rounded p-0.5 hover:bg-accent">
            {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
          </button>
        </td>
        <td className="px-2 py-2">
          <button type="button" onClick={onToggle} className="text-left">
            <span className="font-medium">{chat.label || (chat.isDirectMessage ? "Direct message" : "Group")}</span>
            <span className="block text-xs text-muted-foreground">
              {chat.isDirectMessage ? "Direct message" : "Group"}
              {chat.academyName ? ` · ${chat.academyName}` : ""}
            </span>
          </button>
        </td>
        <td className="px-2 py-2">
          <span>{PROVIDER_NAMES[chat.provider] ?? chat.provider}</span>
          <span className="block text-xs text-muted-foreground">{chat.endpointName}</span>
        </td>
        <td className="px-2 py-2">{chat.agentName ?? "—"}</td>
        <td className="px-2 py-2 text-muted-foreground">{chat.lastActivityAt ? timeAgo(chat.lastActivityAt) : "—"}</td>
        <td className="px-2 py-2">{stateLabel(chat.state)}</td>
        <td className="px-2 py-2 text-right tabular-nums">{chat.sessionCount}</td>
        <td className="px-2 py-2 text-right tabular-nums">{chat.openRequestCount}</td>
        <td className="px-2 py-2">
          <Link to={taskHref(chat.latestIssueIdentifier, chat.latestIssueId)} className="underline-offset-4 hover:underline">
            {chat.latestIssueIdentifier ?? "Open task"}
          </Link>
        </td>
      </tr>
      {open ? (
        <tr className="border-t border-border bg-muted/20">
          <td />
          <td colSpan={8} className="px-2 py-3">
            <ChatSessions companyId={companyId} chatKey={chat.key} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function ChatSessions({ companyId, chatKey }: { companyId: string; chatKey: string }) {
  const detailQuery = useQuery({
    queryKey: queryKeys.chatEndpoints.chatDetail(companyId, chatKey),
    queryFn: () => chatEndpointsApi.chatDetail(companyId, chatKey),
  });
  const view = useQueryView(detailQuery);
  if (view.kind === "error") return <QueryErrorState error={view.error} action="load this chat" onRetry={view.retry} retrying={view.isFetching} />;
  if (!detailQuery.data) return <p className="text-sm text-muted-foreground">Loading sessions…</p>;
  const { sessions, requests } = detailQuery.data;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div>
        <h3 className="mb-1 text-xs font-medium uppercase text-muted-foreground">Sessions</h3>
        <ul className="space-y-1">
          {sessions.map((session) => (
            <li key={session.conversationId} className="flex flex-wrap items-baseline gap-x-2">
              <Link to={taskHref(session.issueIdentifier, session.issueId)} className="font-medium underline-offset-4 hover:underline">
                {session.issueIdentifier ?? "Task"}
              </Link>
              <span className="min-w-0 flex-1 truncate">{session.issueTitle ?? ""}</span>
              <span className="text-xs text-muted-foreground">
                {session.issueStatus ?? stateLabel(session.state)} · started {new Date(session.createdAt).toLocaleDateString()}
                {session.closedAt ? ` · closed ${new Date(session.closedAt).toLocaleDateString()}` : ""}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <h3 className="mb-1 text-xs font-medium uppercase text-muted-foreground">Filed requests</h3>
        {requests.length === 0 ? (
          <p className="text-sm text-muted-foreground">None filed from this chat.</p>
        ) : (
          <ul className="space-y-1">
            {requests.map((request) => (
              <li key={request.issueId} className="flex flex-wrap items-baseline gap-x-2">
                <Link to={taskHref(request.identifier, request.issueId)} className="font-medium underline-offset-4 hover:underline">
                  {request.identifier ?? "Task"}
                </Link>
                <span className="min-w-0 flex-1 truncate">{request.title}</span>
                <span className="text-xs text-muted-foreground">{request.status}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
