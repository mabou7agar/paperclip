import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { assertCompanyAccess } from "./authz.js";
import { answerAcademyQuestion, unknownAcademyAnswer, ACADEMY_INFO_QUESTIONS, type AcademyInfoQuestion } from "../services/osarh-db/academy-info.js";
import type { DatabaseConnectionService } from "../services/osarh-db/connections.js";
import { CustomerRequestError, type customerRequestService } from "../services/osarh-db/customer-requests.js";
import { OsarhQueryError, normalizeAcademyId, osarhToolErrorMessage, type OsarhQueryService } from "../services/osarh-db/queries.js";
import { academyActionErrorMessage, type AcademyActionService } from "../services/osarh-db/academy-actions.js";
import {
  ACADEMY_ACTION_TOOL,
  ACADEMY_INFO_TOOL,
  CUSTOMER_TOOL_NAMES,
  FILE_CUSTOMER_REQUEST_TOOL,
  OSARH_DB_QUERY_TOOL,
  OSARH_DB_SCHEMA_TOOL,
  STAFF_ACADEMY_INFO_TOOL,
  supportToolContext,
  wakeCommentSender,
  type SupportToolContext,
} from "../services/osarh-db/support-tools.js";
import { isLowTrustSourcedIssue } from "../services/low-trust-runtime-containment.js";

export const CUSTOMER_TOOLS_MCP_PATH = "/mcp/customer-tools";
export const DATABASE_TOOLS_MCP_PATH = "/mcp/database-tools";

type ToolResult = Record<string, unknown>;

function jsonRpc(req: Request, res: Response, handlers: {
  serverName: string;
  list: () => Promise<readonly { name: string }[]>;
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
      if (!tools.some((tool) => tool.name === name)) throw forbidden("Tool is unavailable");
      const args = params?.arguments && typeof params.arguments === "object" ? (params.arguments as Record<string, unknown>) : {};
      const result = await handlers.call(name, args);
      return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
    } catch (error) {
      return send({ isError: true, content: [{ type: "text", text: handlers.errorMessage(error) }] });
    }
  })();
}

function question(value: unknown): AcademyInfoQuestion {
  if (typeof value === "string" && (ACADEMY_INFO_QUESTIONS as readonly string[]).includes(value)) return value as AcademyInfoQuestion;
  throw new OsarhQueryError("question_invalid", "question must be 'features', 'subscription' or 'status'.");
}

/** Customer tools are granted per agent (restrictedTools.allow) and act only for the conversation's own academy. */
export function customerToolsFor(context: SupportToolContext) {
  const allowed = new Set(context.allowedTools);
  return [ACADEMY_INFO_TOOL, FILE_CUSTOMER_REQUEST_TOOL, ACADEMY_ACTION_TOOL].filter((tool) => allowed.has(tool.name) && (CUSTOMER_TOOL_NAMES as readonly string[]).includes(tool.name));
}

/** Add the optional `database` argument (by name) when the agent may query more than one database. */
function withDatabaseArgument<T extends { inputSchema: { properties: Record<string, unknown> } }>(tool: T, databaseNames: readonly string[]): T {
  if (databaseNames.length < 2) return tool;
  return {
    ...tool,
    description: `${(tool as unknown as { description: string }).description} You may query these databases: ${databaseNames.join(", ")}; pass database to choose one.`,
    inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, database: { type: "string", enum: [...databaseNames] } } },
  };
}

/**
 * Staff database tools: only for agents an admin allowed on at least one
 * ready database, never for a restricted agent, and never in a
 * customer-sourced (low-trust) task. With more than one allowed database the
 * tools take an optional `database` name.
 */
export function staffDatabaseToolsFor(context: SupportToolContext, allowedDatabaseNames: readonly string[]) {
  if (context.restricted || allowedDatabaseNames.length === 0) return [];
  if (isLowTrustSourcedIssue(context.issue)) return [];
  return [OSARH_DB_QUERY_TOOL, OSARH_DB_SCHEMA_TOOL, STAFF_ACADEMY_INFO_TOOL].map((tool) => withDatabaseArgument(tool, allowedDatabaseNames));
}

