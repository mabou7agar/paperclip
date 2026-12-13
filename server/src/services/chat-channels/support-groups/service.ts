import { and, eq, like, ne, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authUsers, chatConversations, chatEndpointResources, chatMessageLinks, chatPublications, issues } from "@paperclipai/db";
import { HttpError } from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import { logActivity } from "../../activity-log.js";
import { authorizationService } from "../../authorization.js";
import { issueService } from "../../issues.js";
import { CUSTOMER_REPLY_PREFIX } from "../../customer-platform/customer-request-outcome.js";
import type { EndpointRow } from "../runtime-types.js";
import { CLIENT_GROUP_RESOURCE_TYPES, clientGroupClient } from "../client-groups/core.js";
import { planUpgradeActions, planUpgradeRecordOf, type PlanActionDeps } from "../../customer-platform/plan-upgrades.js";
import {
  FORCE_REASON_USAGE,
  PLAN_ACTION_NOT_APPLICABLE,
  PLAN_SUPPORT_ACTION_USAGE,
  SUPPORT_ACTION_USAGE,
  SUPPORT_ALERT_KEY_PREFIX,
  SUPPORT_GROUP_MESSAGES,
  SUPPORT_GROUP_USAGE,
  parseSupportAlertAction,
  supportGroupMarker,
  type SupportGroupCommand,
} from "./core.js";
import { supportGroupConversation } from "./publications.js";

type ResourceRow = typeof chatEndpointResources.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOSED = new Set(["done", "cancelled"]);

async function audit(db: Db, endpoint: EndpointRow, actorUserId: string, action: string, details: Record<string, unknown>) {
  await logActivity(db, {
    companyId: endpoint.companyId,
    actorType: "user",
    actorId: actorUserId,
    action,
    entityType: "tool_connection",
    entityId: endpoint.connectionId,
    details: { endpointId: endpoint.id, source: "group_command", ...details },
  }).catch(() => undefined);
}

/**
 * Handle a /support command from a linked, active, non-viewer team member
 * (the caller has checked that) and return the reply for the group. Setting
 * it enables the group and clears the marker from every other group of the
 * company: one support team group per company.
 */
export async function applySupportGroupCommand(
  db: Db,
  endpoint: EndpointRow,
  resource: ResourceRow,
  command: SupportGroupCommand,
  actorUserId: string,
): Promise<string> {
  if (command.kind === "usage") return SUPPORT_GROUP_USAGE;
  if (resource.type !== CLIENT_GROUP_RESOURCE_TYPES[endpoint.provider]) return "The support team group can only be set in a group.";
  const current = supportGroupMarker(resource);
  const hasConversation = async () =>
    (await supportGroupConversation(db, { companyId: endpoint.companyId, endpointId: endpoint.id, resourceId: resource.id })) !== null;

  if (command.kind === "show") {
    if (current) return (await hasConversation()) ? SUPPORT_GROUP_MESSAGES.alreadySet : SUPPORT_GROUP_MESSAGES.setNoConversation.replace(/^Done: /, "");
    const [other] = await db
      .select({ label: chatEndpointResources.label })
      .from(chatEndpointResources)
      .where(and(
        eq(chatEndpointResources.companyId, endpoint.companyId),
        ne(chatEndpointResources.id, resource.id),
        sql`(${chatEndpointResources.metadata} -> 'supportGroup') is not null`,
      ))
      .limit(1);
    return `${SUPPORT_GROUP_MESSAGES.notSet}${other ? ` The support team group is "${other.label}".` : ""}\n${SUPPORT_GROUP_USAGE}`;
  }

  if (command.kind === "clear") {
    if (!current) return SUPPORT_GROUP_MESSAGES.notSet;
    await db
      .update(chatEndpointResources)
      .set({ metadata: sql`${chatEndpointResources.metadata} - 'supportGroup'`, updatedAt: new Date() })
      .where(and(eq(chatEndpointResources.id, resource.id), eq(chatEndpointResources.companyId, endpoint.companyId)));
    await audit(db, endpoint, actorUserId, "chat_support_group.cleared", { resourceId: resource.id });
    return SUPPORT_GROUP_MESSAGES.cleared;
  }

  if (clientGroupClient(resource)) return SUPPORT_GROUP_MESSAGES.isClientGroup;
  if (current) return (await hasConversation()) ? SUPPORT_GROUP_MESSAGES.alreadySet : SUPPORT_GROUP_MESSAGES.setNoConversation.replace(/^Done: /, "");
  const result = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(chatEndpointResources)
      .where(and(eq(chatEndpointResources.id, resource.id), eq(chatEndpointResources.endpointId, endpoint.id)))
      .for("update");
    if (!locked) return { refused: SUPPORT_GROUP_MESSAGES.notSet, moved: [] as string[] };
    if (clientGroupClient(locked)) return { refused: SUPPORT_GROUP_MESSAGES.isClientGroup, moved: [] as string[] };
    // One per company: any other group (WhatsApp or Telegram) loses the marker.
    const moved = await tx
      .update(chatEndpointResources)
      .set({ metadata: sql`${chatEndpointResources.metadata} - 'supportGroup'`, updatedAt: new Date() })
      .where(and(
        eq(chatEndpointResources.companyId, endpoint.companyId),
        ne(chatEndpointResources.id, resource.id),
        sql`(${chatEndpointResources.metadata} -> 'supportGroup') is not null`,
      ))
      .returning({ id: chatEndpointResources.id });
    const metadata = { ...(locked.metadata ?? {}), supportGroup: { setByUserId: actorUserId, setAt: new Date().toISOString() } };
    await tx
      .update(chatEndpointResources)
      .set({ metadata, enabled: true, updatedAt: new Date() })
      .where(eq(chatEndpointResources.id, resource.id));
    return { refused: null, moved: moved.map((row) => row.id) };
  });
  if (result.refused) return result.refused;
  for (const resourceId of result.moved) await audit(db, endpoint, actorUserId, "chat_support_group.cleared", { resourceId, reason: "moved", movedToResourceId: resource.id });
  await audit(db, endpoint, actorUserId, "chat_support_group.set", { resourceId: resource.id });
  return (await hasConversation()) ? SUPPORT_GROUP_MESSAGES.set : SUPPORT_GROUP_MESSAGES.setNoConversation;
}

