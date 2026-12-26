import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * One browser or installed app that a person turned notifications on for.
 * Instance-wide by user (see rules/company-scope-exceptions.mdc): it grants no
 * access, and company access is resolved again for every notification. No auth
 * foreign key: local_trusted uses the synthetic local-board principal.
 */
export const webPushSubscriptions = pgTable("web_push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  /** Push service URL. Anyone holding it and the keys can reach the device: never log or return it. */
  endpoint: text("endpoint").notNull(),
  p256dhKey: text("p256dh_key").notNull(),
  authKey: text("auth_key").notNull(),
  deviceLabel: text("device_label").notNull(),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  endpointUq: uniqueIndex("web_push_subscriptions_endpoint_uq").on(table.endpoint),
  userIdx: index("web_push_subscriptions_user_idx").on(table.userId),
}));

/**
 * Outbox: one row per waiting card and device. The unique index is what makes
 * a card reach a device once. No message text is stored; it is built at send
 * time from the card as it is then.
 */
export const webPushDeliveries = pgTable("web_push_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  subscriptionId: uuid("subscription_id").notNull().references(() => webPushSubscriptions.id, { onDelete: "cascade" }),
  sourceKind: text("source_kind").$type<"issue_thread_interaction" | "approval">().notNull(),
  sourceId: uuid("source_id").notNull(),
  status: text("status").$type<"pending" | "sending" | "sent" | "skipped" | "failed">().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  /** When to try next; while `sending`, when another worker may take over. */
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  /** A fixed reason code, never provider text. */
  lastErrorCode: text("last_error_code"),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  cardDeviceUq: uniqueIndex("web_push_deliveries_card_device_uq").on(table.subscriptionId, table.sourceKind, table.sourceId),
  dueIdx: index("web_push_deliveries_due_idx").on(table.nextAttemptAt)
    .where(sql`${table.status} in ('pending', 'sending')`),
  companyIdx: index("web_push_deliveries_company_idx").on(table.companyId),
}));
