import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { assertCompanyAccess } from "./authz.js";
import { answerInfoTopic, infoTopicById, unknownTopicAnswer } from "../services/customer-platform/account-info.js";
import type { DatabaseConnectionService } from "../services/customer-platform/connections.js";
import { CustomerRequestError, type customerRequestService } from "../services/customer-platform/customer-requests.js";
import { CustomerDbQueryError, normalizeAccountId, customerDbToolErrorMessage, type CustomerDbQueryService } from "../services/customer-platform/queries.js";
import { accountActionErrorMessage, type AccountActionService } from "../services/customer-platform/account-actions.js";
import { resolvePlatformProfile, type PlatformApiConnectionService, type PlatformProfile } from "../services/customer-platform/platform-api.js";
import {
  ACCOUNT_ACTION_TOOL_NAME,
  ACCOUNT_INFO_TOOL_NAME,
  ASK_DATABASE_ADMIN_TOOL_NAME,
  FIND_ACCOUNT_TOOL_NAME,
  PLAN_OPTIONS_TOOL_NAME,
  MAIL_STATUS_TOOL_NAME,
  CUSTOMER_DB_QUERY_TOOL_NAME,
  CUSTOMER_DB_SCHEMA_TOOL_NAME,
  CUSTOMER_TOOL_NAMES,
  canonicalCustomerTool,
  canonicalStaffTool,
  customerDbQueryTool,
  customerDbSchemaTool,
  customerToolFor,
  staffAccountInfoTool,
  supportToolContext,
  wakeCommentSender,
  type McpTool,
  type SupportToolContext,
} from "../services/customer-platform/support-tools.js";
import { likeSearchTerm, searchParams } from "../services/customer-platform/configured-sql.js";
import { isLowTrustSourcedIssue } from "../services/low-trust-runtime-containment.js";
import { planApi, type PlanOptions } from "../services/customer-platform/plan-api.js";
import { mailStatusAnswer } from "../services/customer-platform/mail-status.js";

export const CUSTOMER_TOOLS_MCP_PATH = "/mcp/customer-tools";
export const DATABASE_TOOLS_MCP_PATH = "/mcp/database-tools";

type ToolResult = Record<string, unknown>;

function jsonRpc(req: Request, res: Response, handlers: {
  serverName: string;
  list: () => Promise<readonly { name: string }[]>;
  /** Canonical name of a tool name (old names map to the new ones); null when it is no tool of this server. */
  canonical: (name: string) => string | null;
  call: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
  errorMessage: (error: unknown) => string;
}) {
  const { id = null, method, params } = req.body ?? {};
  const send = (result: unknown) => res.json({ jsonrpc: "2.0", id, result });
  return (async () => {
    if (method === "initialize")
      return send({ protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: handlers.serverName, version: "1" } });
    if (method === "notifications/initialized") return res.status(202).end();
    const tools = await handlers.list();
    if (method === "tools/list") return send({ tools });
    if (method !== "tools/call") return res.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    try {
      const name = typeof params?.name === "string" ? params.name : "";
      // A listed tool, or an old name of a listed tool.
      const canonical = handlers.canonical(name);
      if (!canonical || !tools.some((tool) => handlers.canonical(tool.name) === canonical)) throw forbidden("Tool is unavailable");
      const args = params?.arguments && typeof params.arguments === "object" ? (params.arguments as Record<string, unknown>) : {};
      const result = await handlers.call(canonical, args);
      return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
    } catch (error) {
      return send({ isError: true, content: [{ type: "text", text: handlers.errorMessage(error) }] });
    }
  })();
}

function topicOf(profile: PlatformProfile, value: unknown) {
  const topic = infoTopicById(profile, value);
  if (topic) return topic;
  const ids = profile.infoTopics.map((item) => `'${item.id}'`);
  throw new CustomerDbQueryError("question_invalid", ids.length > 0 ? `question must be one of ${ids.join(", ")}.` : "No questions are set up yet.");
}

/**
 * Customer tools are granted per agent (restrictedTools.allow) and act only
 * for the conversation's own account. Each allowed name is listed as is, so
 * an agent still allowed an old name (academy_info, academy_action) sees it
 * under that name; descriptions and enums come from the company's profile.
 */
export function customerToolsFor(context: SupportToolContext, profile: PlatformProfile = resolvePlatformProfile(null)): McpTool[] {
  const tools: McpTool[] = [];
  const seen = new Set<string>();
  // Staff mode is set by Paperclip from stored data; anything else is customer mode.
  const mode = context.mode === "staff" ? "staff" : "customer";
  for (const name of context.allowedTools) {
    if (!CUSTOMER_TOOL_NAMES.includes(name) || seen.has(name)) continue;
    const tool = customerToolFor(name, profile, mode, context.allowedTools);
    if (tool) {
      tools.push(tool);
      seen.add(name);
    }
  }
  return tools;
}