/**
 * The customer request a staff reply in the support group answers: the quoted
 * message must be an alert Paperclip published in this same group (outbound
 * message link -> publication keyed "support-alert:<request task id>").
 */
export async function findSupportAlertRequest(
  db: Db,
  input: { endpoint: EndpointRow; resource: ResourceRow; quotedProviderMessageId: string | null },
): Promise<{ requestIssueId: string } | null> {
  if (!input.quotedProviderMessageId || !supportGroupMarker(input.resource)) return null;
  const [row] = await db
    .select({ idempotencyKey: chatPublications.idempotencyKey })
    .from(chatMessageLinks)
    .innerJoin(chatPublications, and(eq(chatPublications.id, chatMessageLinks.publicationId), eq(chatPublications.companyId, chatMessageLinks.companyId)))
    .innerJoin(chatConversations, and(eq(chatConversations.id, chatMessageLinks.conversationId), eq(chatConversations.companyId, chatMessageLinks.companyId)))
    .where(and(
      eq(chatMessageLinks.companyId, input.endpoint.companyId),
      eq(chatMessageLinks.endpointId, input.endpoint.id),
      eq(chatMessageLinks.providerMessageId, input.quotedProviderMessageId),
      eq(chatMessageLinks.direction, "outbound"),
      eq(chatConversations.resourceId, input.resource.id),
      like(chatPublications.idempotencyKey, `${SUPPORT_ALERT_KEY_PREFIX}%`),
    ))
    .limit(1);
  const requestIssueId = row?.idempotencyKey.slice(SUPPORT_ALERT_KEY_PREFIX.length) ?? "";
  return UUID.test(requestIssueId) ? { requestIssueId } : null;
}

/**
 * Apply a staff reply to an alert, deterministically: no agent is woken and
 * nothing new is created. Status changes go through issueService.update, so
 * the customer-request outcome hook (which tells the customer) and the usual
 * side effects run. Returns the reply for the group.
 *
 *   1         assign the request to the staff member
 *   2 <text>  add "Reply to customer: <text>" as the staff member, then done
 *   3         done without a reply (the customer gets the standard update)
 *   4         plan upgrades only: send the payment link to the customer's chat
 *   5 <text>  plan upgrades only, staff-approval roles only: upgrade now with
 *             <text> as the reason (payment details read from it when plain)
 */
