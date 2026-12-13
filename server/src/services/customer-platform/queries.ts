import { createHash } from "node:crypto";
import { and, count, eq } from "drizzle-orm";
import { activityLog, type Db } from "@paperclipai/db";
import { HttpError, unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { maskResult, maskValue } from "./result-masker.js";
import { CustomerDbSidecarError, type CustomerDbCell } from "./sidecar-client.js";
import { SqlGuardError, assertReadOnlyScopedSql, boundedSql, sqlFingerprintText } from "./sql-guard.js";
import type { DatabaseConnectionService } from "./connections.js";

export const CUSTOMER_DB_QUERY_ACTION = "customer_db.query";
export const DEFAULT_QUERIES_PER_RUN = 10;

export interface CustomerDbQueryActor {
  agentId: string;
  runId: string;
  issueId?: string | null;
}

export interface CustomerDbQueryAnswer {
  columns: string[];
  rows: CustomerDbCell[][];
  rowCount: number;
  truncated: boolean;
  maskedColumns: string[];
  durationMs: number;
}

export class CustomerDbQueryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CustomerDbQueryError";
  }
}

const ACCOUNT_ID = /^[1-9]\d{0,9}$/;

/** A customer account id (the platform's numeric id of the account). */
export function normalizeAccountId(value: unknown): string {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!ACCOUNT_ID.test(text)) throw new CustomerDbQueryError("account_invalid", "The account id must be a positive number.");
  return text;
}

export function sqlFingerprint(sql: string): string {
  return createHash("sha256").update(sqlFingerprintText(sql)).digest("hex").slice(0, 16);
}

/** Tenant database name from the tenant lookup's value, or null when it does not match the configured pattern. */
export function tenantDatabaseName(value: unknown, pattern: string): string | null {
  if (typeof value !== "string" || !pattern) return null;
  const name = value.trim();
  return name && new RegExp(pattern).test(name) ? name : null;
}

/** The tenant lookup's answer: its `tenant` column, else its first column, of the first row. */
export function tenantLookupValue(result: { columns: string[]; rows: unknown[][] }): unknown {
  const row = result.rows[0];
  if (!row) return null;
  const index = result.columns.findIndex((column) => column.toLowerCase() === "tenant");
  return row[index >= 0 ? index : 0] ?? null;
}

export const TENANT_NOT_CONFIGURED_MESSAGE = "Tenant databases are not set up for this data source (tenant lookup SQL and tenant database pattern), so this cannot be answered.";

/** The sidecar holds nothing, or not this database: a restart or a push it has not seen yet. */
function isMissingInSidecar(error: unknown): boolean {
  return error instanceof CustomerDbSidecarError && (error.code === "unconfigured" || error.code === "database_unknown");
}

