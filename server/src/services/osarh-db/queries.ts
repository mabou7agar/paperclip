import { createHash } from "node:crypto";
import { and, count, eq } from "drizzle-orm";
import { activityLog, type Db } from "@paperclipai/db";
import { HttpError, unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { maskResult, maskValue } from "./result-masker.js";
import { OsarhDbSidecarError, type OsarhDbCell } from "./sidecar-client.js";
import { SqlGuardError, assertReadOnlyScopedSql, boundedSql, sqlFingerprintText } from "./sql-guard.js";
import type { DatabaseConnectionService } from "./connections.js";

export const OSARH_DB_QUERY_ACTION = "osarh_db.query";
export const DEFAULT_QUERIES_PER_RUN = 10;

export interface OsarhQueryActor {
  agentId: string;
  runId: string;
  issueId?: string | null;
}

export interface OsarhQueryAnswer {
  columns: string[];
  rows: OsarhDbCell[][];
  rowCount: number;
  truncated: boolean;
  maskedColumns: string[];
  durationMs: number;
}

export class OsarhQueryError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "OsarhQueryError";
  }
}

const ACADEMY_ID = /^[1-9]\d{0,9}$/;

export function normalizeAcademyId(value: unknown): string {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!ACADEMY_ID.test(text)) throw new OsarhQueryError("academy_invalid", "The academy id must be a positive number.");
  return text;
}

export function sqlFingerprint(sql: string): string {
  return createHash("sha256").update(sqlFingerprintText(sql)).digest("hex").slice(0, 16);
}

/** Tenant database name from websites.uuid, or null when it does not match the configured pattern. */
export function tenantDatabaseName(uuid: unknown, pattern: string): string | null {
  if (typeof uuid !== "string") return null;
  const name = uuid.trim();
  return name && new RegExp(pattern).test(name) ? name : null;
}

/** The sidecar holds nothing, or not this database: a restart or a push it has not seen yet. */
function isMissingInSidecar(error: unknown): boolean {
  return error instanceof OsarhDbSidecarError && (error.code === "unconfigured" || error.code === "database_unknown");
}

