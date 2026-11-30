import { createHash } from "node:crypto";
import { and, count, eq, gte } from "drizzle-orm";
import { activityLog, type Db } from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
import { issueService } from "../issues.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { whatsAppCustomerRateLimit } from "../chat-channels/whatsapp/customers.js";
import type { SupportToolContext } from "./support-tools.js";
import { chatCustomerRequestOriginId, DATABASE_ADMIN_QUESTION_MARKER } from "../chat-channels/session-memory.js";
import { recordSupportGroupAlert } from "../chat-channels/support-groups/publications.js";
import { logger } from "../../middleware/logger.js";
import { databaseAdminAgentId } from "../chat-channels/role-routing.js";
import { isLowTrustSourcedIssue } from "../low-trust-runtime-containment.js";

/** What the company calls an account, for the team's task text; generic default "account". */
export interface AccountNoun {
  en: string;
}

const DEFAULT_NOUN: AccountNoun = { en: "account" };

function capitalized(text: string): string {
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text;
}

export const CUSTOMER_REQUEST_ACTION = "customer_request.filed";

export interface CustomerRequestInput {
  kind: "issue" | "feature";
  title: string;
  details: string;
}

export class CustomerRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CustomerRequestError";
  }
}

const TEXT_LIMITS = { title: 120, details: 4000 };

/** Strip control characters and cap length; the text stays the customer's own words. */
function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
}

export function parseCustomerRequest(input: unknown): CustomerRequestInput {
  const raw = (input ?? {}) as Record<string, unknown>;
  const kind = raw.kind === "issue" || raw.kind === "feature" ? raw.kind : null;
  const title = clean(raw.title, TEXT_LIMITS.title).replace(/\s+/g, " ");
  const details = clean(raw.details, TEXT_LIMITS.details);
  if (!kind) throw new CustomerRequestError("invalid_kind", "kind must be 'issue' or 'feature'.");
  if (title.length < 3) throw new CustomerRequestError("invalid_title", "Give a short title (at least 3 characters).");
  if (!details) throw new CustomerRequestError("invalid_details", "Give the details in the customer's words.");
  return { kind, title, details };
}

/** "[<account name>] Issue: <title>"; without a linked account, no prefix. */
export function customerRequestTitle(input: Pick<CustomerRequestInput, "kind" | "title">, accountName: string | null): string {
  const label = input.kind === "issue" ? "Issue" : "Feature request";
  return `${accountName ? `[${accountName}] ` : ""}${label}: ${input.title}`.slice(0, 200);
}

/** The task description: who asked, from where, and what the team should do next. The customer's own text goes in a quarantined comment. */
export function customerRequestDescription(input: {
  kind: CustomerRequestInput["kind"];
  context: SupportToolContext;
  sender: Record<string, string>;
  noun?: AccountNoun;
}): string {
  const { context, sender } = input;
  const noun = (input.noun ?? DEFAULT_NOUN).en;
  const lines = [
    input.kind === "issue" ? "A customer reported a problem." : "A customer asked for a feature.",
    "",
    context.clientGroup ? `Client ${noun}: ${context.clientGroup.academyName}` : `Client ${noun}: not linked to this conversation`,
    ...(context.clientGroup ? [`${capitalized(noun)} id: ${context.clientGroup.academyId}`] : []),
    `Conversation: ${context.conversation?.label ?? "unknown"}${context.conversation ? ` (${context.conversation.provider})` : ""}`,
    `From task: ${context.issue.identifier ?? context.issue.id}`,
    `Sender: ${sender.Name ?? "unknown"}`,
    ...(sender["WhatsApp number"] ? [`WhatsApp number: ${sender["WhatsApp number"]}`] : []),
    ...(sender.Username ? [`Username: ${sender.Username}`] : []),
    ...(sender["Provider ID"] ? [`Provider ID: ${sender["Provider ID"]}`] : []),
    "",
    "The customer's words are in the first comment, marked as untrusted customer content.",
    input.kind === "issue"
      ? "Team rule: investigate and confirm the problem before any fix."
      : "Team rule: a feature request waits for the owner's approval before any work starts.",
    "",
    "Customer update: when this task is closed (done or cancelled), the customer is told in their chat. Before closing, add a comment that starts with \"Reply to customer:\" followed by what they should be told, in their language, in plain words with no internal names. Without one they get a short standard update.",
  ];
  return lines.join("\n");
}

