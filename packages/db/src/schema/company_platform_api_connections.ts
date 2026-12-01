import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

/** Text a customer may see, in English and Arabic. */
export interface PlatformLocalizedText {
  en: string;
  ar: string;
}

/** One setting an account owner may change from chat. */
export interface PlatformActionDefinition {
  id: string;
  label: PlatformLocalizedText;
  /** Extra sentence added to the confirmation question when turning it on or off. */
  warnings?: { on?: PlatformLocalizedText; off?: PlatformLocalizedText };
}

/** One read-only query of an info topic; at most one `?`, bound to the account id. */
export interface PlatformInfoTopicQuery {
  name: string;
  scope: "central" | "tenant";
  sql: string;
}

/** A fixed question the customer tools may answer about the conversation's account. */
export interface PlatformInfoTopic {
  id: string;
  description: string;
  queries: PlatformInfoTopicQuery[];
}

/**
 * Non-secret, per-company description of the customer platform: how its
 * settings API is addressed and signed, what an account is called, which
 * settings an owner may change, how the owner is looked up and which facts the
 * customer tools may read. Missing keys fall back to generic defaults.
 */
export interface PlatformApiProfile {
  /** Path template with {accountId}, starting with "/" (no query or fragment). */
  settingsPath?: string | null;
  timestampHeader?: string;
  signatureHeader?: string;
  /** Sent as actor.source on a change. */
  actorSource?: string;
  accountNoun?: PlatformLocalizedText;
  actions?: PlatformActionDefinition[];
  /** Read-only SELECT on the central database, one `?` = account id; returns id, phone, active, verified. */
  ownerLookupSql?: string | null;
  infoTopics?: PlatformInfoTopic[];
  /** Read-only SELECT on the central database to find accounts by name or domain; every `?` is the search text (%text%). Staff mode only. */
  accountLookupSql?: string | null;
  /** Linked Paperclip staff with one of these company roles may approve changes too (off by default). */
  staffApproval?: PlatformStaffApproval;
  /** Plan upgrades from chat (plan options, payment links, forced upgrades); off by default. */
  planChanges?: PlatformPlanChanges;
  /** Email delivery lookup (mail_status): central-database SELECTs by address fingerprint; absent means not set up. */
  mailLookup?: { messagesSql: string; blocksSql: string | null } | null;
}

export interface PlatformPlanChanges {
  enabled: boolean;
  /**
   * Path template with {accountId} that the plan endpoints hang off
   * ({base}/plan, {base}/plan-upgrade/...). Null: the settings path's parent.
   */
  basePath?: string | null;
}

export interface PlatformStaffApproval {
  enabled: boolean;
  /** company_memberships.membership_role values, e.g. owner, operator. */
  roles: string[];
}

/**
 * The company's connection to its customer platform's API (server to server):
 * the base URL, the platform service token and the request signing secret.
 * Both secrets live in the encrypted company secret store and are never
 * returned. testAccountId (column test_academy_id) is the account the Test
 * button reads. No row means unset: account actions are unavailable.
 */
export const companyPlatformApiConnections = pgTable("company_platform_api_connections", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  baseUrl: text("base_url").notNull(),
  tokenSecretId: uuid("token_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
  /** HMAC signing secret for the request signature header (a company secret, never returned). */
  signingSecretId: uuid("signing_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
  /** Country of the accounts' national-form phone numbers (owner verification); null means 966. */
  defaultCountryCode: text("default_country_code"),
  testAcademyId: text("test_academy_id"),
  profile: jsonb("profile").$type<PlatformApiProfile>().notNull().default({}),
  lastTestAt: timestamp("last_test_at", { withTimezone: true }),
  lastTestStatus: text("last_test_status"),
  lastTestMessage: text("last_test_message"),
  updatedByUserId: text("updated_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
