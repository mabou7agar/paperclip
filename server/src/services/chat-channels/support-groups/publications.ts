// Must not import issues.ts: the close notice runs inside the issue update
// (via customer-request-outcome.ts), which issues.ts imports.
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { chatConversations, chatEndpointResources, chatEndpoints, chatPublications, type Db } from "@paperclipai/db";
import { notifyChatPublicationWork } from "../../chat-work-notifications.js";
import { projectSafeChatPublication } from "../../chat-publication-projection.js";
import {
  SUPPORT_ALERT_KEY_PREFIX,
  SUPPORT_CLOSED_KEY_PREFIX,
  supportAlertText,
  supportClosedText,
  type SupportAlertInput,
} from "./core.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Connection = Db | Tx;

/** Conversation states the publication worker still delivers to. */
const DELIVERABLE_STATES = ["active", "waiting", "completed"];

/**
 * The latest conversation of a group resource that a publication can target
 * (it has a task), or null. A /support command alone creates no conversation.
 */
export async function supportGroupConversation(
  conn: Connection,
  input: { companyId: string; endpointId: string; resourceId: string },
): Promise<{ id: string; endpointId: string; issueId: string } | null> {
  const [conversation] = await conn
    .select({ id: chatConversations.id, endpointId: chatConversations.endpointId, issueId: chatConversations.issueId })
    .from(chatConversations)
    .where(and(
      eq(chatConversations.companyId, input.companyId),
      eq(chatConversations.endpointId, input.endpointId),
      eq(chatConversations.resourceId, input.resourceId),
      inArray(chatConversations.state, DELIVERABLE_STATES),
      isNotNull(chatConversations.issueId),
    ))
    .orderBy(desc(chatConversations.createdAt))
    .limit(1);
  return conversation?.issueId ? { id: conversation.id, endpointId: conversation.endpointId, issueId: conversation.issueId } : null;
}

export type SupportGroupTarget =
  | { status: "none" }
  | { status: "no_conversation"; resourceId: string; endpointId: string }
  | { status: "ready"; resourceId: string; endpointId: string; conversationId: string; issueId: string };

/**
 * The company's support team group and where to publish in it. Plain
 * select/where/limit queries only: the close notice runs inside the status
 * update's transaction and must never fail it.
 */
export async function supportGroupTarget(conn: Connection, companyId: string): Promise<SupportGroupTarget> {
  const resources = await conn
    .select({ id: chatEndpointResources.id, endpointId: chatEndpointResources.endpointId })
    .from(chatEndpointResources)
    .where(and(
      eq(chatEndpointResources.companyId, companyId),
      eq(chatEndpointResources.availability, "available"),
      sql`(${chatEndpointResources.metadata} -> 'supportGroup') is not null`,
    ))
    .limit(5);
  for (const resource of resources) {
    const [endpoint] = await conn
      .select({ id: chatEndpoints.id })
      .from(chatEndpoints)
      .where(and(
        eq(chatEndpoints.companyId, companyId),
        eq(chatEndpoints.id, resource.endpointId),
        inArray(chatEndpoints.provider, ["whatsapp", "telegram"]),
        inArray(chatEndpoints.status, ["verifying", "active"]),
      ))
      .limit(1);
    if (!endpoint) continue;
    const conversation = await supportGroupConversation(conn, { companyId, endpointId: endpoint.id, resourceId: resource.id });
    if (!conversation) return { status: "no_conversation", resourceId: resource.id, endpointId: endpoint.id };
    return { status: "ready", resourceId: resource.id, endpointId: endpoint.id, conversationId: conversation.id, issueId: conversation.issueId };
  }
  return { status: "none" };
}

async function insertPublication(
  conn: Connection,
  input: { companyId: string; target: Extract<SupportGroupTarget, { status: "ready" }>; idempotencyKey: string; text: string },
): Promise<boolean> {
  const payload = projectSafeChatPublication({ classification: "external", source: "safe_milestone", text: input.text });
  await notifyChatPublicationWork(conn);
  const rows = await conn
    .insert(chatPublications)
    .values({
      companyId: input.companyId,
      endpointId: input.target.endpointId,
      conversationId: input.target.conversationId,
      issueId: input.target.issueId,
      idempotencyKey: input.idempotencyKey,
      payload,
      state: "pending",
    })
    .onConflictDoNothing()
    .returning({ id: chatPublications.id });
  return rows.length > 0;
}

export type SupportAlertResult = "posted" | "duplicate" | "no_support_group" | "no_conversation";

/**
 * Post a new request's alert to the support group's latest conversation.
 * One alert per request (the key carries the request's task id, which is how
 * a staff reply is mapped back to it). Without a conversation in the group the
 * alert is skipped: nothing is created to make one.
 */
export async function recordSupportGroupAlert(
  db: Db,
  input: { companyId: string; requestIssueId: string; alert: SupportAlertInput },
): Promise<SupportAlertResult> {
  const target = await supportGroupTarget(db, input.companyId);
  if (target.status !== "ready") return target.status === "none" ? "no_support_group" : "no_conversation";
  const posted = await db.transaction((tx) =>
    insertPublication(tx, {
      companyId: input.companyId,
      target,
      idempotencyKey: `${SUPPORT_ALERT_KEY_PREFIX}${input.requestIssueId}`,
      text: supportAlertText(input.alert),
    }),
  );
  return posted ? "posted" : "duplicate";
}

/**
 * Tell the support group a customer request closed and what the customer was
 * told. Runs on the status update's transaction; one notice per request. A
 * text the projection refuses falls back to the notice without the reply.
 */
export async function recordSupportGroupCloseNotice(
  tx: Connection,
  input: { companyId: string; requestIssueId: string; reference: string; status: "done" | "cancelled"; reply: string | null },
): Promise<boolean> {
  const target = await supportGroupTarget(tx, input.companyId);
  if (target.status !== "ready") return false;
  let text = supportClosedText({ reference: input.reference, status: input.status, reply: input.reply });
  try {
    projectSafeChatPublication({ classification: "external", source: "safe_milestone", text });
  } catch {
    text = supportClosedText({ reference: input.reference, status: input.status, reply: null });
  }
  return insertPublication(tx, { companyId: input.companyId, target, idempotencyKey: `${SUPPORT_CLOSED_KEY_PREFIX}${input.requestIssueId}`, text });
}

/**
 * Any other notice for the support team group (plan upgrade links and
 * forced upgrades), once per idempotency key. A text the projection refuses is
 * not sent. Never fails the caller's work: false when there is no group or
 * conversation, or the key was already used.
 */
export async function recordSupportGroupNotice(
  conn: Connection,
  input: { companyId: string; idempotencyKey: string; text: string },
): Promise<boolean> {
  const target = await supportGroupTarget(conn, input.companyId);
  if (target.status !== "ready") return false;
  try {
    projectSafeChatPublication({ classification: "external", source: "safe_milestone", text: input.text });
  } catch {
    return false;
  }
  return insertPublication(conn, { companyId: input.companyId, target, idempotencyKey: input.idempotencyKey, text: input.text });
}
