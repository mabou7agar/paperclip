import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyAcademyDataSources, externalDatabaseConnections, externalServers } from "@paperclipai/db";
import { conflict, notFound, unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { CustomerDbSidecarClient } from "./sidecar-client.js";
import { customerDbPushService, type CustomerDbPushService } from "./sidecar-push.js";
import { secretFields, type SecretFields } from "./secret-fields.js";
import {
  DATABASE_ENGINES,
  MAX_DATABASES_PER_COMPANY,
  CUSTOMER_MYSQL_PROVIDER,
  databaseConnectionSettings,
  normalizeDatabaseSettings,
  normalizeName,
  testFailureMessage,
  type DatabaseEngine,
} from "./settings.js";
import { externalServerService } from "./servers.js";

export {
  MAX_ROWS,
  MAX_STATEMENT_TIMEOUT_MS,
  CUSTOMER_MYSQL_PROVIDER,
  normalizeDatabaseSettings,
  testFailureMessage,
} from "./settings.js";

export type DatabaseRow = typeof externalDatabaseConnections.$inferSelect;
type ServerRow = typeof externalServers.$inferSelect;

/** What any API may return about a database. Never a secret value. */
export interface DatabaseConnectionView {
  id: string;
  companyId: string;
  provider: typeof CUSTOMER_MYSQL_PROVIDER;
  engine: DatabaseEngine;
  name: string;
  /** The server it is reached through, or null for directly. */
  serverId: string | null;
  host: string;
  port: number;
  user: string;
  centralDatabase: string;
  tenantDatabasePattern: string;
  tenantLookupSql: string;
  statementTimeoutMs: number;
  maxRows: number;
  staffAgentIds: string[];
  password: { saved: boolean };
  enabled: boolean;
  academyDataSource: boolean;
  status: "draft" | "ready" | "error";
  revision: number;
  lastTest: { at: string | null; status: string | null; message: string | null };
  updatedAt: string;
}

export interface SaveDatabaseConnectionInput {
  name?: string;
  engine?: DatabaseEngine;
  serverId?: string | null;
  host?: string;
  port?: number;
  user?: string;
  centralDatabase?: string;
  tenantDatabasePattern?: string;
  tenantLookupSql?: string;
  statementTimeoutMs?: number;
  maxRows?: number;
  staffAgentIds?: string[];
  enabled?: boolean;
  password?: string;
  removePassword?: boolean;
}

export interface DatabaseTestResult {
  ok: boolean;
  code: string;
  message: string;
  serverVersion: string | null;
  databaseCount: number | null;
  failedServerId: string | null;
}

const SECRET_INPUT_KEYS = ["password", "removePassword"];

export function toDatabaseConnectionView(row: DatabaseRow, extra: { passwordSaved: boolean; academyDataSource: boolean }): DatabaseConnectionView {
  const settings = databaseConnectionSettings(row);
  return {
    id: row.id,
    companyId: row.companyId,
    provider: CUSTOMER_MYSQL_PROVIDER,
    engine: (DATABASE_ENGINES as readonly string[]).includes(row.engine) ? (row.engine as DatabaseEngine) : "mysql",
    name: row.name,
    serverId: row.serverId,
    host: settings.connection.host,
    port: settings.connection.port,
    user: settings.connection.user,
    centralDatabase: settings.centralDatabase,
    tenantDatabasePattern: settings.tenantDatabasePattern,
    tenantLookupSql: settings.tenantLookupSql,
    statementTimeoutMs: settings.statementTimeoutMs,
    maxRows: settings.maxRows,
    staffAgentIds: settings.staffAgentIds,
    password: { saved: extra.passwordSaved },
    enabled: row.enabled,
    academyDataSource: extra.academyDataSource,
    status: row.status as DatabaseConnectionView["status"],
    revision: row.revision,
    lastTest: { at: row.lastTestAt?.toISOString() ?? null, status: row.lastTestStatus, message: row.lastTestMessage },
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Why a server chain cannot carry queries right now, or null when it can: the
 * server and its jump server must be enabled and have a pinned host key.
 */
export function serverChainProblem(serverId: string | null, servers: ReadonlyArray<Pick<ServerRow, "id" | "enabled" | "hostKeyFingerprint" | "viaServerId" | "name">>): string | null {
  if (!serverId) return null;
  const byId = new Map(servers.map((server) => [server.id, server]));
  const server = byId.get(serverId);
  if (!server) return "Its server no longer exists.";
  for (const hop of [server, server.viaServerId ? byId.get(server.viaServerId) ?? null : undefined]) {
    if (hop === undefined) continue;
    if (hop === null) return `${server.name}'s jump server no longer exists.`;
    if (!hop.enabled) return `${hop.name} is disabled.`;
    if (!hop.hostKeyFingerprint) return `${hop.name}'s key is not pinned yet.`;
  }
  return null;
}

/**
 * Ready, enabled databases an admin allowed this staff agent on, whose server
 * chain is enabled and pinned, in a stable order.
 */
export async function readyStaffDatabases(db: Db, companyId: string, agentId: string): Promise<DatabaseRow[]> {
  const list = (await db
    .select()
    .from(externalDatabaseConnections)
    .where(and(eq(externalDatabaseConnections.companyId, companyId), eq(externalDatabaseConnections.enabled, true), eq(externalDatabaseConnections.status, "ready")))
    .orderBy(asc(externalDatabaseConnections.createdAt)))
    .filter((database) => Boolean(database.passwordSecretId) && databaseConnectionSettings(database).staffAgentIds.includes(agentId));
  if (list.length === 0) return [];
  const chain = list.some((database) => database.serverId) ? await db.select().from(externalServers).where(eq(externalServers.companyId, companyId)) : [];
  return list.filter((database) => serverChainProblem(database.serverId, chain) === null);
}

/**
 * The database a staff tool call uses among those the agent is allowed on:
 * the named one, or the only one. A database the agent is not allowed on is
 * refused the same way as one that does not exist.
 */
export function pickStaffDatabase<T extends { name: string }>(allowed: readonly T[], name: unknown): T {
  if (typeof name === "string" && name.trim()) {
    const wanted = name.trim().toLowerCase();
    const match = allowed.find((database) => database.name.toLowerCase() === wanted);
    if (!match) throw unprocessable("You are not allowed to query that database.", { code: "database_not_allowed" });
    return match;
  }
  if (allowed.length === 1) return allowed[0]!;
  if (allowed.length === 0) throw unprocessable("You are not allowed to query any database.", { code: "database_not_allowed" });
  throw unprocessable(`Name the database to use: ${allowed.map((database) => database.name).join(", ")}.`, { code: "database_required" });
}

/**
 * Company settings > Databases (and Servers, through `servers`). Databases
 * are reached through one of the company's servers or directly; the
 * database service (sidecar) holds the full set in memory, pushed after every
 * change. Secrets are company secrets and are never returned.
 */
export function databaseConnectionService(
  db: Db,
  deps: { sidecar?: Pick<CustomerDbSidecarClient, "pushConfig" | "clearConfig" | "testServer" | "testDatabase" | "query" | "schema" | "databases">; secrets?: SecretFields; now?: () => number } = {},
) {
  const sidecar = deps.sidecar ?? new CustomerDbSidecarClient();
  const secrets = deps.secrets ?? secretFields(db);
  const pushService: CustomerDbPushService = customerDbPushService(db, { sidecar, secrets, now: deps.now });
  const servers = externalServerService(db, { secrets, push: pushService, sidecar });

  async function rows(companyId: string): Promise<DatabaseRow[]> {
    return db.select().from(externalDatabaseConnections).where(eq(externalDatabaseConnections.companyId, companyId)).orderBy(asc(externalDatabaseConnections.createdAt));
  }

  async function row(companyId: string, id: string): Promise<DatabaseRow> {
    const [found] = await db
      .select()
      .from(externalDatabaseConnections)
      .where(and(eq(externalDatabaseConnections.companyId, companyId), eq(externalDatabaseConnections.id, id)));
    if (!found) throw notFound("Database not found");
    return found;
  }

  async function academyDataSourceId(companyId: string): Promise<string | null> {
    const [setting] = await db
      .select({ databaseId: companyAcademyDataSources.databaseId })
      .from(companyAcademyDataSources)
      .where(eq(companyAcademyDataSources.companyId, companyId));
    return setting?.databaseId ?? null;
  }

  async function views(companyId: string, list: DatabaseRow[]): Promise<DatabaseConnectionView[]> {
    const [active, sourceId] = await Promise.all([secrets.active(companyId, list.map((database) => database.passwordSecretId)), academyDataSourceId(companyId)]);
    return list.map((database) =>
      toDatabaseConnectionView(database, {
        passwordSaved: Boolean(database.passwordSecretId && active.has(database.passwordSecretId)),
        academyDataSource: database.id === sourceId,
      }),
    );
  }

  async function view(database: DatabaseRow): Promise<DatabaseConnectionView> {
    return (await views(database.companyId, [database]))[0]!;
  }

  async function assertServer(companyId: string, serverId: string | null) {
    if (!serverId) return;
    const [server] = await db.select({ id: externalServers.id }).from(externalServers).where(and(eq(externalServers.companyId, companyId), eq(externalServers.id, serverId)));
    if (!server) throw unprocessable("The server is not one of this company's servers");
  }

  async function bump(id: string, patch: Partial<typeof externalDatabaseConnections.$inferInsert>): Promise<DatabaseRow> {
    const [current] = await db.select({ revision: externalDatabaseConnections.revision }).from(externalDatabaseConnections).where(eq(externalDatabaseConnections.id, id));
    const [updated] = await db
      .update(externalDatabaseConnections)
      .set({ ...patch, revision: (current?.revision ?? 0) + 1, updatedAt: new Date() })
      .where(eq(externalDatabaseConnections.id, id))
      .returning();
    return updated!;
  }

  async function audit(entity: { id: string; companyId: string }, action: string, actorUserId: string | null, details: Record<string, unknown>, entityType = "database_connection") {
    await logActivity(db, {
      companyId: entity.companyId,
      actorType: actorUserId ? "user" : "system",
      actorId: actorUserId ?? "system",
      action,
      entityType,
      entityId: entity.id,
      details: { provider: CUSTOMER_MYSQL_PROVIDER, ...details },
    });
  }

  async function applyPassword(companyId: string, currentId: string | null, input: SaveDatabaseConnectionInput, actorUserId: string | null) {
    if (input.password !== undefined && input.password !== "") {
      if (input.password.length > 512) throw unprocessable("The password is too long");
      return { secretId: await secrets.store(companyId, currentId, "database_password", input.password, actorUserId), changed: ["password:replaced"] };
    }
    if (input.removePassword && currentId) {
      await secrets.remove(currentId);
      return { secretId: null, changed: ["password:removed"] };
    }
    return { secretId: currentId, changed: [] as string[] };
  }

  const settingFields = (input: SaveDatabaseConnectionInput) => Object.keys(input).filter((key) => !SECRET_INPUT_KEYS.includes(key));

  /** The ready database for queries. Its server chain must be enabled and pinned. */
  async function readyDatabase(companyId: string, databaseId: string): Promise<DatabaseRow> {
    const database = await row(companyId, databaseId).catch(() => null);
    const notReady = (detail: string) => unprocessable(`The database is not ready. ${detail}`.trim(), { code: "database_connection_not_ready" });
    if (!database || !database.enabled) throw notReady("");
    if (database.status !== "ready" || !database.passwordSecretId) throw notReady("Test it first.");
    if (database.serverId) {
      const chain = await db.select().from(externalServers).where(eq(externalServers.companyId, companyId));
      const problem = serverChainProblem(database.serverId, chain);
      if (problem) throw notReady(problem);
    }
    return database;
  }

  const staffDatabases = (companyId: string, agentId: string) => readyStaffDatabases(db, companyId, agentId);

  return {
    servers,

    async list(companyId: string): Promise<{ databases: DatabaseConnectionView[]; academyDataSourceId: string | null }> {
      const [list, sourceId] = await Promise.all([rows(companyId), academyDataSourceId(companyId)]);
      return { databases: await views(companyId, list), academyDataSourceId: sourceId };
    },

    async get(companyId: string, id: string): Promise<DatabaseConnectionView> {
      return view(await row(companyId, id));
    },

    async create(companyId: string, input: SaveDatabaseConnectionInput, actorUserId: string | null): Promise<DatabaseConnectionView> {
      const existing = await rows(companyId);
      if (existing.length >= MAX_DATABASES_PER_COMPANY) throw unprocessable(`A company can have at most ${MAX_DATABASES_PER_COMPANY} databases`);
      const config = normalizeDatabaseSettings(input, null);
      const name = normalizeName(input.name, null, "Customer database");
      const serverId = input.serverId ?? null;
      await assertServer(companyId, serverId);
      const password = await applyPassword(companyId, null, input, actorUserId);
      let saved: DatabaseRow;
      try {
        [saved] = (await db
          .insert(externalDatabaseConnections)
          .values({
            companyId,
            provider: CUSTOMER_MYSQL_PROVIDER,
            engine: input.engine ?? "mysql",
            name,
            config,
            serverId,
            passwordSecretId: password.secretId,
            enabled: input.enabled ?? true,
            status: "draft",
            createdByUserId: actorUserId,
          })
          .returning()) as [DatabaseRow];
      } catch (error) {
        await secrets.remove(password.secretId);
        if ((error as { code?: string })?.code === "23505") throw conflict("A database with this name already exists");
        throw error;
      }
      await audit(saved, "database_connection.created", actorUserId, { fields: settingFields(input), secrets: password.changed });
      await pushService.pushAll("database_created");
      return view(saved);
    },

    async update(companyId: string, id: string, input: SaveDatabaseConnectionInput, actorUserId: string | null): Promise<DatabaseConnectionView> {
      const existing = await row(companyId, id);
      const current = databaseConnectionSettings(existing);
      const config = normalizeDatabaseSettings(input, current);
      const name = normalizeName(input.name, existing.name, existing.name);
      const serverId = input.serverId === undefined ? existing.serverId : input.serverId;
      if (serverId !== existing.serverId) await assertServer(companyId, serverId);
      const password = await applyPassword(companyId, existing.passwordSecretId, input, actorUserId);
      // Only a change to where or how it connects needs a new test; naming staff agents does not.
      const { staffAgentIds: _next, ...nextConnection } = config;
      const { staffAgentIds: _current, ...currentConnection } = current;
      const connectionChanged = password.changed.length > 0 || serverId !== existing.serverId || (input.engine ?? existing.engine) !== existing.engine
        || JSON.stringify(nextConnection) !== JSON.stringify(currentConnection);
      let saved: DatabaseRow;
      try {
        saved = await bump(id, {
          name,
          engine: input.engine ?? existing.engine,
          config,
          serverId,
          passwordSecretId: password.secretId,
          enabled: input.enabled ?? existing.enabled,
          status: connectionChanged ? "draft" : existing.status,
        });
      } catch (error) {
        if ((error as { code?: string })?.code === "23505") throw conflict("A database with this name already exists");
        throw error;
      }
      await audit(saved, "database_connection.updated", actorUserId, { fields: settingFields(input), secrets: password.changed });
      await pushService.pushAll("database_updated");
      return view(saved);
    },

    async remove(companyId: string, id: string, actorUserId: string | null): Promise<{ removed: boolean }> {
      const existing = await row(companyId, id);
      if ((await academyDataSourceId(companyId)) === id) throw conflict("This database is the customer data source; choose another source or unset it first");
      await db.delete(externalDatabaseConnections).where(eq(externalDatabaseConnections.id, id));
      await secrets.remove(existing.passwordSecretId);
      await audit(existing, "database_connection.removed", actorUserId, {});
      await pushService.pushAll("database_removed");
      return { removed: true };
    },

    /** Push the current set, connect through the server, SELECT 1 and count the databases it knows. */
    async test(companyId: string, id: string, actorUserId: string | null): Promise<DatabaseTestResult> {
      const existing = await row(companyId, id);
      if (!existing.enabled) throw unprocessable("Enable the database before testing it");
      if (!existing.passwordSecretId || !(await secrets.active(companyId, [existing.passwordSecretId])).has(existing.passwordSecretId))
        throw unprocessable("Save the database password before testing");
      let result: DatabaseTestResult;
      try {
        await pushService.push("database_test");
        const tested = await sidecar.testDatabase(id);
        result = {
          ok: true,
          code: "ok",
          message: tested.databaseCount === null ? "Connected." : `Connected. ${tested.databaseCount} tenant database${tested.databaseCount === 1 ? "" : "s"} found.`,
          serverVersion: tested.serverVersion || null,
          databaseCount: tested.databaseCount,
          failedServerId: null,
        };
      } catch (error) {
        const failure = testFailureMessage(error);
        result = { ok: false, code: failure.code, message: failure.message, serverVersion: null, databaseCount: null, failedServerId: failure.serverId ?? null };
      }
      await db
        .update(externalDatabaseConnections)
        .set({ lastTestAt: new Date(), lastTestStatus: result.code, lastTestMessage: result.message, status: result.ok ? "ready" : "error", updatedAt: new Date() })
        .where(eq(externalDatabaseConnections.id, id));
      await audit(existing, "database_connection.tested", actorUserId, { ok: result.ok, code: result.code, ...(result.databaseCount !== null ? { databaseCount: result.databaseCount } : {}) });
      return result;
    },

    /** Which database the customer tools read; null means they answer "unknown". */
    academyDataSourceId,

    async setAcademyDataSource(companyId: string, databaseId: string | null, actorUserId: string | null): Promise<{ academyDataSourceId: string | null }> {
      const previous = await academyDataSourceId(companyId);
      if (databaseId === null) {
        await db.delete(companyAcademyDataSources).where(eq(companyAcademyDataSources.companyId, companyId));
      } else {
        await row(companyId, databaseId);
        await db
          .insert(companyAcademyDataSources)
          .values({ companyId, databaseId, updatedByUserId: actorUserId })
          .onConflictDoUpdate({ target: companyAcademyDataSources.companyId, set: { databaseId, updatedByUserId: actorUserId, updatedAt: new Date() } });
      }
      await audit({ id: companyId, companyId }, "database_connection.academy_data_source_set", actorUserId, { databaseId, previousDatabaseId: previous }, "company");
      return { academyDataSourceId: databaseId };
    },

    readyDatabase,
    staffDatabases,

    /**
     * The database a staff tool call uses: the named one, or the only one the
     * agent may query. A database the agent is not allowed on is refused the
     * same way as one that does not exist.
     */
    async resolveStaffDatabase(companyId: string, agentId: string, name: unknown): Promise<DatabaseRow> {
      return pickStaffDatabase(await staffDatabases(companyId, agentId), name);
    },

    config(database: DatabaseRow) {
      return databaseConnectionSettings(database);
    },

    /** Push the full set the sidecar should hold (on start, when the sidecar asks, after a change). */
    pushAll: (reason: string) => pushService.pushAll(reason),

    /** Re-push after the sidecar reported it holds nothing or not this database (restart). */
    async repush(): Promise<boolean> {
      return (await pushService.pushAll("repush")) > 0;
    },

    sidecar,
  };
}

export type DatabaseConnectionService = ReturnType<typeof databaseConnectionService>;
