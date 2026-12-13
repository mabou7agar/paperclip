import { and, desc, eq, isNull, notInArray, or, isNotNull } from "drizzle-orm";
import { chatConversations, chatPublications, issueComments, issues, type Db } from "@paperclipai/db";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { projectSafeChatPublication } from "../chat-publication-projection.js";
import { CHAT_CUSTOMER_REQUEST_ORIGIN_PREFIX, DATABASE_ADMIN_QUESTION_MARKER } from "../chat-channels/session-memory.js";
import { recordSupportGroupCloseNotice } from "../chat-channels/support-groups/publications.js";

/**
 * When the team closes a task filed from a customer chat (file_customer_request),
 * Paperclip tells the customer in that chat: the team's own "Reply to customer:"
 * note when one was written on the task, otherwise a short standard update.
 * One update per request: reopening and closing it again posts nothing new.
 */
type Issue = typeof issues.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Connection = Db | Tx;

export const CUSTOMER_REPLY_PREFIX = "Reply to customer:";
export const CUSTOMER_REQUEST_OUTCOME_KEY_PREFIX = "customer-request-outcome:";
const MAX_REPLY_LENGTH = 1500;
const CLOSED = new Set(["done", "cancelled"]);
const ARABIC = /[؀-ۿ]/;

/** Fixed, customer-safe wording: no agent, team-process or product names. */
export const CUSTOMER_REQUEST_OUTCOME_MESSAGES = {
  done: {
    en: "Update on your request {ref}: it has been completed. If you still need help, reply here.",
    ar: "تحديث على طلبك {ref}: تم الانتهاء منه. إن احتجت مساعدة أخرى، اكتب هنا.",
  },
  cancelled: {
    en: "Update on your request {ref}: it has been closed. If you still need help, reply here.",
    ar: "تحديث على طلبك {ref}: تم إغلاقه. إن احتجت مساعدة أخرى، اكتب هنا.",
  },
  withReply: {
    en: "Update on your request {ref}: {reply}",
    ar: "تحديث على طلبك {ref}: {reply}",
  },
} as const;

/** The text after "Reply to customer:" in a team comment, or null. */
export function customerReplyFrom(body: string | null | undefined): string | null {
  const text = (body ?? "").trim();
  if (!text.toLowerCase().startsWith(CUSTOMER_REPLY_PREFIX.toLowerCase())) return null;
  const reply = text.slice(CUSTOMER_REPLY_PREFIX.length).trim().slice(0, MAX_REPLY_LENGTH).trim();
  return reply || null;
}

export function customerRequestOutcomeText(input: { status: "done" | "cancelled"; reference: string; reply: string | null; arabic: boolean }): string {
  const language = input.arabic ? "ar" : "en";
  const template = input.reply ? CUSTOMER_REQUEST_OUTCOME_MESSAGES.withReply[language] : CUSTOMER_REQUEST_OUTCOME_MESSAGES[input.status][language];
  return template.replace("{ref}", input.reference).replace("{reply}", input.reply ?? "");
}

function safePayload(text: string) {
  return projectSafeChatPublication({ classification: "external", source: "safe_milestone", text });
}

/** A staff-mode question to the database administrator (ask_database_admin), by its description's first line. */
export function isDatabaseAdminQuestion(issue: Pick<Issue, "description">): boolean {
  return (issue.description ?? "").startsWith(DATABASE_ADMIN_QUESTION_MARKER);
}

/**
 * Where a message about a request filed from a chat goes: the latest
 * conversation of the chat the request came from (a chat gets a new
 * conversation per session). Null when the request has no chat origin or the
 * chat has no conversation with a task.
 */
export async function requestOriginChatTarget(
  conn: Connection,
  input: { companyId: string; originId: string | null | undefined },
): Promise<{ endpointId: string; conversationId: string; issueId: string } | null> {
  if (!input.originId?.startsWith(CHAT_CUSTOMER_REQUEST_ORIGIN_PREFIX)) return null;
  const conversationId = input.originId.slice(CHAT_CUSTOMER_REQUEST_ORIGIN_PREFIX.length);
  const [origin] = await conn
    .select()
    .from(chatConversations)
    .where(and(eq(chatConversations.companyId, input.companyId), eq(chatConversations.id, conversationId)))
    .limit(1);
  if (!origin) return null;
  const [target] = await conn
    .select()
    .from(chatConversations)
    .where(and(
      eq(chatConversations.companyId, input.companyId),
      eq(chatConversations.endpointId, origin.endpointId),
      eq(chatConversations.externalConversationId, origin.externalConversationId),
      notInArray(chatConversations.state, ["unavailable", "endpoint_removed"]),
    ))
    .orderBy(desc(chatConversations.createdAt))
    .limit(1);
  return target?.issueId ? { endpointId: target.endpointId, conversationId: target.id, issueId: target.issueId } : null;
}

/** Must run on the same transaction as the status change. Returns whether an update was queued. */
export async function recordCustomerRequestOutcome(tx: Connection, before: Issue, after: Issue): Promise<boolean> {
  if (before.status === after.status || !CLOSED.has(after.status)) return false;
  if (!after.originId?.startsWith(CHAT_CUSTOMER_REQUEST_ORIGIN_PREFIX)) return false;
  // A chat gets a new conversation per session; the update goes to the chat's latest one.
  const target = await requestOriginChatTarget(tx, { companyId: after.companyId, originId: after.originId });
  if (!target) return false;

  // Only a team member's own note on this task: never the system-written customer quote or a quarantined comment.
  const notes = await tx
    .select({ body: issueComments.body, sourceTrust: issueComments.sourceTrust })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, after.companyId),
      eq(issueComments.issueId, after.id),
      isNull(issueComments.deletedAt),
      or(isNotNull(issueComments.authorAgentId), isNotNull(issueComments.authorUserId)),
    ))
    .orderBy(desc(issueComments.createdAt))
    .limit(50);
  const reply = notes
    .filter((note) => (note.sourceTrust as { disposition?: string } | null)?.disposition !== "quarantined")
    .map((note) => customerReplyFrom(note.body))
    .find((text): text is string => Boolean(text)) ?? null;

  const reference = after.identifier ?? after.id.slice(0, 8);
  const status = after.status as "done" | "cancelled";
  const arabic = ARABIC.test(reply ?? "") || ARABIC.test(after.title ?? "");
  let payload;
  let sentReply = reply;
  try {
    payload = safePayload(customerRequestOutcomeText({ status, reference, reply, arabic }));
  } catch {
    // A note the projection refuses never goes out; the standard update does.
    sentReply = null;
    payload = safePayload(customerRequestOutcomeText({ status, reference, reply: null, arabic }));
  }
  await notifyChatPublicationWork(tx);
  const rows = await tx
    .insert(chatPublications)
    .values({
      companyId: after.companyId,
      endpointId: target.endpointId,
      conversationId: target.conversationId,
      issueId: target.issueId,
      idempotencyKey: `${CUSTOMER_REQUEST_OUTCOME_KEY_PREFIX}${after.id}`,
      payload,
      state: "pending",
    })
    .onConflictDoNothing()
    .returning({ id: chatPublications.id });
  // The support team group (if any) hears what the customer was told; once per request.
  // A team member's question to the database administrator was never alerted there, so it gets no close notice.
  if (!isDatabaseAdminQuestion(after))
    await recordSupportGroupCloseNotice(tx, { companyId: after.companyId, requestIssueId: after.id, reference, status, reply: sentReply });
  return rows.length > 0;
}
