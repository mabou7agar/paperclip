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
  tenantDatabasePattern: z.string().trim().min(3).max(202).optional(),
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

/** OSARH platform API connection (base URL, service token, signing secret, test academy, default country). Both secrets are write-only. */
export const osarhApiConnectionSchema = z.object({
  baseUrl: z.string().trim().min(1).max(300).optional(),
  token: z.string().max(512).optional(),
  removeToken: z.boolean().optional(),
  signingSecret: z.string().max(512).optional(),
  removeSigningSecret: z.boolean().optional(),
  testAcademyId: z.string().trim().regex(/^(?:[1-9][0-9]{0,9})?$/).nullable().optional(),
  defaultCountryCode: z.string().trim().regex(/^(?:\+?[1-9][0-9]{0,3})?$/).nullable().optional(),
}).strict();
