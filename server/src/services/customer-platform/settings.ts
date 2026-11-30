import type { ExternalDatabaseConnectionConfig, externalDatabaseConnections } from "@paperclipai/db";
import { unprocessable } from "../../errors.js";
import { CustomerDbSidecarError } from "./sidecar-client.js";
import { CustomerDbSidecarUnconfiguredError } from "./sidecar-config.js";
import { assertConfiguredSql } from "./configured-sql.js";

/** The stored provider value of every customer database row (kept: existing rows and a check constraint use it). */
export const CUSTOMER_MYSQL_PROVIDER = "osarh_mysql" as const;
export const DATABASE_ENGINES = ["mysql"] as const;
export type DatabaseEngine = (typeof DATABASE_ENGINES)[number];
export const MAX_STATEMENT_TIMEOUT_MS = 5000;
export const MAX_ROWS = 50;
export const MAX_SERVERS_PER_COMPANY = 50;
export const MAX_DATABASES_PER_COMPANY = 100;

export const HOST = /^[A-Za-z0-9.-]{1,253}$/;
export const USER = /^[A-Za-z0-9._@-]{1,64}$/;
export const DB_NAME = /^[A-Za-z0-9_$]{1,64}$/;
export const AGENT_ID = /^[0-9a-f-]{36}$/i;

type DatabaseRow = typeof externalDatabaseConnections.$inferSelect;

/** Normalized settings of a database row (rows written before servers existed kept the host under `mysql`). */
export function databaseConnectionSettings(row: Pick<DatabaseRow, "config">): Required<ExternalDatabaseConnectionConfig> {
  const raw = (row.config ?? {}) as Partial<ExternalDatabaseConnectionConfig> & { mysql?: { host?: string; port?: number; user?: string } };
  const connection = raw.connection ?? raw.mysql ?? { host: "", port: 3306, user: "" };
  return {
    connection: { host: String(connection.host ?? ""), port: Number(connection.port ?? 3306), user: String(connection.user ?? "") },
    centralDatabase: raw.centralDatabase ?? "",
    tenantDatabasePattern: raw.tenantDatabasePattern ?? "",
    tenantLookupSql: raw.tenantLookupSql ?? "",
    statementTimeoutMs: raw.statementTimeoutMs ?? MAX_STATEMENT_TIMEOUT_MS,
    maxRows: raw.maxRows ?? MAX_ROWS,
    staffAgentIds: Array.isArray(raw.staffAgentIds) ? raw.staffAgentIds.filter((id): id is string => typeof id === "string") : [],
  };
}

export interface DatabaseSettingsInput {
  host?: string;
  port?: number;
  user?: string;
  centralDatabase?: string;
  tenantDatabasePattern?: string;
  tenantLookupSql?: string;
  statementTimeoutMs?: number;
  maxRows?: number;
  staffAgentIds?: string[];
}

