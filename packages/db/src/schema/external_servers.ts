import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

/**
 * An SSH server a company reaches its external databases through. The private
 * key is a company secret (never stored here). The server's host key is
 * pinned by an admin after a test shows it; a different key later fails
 * closed. A server may itself be reached through one other server (one jump).
 */
export const externalServers = pgTable(
  "external_servers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull().default(22),
    username: text("username").notNull(),
    privateKeySecretId: uuid("private_key_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    publicKey: text("public_key"),
    hostKeyFingerprint: text("host_key_fingerprint"),
    hostKeyPinnedAt: timestamp("host_key_pinned_at", { withTimezone: true }),
    hostKeyPinnedByUserId: text("host_key_pinned_by_user_id"),
    observedHostKeyFingerprint: text("observed_host_key_fingerprint"),
    viaServerId: uuid("via_server_id").references((): AnyPgColumn => externalServers.id, { onDelete: "restrict" }),
    notes: text("notes"),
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
    uniqueIndex("external_servers_company_name_uq").on(table.companyId, table.name),
    index("external_servers_company_idx").on(table.companyId),
    index("external_servers_via_server_idx").on(table.viaServerId),
    check("external_servers_status_check", sql`${table.status} in ('draft', 'ready', 'error')`),
    check("external_servers_via_not_self_check", sql`${table.viaServerId} is null or ${table.viaServerId} <> ${table.id}`),
  ],
);
