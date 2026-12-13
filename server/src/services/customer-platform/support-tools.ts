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
import { chatConversationMode } from "../chat-channels/role-routing.js";
import { supportGroupMarker } from "../chat-channels/support-groups/core.js";
import { isLowTrustSourcedIssue } from "../low-trust-runtime-containment.js";
import { projectToolContext } from "../project-tool-context.js";
import { isRestrictedCustomerAgent, restrictedToolAllowList } from "../restricted-agents.js";
import type { PlatformProfile } from "./platform-api.js";

/** Customer tool names (canonical). */
export const ACCOUNT_INFO_TOOL_NAME = "account_info";
export const ACCOUNT_ACTION_TOOL_NAME = "account_action";
export const FILE_CUSTOMER_REQUEST_TOOL_NAME = "file_customer_request";
/** Staff mode only: hand a question to the database administrator agent. */
export const ASK_DATABASE_ADMIN_TOOL_NAME = "ask_database_admin";
/** Staff mode only: find accounts by name or domain with the company's account lookup. */
export const FIND_ACCOUNT_TOOL_NAME = "find_account";
/** The account's current plan and the plans it could upgrade or renew to, with totals (read only). */
export const PLAN_OPTIONS_TOOL_NAME = "plan_options";
/** Recent emails to one address and whether the address is blocked (read only, by address fingerprint). */
export const MAIL_STATUS_TOOL_NAME = "mail_status";
export type CustomerToolName =
  | typeof ACCOUNT_INFO_TOOL_NAME | typeof ACCOUNT_ACTION_TOOL_NAME | typeof FILE_CUSTOMER_REQUEST_TOOL_NAME | typeof ASK_DATABASE_ADMIN_TOOL_NAME
  | typeof FIND_ACCOUNT_TOOL_NAME | typeof PLAN_OPTIONS_TOOL_NAME | typeof CUSTOMER_DB_QUERY_TOOL_NAME | typeof CUSTOMER_DB_SCHEMA_TOOL_NAME
  | typeof MAIL_STATUS_TOOL_NAME;

/**
 * Old tool names still accepted (in restrictedTools.allow and in tool calls)
 * so agents configured before the rename keep working until their allow list
 * is updated. Each maps to its canonical name.
 */
export const CUSTOMER_TOOL_ALIASES: Readonly<Record<string, CustomerToolName>> = Object.freeze({
  academy_info: ACCOUNT_INFO_TOOL_NAME,
  academy_action: ACCOUNT_ACTION_TOOL_NAME,
});

/** Tools a customer-facing (restricted) agent may hold: canonical names and their old aliases. */
export const CUSTOMER_TOOL_NAMES = [
  ACCOUNT_INFO_TOOL_NAME, FILE_CUSTOMER_REQUEST_TOOL_NAME, ACCOUNT_ACTION_TOOL_NAME, ASK_DATABASE_ADMIN_TOOL_NAME, FIND_ACCOUNT_TOOL_NAME, PLAN_OPTIONS_TOOL_NAME, MAIL_STATUS_TOOL_NAME,
  // Read-only database lookups: staff mode only (team chats), never listed in customer mode.
  "customer_db_query", "customer_db_schema",
  ...Object.keys(CUSTOMER_TOOL_ALIASES),
] as readonly string[];

/** Canonical staff database tool names. */
export const CUSTOMER_DB_QUERY_TOOL_NAME = "customer_db_query";
export const CUSTOMER_DB_SCHEMA_TOOL_NAME = "customer_db_schema";
export const STAFF_DATABASE_TOOL_NAMES = [CUSTOMER_DB_QUERY_TOOL_NAME, CUSTOMER_DB_SCHEMA_TOOL_NAME, ACCOUNT_INFO_TOOL_NAME] as const;
export type StaffToolName = (typeof STAFF_DATABASE_TOOL_NAMES)[number];
export const STAFF_TOOL_ALIASES: Readonly<Record<string, StaffToolName>> = Object.freeze({
  osarh_db_query: CUSTOMER_DB_QUERY_TOOL_NAME,
  osarh_db_schema: CUSTOMER_DB_SCHEMA_TOOL_NAME,
  academy_info: ACCOUNT_INFO_TOOL_NAME,
});

