import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { externalDatabaseConnections } from "./external_database_connections.js";

/**
 * Which of the company's external databases the customer tools (academy_info)
 * read. No row means unset: customer tools answer "unknown".
 */
export const companyAcademyDataSources = pgTable("company_academy_data_sources", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  databaseId: uuid("database_id").notNull().references(() => externalDatabaseConnections.id, { onDelete: "restrict" }),
  updatedByUserId: text("updated_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
