import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

/**
 * The company's connection to the OSARH platform API (server to server): the
 * base URL, the platform service token and the request signing secret. Both
 * secrets live in the encrypted company secret store and are never returned. testAcademyId is the academy the
 * Test button reads. No row means unset: academy actions are unavailable.
 */
export const companyOsarhApiConnections = pgTable("company_osarh_api_connections", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  baseUrl: text("base_url").notNull(),
  tokenSecretId: uuid("token_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
  /** HMAC signing secret for X-Osarh-Signature (a company secret, never returned). */
  signingSecretId: uuid("signing_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
  /** Country of the academies' national-form phone numbers (owner verification); null means 966. */
  defaultCountryCode: text("default_country_code"),
  testAcademyId: text("test_academy_id"),
  lastTestAt: timestamp("last_test_at", { withTimezone: true }),
  lastTestStatus: text("last_test_status"),
  lastTestMessage: text("last_test_message"),
  updatedByUserId: text("updated_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