export function canonicalCustomerTool(name: unknown): CustomerToolName | null {
  if (name === ACCOUNT_INFO_TOOL_NAME || name === ACCOUNT_ACTION_TOOL_NAME || name === FILE_CUSTOMER_REQUEST_TOOL_NAME || name === ASK_DATABASE_ADMIN_TOOL_NAME
    || name === FIND_ACCOUNT_TOOL_NAME || name === PLAN_OPTIONS_TOOL_NAME || name === MAIL_STATUS_TOOL_NAME) return name;
  if (name === CUSTOMER_DB_QUERY_TOOL_NAME || name === CUSTOMER_DB_SCHEMA_TOOL_NAME) return name;
  return typeof name === "string" ? CUSTOMER_TOOL_ALIASES[name] ?? null : null;
}

export function canonicalStaffTool(name: unknown): StaffToolName | null {
  if (typeof name !== "string") return null;
  if ((STAFF_DATABASE_TOOL_NAMES as readonly string[]).includes(name)) return name as StaffToolName;
  return STAFF_TOOL_ALIASES[name] ?? null;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
}

const ACCOUNT_ID_SCHEMA = { type: "string", pattern: "^[1-9][0-9]{0,9}$" } as const;

function questionSchema(profile: Pick<PlatformProfile, "infoTopics">): Record<string, unknown> {
  const ids = profile.infoTopics.map((topic) => topic.id);
  return ids.length > 0 ? { type: "string", enum: ids } : { type: "string", description: "No questions are set up yet." };
}

function topicsText(profile: Pick<PlatformProfile, "infoTopics">): string {
  return profile.infoTopics.length > 0
    ? `question: ${profile.infoTopics.map((topic) => `'${topic.id}' (${topic.description})`).join(", ")}.`
    : "No questions are set up yet; say you will check with the team.";
}

/** The fact lookup about the conversation's account, built from the company's info topics. */
export function accountInfoTool(profile: Pick<PlatformProfile, "infoTopics" | "accountNoun">, name: string = ACCOUNT_INFO_TOOL_NAME): McpTool {
  return {
    name,
    description:
      `Look up facts about this conversation's ${profile.accountNoun.en}. ${topicsText(profile)} ` +
      "Each query's rows are returned as they are; an error or no rows means it could not be determined, so say so rather than guessing.",
    inputSchema: { type: "object", properties: { question: questionSchema(profile) }, required: ["question"], additionalProperties: false },
  };
}

/** The request tool without plan upgrades (plan_options not allowed for this agent). */
export const FILE_CUSTOMER_REQUEST_TOOL: McpTool = {
  name: FILE_CUSTOMER_REQUEST_TOOL_NAME,
  description:
    "File the customer's problem report or feature request for the team. kind: 'issue' for something broken, 'feature' for something new. " +
    "Give a short title and the details in the customer's words. Returns a reference to share with the customer; they get an update in this chat when the team finishes it.",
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
};

/**
 * The request tool with plan upgrades: kind 'plan_upgrade' takes the
 * packageId and pricePeriod of an option plan_options listed (checked again
 * against the live options when filed). Staff mode also takes the accountId.
 */
export function fileCustomerRequestTool(profile: Pick<PlatformProfile, "accountNoun">, mode: SupportToolMode = "customer"): McpTool {
  const noun = profile.accountNoun.en;
  return {
    name: FILE_CUSTOMER_REQUEST_TOOL_NAME,
    description:
      "File a request for the team. kind: 'issue' for something broken, 'feature' for something new (give a short title and the details in the customer's words), " +
      `or 'plan_upgrade' when they chose a plan from plan_options and agreed: give its packageId and pricePeriod${mode === "staff" ? ` and the ${noun} id (accountId)` : ""} (title and details optional; details is any note in their words). ` +
      "Returns a reference to share; they get an update in this chat when the team finishes it. A plan upgrade is not active until the team acts: never say it has changed.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["issue", "feature", "plan_upgrade"] },
        title: { type: "string", maxLength: 120 },
        details: { type: "string", maxLength: 4000 },
        packageId: { type: "integer", minimum: 1 },
        pricePeriod: { type: "string", enum: ["monthly", "yearly"] },
        ...(mode === "staff" ? { accountId: ACCOUNT_ID_SCHEMA } : {}),
      },
      required: ["kind"],
      additionalProperties: false,
    },
  };
}