export function osarhQueryService(db: Db, deps: { connections: DatabaseConnectionService; now?: () => number }) {
  const { connections } = deps;
  const now = deps.now ?? Date.now;
  const tenantCache = new Map<string, { database: string; at: number }>();

  async function queriesInRun(companyId: string, runId: string): Promise<number> {
    const [row] = await db
      .select({ n: count() })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.runId, runId), eq(activityLog.action, OSARH_DB_QUERY_ACTION)));
    return Number(row?.n ?? 0);
  }

  async function audit(input: {
    companyId: string;
    databaseId: string;
    actor: OsarhQueryActor;
    tool: string;
    question?: string;
    academyId: string;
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
      action: OSARH_DB_QUERY_ACTION,
      entityType: "database_connection",
      entityId: input.databaseId,
      // Never result data, parameters or the SQL text: only what identifies the query.
      details: {
        tool: input.tool,
        ...(input.question ? { question: input.question } : {}),
        academyId: input.academyId,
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
    const tenant = new RegExp(config.tenantDatabasePattern);
    return (name: string) => name.toLowerCase() === config.centralDatabase.toLowerCase() || tenant.test(name);
  }

  /**
   * Run one guarded, capped, masked and audited query.
   * scope "tenant": the academy's own database. scope "central": the central
   * database (Paperclip-authored fixed questions only).
   */
  async function run(input: {
    companyId: string;
    databaseId: string;
    actor: OsarhQueryActor;
    academyId: string;
    scope: "tenant" | "central";
    sql: string;
    params?: Array<string | number | boolean | null>;
    tool: string;
    question?: string;
    maxQueriesPerRun?: number;
    unmaskedColumns?: readonly string[];
  }): Promise<OsarhQueryAnswer> {
    const academyId = normalizeAcademyId(input.academyId);
    const connection = await connections.readyDatabase(input.companyId, input.databaseId);
    const config = connections.config(connection);
    const used = await queriesInRun(input.companyId, input.actor.runId);
    if (used >= (input.maxQueriesPerRun ?? DEFAULT_QUERIES_PER_RUN))
      throw new OsarhQueryError("query_budget_exhausted", "This run has used its database query budget.");
    const database = input.scope === "central" ? config.centralDatabase : await resolveTenantDatabase(input.companyId, connection.id, input.actor, academyId);
    const base = { companyId: input.companyId, databaseId: connection.id, actor: input.actor, tool: input.tool, question: input.question, academyId, database, sql: input.sql };
    try {
      const { result } = await execute(input.companyId, connection.id, { database, sql: input.sql, params: input.params ?? [], isOther: otherDatabaseCheck(config) });
      const masked = maskResult(result, input.unmaskedColumns);
      await audit({ ...base, ok: true, rowCount: result.rowCount, truncated: result.truncated, durationMs: result.durationMs });
      return { columns: masked.columns, rows: masked.rows, rowCount: result.rowCount, truncated: result.truncated, maskedColumns: masked.maskedColumns, durationMs: result.durationMs };
    } catch (error) {
      const code = error instanceof SqlGuardError || error instanceof OsarhDbSidecarError || error instanceof OsarhQueryError ? error.code : "failed";
      await audit({ ...base, ok: false, code });
      if (error instanceof SqlGuardError) throw new OsarhQueryError(error.code, error.message);
      if (error instanceof OsarhDbSidecarError) throw new OsarhQueryError(error.code, maskValue(error.message));
      throw error;
    }
  }

  /** academy id -> websites.uuid -> tenant database name (must match the configured pattern). */
  async function resolveTenantDatabase(companyId: string, databaseId: string, actor: OsarhQueryActor, academyIdInput: string): Promise<string> {
    const academyId = normalizeAcademyId(academyIdInput);
    const key = `${companyId}:${databaseId}:${academyId}`;
    const cached = tenantCache.get(key);
    if (cached && now() - cached.at < 10 * 60_000) return cached.database;
    const connection = await connections.readyDatabase(companyId, databaseId);
    const config = connections.config(connection);
    const sql = "SELECT uuid FROM websites WHERE id = ? AND deleted_at IS NULL";
    const base = { companyId, databaseId: connection.id, actor, tool: "tenant_resolution", academyId, database: config.centralDatabase, sql };
    let uuid: unknown = null;
    try {
      const { result } = await execute(companyId, connection.id, { database: config.centralDatabase, sql, params: [Number(academyId)], isOther: otherDatabaseCheck(config) });
      uuid = result.rows[0]?.[0] ?? null;
      await audit({ ...base, ok: true, rowCount: result.rowCount, durationMs: result.durationMs });
    } catch (error) {
      await audit({ ...base, ok: false, code: error instanceof OsarhDbSidecarError || error instanceof SqlGuardError ? error.code : "failed" });
      throw error instanceof OsarhDbSidecarError ? new OsarhQueryError(error.code, maskValue(error.message)) : error;
    }
    const database = tenantDatabaseName(uuid, config.tenantDatabasePattern);
    if (!database) throw new OsarhQueryError("academy_not_found", "No active academy with that id, or its database name is not recognised.");
    tenantCache.set(key, { database, at: now() });
    return database;
  }

  async function schema(input: { companyId: string; databaseId: string; actor: OsarhQueryActor; academyId?: string | null; scope: "tenant" | "central" }) {
    const connection = await connections.readyDatabase(input.companyId, input.databaseId);
    const config = connections.config(connection);
    if (input.scope === "tenant" && !input.academyId) throw unprocessable("A tenant schema needs an academy id");
    const database = input.scope === "central" ? config.centralDatabase : await resolveTenantDatabase(input.companyId, connection.id, input.actor, input.academyId!);
    try {
      return await connections.sidecar.schema(connection.id, database);
    } catch (error) {
      if (isMissingInSidecar(error) && (await connections.repush()))
        return connections.sidecar.schema(connection.id, database);
      if (error instanceof OsarhDbSidecarError) throw new OsarhQueryError(error.code, maskValue(error.message));
      throw error;
    }
  }

  return { run, resolveTenantDatabase, schema, queriesInRun };
}

export type OsarhQueryService = ReturnType<typeof osarhQueryService>;

/** Errors a tool may show the model: our own codes and safe messages only. */
export function osarhToolErrorMessage(error: unknown): string {
  if (error instanceof OsarhQueryError) return error.message;
  if (error instanceof HttpError) return error.message;
  return "The database request failed.";
}