/** The plan_options answer: the current plan and every priced option, flat, for the agent to present. */
export function planOptionsAnswer(plan: PlanOptions): Record<string, unknown> {
  return {
    status: "ok",
    accountId: plan.accountId,
    accountName: plan.accountName,
    currency: plan.currency,
    current: plan.current,
    options: plan.options.flatMap((option) => option.pricePeriods.map((price) => ({
      packageId: option.packageId,
      title: option.title,
      pricePeriod: price.pricePeriod,
      mode: price.mode,
      amount: price.amount,
      vat: price.vat,
      total: price.total,
      start: price.start,
      end: price.end,
    }))),
    note: plan.options.length === 0
      ? "There are no plans to upgrade or renew to from here; offer to pass the question to the team."
      : "total is what they pay, VAT included. Nothing has changed; file kind 'plan_upgrade' with the chosen packageId and pricePeriod once they agree.",
  };
}

/** Add the optional `database` argument (by name) when the agent may query more than one database. */
function withDatabaseArgument(tool: McpTool, databaseNames: readonly string[]): McpTool {
  if (databaseNames.length < 2) return tool;
  return {
    ...tool,
    description: `${tool.description} You may query these databases: ${databaseNames.join(", ")}; pass database to choose one.`,
    inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, database: { type: "string", enum: [...databaseNames] } } },
  };
}

/**
 * Staff database tools: only for agents an admin allowed on at least one
 * ready database, never for a restricted agent, and never in a
 * customer-sourced (low-trust) task. With more than one allowed database the
 * tools take an optional `database` name. Old names (osarh_db_query,
 * osarh_db_schema, academy_info) are accepted in calls.
 */
export function staffDatabaseToolsFor(context: SupportToolContext, allowedDatabaseNames: readonly string[], profile: PlatformProfile = resolvePlatformProfile(null)): McpTool[] {
  if (context.restricted || allowedDatabaseNames.length === 0) return [];
  if (isLowTrustSourcedIssue(context.issue)) return [];
  return [customerDbQueryTool(profile), customerDbSchemaTool(profile), staffAccountInfoTool(profile)].map((tool) => withDatabaseArgument(tool, allowedDatabaseNames));
}

/** The staff variant's account id: accountId, or the old academyId argument. */
function staffAccountId(args: Record<string, unknown>): string {
  return normalizeAccountId(args.accountId ?? args.academyId);
}

/** One read-only staff query: scope "central" (no account) or "tenant" (the named account's database). */
async function runStaffQuery(queries: CustomerDbQueryService, input: {
  companyId: string; databaseId: string; actor: { agentId: string; runId: string; issueId: string }; args: Record<string, unknown>; tool: string;
}) {
  const scope = input.args.scope === "central" ? "central" : "tenant";
  const params = Array.isArray(input.args.params) ? (input.args.params as Array<string | number | boolean | null>) : [];
  const answer = await queries.run({
    companyId: input.companyId, databaseId: input.databaseId, actor: input.actor,
    accountId: scope === "tenant" ? staffAccountId(input.args) : null, scope,
    sql: String(input.args.sql ?? ""), params, tool: input.tool,
  });
  return { ...answer } as ToolResult;
}

async function staffSchema(queries: CustomerDbQueryService, input: {
  companyId: string; databaseId: string; actor: { agentId: string; runId: string; issueId: string }; args: Record<string, unknown>;
}) {
  const scope = input.args.scope === "central" ? "central" : "tenant";
  return { ...(await queries.schema({ companyId: input.companyId, databaseId: input.databaseId, actor: input.actor, scope, accountId: scope === "tenant" ? staffAccountId(input.args) : null })) } as ToolResult;
}