/** The plan options of the conversation's account (customer mode) or of the account the team member names (staff mode). */
export function planOptionsTool(profile: Pick<PlatformProfile, "accountNoun">, mode: SupportToolMode = "customer"): McpTool {
  const noun = profile.accountNoun.en;
  return {
    name: PLAN_OPTIONS_TOOL_NAME,
    description:
      `The ${mode === "staff" ? `${noun} (accountId)` : `conversation's ${noun}`} current plan and the plans it can upgrade or renew to. ` +
      "Each option has packageId, pricePeriod (monthly or yearly), mode (upgrade = the price difference until the current end date, renew = next period, new = new subscription), " +
      "amount, vat and total (what the customer pays, VAT included) and the new start and end dates. Read only; nothing changes. " +
      "Tell them the options and totals; when they choose one and agree, file it with file_customer_request kind 'plan_upgrade'.",
    inputSchema: mode === "staff"
      ? { type: "object", properties: { accountId: ACCOUNT_ID_SCHEMA }, required: ["accountId"], additionalProperties: false }
      : { type: "object", properties: {}, required: [], additionalProperties: false },
  };
}

/**
 * Email delivery for one address: its recent emails (purpose, status, times,
 * failure reason) and whether sending to it is blocked. Customer mode sees
 * only emails sent for the conversation's own account; staff mode may name
 * an account or look across all of them.
 */
export function mailStatusTool(profile: Pick<PlatformProfile, "accountNoun">, mode: SupportToolMode = "customer"): McpTool {
  const noun = profile.accountNoun.en;
  return {
    name: MAIL_STATUS_TOOL_NAME,
    description:
      `Check whether emails (login codes, notifications, announcements) reached one email address${mode === "staff" ? `; accountId optionally limits it to one ${noun}` : ` for this conversation's ${noun}`}. ` +
      "Returns the most recent emails with purpose, status (delivered, bounced, suppressed = blocked by the mail provider, temporary_failure, complained, queued...), their times and the failure reason, " +
      "plus whether sending to the address is blocked or paused and why (a reason such as invalid_address means the address failed the address check, so emails to it are skipped). The address is never stored or returned. Read only; nothing changes. " +
      "Explain the result in plain words: for example a blocked address after a bounce means the provider stopped sending to it, so they should check the spelling or use another address and the team can unblock it once fixed.",
    inputSchema: {
      type: "object",
      properties: {
        email: { type: "string", minLength: 3, maxLength: 254 },
        ...(mode === "staff" ? { accountId: ACCOUNT_ID_SCHEMA } : {}),
      },
      required: ["email"],
      additionalProperties: false,
    },
  };
}

/** Read or change the account's allowed settings, built from the company's action list. */
export function accountActionTool(profile: Pick<PlatformProfile, "actions" | "accountNoun"> & Partial<Pick<PlatformProfile, "staffApproval">>, name: string = ACCOUNT_ACTION_TOOL_NAME): McpTool {
  const noun = profile.accountNoun.en;
  const approvers = profile.staffApproval?.enabled ? `the ${noun}'s verified owner or a linked team member` : `the ${noun}'s verified owner`;
  const ids = profile.actions.map((action) => action.id);
  const settings = ids.length > 0
    ? `setting: ${profile.actions.map((action) => `'${action.id}' (${action.label.en})`).join(", ")}. `
    : "No settings are set up to be changed from here yet. ";
  return {
    name,
    description:
      `Read or change this conversation's ${noun} settings. action 'list': current values (anyone may ask). ` +
      `action 'request': call it whenever someone asks to change one setting; Paperclip checks whether the sender may approve (${approvers}), posts the confirmation question to the chat for you and returns a confirmationId. ` +
      "action 'confirm': when the person who asked replies yes or no to that question, call confirm; the confirmationId is optional (without it the conversation's open question is used) and the reply itself is checked (only a plain yes applies, no cancels). Never call request again for a yes or no. " +
      settings +
      "Anyone else is refused; offer to file a request for the team instead.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "request", "confirm"] },
        setting: ids.length > 0 ? { type: "string", enum: ids } : { type: "string" },
        value: { type: "boolean" },
        confirmationId: { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  };
}

/** Staff mode: the same settings tool for any account the team member names (accountId). */
export function staffAccountActionTool(profile: Pick<PlatformProfile, "actions" | "accountNoun"> & Partial<Pick<PlatformProfile, "staffApproval">>, name: string = ACCOUNT_ACTION_TOOL_NAME): McpTool {
  const noun = profile.accountNoun.en;
  const ids = profile.actions.map((action) => action.id);
  const settings = ids.length > 0
    ? `setting: ${profile.actions.map((action) => `'${action.id}' (${action.label.en})`).join(", ")}. `
    : "No settings are set up to be changed from here yet. ";
  return {
    name,
    description:
      `Read or change one ${noun}'s settings for a team member; accountId is the ${noun} id. action 'list': current values. ` +
      "action 'request': call it when the team member asks to change one setting; the tool checks that they may approve (linked team members with an allowed role), posts the confirmation question naming the account to the chat for you and returns a confirmationId. " +
      "action 'confirm': when the team member who asked replies yes or no to that question, call confirm; the account and the question come from the open request (confirmationId optional) and the reply itself is checked (only a plain yes applies, no cancels). Never call request again for a yes or no. " +
      settings,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "request", "confirm"] },
        accountId: ACCOUNT_ID_SCHEMA,
        setting: ids.length > 0 ? { type: "string", enum: ids } : { type: "string" },
        value: { type: "boolean" },
        confirmationId: { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" },
      },
      required: ["action", "accountId"],
      additionalProperties: false,
    },
  };
}