export function customerDbQueryService(db: Db, deps: { connections: DatabaseConnectionService; now?: () => number }) {
  const { connections } = deps;
  const now = deps.now ?? Date.now;
  const tenantCache = new Map<string, { database: string; at: number }>();

  async function queriesInRun(companyId: string, runId: string): Promise<number> {
    const [row] = await db
      .select({ n: count() })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.runId, runId), eq(activityLog.action, CUSTOMER_DB_QUERY_ACTION)));
    return Number(row?.n ?? 0);
  }

  async function audit(input: {
    companyId: string;
    databaseId: string;
    actor: CustomerDbQueryActor;
    tool: string;
    question?: string;
    accountId: string;
    database: string;
    sql: string;
    ok: boolean;
    code?: string;
    rowCount?: number;
    truncated?: boolean;
    durationMs?: number;
  }) {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.actor.agentId,
      agentId: input.actor.agentId,
      runId: input.actor.runId,
      issueId: input.actor.issueId ?? null,
      action: CUSTOMER_DB_QUERY_ACTION,
      entityType: "database_connection",
      entityId: input.databaseId,
      // Never result data, parameters or the SQL text: only what identifies the query.
      details: {
        tool: input.tool,
        ...(input.question ? { question: input.question } : {}),
        accountId: input.accountId,
        database: input.database,
        sqlFingerprint: sqlFingerprint(input.sql),
        ok: input.ok,
        ...(input.code ? { code: input.code } : {}),
        rowCount: input.rowCount ?? 0,
        truncated: input.truncated ?? false,
        durationMs: input.durationMs ?? 0,
      },
    });
  }

  async function execute(companyId: string, databaseId: string, input: { database: string; sql: string; params: Array<string | number | boolean | null>; isOther: (name: string) => boolean }) {
    const connection = await connections.readyDatabase(companyId, databaseId);
    const config = connections.config(connection);
    const checked = assertReadOnlyScopedSql(input.sql, { database: input.database, isOtherDatabase: input.isOther });
    const request = {
      databaseId: connection.id,
      database: input.database,
      sql: boundedSql(checked, config.maxRows),
      params: input.params,
      timeoutMs: config.statementTimeoutMs,
      maxRows: config.maxRows,
    };
    try {
      return { connection, result: await connections.sidecar.query(request) };
    } catch (error) {
      // The sidecar keeps servers and databases in memory only; after its restart push them again once.
      if (isMissingInSidecar(error) && (await connections.repush()))
        return { connection, result: await connections.sidecar.query(request) };
      throw error;
    }
  }

  function otherDatabaseCheck(config: { centralDatabase: string; tenantDatabasePattern: string }) {
    const tenant = config.tenantDatabasePattern ? new RegExp(config.tenantDatabasePattern) : null;
    return (name: string) => name.toLowerCase() === config.centralDatabase.toLowerCase() || Boolean(tenant?.test(name));
  }

  /**
   * Run one guarded, capped, masked and audited query.
   * scope "tenant": the account's own database. scope "central": the central
   * database (fixed questions from Paperclip or the company's settings only).
   */
  async function run(input: {
    companyId: string;
    databaseId: string;
    actor: CustomerDbQueryActor;
    /** Required for tenant scope; a central search (find an account) has none. */
    accountId: string | null;
    scope: "tenant" | "central";
    sql: string;
    params?: Array<string | number | boolean | null>;
    tool: string;
    question?: string;
    maxQueriesPerRun?: number;
    unmaskedColumns?: readonly string[];
  }): Promise<CustomerDbQueryAnswer> {
    if (input.accountId === null && input.scope !== "central") throw new CustomerDbQueryError("account_invalid", "The account id must be a positive number.");
    const accountId = input.accountId === null ? null : normalizeAccountId(input.accountId);
    const connection = await connections.readyDatabase(input.companyId, input.databaseId);
    const config = connections.config(connection);
    const used = await queriesInRun(input.companyId, input.actor.runId);
    if (used >= (input.maxQueriesPerRun ?? DEFAULT_QUERIES_PER_RUN))
      throw new CustomerDbQueryError("query_budget_exhausted", "This run has used its database query budget.");
    const database = input.scope === "central" ? config.centralDatabase : await resolveTenantDatabase(input.companyId, connection.id, input.actor, accountId!);
    const base = { companyId: input.companyId, databaseId: connection.id, actor: input.actor, tool: input.tool, question: input.question, accountId: accountId ?? "search", database, sql: input.sql };
    try {
      const { result } = await execute(input.companyId, connection.id, { database, sql: input.sql, params: input.params ?? [], isOther: otherDatabaseCheck(config) });
      const masked = maskResult(result, input.unmaskedColumns);
      await audit({ ...base, ok: true, rowCount: result.rowCount, truncated: result.truncated, durationMs: result.durationMs });
      return { columns: masked.columns, rows: masked.rows, rowCount: result.rowCount, truncated: result.truncated, maskedColumns: masked.maskedColumns, durationMs: result.durationMs };
    } catch (error) {
      const code = error instanceof SqlGuardError || error instanceof CustomerDbSidecarError || error instanceof CustomerDbQueryError ? error.code : "failed";
      await audit({ ...base, ok: false, code });
      if (error instanceof SqlGuardError) throw new CustomerDbQueryError(error.code, error.message);
      if (error instanceof CustomerDbSidecarError) throw new CustomerDbQueryError(error.code, maskValue(error.message));
      throw error;
    }
  }

  /**
   * account id -> the database's tenant lookup (central, one ? = account id) ->
   * tenant database name (must match the configured pattern). Without a tenant
   * lookup or pattern, tenant-scope queries are refused.
   */
  async function resolveTenantDatabase(companyId: string, databaseId: string, actor: CustomerDbQueryActor, accountIdInput: string): Promise<string> {
    const accountId = normalizeAccountId(accountIdInput);
    const key = `${companyId}:${databaseId}:${accountId}`;
    const cached = tenantCache.get(key);
    if (cached && now() - cached.at < 10 * 60_000) return cached.database;
    const connection = await connections.readyDatabase(companyId, databaseId);
    const config = connections.config(connection);
    const sql = config.tenantLookupSql;
    if (!sql || !config.tenantDatabasePattern) throw new CustomerDbQueryError("tenant_not_configured", TENANT_NOT_CONFIGURED_MESSAGE);
    const base = { companyId, databaseId: connection.id, actor, tool: "tenant_resolution", accountId, database: config.centralDatabase, sql };
    let uuid: unknown = null;
    try {
      const { result } = await execute(companyId, connection.id, { database: config.centralDatabase, sql, params: [Number(accountId)], isOther: otherDatabaseCheck(config) });
      uuid = tenantLookupValue(result);
      await audit({ ...base, ok: true, rowCount: result.rowCount, durationMs: result.durationMs });
    } catch (error) {
      await audit({ ...base, ok: false, code: error instanceof CustomerDbSidecarError || error instanceof SqlGuardError ? error.code : "failed" });
      throw error instanceof CustomerDbSidecarError ? new CustomerDbQueryError(error.code, maskValue(error.message)) : error;
    }
    const database = tenantDatabaseName(uuid, config.tenantDatabasePattern);
    if (!database) throw new CustomerDbQueryError("account_not_found", "No active account with that id, or its database name is not recognised.");
    tenantCache.set(key, { database, at: now() });
    return database;
  }

  async function schema(input: { companyId: string; databaseId: string; actor: CustomerDbQueryActor; accountId?: string | null; scope: "tenant" | "central" }) {
    const connection = await connections.readyDatabase(input.companyId, input.databaseId);
    const config = connections.config(connection);
    if (input.scope === "tenant" && !input.accountId) throw unprocessable("A tenant schema needs an account id");
    const database = input.scope === "central" ? config.centralDatabase : await resolveTenantDatabase(input.companyId, connection.id, input.actor, input.accountId!);
    try {
      return await connections.sidecar.schema(connection.id, database);
    } catch (error) {
      if (isMissingInSidecar(error) && (await connections.repush()))
        return connections.sidecar.schema(connection.id, database);
      if (error instanceof CustomerDbSidecarError) throw new CustomerDbQueryError(error.code, maskValue(error.message));
      throw error;
    }
  }

  return { run, resolveTenantDatabase, schema, queriesInRun };
}

export type CustomerDbQueryService = ReturnType<typeof customerDbQueryService>;

/** Errors a tool may show the model: our own codes and safe messages only. */
export function customerDbToolErrorMessage(error: unknown): string {
  if (error instanceof CustomerDbQueryError) return error.message;
  if (error instanceof HttpError) return error.message;
  return "The database request failed.";
}
