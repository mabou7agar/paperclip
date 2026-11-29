import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

/** Non-secret connection settings. The SSH private key and database password are company secrets. */
export interface ExternalDatabaseConnectionConfig {
  ssh: { host: string; port: number; username: string };
  mysql: { host: string; port: number; user: string };
  centralDatabase: string;
  tenantDatabasePattern: string;
  statementTimeoutMs: number;
  maxRows: number;
}

/**
 * A company's read-only connection to an external database (today: OSARH's
 * MySQL behind an SSH jump host). Secrets are referenced, never stored here;
 * the jump host key is pinned on the first successful test an admin confirms.
 */
export const externalDatabaseConnections = pgTable(
  "external_database_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("osarh_mysql"),
    name: text("name").notNull(),
    config: jsonb("config").$type<ExternalDatabaseConnectionConfig>().notNull(),
    sshPrivateKeySecretId: uuid("ssh_private_key_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    mysqlPasswordSecretId: uuid("mysql_password_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    sshPublicKey: text("ssh_public_key"),
    sshHostKeyFingerprint: text("ssh_host_key_fingerprint"),
    sshHostKeyPinnedAt: timestamp("ssh_host_key_pinned_at", { withTimezone: true }),
    sshHostKeyPinnedByUserId: text("ssh_host_key_pinned_by_user_id"),
    observedHostKeyFingerprint: text("observed_host_key_fingerprint"),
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
    uniqueIndex("external_database_connections_company_provider_uq").on(table.companyId, table.provider),
    index("external_database_connections_company_idx").on(table.companyId),
    check("external_database_connections_provider_check", sql`${table.provider} in ('osarh_mysql')`),
    check("external_database_connections_status_check", sql`${table.status} in ('draft', 'ready', 'error')`),
  ],
);