export function findAccountTool(profile: Pick<PlatformProfile, "accountNoun">): McpTool {
  const noun = profile.accountNoun.en;
  return {
    name: FIND_ACCOUNT_TOOL_NAME,
    description:
      `Find ${noun}s by (part of) their name or domain, in any language the names are stored in. Returns up to 10 matches with their ids. ` +
      `Search with the distinctive part of the name (for example "Acme", not "the Acme ${noun}"); if nothing matches, try another spelling or the other language. ` +
      `With one match use its id; with several, show them (id and name) and ask which one.`,
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", minLength: 2, maxLength: 80 } },
      required: ["query"],
      additionalProperties: false,
    },
  };
}

export function askDatabaseAdminTool(profile: Pick<PlatformProfile, "accountNoun">): McpTool {
  const noun = profile.accountNoun.en;
  return {
    name: ASK_DATABASE_ADMIN_TOOL_NAME,
    description:
      `Hand a question the account_info questions cannot answer, or one that needs investigation, to the database administrator. accountId: the ${noun} id when the question is about one ${noun}. ` +
      "question: what the team member wants to know, in plain words. Returns a reference to give the team member; the answer is posted in this chat when the administrator finishes.",
    inputSchema: {
      type: "object",
      properties: {
        accountId: ACCOUNT_ID_SCHEMA,
        question: { type: "string", minLength: 3, maxLength: 4000 },
      },
      required: ["question"],
      additionalProperties: false,
    },
  };
}

/**
 * The customer tool for one allowed name (canonical or alias), or null for a
 * name that is not a customer tool. In staff mode account_info and
 * account_action take an accountId and ask_database_admin is offered; in
 * customer mode (client groups, customers' chats) staff-only tools never are.
 */
export function customerToolFor(name: string, profile: PlatformProfile, mode: SupportToolMode = "customer", allowed: readonly string[] = []): McpTool | null {
  const canonical = canonicalCustomerTool(name);
  if (canonical === ACCOUNT_INFO_TOOL_NAME) return mode === "staff" ? { ...staffAccountInfoTool(profile), name } : accountInfoTool(profile, name);
  if (canonical === ACCOUNT_ACTION_TOOL_NAME) return mode === "staff" ? staffAccountActionTool(profile, name) : accountActionTool(profile, name);
  // Plan upgrades are offered only to an agent that may also read the plan options, and only when the company turned plan changes on.
  if (canonical === FILE_CUSTOMER_REQUEST_TOOL_NAME)
    return allowed.includes(PLAN_OPTIONS_TOOL_NAME) && profile.planChanges.enabled ? fileCustomerRequestTool(profile, mode) : FILE_CUSTOMER_REQUEST_TOOL;
  if (canonical === PLAN_OPTIONS_TOOL_NAME) return profile.planChanges.enabled ? planOptionsTool(profile, mode) : null;
  if (canonical === MAIL_STATUS_TOOL_NAME) return profile.mailLookup ? mailStatusTool(profile, mode) : null;
  if (canonical === ASK_DATABASE_ADMIN_TOOL_NAME) return mode === "staff" ? askDatabaseAdminTool(profile) : null;
  if (canonical === FIND_ACCOUNT_TOOL_NAME) return mode === "staff" ? findAccountTool(profile) : null;
  if (canonical === CUSTOMER_DB_QUERY_TOOL_NAME) return mode === "staff" ? customerDbQueryTool(profile) : null;
  if (canonical === CUSTOMER_DB_SCHEMA_TOOL_NAME) return mode === "staff" ? customerDbSchemaTool(profile) : null;
  return null;
}