function customerQuote(input: CustomerRequestInput, context: SupportToolContext, noun: string): string {
  const where = context.clientGroup ? ` for ${context.clientGroup.academyName} (${noun} id ${context.clientGroup.academyId})` : "";
  return [
    `Customer ${input.kind === "issue" ? "problem report" : "feature request"}${where}, as written:`,
    "",
    ...input.details.split(/\r?\n/).map((line) => `> ${line}`),
  ].join("\n");
}

export const DATABASE_ADMIN_QUESTION_ACTION = "database_admin_question.asked";
/** First line of every database-administrator question's description (the close hook reads it). */
export { DATABASE_ADMIN_QUESTION_MARKER };

export interface DatabaseAdminQuestionInput {
  accountId: string | null;
  question: string;
}

export function parseDatabaseAdminQuestion(input: unknown): DatabaseAdminQuestionInput {
  const raw = (input ?? {}) as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== "accountId" && key !== "question"))
    throw new CustomerRequestError("invalid_input", "Only accountId and question are accepted.");
  let accountId: string | null = null;
  if (raw.accountId !== undefined && raw.accountId !== null) {
    const text = typeof raw.accountId === "number" ? String(raw.accountId) : typeof raw.accountId === "string" ? raw.accountId.trim() : "";
    if (!/^[1-9][0-9]{0,9}$/.test(text)) throw new CustomerRequestError("invalid_account", "accountId must be a positive number.");
    accountId = text;
  }
  const question = clean(raw.question, TEXT_LIMITS.details);
  if (question.length < 3) throw new CustomerRequestError("invalid_question", "Give the question in plain words (at least 3 characters).");
  return { accountId, question };
}

/** The administrator's task description: the question, where it came from, and how the answer gets back to the chat. */
export function databaseAdminQuestionDescription(input: {
  question: DatabaseAdminQuestionInput;
  context: SupportToolContext;
  sender: Record<string, string>;
  noun?: AccountNoun;
}): string {
  const { context, sender, question } = input;
  const noun = (input.noun ?? DEFAULT_NOUN).en;
  return [
    DATABASE_ADMIN_QUESTION_MARKER,
    "",
    question.accountId ? `${capitalized(noun)} id: ${question.accountId}` : `${capitalized(noun)}: not given`,
    // A direct chat's label may be a phone number: name only groups.
    `Conversation: ${!context.conversation ? "unknown" : context.conversation.isDirectMessage ? `direct chat (${context.conversation.provider})` : `${context.conversation.label ?? "group"} (${context.conversation.provider})`}`,
    `From task: ${context.issue.identifier ?? context.issue.id}`,
    `Asked by: ${sender.Name ?? "a team member"}`,
    "",
    "Question:",
    ...question.question.split(/\r?\n/).map((line) => `> ${line}`),
    "",
    "Team rule: read-only investigation. Never share phone numbers, passwords, tokens or other secrets in the answer.",
    "",
    "Answer: when this task is closed (done or cancelled), the team member is told in their chat. Before closing, add a comment that starts with \"Reply to customer:\" followed by the answer for the team member, in their language and in plain words. Without one they get a short standard update.",
  ].join("\n");
}