export async function applySupportAlertAction(
  db: Db,
  input: {
    companyId: string;
    requestIssueId: string;
    actorUserId: string;
    text: string;
    /** The chat principal that sent the reply (Paperclip's own record); needed for 4 and 5. */
    sender?: { principalId: string; provider: string; externalId: string } | null;
    /** The channel's setup: its roleRouting.memberRoles may name staff-approval roles. */
    endpointSetup?: Record<string, unknown> | null;
  },
  deps: { plans?: PlanActionDeps } = {},
): Promise<string> {
  const action = parseSupportAlertAction(input.text);
  const [issue] = await db
    .select()
    .from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.requestIssueId)))
    .limit(1);
  if (!issue) return "That request could not be found.";
  const reference = issue.identifier ?? issue.id.slice(0, 8);
  // Plan upgrade requests offer 4 and 5 too; only they are looked up for it.
  const planAction = action.kind === "payment_link" || action.kind === "force" || (action.kind === "invalid" && action.reason !== "missing_text");
  const isPlanUpgrade = planAction ? (await planUpgradeRecordOf(db, input.companyId, issue.id)) !== null : false;
  if (action.kind === "invalid") {
    if (action.reason === "missing_text") return `Add the reply after 2, for example: 2 We fixed it, please try again.`;
    if (action.reason === "missing_reason") return isPlanUpgrade ? FORCE_REASON_USAGE : PLAN_ACTION_NOT_APPLICABLE;
    return isPlanUpgrade ? PLAN_SUPPORT_ACTION_USAGE : SUPPORT_ACTION_USAGE;
  }
  if ((action.kind === "payment_link" || action.kind === "force") && !isPlanUpgrade) return PLAN_ACTION_NOT_APPLICABLE;
  if (CLOSED.has(issue.status)) return `${reference} is already closed (${issue.status}).`;
  const decision = await authorizationService(db).decide({
    actor: { type: "board", userId: input.actorUserId, source: "session", ignoreInstanceAdmin: true },
    action: "issue:mutate",
    resource: {
      type: "issue",
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      status: issue.status,
    },
  });
  if (!decision.allowed) return `You can't change ${reference}.`;

  if (action.kind === "payment_link" || action.kind === "force") {
    const plans = planUpgradeActions(db, deps.plans);
    const planInput = { companyId: issue.companyId, issue, actorUserId: input.actorUserId, sender: input.sender ?? null, endpointSetup: input.endpointSetup ?? null };
    let reply: string;
    try {
      reply = action.kind === "payment_link" ? await plans.sendPaymentLink(planInput) : await plans.force(planInput, action.text);
    } catch (error) {
      logger.warn({ err: error, issueId: issue.id, action: action.kind }, "support group plan action failed");
      return `${reference} could not be updated. Try again, or change it in Paperclip.`;
    }
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "user",
      actorId: input.actorUserId,
      action: "chat_support_group.action",
      entityType: "issue",
      entityId: issue.id,
      issueId: issue.id,
      details: { action: action.kind, source: "support_group" },
    }).catch(() => undefined);
    return reply;
  }

  const svc = issueService(db);
  try {
    if (action.kind === "take") {
      await svc.update(issue.id, { assigneeUserId: input.actorUserId, assigneeAgentId: null, actorUserId: input.actorUserId, companyGuard: issue.companyId });
    } else {
      if (action.kind === "reply")
        await svc.addComment(issue.id, `${CUSTOMER_REPLY_PREFIX} ${action.text}`, { userId: input.actorUserId });
      await svc.update(issue.id, { status: "done", actorUserId: input.actorUserId, companyGuard: issue.companyId });
    }
  } catch (error) {
    logger.warn({ err: error, issueId: issue.id, action: action.kind }, "support group action failed");
    return error instanceof HttpError && error.status < 500
      ? `${reference} could not be updated: ${error.message}`
      : `${reference} could not be updated. Try again, or change it in Paperclip.`;
  }
  await logActivity(db, {
    companyId: issue.companyId,
    actorType: "user",
    actorId: input.actorUserId,
    action: "chat_support_group.action",
    entityType: "issue",
    entityId: issue.id,
    issueId: issue.id,
    details: { action: action.kind, source: "support_group" },
  }).catch(() => undefined);

  if (action.kind === "take") {
    const [user] = await db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, input.actorUserId)).limit(1);
    const name = user?.name?.trim() && !user.name.includes("@") ? user.name.trim() : "you";
    return `${reference} is now assigned to ${name}.`;
  }
  return action.kind === "reply"
    ? `${reference} is closed (done). Your reply is being sent to the customer.`
    : `${reference} is closed (done). The customer gets the standard update.`;
}
