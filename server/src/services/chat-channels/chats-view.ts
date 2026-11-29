import { and, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import { chatConversations, issues, type Db } from "@paperclipai/db";
import type { ChatDetail, ChatProvider, ChatSessionRow, ChatSummaryRow } from "@paperclipai/shared";
import { notFound } from "../../errors.js";
import { CHAT_CUSTOMER_REQUEST_ORIGIN_PREFIX, chatLinkedRequests } from "./session-memory.js";

/**
 * The Chats view: one row per chat (an endpoint plus the external chat: a
 * group, a thread or a direct contact), derived from chat_conversations.
 * Each chat is made of sessions, one conversation and task per session.
 */
export const CHATS_VIEW_DEFAULT_LIMIT = 100;
export const CHATS_VIEW_MAX_LIMIT = 500;

export type ChatKeyParts = { endpointId: string; externalConversationId: string; externalThreadId: string };

export function encodeChatKey(parts: ChatKeyParts): string {
  return Buffer.from(JSON.stringify([parts.endpointId, parts.externalConversationId, parts.externalThreadId]), "utf8").toString("base64url");
}

export function decodeChatKey(key: string): ChatKeyParts | null {
  try {
    const value = JSON.parse(Buffer.from(key, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(value) || value.length !== 3 || !value.every((part) => typeof part === "string")) return null;
    const [endpointId, externalConversationId, externalThreadId] = value as [string, string, string];
    if (!/^[0-9a-f-]{36}$/i.test(endpointId)) return null;
    return { endpointId, externalConversationId, externalThreadId };
  } catch {
    return null;
  }
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(result) ? result : (result as { rows?: unknown[] })?.rows ?? []) as Array<Record<string, unknown>>;
}

function iso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function summaryFromRow(row: Record<string, unknown>): ChatSummaryRow {
  const parts = {
    endpointId: String(row.endpoint_id),
    externalConversationId: String(row.external_conversation_id),
    externalThreadId: String(row.external_thread_id ?? ""),
  };
  return {
    key: encodeChatKey(parts),
    ...parts,
    endpointName: String(row.endpoint_name ?? row.provider ?? "Chat"),
    provider: String(row.provider) as ChatProvider,
    label: String(row.external_label ?? ""),
    isDirectMessage: row.is_direct_message === true,
    academyName: typeof row.academy_name === "string" && row.academy_name ? row.academy_name : null,
    agentId: typeof row.agent_id === "string" ? row.agent_id : null,
    agentName: typeof row.agent_name === "string" ? row.agent_name : null,
    lastActivityAt: iso(row.last_activity_at),
    state: String(row.state) as ChatSummaryRow["state"],
    sessionCount: Number(row.session_count ?? 0),
    openRequestCount: Number(row.open_request_count ?? 0),
    latestIssueId: String(row.issue_id),
    latestIssueIdentifier: typeof row.issue_identifier === "string" ? row.issue_identifier : null,
    latestIssueStatus: typeof row.issue_status === "string" ? row.issue_status : null,
  };
}

/**
 * Chats of a company, most recently active first. `readCondition` is the
 * viewer's task read condition (on the unaliased issues table): a chat is
 * listed only if its latest session's task is readable.
 */
async function queryChats(db: Db, companyId: string, input: { readCondition?: SQL<boolean>; key?: ChatKeyParts; limit: number }) {
  const result = await db.execute(sql`
    with latest as (
      select distinct on (c.endpoint_id, c.external_conversation_id, c.external_thread_id)
        c.id, c.company_id, c.endpoint_id, c.external_conversation_id, c.external_thread_id, c.external_label,
        c.is_direct_message, c.state, c.issue_id, c.resource_id, coalesce(c.last_activity_at, c.created_at) as last_activity_at
      from chat_conversations c
      where c.company_id = ${companyId}
        and c.session_generation > 0
        ${input.key ? sql`and c.endpoint_id = ${input.key.endpointId} and c.external_conversation_id = ${input.key.externalConversationId} and c.external_thread_id = ${input.key.externalThreadId}` : sql``}
      order by c.endpoint_id, c.external_conversation_id, c.external_thread_id, c.session_generation desc
    )
    select l.endpoint_id, l.external_conversation_id, l.external_thread_id, l.external_label, l.is_direct_message,
      l.state, l.last_activity_at, l.issue_id,
      e.provider, tc.name as endpoint_name,
      issues.identifier as issue_identifier, issues.status as issue_status,
      issues.assignee_agent_id as agent_id, a.name as agent_name,
      r.metadata -> 'clientGroup' ->> 'academyName' as academy_name,
      (
        select count(*) from chat_conversations s
        where s.company_id = l.company_id and s.endpoint_id = l.endpoint_id
          and s.external_conversation_id = l.external_conversation_id
          and s.external_thread_id = l.external_thread_id and s.session_generation > 0
      ) as session_count,
      (
        select count(distinct x.id) from issues x
        where x.company_id = l.company_id
          and x.status not in ('done', 'cancelled')
          and (
            (x.origin_kind = 'manual' and x.origin_id in (
              select ${CHAT_CUSTOMER_REQUEST_ORIGIN_PREFIX} || s.id::text from chat_conversations s
              where s.company_id = l.company_id and s.endpoint_id = l.endpoint_id
                and s.external_conversation_id = l.external_conversation_id
                and s.external_thread_id = l.external_thread_id and s.session_generation > 0
            ))
            or x.id::text in (
              select al.entity_id from activity_log al
              where al.company_id = l.company_id and al.action = 'customer_request.filed' and al.entity_type = 'issue'
                and al.details ->> 'conversationId' in (
                  select s.id::text from chat_conversations s
                  where s.company_id = l.company_id and s.endpoint_id = l.endpoint_id
                    and s.external_conversation_id = l.external_conversation_id
                    and s.external_thread_id = l.external_thread_id and s.session_generation > 0
                )
            )
          )
      ) as open_request_count
    from latest l
    inner join chat_endpoints e on e.id = l.endpoint_id and e.company_id = l.company_id
    left join tool_connections tc on tc.id = e.connection_id and tc.company_id = e.company_id
    inner join issues on issues.id = l.issue_id and issues.company_id = l.company_id
    left join agents a on a.id = issues.assignee_agent_id and a.company_id = issues.company_id
    left join chat_endpoint_resources r on r.id = l.resource_id and r.endpoint_id = l.endpoint_id
    where e.provider <> 'agentmail'
      ${input.readCondition ? sql`and ${input.readCondition}` : sql``}
    order by l.last_activity_at desc nulls last
    limit ${input.limit}
  `);
  return rowsOf(result).map(summaryFromRow);
}

export function chatsViewService(db: Db) {
  async function listChats(companyId: string, input: { readCondition?: SQL<boolean>; limit?: number } = {}): Promise<ChatSummaryRow[]> {
    const limit = Math.min(Math.max(1, input.limit ?? CHATS_VIEW_DEFAULT_LIMIT), CHATS_VIEW_MAX_LIMIT);
    return queryChats(db, companyId, { readCondition: input.readCondition, limit });
  }

  async function chatDetail(companyId: string, key: string, input: { readCondition?: SQL<boolean> } = {}): Promise<ChatDetail> {
    const parts = decodeChatKey(key);
    if (!parts) throw notFound("Chat not found");
    const [chat] = await queryChats(db, companyId, { readCondition: input.readCondition, key: parts, limit: 1 });
    if (!chat) throw notFound("Chat not found");
    const sessionRows = await db
      .select({
        conversationId: chatConversations.id,
        sessionGeneration: chatConversations.sessionGeneration,
        state: chatConversations.state,
        issueId: chatConversations.issueId,
        createdAt: chatConversations.createdAt,
        lastActivityAt: chatConversations.lastActivityAt,
        updatedAt: chatConversations.updatedAt,
        issueIdentifier: issues.identifier,
        issueTitle: issues.title,
        issueStatus: issues.status,
        completedAt: issues.completedAt,
        cancelledAt: issues.cancelledAt,
      })
      .from(chatConversations)
      .leftJoin(issues, and(eq(issues.id, chatConversations.issueId), eq(issues.companyId, chatConversations.companyId)))
      .where(and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.endpointId, parts.endpointId),
        eq(chatConversations.externalConversationId, parts.externalConversationId),
        eq(chatConversations.externalThreadId, parts.externalThreadId),
        gt(chatConversations.sessionGeneration, 0),
      ))
      .orderBy(desc(chatConversations.sessionGeneration))
      .limit(200);
    const sessions: ChatSessionRow[] = sessionRows.map((row) => ({
      conversationId: row.conversationId,
      sessionGeneration: row.sessionGeneration,
      state: row.state as ChatSessionRow["state"],
      issueId: row.issueId,
      issueIdentifier: row.issueIdentifier ?? null,
      issueTitle: row.issueTitle ?? null,
      issueStatus: row.issueStatus ?? null,
      createdAt: row.createdAt.toISOString(),
      lastActivityAt: row.lastActivityAt?.toISOString() ?? null,
      closedAt: (row.completedAt ?? row.cancelledAt ?? (row.state === "completed" ? row.updatedAt : null))?.toISOString() ?? null,
    }));
    const linked = await chatLinkedRequests(db, companyId, sessionRows.map((row) => row.conversationId));
    // Linked requests are listed only when the viewer may read them.
    const readable = input.readCondition && linked.length > 0
      ? new Set((await db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), inArray(issues.id, linked.map((request) => request.issueId)), input.readCondition)))
          .map((row) => row.id))
      : null;
    const requests = linked.filter((request) => !readable || readable.has(request.issueId)).map((request) => ({
      issueId: request.issueId,
      identifier: request.identifier,
      title: request.title,
      status: request.status,
      createdAt: request.createdAt.toISOString(),
    }));
    return { chat, sessions, requests };
  }

  return { listChats, chatDetail };
}
