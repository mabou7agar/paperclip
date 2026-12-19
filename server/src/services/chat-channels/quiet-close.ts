import { and, eq, sql } from "drizzle-orm";
import { chatConversations, type Db } from "@paperclipai/db";
import type { ChatProvider } from "@paperclipai/shared";
import type { Thread } from "chat";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { issueService } from "../issues.js";
import { chatSurfaceKind } from "./inbound/surfaces.js";
import { logger } from "../../middleware/logger.js";

/**
 * Quiet chats close silently. A chat task whose agent had the last word and
 * that saw no activity for the channel's "Close quiet chats after" minutes is
 * closed: its conversation becomes completed and its task done, with a system
 * comment. Nothing is published to the chat; the next message there starts a
 * new conversation (linear surfaces roll over on a completed conversation).
 *
 * A person's /close or /new completes the conversation but leaves its task
 * open; the same sweep settles that task once it has been quiet as long.
 */
export const QUIET_CHAT_CLOSE_DEFAULT_MINUTES = 30;
export const QUIET_CHAT_SWEEP_INTERVAL_MS = 60_000;
export const QUIET_CHAT_SWEEP_BATCH = 50;
export const QUIET_CHAT_CLOSE_ACTION = "chat_conversation.quiet_closed";
const QUIET_CHAT_SWEEP_LOCK = "chat-quiet-close-sweep";

/**
 * Providers whose next message would not roll over to a new conversation
 * after a silent close, or that are not chats: iMessage needs a delivered
 * /new or /close, voice calls are their own tasks, email has its own
 * threading, and GitHub conversations are pull requests and issues.
 */
const QUIET_CLOSE_UNSUPPORTED_PROVIDERS: ReadonlySet<string> = new Set(["imessage-photon", "speko", "agentmail", "github"]);