export function supportToolRoutes(db: Db, options: {
  connections: Pick<DatabaseConnectionService, "academyDataSourceId" | "staffDatabases" | "resolveStaffDatabase">;
  queries: CustomerDbQueryService;
  customerRequests: ReturnType<typeof customerRequestService>;
  /** Absent: account_action answers that it is not available on this instance. */
  accountActions?: Pick<AccountActionService, "run"> | null;
  /** The company's platform profile (noun, actions, info topics) and signed client; absent means generic defaults. */
  platformApi?: Pick<PlatformApiConnectionService, "profile"> & Partial<Pick<PlatformApiConnectionService, "client">> | null;
}) {
  const router = Router();
  const { connections, queries, customerRequests, accountActions, platformApi } = options;
  const profileOf = async (companyId: string) => (platformApi ? platformApi.profile(companyId) : resolvePlatformProfile(null));

  router.post("/mcp/customer-tools", async (req, res) => {
    const context = await supportToolContext(db, req.actor);
    assertCompanyAccess(req, context.companyId);
    const actor = { agentId: context.agentId, runId: context.runId, issueId: context.issue.id };
    const profile = await profileOf(context.companyId);
    const noun = profile.accountNoun.en;
    await jsonRpc(req, res, {
      serverName: "paperclip-customer-tools",
      list: async () => customerToolsFor(context, profile),
      canonical: canonicalCustomerTool,
      errorMessage: (error) =>
        error instanceof CustomerRequestError ? error.message : accountActionErrorMessage(error) ?? customerDbToolErrorMessage(error),
      call: async (name, args) => {
        const staffMode = context.mode === "staff";
        if (name === ACCOUNT_INFO_TOOL_NAME && staffMode) {
          // Staff mode: any account the team member names, the configured topics only (no free SQL).
          const accountId = staffAccountId(args);
          const topic = topicOf(profile, args.question);
          const databaseId = await connections.academyDataSourceId(context.companyId);
          if (!databaseId) return unknownTopicAnswer(topic.id, accountId);
          return { ...(await answerInfoTopic(queries, { companyId: context.companyId, databaseId, actor, accountId, topic, tool: "staff_mode_account_info" })) };
        }
        if (name === FIND_ACCOUNT_TOOL_NAME) {
          // Listed only in staff mode; checked again here. Central database, the company's own lookup only.
          if (!staffMode) throw forbidden("Tool is unavailable");
          if (!profile.accountLookupSql) return { status: "not_set_up", message: `Finding a ${noun} by name is not set up; ask the team member for the ${noun} id.` };
          const term = likeSearchTerm(args.query);
          if (!term) return { status: "invalid_query", message: "Give 2 to 80 characters of the name or domain." };
          const databaseId = await connections.academyDataSourceId(context.companyId);
          if (!databaseId) return { status: "unavailable", message: `The ${noun} data source is not set up.` };
          const found = await queries.run({
            companyId: context.companyId, databaseId, actor, accountId: null, scope: "central",
            sql: profile.accountLookupSql, params: searchParams(profile.accountLookupSql, term), tool: FIND_ACCOUNT_TOOL_NAME,
          });
          const matches = found.rows.slice(0, 10).map((row) => Object.fromEntries(found.columns.map((column, index) => [column, row[index] ?? null])));
          return { status: "ok", count: matches.length, truncated: found.truncated || found.rows.length > 10, matches };
        }
        if (name === CUSTOMER_DB_QUERY_TOOL_NAME || name === CUSTOMER_DB_SCHEMA_TOOL_NAME) {
          // Listed only in staff mode; checked again here. The company's customer data source, read-only.
          if (!staffMode) throw forbidden("Tool is unavailable");
          const databaseId = await connections.academyDataSourceId(context.companyId);
          if (!databaseId) throw new CustomerDbQueryError("data_source_unavailable", `The ${noun} data source is not set up.`);
          return name === CUSTOMER_DB_QUERY_TOOL_NAME
            ? runStaffQuery(queries, { companyId: context.companyId, databaseId, actor, args, tool: "staff_mode_db_query" })
            : staffSchema(queries, { companyId: context.companyId, databaseId, actor, args });
        }
        if (name === ASK_DATABASE_ADMIN_TOOL_NAME) {
          // Listed only in staff mode; checked again here.
          if (!staffMode) throw forbidden("Tool is unavailable");
          const sender = await wakeCommentSender(db, context);
          const asked = await customerRequests.askDatabaseAdmin(context, args, sender.rows, profile.accountNoun);
          return { reference: asked.reference, message: "Sent to the database administrator. Give the team member the reference and tell them the answer will be posted in this chat." };
        }
        if (name === MAIL_STATUS_TOOL_NAME) {
          // Customer mode: the client group's account only. Staff mode: an optional validated accountId.
          const keys = Object.keys(args);
          if (keys.some((key) => key !== "email" && !(staffMode && key === "accountId")))
            throw new CustomerDbQueryError("invalid_input", staffMode ? "Only email and accountId are accepted." : "Only email is accepted.");
          if (!profile.mailLookup) throw new CustomerDbQueryError("mail_status_unavailable", "Email delivery cannot be checked from here yet; offer to pass the question to the team.");
          const accountId = staffMode
            ? (args.accountId === undefined || args.accountId === null || args.accountId === "" ? null : normalizeAccountId(args.accountId))
            : context.clientGroup ? normalizeAccountId(context.clientGroup.academyId) : null;
          if (!staffMode && !accountId) throw new CustomerDbQueryError("account_not_linked", `No ${noun} is linked to this conversation yet; the team will need to answer.`);
          const databaseId = await connections.academyDataSourceId(context.companyId);
          if (!databaseId) throw new CustomerDbQueryError("data_source_unavailable", `The ${noun} data source is not set up.`);
          return mailStatusAnswer(queries, {
            companyId: context.companyId, databaseId, actor, lookup: profile.mailLookup, email: args.email, accountId, mode: staffMode ? "staff" : "customer",
          });
        }
        if (name === PLAN_OPTIONS_TOOL_NAME) {
          // Customer mode: the client group's account only. Staff mode: the validated accountId.
          const keys = Object.keys(args);
          if (keys.some((key) => !(staffMode && key === "accountId"))) throw new CustomerDbQueryError("invalid_input", staffMode ? "Only accountId is accepted." : "No arguments are accepted.");
          const accountId = staffMode
            ? normalizeAccountId(args.accountId)
            : context.clientGroup ? normalizeAccountId(context.clientGroup.academyId) : null;
          if (!accountId) throw new CustomerDbQueryError("account_not_linked", `No ${noun} is linked to this conversation yet; the team will need to answer.`);
          if (!platformApi?.client) throw new CustomerDbQueryError("plan_options_unavailable", "Plan options cannot be read from here yet; offer to pass the question to the team.");
          return planOptionsAnswer(await planApi(await platformApi.client(context.companyId)).plan(accountId));
        }
        if (name === ACCOUNT_INFO_TOOL_NAME) {
          // Bound by Paperclip from the conversation's client group; never from the arguments.
          if (!context.clientGroup) throw new CustomerDbQueryError("account_not_linked", `No ${noun} is linked to this conversation yet; the team will need to answer.`);
          const accountId = normalizeAccountId(context.clientGroup.academyId);
          const topic = topicOf(profile, args.question);
          // Only the company's customer data source; with none set every answer is "unknown".
          const databaseId = await connections.academyDataSourceId(context.companyId);
          if (!databaseId) return unknownTopicAnswer(topic.id, accountId);
          return { ...(await answerInfoTopic(queries, { companyId: context.companyId, databaseId, actor, accountId, topic, tool: ACCOUNT_INFO_TOOL_NAME })) };
        }
        if (name === ACCOUNT_ACTION_TOOL_NAME) {
          if (!accountActions) throw new CustomerDbQueryError("account_action_unavailable", `${noun.charAt(0).toUpperCase()}${noun.slice(1)} settings cannot be changed from here yet; offer to file a request for the team.`);
          return accountActions.run(context, args);
        }
        const sender = await wakeCommentSender(db, context);
        const filed = await customerRequests.file(context, args, sender.rows, profile.accountNoun);
        if (filed.plan) {
          const { quote } = filed.plan;
          return {
            reference: filed.reference,
            kind: "plan_upgrade",
            plan: { title: quote.target.title, pricePeriod: filed.plan.pricePeriod, mode: quote.mode, total: quote.total, currency: quote.currency },
            message: "Filed for the team. Share the reference and tell them the team will send a payment link or confirm the change in this chat. The plan has NOT changed yet: never say it is active or promise when.",
          };
        }
        return { reference: filed.reference, kind: args.kind, message: "Filed for the team. Share the reference with the customer and tell them they will get an update in this chat when it is finished. Never promise that someone will call or contact them." };
      },
    });
  });

  router.post("/mcp/database-tools", async (req, res) => {
    const context = await supportToolContext(db, req.actor);
    assertCompanyAccess(req, context.companyId);
    const actor = { agentId: context.agentId, runId: context.runId, issueId: context.issue.id };
    const allowed = context.restricted ? [] : await connections.staffDatabases(context.companyId, context.agentId);
    const profile = await profileOf(context.companyId);
    await jsonRpc(req, res, {
      serverName: "paperclip-database-tools",
      list: async () => staffDatabaseToolsFor(context, allowed.map((database) => database.name), profile),
      canonical: canonicalStaffTool,
      errorMessage: customerDbToolErrorMessage,
      call: async (name, args) => {
        // The named database, or the only one this agent may query; any other is refused.
        const { id: databaseId } = await connections.resolveStaffDatabase(context.companyId, context.agentId, args.database);
        if (name === ACCOUNT_INFO_TOOL_NAME)
          return { ...(await answerInfoTopic(queries, { companyId: context.companyId, databaseId, actor, accountId: staffAccountId(args), topic: topicOf(profile, args.question), tool: "staff_account_info" })) };
        if (name === CUSTOMER_DB_SCHEMA_TOOL_NAME) return staffSchema(queries, { companyId: context.companyId, databaseId, actor, args });
        return runStaffQuery(queries, { companyId: context.companyId, databaseId, actor, args, tool: "customer_db_query" });
      },
    });
  });

  return router;
}
