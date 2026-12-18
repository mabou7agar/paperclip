import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

/**
 * Durable cross-run record of one brokered workspace command (OSA-960 X04).
 * Only runs admitted in broker mode write rows, and broker mode is off unless
 * an operator seals a policy, so legacy runs never touch this table.
 *
 * `state` advances monotonically. Every state other than `not_started` and
 * `torn_down` holds the protected workspace, so at most one active or
 * quarantined operation exists per workspace across runs and replicas.
 */
export const nativeWorkspaceCommandOperations = pgTable(
  "native_workspace_command_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    issueId: uuid("issue_id").notNull(),
    runId: uuid("run_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    recordVersion: integer("record_version").notNull().default(1),
    grantId: text("grant_id").notNull(),
    callKey: text("call_key").notNull(),
    workspaceKey: text("workspace_key").notNull(),
    workspaceGeneration: integer("workspace_generation").notNull(),
    vectorId: text("vector_id").notNull(),
    vectorDigest: text("vector_digest").notNull(),
    policyDigest: text("policy_digest").notNull(),
    state: text("state").notNull(),
    containerId: text("container_id"),
    startTokenId: text("start_token_id"),
    startTokenExpiresAt: timestamp("start_token_expires_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    // Highest authenticated broker-to-control sequence number accepted.
    brokerSequence: integer("broker_sequence").notNull().default(0),
    // Sanitized bounded output and its digest only; never argv or raw streams.
    result: jsonb("result").$type<Record<string, unknown>>(),
    quarantineReason: text("quarantine_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    grantIdx: uniqueIndex("native_workspace_command_operations_grant_idx").on(table.grantId),
    runCallIdx: uniqueIndex("native_workspace_command_operations_run_call_idx").on(table.runId, table.callKey),
    activeWorkspaceIdx: uniqueIndex("native_workspace_command_operations_active_workspace_idx")
      .on(table.companyId, table.workspaceKey)
      .where(sql`${table.state} not in ('not_started', 'torn_down')`),
    companyStateIdx: index("native_workspace_command_operations_company_state_idx").on(table.companyId, table.state),
    runOwnerFk: foreignKey({
      columns: [table.companyId, table.issueId, table.runId],
      foreignColumns: [heartbeatRuns.companyId, heartbeatRuns.nativeIssueId, heartbeatRuns.id],
      name: "native_workspace_command_operations_run_owner_fk",
    }),
    stateCheck: check(
      "native_workspace_command_operations_state_check",
      sql`${table.state} in ('intent', 'published', 'start_authorized', 'started', 'exited', 'stopped', 'collected', 'torn_down', 'not_started', 'unknown', 'quarantined')`,
    ),
    grantIdCheck: check(
      "native_workspace_command_operations_grant_id_check",
      sql`${table.grantId} ~ '^[a-f0-9]{32}$'`,
    ),
  }),
);