/** The channel's quiet-chat minutes: unset means the default, 0 or null means off. */
export function quietChatCloseMinutes(setup: unknown): number | null {
  const record = setup && typeof setup === "object" ? setup as Record<string, unknown> : {};
  if (!("quietChatCloseMinutes" in record) || record.quietChatCloseMinutes === undefined) return QUIET_CHAT_CLOSE_DEFAULT_MINUTES;
  const value = record.quietChatCloseMinutes;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Only linear surfaces (direct messages and linear groups) start a new
 * conversation when the old one is completed. Native threads keep one task
 * forever, so a quiet close there would only reopen the same task.
 */
export function quietCloseSurfaceSupported(
  provider: string,
  conversation: { externalThreadId: string; isDirectMessage: boolean },
): boolean {
  if (QUIET_CLOSE_UNSUPPORTED_PROVIDERS.has(provider)) return false;
  const kind = chatSurfaceKind(provider as ChatProvider, {
    id: conversation.externalThreadId,
    isDM: conversation.isDirectMessage,
  } as Thread);
  return kind !== "native_thread";
}

export function quietCloseComment(minutes: number): string {
  return `Closed after ${minutes} minute${minutes === 1 ? "" : "s"} without activity; a new message starts a new conversation.`;
}

export function closedChatTaskComment(minutes: number): string {
  return `The chat conversation was closed from the chat; closed this task after ${minutes} minute${minutes === 1 ? "" : "s"} without activity.`;
}

export type QuietChatCandidate = {
  conversationId: string;
  companyId: string;
  endpointId: string;
  issueId: string;
  provider: string;
  externalThreadId: string;
  isDirectMessage: boolean;
  /** "completed" when a published /close or /new already closed the conversation. */
  conversationState: "active" | "completed";
  minutes: number;
};

type Executor = Pick<Db, "execute">;

/**
 * Chats eligible for a quiet close at `now`. Every rule is in this one
 * query so a candidate is never closed on a stale reading:
 * - an active, ordinary conversation of a chat_channel task in todo,
 *   in_progress or in_review that no person is assigned, or such a
 *   conversation that a published /close or /new already completed (the
 *   person closed it, so who had the last word does not matter), that no
 *   other open conversation shares and whose task this sweep has not
 *   already settled once;
 * - its latest chat message is ours (the agent had the last word);
 * - no run is queued or running and no wakeup is pending for the task;
 * - no pending interaction (cards, questions) or approval on the task, and no
 *   chat message still being delivered in either direction;
 * - nothing happened for the channel's minutes (conversation, task, message).
 */
export async function findQuietChatCandidates(db: Executor, input: { now: Date; limit: number; issueId?: string; conversationId?: string }): Promise<QuietChatCandidate[]> {
  const result = await db.execute(sql`
    select c.id as conversation_id, c.company_id, c.endpoint_id, c.issue_id, e.provider,
      c.external_thread_id, c.is_direct_message, c.state as conversation_state, m.minutes
    from chat_conversations c
    inner join chat_endpoints e on e.id = c.endpoint_id and e.company_id = c.company_id
    inner join issues i on i.id = c.issue_id and i.company_id = c.company_id
    cross join lateral (
      select case
        when not (coalesce(e.setup, '{}'::jsonb) ? 'quietChatCloseMinutes') then ${QUIET_CHAT_CLOSE_DEFAULT_MINUTES}
        when jsonb_typeof(e.setup -> 'quietChatCloseMinutes') = 'number' then floor((e.setup ->> 'quietChatCloseMinutes')::numeric)::int
        else 0
      end as minutes
    ) m
    cross join lateral (
      select l.direction, l.created_at
      from chat_message_links l
      where l.conversation_id = c.id and l.company_id = c.company_id
      order by l.created_at desc
      limit 1
    ) last_link
    where (
        c.state = 'active'
        or (
          c.state = 'completed'
          and exists (
            select 1 from chat_publications cp
            where cp.conversation_id = c.id and cp.company_id = c.company_id
              and cp.state = 'published'
              and cp.idempotency_key ~ '^control:(close|new):'
          )
          and not exists (
            select 1 from chat_conversations other
            where other.company_id = c.company_id and other.issue_id = c.issue_id
              and other.id <> c.id and other.state <> 'completed'
          )
          -- Settle a task only once: if it was reopened after that (a
          -- person's comment, more work), the close is no longer ours.
          and not exists (
            select 1 from activity_log al
            where al.entity_type = 'issue' and al.entity_id = i.id::text
              and al.company_id = c.company_id
              and al.action = ${QUIET_CHAT_CLOSE_ACTION}
          )
        )
      )
      and c.session_generation > 0
      and m.minutes > 0
      and c.last_activity_at is not null
      and c.last_activity_at < ${input.now.toISOString()}::timestamptz - make_interval(mins => m.minutes)
      and e.provider not in ('imessage-photon', 'speko', 'agentmail', 'github')
      -- Linear surfaces only (see quietCloseSurfaceSupported), so native
      -- threads never take a batch slot.
      and (
        (e.provider = 'slack' and c.is_direct_message and c.external_thread_id ~ '^slack:[^:]*:$')
        or (e.provider = 'telegram' and (c.is_direct_message or c.external_thread_id !~ '^telegram:[^:]+:[^:]+$'))
        or e.provider = 'whatsapp'
        or (e.provider = 'microsoft-teams' and (c.is_direct_message or position(';messageid=' in lower(c.external_thread_id)) = 0))
        or (e.provider = 'discord' and c.is_direct_message)
      )
      and i.origin_kind = 'chat_channel'
      and i.status in ('todo', 'in_progress', 'in_review')
      and i.assignee_user_id is null
      and i.updated_at < ${input.now.toISOString()}::timestamptz - make_interval(mins => m.minutes)
      -- A completed conversation got here only through the person's own /close or /new.
      and (last_link.direction = 'outbound' or c.state = 'completed')
      and last_link.created_at < ${input.now.toISOString()}::timestamptz - make_interval(mins => m.minutes)
      ${input.issueId ? sql`and i.id = ${input.issueId}` : sql``}
      ${input.conversationId ? sql`and c.id = ${input.conversationId}` : sql``}
      and not exists (
        select 1 from heartbeat_runs r
        where r.company_id = i.company_id and r.issue_id = i.id
          and r.status in ('queued', 'scheduled_retry', 'running')
      )
      and not exists (
        select 1 from agent_wakeup_requests w
        where w.company_id = i.company_id
          and w.status in ('queued', 'deferred_issue_execution', 'claimed')
          and w.payload ->> 'issueId' = i.id::text
      )
      and not exists (
        select 1 from issue_thread_interactions t
        where t.company_id = i.company_id and t.issue_id = i.id and t.status = 'pending'
      )
      and not exists (
        select 1 from issue_approvals ia
        inner join approvals a on a.id = ia.approval_id
        where ia.issue_id = i.id and a.status = 'pending'
      )
      and not exists (
        select 1 from chat_publications p
        where p.state in ('pending', 'streaming', 'retry', 'delivery_unknown', 'awaiting_consent')
          and p.conversation_id = c.id
      )
      and not exists (
        select 1 from chat_deliveries d
        where d.state in ('received', 'processing', 'retry')
          and d.conversation_id = c.id
      )
    order by c.last_activity_at asc
    limit ${input.limit}
  `);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    conversationId: String(row.conversation_id),
    companyId: String(row.company_id),
    endpointId: String(row.endpoint_id),
    issueId: String(row.issue_id),
    provider: String(row.provider),
    externalThreadId: String(row.external_thread_id ?? ""),
    isDirectMessage: row.is_direct_message === true,
    conversationState: row.conversation_state === "completed" ? "completed" : "active",
    minutes: Number(row.minutes),
  }));
}