/** Normalize and check a database's non-secret settings. */
export function normalizeDatabaseSettings(input: DatabaseSettingsInput, current: Required<ExternalDatabaseConnectionConfig> | null): Required<ExternalDatabaseConnectionConfig> {
  const base = current?.connection ?? { host: "", port: 3306, user: "" };
  const config: Required<ExternalDatabaseConnectionConfig> = {
    connection: {
      host: String(input.host ?? base.host ?? "").trim(),
      port: Number(input.port ?? base.port ?? 3306),
      user: String(input.user ?? base.user ?? "").trim(),
    },
    centralDatabase: (input.centralDatabase ?? current?.centralDatabase ?? "").trim(),
    tenantDatabasePattern: (input.tenantDatabasePattern ?? current?.tenantDatabasePattern ?? "").trim(),
    tenantLookupSql: (input.tenantLookupSql ?? current?.tenantLookupSql ?? "").trim(),
    statementTimeoutMs: input.statementTimeoutMs ?? current?.statementTimeoutMs ?? MAX_STATEMENT_TIMEOUT_MS,
    maxRows: input.maxRows ?? current?.maxRows ?? MAX_ROWS,
    staffAgentIds: [...new Set(input.staffAgentIds ?? current?.staffAgentIds ?? [])],
  };
  if (!HOST.test(config.connection.host)) throw unprocessable("Database host is required (as seen from the chosen server)");
  if (!USER.test(config.connection.user)) throw unprocessable("Database user is required");
  if (!Number.isInteger(config.connection.port) || config.connection.port < 1 || config.connection.port > 65535) throw unprocessable("Database port is invalid");
  if (!config.centralDatabase) throw unprocessable("Central database name is required");
  if (!DB_NAME.test(config.centralDatabase)) throw unprocessable("Central database name is invalid");
  // Both tenant settings are optional; without them tenant-scope queries are refused.
  if (config.tenantDatabasePattern) {
    if (!/^\^[\s\S]{1,200}\$/.test(config.tenantDatabasePattern)) throw unprocessable("Tenant database pattern must be an anchored regular expression (^...$)");
    try {
      new RegExp(config.tenantDatabasePattern);
    } catch {
      throw unprocessable("Tenant database pattern is not a valid regular expression");
    }
  }
  if (config.tenantLookupSql) config.tenantLookupSql = assertConfiguredSql(config.tenantLookupSql, { label: "Tenant lookup SQL", placeholders: "one" });
  if (!Number.isInteger(config.statementTimeoutMs) || config.statementTimeoutMs < 500 || config.statementTimeoutMs > MAX_STATEMENT_TIMEOUT_MS)
    throw unprocessable(`Statement timeout must be between 500 and ${MAX_STATEMENT_TIMEOUT_MS} ms`);
  if (!Number.isInteger(config.maxRows) || config.maxRows < 1 || config.maxRows > MAX_ROWS) throw unprocessable(`Row cap must be between 1 and ${MAX_ROWS}`);
  if (config.staffAgentIds.length > 50 || config.staffAgentIds.some((id) => !AGENT_ID.test(id))) throw unprocessable("Staff agents must be agent ids");
  return config;
}

export interface ServerSettingsInput {
  host?: string;
  port?: number;
  username?: string;
}

/** Normalize and check a server's address and user. */
export function normalizeServerSettings(input: ServerSettingsInput, current: { host: string; port: number; username: string } | null) {
  const settings = {
    host: String(input.host ?? current?.host ?? "").trim(),
    port: Number(input.port ?? current?.port ?? 22),
    username: String(input.username ?? current?.username ?? "").trim(),
  };
  if (!HOST.test(settings.host)) throw unprocessable("Server host is required (a host name or IP address)");
  if (!USER.test(settings.username)) throw unprocessable("SSH user is required");
  if (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) throw unprocessable("SSH port is invalid");
  return settings;
}

export function normalizeName(value: string | undefined, current: string | null, fallback: string): string {
  const name = (value ?? current ?? fallback).trim().slice(0, 120);
  if (!name) throw unprocessable("Name is required");
  return name;
}

/** Safe, fixed wording for a failed test or query; never a secret or a raw driver message. */
export function testFailureMessage(error: unknown): { code: string; message: string; serverId?: string } {
  if (error instanceof CustomerDbSidecarUnconfiguredError)
    return { code: "sidecar_unconfigured", message: "The database service is not set up on this instance." };
  if (error instanceof CustomerDbSidecarError) {
    const messages: Record<string, string> = {
      unavailable: "The database service did not answer.",
      unauthorized: "The database service refused Paperclip's signature.",
      host_key_mismatch: "A server's key changed since it was pinned. Check the server, then re-pin its key.",
      host_key_unpinned: "Test the server and confirm its key first.",
      ssh_auth_failed: "The server refused the SSH key. Add the public key to the SSH user's authorized_keys.",
      ssh_timeout: "The server did not answer in time.",
      ssh_unavailable: "Could not reach the server.",
      jump_failed: "The jump server could not reach the server.",
      tunnel_failed: "The server could not reach the database.",
      server_unavailable: "The server is disabled, has no SSH key, or is not set up yet.",
      server_unknown: "The database service does not hold this server yet. Save it with an SSH key and enable it.",
      database_unknown: "The database service does not hold this database yet. Save it with a password and enable it.",
      mysql_access_denied: "The database refused the login.",
      mysql_unavailable: "The database did not answer.",
      database_not_found: "The central database does not exist.",
      config_invalid: "The settings were refused by the database service.",
      unconfigured: "The database service holds no servers or databases yet.",
    };
    return { code: error.code, message: messages[error.code] ?? "The connection test failed.", ...(error.serverId ? { serverId: error.serverId } : {}) };
  }
  return { code: "failed", message: "The connection test failed." };
}
