import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";
import { externalServers } from "./external_servers.js";

/** Non-secret database settings. The password is a company secret. */
export interface ExternalDatabaseConnectionConfig {
  /** Where the database listens, as seen from the chosen server (or from Paperclip's database service when direct). */
  connection: { host: string; port: number; user: string };
  centralDatabase: string;
  /** Anchored pattern a tenant database name must match; empty means tenant queries are off. */
  tenantDatabasePattern: string;
  /** Read-only SELECT on the central database, one `?` = account id; its `tenant` (or first) column names the tenant database. Empty means tenant queries are off. */
  tenantLookupSql?: string;
  statementTimeoutMs: number;
  maxRows: number;
  /** Staff agents an admin allowed to query this database. */
  staffAgentIds?: string[];
}

/**
 * One of a company's read-only external databases (a customer platform's MySQL),
 * reached through one of the company's servers (`server_id`) or directly.
 * Secrets are referenced, never stored here.
 */
export const externalDatabaseConnections = pgTable(
  "external_database_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("osarh_mysql"),
    engine: text("engine").notNull().default("mysql"),
    name: text("name").notNull(),
    config: jsonb("config").$type<ExternalDatabaseConnectionConfig>().notNull(),
    serverId: uuid("server_id").references(() => externalServers.id, { onDelete: "restrict" }),
    passwordSecretId: uuid("password_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    enabled: boolean("enabled").notNull().default(true),
    status: text("status").notNull().default("draft"),
    revision: integer("revision").notNull().default(1),
    lastTestAt: timestamp("last_test_at", { withTimezone: true }),
    lastTestStatus: text("last_test_status"),
    lastTestMessage: text("last_test_message"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("external_database_connections_company_name_uq").on(table.companyId, table.name),
    index("external_database_connections_company_idx").on(table.companyId),
    index("external_database_connections_server_idx").on(table.serverId),
    check("external_database_connections_provider_check", sql`${table.provider} in ('osarh_mysql')`),
    check("external_database_connections_engine_check", sql`${table.engine} in ('mysql')`),
    check("external_database_connections_status_check", sql`${table.status} in ('draft', 'ready', 'error')`),
  ],
);