export function staffAccountInfoTool(profile: Pick<PlatformProfile, "infoTopics" | "accountNoun">): McpTool {
  const base = accountInfoTool(profile, ACCOUNT_INFO_TOOL_NAME);
  return {
    ...base,
    description: `${base.description} Staff variant: pass the ${profile.accountNoun.en} id (accountId).`,
    inputSchema: {
      type: "object",
      properties: { accountId: ACCOUNT_ID_SCHEMA, question: questionSchema(profile) },
      required: ["accountId", "question"],
      additionalProperties: false,
    },
  };
}

export function customerDbQueryTool(profile: Pick<PlatformProfile, "accountNoun">): McpTool {
  return {
    name: CUSTOMER_DB_QUERY_TOOL_NAME,
    description:
      `Run one read-only SELECT (or WITH ... SELECT). scope 'tenant' (default) runs in one ${profile.accountNoun.en}'s own database and needs accountId; ` +
      `scope 'central' runs in the central platform database (plans, subscriptions, domains, and records shared between ${profile.accountNoun.en}s); filter it by the ${profile.accountNoun.en} id yourself. ` +
      "Use ? placeholders with params. At most 50 rows and 5 seconds; personal data is masked; every query is audited. Other databases, server schemas, writes and locks are refused.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["tenant", "central"] },
        accountId: ACCOUNT_ID_SCHEMA,
        sql: { type: "string", maxLength: 5000 },
        params: { type: "array", maxItems: 20, items: { type: ["string", "number", "boolean", "null"] } },
      },
      required: ["sql"],
      additionalProperties: false,
    },
  };
}

export function customerDbSchemaTool(profile: Pick<PlatformProfile, "accountNoun">): McpTool {
  return {
    name: CUSTOMER_DB_SCHEMA_TOOL_NAME,
    description: `List the tables and columns of one ${profile.accountNoun.en}'s database (scope 'tenant', needs accountId) or of the central database (scope 'central').`,
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["tenant", "central"] },
        accountId: ACCOUNT_ID_SCHEMA,
      },
      required: ["scope"],
      additionalProperties: false,
    },
  };
}

/** customer: client groups and customers' chats (the account is the client group's). staff: role-routed team chats. */
export type SupportToolMode = "customer" | "staff";

export interface SupportToolContext {
  /** Absent means customer mode. Set by Paperclip from stored data (role-routing.ts), never from arguments. */
  mode?: SupportToolMode;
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
 * account is the conversation's client group, never a tool argument.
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
  let supportGroup = false;
  if (binding?.resourceId) {
    const [resource] = await db
      .select({ type: chatEndpointResources.type, availability: chatEndpointResources.availability, metadata: chatEndpointResources.metadata })
      .from(chatEndpointResources)
      .where(and(eq(chatEndpointResources.id, binding.resourceId), eq(chatEndpointResources.endpointId, binding.endpointId)));
    clientGroup = clientGroupForResource({ provider: binding.provider }, resource ?? null, binding.isDirectMessage);
    supportGroup = !binding.isDirectMessage && supportGroupMarker(resource ?? null) !== null;
  }
  const adapterConfig = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  // Staff mode only from stored data: the routed agent, the linked member who
  // started the task or the support group marker; never in a client group or a
  // task an unlinked person wrote to.
  const mode: SupportToolMode = binding && chatConversationMode({
    endpoint: { provider: binding.provider, assignedAgentId: binding.assignedAgentId, setup: binding.setup },
    agentId: run.agentId,
    isDirectMessage: binding.isDirectMessage,
    clientGroup: clientGroup !== null,
    supportGroup,
    lowTrust: isLowTrustSourcedIssue(issue),
    startedByUserId: issue.createdByUserId ?? null,
  }) === "staff" ? "staff" : "customer";
  return {
    mode,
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
