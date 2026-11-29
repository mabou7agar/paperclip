import { and, desc, eq, inArray } from "drizzle-orm";
import type { Request } from "express";
import {
  agents,
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
  heartbeatRuns,
  issueComments,
  type Db,
} from "@paperclipai/db";
import type { ChatClientGroupClient } from "@paperclipai/shared";
import { forbidden } from "../../errors.js";
import { clientGroupForResource } from "../chat-channels/client-groups/core.js";
import { projectToolContext } from "../project-tool-context.js";
import { isRestrictedCustomerAgent, restrictedToolAllowList } from "../restricted-agents.js";

/** Tools a customer-facing (restricted) agent may hold. */
export const CUSTOMER_TOOL_NAMES = ["academy_info", "file_customer_request", "academy_action"] as const;
export type CustomerToolName = (typeof CUSTOMER_TOOL_NAMES)[number];
/** Tools for linked staff agents an admin granted database access. */
export const STAFF_DATABASE_TOOL_NAMES = ["osarh_db_query", "osarh_db_schema", "academy_info"] as const;

export const ACADEMY_INFO_TOOL = {
  name: "academy_info",
  description:
    "Look up facts about this conversation's academy. question: 'features' (enabled modules, whether SMS sending is enabled and its provider), " +
    "'subscription' (plan, status, start and end date) or 'status' (academy active or disabled, its domains). " +
    "A value of \"unknown\" means it could not be determined; say so rather than guessing.",
  inputSchema: {
    type: "object",
    properties: { question: { type: "string", enum: ["features", "subscription", "status"] } },
    required: ["question"],
    additionalProperties: false,
  },
} as const;

export const FILE_CUSTOMER_REQUEST_TOOL = {
  name: "file_customer_request",
  description:
    "File the customer's problem report or feature request for the team. kind: 'issue' for something broken, 'feature' for something new. " +
    "Give a short title and the details in the customer's words. Returns a reference to share with the customer.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["issue", "feature"] },
      title: { type: "string", minLength: 3, maxLength: 120 },
      details: { type: "string", minLength: 1, maxLength: 4000 },
    },
    required: ["kind", "title", "details"],
    additionalProperties: false,
  },
} as const;

export const ACADEMY_ACTION_TOOL = {
  name: "academy_action",
  description:
    "Read or change this conversation's academy settings. action 'list': current values (anyone may ask). " +
    "action 'request': the academy's verified owner asks to change one setting; the confirmation question is posted to the chat for you and a confirmationId is returned. " +
    "action 'confirm': when the owner replies to that question, pass the confirmationId; the reply itself is checked (only a plain yes applies, no cancels). " +
    "setting: 'sms' (SMS sending), 'renewal_reminder_email', 'screenshot_detection', 'lesson_bottom_bar', 'search_hide_sub_categories', 'search_hide_most_ordered'. " +
    "Anyone else is refused; offer to file a request for the team instead.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "request", "confirm"] },
      setting: { type: "string", enum: ["sms", "renewal_reminder_email", "screenshot_detection", "lesson_bottom_bar", "search_hide_sub_categories", "search_hide_most_ordered"] },
      value: { type: "boolean" },
      confirmationId: { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" },
    },
    required: ["action"],
    additionalProperties: false,
  },
} as const;

export const STAFF_ACADEMY_INFO_TOOL = {
  ...ACADEMY_INFO_TOOL,
  description: `${ACADEMY_INFO_TOOL.description} Staff variant: pass the academy id (the OSARH website id).`,
  inputSchema: {
    type: "object",
    properties: {
      academyId: { type: "string", pattern: "^[1-9][0-9]{0,9}$" },
      question: { type: "string", enum: ["features", "subscription", "status"] },
    },
    required: ["academyId", "question"],
    additionalProperties: false,
  },
} as const;

export const OSARH_DB_QUERY_TOOL = {
  name: "osarh_db_query",
  description:
    "Run one read-only SELECT (or WITH ... SELECT) in one academy's own database. Use ? placeholders with params. " +
    "At most 50 rows and 5 seconds; personal data is masked; every query is audited. Other databases, server schemas, writes and locks are refused.",
  inputSchema: {
    type: "object",
    properties: {
      academyId: { type: "string", pattern: "^[1-9][0-9]{0,9}$" },
      sql: { type: "string", maxLength: 5000 },
      params: { type: "array", maxItems: 20, items: { type: ["string", "number", "boolean", "null"] } },
    },
    required: ["academyId", "sql"],
    additionalProperties: false,
  },
} as const;

export const OSARH_DB_SCHEMA_TOOL = {
  name: "osarh_db_schema",
  description: "List the tables and columns of one academy's database (scope 'tenant', needs academyId) or of the central database (scope 'central').",
  inputSchema: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["tenant", "central"] },
      academyId: { type: "string", pattern: "^[1-9][0-9]{0,9}$" },
    },
    required: ["scope"],
    additionalProperties: false,
  },
} as const;

export interface SupportToolContext {
  companyId: string;
  agentId: string;
  runId: string;
  issue: { id: string; identifier: string | null; title: string; projectId: string | null; sourceTrust: unknown; executionPolicy: unknown };
  agent: { id: string; name: string; adapterType: string; adapterConfig: Record<string, unknown> };
  allowedTools: string[];
  restricted: boolean;
  conversation: {
    id: string;
    endpointId: string;
    provider: string;
    label: string | null;
    isDirectMessage: boolean;
    endpointAssignedAgentId: string;
    endpointSetup: Record<string, unknown> | null;
    sponsorUserId: string | null;
  } | null;
  clientGroup: ChatClientGroupClient | null;
  wakeCommentId: string | null;
  /** Every comment that woke the run, oldest first (absent in older callers: then only wakeCommentId). */
  wakeCommentIds?: string[];
}

