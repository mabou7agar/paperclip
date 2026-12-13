import { z } from "zod";

/** Request bodies of the server and database routes (also used by the OpenAPI document). */
const host = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/);
const user = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._@-]+$/);
const port = z.number().int().min(1).max(65535);
const name = z.string().trim().min(1).max(120);

const serverFields = {
  name: name.optional(),
  host: host.optional(),
  port: port.optional(),
  username: user.optional(),
  viaServerId: z.string().uuid().nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  enabled: z.boolean().optional(),
  privateKey: z.string().max(16_384).optional(),
  generateKey: z.boolean().optional(),
  removePrivateKey: z.boolean().optional(),
};

export const createServerSchema = z.object({ ...serverFields, host, username: user }).strict();
export const updateServerSchema = z.object(serverFields).strict();

const databaseFields = {
  name: name.optional(),
  engine: z.enum(["mysql"]).optional(),
  serverId: z.string().uuid().nullable().optional(),
  host: host.optional(),
  port: port.optional(),
  user: user.optional(),
  centralDatabase: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_$]+$/).optional(),
  /** Empty turns tenant queries off. */
  tenantDatabasePattern: z.string().trim().max(202).optional(),
  /** Read-only SELECT on the central database, one ? = account id, returning the tenant database name; empty turns tenant queries off. */
  tenantLookupSql: z.string().trim().max(5000).optional(),
  statementTimeoutMs: z.number().int().min(500).max(5000).optional(),
  maxRows: z.number().int().min(1).max(50).optional(),
  staffAgentIds: z.array(z.string().uuid()).max(50).optional(),
  enabled: z.boolean().optional(),
  password: z.string().max(512).optional(),
  removePassword: z.boolean().optional(),
};

export const createDatabaseConnectionSchema = z.object({ ...databaseFields, host, user }).strict();
export const updateDatabaseConnectionSchema = z.object(databaseFields).strict();

export const pinHostKeySchema = z.object({ fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) }).strict();

export const academyDataSourceSchema = z.object({ databaseId: z.string().uuid().nullable() }).strict();

const localizedText = (max: number) => z.object({ en: z.string().trim().min(1).max(max), ar: z.string().trim().min(1).max(max) }).strict();
const optionalLocalizedText = (max: number) => z.object({ en: z.string().trim().max(max), ar: z.string().trim().max(max) }).strict();

export const platformActionSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9_]{1,63}$/),
  label: localizedText(200),
  warnings: z.object({ on: optionalLocalizedText(500).optional(), off: optionalLocalizedText(500).optional() }).strict().nullable().optional(),
}).strict();

export const platformInfoTopicSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9_]{1,31}$/),
  description: z.string().trim().min(1).max(200),
  queries: z.array(z.object({
    name: z.string().trim().max(32).optional(),
    scope: z.enum(["central", "tenant"]),
    sql: z.string().trim().min(1).max(5000),
  }).strict()).min(1).max(4),
}).strict();

/**
 * Customer platform API connection: base URL, service token, signing secret,
 * test account, default country and the non-secret platform profile. Both
 * secrets are write-only. Profile values are checked again by the service
 * (path template, header names, unique ids, SQL guard).
 */
export const platformApiConnectionSchema = z.object({
  baseUrl: z.string().trim().min(1).max(300).optional(),
  token: z.string().max(512).optional(),
  removeToken: z.boolean().optional(),
  signingSecret: z.string().max(512).optional(),
  removeSigningSecret: z.boolean().optional(),
  testAccountId: z.string().trim().regex(/^(?:[1-9][0-9]{0,9})?$/).nullable().optional(),
  defaultCountryCode: z.string().trim().regex(/^(?:\+?[1-9][0-9]{0,3})?$/).nullable().optional(),
  settingsPath: z.string().trim().min(1).max(300).optional(),
  timestampHeader: z.string().trim().max(64).nullable().optional(),
  signatureHeader: z.string().trim().max(64).nullable().optional(),
  actorSource: z.string().trim().max(64).nullable().optional(),
  accountNoun: localizedText(40).nullable().optional(),
  actions: z.array(platformActionSchema).max(30).nullable().optional(),
  ownerLookupSql: z.string().trim().max(5000).nullable().optional(),
  infoTopics: z.array(platformInfoTopicSchema).max(12).nullable().optional(),
  accountLookupSql: z.string().trim().max(5000).nullable().optional(),
  staffApproval: z.object({
    enabled: z.boolean(),
    roles: z.array(z.string().trim().regex(/^[a-z][a-z0-9_-]{0,31}$/)).max(10),
  }).strict().nullable().optional(),
  planChanges: z.object({
    enabled: z.boolean(),
    basePath: z.string().trim().max(300).nullable().optional(),
  }).strict().nullable().optional(),
  mailLookup: z.object({
    messagesSql: z.string().trim().max(5000).nullable().optional(),
    blocksSql: z.string().trim().max(5000).nullable().optional(),
  }).strict().nullable().optional(),
}).strict();
