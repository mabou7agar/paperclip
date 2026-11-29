import { z } from "zod";

/** Request bodies of the database connection routes (also used by the OpenAPI document). */
const host = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/);
const user = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._@-]+$/);
const port = z.number().int().min(1).max(65535);

export const saveDatabaseConnectionSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    ssh: z.object({ host: host.optional(), port: port.optional(), username: user.optional() }).strict().optional(),
    mysql: z.object({ host: host.optional(), port: port.optional(), user: user.optional() }).strict().optional(),
    centralDatabase: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_$]+$/).optional(),
    tenantDatabasePattern: z.string().trim().min(3).max(202).optional(),
    statementTimeoutMs: z.number().int().min(500).max(5000).optional(),
    maxRows: z.number().int().min(1).max(50).optional(),
    staffAgentIds: z.array(z.string().uuid()).max(50).optional(),
    sshPrivateKey: z.string().max(16_384).optional(),
    generateSshKey: z.boolean().optional(),
    removeSshPrivateKey: z.boolean().optional(),
    mysqlPassword: z.string().max(512).optional(),
    removeMysqlPassword: z.boolean().optional(),
  })
  .strict();

export const pinHostKeySchema = z.object({ fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) }).strict();