export type QuietChatSweepResult = { locked: boolean; examined: number; closed: number; skipped: number; failed: number };

export function chatQuietCloseService(db: Db, deps: { now?: () => Date; batchSize?: number } = {}) {
  const issues = issueService(db);
  const now = deps.now ?? (() => new Date());
  const batchSize = deps.batchSize ?? QUIET_CHAT_SWEEP_BATCH;

  /** Close one candidate silently. Returns false when it was no longer eligible. */
  async function closeCandidate(tx: Db, candidate: QuietChatCandidate, publications: ActivityPublication[]): Promise<boolean> {
    const closedFromChat = candidate.conversationState === "completed";
    if (!closedFromChat) {
      const [completed] = await tx
        .update(chatConversations)
        .set({ state: "completed", updatedAt: now() })
        .where(and(
          eq(chatConversations.id, candidate.conversationId),
          eq(chatConversations.companyId, candidate.companyId),
          eq(chatConversations.state, "active"),
        ))
        .returning({ id: chatConversations.id });
      if (!completed) return false;
    } else {
      // A completed conversation has no state to compare-and-set, so lock the
      // task and read every rule again: a run, wakeup, card or new
      // conversation that arrived after the sweep's query keeps it open.
      await tx.execute(sql`select 1 from issues where id = ${candidate.issueId} and company_id = ${candidate.companyId} for update`);
      // Read this conversation itself: another completed conversation of the
      // same task with the same last activity would otherwise win the limit.
      const [still] = await findQuietChatCandidates(tx, { now: now(), limit: 1, issueId: candidate.issueId, conversationId: candidate.conversationId });
      if (still?.conversationId !== candidate.conversationId) return false;
    }
    // A system comment is never published to the chat; only explicit agent
    // replies are. The person in the chat sees nothing.
    await issues.addComment(
      candidate.issueId,
      closedFromChat ? closedChatTaskComment(candidate.minutes) : quietCloseComment(candidate.minutes),
      {},
      { authorType: "system" },
      tx,
    );
    await issues.update(candidate.issueId, { status: "done", actorUserId: null, companyGuard: candidate.companyId }, tx, publications);
    await logActivity(tx, {
      companyId: candidate.companyId,
      actorType: "system",
      actorId: "chat_quiet_close",
      action: QUIET_CHAT_CLOSE_ACTION,
      entityType: "issue",
      entityId: candidate.issueId,
      issueId: candidate.issueId,
      details: {
        conversationId: candidate.conversationId,
        endpointId: candidate.endpointId,
        provider: candidate.provider,
        minutes: candidate.minutes,
        ...(closedFromChat ? { conversationClosedFromChat: true } : {}),
      },
    }, publications);
    return true;
  }

  /**
   * One sweep: one process at a time (transaction advisory lock), at most
   * `batchSize` chats, each closed in its own savepoint so one failure does
   * not undo the others.
   */
  async function sweep(signal?: AbortSignal): Promise<QuietChatSweepResult> {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async (tx) => {
      const lock = await tx.execute<{ acquired: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${QUIET_CHAT_SWEEP_LOCK}, 0)) as acquired`,
      );
      const lockRows = (Array.isArray(lock) ? lock : (lock as { rows?: unknown[] }).rows ?? []) as Array<{ acquired?: boolean }>;
      if (lockRows[0]?.acquired !== true) return { locked: false, examined: 0, closed: 0, skipped: 0, failed: 0 };
      const candidates = await findQuietChatCandidates(tx, { now: now(), limit: batchSize });
      const outcome: QuietChatSweepResult = { locked: true, examined: candidates.length, closed: 0, skipped: 0, failed: 0 };
      for (const candidate of candidates) {
        if (signal?.aborted) break;
        if (!quietCloseSurfaceSupported(candidate.provider, candidate)) {
          outcome.skipped += 1;
          continue;
        }
        const rowPublications: ActivityPublication[] = [];
        try {
          const closed = await tx.transaction((savepoint) => closeCandidate(savepoint as unknown as Db, candidate, rowPublications));
          if (closed) {
            outcome.closed += 1;
            publications.push(...rowPublications);
          } else outcome.skipped += 1;
        } catch (error) {
          outcome.failed += 1;
          logger.warn({ err: error, conversationId: candidate.conversationId, issueId: candidate.issueId }, "quiet chat close failed");
        }
      }
      return outcome;
    });
    for (const publication of publications) publishActivity(publication);
    return result;
  }

  return { sweep, closeCandidate };
}