export function customerRequestService(db: Db, deps: { heartbeat?: IssueAssignmentWakeupDeps | null; now?: () => Date } = {}) {
  const issues = issueService(db);
  const now = deps.now ?? (() => new Date());

  async function filedInWindow(companyId: string, senderKey: string, windowMinutes: number): Promise<number> {
    const since = new Date(now().getTime() - windowMinutes * 60_000);
    const [row] = await db
      .select({ n: count() })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.action, CUSTOMER_REQUEST_ACTION),
        eq(activityLog.entityType, "issue"),
        gte(activityLog.createdAt, since),
        eq(activityLog.actorId, senderKey),
      ));
    return Number(row?.n ?? 0);
  }

  return {
    /**
     * Create the team's task for a customer request. Assigned to the
     * channel's triage owner (the configured assignee, else the channel's
     * normal agent). The task wakes its assignee the way any new assigned
     * task does; nothing else is started.
     */
    async file(context: SupportToolContext, rawInput: unknown, sender: Record<string, string>, accountNoun: AccountNoun = DEFAULT_NOUN): Promise<{ reference: string; issueId: string; replayed: boolean }> {
      const input = parseCustomerRequest(rawInput);
      const noun = accountNoun.en;
      if (!context.conversation) throw new CustomerRequestError("no_conversation", "This run is not answering a customer conversation.");
      const setup = context.conversation.endpointSetup ?? {};
      const assigneeAgentId = typeof setup.customerRequestAssigneeAgentId === "string" ? setup.customerRequestAssigneeAgentId : context.conversation.endpointAssignedAgentId;
      if (assigneeAgentId === context.agentId) throw new CustomerRequestError("no_triage_owner", "No team member is set to receive customer requests.");
      const projectId = typeof setup.customerRequestProjectId === "string" ? setup.customerRequestProjectId : context.issue.projectId;
      // One sender, one budget: the channel's customer message limit applies to filed requests too.
      const senderKey = `customer:${context.conversation.endpointId}:${sender["Provider ID"] ?? sender["WhatsApp number"] ?? sender.Username ?? "unknown"}`.slice(0, 200);
      const limit = whatsAppCustomerRateLimit(setup as never);
      if ((await filedInWindow(context.companyId, senderKey, limit.windowMinutes)) >= limit.messages)
        throw new CustomerRequestError("rate_limited", "Too many requests from this customer just now. Ask them to try again later.");
      const idempotencyKey = `customer-request:${context.runId}:${createHash("sha256").update(`${input.kind}\n${input.title}\n${input.details}`).digest("hex").slice(0, 24)}`;
      let replayed = false;
      const issue = await issues.create(context.companyId, {
        title: customerRequestTitle(input, context.clientGroup?.academyName ?? null),
        description: customerRequestDescription({ kind: input.kind, context, sender, noun: accountNoun }),
        status: input.kind === "feature" ? "backlog" : "todo",
        priority: "medium",
        assigneeAgentId,
        createdByUserId: context.conversation.sponsorUserId,
        responsibleUserId: context.conversation.sponsorUserId,
        idempotencyKey,
        // Links the request to its chat so the Chats view and the next
        // session's summary can list it. The origin stays "manual": it is
        // real work for the team and stays on the board.
        originId: chatCustomerRequestOriginId(context.conversation.id),
        onDeduplicated: () => { replayed = true; },
        ...(projectId ? { projectId } : {}),
      });
      if (!replayed) {
        await issues.addComment(issue.id, customerQuote(input, context, noun), {}, {
          authorType: "system",
          metadata: {
            version: 1,
            sourceChannel: context.conversation.provider,
            sections: [{
              title: "Customer request",
              rows: [
                { type: "key_value", label: "Kind", value: input.kind === "issue" ? "Problem report" : "Feature request" },
                ...(context.clientGroup ? [
                  { type: "key_value", label: `Client ${noun}`, value: context.clientGroup.academyName },
                  { type: "key_value", label: `${capitalized(noun)} id`, value: context.clientGroup.academyId },
                ] : []),
                { type: "key_value", label: "Authority", value: "Customer (restricted)" },
              ],
            }],
          },
          // Customer text is untrusted: quarantined like any external guest's message.
          sourceTrust: { preset: LOW_TRUST_REVIEW_PRESET, disposition: "quarantined", sourceIssueId: context.issue.id },
        } as never);
        await logActivity(db, {
          companyId: context.companyId,
          actorType: "agent",
          actorId: senderKey,
          agentId: context.agentId,
          runId: context.runId,
          issueId: issue.id,
          action: CUSTOMER_REQUEST_ACTION,
          entityType: "issue",
          entityId: issue.id,
          details: {
            kind: input.kind,
            accountId: context.clientGroup?.academyId ?? null,
            conversationId: context.conversation.id,
            sourceIssueId: context.issue.id,
          },
        });
        // Tell the support team group, if the company has one. Never fails the filing.
        try {
          const alert = await recordSupportGroupAlert(db, {
            companyId: context.companyId,
            requestIssueId: issue.id,
            alert: {
              reference: issue.identifier ?? issue.id,
              kind: input.kind,
              title: input.title,
              details: input.details,
              accountNoun: noun,
              account: context.clientGroup ? { name: context.clientGroup.academyName, id: context.clientGroup.academyId } : null,
              senderName: sender.Name ?? null,
            },
          });
          if (alert === "no_conversation")
            logger.warn({ companyId: context.companyId, issueId: issue.id }, "support team group has no conversation yet; customer request alert skipped");
        } catch (error) {
          logger.warn({ err: error, companyId: context.companyId, issueId: issue.id }, "customer request alert to the support team group failed");
        }
        if (deps.heartbeat && input.kind === "issue") {
          void queueIssueAssignmentWakeup({
            heartbeat: deps.heartbeat,
            issue,
            reason: "issue_assigned",
            mutation: "create",
            contextSource: "customer_request.create",
            requestedByActorType: "agent",
            requestedByActorId: context.agentId,
          });
        }
      }
      return { reference: issue.identifier ?? issue.id, issueId: issue.id, replayed };
    },

    /**
     * Staff mode: a task for the database administrator agent
     * (roleRouting.databaseAdminAgentId). originId links it to this chat, so
     * the close hook posts the answer back here. Only a role-routed staff
     * conversation (never a customer-sourced task) may ask; the task is not
     * low trust, so the administrator keeps its database tools.
     */
    async askDatabaseAdmin(context: SupportToolContext, rawInput: unknown, sender: Record<string, string>, accountNoun: AccountNoun = DEFAULT_NOUN): Promise<{ reference: string; issueId: string; replayed: boolean }> {
      if (context.mode !== "staff" || isLowTrustSourcedIssue(context.issue))
        throw new CustomerRequestError("staff_only", "Questions for the database administrator can only be asked from a team member's chat.");
      if (!context.conversation) throw new CustomerRequestError("no_conversation", "This run is not answering a chat conversation.");
      const input = parseDatabaseAdminQuestion(rawInput);
      const assigneeAgentId = databaseAdminAgentId({ provider: context.conversation.provider, setup: context.conversation.endpointSetup });
      if (!assigneeAgentId)
        throw new CustomerRequestError("database_admin_not_set", "No database administrator is set up for this channel yet, so the question cannot be sent. Tell the team member it needs to be set up first (roleRouting.databaseAdminAgentId), or offer to file a request for the team.");
      if (assigneeAgentId === context.agentId) throw new CustomerRequestError("database_admin_not_set", "The database administrator must be another agent.");
      const idempotencyKey = `database-admin-question:${context.runId}:${createHash("sha256").update(`${input.accountId ?? ""}\n${input.question}`).digest("hex").slice(0, 24)}`;
      let replayed = false;
      const issue = await issues.create(context.companyId, {
        title: `Database question${input.accountId ? ` (${accountNoun.en} ${input.accountId})` : ""}: ${input.question.replace(/\s+/g, " ").slice(0, 120)}`.slice(0, 200),
        description: databaseAdminQuestionDescription({ question: input, context, sender, noun: accountNoun }),
        status: "todo",
        priority: "medium",
        assigneeAgentId,
        createdByUserId: context.conversation.sponsorUserId,
        responsibleUserId: context.conversation.sponsorUserId,
        idempotencyKey,
        originId: chatCustomerRequestOriginId(context.conversation.id),
        onDeduplicated: () => { replayed = true; },
        ...(context.issue.projectId ? { projectId: context.issue.projectId } : {}),
      });
      if (!replayed) {
        await logActivity(db, {
          companyId: context.companyId,
          actorType: "agent",
          actorId: context.agentId,
          agentId: context.agentId,
          runId: context.runId,
          issueId: issue.id,
          action: DATABASE_ADMIN_QUESTION_ACTION,
          entityType: "issue",
          entityId: issue.id,
          details: { accountId: input.accountId, conversationId: context.conversation.id, sourceIssueId: context.issue.id, assigneeAgentId },
        });
        if (deps.heartbeat) {
          void queueIssueAssignmentWakeup({
            heartbeat: deps.heartbeat,
            issue,
            reason: "issue_assigned",
            mutation: "create",
            contextSource: "database_admin_question.create",
            requestedByActorType: "agent",
            requestedByActorId: context.agentId,
          });
        }
      }
      return { reference: issue.identifier ?? issue.id, issueId: issue.id, replayed };
    },
  };
}