export function supportToolRoutes(db: Db, options: {
  connections: Pick<DatabaseConnectionService, "academyDataSourceId" | "staffDatabases" | "resolveStaffDatabase">;
  queries: OsarhQueryService;
  customerRequests: ReturnType<typeof customerRequestService>;
  /** Absent: academy_action answers that it is not available on this instance. */
  academyActions?: Pick<AcademyActionService, "run"> | null;
}) {
  const router = Router();
  const { connections, queries, customerRequests, academyActions } = options;

  router.post("/mcp/customer-tools", async (req, res) => {
    const context = await supportToolContext(db, req.actor);
    assertCompanyAccess(req, context.companyId);
    const actor = { agentId: context.agentId, runId: context.runId, issueId: context.issue.id };
    await jsonRpc(req, res, {
      serverName: "paperclip-customer-tools",
      list: async () => customerToolsFor(context),
      errorMessage: (error) =>
        error instanceof CustomerRequestError ? error.message : academyActionErrorMessage(error) ?? osarhToolErrorMessage(error),
      call: async (name, args) => {
        if (name === "academy_info") {
          // Bound by Paperclip from the conversation's client group; never from the arguments.
          if (!context.clientGroup) throw new OsarhQueryError("academy_not_linked", "No academy is linked to this conversation yet; the team will need to answer.");
          const academyId = normalizeAcademyId(context.clientGroup.academyId);
          const asked = question(args.question);
          // Only the company's academy data source; with none set every answer is "unknown".
          const databaseId = await connections.academyDataSourceId(context.companyId);
          if (!databaseId) return unknownAcademyAnswer(asked, academyId);
          return answerAcademyQuestion(queries, { companyId: context.companyId, databaseId, actor, academyId, question: asked, tool: "academy_info" });
        }
        if (name === "academy_action") {
          if (!academyActions) throw new OsarhQueryError("academy_action_unavailable", "Academy settings cannot be changed from here yet; offer to file a request for the team.");
          return academyActions.run(context, args);
        }
        const sender = await wakeCommentSender(db, context);
        const filed = await customerRequests.file(context, args, sender.rows);
        return { reference: filed.reference, kind: args.kind, message: "Filed for the team. Share the reference with the customer." };
      },
    });
  });

  router.post("/mcp/database-tools", async (req, res) => {
    const context = await supportToolContext(db, req.actor);
    assertCompanyAccess(req, context.companyId);
    const actor = { agentId: context.agentId, runId: context.runId, issueId: context.issue.id };
    const allowed = context.restricted ? [] : await connections.staffDatabases(context.companyId, context.agentId);
    await jsonRpc(req, res, {
      serverName: "paperclip-database-tools",
      list: async () => staffDatabaseToolsFor(context, allowed.map((database) => database.name)),
      errorMessage: osarhToolErrorMessage,
      call: async (name, args) => {
        // The named database, or the only one this agent may query; any other is refused.
        const { id: databaseId } = await connections.resolveStaffDatabase(context.companyId, context.agentId, args.database);
        if (name === "academy_info")
          return answerAcademyQuestion(queries, { companyId: context.companyId, databaseId, actor, academyId: normalizeAcademyId(args.academyId), question: question(args.question), tool: "osarh_academy_info" });
        if (name === "osarh_db_schema") {
          const scope = args.scope === "central" ? "central" : "tenant";
          return { ...(await queries.schema({ companyId: context.companyId, databaseId, actor, scope, academyId: scope === "tenant" ? normalizeAcademyId(args.academyId) : null })) } as ToolResult;
        }
        const params = Array.isArray(args.params) ? (args.params as Array<string | number | boolean | null>) : [];
        const answer = await queries.run({
          companyId: context.companyId, databaseId, actor, academyId: normalizeAcademyId(args.academyId), scope: "tenant",
          sql: String(args.sql ?? ""), params, tool: "osarh_db_query",
        });
        return { ...answer } as ToolResult;
      },
    });
  });

  return router;
}