function wakeCommentIdsFrom(snapshot: Record<string, unknown> | null | undefined): string[] {
  if (!snapshot) return [];
  const ids = Array.isArray(snapshot.wakeCommentIds) ? snapshot.wakeCommentIds.filter((id): id is string => typeof id === "string") : [];
  const single = wakeCommentIdFrom(snapshot);
  return [...new Set(single && !ids.includes(single) ? [...ids, single] : ids)].slice(-50);
}

function wakeCommentIdFrom(snapshot: Record<string, unknown> | null | undefined): string | null {
  if (!snapshot) return null;
  if (typeof snapshot.wakeCommentId === "string") return snapshot.wakeCommentId;
  if (typeof snapshot.commentId === "string") return snapshot.commentId;
  const ids = snapshot.wakeCommentIds;
  if (Array.isArray(ids)) {
    const last = ids.filter((id): id is string => typeof id === "string").at(-1);
    if (last) return last;
  }
  return null;
}

/**
 * Authority for support and database tools comes only from the authenticated
 * run: its agent, its task and the chat conversation bound to that task. The
 * academy is the conversation's client group, never a tool argument.
 */
export async function supportToolContext(db: Db, actor: Request["actor"]): Promise<SupportToolContext> {
  const { run, issue } = await projectToolContext(db, actor, false, "Support");
  const [agent] = await db
    .select({ id: agents.id, name: agents.name, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig, companyId: agents.companyId })
    .from(agents)
    .where(eq(agents.id, run.agentId));
  if (!agent || agent.companyId !== run.companyId) throw forbidden("Run agent is unavailable");
  const [runRow] = await db
    .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)));
  const [binding] = await db
    .select({
      id: chatConversations.id,
      endpointId: chatConversations.endpointId,
      resourceId: chatConversations.resourceId,
      label: chatConversations.externalLabel,
      isDirectMessage: chatConversations.isDirectMessage,
      provider: chatEndpoints.provider,
      assignedAgentId: chatEndpoints.assignedAgentId,
      setup: chatEndpoints.setup,
      sponsorUserId: chatEndpoints.sponsorUserId,
    })
    .from(chatConversations)
    .innerJoin(chatEndpoints, and(eq(chatEndpoints.id, chatConversations.endpointId), eq(chatEndpoints.companyId, chatConversations.companyId)))
    .where(and(
      eq(chatConversations.companyId, run.companyId),
      eq(chatConversations.issueId, issue.id),
      inArray(chatConversations.state, ["active", "waiting"]),
    ))
    .orderBy(desc(chatConversations.updatedAt))
    .limit(1);
  let clientGroup: ChatClientGroupClient | null = null;
  if (binding?.resourceId) {
    const [resource] = await db
      .select({ type: chatEndpointResources.type, availability: chatEndpointResources.availability, metadata: chatEndpointResources.metadata })
      .from(chatEndpointResources)
      .where(and(eq(chatEndpointResources.id, binding.resourceId), eq(chatEndpointResources.endpointId, binding.endpointId)));
    clientGroup = clientGroupForResource({ provider: binding.provider }, resource ?? null, binding.isDirectMessage);
  }
  const adapterConfig = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  return {
    companyId: run.companyId,
    agentId: run.agentId,
    runId: run.id,
    issue: { id: issue.id, identifier: issue.identifier, title: issue.title, projectId: issue.projectId, sourceTrust: issue.sourceTrust, executionPolicy: issue.executionPolicy },
    agent: { id: agent.id, name: agent.name, adapterType: agent.adapterType, adapterConfig },
    allowedTools: restrictedToolAllowList(adapterConfig) ?? [],
    restricted: isRestrictedCustomerAgent(agent),
    conversation: binding
      ? {
          id: binding.id,
          endpointId: binding.endpointId,
          provider: binding.provider,
          label: binding.label ?? null,
          isDirectMessage: binding.isDirectMessage,
          endpointAssignedAgentId: binding.assignedAgentId,
          endpointSetup: (binding.setup ?? null) as unknown as Record<string, unknown> | null,
          sponsorUserId: binding.sponsorUserId ?? null,
        }
      : null,
    clientGroup,
    wakeCommentId: wakeCommentIdFrom(runRow?.contextSnapshot as Record<string, unknown> | null),
    wakeCommentIds: wakeCommentIdsFrom(runRow?.contextSnapshot as Record<string, unknown> | null),
  };
}

/** Sender rows recorded on the inbound comment that woke the run (name, number, username). */
export async function wakeCommentSender(db: Db, context: SupportToolContext): Promise<{ text: string | null; rows: Record<string, string> }> {
  if (!context.wakeCommentId) return { text: null, rows: {} };
  const [comment] = await db
    .select({ body: issueComments.body, metadata: issueComments.metadata, issueId: issueComments.issueId })
    .from(issueComments)
    .where(and(eq(issueComments.id, context.wakeCommentId), eq(issueComments.companyId, context.companyId)));
  if (!comment || comment.issueId !== context.issue.id) return { text: null, rows: {} };
  const rows: Record<string, string> = {};
  const sections = (comment.metadata as { sections?: Array<{ rows?: Array<{ label?: unknown; value?: unknown }> }> } | null)?.sections ?? [];
  for (const section of sections) {
    for (const row of section.rows ?? []) {
      if (typeof row.label === "string" && typeof row.value === "string") rows[row.label] = row.value;
    }
  }
  return { text: typeof comment.body === "string" ? comment.body : null, rows };
}
